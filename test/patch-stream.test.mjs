import test from 'node:test'
import assert from 'node:assert/strict'
import { patchAdapter } from '../index.js'

function streamingAdapter(chunks) {
  return {
    calls: [],
    stream(options) {
      this.calls.push(['stream', options])
      return (async function* () {
        for (const item of chunks) yield item
      })()
    },
    async prepareCall() {
      return {
        model: { id: 'deepseek-v4.1-flash' },
        stream: options => {
          this.calls.push(['prepare', options])
          return (async function* () {
            for (const item of chunks) yield item
          })()
        },
      }
    },
  }
}

const request = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }
const chunks = [
  { type: 'text-delta', index: 0, text: 'hello' },
  { type: 'usage', usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

test('补丁后 chunk 原样透传、sessionId 注入、perf 被上报', async () => {
  const adapter = streamingAdapter(chunks)
  const reports = []
  patchAdapter(adapter, ['opencode-go'], {
    stallGapMs: 10,
    onPerf: report => reports.push(report),
  })
  const seen = []
  for await (const item of adapter.stream(request)) seen.push(item.type)
  assert.deepEqual(seen, ['text-delta', 'usage', 'finish'])
  assert.match(adapter.calls[0][1].sessionId, /^ocgo-/)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].outputTokens, 7)
  assert.ok(reports[0].ttfbMs >= 0)
})

test('prepareCall 路径同样透传并测量（agent loop 走这条）', async () => {
  const adapter = streamingAdapter(chunks)
  const reports = []
  patchAdapter(adapter, ['opencode-go'], { stallGapMs: 10, onPerf: report => reports.push(report) })
  const prepared = await adapter.prepareCall()
  const seen = []
  for await (const item of prepared.stream(request)) seen.push(item.type)
  assert.deepEqual(seen, ['text-delta', 'usage', 'finish'])
  assert.equal(reports.length, 1)
})

test('并发闸门限制同时打开的流数量', async () => {
  let active = 0
  let peak = 0
  const slowChunks = [
    { type: 'text-delta', index: 0, text: 'a' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const adapter = {
    stream() {
      return (async function* () {
        active += 1
        peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        for (const item of slowChunks) yield item
        active -= 1
      })()
    },
  }
  const { createLimiter } = await import('../lib/perf.js')
  patchAdapter(adapter, ['opencode-go'], { limiter: createLimiter(1), stallGapMs: 10 })
  await Promise.all([1, 2, 3].map(async () => {
    for await (const _ of adapter.stream(request)) { /* drain */ }
  }))
  assert.equal(peak, 1)
})

test('首块停顿：返回可重试 TIMEOUT，且不会把请求挂死', async () => {
  const adapter = {
    stream() {
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }
    },
  }
  const stalls = []
  patchAdapter(adapter, ['opencode-go'], { stallAbortMs: 20, onStall: detail => stalls.push(detail) })
  const seen = []
  for await (const item of adapter.stream(request)) seen.push(item)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, 'finish')
  assert.equal(seen[0].reason.failure.code, 'TIMEOUT')
  assert.equal(stalls.length, 1)
})
test('辅助车道的改写不改变统计归属：perf 仍记在对话会话 id 上', async () => {
  const adapter = streamingAdapter(chunks)
  const reports = []
  patchAdapter(adapter, ['opencode-go'], {
    stallGapMs: 10,
    auxPurposes: new Set(['session-title']),
    onPerf: report => reports.push(report),
  })
  for await (const _ of adapter.stream({ ...request, sessionId: 'chat-9', purpose: 'session-title' })) { /* drain */ }
  assert.match(adapter.calls[0][1].sessionId, /^ocgo-aux-/)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].sessionId, 'chat-9')
})
