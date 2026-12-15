// 会话亲和：把「同一条对话」稳定映射成一个路由 id，交给 OpenCode Go 的
// x-opencode-session。网关用它做会话粘性与 prompt cache 复用，所以这个值
// 必须「同一对话恒定、不同对话相异、进程重启后不变」。
//
// DSH 的 agent loop 会给普通对话请求带上 sessionId；但一次性调用（标题生成、
// 上下文压缩、auto-review）不带。这些请求打到 Go 会被直接拒：
//   400 {"type":"error","error":{"type":"MissingSessionID", ...}}
// 因此缺省时用「目的 + 稳定前缀」派生出确定性 id：同一类辅助调用、
// 同一段前缀 ⇒ 同一个 id，重试也不会换路由。
import { createHash } from 'node:crypto'

/** 极简稳定序列化：只用于派生哈希，不追求通用性。 */
function stable(value, depth = 0) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (depth > 6) return '"[deep]"'
  if (Array.isArray(value)) return `[${value.map(item => stable(item, depth + 1)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stable(value[key], depth + 1)}`).join(',')}}`
}

/** 取会话不变的前缀文本：system + 前两条消息（两者都算，避免不同对话共用一个 id）。 */
function identitySeed(options) {
  const system = typeof options?.system === 'string' ? options.system.slice(0, 8_000) : ''
  const messages = Array.isArray(options?.messages) ? options.messages.slice(0, 2) : []
  return `${system}\u0000${stable(messages).slice(0, 8_000)}`
}

/**
 * 派生一个确定性的路由 id。
 * @param {{ provider?: string, model?: string, purpose?: string, system?: string, messages?: unknown[], tools?: { name?: string }[] }} options
 * @returns {string} `ocgo-<32 位 base64url>`，纯 ASCII，可安全放进请求头。
 */
export function deriveSessionId(options) {
  const hash = createHash('sha256')
  hash.update('dsh-ocgo-turbo\u0000', 'utf8')
  hash.update(String(options?.provider ?? ''))
  hash.update('\u0000')
  hash.update(String(options?.model ?? ''))
  hash.update('\u0000')
  hash.update(String(options?.purpose ?? 'chat'))
  hash.update('\u0000')
  hash.update(identitySeed(options))
  hash.update('\u0000')
  const tools = Array.isArray(options?.tools) ? options.tools.map(tool => String(tool?.name ?? '')).sort() : []
  hash.update(tools.join(','))
  return `ocgo-${hash.digest('base64url').slice(0, 32)}`
}

/**
 * 给辅助调用（标题生成、auto-review 等）派生一条**独立车道**的 id。
 *
 * 网关按 x-opencode-session 串行化请求（本机实测：同一 id 并发 4 条会互相排队，
 * 不同 id 并发 4 条则并行），而辅助调用的前缀与对话前缀本来就不共享缓存，
 * 所以让它们复用一个专用 id 既不会损失缓存，又能避免排在用户这一轮前面。
 * @param {string | undefined} sessionId 对话自己的会话 id
 * @param {string} purpose 辅助调用的 purpose
 * @param {string} provider
 * @param {string} model
 * @returns {string}
 */
export function auxLaneId(sessionId, purpose, provider, model) {
  const hash = createHash('sha256')
  hash.update('dsh-ocgo-turbo/aux-lane\u0000', 'utf8')
  hash.update(String(sessionId ?? ''))
  hash.update('\u0000')
  hash.update(String(purpose ?? ''))
  hash.update('\u0000')
  hash.update(String(provider ?? ''))
  hash.update('\u0000')
  hash.update(String(model ?? ''))
  return `ocgo-aux-${hash.digest('base64url').slice(0, 28)}`
}

/**
 * 给一次请求补上路由 id：已有会话 id 原样保留（DSH 的形状更可读），
 * 只有缺失时才派生。返回新对象，绝不改写调用方持有的 options。
 * @param {object} options
 * @returns {object}
 */
export function withAffinity(options) {
  if (options === null || typeof options !== 'object') return options
  const current = options.sessionId
  if (current !== undefined && current !== null && String(current).length > 0) return options
  return { ...options, sessionId: deriveSessionId(options) }
}
