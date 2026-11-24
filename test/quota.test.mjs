import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchUsage, parseUsage, remaining } from '../lib/quota.js'

const body = {
  usage: {
    rolling: { status: 'ok', percent: 24, resetsAt: '2026-11-24T11:35:13.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-30T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 3, resetsAt: '2026-12-24T06:27:54.000Z' },
  },
}

test('解析合法余量', () => {
  const usage = parseUsage(body)
  assert.equal(usage.rolling.percent, 24)
  assert.equal(usage.weekly.status, 'rate-limited')
})

test('拒绝缺窗口 / 越界百分比 / 坏时间', () => {
  assert.throws(() => parseUsage({ usage: { rolling: body.usage.rolling, weekly: body.usage.weekly } }))
  assert.throws(() => parseUsage({ usage: { ...body.usage, rolling: { ...body.usage.rolling, percent: 101 } } }))
  assert.throws(() => parseUsage({ usage: { ...body.usage, rolling: { ...body.usage.rolling, resetsAt: 'not-a-date' } } }))
  assert.throws(() => parseUsage({ usage: { ...body.usage, rolling: { ...body.usage.rolling, status: 'weird' } } }))
})

test('剩余量 = 100 - 已用；限流窗口为 0', () => {
  const view = remaining(parseUsage(body))
  assert.equal(view.rolling.remainingPercent, 76)
  assert.equal(view.weekly.remainingPercent, 0)
  assert.equal(view.monthly.resetsAt, '2026-12-24T06:27:54.000Z')
})

test('fetchUsage 带上 Bearer 并打到 /usage', async () => {
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const usage = await fetchUsage({ baseURL: 'https://opencode.ai/inference/go/v1/', apiKey: 'secret', fetchImpl })
  assert.equal(seen.url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(seen.init.headers.Authorization, 'Bearer secret')
  assert.equal(usage.rolling.percent, 24)
})

test('HTTP 错误收敛成 reason，不泄露密钥', async () => {
  const fetchImpl = async () => new Response('nope', { status: 403 })
  await assert.rejects(
    () => fetchUsage({ baseURL: 'https://opencode.ai/inference/go/v1', apiKey: 'secret', fetchImpl }),
    error => {
      assert.equal(error.reason, 'auth')
      assert.ok(!String(error.message).includes('secret'))
      return true
    },
  )
})

test('非 JSON 收敛成 parse', async () => {
  const fetchImpl = async () => new Response('<html>', { status: 200 })
  await assert.rejects(
    () => fetchUsage({ baseURL: 'https://x', apiKey: 'k', fetchImpl }),
    error => error.reason === 'parse',
  )
})
