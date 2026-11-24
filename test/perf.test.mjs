import test from 'node:test'
import assert from 'node:assert/strict'
import { createLimiter, foldPerf, observeStream } from '../lib/perf.js'
import { emptyStats } from '../lib/stats.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function chunk(type, extra = {}) {
  return { type, ...extra }
}

function fakeStream(steps) {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const step of steps) yield step
    },
  }
}

test('并发闸门：上限内的直接放行，超出的按 FIFO 排队', async () => {
  const limiter = createLimiter(2)
  const release1 = await limiter.take()
  const release2 = await limiter.take()
  assert.equal(limiter.active, 2)

  let third = false
  const waiting = limiter.take().then(release => {
    third = true
    return release
  })
  await sleep(10)
  assert.equal(third, false)
  assert.equal(limiter.queued, 1)

  release1()
  const release3 = await waiting
  assert.equal(third, true)
  assert.equal(limiter.active, 2)
  release2()
  release3()
  assert.equal(limiter.active, 0)
})

test('排队时取消：不会占槽位，且拒绝为 AbortError', async () => {
  const limiter = createLimiter(1)
  const release = await limiter.take()
  const controller = new AbortController()
  const waiting = limiter.take(controller.signal)
  controller.abort()
  await assert.rejects(waiting, error => error.name === 'AbortError')
  assert.equal(limiter.queued, 0)
  release()
  assert.equal(limiter.active, 0)
})

test('观测：首字、解码时长、速度、块间隔卡顿都能算出来', async () => {
  const reports = []
  const slow = {
    [Symbol.asyncIterator]: async function* () {
      yield chunk('block-start', { index: 0, blockType: 'text' })
      await sleep(140)
      yield chunk('text-delta', { index: 0, text: 'hello' })
      await sleep(140)
      yield chunk('text-delta', { index: 0, text: ' world' })
      yield chunk('usage', { usage: { inputTokens: 10, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 } })
      yield chunk('finish', { reason: { kind: 'stop' } })
    },
  }
  const stream = observeStream({ start: () => slow, stallGapMs: 10, onReport: report => reports.push(report) })
  const seen = []
  for await (const item of stream) seen.push(item.type)
  assert.deepEqual(seen, ['block-start', 'text-delta', 'text-delta', 'usage', 'finish'])
  assert.equal(reports.length, 1)
  const report = reports[0]
  assert.ok(report.ttfbMs >= 0)
  assert.ok(report.decodeMs >= 250)
  assert.equal(report.chunks, 5)
  assert.equal(report.buffered, false)
  assert.ok(report.stalls >= 1, `expected stalls, got ${JSON.stringify(report)}`)
  assert.ok(report.maxGapMs >= 10)
  assert.equal(report.outputTokens, 200)
  assert.ok(report.speedTokS > 0)
})

test('整段下发：块很少且输出很长时标 buffered，不报假速度', async () => {
  const reports = []
  const burst = {
    [Symbol.asyncIterator]: async function* () {
      yield chunk('text-delta', { index: 0, text: 'all at once' })
      yield chunk('usage', { usage: { inputTokens: 10, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 } })
      yield chunk('finish', { reason: { kind: 'stop' } })
    },
  }
  const stream = observeStream({ start: () => burst, stallGapMs: 3_000, onReport: report => reports.push(report) })
  for await (const _ of stream) { /* drain */ }
  assert.equal(reports[0].buffered, true)
  assert.equal(reports[0].speedTokS, undefined)
})

test('首块超时：转成可重试的 TIMEOUT finish，并触发 onStall', async () => {
  const stalls = []
  const reports = []
  const hung = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise(() => {}),
      return: async () => ({ done: true, value: undefined }),
    }),
  }
  const stream = observeStream({
    start: () => hung,
    stallAbortMs: 20,
    onStall: detail => stalls.push(detail),
    onReport: report => reports.push(report),
  })
  const seen = []
  for await (const item of stream) seen.push(item)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, 'finish')
  assert.equal(seen[0].reason.kind, 'error')
  assert.equal(seen[0].reason.failure.code, 'TIMEOUT')
  assert.equal(stalls.length, 1)
  assert.equal(reports[0].aborted, true)
})

test('折叠：卡顿/速度/队列等待/中止分别累计', () => {
  const stats = emptyStats()
  foldPerf(stats, { ttfbMs: 500, speedTokS: 50, stalls: 2, maxGapMs: 5000, queueWaitMs: 120 })
  foldPerf(stats, { ttfbMs: 700, speedTokS: 70, stalls: 1, maxGapMs: 1500, queueWaitMs: 80, aborted: true })
  assert.equal(stats.ttfbSamples, 2)
  assert.equal(stats.speedSamples, 2)
  assert.equal(stats.stalls, 3)
  assert.equal(stats.maxGapMs, 5000)
  assert.equal(stats.stalledRequests, 1)
  assert.equal(stats.queueWaitMsSum, 200)
})
