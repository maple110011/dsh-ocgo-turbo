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
