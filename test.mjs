import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import MaasPlugin, { _internal } from "./index.mjs"

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("config 声明 dtmaas 供应商与 OpenAI 兼容接口", async () => {
  const hooks = await MaasPlugin({})
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.dtmaas.name, "DTMaaS · Sukiyra")
  assert.match(hooks.auth.icon, /^data:image\/svg\+xml;base64,/)
  assert.equal(cfg.provider.dtmaas.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.dtmaas.api, "https://maas-api.antdigital.com/v1")
  assert.equal(hooks.auth.provider, "dtmaas")
  assert.equal(hooks.provider.id, "dtmaas")
})

test("provider.models 走 Anthropic 兼容 /v1/models 并翻页、映射 limit/name", async () => {
  const seen = []
  const orig = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization })
    const u = new URL(String(url))
    if (u.pathname.includes("/model-service/public/page-list")) {
      return jsonResponse({ success: true, data: { total: 1, items: [{ name: "m-one" }] } })
    }
    if (!u.searchParams.get("after_id")) {
      return jsonResponse({
        data: [
          { type: "model", id: "m-one", display_name: "Model One", created_at: "2026-08-01T00:00:00Z", max_input_tokens: 128000, max_tokens: 8192 },
        ],
        first_id: "m-one",
        last_id: "m-one",
        has_more: true,
      })
    }
    return jsonResponse({
      data: [
        { type: "model", id: "m-two", display_name: "Model Two", created_at: "2026-09-01T00:00:00Z", max_input_tokens: 256000, max_tokens: 16384 },
      ],
      first_id: "m-two",
      last_id: "m-two",
      has_more: false,
    })
  }
  try {
    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.deepEqual(Object.keys(out).sort(), ["m-one", "m-two"])
    assert.equal(out["m-one"].name, "Model One")
    assert.equal(out["m-one"].limit.context, 128000)
    assert.equal(out["m-one"].limit.output, 8192)
    assert.equal(out["m-one"].release_date, "2026-08-01")
    assert.equal(out["m-two"].limit.context, 256000)
    const apiCalls = seen.filter((s) => s.url.includes("/v1/models"))
    assert.equal(apiCalls.length, 2)
    assert.equal(new URL(apiCalls[0].url).searchParams.get("limit"), "100")
    assert.equal(apiCalls[0].auth, "Bearer sk-test")
    assert.match(apiCalls[1].url, /after_id=m-one/)
    assert.equal(out["m-one"].free, true)
    assert.equal(out["m-one"].tag, "限时免费")
    assert.equal(out["m-two"].free, undefined)
    assert.equal(out["m-two"].tag, undefined)
  } finally {
    globalThis.fetch = orig
  }
})

test("fetchFreeModelNames 读模型市场 ?free=true，并在 provider.models 中给免费模型标 free/tag", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    if (String(url).includes("/model-service/public/page-list")) {
      return jsonResponse({ success: true, data: { total: 2, items: [{ name: "free-model" }, { name: "LingDT-Decision-Fast-1.0" }] } })
    }
    return jsonResponse({ data: [
      { id: "free-model", display_name: "Free Model", max_input_tokens: 1000, max_tokens: 100 },
      { id: "paid-model", display_name: "Paid Model", max_input_tokens: 2000, max_tokens: 200 },
    ], has_more: false })
  }
  try {
    const names = await _internal.fetchFreeModelNames()
    assert.deepEqual([...names].sort(), ["free-model", "lingdt-decision-fast-1.0"])
    const freeUrl = new URL(seen.find((u) => u.includes("/model-service/public/page-list")))
    assert.equal(freeUrl.searchParams.get("free"), "true")
    assert.equal(freeUrl.searchParams.get("pageSize"), "100")

    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out["free-model"].free, true)
    assert.equal(out["free-model"].tag, "限时免费")
    assert.equal(out["paid-model"].free, undefined)
    assert.equal(out["paid-model"].tag, undefined)
  } finally {
    globalThis.fetch = orig
  }
})

test("免费接口失败时保留上次的免费标记，不影响模型列表刷新", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/model-service/public/page-list")) return jsonResponse({ error: "down" }, 500)
    return jsonResponse({ data: [{ id: "free-model", display_name: "Free Model" }], has_more: false })
  }
  try {
    const hooks = await MaasPlugin({})
    const prev = { models: { "free-model": { id: "free-model", name: "Free Model", free: true, tag: "限时免费" } } }
    const out = await hooks.provider.models(prev, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out["free-model"].free, true)
    assert.equal(out["free-model"].tag, "限时免费")
  } finally {
    globalThis.fetch = orig
  }
})

test("provider.models 在 Anthropic 接口失败时回退 OpenAI compatible-mode 列表", async () => {
  const orig = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes("/v1/models") && !String(url).includes("compatible-mode")) {
      return jsonResponse({ error: { message: "nope" } }, 404)
    }
    return jsonResponse({ object: "list", data: [{ id: "fallback-1", object: "model", created: 1754006400, owned_by: "system" }], has_more: false })
  }
  try {
    const hooks = await MaasPlugin({})
    const out = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "sk-test" } })
    assert.ok(urls.some((u) => u.includes("compatible-mode/v1/models")))
    assert.equal(out["fallback-1"].name, "fallback-1")
    assert.ok(out["fallback-1"].release_date)
  } finally {
    globalThis.fetch = orig
  }
})

test("provider.models 全部失败时标记 magpie.fellBack 并保留旧列表", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: "boom" } }, 500)
  try {
    const hooks = await MaasPlugin({})
    const prev = { models: { old: { id: "old", name: "Old" } } }
    const out = await hooks.provider.models(prev, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.match(out[Symbol.for("magpie.fellBackWhy")], /模型列表获取失败/)
    assert.equal(out.old.name, "Old")
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 读控制台 credit plan overview 并给出 Credits 余额", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), cookie: init?.headers?.Cookie })
    return jsonResponse({
      success: true,
      data: {
        totalCredit: 100000,
        totalRemainingCredit: 72000,
        totalConsumedCredit: 28000,
        monthlyConsumedCredit: 1200,
        activePackages: [
          { packageDisplayName: "MaaS 进阶版 Credit 套餐", totalCredit: 100000, remainingCredit: 72000, usedCredit: 28000, expireTime: "2026-12-30" },
        ],
      },
    })
  }
  try {
    const hooks = await MaasPlugin({})
    const getAuth = async () => ({ type: "api", key: "sk-test", metadata: { consoleCookie: "sid=abc", tenantId: "tenant-1" } })
    const u = await hooks.auth.usage(getAuth)
    assert.equal(u.windows[0].name, "Credits")
    assert.equal(u.windows[0].balance, 72000)
    assert.equal(u.windows[0].balanceText, "72,000")
    assert.equal(u.windows[0].limit, 100000)
    assert.equal(u.plan, "Token Plan for Agent")
    assert.equal(seen[0].url, "https://maas.antdigital.com/api/v1/tenants/tenant-1/credit/plan/overview")
    assert.equal(seen[0].cookie, "sid=abc")
  } finally {
    globalThis.fetch = orig
  }
})

test("auth.usage 没有控制台 Cookie 时给出提示且不报错", async () => {
  const hooks = await MaasPlugin({})
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: {} }))
  assert.deepEqual(u.windows, [])
  assert.match(u.error, /浏览器登录/)
})

test("auth.methods: API Key 方式不再要手填 Cookie；另有浏览器登录 oauth 方式", async () => {
  const hooks = await MaasPlugin({})
  const api = hooks.auth.methods.find((m) => m.type === "api")
  assert.ok(api)
  assert.equal(api.prompts, undefined)
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  assert.ok(oauth)
  assert.match(oauth.label, /浏览器登录/)
  assert.deepEqual(oauth.prompts.map((p) => p.key), ["apiKey"])
  assert.equal(typeof oauth.authorize, "function")
})

test("auth.usage 遇到 403 时给出 cookie 失效提示", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ success: false, errorMsg: "Forbidden", errorCode: 10002 }, 403)
  try {
    const hooks = await MaasPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", metadata: { consoleCookie: "sid=old", tenantId: "t" } }))
    assert.deepEqual(u.windows, [])
    assert.match(u.error, /403/)
  } finally {
    globalThis.fetch = orig
  }
})

test("_internal.usageFromOverview 支持没有 totalRemaining 时用 total-used 兜底", () => {
  const u = _internal.usageFromOverview({ totalCredit: 1000, totalConsumedCredit: 250 }, "t1")
  assert.equal(u.windows[0].name, "Credits")
  assert.equal(u.windows[0].limit, 1000)
  assert.equal(u.windows[0].amount, 250)
  assert.equal(u.windows[0].used, 25)
})

test("usageFromOverview 保留小数（8999.9913 → 8,999.99），并用 total-remaining 算套餐已用", () => {
  const u = _internal.usageFromOverview({
    totalCredit: 9000,
    totalRemainingCredit: 8999.9913,
    totalConsumedCredit: 0.0087,
    monthlyConsumedCredit: 0.0087,
    activePackages: [
      { packageDisplayName: "邀请奖励(被推荐人)", totalCredit: 2000, remainingCredit: 1999.9913, expireDays: 30 },
    ],
  }, "t1")
  assert.equal(u.windows[0].name, "Credits")
  assert.equal(u.windows[0].balance, 8999.9913)
  assert.equal(u.windows[0].balanceText, "8,999.99")
  assert.equal(u.windows[0].limit, 9000)
  assert.equal(u.windows[1].display, "0.01 credits")
  const pkg = u.windows[2]
  assert.equal(pkg.limit, 2000)
  assert.ok(pkg.amount > 0 && pkg.amount < 0.01)
  assert.equal(pkg.display, "1,999.99 / 2,000 credits")
  assert.ok(pkg.used > 0)
  assert.ok(pkg.resetsAt)
})

test("usageFromOverview 大额整数保持原格式，true zero 仍显示 0", () => {
  const u = _internal.usageFromOverview({ totalCredit: 13000, totalRemainingCredit: 13000, monthlyConsumedCredit: 0 }, "t1")
  assert.equal(u.windows[0].balanceText, "13,000")
  assert.equal(u.windows[1].display, "0 credits")
})

test("clientBrowserLoginAuthorize: oauth 返回 method=auto 的云端中转页面，不再让用户粘贴验证码", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  assert.equal(typeof oauth.authorize, "function")
  assert.match(oauth.label, /当前电脑的浏览器/)
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  try {
    assert.equal(flow.method, "auto")
    assert.match(flow.url, /\/__maas_login\/start\?state=[0-9a-f]{32}$/)
    assert.equal(new URL(flow.url).hostname, "127.0.0.1")
    assert.match(flow.instructions, /无痕/)
    assert.match(flow.instructions, /自动读取/)
    assert.equal(typeof flow.callback, "function")
    const page = await fetch(flow.url).then((response) => response.text())
    assert.match(page, /127\.0\.0\.1:37841\/start/)
    assert.match(page, /自动读取 Cookie/)
  } finally {
    await _internal.stopClientLoginServer()
  }
})

test("本机登录端口已被网关占用时，使用独立端口并保留各自的登录状态", async () => {
  const gateway = createServer((_request, response) => response.writeHead(404).end("not_found_error"))
  const previousPort = process.env.MAGPIE_MAAS_RESULT_PORT
  const previousUrl = process.env.MAGPIE_PUBLIC_URL
  let plugin
  try {
    gateway.listen(0, "127.0.0.1")
    await once(gateway, "listening")
    process.env.MAGPIE_MAAS_RESULT_PORT = String(gateway.address().port)
    delete process.env.MAGPIE_PUBLIC_URL
    plugin = await import("./index.mjs?occupied-port")
    const login = () => plugin._internal.clientBrowserLoginAuthorize({ apiKey: "sk-test" })
    const [first, second] = await Promise.all([login(), login()])
    assert.notEqual(new URL(first.url).port, String(gateway.address().port))
    assert.equal(new URL(first.url).origin, new URL(second.url).origin)
    assert.notEqual(first.url, second.url)
    for (const flow of [first, second]) {
      const page = await fetch(flow.url)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /DTMaaS · Sukiyra/)
      await flow.callback(undefined, { signal: AbortSignal.abort() })
      assert.equal((await fetch(flow.url)).status, 404)
    }
  } finally {
    if (previousPort === undefined) delete process.env.MAGPIE_MAAS_RESULT_PORT
    else process.env.MAGPIE_MAAS_RESULT_PORT = previousPort
    if (previousUrl === undefined) delete process.env.MAGPIE_PUBLIC_URL
    else process.env.MAGPIE_PUBLIC_URL = previousUrl
    gateway.close()
    await plugin?._internal.stopClientLoginServer()
  }
})

test("publicLoginBase 仅在显式配置时使用公网地址，本机默认直连登录中转端口", () => {
  const previous = process.env.MAGPIE_PUBLIC_URL
  try {
    delete process.env.MAGPIE_PUBLIC_URL
    assert.equal(_internal.publicLoginBase(), `http://127.0.0.1:${_internal.CLIENT_LOGIN_RESULT_PORT}`)
    process.env.MAGPIE_PUBLIC_URL = "https://magpie.example.com:7443/"
    assert.equal(_internal.publicLoginBase(), "https://magpie.example.com:7443")
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_PUBLIC_URL
    else process.env.MAGPIE_PUBLIC_URL = previous
  }
})

test("clientBrowserLoginAuthorize.callback: 等本机助手回传 tenantId+cookie → 验证控制台后自动保存 metadata", async () => {
  const orig = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) return orig(url, init)
    seen.push({ url: String(url), cookie: init?.headers?.Cookie })
    return jsonResponse({ success: true, data: { totalRemainingCredit: 123 } })
  }
  try {
    const hooks = await MaasPlugin({})
    const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
    const flow = await oauth.authorize({ apiKey: "sk-test" })
    const state = new URL(flow.url).searchParams.get("state")
    const pending = flow.callback(undefined, { signal: new AbortController().signal })
    const resultUrl = new URL("/__maas_login/result", flow.url).href
    const delivered = await fetch(resultUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state, tenantId: "t-1", cookie: "sid=abc; x=1", email: "a@b.com" }),
    }).then((r) => r.json())
    assert.equal(delivered.ok, true)
    const out = await pending
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-test")
    assert.equal(out.metadata.tenantId, "t-1")
    assert.equal(out.metadata.consoleCookie, "sid=abc; x=1")
    assert.equal(out.metadata.email, "a@b.com")
    assert.match(seen[0].url, /\/tenants\/t-1\/credit\/plan\/overview$/)
    assert.equal(seen[0].cookie, "sid=abc; x=1")
    const again = await fetch(resultUrl, {
      method: "POST",
      body: JSON.stringify({ state, tenantId: "t-1", cookie: "x" }),
    })
    assert.equal(again.status, 404)
  } finally {
    globalThis.fetch = orig
    await _internal.stopClientLoginServer()
  }
})

test("clientBrowserLoginAuthorize.callback: 本机助手报错 / 未读到 Cookie 返回 failed", async () => {
  const hooks = await MaasPlugin({})
  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  const flow = await oauth.authorize({ apiKey: "sk-test" })
  const state = new URL(flow.url).searchParams.get("state")
  const pending = flow.callback(undefined, { signal: new AbortController().signal })
  _internal.deliverClientLoginResult({ state, error: "没有等到登录" })
  const out = await pending
  assert.equal(out.type, "failed")
  assert.match(out.error, /浏览器登录失败/)
  await _internal.stopClientLoginServer()
})

test("loginStartHtml 不包含让用户手动输入验证码的输入框，而是调用本机助手", () => {
  const html = _internal.loginStartHtml("a".repeat(32))
  assert.match(html, /<title>DTMaaS · Sukiyra 浏览器登录<\/title>/)
  assert.match(html, /127\.0\.0\.1:37841\/start/)
  assert.match(html, /不需要输入验证码/)
  assert.doesNotMatch(html, /<input/)
})
