#!/usr/bin/env node
/**
 * DTMaaS · Sukiyra 本机登录助手
 *
 * 云端的 Magpie 不能直接打开用户电脑的 Chrome。这个助手监听 127.0.0.1:37841，
 * 由云端 Magpie 的登录页在用户当前浏览器里调用，然后在用户电脑上：
 *   1. 用临时 user-data-dir 启动一个全新的 Chrome/Edge 无痕窗口（CDP 调试端口）
 *   2. 打开 https://maas.antdigital.com/console/token-plan 让用户登录
 *   3. 登录成功后通过 CDP 自动读取 localStorage['dtmaas_user_info'] 和 Network.getCookies
 *   4. 把 {tenantId, cookie, email} POST 回云端 Magpie 的 /__maas_login/result
 *   5. 关闭临时浏览器窗口并删除临时配置目录
 *
 * 用法：node maas-login-helper.mjs
 * 环境变量：MAGPIE_MAAS_HELPER_PORT（默认 37841）
 *           MAGPIE_MAAS_BROWSER（Chrome/Edge 的 exe 路径）
 */

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { createServer as createNetServer } from "node:net"
import os from "node:os"
import path from "node:path"

const HELPER_PORT = Number(process.env.MAGPIE_MAAS_HELPER_PORT || 37841)
const CONSOLE_BASE = "https://maas.antdigital.com"
const LOGIN_URL = `${CONSOLE_BASE}/console/token-plan`
const LOGIN_TIMEOUT_MS = 300000
const HELPER_NAME = "magpie-maas-sukiyra-login-helper"
const LOG_PATH = path.join(os.tmpdir(), `${HELPER_NAME}.log`)
// 0 = 一直常驻（手动/云端运行）；插件按需启动时会传入空闲超时，用完后自动退出。
const IDLE_EXIT_MS = (() => {
  const n = Number(process.env.MAGPIE_MAAS_HELPER_IDLE_MS || 0)
  return Number.isFinite(n) && n > 0 ? n : 0
})()
let lastActivityAt = Date.now()
const ALLOWED_ORIGINS = new Set(
  String(process.env.MAGPIE_MAAS_ALLOWED_ORIGINS || "")
    .split(",").map((s) => s.trim()).filter(Boolean),
)

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`
  try { fs.appendFileSync(LOG_PATH, line + "\n") } catch {}
  try { console.log(line) } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isAllowedOrigin(origin) {
  if (!origin) return false
  try {
    const url = new URL(origin)
    if (url.origin !== origin || url.origin === "null") return false
    if (url.protocol === "https:") return ALLOWED_ORIGINS.has(origin)
    return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
  } catch {
    return false
  }
}

function findBrowser() {
  const candidates = []
  if (process.env.MAGPIE_MAAS_BROWSER) candidates.push(process.env.MAGPIE_MAAS_BROWSER)
  if (process.platform === "win32") {
    for (const root of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(path.join(root, "Google", "Chrome", "Application", "chrome.exe"))
      candidates.push(path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    }
    candidates.push("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
    candidates.push("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe")
    candidates.push("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
    candidates.push("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    candidates.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/microsoft-edge")
  }
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p } catch {}
  }
  return null
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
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
    try { ws = new WebSocket(wsUrl) } catch (err) { reject(err); return }
    const pending = new Map()
    let seq = 0
    let closed = false
    const failPending = (err) => {
      for (const p of pending.values()) p.reject(err)
      pending.clear()
    }
    ws.addEventListener("message", (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) } catch { return }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
        else p.resolve(msg.result)
      }
    })
    ws.addEventListener("close", () => {
      closed = true
      failPending(new Error("浏览器窗口已关闭（CDP 连接断开）"))
    })
    ws.addEventListener("open", () => resolve({
      ws,
      send(method, params = {}) {
        return new Promise((res, rej) => {
          if (closed) { rej(new Error("CDP 连接已关闭")); return }
          const id = ++seq
          pending.set(id, { resolve: res, reject: rej })
          try { ws.send(JSON.stringify({ id, method, params })) } catch (err) { pending.delete(id); rej(err) }
        })
      },
      close() { try { ws.close() } catch {} },
    }))
    ws.addEventListener("error", () => {
      const err = new Error("CDP WebSocket 连接失败")
      failPending(err)
      reject(err)
    })
  })
}

async function getBrowserPage(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!r.ok) return null
    const list = await r.json()
    return list.find((t) => t.type === "page" && String(t.url || "").includes("antdigital")) ||
      list.find((t) => t.type === "page") || null
  } catch {
    return null
  }
}

async function readBrowserCookie(cdp) {
  try { await cdp.send("Network.enable", {}) } catch {}
  const r = await cdp.send("Network.getCookies", { urls: [CONSOLE_BASE + "/", CONSOLE_BASE + "/console/token-plan"] })
  const cookies = Array.isArray(r?.cookies) ? r.cookies : []
  const m = new Map()
  for (const c of cookies) m.set(c.name, c.value)
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ")
}

async function waitForDebugPort(port, proc, timeoutMs) {
  const started = Date.now()
  let exitCode = null
  let spawnErr = null
  proc.once("exit", (code) => { exitCode = code })
  proc.once("error", (err) => { spawnErr = err })
  while (Date.now() - started < timeoutMs) {
    if (spawnErr) throw new Error(`启动浏览器失败：${spawnErr.message}`)
    if (exitCode !== null) throw new Error(`浏览器提前退出（code ${exitCode}）`)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return
    } catch {}
    await sleep(300)
  }
  throw new Error("浏览器启动超时：没有等到调试端口")
}

async function waitForLogin(job) {
  const started = Date.now()
  let cdp = null
  try {
    while (Date.now() - started < LOGIN_TIMEOUT_MS) {
      if (job.cancelled) throw new Error("已取消")
      if (job.browserClosed) throw new Error("登录窗口已关闭")
      try {
        if (!cdp) {
          const page = await getBrowserPage(job.port)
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
              if (cookie) {
                const email = info?.email || info?.userEmail || info?.mail || ""
                return { tenantId, cookie, email: String(email) }
              }
            }
          }
        }
      } catch (err) {
        try { cdp?.close() } catch {}
        cdp = null
      }
      await sleep(1500)
    }
    throw new Error("登录超时：请重新点「浏览器登录」")
  } finally {
    try { cdp?.close() } catch {}
  }
}

async function reportResult(job, payload) {
  const body = JSON.stringify({ state: job.state, ...payload })
  let lastErr = null
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(job.report, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(15000),
      })
      if (r.ok) { log(`reported state=${job.state.slice(0, 8)}… ok`); return }
      lastErr = new Error(`report HTTP ${r.status}`)
    } catch (err) {
      lastErr = err
    }
    await sleep(1000)
  }
  throw lastErr || new Error("report failed")
}

function killTree(proc) {
  try {
    if (process.platform === "win32" && proc?.pid) {
      const k = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      k.on("error", () => {})
    } else {
      try { proc?.kill() } catch {}
    }
  } catch {}
}

async function startJob(job) {
  const exe = findBrowser()
  if (!exe) throw new Error("找不到 Chrome 或 Edge 浏览器（可设环境变量 MAGPIE_MAAS_BROWSER 指向 chrome.exe）")
  const port = await getFreePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${HELPER_NAME}-`))
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--incognito",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1200,900",
    LOGIN_URL,
  ]
  const proc = spawn(exe, args, { stdio: "ignore", windowsHide: false })
  proc.on("error", () => {})
  proc.on("exit", () => {
    if (!job.completed) job.browserClosed = true
  })
  job.proc = proc
  job.port = port
  job.dir = dir
  job.exe = exe
  job.browserClosed = false
  job.completed = false
  log(`started Chrome pid=${proc.pid} port=${port} state=${job.state.slice(0, 8)}…`)

  // 后台等登录、回传结果、关窗口
  ;(async () => {
    try {
      await waitForDebugPort(port, proc, 20000)
      const result = await waitForLogin(job)
      job.completed = true
      await reportResult(job, result)
    } catch (err) {
      if (job.browserClosed || /浏览器.*(提前退出|窗口已关闭)/.test(err.message)) {
        log(`job ${job.state.slice(0, 8)}… window closed; ready to retry`)
        lastActivityAt = Date.now()
        if (jobs.get(job.state) === job) jobs.delete(job.state)
      } else {
        log(`job ${job.state.slice(0, 8)}… error: ${err.message}`)
        try { await reportResult(job, { error: err.message }) } catch {}
      }
    } finally {
      job.completed = true
      killTree(proc)
      try { await sleep(1500); fs.rmSync(dir, { recursive: true, force: true }) } catch {}
      if (jobs.get(job.state) === job) jobs.delete(job.state)
      lastActivityAt = Date.now()
    }
  })()
}

const jobs = new Map()

function corsHeaders(req, res) {
  const origin = req.headers.origin
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin)
    res.setHeader("Vary", "Origin")
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "Content-Type")
    return true
  }
  return false
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" })
  res.end(body)
}

const server = http.createServer((req, res) => {
  lastActivityAt = Date.now()
  const u = new URL(req.url || "/", "http://127.0.0.1")
  corsHeaders(req, res)
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return }
  if (req.method === "GET" && u.pathname === "/health") {
    sendJson(res, 200, { ok: true, name: HELPER_NAME, pid: process.pid, jobs: jobs.size })
    return
  }
  if (req.method === "POST" && u.pathname === "/start") {
    if (!isAllowedOrigin(req.headers.origin)) { sendJson(res, 403, { ok: false, error: "origin not allowed" }); return }
    let body = ""
    req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy() })
    req.on("end", async () => {
      try {
        const data = JSON.parse(body)
        const state = String(data.state || "")
        const report = `${req.headers.origin}/__maas_login/result`
        if (!/^[0-9a-f]{32}$/.test(state)) throw new Error("bad state")
        if (data.report !== report) throw new Error("bad report url")
        const existing = jobs.get(state)
        if (existing && !existing.browserClosed && (!existing.proc || existing.proc.exitCode === null)) {
          sendJson(res, 200, { ok: true, already: true })
          return
        }
        if (existing) jobs.delete(state)
        const job = { state, report, proc: null, port: null, dir: null, cancelled: false }
        jobs.set(state, job)
        await startJob(job)
        sendJson(res, 200, { ok: true, message: "已打开专用无痕窗口" })
      } catch (err) {
        log(`start error: ${err.message}`)
        sendJson(res, 500, { ok: false, error: err.message })
      }
    })
    return
  }
  sendJson(res, 404, { ok: false, error: "not found" })
})

server.listen(HELPER_PORT, "127.0.0.1", () => {
  log(`listening on 127.0.0.1:${HELPER_PORT}, pid=${process.pid}`)
})

if (IDLE_EXIT_MS > 0) {
  const every = Math.max(250, Math.min(30000, Math.floor(IDLE_EXIT_MS / 4)))
  const idleTimer = setInterval(() => {
    if (jobs.size > 0) return
    const idleFor = Date.now() - lastActivityAt
    if (idleFor < IDLE_EXIT_MS) return
    clearInterval(idleTimer)
    log(`idle for ${Math.round(idleFor / 1000)}s; exiting`)
    try { server.close() } catch {}
    setTimeout(() => process.exit(0), 300)
  }, every)
  idleTimer.unref?.()
}

process.on("uncaughtException", (err) => { log(`uncaughtException: ${err.stack || err.message}`) })
process.on("unhandledRejection", (err) => { log(`unhandledRejection: ${err?.stack || err}`) })
