import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyPrefix, divergenceIndex, emptyStats, fingerprint, foldRequest, formatHitPercent, presentStats } from '../lib/stats.js'
import { foldPerf } from '../lib/perf.js'

const request = {
  messages: [
    { role: 'system', content: 'You are a coding agent.' },
    { role: 'user', content: 'read a file' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'now edit it' },
  ],
  tools: [{ name: 'read', parameters: { type: 'object' } }],
}

test('相同请求 → 指纹一致 → stable', () => {
  const previous = fingerprint(request)
  assert.equal(classifyPrefix(previous, fingerprint(structuredClone(request))), 'stable')
})

test('对话往后追加消息 → stable（缓存可复用）', () => {
  const previous = fingerprint(request)
  const grown = fingerprint({
    ...request,
    messages: [...request.messages, { role: 'assistant', content: 'edited' }, { role: 'user', content: 'thanks' }],
  })
  assert.equal(classifyPrefix(previous, grown), 'stable')
})

test('工具声明变化优先于 system 变化', () => {
  const previous = fingerprint(request)
  const current = fingerprint({ ...request, tools: [{ name: 'read', parameters: { type: 'object', required: ['p'] } }], messages: [{ role: 'system', content: 'changed' }] })
  assert.equal(classifyPrefix(previous, current), 'tools')
})

test('system 变化 → system', () => {
  const previous = fingerprint(request)
  const current = fingerprint({ ...request, messages: [{ role: 'system', content: 'new prompt' }, ...request.messages.slice(1)] })
  assert.equal(classifyPrefix(previous, current), 'system')
})

test('历史被改写 → history', () => {
  const previous = fingerprint(request)
  const current = fingerprint({ ...request, messages: [...request.messages.slice(0, 2), { role: 'assistant', content: 'different' }, request.messages[3]] })
  assert.equal(classifyPrefix(previous, current), 'history')
})

test('首次请求 → first', () => {
  assert.equal(classifyPrefix(undefined, fingerprint(request)), 'first')
})

test('分叉位置可定位：改第 2 条 → index 2；追加 → null', () => {
  const previous = fingerprint(request)
  const changed = fingerprint({ ...request, messages: [...request.messages.slice(0, 2), { role: 'assistant', content: 'x' }, request.messages[3]] })
  assert.equal(divergenceIndex(previous, changed), 2)
  const grown = fingerprint({ ...request, messages: [...request.messages, { role: 'user', content: 'more' }] })
  assert.equal(divergenceIndex(previous, grown), null)
})

test('统计累计与展示：命中率按 prompt 总量算', () => {
  const stats = emptyStats()
  foldRequest(stats, {
    prefixKind: 'stable',
    usage: { inputTokens: 1000, outputTokens: 450, cacheReadTokens: 44_000, cacheWriteTokens: 0 },
    ok: true,
  })
  foldRequest(stats, { prefixKind: 'tools', usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 500 }, ok: false })
  const view = presentStats(stats)
  assert.equal(view.requests, 2)
  assert.equal(view.ok, 1)
  assert.equal(view.failed, 1)
  assert.equal(view.cacheReadTokens, 44_000)
  assert.equal(view.prefix.stable, 1)
  assert.equal(view.prefix.tools, 1)
  const expected = 44_000 / (1000 + 500 + 44_000 + 500)
  assert.ok(Math.abs(view.cacheHitRate - expected) < 1e-12)
})

test('吞吐统计来自 foldPerf：首字/速度/卡顿分别累计', () => {
  const stats = emptyStats()
  foldPerf(stats, { ttfbMs: 1200, speedTokS: 60, stalls: 1, maxGapMs: 4200, queueWaitMs: 300 })
  foldPerf(stats, { ttfbMs: 800, speedTokS: 80, stalls: 0, maxGapMs: 900, queueWaitMs: 100, aborted: true })
  const view = presentStats(stats)
  assert.equal(view.avgTtfbMs, 1000)
  assert.equal(view.avgSpeedTokS, 70)
  assert.equal(view.stalls, 1)
  assert.equal(view.maxGapMs, 4200)
  assert.equal(view.stalledRequests, 1)
  assert.equal(view.avgQueueWaitMs, 200)
})

test('没有数据时展示为 null 而不是 NaN', () => {
  const view = presentStats(undefined)
  assert.equal(view.cacheHitRate, null)
  assert.equal(view.avgTtfbMs, null)
})

test('命中率文本不把部分命中四舍五入成 100', () => {
  assert.equal(formatHitPercent(1), '100')
  assert.equal(formatHitPercent(0.9975), '99.8')
  assert.equal(formatHitPercent(0.99999), '99.999')
  assert.equal(formatHitPercent(0), '0')
  assert.equal(formatHitPercent(null), null)
})

test('presentStats 同时给出数值与文本，文本与 DSH 口径一致', () => {
  const stats = emptyStats()
  foldRequest(stats, { prefixKind: 'first', usage: { inputTokens: 500, outputTokens: 10, cacheReadTokens: 99_500, cacheWriteTokens: 0 }, ok: true })
  const view = presentStats(stats)
  assert.equal(view.cacheHitRate, 0.995)
  assert.equal(view.cacheHitText, '99.5')
})
