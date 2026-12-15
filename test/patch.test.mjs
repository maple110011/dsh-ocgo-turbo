import test from 'node:test'
import assert from 'node:assert/strict'
import { patchAdapter } from '../index.js'

function fakeAdapter() {
  return {
    seen: [],
    stream(options) {
      this.seen.push(['stream', options])
      return { [Symbol.asyncIterator]: async function* () {} }
    },
    async prepareCall() {
      return {
        model: { id: 'deepseek-v4.1-flash' },
        stream: options => {
          this.seen.push(['prepare', options])
          return { [Symbol.asyncIterator]: async function* () {} }
        },
      }
    },
  }
}

async function drain(iterable) {
  for await (const _ of iterable) { /* 触发 start() */ }
}

const call = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hello' }] }

test('stream 路径：缺 sessionId 时补上，已有则不动', async () => {
  const adapter = fakeAdapter()
  let injected = 0
  assert.equal(patchAdapter(adapter, ['opencode-go'], { onInject: () => { injected += 1 } }), true)
  await drain(adapter.stream(call))
  const first = adapter.seen[0][1]
  assert.match(first.sessionId, /^ocgo-/)
  assert.equal(injected, 1)

  await drain(adapter.stream({ ...call, sessionId: 'keep-me' }))
  assert.equal(adapter.seen[1][1].sessionId, 'keep-me')
  assert.equal(injected, 1)
})

test('prepareCall 路径同样补 id（agent loop 实际走这条）', async () => {
  const adapter = fakeAdapter()
  patchAdapter(adapter, ['opencode-go'])
  const prepared = await adapter.prepareCall()
  await drain(prepared.stream(call))
  assert.match(adapter.seen[0][1].sessionId, /^ocgo-/)
})

test('其他 provider 不受影响', async () => {
  const adapter = fakeAdapter()
  patchAdapter(adapter, ['opencode-go'])
  const other = { ...call, provider: 'deepseek-official' }
  await drain(adapter.stream(other))
  assert.equal(adapter.seen[0][1], other)
})

test('重复打补丁只重绑，不会双重包装', async () => {
  const adapter = fakeAdapter()
  assert.equal(patchAdapter(adapter, ['opencode-go']), true)
  // 热重载时模块实例换新、适配器实例不变：第二次只更新 provider 集合与 hooks。
  assert.equal(patchAdapter(adapter, ['opencode-go']), true)
  await drain(adapter.stream(call))
  assert.equal(adapter.seen.length, 1)
})
test('工具顺序归一到按名字排序，内容不变', async () => {
  const adapter = fakeAdapter()
  patchAdapter(adapter, ['opencode-go'], { stableTools: true })
  const tools = [{ name: 'write', parameters: {} }, { name: 'read', parameters: {} }, { name: 'bash', parameters: {} }]
  await drain(adapter.stream({ ...call, tools }))
  const seen = adapter.seen[0][1].tools
  assert.deepEqual(seen.map(tool => tool.name), ['bash', 'read', 'write'])
  assert.equal(seen.length, tools.length)
})

test('辅助 purpose 换到独立车道，对话请求保持自己的 sessionId', async () => {
  const adapter = fakeAdapter()
  patchAdapter(adapter, ['opencode-go'], { auxPurposes: new Set(['session-title', 'auto-review']) })
  await drain(adapter.stream({ ...call, sessionId: 'chat-1' }))
  await drain(adapter.stream({ ...call, sessionId: 'chat-1', purpose: 'session-title' }))
  const chat = adapter.seen[0][1]
  const title = adapter.seen[1][1]
  assert.equal(chat.sessionId, 'chat-1')
  assert.match(title.sessionId, /^ocgo-aux-/)
  assert.notEqual(title.sessionId, 'chat-1')
  // 同一对话的同类辅助调用必须稳定复用同一条车道（重试不换路）。
  await drain(adapter.stream({ ...call, sessionId: 'chat-1', purpose: 'session-title' }))
  assert.equal(adapter.seen[2][1].sessionId, title.sessionId)
  // compaction 不在车道表里：保留对话会话 id 以复用大前缀缓存。
  await drain(adapter.stream({ ...call, sessionId: 'chat-1', purpose: 'compaction' }))
  assert.equal(adapter.seen[3][1].sessionId, 'chat-1')
})

test('辅助调用走独立的并发池', async () => {
  const adapter = fakeAdapter()
  const used = []
  const makeLimiter = name => ({ take: async () => { used.push(name); return () => {} } })
  patchAdapter(adapter, ['opencode-go'], {
    auxPurposes: new Set(['session-title']),
    limiter: makeLimiter('chat'),
    auxLimiter: makeLimiter('aux'),
  })
  await drain(adapter.stream({ ...call, sessionId: 'chat-1' }))
  await drain(adapter.stream({ ...call, sessionId: 'chat-1', purpose: 'session-title' }))
  assert.deepEqual(used, ['chat', 'aux'])
})
