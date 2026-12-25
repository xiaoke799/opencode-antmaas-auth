/**
 * maas-browser.mjs — 自动化浏览器登录（不用用户自己抓 Cookie）
 *
 * 做法与商汤小浣熊（inkstone）插件一致：
 *   1. 用一个一次性干净 profile 启一个 Chromium 系浏览器（Edge/Chrome/Brave/Chromium）
 *   2. 打开蚂蚁数科 MaaS 控制台，用户在窗口里完成支付宝 SSO 登录
 *   3. 插件轮询该 profile 的 Cookie（SQLite），出现生效的 MaaS 会话 Cookie 即判定完成
 *   4. 优雅关闭窗口，把 profile 认领为续期 profile，之后可用无头浏览器静默续期
 *   5. 读出 ALIPAYJSESSIONID / authorization 等 Cookie，交给插件读 userInfo / 额度 / 建 Key
 *
 * 之所以不走 Playwright：
 *   - 登录页是支付宝 SSO，带滑块验证（有自动化检测）：必须开一个"没有 CDP 调试连接"的正常窗口
 *   - 只靠 CDP 自动操作会被风控拦截；所以只在登录后通过 CDP 读 Cookie / 静默续期
 *   - 复用 magpie 已有的 Chromium 系浏览器，不额外下载 Playwright 浏览器内核
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { rm, rename, readdir, mkdir } from "node:fs/promises"
import { join, dirname } from "node:path"
import { homedir, tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { createHash } from "node:crypto"
import { browserCandidates, cleanBrowserEnv, openBrowser, connectCDP, openIsolatedTab } from "../browser-runtime.mjs"

export const CONSOLE_URL = "https://maas.antdigital.com/console/token-plan-agent"
// The real sign-in signal: `authorization=hmac...` on maas.antdigital.com.
// ALIPAYJSESSIONID alone is already set on the SSO login page, so it can't be
// used to tell "logged in" apart from "still on the login form".
const LOGIN_SIGNAL = "authorization"
const CONSOLE_HOSTS = ["maas.antdigital.com", ".antdigital.com", ".alipay.com"]

/**
 * A browser profile directory, one per account so two accounts never share
 * cookies. `accountKey` is any stable per-account string (userId, login,
 * accountId); empty keeps the shared default (used only before an account is
 * known).
 */
export function profileDir(env = process.env, platform = process.platform, accountKey = "") {
  const base = env.MAGPIE_ANTMAAS_PROFILE
    ? env.MAGPIE_ANTMAAS_PROFILE
    : platform === "win32"
      ? join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "antmaas-browser")
      : join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "antmaas-browser")
  if (!accountKey) return base
  return `${base}-${createHash("sha256").update(String(accountKey)).digest("hex").slice(0, 12)}`
}

/** A throwaway profile for one sign-in, alongside the persistent one (same FS so rename works). */
export function oneOffProfileDir(env = process.env, platform = process.platform) {
  const keep = profileDir(env, platform, "__login__")
  const parent = dirname(keep)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 })
  return mkdtempSync(`${keep}-`)
}

/** The browser executable to open for sign-in. Throws a clear error when none exists. */
export function requireBrowser(explicit) {
  const list = browserCandidates(explicit, { env: process.env })
  if (list.length) return list[0]
  throw new Error(
    "登录需要一个 Chromium 系浏览器（Edge / Chrome / Brave / Chromium）。没找到；" +
      "可安装其中一个，或设置环境变量 MAGPIE_ANTMAAS_BROWSER 指向它的路径。",
  )
}

/** All browser installations for the "choose browser" prompt (only when 2+ exist). */
export function browserChoices() {
  return browserCandidates(undefined, { env: process.env }).map((path) => ({ value: path, hint: path, label: path.split(/[\\/]/).pop() }))
}

// --- Cookie capture -----------------------------------------------------------

/**
 * Read the browser profile's Cookie SQLite database and return a `name=value; ...`
 * Cookie header for the console host. Chromium stores cookie values in the
 * `value` column (older) or `encrypted_value`; on Windows local cookies are
 * plaintext in `value`. We read with the `sqlite3` CLI if available, else fall
 * back to a best-effort scan.
 */
export function cookieHeaderOf(cookies) {
  const wanted = new Set()
  const parts = []
  for (const c of cookies) {
    const host = String(c.domain || "").replace(/^\./, "")
    if (!CONSOLE_HOSTS.some((h) => { const d = h.replace(/^\./, ""); return host === d || host.endsWith("." + d) })) continue
    const name = String(c.name || "")
    if (!name) continue
    const key = `${name}@${host}`
    if (wanted.has(key)) continue
    wanted.add(key)
    parts.push(`${name}=${c.value}`)
  }
  return parts.join("; ")
}

/** Poll the browser until a MaaS console session cookie is present. */
export async function waitForSessionCookie(getCookies, { timeoutMs = 8 * 60_000, pollMs = 1000, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { cancelled: true })
    try {
      const cookies = await getCookies()
      const has = cookies.some((c) => LOGIN_SIGNAL === String(c.name || "") && String(c.value || "").trim())
      if (has) return cookies
    } catch {
      /* page may be mid-navigation */
    }
    await sleep(pollMs)
  }
  throw new Error("等待登录超时")
}

/**
 * Open a real (non-headless, no-CDP-debug) browser window on the MaaS console,
 * let the user complete the Alipay SSO login, and capture the session cookies.
 * Returns `{ cookie, profile }` where `profile` is the persisted profile for
 * later silent renewal.
 */
export async function signInWithBrowser({
  browserPath,
  timeoutMs = 8 * 60_000,
  keepSignIn = true,
  accountKey = "",
  signal,
  log = () => {},
} = {}) {
  const exe = requireBrowser(browserPath)
  const dir = oneOffProfileDir()
  log(`opening browser window, one-off profile ${dir}`)
  let login
  let accepted = false
  try {
    // A normal launched window (no --remote-debugging-port) so the Alipay SSO
    // slider / captcha never sees a debuggable Chromium.
    login = await openBrowser({ browser: exe, profile: dir, url: CONSOLE_URL })
    const { child } = login
    // Wait for the user to finish logging in. The console session is read
    // through CDP cookies; `authorization` appears only once the SSO has
    // completed and the console has issued its own cookie.
    const deadline = Date.now() + timeoutMs
    let how = "timeout"
    let cookie = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { cancelled: true })
      if (child.exitCode !== null || child.signalCode !== null) {
        how = "closed"
        break
      }
      const cookies = await login.cookies().catch(() => [])
      cookie = cookieHeaderOf(cookies)
      if (cookie && cookies.some((c) => String(c.name || "") === LOGIN_SIGNAL && String(c.value || "").trim())) {
        how = "console"
        break
      }
      await sleep(1000)
    }
    log(`login window finished (${how})`)
    // Gracefully close the window so Chromium flushes cookies to disk.
    await sleep(1500)
    if (!cookie) {
      const cookies = await login.cookies().catch(() => [])
      cookie = cookieHeaderOf(cookies)
    }
    if (cookie && (how === "console" || how === "closed")) {
      // A fresh profile each time; the caller will move it under the account
      // key it learns from userInfo, so a new login never inherits the previous
      // account's cookies and two accounts never share a profile.
      accepted = true
      return { cookie, profile: dir }
    }
    throw new Error("登录完成后没有读到 MaaS 会话 Cookie，请重试或在浏览器里确认已进入控制台")
  } finally {
    try {
      await login?.close()
    } catch {}
    // Do not leave a full browser profile behind when sign-in failed, timed
    // out or was cancelled (each one is hundreds of MB).
    if (!accepted) {
      try {
        await rm(dir, { recursive: true, force: true })
      } catch {}
    }
  }
}

/**
 * Park the freshly-signed-in one-off profile under `accountKey` (userId or
 * login). Any existing profile for that account is replaced, so a re-login
 * starts clean (old cookies gone).
 */
export async function installProfile(stagedDir, accountKey, log = () => {}) {
  if (!accountKey) throw new Error("installProfile needs an account key")
  const keep = profileDir(process.env, process.platform, accountKey)
  await rm(keep, { recursive: true, force: true }).catch(() => {})
  await rename(stagedDir, keep).catch(async () => {
    // Cross-device move: copy contents then remove
    await mkdir(keep, { recursive: true })
    for (const n of await readdir(stagedDir)) {
      await rename(join(stagedDir, n), join(keep, n))
    }
    await rm(stagedDir, { recursive: true, force: true }).catch(() => {})
  })
  log(`session profile installed at ${keep}`)
  return keep
}

/** A short stable key from a Cookie header (fallback when no account id is known). */
function cookieKey(cookie) {
  const m = /(?:^|;\s*)authorization=([^;]+)/.exec(String(cookie || ""))
  return createHash("sha256").update(m ? decodeURIComponent(m[1]) : String(cookie || "")).digest("hex").slice(0, 16)
}

/**
 * Silent renewal for one account: inject this account's stored cookie into its
 * own headless profile, load the console so the session can re-issue cookies,
 * and read back the fresh Cookie header. Never shares a profile with another
 * account, and the injected cookie is only this account's.
 * Returns the fresh Cookie header, or "" when the stored session is gone.
 */
export async function renewWithProfile({ browserPath, cookie, accountKey = "", log = () => {} } = {}) {
  const exe = requireBrowser(browserPath)
  const keep = profileDir(process.env, process.platform, accountKey || cookieKey(cookie))
  if (!existsSync(keep)) return ""
  let session
  try {
    session = await openBrowser({ browser: exe, profile: keep, headless: true, url: "about:blank" })
    // Never overwrite a cookie the profile already holds: the profile's copy
    // is the newest one (the session that just signed in / was renewed), while
    // the `cookie` argument is the older stored header. Seeding it over the
    // profile broke the second renewal in a row. Only seed when the profile
    // has no authorization cookie at all (a freshly copied/empty profile).
    const authValues = (list) =>
      list
        .filter((c) => String(c.name || "") === LOGIN_SIGNAL && String(c.value || "").trim())
        .map((c) => String(c.value))
    const existing = await session.cookies().catch(() => [])
    const before = new Set(authValues(existing))
    if (!before.size && cookie) {
      await session.send("Storage.setCookies", { cookies: cdpCookies(cookie) }).catch(() => {})
    }
    const page = await session.page().catch(() => null)
    let renewed = false
    if (page) {
      await page.send("Page.navigate", { url: CONSOLE_URL }).catch(() => {})
      // Wait for the console to re-issue the authorization cookie (SSO may
      // redirect). The profile already holds an OLD authorization cookie, so
      // "one exists" is not enough — wait until a value appears that wasn't
      // there before (or the cookie is gone and comes back new).
      for (let i = 0; i < 15; i++) {
        await sleep(1000)
        const now = await session.cookies().catch(() => [])
        if (authValues(now).some((v) => !before.has(v))) {
          renewed = true
          break
        }
      }
    }
    // Only report success when the console actually issued a NEW authorization
    // value. Returning the profile's old cookie on a poll timeout would make
    // the caller think renewal worked when the session is unchanged (and may
    // already be dead); an empty result lets the caller fall through to
    // "expired" and prompt a real re-sign-in.
    if (!renewed) {
      log("renew: no new authorization cookie within the probe window")
      return ""
    }
    const cookies = await session.cookies()
    const fresh = cookieHeaderOf(cookies)
    const alive = cookies.some((c) => String(c.name || "") === LOGIN_SIGNAL && String(c.value || "").trim())
    return alive && fresh ? fresh : ""
  } catch (e) {
    log(`renew failed: ${e?.message ?? e}`)
    return ""
  } finally {
    try {
      await session?.close()
    } catch {}
  }
}

/** Turn a `name=value; name=value` header into CDP cookie objects for the console. */
function cdpCookies(header) {
  const out = []
  for (const part of String(header || "").split(";")) {
    const p = part.trim()
    const i = p.indexOf("=")
    if (i <= 0) continue
    out.push({
      name: p.slice(0, i),
      value: p.slice(i + 1),
      domain: ".antdigital.com",
      path: "/",
      secure: true,
      httpOnly: false,
    })
  }
  return out
}

/** Parse a pasted Cookie header from a browser's DevTools into an object. */
export function parseCookieHeader(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      return String(j.cookie || j.Cookie || j.session || "").trim()
    } catch {}
  }
  return s
}
