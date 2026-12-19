// 可选冒烟测试：需要本机有 Chrome / Edge。会弹出专用浏览器窗口，跑完自动关。
// 用 CDP 模拟「登录后」状态（写 localStorage dtmaas_user_info + cookie），
// 验证 waitForBrowserLogin 能自动读到 tenantId 和 Cookie。
//
//   node smoke-browser-login.mjs
import { _internal } from "./index.mjs"

const { startBrowserLogin, stopBrowserLogin, waitForBrowserLogin, getBrowserPage, openCdp } = _internal

const state = await startBrowserLogin({ profileDir: `${process.env.TEMP}\\magpie-maas-sukiyra-smoke-profile` })
console.log("browser started pid", state.proc.pid, "port", state.port)

try {
  await new Promise((r) => setTimeout(r, 3000))
  const page = await getBrowserPage(state.port)
  console.log("page:", page && page.url)
  const cdp = await openCdp(page.webSocketDebuggerUrl)
  const ev = await cdp.send("Runtime.evaluate", { expression: "location.href", returnByValue: true })
  console.log("href:", ev.result.value)
  await cdp.send("Runtime.evaluate", {
    expression: `localStorage.setItem('dtmaas_user_info', JSON.stringify({tenantId:'tenant-smoke',userId:'user-smoke',email:'smoke@example.com'})); 'ok'`,
    returnByValue: true,
  })
  await cdp.send("Network.setCookie", { name: "smoke_cookie", value: "1", url: "https://maas.antdigital.com/" })
  cdp.close()
  const r = await waitForBrowserLogin(state, { timeoutMs: 30000, intervalMs: 500 })
  console.log("waitForBrowserLogin ok=" + r.ok + " tenantId=" + r.tenantId + " cookie=" + r.cookie)
  if (!r.ok) process.exitCode = 1
} finally {
  stopBrowserLogin(state)
}
