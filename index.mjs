/**
 * opencode-antmaas-auth
 * ---------------------------------------------------------------------------
 * Ant Digital MaaS (maas.antdigital.com) as a magpie account provider.
 *
 * Account side (console):   https://maas.antdigital.com
 *   - console APIs are cookie-session based: /onexapi/common/spi/userInfo,
 *     /api/v1/user-tokens/{spaceId} (POST creates an API key),
 *     /api/v1/coding-plan/quota, /api/v1/referral/summary, /api/v1/referral/bind
 * Relay side (OpenAI API):  https://maas-api.antdigital.com/v1
 *   - /models?limit=100&after_id=...  (limit max 100), /chat/completions
 *
 * The account entry in magpie (type oauth) keeps the web session and the
 * relay API key in metadata. The relay key is what requests use; the web
 * session is what usage()/quota/invite/keys use. When a key is not present the
 * plugin creates one on first login via /api/v1/user-tokens/{spaceId}.
 */

import crypto from "node:crypto"

const ID = "antmaas"
const WEB = "https://maas.antdigital.com"
const API = "https://maas-api.antdigital.com/v1"
const NPM = "@ai-sdk/openai-compatible"
const TIMEOUT = 30_000
// The console session is a rolling cookie with no readable server-side
// expiry. Give magpie an explicit horizon so it calls auth.refresh() ahead
// of time (magpie renews at `expires - refreshLead`); without it the session
// dies silently overnight.
const SESSION_MS = 6 * 60 * 60 * 1000
const REFRESH_LEAD_MS = 30 * 60 * 1000

const okEnvelope = (j) => j && (j.success === true || j.errorCode === undefined || j.errorCode === null)
const dataOf = (j) => (j && "data" in j ? j.data : j)

async function web(path, { method = "GET", cookie, body, signal } = {}) {
  const headers = { accept: "application/json", "user-agent": "Mozilla/5.0" }
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers["content-type"] = "application/json"
  const res = await fetch(`${WEB}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(TIMEOUT),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {}
  if (!res.ok || !okEnvelope(json)) {
    const msg = json?.errorMsg || json?.message || text.slice(0, 160)
    const err = new Error(`${res.status} ${msg}`)
    err.status = res.status
    throw err
  }
  return json
}

function userInfo(cookie) {
  return web("/onexapi/common/spi/userInfo", { cookie })
}

async function spaces(cookie) {
  const j = await web("/api/v1/projects", { cookie }).catch(() => null)
  const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.list) ? j.list : Array.isArray(j) ? j : []
  return list
}

async function buyTypes(cookie, spaceId) {
  const j = await web(`/api/v1/user-tokens/${encodeURIComponent(spaceId)}/enabled-buy-types`, { cookie }).catch(() => null)
  const list = Array.isArray(j?.data) ? j.data : []
  return list.length ? list : ["BY_CREDIT"]
}

async function tokens(cookie, spaceId, type = "BY_CREDIT", ms = TIMEOUT) {
  // Unlike a best-effort read, a failure here must NOT look like "no key":
  // ensureProvision would then POST a new key even though one may already
  // exist (a create that timed out, or a transient list failure). Throw on
  // failure so the caller can tell "query failed" from "genuinely empty".
  const j = await web(
    `/api/v1/user-tokens/${encodeURIComponent(spaceId)}?tokenType=${encodeURIComponent(type)}&pageNum=1&pageSize=100`,
    { cookie, signal: AbortSignal.timeout(ms) },
  )
  return Array.isArray(j?.data?.items) ? j.data.items : Array.isArray(j?.list) ? j.list : Array.isArray(j) ? j : []
}

async function createToken(cookie, spaceId, name, type = "BY_CREDIT") {
  // POST /api/v1/user-tokens/{spaceId} body {tokenName, tokenType, description?, useDefaultProject}
  return web(`/api/v1/user-tokens/${encodeURIComponent(spaceId)}`, {
    method: "POST",
    cookie,
    body: { tokenName: name, tokenType: type, description: "magpie", useDefaultProject: true },
  })
}

async function creditOverview(cookie, tenantId, ms = TIMEOUT) {
  const j = await web(`/api/v1/tenants/${encodeURIComponent(tenantId)}/credit/plan/overview`, {
    cookie,
    signal: AbortSignal.timeout(ms),
  }).catch(() => null)
  return j?.data ?? null
}

// The overview carries only expireDays; the packages list carries the real
// expireTime per batch, which is what magpie's "N 积分将于 ... 过期" needs.
async function creditPackages(cookie, tenantId, ms = TIMEOUT) {
  const j = await web(`/api/v1/tenants/${encodeURIComponent(tenantId)}/credit/plan/packages`, {
    cookie,
    signal: AbortSignal.timeout(ms),
  }).catch(() => null)
  const d = j?.data ?? {}
  return Array.isArray(d.packages) ? d.packages : Array.isArray(d) ? d : []
}

async function quota(cookie, tenantId) {
  const out = []
  const add = (label, w, reset) => {
    const used = Number(w?.used ?? w?.usedAmount ?? w?.other ?? w?.totalUsed)
    const limit = Number(w?.total ?? w?.limit ?? w?.totalLimit)
    if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
      out.push({
        name: label,
        used: Math.max(0, Math.min(100, (used / limit) * 100)),
        amount: used,
        limit,
        ...(reset ? { resetsAt: reset } : {}),
      })
    }
  }
  // These console reads are independent: fire them together and give each a
  // short deadline, so one slow endpoint can't add its full 30s to the panel.
  const [q, ov, pkgs] = await Promise.all([
    web("/api/v1/coding-plan/quota", { cookie, signal: AbortSignal.timeout(8000) }).catch(() => null),
    tenantId ? creditOverview(cookie, tenantId, 8000) : Promise.resolve(null),
    tenantId ? creditPackages(cookie, tenantId, 8000) : Promise.resolve([]),
  ])
  const d = dataOf(q) ?? {}
  if (d.userHourly) add("Hourly", d.userHourly, d.userHourly.nextResetTime)
  else if (d.hourly) add("Hourly", d.hourly, d.hourly.nextResetTime)
  if (d.userWeekly) add("Weekly", d.userWeekly, d.userWeekly.nextResetTime)
  else if (d.weekly) add("Weekly", d.weekly, d.weekly.nextResetTime)
  if (d.userMonthly) add("Monthly", d.userMonthly, d.userMonthly.nextResetTime)
  else if (d.monthly) add("Monthly", d.monthly, d.monthly.nextResetTime)

  // Credit-based plans: aggregate every batch into ONE progress reading.
  // Structured fields only: used (percent), amount (used), limit (total).
  // magpie renders "33,514 / 50,000 积分 · 剩余 67%" from these itself; the
  // expiry is runsOutAt/runsOut so it reads as expiration, not a reset.
  if (tenantId) {
    if (ov) {
      const total = Number(ov.totalCredit)
      const remain = Number(ov.totalRemainingCredit)
      const consumed = Number(ov.totalConsumedCredit ?? (total - remain))
      if (Number.isFinite(total) && total > 0) {
        const win = {
          name: "积分",
          used: Math.max(0, Math.min(100, (consumed / total) * 100)),
          // display + amount/limit + used in count form, same as the raccoon
          // plugin's Credits window; magpie draws the share meter from these.
          display: `${Math.round(consumed)} / ${Math.round(total)} 积分 · 剩余 ${Math.round(100 - Math.max(0, Math.min(100, (consumed / total) * 100)))}%`,
          amount: consumed,
          limit: total,
          unit: "积分",
        }        // Soonest-expiring batch: runsOutAt (RFC 3339) + runsOut (credits).
        const live = pkgs
          .map((p) => ({
            at: p.expireTime ? new Date(`${p.expireTime}T23:59:00+08:00`) : null,
            left: Number(p.remainingCredit),
          }))
          .filter((p) => p.at && Number.isFinite(p.at.getTime()) && p.left > 0)
        if (live.length) {
          live.sort((a, b) => a.at - b.at)
          win.runsOutAt = live[0].at.toISOString()
          win.runsOut = live[0].left
        }
        out.push(win)
      }
    }
  }
  if (!out.length) {
    const q2 = await web("/sse/codeGenie/queryUsageQuota", { cookie }).catch(() => null)
    const e = dataOf(q2) ?? {}
    if (e.userHourly) add("Hourly", e.userHourly)
    if (e.userWeekly) add("Weekly", e.userWeekly)
    if (e.userMonthly) add("Monthly", e.userMonthly)
  }
  return out
}

function referralSummary(cookie) {
  return web("/api/v1/referral/summary", { cookie })
}
function referralPrompt(cookie) {
  return web("/api/v1/referral/prompt", { cookie })
}
function referralBind(cookie, code) {
  return web("/api/v1/referral/bind", { method: "POST", cookie, body: { referralCode: code } })
}

async function relayModels(key) {
  const out = []
  let after = ""
  for (let page = 0; page < 30; page++) {
    const q = `limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}`
    const res = await fetch(`${API}/models?${q}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const list = Array.isArray(body?.data) ? body.data : []
    out.push(...list)
    const last = body?.last_id || list.at(-1)?.id
    if (!body?.has_more || !last || last === after) break
    after = last
  }
  return out
}

function rowsFrom(list) {
  const rows = {}
  for (const m of list) {
    if (!m || typeof m.id !== "string") continue
    rows[m.id] = {
      id: m.id,
      name: m.display_name || m.id,
      ...(m.max_input_tokens ? { limit: { context: Number(m.max_input_tokens), ...(m.max_tokens ? { output: Number(m.max_tokens) } : {}) } } : {}),
    }
  }
  return rows
}

function authMeta(auth) {
  const m = auth?.metadata
  return m && typeof m === "object" ? m : {}
}

function relayKey(auth) {
  return String(authMeta(auth).apiKey || auth?.key || "").trim()
}

const PROVISION_RECONCILE_DELAYS_MS = [800, 1600, 3200]
const PROVISION_READ_MS = 8000

async function provisionTarget(session) {
  const spaceList = await spaces(session)
  const spaceId = spaceList[0]?.projectId || spaceList[0]?.id || spaceList[0]?.spaceId
  if (!spaceId) return null
  const types = await buyTypes(session, spaceId)
  const type = types.includes("BY_AMOUNT") ? "BY_AMOUNT" : types[0] || "BY_CREDIT"
  return { spaceId, tokenType: type }
}

function savedProvisionTarget(meta) {
  const t = meta?.provisionTarget
  const spaceId = String(t?.spaceId ?? "").trim()
  const tokenType = String(t?.tokenType ?? "").trim()
  return spaceId && tokenType ? { spaceId, tokenType } : null
}

function markProvisionReconcile(meta, target) {
  // Keep the exact project/type used by the POST. Re-resolving them on a
  // later refresh could pick another project or fall back to BY_CREDIT when
  // enabled-buy-types fails, and then never see the key that was created.
  meta.provisionState = "reconcile"
  meta.provisionTarget = { spaceId: target.spaceId, tokenType: target.tokenType }
}

function clearProvisionReconcile(meta) {
  delete meta.provisionState
  delete meta.provisionTarget
}

function keyFromTokens(list) {
  // Prefer an existing auto-created credit token, then any usable token.
  const found =
    list.find((t) => t.tokenValue && /^credit-token/i.test(t.tokenName || "")) ||
    list.find((t) => t.tokenValue && (t.status === 1 || t.status === undefined))
  return String(found?.tokenValue || found?.secret || "").trim()
}

async function readProvisionedKey(session, target) {
  const list = await tokens(session, target.spaceId, target.tokenType, PROVISION_READ_MS)
  return keyFromTokens(list)
}

// A create whose result we could not read may still have committed. In that
// case only GET the same project/tokenType, waiting for the server's key list
// to catch up. Never POST again while the outcome is unknown.
async function reconcileProvisionedKey(session, target) {
  let lastErr
  for (const delay of PROVISION_RECONCILE_DELAYS_MS) {
    await new Promise((r) => setTimeout(r, delay))
    try {
      const key = await readProvisionedKey(session, target)
      if (key) return key
      lastErr = undefined
    } catch (e) {
      lastErr = e
    }
  }
  if (lastErr) throw lastErr
  return ""
}

function createOutcomeUncertain(e) {
  const status = Number(e?.status)
  // 4xx is a definite rejection (except 408/409, which need reconciliation).
  // Transport failures, malformed 2xx bodies and 5xx may have committed.
  return !(status >= 400 && status < 500 && status !== 408 && status !== 409)
}

async function ensureProvision(session, meta, user) {
  if (meta.apiKey) return meta.apiKey

  // A previous create attempt ended without a readable result. Stay in
  // read-only reconciliation across refreshes; a later GET may find the key
  // that is not visible yet, while another POST could create a duplicate.
  if (meta.provisionState === "reconcile") {
    let saved = savedProvisionTarget(meta)
    // Fallback for metadata written by an older version that only stored the
    // state flag. Persist the resolved target so later refreshes stay fixed.
    if (!saved) {
      const resolved = await provisionTarget(session)
      if (!resolved) return ""
      saved = resolved
      meta.provisionTarget = { spaceId: saved.spaceId, tokenType: saved.tokenType }
    }
    const found = await readProvisionedKey(session, saved)
    if (found) clearProvisionReconcile(meta)
    return found
  }

  const target = await provisionTarget(session)
  if (!target) return ""

  // A failed list read is not evidence of "no key". Retry the read only, and
  // never fall through to create after a query failure.
  let current
  try {
    current = await readProvisionedKey(session, target)
  } catch {
    await new Promise((r) => setTimeout(r, 800))
    current = await readProvisionedKey(session, target)
  }
  if (current) return current

  let created
  try {
    created = await createToken(session, target.spaceId, `magpie-${user?.userId || user?.id || "account"}`, target.tokenType)
  } catch (e) {
    if (!createOutcomeUncertain(e)) throw e
    markProvisionReconcile(meta, target)
    try {
      const found = await reconcileProvisionedKey(session, target)
      if (found) {
        clearProvisionReconcile(meta)
        return found
      }
    } catch {}
    throw e
  }
  const c = dataOf(created) || {}
  const key = String(c.tokenValue || c.secret || c.apiKey || "").trim()
  if (key) return key

  // A 2xx without a usable token still may have created one server-side.
  markProvisionReconcile(meta, target)
  try {
    const found = await reconcileProvisionedKey(session, target)
    if (found) {
      clearProvisionReconcile(meta)
      return found
    }
  } catch {}
  throw new Error("API Key 创建响应缺少 tokenValue，等待服务端对账")
}

function parseCookieInput(raw) {
  let s = String(raw ?? "").trim()
  if (!s) return ""
  // Accept a browser-copied Cookie header, "key=value; key=value", or the
  // console localStorage JSON.
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      s = j.cookie || j.Cookie || j.session || ""
    } catch {}
  }
  return String(s)
}

function probeCookie(cookie) {
  return userInfo(cookie).then((j) => dataOf(j) || {})
}

function makeFetch(auth) {
  return (input, init = {}) => {
    const key = relayKey(auth)
    const headers = new Headers(init.headers ?? {})
    if (key) headers.set("authorization", `Bearer ${key}`)
    return fetch(input, { ...init, headers })
  }
}

export async function AntMaasPlugin() {
  return {
    config: async (cfg) => {
      cfg ??= {}
      cfg.provider ??= {}
      cfg.provider[ID] ??= { name: "蚂蚁数科 MaaS", npm: NPM, api: API, website: WEB, models: {} }
    },

    auth: {
      provider: ID,
      // Renew 30 minutes before the 6-hour horizon instead of waiting for a
      // silent 403.
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "oauth",
          label: "一键浏览器登录（自动抓 Cookie，推荐）",
          prompts: [],
          async authorize() {
            return {
              url: "",
              opened: true,
              instructions:
                "浏览器窗口会打开蚂蚁数科 MaaS 控制台。请在窗口里用支付宝扫码/手机号完成登录；" +
                "插件会自动读取登录后的 Cookie 并创建/复用 API Key，不用手动复制 Cookie。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const { signInWithBrowser, installProfile } = await import("./lib/maas-browser.mjs")
                  const { cookie, profile } = await signInWithBrowser({ signal })
                  if (!cookie) return { type: "failed", error: "浏览器登录没有拿到会话 Cookie" }
                  const u = await probeCookie(cookie)
                  const login =
                    u.name || u.loginName || u.userName || u.username || u.email || u.userId || u.id || u.uid || "MaaS"
                  const meta = {
                    cookie,
                    userId: u.userId ?? u.id ?? u.uid,
                    tenantId: u.tenantId,
                    login: String(login),
                    session: cookie,
                    via: "browser",
                  }
                  // Park the fresh profile under this account's key. A re-login
                  // of the same account replaces that profile, so its previous
                  // cookies never survive; other accounts keep their own.
                  try {
                    const key = String(meta.userId || login)
                    meta.profile = await installProfile(profile, key)
                  } catch {}
                  const key = await ensureProvision(cookie, meta, u).catch(() => "")
                  if (key) meta.apiKey = key
                  else meta.provisionError = "会话已登录，但没能创建/读取 API Key，模型可能不可用；请重新登录一次"
                  return { type: "success", access: cookie, accountId: String(login), expires: Date.now() + SESSION_MS, metadata: meta }
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e).slice(0, 300) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "MaaS 控制台登录（粘贴 Cookie）",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message:
                "登录 https://maas.antdigital.com 后按 F12 → Network 复制任意 /onexapi 请求的 Cookie 头，粘贴到这里",
              placeholder: "粘贴 Cookie 头或 localStorage JSON",
            },
          ],
          async authorize(inputs) {
            return {
              url: "",
              instructions: "粘贴 maas.antdigital.com 控制台的 Cookie 头，插件会读取账号、额度并创建/复用 API Key。",
              method: "auto",
              async callback() {
                const cookie = parseCookieInput(inputs?.cookie)
                if (!cookie) return { type: "failed", error: "Cookie 为空" }
                try {
                  const u = await probeCookie(cookie)
                  const login =
                    u.name || u.loginName || u.userName || u.username || u.email || u.userId || u.id || u.uid || "MaaS"
                  const meta = { cookie, userId: u.userId ?? u.id ?? u.uid, tenantId: u.tenantId, login: String(login), session: cookie }
                  const key = await ensureProvision(cookie, meta, u).catch(() => "")
                  if (key) meta.apiKey = key
                  else meta.provisionError = "会话已登录，但没能创建/读取 API Key，模型可能不可用；请重新登录一次"
                  return { type: "success", access: cookie, accountId: String(login), expires: Date.now() + SESSION_MS, metadata: meta }
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e).slice(0, 300) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "MaaS API Key",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "MaaS API Key（控制台 → API Key）",
              placeholder: "粘贴 API Key",
            },
          ],
          async authorize(inputs) {
            return {
              url: "",
              instructions: "粘贴控制台创建的 API Key，插件会校验并加载模型列表。",
              method: "auto",
              async callback() {
                const key = String(inputs?.key ?? "").trim()
                if (!key) return { type: "failed", error: "API Key 为空" }
                try {
                  const list = await relayModels(key)
                  return { type: "success", access: key, accountId: "MaaS API Key", metadata: { apiKey: key, modelCount: list.length } }
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e).slice(0, 300) }
                }
              },
            }
          },
        },
      ],
      async refresh(auth) {
        const meta = authMeta(auth)
        if (meta.cookie) {
          try {
            const u = await probeCookie(meta.cookie)
            // If sign-in never got an API key (or it was lost), try to
            // provision one on refresh while the console session is known
            // good. Never let a failed retry mark the whole sign-in bad.
            let nextMeta = meta
            if (!meta.apiKey) {
              try {
                const key = await ensureProvision(meta.cookie, meta, u)
                if (key) nextMeta = { ...meta, apiKey: key, provisionError: undefined }
              } catch {}
            }
            return { ...auth, access: meta.cookie, expires: Date.now() + SESSION_MS, metadata: nextMeta }
          } catch (e) {
            // Only a definite vendor refusal may be reported as
            // signIn:"expired". magpie marks the account signed-out on that
            // flag and stops retrying; a timeout / DNS / 5xx is a transport
            // blip and must be rethrown plain so magpie keeps the sign-in and
            // retries later.
            const refused = e?.status === 403 || /verifyUserSession|10002|Forbidden/i.test(String(e?.message ?? ""))
            if (!refused) throw e

            // The console session is genuinely refused; try this account's own
            // browser profile (one-key browser sign-in leaves one per account).
            if (meta.via === "browser") {
              // Renewal + verification, kept separate from the outer catch so a
              // verification transport blip is not mistaken for a refusal.
              const renewed = await (async () => {
                let fresh
                try {
                  const { renewWithProfile } = await import("./lib/maas-browser.mjs")
                  fresh = await renewWithProfile({
                    cookie: meta.cookie,
                    accountKey: String(meta.userId || meta.login || ""),
                  })
                } catch {
                  return null // browser mechanics failed; fall through to expired
                }
                if (!fresh) return null
                // Verify the fresh cookie. Only a vendor refusal (403) means
                // expired; a timeout / DNS / 5xx while checking is a transport
                // blip and must be rethrown plain so magpie keeps the renewed
                // sign-in and retries.
                try {
                  await probeCookie(fresh)
                } catch (ve) {
                  const vRefused =
                    ve?.status === 403 || /verifyUserSession|10002|Forbidden/i.test(String(ve?.message ?? ""))
                  if (!vRefused) throw ve
                  return null // fresh cookie itself refused -> expired
                }
                return fresh
              })().catch((ve) => {
                // A verification transport error escapes here; rethrow it plain.
                throw ve
              })
              if (renewed) {
                return {
                  ...auth,
                  access: renewed,
                  expires: Date.now() + SESSION_MS,
                  metadata: { ...meta, cookie: renewed, session: renewed },
                }
              }
            }
            throw Object.assign(new Error(String(e?.message ?? e)), { signIn: "expired" })
          }
        }
        return undefined
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const key = relayKey(auth)
        if (!key) return {}
        return {
          baseURL: API,
          apiKey: key,
          fetch: makeFetch(auth),
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        const meta = authMeta(auth)
        const user = meta.login || meta.userId || "MaaS"
        if (!meta.cookie) {
          return { user, error: "没有控制台会话（只有 API Key，无法读额度）", windows: [] }
        }
        // quota() reads several console APIs; cap the total wait so a slow
        // endpoint can't push the panel past magpie's own deadline
        // ("context deadline exceeded"). Return a clear message instead of
        // an empty card.
        const USAGE_BUDGET_MS = 12_000
        let budgetTimer
        const budget = new Promise((_, reject) => {
          budgetTimer = setTimeout(
            () => reject(new Error("额度查询超时，请稍后刷新重试（登录与模型不受影响）")),
            USAGE_BUDGET_MS,
          )
        })
        const work = (async () => {
          // quota and the invite summary are independent. The invite summary is
          // optional (a single extra line), so give it its own short deadline:
          // a slow/hanging invite endpoint must never discard the quota that
          // already came back. Only the quota read counts against the budget.
          const refP = Promise.race([
            referralSummary(meta.cookie).catch(() => null),
            new Promise((r) => setTimeout(() => r(null), 3000)),
          ])
          const w = await quota(meta.cookie, meta.tenantId || meta.userId)
          const ref = await refP
          const out = { user, windows: w }
          // Surface a provisioning failure from sign-in instead of silently
          // showing an empty/partial panel with no explanation.
          if (meta.provisionError) out.error = meta.provisionError
          if (ref) {
            const inv = ref.data || ref
            if (inv.referralCode || inv.inviteUrl) {
              // No `used` on purpose: it's not a share of anything, so magpie
              // draws it as text instead of giving it a progress bar.
              out.windows.push({
                name: "邀请码",
                display: `${inv.referralCode || ""} · 受邀 ${inv.invitedCount ?? 0} 人 · 已赚 ${inv.earnedCredit ?? 0} 积分`,
              })
            }
          }
          return out
        })()
        try {
          return await Promise.race([work, budget])
        } catch (e) {
          return { user, error: String(e?.message ?? e).slice(0, 300), windows: [] }
        } finally {
          clearTimeout(budgetTimer)
          work.catch(() => {})
        }
      },
    },

    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        const key = relayKey(auth)
        if (!key) return provider.models
        try {
          const rows = rowsFrom(await relayModels(key))
          return Object.keys(rows).length ? rows : provider.models
        } catch {
          return provider.models
        }
      },
    },

    // Exposed for tests / scripts
    _web: { web, userInfo, spaces, tokens, createToken, quota, referralSummary, referralPrompt, referralBind, relayModels },
  }
}

export const _internal = { ID, WEB, API, web, userInfo, spaces, tokens, createToken, quota, referralSummary, referralPrompt, referralBind, relayModels, rowsFrom, parseCookieInput, relayKey }
