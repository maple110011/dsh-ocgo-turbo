// 前缀指纹、缓存归因与统计。
//
// OpenCode Go 的缓存按「请求前缀 + x-opencode-session」复用（本机实测：
// 前缀一字不差但换一个 session id 也会 0 命中），前缀里 tools 在最前面，
// 所以 tools 列表一变，从 tools 之后（也就是整个对话）全部重新计费。
// DSH 每步都会重新组装请求，所以这里做两件事：
//   1. 指纹里把「工具集合」与「工具顺序」分开：顺序变化由插件排序抹平（不破缓存），
//      集合/描述变化才是真破坏——这样才能把「重付」归因到真原因上，而不是被顺序抖动误导。
//   2. 用 usage 里的未缓存输入（inputTokens）给「重付」记账：只有真正没吃上缓存的
//      请求才算重付，前缀变了但实测仍全命中的（排序治好）记为 healed。
import { createHash } from 'node:crypto'

function sha(value) {
  return createHash('sha256').update(value, 'utf8').digest('base64url').slice(0, 22)
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(block => {
      if (typeof block === 'string') return block
      if (block?.type === 'text') return String(block.text ?? '')
      if (block?.type === 'tool-call') return `${block.name ?? ''}:${String(block.arguments ?? '')}`
      if (block?.type === 'tool-result') return `${block.toolName ?? block.name ?? ''}:${String(block.result ?? block.content ?? '')}`
      return JSON.stringify(block ?? null).slice(0, 4_000)
    }).join('\u0001')
  }
  return JSON.stringify(content ?? '')
}

function toolSignature(tool) {
  return `${tool?.name ?? ''}\u0002${JSON.stringify(tool?.parameters ?? {})}\u0002${String(tool?.description ?? '').slice(0, 400)}`
}

/** 按名字排序的工具签名：只反映「集合 + 内容」，不受顺序影响。 */
function toolsContentSignature(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  return [...tools]
    .sort((left, right) => String(left?.name ?? '').localeCompare(String(right?.name ?? '')))
    .map(toolSignature)
    .join('\u0003')
}

/** 原始顺序的工具签名：顺序变了但集合没变时，只有它不同。 */
function toolsOrderSignature(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  return tools.map(toolSignature).join('\u0003')
}

/**
 * 一次请求的前缀指纹。
 * - `tools`：工具集合/内容（顺序无关）——变了就是真破坏，缓存从 tools 之后全失效
 * - `toolsOrder`：工具顺序——变了但 `tools` 相同，说明只是顺序抖动（插件排序可治）
 * - `system`：system prompt（时间戳、工作目录、git 状态是常见破坏源）
 * - `list`：逐条消息的哈希（最多 512 条），用于判断「这一轮是否接在上一轮之后」
 * @param {object} options
 */
export function fingerprint(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const tools = Array.isArray(options?.tools) ? options.tools : []
  const system = typeof options?.system === 'string' && options.system.length > 0
    ? options.system
    : messageText(messages[0] ?? {})
  const list = messages.slice(0, 512).map(message => sha(messageText(message)))
  return {
    tools: sha(toolsContentSignature(tools)),
    toolsOrder: sha(toolsOrderSignature(tools)),
    toolNames: tools.map(tool => String(tool?.name ?? '')),
    toolParts: tools.map(tool => sha(toolSignature(tool))),
    system: sha(system),
    list,
    length: messages.length,
    prefixChars: messages.slice(0, -1).reduce((sum, message) => sum + messageText(message).length, 0),
  }
}

/**
 * 与同一会话（同一条车道）的上一次请求比较，给出缓存结论。
 *
 * 正确口径是「上一轮的消息是不是这一轮的前缀」：对话只会往后追加，
 * 所以稳定命中时 current.list 以 previous.list 开头。若更早的某条消息变了
 * （压缩、回滚、分叉、工具结果回填），才是真正的 history 破坏。
 * @param {ReturnType<typeof fingerprint> | undefined} previous
 * @param {ReturnType<typeof fingerprint>} current
 * @returns {'stable' | 'tools' | 'tools-order' | 'system' | 'history' | 'first'}
 */
export function classifyPrefix(previous, current) {
  if (previous === undefined) return 'first'
  if (previous.tools !== current.tools) return 'tools'
  if (previous.toolsOrder !== current.toolsOrder) return 'tools-order'
  if (previous.system !== current.system) return 'system'
  const common = Math.min(previous.list.length, current.list.length)
  for (let index = 0; index < common; index += 1) {
    if (previous.list[index] !== current.list[index]) return 'history'
  }
  if (previous.length > current.length) return 'history'
  return 'stable'
}

/**
 * 前缀变化的具体内容：新增/删除/描述改动/是否只是顺序变化。
 * 只记录工具名与 system 是否变化，不落任何提示词正文。
 * @param {ReturnType<typeof fingerprint> | undefined} previous
 * @param {ReturnType<typeof fingerprint>} current
 * @returns {{ kind: string, added: string[], removed: string[], changed: string[], orderOnly: boolean, systemChanged: boolean } | null}
 */
export function describePrefixChange(previous, current) {
  if (previous === undefined) return null
  const kind = classifyPrefix(previous, current)
  if (kind === 'stable' || kind === 'first') return null
  const before = new Map()
  for (let index = 0; index < (previous.toolNames?.length ?? 0); index += 1) {
    before.set(previous.toolNames[index], previous.toolParts?.[index])
  }
  const added = []
  const changed = []
  for (let index = 0; index < (current.toolNames?.length ?? 0); index += 1) {
    const name = current.toolNames[index]
    if (!before.has(name)) added.push(name)
    else if (before.get(name) !== current.toolParts?.[index]) changed.push(name)
  }
  const now = new Set(current.toolNames ?? [])
  const removed = [...before.keys()].filter(name => !now.has(name))
  return {
    kind,
    added,
    removed,
    changed,
    orderOnly: kind === 'tools-order',
    systemChanged: previous.system !== current.system,
  }
}

/**
 * 找到第一条不同的消息位置；没有分叉时返回 null。
 * @param {ReturnType<typeof fingerprint> | undefined} previous
 * @param {ReturnType<typeof fingerprint>} current
 * @returns {number | null}
 */
export function divergenceIndex(previous, current) {
  if (previous === undefined) return null
  const common = Math.min(previous.list.length, current.list.length)
  for (let index = 0; index < common; index += 1) {
    if (previous.list[index] !== current.list[index]) return index
  }
  return previous.length > current.length ? common : null
}

/**
 * 缓存命中率的展示文本。
 *
 * 与 DSH 自带统计同一个口径（cacheRead / 三个互斥 prompt 桶之和），并且学它
 * 的「不把部分命中四舍五入成 100%」：1.0 才是 100，否则逐级加小数位直到
 * 显示值小于 100。这样插件和输入栏内置读数不会给出互相矛盾的 99.8% / 100%。
 * @param {number | null | undefined} rate - 0..1 的比例；null 表示没有 prompt 输入
 * @returns {string | null}
 */
export function formatHitPercent(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return null
  if (rate >= 1) return '100'
  const percent = rate * 100
  for (let places = 1; places <= 4; places += 1) {
    const rounded = Number(percent.toFixed(places))
    if (rounded < 100) return String(rounded)
  }
  return percent.toFixed(4)
}

/** 一次模型调用的累计量（同一次请求内多次 usage chunk 以后者为准）。 */
export function emptyStats() {
  return {
    requests: 0,
    ok: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    // 前缀破坏造成的「重付」：非 stable 请求里未命中缓存的 prompt token 数。
    repaidTokens: 0,
    repaidByKind: { tools: 0, system: 0, history: 0, 'tools-order': 0 },
    // 前缀变了但实测仍全命中（工具排序治好了顺序抖动）。
    healed: 0,
    ttfbMsSum: 0,
    ttfbSamples: 0,
    speedSum: 0,
    speedSamples: 0,
    lastSpeedTokS: undefined,
    stalls: 0,
    maxGapMs: 0,
    stalledRequests: 0,
    bufferedRequests: 0,
    chunkSum: 0,
    chunkSamples: 0,
    queueWaitMsSum: 0,
    queueWaitSamples: 0,
    prefixStable: 0,
    prefixTools: 0,
    prefixToolsOrder: 0,
    prefixSystem: 0,
    prefixHistory: 0,
    lastAt: 0,
  }
}

/** 把一次请求的观测结果并入会话统计（吞吐细节由 lib/perf.js 的 foldPerf 负责）。 */
export function foldRequest(stats, { prefixKind, usage, ok }) {
  stats.requests += 1
  if (ok) stats.ok += 1
  else stats.failed += 1
  if (prefixKind === 'stable') stats.prefixStable += 1
  else if (prefixKind === 'tools') stats.prefixTools += 1
  else if (prefixKind === 'tools-order') stats.prefixToolsOrder += 1
  else if (prefixKind === 'system') stats.prefixSystem += 1
  else if (prefixKind === 'history') stats.prefixHistory += 1
  if (usage !== undefined) {
    stats.inputTokens += numberOrZero(usage.inputTokens)
    stats.outputTokens += numberOrZero(usage.outputTokens)
    stats.cacheReadTokens += numberOrZero(usage.cacheReadTokens)
    stats.cacheWriteTokens += numberOrZero(usage.cacheWriteTokens)
    if (prefixKind !== undefined && prefixKind !== 'stable' && prefixKind !== 'first') {
      const repaid = numberOrZero(usage.inputTokens)
      stats.repaidTokens += repaid
      stats.repaidByKind[prefixKind] = (stats.repaidByKind[prefixKind] ?? 0) + repaid
      if (repaid === 0) stats.healed += 1
    }
  }
  stats.lastAt = Date.now()
  return stats
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** 面向 UI 的派生值。 */
export function presentStats(stats) {
  if (stats === undefined) {
    return {
      requests: 0, ok: 0, failed: 0, cacheHitRate: null, cacheHitText: null, avgTtfbMs: null,
      cacheReadTokens: 0, inputTokens: 0, outputTokens: 0, repaidTokens: 0, repaidByKind: {}, healed: 0,
    }
  }
  const prompt = stats.inputTokens + stats.cacheReadTokens + stats.cacheWriteTokens
  const cacheHitRate = prompt > 0 ? stats.cacheReadTokens / prompt : null
  return {
    requests: stats.requests,
    ok: stats.ok,
    failed: stats.failed,
    cacheHitRate,
    cacheHitText: formatHitPercent(cacheHitRate),
    avgTtfbMs: stats.ttfbSamples > 0 ? Math.round(stats.ttfbMsSum / stats.ttfbSamples) : null,
    avgQueueWaitMs: (stats.queueWaitSamples ?? 0) > 0 ? Math.round((stats.queueWaitMsSum ?? 0) / stats.queueWaitSamples) : null,
    avgSpeedTokS: (stats.speedSamples ?? 0) > 0 ? Math.round((stats.speedSum ?? 0) / stats.speedSamples) : null,
    lastSpeedTokS: stats.lastSpeedTokS !== undefined ? Math.round(stats.lastSpeedTokS) : null,
    stalls: stats.stalls ?? 0,
    maxGapMs: stats.maxGapMs ?? 0,
    stalledRequests: stats.stalledRequests ?? 0,
    bufferedRequests: stats.bufferedRequests ?? 0,
    avgChunks: (stats.chunkSamples ?? 0) > 0 ? Math.round((stats.chunkSum ?? 0) / stats.chunkSamples) : null,
    cacheReadTokens: stats.cacheReadTokens,
    cacheWriteTokens: stats.cacheWriteTokens,
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    repaidTokens: stats.repaidTokens ?? 0,
    repaidByKind: stats.repaidByKind ?? {},
    healed: stats.healed ?? 0,
    prefix: {
      stable: stats.prefixStable,
      tools: stats.prefixTools,
      toolsOrder: stats.prefixToolsOrder ?? 0,
      system: stats.prefixSystem,
      history: stats.prefixHistory,
    },
    lastAt: stats.lastAt,
  }
}
