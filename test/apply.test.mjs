import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function fakeCtx(adapter) {
  const handlers = new Map()
  const routes = []
  const ctx = {
    get(name) {
      if (name === 'llm') return { adapters: new Map([['opencode-go', { adapter }]]) }
      if (name === 'credentials') return { resolve: async () => ({ value: 'test-key' }) }
      return undefined
    },
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
    },
    effect(fn) { fn() },
    inject(_deps, fn) {
      fn({
        webServer: { register: route => { routes.push(route); return () => {} } },
        effect: f => f(),
      })
    },
  }
  return { ctx, handlers, routes }
}

function stateHandler(routes) {
  const route = routes.find(item => item.path === '/ocgo-turbo')
  assert.ok(route, 'state route registered')
  return route.handler
}

async function readState(handler, url) {
  let body = ''
  const res = {
    writeHead() {},
    setHeader() {},
    end(chunk) { if (chunk !== undefined) body += chunk },
  }
  await handler({ method: 'GET', url, headers: {}, }, res)
  return JSON.parse(body)
}

const chunks = [
  { type: 'text-delta', index: 0, text: 'ok' },
  { type: 'usage', usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 9000, cacheWriteTokens: 0 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

test('apply 全链路：补丁已挂上，顺序抖动记为 tools-order 且 healed，/state 有新字段', async () => {
  const seen = []
  const adapter = {
    config: {},
    stream(options) {
      seen.push(options)
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const { ctx, handlers, routes } = fakeCtx(adapter)
  const storageDir = mkdtempSync(join(tmpdir(), 'ocgo-apply-'))
  apply(ctx, {
    providers: ['opencode-go'],
    storageDir,
    quota: { enabled: false },
    ring: { enabled: false },
    concurrency: 2,
    auxConcurrency: 1,
    stall: { abortMs: 0 },
  })

  const middleware = handlers.get('llm/stream')[0]
  assert.ok(middleware, 'llm/stream middleware registered')

  const base = {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    sessionId: 'chat-1',
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    tools: [{ name: 'read', parameters: {} }, { name: 'bash', parameters: {} }],
  }
  // 第一轮：两个工具
  const first = middleware(base, () => adapter.stream(base))
  for await (const _ of first) { /* drain */ }
  // 第二轮：同一集合只是顺序反了 → tools-order，且 usage 全命中 → healed
  const reordered = { ...base, tools: [{ name: 'bash', parameters: {} }, { name: 'read', parameters: {} }] }
  const second = middleware(reordered, () => adapter.stream(reordered))
  for await (const _ of second) { /* drain */ }

  // 适配器收到的是排好序的工具
  assert.deepEqual(seen[1].tools.map(tool => tool.name), ['bash', 'read'])

  const state = await readState(stateHandler(routes), '/ocgo-turbo/state?session=chat-1')
  assert.equal(state.ok, true)
  assert.equal(state.patched, true)
  assert.equal(state.perfConfig.stableTools, true)
  assert.deepEqual(state.perfConfig.auxLanes, ['session-title', 'auto-review'])
  assert.equal(state.perfConfig.auxConcurrency, 1)
  assert.equal(state.stats.session.requests, 2)
  assert.equal(state.stats.session.prefix.toolsOrder, 1)
  assert.equal(state.stats.session.healed, 1)
  assert.equal(state.stats.session.repaidTokens, 0)
  assert.equal(state.stats.session.lastChange.kind, 'tools-order')
  assert.equal(state.stats.session.lastChange.orderOnly, true)
})

test('apply 后辅助 purpose 换车道，且 /state 不把辅助请求单独记账', async () => {
  const seen = []
  const adapter = {
    config: {},
    stream(options) {
      seen.push(options)
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const { ctx, handlers, routes } = fakeCtx(adapter)
  const storageDir = mkdtempSync(join(tmpdir(), 'ocgo-apply-'))
  apply(ctx, {
    providers: ['opencode-go'],
    storageDir,
    quota: { enabled: false },
    ring: { enabled: false },
    stall: { abortMs: 0 },
  })
  const middleware = handlers.get('llm/stream')[0]
  const request = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 'chat-2', messages: [{ role: 'user', content: 'hi' }] }
  for await (const _ of middleware(request, () => adapter.stream(request))) { /* drain */ }
  const title = { ...request, purpose: 'session-title' }
  for await (const _ of middleware(title, () => adapter.stream(title))) { /* drain */ }
  assert.equal(seen[0].sessionId, 'chat-2')
  assert.match(seen[1].sessionId, /^ocgo-aux-/)
  const state = await readState(stateHandler(routes), '/ocgo-turbo/state?session=chat-2')
  // 两条请求都记在对话名下（辅助车道不另立账本）
  assert.equal(state.stats.session.requests, 2)
})
