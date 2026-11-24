import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveSessionId, withAffinity } from '../lib/affinity.js'

const base = {
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  system: 'You are a coding agent.',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'read' }, { name: 'bash' }],
}

test('已有 sessionId 原样保留，并返回同一对象', () => {
  const options = { ...base, sessionId: 'abc' }
  assert.equal(withAffinity(options), options)
  assert.equal(withAffinity(options).sessionId, 'abc')
})

test('缺少 sessionId 时派生，且不修改原对象', () => {
  const options = { ...base }
  const next = withAffinity(options)
  assert.notEqual(next, options)
  assert.equal(options.sessionId, undefined)
  assert.match(next.sessionId, /^ocgo-[A-Za-z0-9_-]{32}$/)
})

test('同一前缀稳定，不同前缀相异', () => {
  const a = deriveSessionId(base)
  const b = deriveSessionId({ ...base, messages: [{ role: 'user', content: 'hi' }] })
  const c = deriveSessionId({ ...base, messages: [{ role: 'user', content: 'bye' }] })
  const d = deriveSessionId({ ...base, provider: 'opencode' })
  const e = deriveSessionId({ ...base, purpose: 'title' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.notEqual(a, d)
  assert.notEqual(a, e)
})

test('工具顺序不影响结果', () => {
  const a = deriveSessionId({ ...base, tools: [{ name: 'read' }, { name: 'bash' }] })
  const b = deriveSessionId({ ...base, tools: [{ name: 'bash' }, { name: 'read' }] })
  assert.equal(a, b)
})

test('一次性调用也得到稳定 id（修 MissingSessionID）', () => {
  const titleCall = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', purpose: 'title', messages: [{ role: 'system', content: 'Summarize' }, { role: 'user', content: 'long conversation' }] }
  assert.equal(withAffinity(titleCall).sessionId, withAffinity(structuredClone(titleCall)).sessionId)
})
