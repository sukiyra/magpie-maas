/**
 * magpie-maas-sukiyra — Sukiyra's Magpie provider plugin for Ant Digital DTMaaS
 *
 *  - Sign-in:  DTMaaS API Key (Authorization: Bearer <key>)
 *  - Models:   GET https://maas-api.antdigital.com/v1/models
 *              (Anthropic-compatible, cursor paginated: display_name / max_input_tokens / max_tokens)
 *              falls back to the OpenAI-compatible list /compatible-mode/v1/models.
 *  - Usage:    DTMaaS console credit plan overview, showing the remaining Credits
 *              (`/api/v1/tenants/{tenantId}/credit/plan/overview`).
 *              The console API is cookie authenticated. The 浏览器登录 oauth method opens a
 *              dedicated Chrome/Edge window, lets the user sign in, then reads the cookies and
 *              `dtmaas_user_info` (tenantId) from that browser via CDP automatically.
 *
 * Provider id: dtmaas  →  model ids look like `dtmaas/qwen3.8-max`.
 */

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join as joinPath } from "node:path"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import manifest from "./package.json" with { type: "json" }

const PROVIDER = "dtmaas"
const DISPLAY_NAME = manifest.magpie.name
const API_BASE = "https://maas-api.antdigital.com/v1"
const OPENAI_MODELS_URL = "https://maas-api.antdigital.com/compatible-mode/v1/models"
const CONSOLE_BASE = "https://maas.antdigital.com"
const FREE_MODELS_URL = "https://maas.antdigital.com/api/v1/model-service/public/page-list"
const UA = `${manifest.name}/${manifest.version}`
const TIMEOUT_MS = 20000

function toNumber(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

function fmtNum(n) {
  const x = toNumber(n)
  if (x === undefined) return String(n ?? "")
  // 不要四舍五入成整数：控制台 8,999.9913 → 8,999.99，0.0087 → 0.01
  return x.toLocaleString("en-US", { maximumFractionDigits: 2 })
}

function bearerHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": UA,
  }
}

async function readJsonResponse(res) {
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { text, json }
}

/** Anthropic-compatible model list: GET /v1/models (cursor paginated).
 *  API 规定 limit 最大 100（传 200 会 HTTP 400 "limit must be between 1 and 100"），
 *  否则会一直失败并只能退到信息更少的 compatible-mode 列表。 */
async function fetchAnthropicModels(apiKey) {
  const out = []
  let afterId = ""
  for (let page = 0; page < 200; page++) {
    const u = new URL(API_BASE + "/models")
    u.searchParams.set("limit", "100")
    if (afterId) u.searchParams.set("after_id", afterId)
    const res = await fetch(u, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
    const { text, json } = await readJsonResponse(res)
    if (!res.ok) {
      const msg = json?.error?.message || json?.message || text.slice(0, 200)
      throw new Error(`DTMaaS /v1/models HTTP ${res.status}: ${msg}`)
    }
    if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS /v1/models 返回格式异常")
    out.push(...json.data)
    if (!json.has_more || !json.last_id || json.last_id === afterId) break
    afterId = json.last_id
  }
  return out
}

/** OpenAI-compatible model list: GET /compatible-mode/v1/models (single page). */
async function fetchOpenAIModels(apiKey) {
  const res = await fetch(OPENAI_MODELS_URL, { headers: bearerHeaders(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) })
  const { text, json } = await readJsonResponse(res)
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || text.slice(0, 200)
    throw new Error(`DTMaaS compatible-mode/v1/models HTTP ${res.status}: ${msg}`)
  }
  if (!json || !Array.isArray(json.data)) throw new Error("DTMaaS compatible-mode/v1/models 返回格式异常")
  return json.data
}

async function listModels(apiKey) {
  let firstError
  try {
    const listed = await fetchAnthropicModels(apiKey)
    if (listed.length) return listed
  } catch (err) {
    firstError = err
  }
  try {
    return await fetchOpenAIModels(apiKey)
  } catch (err) {
    throw firstError || err
  }
}

/**
 * 从 DTMaaS 模型市场（公开接口）读取当前「免费」筛选的模型 id。
 * 该接口与 /v1/models 不同：/v1/models 不返回价格/免费字段；
 * 模型市场 API 的 ?free=true 返回「限时免费」的模型（目前 5 个，其中 4 个在 API 列表里）。
 */
async function fetchFreeModelNames() {
  const names = new Set()
  let total = null
  for (let page = 1; page <= 20; page++) {
    const u = new URL(FREE_MODELS_URL)
    u.searchParams.set("free", "true")
    u.searchParams.set("page", String(page))
    u.searchParams.set("pageSize", "100")
    const res = await fetch(u, { headers: { Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    const { text, json } = await readJsonResponse(res)
    if (!res.ok) throw new Error(`DTMaaS 模型市场 HTTP ${res.status}: ${text.slice(0, 200)}`)
    const items = json?.data?.items
    if (!Array.isArray(items)) throw new Error("DTMaaS 模型市场返回格式异常")
    for (const it of items) {
      if (it && it.name) names.add(String(it.name).toLowerCase())
    }
    total = toNumber(json.data.total) ?? total
    if (items.length < 100 || (total !== undefined && page * 100 >= total)) break
  }
  return names
}

/** Turn one upstream model record into an OpenCode/Magpie Model object. */
function normalizeModel(m, prev, isFree = false) {
  if (!m || m.id == null) return null
  const id = String(m.id)
  const base = prev && typeof prev === "object" ? prev : {}
  const out = { ...base, id, name: m.display_name || m.name || base.name || id }

  // Magpie 的模型元数据：free=true 才会在「免费」筛选里算免费；tag 是模型选择器里的小标签。
  if (isFree) {
    out.free = true
    out.tag = "限时免费"
  } else {
    delete out.free
    if (out.tag === "限时免费") delete out.tag
  }

  const ctx = toNumber(m.max_input_tokens ?? m.context_length ?? m.context_window)
  const outMax = toNumber(m.max_tokens ?? m.max_output_tokens ?? m.max_output)
  if (ctx !== undefined || outMax !== undefined) {
    out.limit = { ...(base.limit || {}) }
    if (ctx !== undefined) out.limit.context = ctx
    if (outMax !== undefined) out.limit.output = outMax
  }

  if (typeof m.created_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(m.created_at)) {
    out.release_date = m.created_at.slice(0, 10)
  } else if (toNumber(m.created) !== undefined && Number(m.created) > 0) {
    out.release_date = new Date(Number(m.created) * 1000).toISOString().slice(0, 10)
  }

  return out
}

/** POST-format response: either {success:true,data} or the data object directly. */
function unwrapConsole(json) {
  if (json == null || typeof json !== "object") return null
  if (json.success === false) throw new Error(json.errorMsg || json.errorDetail || "DTMaaS console error")
  if ("data" in json && json.data !== undefined) return json.data
  return json
}

async function fetchCreditOverview(tenantId, cookie) {
  const url = `${CONSOLE_BASE}/api/v1/tenants/${encodeURIComponent(tenantId)}/credit/plan/overview`
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      "User-Agent": UA,
      Referer: `${CONSOLE_BASE}/console/token-plan`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const { text, json } = await readJsonResponse(res)
  if (!res.ok) {
    const msg = json?.errorMsg || json?.errorDetail || text.slice(0, 200)
    throw new Error(`HTTP ${res.status}${msg ? ": " + msg : ""}`)
  }
  const data = unwrapConsole(json)
  if (!data || typeof data !== "object") throw new Error("credit plan overview 返回格式异常")
  return data
}

/** credit plan overview → magpie auth.usage result. */
function usageFromOverview(d, tenantId) {
  const total = toNumber(d.totalCredit)
  const remaining = toNumber(d.totalRemainingCredit) ?? toNumber(d.totalRemainCredit)
  const used = toNumber(d.totalConsumedCredit) ?? (total !== undefined && remaining !== undefined ? total - remaining : undefined)
  const monthly = toNumber(d.monthlyConsumedCredit)

  const windows = []

  if (remaining !== undefined) {
    const w = {
      name: "Credits",
      balance: remaining,          // 预付钱包: routing reads this number
      balanceText: fmtNum(remaining), // display text: "剩余 6,291 积分"
      unit: "credits",
    }
    if (total !== undefined) w.limit = total
    windows.push(w)
  } else if (total !== undefined && used !== undefined) {
    windows.push({
      name: "Credits",
      used: total > 0 ? (100 * used) / total : 0,
      amount: used,
      limit: total,
      unit: "credits",
      display: `${fmtNum(used)} / ${fmtNum(total)} credits`,
    })
  }

  if (monthly !== undefined) {
    windows.push({
      name: "本月已消费 Credits",
      aside: true,
      display: `${fmtNum(monthly)} credits`,
    })
  }

  const packages = Array.isArray(d.activePackages) ? d.activePackages : []
  for (const p of packages) {
    if (!p || typeof p !== "object") continue
    const pTotal = toNumber(p.totalCredit)
    const pRemain = toNumber(p.remainingCredit)
    // 真实接口不返回 usedCredit（只有 totalCredit/remainingCredit）；用差额算已用，
    // 否则像 0.01/2000 这样的消费会显示成 0。
    const pUsed = toNumber(p.usedCredit) ?? (pTotal !== undefined && pRemain !== undefined ? Math.max(0, pTotal - pRemain) : undefined)
    const name = p.packageDisplayName || p.packageName || p.packageCode || "Credits 套餐"
    const w = { name, aside: true, unit: "credits" }
    if (pTotal !== undefined) w.limit = pTotal
    if (pUsed !== undefined) w.amount = pUsed
    if (pTotal !== undefined && pUsed !== undefined) {
      w.used = pTotal > 0 ? (100 * pUsed) / pTotal : 0
      w.display = `${fmtNum(pRemain ?? pTotal - pUsed)} / ${fmtNum(pTotal)} credits`
    }
    if (p.expireTime) w.resetsAt = String(p.expireTime)
    else {
      const expireDays = toNumber(p.expireDays)
      if (expireDays !== undefined) w.resetsAt = new Date(Date.now() + expireDays * 86400000).toISOString()
    }
    windows.push(w)
  }

  const out = { windows }
  if (tenantId) out.user = String(tenantId)
  out.plan = "Token Plan for Agent"
  return out
}

function looksLikeConsoleSessionMissing(err) {
  const s = String(err?.message || "")
  return /HTTP 403|Forbidden|verifyUserSession|errorCode":10002/.test(s)
}

// ---------------------------------------------------------------------------
// 浏览器登录（Chrome/Edge + CDP）
//
// 「浏览器登录」打开一个专用 Chrome/Edge 窗口（独立 user-data-dir，可复用登录态），
// 用户在里面正常登录 maas.antdigital.com；插件通过 Chrome DevTools Protocol 读：
//   - Network.getCookies → 控制台会话 Cookie（含 HttpOnly）
//   - localStorage['dtmaas_user_info'] → tenantId / userId / email
// 然后自动把 {consoleCookie, tenantId} 写进账号 metadata，auth.usage 就能读剩余积分。
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function browserCandidates() {
  const list = []
  if (process.env.MAGPIE_MAAS_BROWSER) list.push(process.env.MAGPIE_MAAS_BROWSER)
  if (process.platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean)
    for (const root of roots) {
      list.push(joinPath(root, "Google", "Chrome", "Application", "chrome.exe"))
      list.push(joinPath(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    }
    list.push("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
    list.push("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe")
    list.push("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
    list.push("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")
    list.push(joinPath(homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"))
  } else if (process.platform === "darwin") {
    list.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    list.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
  } else {
    list.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge")
  }
  return [...new Set(list)]
}

function findBrowser() {
  for (const p of browserCandidates()) {
    try {
      if (p && existsSync(p)) return p
    } catch {}
  }
  return null
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function openCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocket(wsUrl)
    } catch (err) {
      reject(err)
      return
    }
    const pending = new Map()
    let seq = 0
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
        else p.resolve(msg.result)
      }
    })
    ws.addEventListener("open", () =>
      resolve({
        ws,
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++seq
            pending.set(id, { resolve: res, reject: rej })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          try { ws.close() } catch {}
        },
      })
    )
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")))
  })
}

function ensureProfileDir(preferred) {
  const candidates = []
  if (preferred) candidates.push(preferred)
  const profileName = `${manifest.name}-login-profile`
  candidates.push(joinPath(tmpdir(), profileName))
  try { candidates.push(joinPath(process.cwd(), profileName)) } catch {}
  try { candidates.push(joinPath(homedir(), `.${profileName}`)) } catch {}
  let lastErr = null
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true })
      return dir
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`无法创建浏览器登录配置目录（试过 ${candidates.join(" | ")}）：${lastErr?.message || "未知错误"}`)
}

async function startBrowserLogin({ profileDir } = {}) {
  const exe = findBrowser()
  if (!exe) throw new Error("找不到 Chrome 或 Edge 浏览器（可设环境变量 MAGPIE_MAAS_BROWSER 指向 chrome.exe）")
  const dir = ensureProfileDir(profileDir)
  const port = await getFreePort()
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1200,900",
    `${CONSOLE_BASE}/console/token-plan`,
  ]
  const proc = spawn(exe, args, { stdio: "ignore" })
  proc.on("error", () => {})
  const started = Date.now()
  let up = false
  while (Date.now() - started < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (r.ok) { up = true; break }
    } catch {}
    await sleep(300)
  }
  if (!up) {
    try { proc.kill() } catch {}
    throw new Error("浏览器启动超时：没有等到调试端口")
  }
  return { proc, port, exe, dir }
}

function stopBrowserLogin(state) {
  try { state?.proc?.kill() } catch {}
}

async function getBrowserPage(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`)
    if (!r.ok) return null
    const list = await r.json()
    return list.find((t) => t.type === "page" && String(t.url || "").includes("antdigital")) || list.find((t) => t.type === "page") || null
  } catch {
    return null
  }
}

async function readBrowserCookie(cdp) {
  try { await cdp.send("Network.enable", {}) } catch {}
  const r = await cdp.send("Network.getCookies", {
    urls: [CONSOLE_BASE + "/", CONSOLE_BASE + "/console/token-plan"],
  })
  const cookies = Array.isArray(r?.cookies) ? r.cookies : []
  const m = new Map()
  for (const c of cookies) m.set(c.name, c.value)
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ")
}

async function waitForBrowserLogin(state, { timeoutMs = 300000, intervalMs = 1500, signal } = {}) {
  const started = Date.now()
  let cdp = null
  try {
    while (Date.now() - started < timeoutMs) {
      if (signal?.aborted) return { ok: false, error: "已取消浏览器登录" }
      try {
        if (!cdp) {
          const page = await getBrowserPage(state.port)
          if (page?.webSocketDebuggerUrl) cdp = await openCdp(page.webSocketDebuggerUrl)
        }
        if (cdp) {
          const ev = await cdp.send("Runtime.evaluate", {
            expression: "(()=>{try{return localStorage.getItem('dtmaas_user_info')}catch(e){return null}})()",
            returnByValue: true,
          })
          const raw = ev?.result?.value
          if (typeof raw === "string" && raw) {
            let info = null
            try { info = JSON.parse(raw) } catch {}
            const tenantId = String(info?.tenantId || info?.userId || info?.uid || info?.id || "").trim()
            if (tenantId) {
              const cookie = await readBrowserCookie(cdp)
              if (cookie) return { ok: true, tenantId, cookie, userInfo: info }
            }
          }
        }
      } catch {
        cdp = null
      }
      await sleep(intervalMs)
    }
    return { ok: false, error: "浏览器登录超时：请重新点击「浏览器登录」再试" }
  } finally {
    try { cdp?.close() } catch {}
  }
}

async function browserLoginAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  if (!apiKey) throw new Error("请先填 DTMaaS API Key（和 API Key 登录同一个 Key）")
  const state = await startBrowserLogin()
  return {
    url: `${CONSOLE_BASE}/console/token-plan`,
    instructions: "已弹出专用浏览器登录窗口（独立 Chrome/Edge 配置）。请在这个窗口里登录 maas.antdigital.com 控制台；登录成功后会自动读取 Cookie 和租户 ID，无需手填。若同时弹出了普通浏览器标签页，请忽略它，用专用窗口。",
    method: "auto",
    async callback(_code, opts = {}) {
      try {
        const r = await waitForBrowserLogin(state, { signal: opts?.signal })
        if (!r.ok) return { type: "failed", error: r.error }
        let verified = false
        try { await fetchCreditOverview(r.tenantId, r.cookie); verified = true } catch {}
        const email = r.userInfo?.email || r.userInfo?.userEmail || r.userInfo?.mail || ""
        return {
          type: "success",
          key: apiKey,
          accountId: String(r.tenantId),
          metadata: {
            consoleCookie: r.cookie,
            tenantId: r.tenantId,
            ...(email ? { email: String(email) } : {}),
            ...(verified ? {} : { consoleVerified: false }),
          },
        }
      } catch (err) {
        return { type: "failed", error: `浏览器登录失败：${err.message}` }
      } finally {
        stopBrowserLogin(state)
      }
    },
  }
}

const CLIENT_LOGIN_RESULT_PORT = Number(process.env.MAGPIE_MAAS_RESULT_PORT || 17842)
const CLIENT_LOGIN_HELPER_PORT = Number(process.env.MAGPIE_MAAS_HELPER_PORT || 37841)
const pendingClientLogins = new Map()
const clientLoginStatuses = new Map()
const CLIENT_LOGIN_STATUS_TTL_MS = 10 * 60 * 1000
const CLIENT_LOGIN_STATUS_LIMIT = 200
let clientLoginServerPromise = null

function clientLoginHelperPort() {
  return Number(process.env.MAGPIE_MAAS_HELPER_PORT || CLIENT_LOGIN_HELPER_PORT || 37841)
}

function clientLoginResultPort() {
  return Number(process.env.MAGPIE_MAAS_RESULT_PORT || CLIENT_LOGIN_RESULT_PORT || 17842)
}

function setClientLoginStatus(state, status, message = "") {
  const key = String(state || "")
  if (!key) return
  const now = Date.now()
  clientLoginStatuses.set(key, { status, message: String(message || ""), updatedAt: now })
  if (clientLoginStatuses.size <= CLIENT_LOGIN_STATUS_LIMIT) return
  for (const k of clientLoginStatuses.keys()) {
    if (clientLoginStatuses.size <= CLIENT_LOGIN_STATUS_LIMIT) break
    if (k !== key) clientLoginStatuses.delete(k)
  }
}

function getClientLoginStatus(state) {
  const key = String(state || "")
  const now = Date.now()
  for (const [k, v] of clientLoginStatuses) {
    if (now - v.updatedAt > CLIENT_LOGIN_STATUS_TTL_MS) clientLoginStatuses.delete(k)
  }
  const record = clientLoginStatuses.get(key)
  if (!record) return null
  return { status: record.status, message: record.message, updatedAt: record.updatedAt }
}

function publicLoginBase(port = clientLoginResultPort()) {
  const configured = String(process.env.MAGPIE_PUBLIC_URL || "").trim()
  if (configured) return configured.replace(/\/+$/, "")
  return `http://127.0.0.1:${port}`
}

function isLoopbackBase(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase()
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1"
  } catch {
    return false
  }
}

/** 本机 Magpie 直接唤起专用无痕窗口；云端 Magpie 或显式关闭时仍走中转页。 */
function directLoginStartEnabled() {
  const flag = String(process.env.MAGPIE_MAAS_DIRECT_START ?? "").trim().toLowerCase()
  if (flag === "0" || flag === "false" || flag === "off" || flag === "no") return false
  return isLoopbackBase(publicLoginBase())
}

async function requestClientLoginWindow({ state, report }) {
  const helperUrl = `http://127.0.0.1:${clientLoginHelperPort()}/start`
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt++) {
    let response
    try {
      response = await fetch(helperUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: new URL(report).origin },
        body: JSON.stringify({ state, report }),
        signal: AbortSignal.timeout(15000),
      })
    } catch (err) {
      lastError = err
      if (attempt < 4) await sleep(300)
      continue
    }
    const json = await response.json().catch(() => null)
    if (response.ok && json?.ok) return { ok: true, already: json.already === true }
    return { ok: false, error: json?.error || `登录助手返回 HTTP ${response.status}` }
  }
  return { ok: false, error: lastError?.message || "本机登录助手没有响应" }
}

async function clientLoginHelperReady() {
  try {
    const response = await fetch(`http://127.0.0.1:${clientLoginHelperPort()}/health`, {
      signal: AbortSignal.timeout(800),
    })
    return response.ok
  } catch {
    return false
  }
}

function clientLoginHelperAutostartEnabled() {
  const flag = String(process.env.MAGPIE_MAAS_HELPER_AUTOSTART ?? "").trim().toLowerCase()
  return !(flag === "0" || flag === "false" || flag === "off" || flag === "no")
}

async function ensureClientLoginHelper() {
  if (!clientLoginHelperAutostartEnabled()) return
  if (!process.versions?.bun || !isLoopbackBase(publicLoginBase()) || await clientLoginHelperReady()) return
  try {
    const helperPath = fileURLToPath(new URL("./client-helper/maas-login-helper.mjs", import.meta.url))
    const child = spawn(process.execPath, ["run", helperPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        // 插件按需启动的助手：登录结束且空闲 5 分钟后自动退出，不长期占用端口和内存
        MAGPIE_MAAS_HELPER_IDLE_MS: process.env.MAGPIE_MAAS_HELPER_IDLE_MS || "300000",
      },
    })
    child.unref()
  } catch {
    return
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    await sleep(150)
    if (await clientLoginHelperReady()) return
  }
}

function loginStartHtml(state) {
  const helperPort = clientLoginHelperPort()
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${DISPLAY_NAME} 浏览器登录</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e5e7eb;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}.box{max-width:620px;padding:28px;border-radius:16px;background:#111827;border:1px solid #334155}h2{margin:0 0 10px;font-size:18px}p{margin:0 0 14px;color:#cbd5e1}p.hint{margin:-6px 0 16px;font-size:13px;color:#94a3b8}button{padding:8px 14px;border:0;border-radius:8px;background:#38bdf8;color:#04121f;font-weight:600;cursor:pointer}button:disabled{opacity:.55;cursor:default}</style></head>
<body><div class="box"><h2>${DISPLAY_NAME} 浏览器登录</h2><p id="st">正在启动专用无痕登录窗口…</p><p id="hint" class="hint"></p><button id="again" type="button">重新打开登录窗口</button></div>
<script>
(function () {
  var state = ${JSON.stringify(state)};
  var st = document.getElementById("st");
  var hint = document.getElementById("hint");
  var again = document.getElementById("again");
  var timer = null;
  var finished = false;

  function stopPolling() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function finish(title, text, tip, hideButton) {
    finished = true;
    stopPolling();
    document.title = title;
    st.textContent = text;
    hint.textContent = tip || "";
    if (hideButton) again.hidden = true;
  }

  function poll() {
    fetch("/__maas_login/status?state=" + encodeURIComponent(state), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || finished) return;
        if (j.status === "completed") {
          finish("登录成功 · ${DISPLAY_NAME}", j.message || "登录成功！可以关闭此页面并回到 Magpie。",
            "如果这个标签页没有自动关闭，请手动关闭它并回到 Magpie。", true);
          setTimeout(function () { try { window.close(); } catch (e) {} }, 500);
        } else if (j.status === "failed") {
          finish("登录失败 · ${DISPLAY_NAME}", j.message || "登录失败，请回到 Magpie 重新点「浏览器登录」。",
            "请回到 Magpie 重新点「浏览器登录」。", true);
        } else if (j.status === "verifying") {
          st.textContent = j.message || "已收到登录信息，正在验证…";
        } else if (j.status === "expired") {
          finish("登录请求已过期 · ${DISPLAY_NAME}", j.message || "登录请求已结束或已过期，请回到 Magpie 重新点「浏览器登录」。", "", true);
        }
      })
      .catch(function () {});
  }

  function startPolling() {
    if (!timer) timer = setInterval(poll, 1200);
  }

  function start() {
    if (finished) return;
    again.disabled = true;
    st.textContent = "正在启动专用无痕登录窗口…";
    hint.textContent = "";
    fetch("http://127.0.0.1:${helperPort}/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: state, report: location.origin + "/__maas_login/result" })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j.ok) throw new Error(j.error || ("HTTP " + r.status));
        if (finished) return;
        st.textContent = "已打开专用无痕登录窗口。请在窗口里登录 maas.antdigital.com；登录成功后本页面会自动更新。";
        hint.textContent = "不需要输入验证码。若误关了登录窗口，可点下面的「重新打开登录窗口」。";
        again.disabled = false;
      });
    }).catch(function (e) {
      if (finished) return;
      st.textContent = "启动登录窗口失败（本机登录助手 127.0.0.1:${helperPort}）：" + e.message + "。请回到 Magpie 重新点「浏览器登录」再试（本机助手由插件按需启动）。";
      again.disabled = false;
    });
    startPolling();
    setTimeout(poll, 400);
  }
  again.addEventListener("click", start);
  start();
})();
</script></body></html>`
}

function loginFinishedHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录成功 · ${DISPLAY_NAME}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e5e7eb;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}.box{max-width:620px;padding:28px;border-radius:16px;background:#111827;border:1px solid #334155}h2{margin:0 0 10px;font-size:18px}p{margin:0;color:#cbd5e1}</style></head>
<body><div class="box"><h2>${DISPLAY_NAME} 浏览器登录</h2><p>登录已完成，请回到 Magpie 查看账号与 Credits。</p></div></body></html>`
}

function deliverClientLoginResult(data) {
  const state = String(data?.state || "")
  const pending = pendingClientLogins.get(state)
  if (!pending) return false
  if (!data?.error) setClientLoginStatus(state, "verifying", "已收到登录信息，正在验证…")
  pending.resolve(data)
  return true
}

async function startClientLoginServer(port = clientLoginResultPort()) {
  const server = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1")
    if (req.method === "GET" && u.pathname === "/__maas_login/start") {
      const state = u.searchParams.get("state") || ""
      const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
      if (!pendingClientLogins.has(state)) {
        if (getClientLoginStatus(state)?.status === "completed") {
          res.writeHead(200, headers)
          res.end(loginFinishedHtml())
        } else {
          res.writeHead(404, headers)
          res.end("<h3>登录请求已过期，请回到 Magpie 重新点「浏览器登录」。</h3>")
        }
        return
      }
      res.writeHead(200, headers)
      res.end(loginStartHtml(state))
      return
    }
    if (req.method === "GET" && u.pathname === "/__maas_login/status") {
      const state = u.searchParams.get("state") || ""
      const record = getClientLoginStatus(state)
      const payload = record
        ? { status: record.status, message: record.message, updatedAt: record.updatedAt }
        : { status: "expired", message: "登录请求已结束或已过期，请回到 Magpie 重新点「浏览器登录」。" }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
      res.end(JSON.stringify(payload))
      return
    }
    if (req.method === "POST" && u.pathname === "/__maas_login/result") {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
        if (body.length > 131072) req.destroy()
      })
      req.on("end", () => {
        let data
        try { data = JSON.parse(body) } catch { data = null }
        const ok = data ? deliverClientLoginResult(data) : false
        res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
        res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: "unknown or expired login state" }))
      })
      return
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    res.end("not found")
  })
  try {
    server.listen(port, "127.0.0.1")
    await once(server, "listening")
  } catch (err) {
    if (port && err.code === "EADDRINUSE" && !process.env.MAGPIE_PUBLIC_URL?.trim()) {
      return startClientLoginServer(0)
    }
    throw err
  }
  server.unref?.()
  return server
}

/**
 * 浏览器登录：本机直启专用窗口，云端或回退时走中转页。
 *
 * 本机 Magpie 下直接调用本机登录助手 127.0.0.1:37841/start，由助手打开唯一的专用无痕
 * Chrome/Edge 窗口，并返回 opened:true，Magpie 就不会再打开中转页。
 * 云端 Magpie 访问不到用户电脑的回环地址，仍由用户在电脑上打开 /__maas_login/start 中转页，
 * 页面再调用本机助手。助手登录后自动读 localStorage(dtmaas_user_info) 和 Network.getCookies，
 * 把结果 POST 回 /__maas_login/result。本函数等待结果并走原来的 credit overview 验证。
 */
async function clientBrowserLoginAuthorize(inputs) {
  const apiKey = String(inputs?.apiKey || "").trim()
  if (!apiKey) throw new Error("请先填 DTMaaS API Key（和 API Key 登录同一个 Key）")
  await ensureClientLoginHelper()
  clientLoginServerPromise ??= startClientLoginServer().catch((err) => {
    clientLoginServerPromise = null
    throw err
  })
  const server = await clientLoginServerPromise
  const state = randomBytes(16).toString("hex")
  let resolveResult
  const promise = new Promise((resolve) => { resolveResult = resolve })
  pendingClientLogins.set(state, { resolve: resolveResult, promise })
  setClientLoginStatus(state, "pending", "等待在专用无痕窗口里完成登录…")
  const publicBase = publicLoginBase(server.address().port)
  const url = `${publicBase}/__maas_login/start?state=${state}`

  let opened = false
  if (directLoginStartEnabled()) {
    const started = await requestClientLoginWindow({ state, report: `${publicBase}/__maas_login/result` })
    opened = started.ok
    if (!opened) {
      // 直启失败时退回中转页流程，页面会把助手的错误显示出来并允许重试
      setClientLoginStatus(state, "pending", "正在启动专用无痕登录窗口…")
    }
  }

  return {
    url,
    opened,
    instructions: opened
      ? "已打开专用无痕登录窗口。请在窗口里登录 maas.antdigital.com 控制台；登录成功后会自动读取 Cookie 和租户 ID，窗口自动关闭并完成登录（不需要输入验证码或粘贴 Cookie）。若窗口被误关，可点下方登录链接重新打开。"
      : "已打开登录页面，它会启动一个专用无痕 Chrome/Edge 窗口。请在窗口里登录 maas.antdigital.com 控制台；登录成功后会自动读取 Cookie 和租户 ID 并完成，不需要输入验证码或粘贴 Cookie。",
    method: "auto",
    async callback(_code, opts = {}) {
      const signal = opts?.signal
      let onAbort
      let timer
      const fail = (message) => {
        setClientLoginStatus(state, "failed", message)
        return { type: "failed", error: message }
      }
      try {
        if (signal?.aborted) return fail("已取消浏览器登录")
        const result = await Promise.race([
          promise,
          new Promise((resolve) => { onAbort = () => resolve({ __aborted: true }); signal?.addEventListener("abort", onAbort, { once: true }) }),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), 300000); timer.unref?.() }),
        ])
        if (result.__aborted) return fail("已取消浏览器登录")
        if (result.__timeout) return fail("浏览器登录超时：请重新点「浏览器登录」")
        if (result.error) return fail(`浏览器登录失败：${result.error}`)
        const tenantId = String(result.tenantId || "").trim()
        const cookie = String(result.cookie || "").trim()
        if (!tenantId || !cookie) return fail("本机登录助手没有读到 tenantId 或控制台 Cookie，请重试")
        try {
          await fetchCreditOverview(tenantId, cookie)
        } catch (err) {
          return fail(`控制台验证失败：${err?.message || String(err)}。请重新点「浏览器登录」再试。`)
        }
        const email = String(result.email || "").trim()
        setClientLoginStatus(state, "completed", "登录成功！可以关闭此页面并回到 Magpie。")
        return {
          type: "success",
          key: apiKey,
          accountId: tenantId,
          metadata: { consoleCookie: cookie, tenantId, ...(email ? { email } : {}) },
        }
      } catch (err) {
        return fail(`浏览器登录失败：${err?.message || String(err)}`)
      } finally {
        pendingClientLogins.delete(state)
        if (signal && onAbort) signal.removeEventListener("abort", onAbort)
        if (timer) clearTimeout(timer)
      }
    },
  }
}

export default async function MaasPlugin(_input, _options) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      icon: manifest.magpie.icon,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "DTMaaS API Key",
          placeholder: "sk-...（maas.antdigital.com 控制台 › API Key）",
        },
        {
          type: "oauth",
          label: "浏览器登录（自动打开专用无痕窗口）",
          prompts: [
            {
              type: "text",
              key: "apiKey",
              message: "DTMaaS API Key（和 API Key 登录用同一个 Key，登录成功后会合并到这个账号）",
              placeholder: "sk-...",
            },
          ],
          authorize: clientBrowserLoginAuthorize,
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return {}
        return { baseURL: API_BASE, apiKey: auth.key }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return { windows: [] }
        const md = auth.metadata || {}
        const cookie = String(md.consoleCookie || md.cookie || "").trim()
        const tenantId = String(md.tenantId || "").trim()
        if (!cookie || !tenantId) {
          return {
            windows: [],
            error: "还没有控制台会话：点「浏览器登录（自动获取 Cookie / 租户 ID）」授权一次，就能读剩余积分",
          }
        }
        try {
          const d = await fetchCreditOverview(tenantId, cookie)
          return usageFromOverview(d, tenantId)
        } catch (err) {
          const msg = looksLikeConsoleSessionMissing(err)
            ? "控制台 Cookie 已失效或没有权限（HTTP 403）"
            : `剩余积分读取失败：${err.message}`
          return { windows: [], error: msg }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth
        if (auth?.type !== "api") return provider?.models || {}
        try {
          // 模型列表与「免费」标记并行拉取；免费接口失败时保留上一次的免费标记，不影响模型列表本身
          const [list, freeNames] = await Promise.all([
            listModels(auth.key),
            fetchFreeModelNames().catch(() => null),
          ])
          if (!list.length) return provider?.models || {}
          const prev = provider?.models || {}
          const out = {}
          for (const m of list) {
            const old = prev[m.id]
            const isFree = freeNames ? freeNames.has(String(m.id).toLowerCase()) : Boolean(old?.free)
            const obj = normalizeModel(m, old, isFree)
            if (obj) out[obj.id] = obj
          }
          return Object.keys(out).length ? out : (provider?.models || {})
        } catch (err) {
          const fallback = Object.assign({}, provider?.models || {})
          fallback[Symbol.for("magpie.fellBack")] = true
          fallback[Symbol.for("magpie.fellBackWhy")] = `DTMaaS 模型列表获取失败：${err.message}`
          return fallback
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  API_BASE,
  OPENAI_MODELS_URL,
  CONSOLE_BASE,
  FREE_MODELS_URL,
  fetchAnthropicModels,
  fetchOpenAIModels,
  fetchFreeModelNames,
  listModels,
  normalizeModel,
  usageFromOverview,
  fetchCreditOverview,
  unwrapConsole,
  findBrowser,
  getFreePort,
  openCdp,
  startBrowserLogin,
  stopBrowserLogin,
  getBrowserPage,
  waitForBrowserLogin,
  readBrowserCookie,
  browserLoginAuthorize,
  clientBrowserLoginAuthorize,
  CLIENT_LOGIN_RESULT_PORT,
  CLIENT_LOGIN_HELPER_PORT,
  clientLoginHelperPort,
  clientLoginResultPort,
  publicLoginBase,
  directLoginStartEnabled,
  requestClientLoginWindow,
  getClientLoginStatus,
  ensureClientLoginHelper,
  deliverClientLoginResult,
  loginStartHtml,
  async stopClientLoginServer() {
    const pending = clientLoginServerPromise
    clientLoginServerPromise = null
    if (pending) (await pending).close()
  },
}
