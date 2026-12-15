/**
 * dsh-ocgo-turbo —— DeepSeek Harness 的 OpenCode Go 加速/观测插件（宿主侧）。
 *
 * 四件事，全部只作用于配置里列出的 provider 路由（默认 `opencode-go`）：
 *
 * 1. 会话亲和：把每次请求稳定绑定到一个 `x-opencode-session` 值。DSH 的
 *    agent loop 会带 sessionId；一次性调用（标题、压缩、auto-review）不带，
 *    而 OpenCode Go 对缺头的请求直接 400 MissingSessionID。补一个确定性 id，
 *    既修好这些调用，也让同一段前缀重复命中同一推理节点与 prompt cache。
 * 2. 缓存观测：逐请求比较 tools / system / 历史的指纹，判断前缀是否原样，
 *    并从 usage chunk 累计缓存读/写与首字延迟（TTFB）。
 * 3. 长尾重试：agent 步失败后，在 provider 自带的重试策略之外追加一段
 *    可配置的定期重试（默认 2s→5s→…→300s，最多 20 次），覆盖 429 风暴、
 *    网关抖动、5h 窗口刚重置这类「等一会儿就好」的故障。
 * 4. 余量透视：GET {baseURL}/usage 读 5h/周/月三窗口，连同会话统计一起
 *    由 `GET /ocgo-turbo/state` 交给浏览器里的 Turbo 加速读数（展开后看余量）。
 *
 * 不落任何对话正文；journal 只记时间、模型、错误码和重试次数。
 */
import os from 'node:os'
import path from 'node:path'
import { createStore } from './lib/journal.js'
import { auxLaneId, withAffinity } from './lib/affinity.js'
import { classifyPrefix, describePrefixChange, divergenceIndex, emptyStats, fingerprint, foldRequest, presentStats } from './lib/stats.js'
import { createLimiter, foldPerf, observeStream } from './lib/perf.js'
import { fetchUsage, remaining } from './lib/quota.js'

export const name = 'ocgo-turbo'
export const inject = []

const DEFAULT_RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000]
const DEFAULT_RETRY_CODES = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']
const MAX_SESSIONS = 40
const STATE_CACHE_CONTROL = 'no-store'
const ROUTE_PREFIX = '/ocgo-turbo'

/** 已经打过补丁的适配器实例：状态挂在 Symbol 上，跨模块实例可重绑。 */
const PATCH_STATE = Symbol.for('dsh.ocgo-turbo.adapter-state')
/** 已经装过反缓冲请求头的适配器配置。 */
const HEADER_STATE = Symbol.for('dsh.ocgo-turbo.header-state')
const PATCHED_HEADER_CONFIGS = new WeakSet()

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function positiveInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      value = Number(value)
    } else {
      return fallback
    }
  }
  const rounded = Math.round(value)
  return rounded >= min && rounded <= max ? rounded : fallback
}

function normalizeConfig(raw) {
  const config = plainObject(raw)
  const retryRaw = plainObject(config.retry)
  const quotaRaw = plainObject(config.quota)
  const ringRaw = plainObject(config.ring)
  const stallRaw = plainObject(config.stall)
  const storageDir = typeof config.storageDir === 'string' && config.storageDir.length > 0
    ? config.storageDir
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'storages', 'ocgo-turbo')
  const providers = Array.isArray(config.providers)
    ? config.providers.filter(item => typeof item === 'string' && item.length > 0)
    : ['opencode-go']
  return {
    providers: providers.length > 0 ? providers : ['opencode-go'],
    apiKeyRef: typeof config.apiKeyRef === 'string' && config.apiKeyRef.length > 0 ? config.apiKeyRef : 'OPENCODE_API_KEY',
    baseURL: typeof config.baseURL === 'string' && config.baseURL.length > 0
      ? config.baseURL
      : 'https://opencode.ai/inference/go/v1',
    sessionAffinity: config.sessionAffinity !== false,
    // 工具顺序归一：集合没变、只是顺序抖动时，把 tools 按名字排稳，缓存不会因为
    // 注册顺序变化而整段失效。只改顺序，不改任何声明内容。
    stableTools: config.stableTools !== false,
    // 这些 purpose 的辅助调用改走独立车道（独立 x-opencode-session）：
    // 网关按会话 id 串行化，共享 id 时它们会排在用户这一轮前面。
    // compaction 故意不放进来：它的大前缀与对话前缀一致，换车道反而丢缓存。
    auxLanes: Array.isArray(config.auxLanes)
      ? config.auxLanes.filter(item => typeof item === 'string' && item.length > 0)
      : ['session-title', 'auto-review'],
    // 辅助调用的并发上限（与对话分开的池子，默认 2；0 = 不限）。
    // 这样标题/auto-review 不会占用对话的并发槽位。
    auxConcurrency: positiveInt(config.auxConcurrency, 2, 0, 64),
    storageDir,
    // 同一账号同时开太多流会互相挤占带宽与网关配额，表现为「速度忽高忽低」。
    // 3 是单账号的稳妥默认；0 = 不限。
    concurrency: positiveInt(config.concurrency, 3, 0, 64),
    // 可选：向网关请求「逐块转发」（identity 编码、禁用代理缓冲）。
    // 本机 A/B 未证明有稳定收益，只在 buffered 计数持续出现时再打开。
    streamFlush: config.streamFlush === true,
    stall: {
      // 首块超时（毫秒）：只在「什么都没收到」时中止并转成可重试的 TIMEOUT。
      abortMs: positiveInt(stallRaw.abortMs, 45_000, 0, 600_000),
      // 块间隔超过它算一次「卡顿」，只用于统计。
      gapMs: positiveInt(stallRaw.gapMs, 3_000, 200, 120_000),
    },
    retry: {
      enabled: retryRaw.enabled !== false,
      delaysMs: Array.isArray(retryRaw.delaysMs) && retryRaw.delaysMs.length > 0
        ? retryRaw.delaysMs.map(value => positiveInt(value, 2_000, 100, 3_600_000))
        : [...DEFAULT_RETRY_DELAYS],
      maxAttempts: positiveInt(retryRaw.maxAttempts, 20, 0, 10_000),
      codes: Array.isArray(retryRaw.codes) && retryRaw.codes.length > 0
        ? retryRaw.codes.filter(code => typeof code === 'string' && code.length > 0)
        : [...DEFAULT_RETRY_CODES],
    },
    quota: {
      enabled: quotaRaw.enabled !== false,
      cacheSeconds: positiveInt(quotaRaw.cacheSeconds, 45, 5, 3_600),
      minRefreshSeconds: positiveInt(quotaRaw.minRefreshSeconds, 5, 1, 600),
      baseURL: typeof quotaRaw.baseURL === 'string' && quotaRaw.baseURL.length > 0 ? quotaRaw.baseURL : undefined,
    },
    ring: {
      enabled: ringRaw.enabled !== false,
      pollSeconds: positiveInt(ringRaw.pollSeconds, 60, 10, 3_600),
      showStats: ringRaw.showStats !== false,
    },
  }
}

/**
 * 给一个适配器实例打「亲和 + 吞吐」补丁（幂等且可重绑）。
 *
 * 亲和：缺 sessionId 时补确定性 id。
 * 吞吐：并发闸门 + 首块停顿看门狗 + 逐请求测量（队列等待/首字/速度/卡顿）。
 * 两者都只作用于 `providers` 里的路由；其它 provider 原样透传。
 *
 * 插件被热重载时模块实例会换新，但适配器实例还是同一个：补丁状态挂在
 * Symbol 上，新实例只重绑 provider 集合与 hooks，不会二次包装。
 */
export function patchAdapter(adapter, providers, hooks = {}) {
  if (adapter === null || typeof adapter !== 'object') return false
  if (typeof adapter.stream !== 'function') return false
  const existing = adapter[PATCH_STATE]
  if (existing !== undefined) {
    existing.set = new Set(providers)
    existing.hooks = hooks
    return true
  }

  const state = { set: new Set(providers), hooks }
  const stream = adapter.stream
  const prepareCall = adapter.prepareCall

  /** 统计归属用的会话键：改写前的 id（辅助车道改写不改变记账口径）。 */
  const statSessionId = options => options !== null && typeof options === 'object' && options.sessionId !== undefined && options.sessionId !== null && String(options.sessionId).length > 0
    ? String(options.sessionId)
    : 'aux'

  /** 这条请求是否属于配置里声明的辅助车道（purpose 命中）。 */
  const isAux = options => state.hooks.auxPurposes instanceof Set
    && options !== null && typeof options === 'object'
    && options.purpose !== undefined
    && state.hooks.auxPurposes.has(String(options.purpose))

  const rewrite = options => {
    if (options === null || typeof options !== 'object') return options
    if (!state.set.has(options.provider)) return options
    let next = options
    // 工具顺序归一：只排顺序，不动声明内容；缓存前缀按顺序逐字节比较，
    // 顺序抖动和集合变化对缓存的破坏一样大，但前者可以免费治好。
    if (state.hooks.stableTools !== false && Array.isArray(next.tools) && next.tools.length > 1) {
      const sorted = [...next.tools].sort((left, right) => String(left?.name ?? '').localeCompare(String(right?.name ?? '')))
      if (sorted.some((tool, index) => tool !== next.tools[index])) next = { ...next, tools: sorted }
    }
    const beforeAffinity = next
    next = withAffinity(next)
    if (next !== beforeAffinity) state.hooks.onInject?.()
    else state.hooks.onPresent?.()
    if (isAux(next)) {
      const lane = auxLaneId(next.sessionId, String(next.purpose), next.provider, next.model)
      if (lane !== next.sessionId) next = { ...next, sessionId: lane }
    }
    return next
  }

  /**
   * @param {object} options 改写后的请求（真正发给适配器的）
   * @param {(signal?: AbortSignal) => AsyncIterable<object>} starter
   * @param {string} sessionId 统计归属：用**改写前**的会话 id，辅助车道不得另立账本
   */
  const observe = (options, starter, sessionId) => {
    if (options === null || typeof options !== 'object' || !state.set.has(options.provider)) return starter(undefined)
    return observeStream({
      start: signal => starter(signal),
      signal: options.signal,
      limiter: isAux(options) ? state.hooks.auxLimiter : state.hooks.limiter,
      stallAbortMs: state.hooks.stallAbortMs,
      stallGapMs: state.hooks.stallGapMs,
      onReport: report => state.hooks.onPerf?.({ ...report, sessionId, provider: options.provider, model: options.model }),
      onStall: detail => state.hooks.onStall?.({ ...detail, sessionId, provider: options.provider, model: options.model }),
    })
  }

  adapter.stream = function patchedStream(options) {
    const next = rewrite(options)
    return observe(next, signal => stream.call(this, signal === undefined ? next : { ...next, signal }), statSessionId(options))
  }

  if (typeof prepareCall === 'function') {
    adapter.prepareCall = function patchedPrepareCall(...args) {
      const result = prepareCall.apply(this, args)
      const wrap = call => {
        if (call === null || typeof call !== 'object' || typeof call.stream !== 'function') return call
        const inner = call.stream
        return {
          ...call,
          stream: options => {
            const next = rewrite(options)
            return observe(next, signal => inner.call(call, signal === undefined ? next : { ...next, signal }), statSessionId(options))
          },
        }
      }
      return result !== null && typeof result === 'object' && typeof result.then === 'function'
        ? result.then(wrap)
        : wrap(result)
    }
  }

  // 反缓冲请求头：网关/反向代理/压缩层有时会把 SSE 攒到最后一并下发，
  // 表现为「首字等很久、然后瞬间吐完」。这些头让链路尽量逐块转发。
  if (state.hooks.flushHeaders !== false) {
    const config = adapter.config
    if (config !== null && typeof config === 'object') {
      const headerState = config[HEADER_STATE]
      if (headerState === undefined) {
        const shared = { set: state.set }
        const original = config.prepareHeaders
        config.prepareHeaders = (request, headers) => {
          const out = typeof original === 'function' ? original(request, headers) : headers
          if (out !== null && typeof out?.set === 'function' && shared.set.has(request?.provider)) {
            out.set('accept', 'text/event-stream')
            out.set('accept-encoding', 'identity')
            out.set('cache-control', 'no-cache')
            out.set('x-accel-buffering', 'no')
          }
          return out
        }
        Object.defineProperty(config, HEADER_STATE, { value: shared, enumerable: false, configurable: true })
      } else {
        headerState.set = state.set
      }
    }
  }

  Object.defineProperty(adapter, PATCH_STATE, { value: state, enumerable: false, configurable: true })
  return true
}

function jsonResponse(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': STATE_CACHE_CONTROL,
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sameOriginRequest(req) {
  const site = req.headers['sec-fetch-site']
  // 浏览器同源请求带 same-origin；curl / 本机脚本不带。跨站页面带 cross-site。
  return site === undefined || site === 'same-origin' || site === 'none'
}

/** 插件的一次运行实例。 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const store = createStore(config.storageDir)
  const sessions = new Map()
  const retryHot = new Map()
  const activeRequests = new Map()
  const lifetime = new AbortController()
  let globalStats = emptyStats()
  let statsLoaded = false
  let statsDirty = false
  let lastInflightWrite = 0
  let interrupted = []
  let quotaState = { status: 'idle', value: undefined, fetchedAt: 0, error: undefined, refreshing: false }
  let quotaPromise

  const providerSet = new Set(config.providers)

  // ---- 亲和补丁 ---------------------------------------------------------
  // 不从插件自己的目录 import 适配器包（link 安装时解析不到）；llm 服务内部
  // 的注册表才是权威来源，按 provider 找到实例再打补丁。
  let patchedAdapters = 0
  let affinityInjections = 0
  let affinityPresent = 0
  const limiter = config.concurrency > 0 ? createLimiter(config.concurrency) : undefined
  const auxLimiter = config.auxConcurrency > 0 ? createLimiter(config.auxConcurrency) : undefined
  /** 每条车道的上一条请求指纹：前缀判定必须按车道比较，否则辅助调用会把对话判成 history。 */
  const lanePrefix = new Map()
  function patchInstances() {
    const llm = ctx.get('llm')
    const registry = llm?.adapters
    if (!(registry instanceof Map)) return patchedAdapters
    for (const provider of providerSet) {
      const registration = registry.get(provider)
      if (registration?.adapter === undefined) continue
      if (patchAdapter(registration.adapter, config.providers, {
        limiter,
        auxLimiter,
        stableTools: config.stableTools,
        auxPurposes: new Set(config.auxLanes),
        flushHeaders: config.streamFlush,
        stallAbortMs: config.stall.abortMs,
        stallGapMs: config.stall.gapMs,
        onInject: () => { affinityInjections += 1 },
        onPresent: () => { affinityPresent += 1 },
        onPerf: perf => {
          foldPerf(sessionStats(perf.sessionId), perf)
          foldPerf(globalStats, perf)
          scheduleStatsFlush()
        },
        onStall: detail => {
          void store.append({
            t: Date.now(), kind: 'stream-stall', session: detail.sessionId,
            provider: detail.provider, model: detail.model, ttfbMs: detail.ttfbMs,
          })
        },
      })) {
        patchedAdapters += 1
      }
    }
    return patchedAdapters
  }
  patchInstances()
  ctx.on('llm/adapters-updated', () => {
    patchInstances()
  })

  // ---- 统计持久化 -------------------------------------------------------
  const statsFile = path.join(config.storageDir, 'stats.json')
  async function loadStats() {
    if (statsLoaded) return
    statsLoaded = true
    try {
      const fs = await import('node:fs/promises')
      const text = await fs.readFile(statsFile, 'utf8')
      const saved = JSON.parse(text)
      if (saved?.version === 1 && saved.global !== undefined) {
        globalStats = { ...emptyStats(), ...saved.global }
        for (const [key, value] of Object.entries(plainObject(saved.sessions))) {
          sessions.set(key, { ...emptyStats(), ...plainObject(value) })
        }
      }
    } catch {
      // 首次运行或文件损坏：从空统计开始。
    }
  }

  let flushTimer
  function scheduleStatsFlush() {
    statsDirty = true
    if (flushTimer !== undefined) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flushStats()
    }, 1_500)
    flushTimer.unref?.()
  }

  async function flushStats() {
    if (!statsDirty) return
    statsDirty = false
    try {
      const fs = await import('node:fs/promises')
      await fs.mkdir(config.storageDir, { recursive: true })
      const recent = [...sessions.entries()]
        .sort((a, b) => (b[1].lastAt ?? 0) - (a[1].lastAt ?? 0))
        .slice(0, MAX_SESSIONS)
      const tmp = `${statsFile}.${process.pid}.tmp`
      await fs.writeFile(tmp, JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        global: globalStats,
        sessions: Object.fromEntries(recent),
      }), 'utf8')
      await fs.rename(tmp, statsFile)
    } catch {
      // 统计写不进去不影响推理。
    }
  }

  function sessionStats(key) {
    let stats = sessions.get(key)
    if (stats === undefined) {
      stats = emptyStats()
      sessions.set(key, stats)
    }
    return stats
  }

  function persistInflight(force = false) {
    const now = Date.now()
    if (!force && now - lastInflightWrite < 750) return
    lastInflightWrite = now
    void store.saveInflight(activeRequests)
  }

  // ---- 余量 -------------------------------------------------------------
  async function credentialValue() {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(config.apiKeyRef)
        if (resolved?.value) return resolved.value
      } catch {
        // 引用语法不合法或解析失败：退回环境变量。
      }
    }
    return process.env[config.apiKeyRef]
  }

  async function refreshQuota(force) {
    if (!config.quota.enabled) return quotaState
    if (!force && quotaState.value !== undefined
      && Date.now() - quotaState.fetchedAt < config.quota.cacheSeconds * 1_000) {
      return quotaState
    }
    if (!force && quotaState.refreshing && quotaPromise !== undefined) return quotaPromise
    if (force && quotaState.fetchedAt > 0
      && Date.now() - quotaState.fetchedAt < config.quota.minRefreshSeconds * 1_000) {
      return quotaState
    }
    quotaState = { ...quotaState, refreshing: true }
    quotaPromise = (async () => {
      const apiKey = await credentialValue()
      if (typeof apiKey !== 'string' || apiKey.length === 0) {
        quotaState = { status: 'error', value: quotaState.value, fetchedAt: quotaState.fetchedAt, error: 'OPENCODE_API_KEY is not configured', refreshing: false }
        return quotaState
      }
      try {
        const usage = await fetchUsage({
          baseURL: config.quota.baseURL ?? config.baseURL,
          apiKey,
          signal: lifetime.signal,
        })
        quotaState = { status: 'ok', value: usage, fetchedAt: Date.now(), error: undefined, refreshing: false }
      } catch (error) {
        quotaState = {
          status: 'error',
          value: quotaState.value,
          fetchedAt: quotaState.fetchedAt,
          error: error instanceof Error ? error.message : String(error),
          refreshing: false,
        }
      }
      return quotaState
    })()
    try {
      return await quotaPromise
    } finally {
      quotaPromise = undefined
    }
  }

  // ---- 请求观测（llm/stream 瀑布） ---------------------------------------
  ctx.on('llm/stream', (options, next) => {
    if (options === null || typeof options !== 'object' || !providerSet.has(options.provider)) return next()
    const startedAt = Date.now()
    const sessionKey = options.sessionId === undefined ? 'aux' : String(options.sessionId)
    const purpose = options.purpose === undefined ? undefined : String(options.purpose)
    // 前缀判定按车道比较：辅助调用（标题/auto-review）前缀与对话不同，
    // 混在一起比会把对话的下一步误判成 system/history 破坏。
    const laneKey = purpose !== undefined && config.auxLanes.includes(purpose) ? `${sessionKey}#${purpose}` : sessionKey
    const prefix = fingerprint(options)
    const stats = sessionStats(sessionKey)
    const previous = lanePrefix.get(laneKey)
    const prefixKind = classifyPrefix(previous, prefix)
    const change = describePrefixChange(previous, prefix)
    if (prefixKind === 'history' && previous !== undefined) stats.lastDivergence = divergenceIndex(previous, prefix)
    lanePrefix.set(laneKey, prefix)
    if (lanePrefix.size > 400) lanePrefix.clear()
    if (change !== null) {
      // 只记工具名与变化类别，不落任何提示词正文；这是找回「谁在破坏缓存」的线索。
      stats.lastChange = {
        at: Date.now(),
        purpose,
        kind: change.kind,
        orderOnly: change.orderOnly,
        added: change.added.slice(0, 12),
        removed: change.removed.slice(0, 12),
        changed: change.changed.slice(0, 12),
        systemChanged: change.systemChanged,
      }
      void store.append({
        t: Date.now(), kind: 'prefix-change', session: sessionKey, lane: laneKey,
        model: options.model, changeKind: change.kind, orderOnly: change.orderOnly,
        added: change.added.slice(0, 12), removed: change.removed.slice(0, 12), changed: change.changed.slice(0, 12),
      })
    }

    const requestKey = `${sessionKey}:${startedAt}:${Math.random().toString(36).slice(2, 8)}`
    activeRequests.set(requestKey, {
      session: sessionKey,
      provider: options.provider,
      model: options.model,
      startedAt,
      prefixKind,
    })
    persistInflight()

    const inner = next()
    const iterator = inner[Symbol.asyncIterator]?.()
    if (iterator === undefined) return inner

    let finished = false
    let usage
    let failureCode
    const settle = ok => {
      if (finished) return
      finished = true
      activeRequests.delete(requestKey)
      persistInflight(true)
      const result = { prefixKind, usage, ok }
      foldRequest(stats, result)
      foldRequest(globalStats, result)
      scheduleStatsFlush()
      if (!ok && failureCode !== undefined) {
        void store.append({ t: Date.now(), kind: 'request-error', session: sessionKey, model: options.model, code: failureCode })
      }
    }
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const result = await iterator.next()
            if (result.done) {
              settle(failureCode === undefined)
              maybeRefreshQuota()
              return result
            }
            const chunk = result.value
            if (chunk?.type === 'usage' && chunk.usage !== undefined) usage = chunk.usage
            // 失败以 finish 块返回，而不是 throw；记账要认这个形状。
            if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
              failureCode = chunk.reason.failure?.code ?? 'UNKNOWN'
            }
            if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') {
              failureCode = chunk.reason.failure?.code ?? 'ABORTED'
            }
            return result
          },
          async return(value) {
            settle(false)
            return iterator.return !== undefined ? iterator.return(value) : { done: true, value: undefined }
          },
          async throw(error) {
            failureCode = error?.code ?? 'UNKNOWN'
            settle(false)
            return iterator.throw !== undefined ? iterator.throw(error) : Promise.reject(error)
          },
        }
      },
    }
  })

  // ---- 长尾重试（agent 步边界） -----------------------------------------
  function attemptKey(agent, turn, step) {
    return `${agent.session.id}:${turn}:${step}`
  }

  ctx.on('agent/request-error', async (payload, next) => {
    if (!config.retry.enabled) return next()
    if (!providerSet.has(payload.provider)) return next()
    const code = payload.failure?.code
    if (typeof code !== 'string' || !config.retry.codes.includes(code)) return next()
    if (payload.signal.aborted) return undefined

    const key = attemptKey(payload.agent, payload.turn, payload.step)
    const attempt = (retryHot.get(key) ?? 0) + 1
    if (config.retry.maxAttempts > 0 && attempt > config.retry.maxAttempts) {
      retryHot.delete(key)
      return next()
    }
    retryHot.set(key, attempt)
    if (retryHot.size > 200) {
      const [oldest] = retryHot.keys()
      retryHot.delete(oldest)
    }
    const delayMs = config.retry.delaysMs[Math.min(attempt - 1, config.retry.delaysMs.length - 1)]
    const sessionKey = payload.agent.session.id
    retryHot.set(`active:${sessionKey}`, attempt)
    void store.append({
      t: Date.now(), kind: 'retry-scheduled', session: sessionKey, provider: payload.provider,
      turn: payload.turn, step: payload.step, attempt, delayMs, code,
    })
    const fused = AbortSignal.any([payload.signal, lifetime.signal])
    const slept = await sleep(delayMs, fused)
    if (!slept || fused.aborted) {
      retryHot.delete(`active:${sessionKey}`)
      return undefined
    }
    void store.append({
      t: Date.now(), kind: 'retry-fire', session: sessionKey, provider: payload.provider,
      turn: payload.turn, step: payload.step, attempt, delayMs, code,
    })
    retryHot.delete(`active:${sessionKey}`)
    return { kind: 'retry' }
  })

  function maybeRefreshQuota() {
    if (!config.quota.enabled) return
    if (Date.now() - quotaState.fetchedAt < 30_000) return
    void refreshQuota(true)
  }

  // ---- HTTP 只读接口 ----------------------------------------------------
  ctx.inject(['webServer'], webCtx => {
    const disposeRoute = webCtx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      async handler(req, res) {
        try {
          if (!sameOriginRequest(req)) return jsonResponse(res, 403, { ok: false, error: 'cross-site request refused' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          if (url.pathname === `${ROUTE_PREFIX}/health`) {
            return jsonResponse(res, 200, {
              ok: true,
              version: 1,
              patched: patchedAdapters > 0,
              adapters: patchedAdapters,
              injections: affinityInjections,
              present: affinityPresent,
            })
          }
          if (url.pathname === `${ROUTE_PREFIX}/state`) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { allow: 'GET, HEAD' })
              return res.end()
            }
            await loadStats()
            if (url.searchParams.get('refresh') === '1') await refreshQuota(true)
            else await refreshQuota(false)
            const requested = url.searchParams.get('session')
            const sessionKey = requested !== null && requested.length > 0 ? requested : 'aux'
            const active = [...retryHot.entries()]
              .filter(([key]) => key.startsWith('active:'))
              .map(([key, attempt]) => ({ session: key.slice('active:'.length), attempt }))
            return jsonResponse(res, 200, {
              ok: true,
              version: 1,
              now: Date.now(),
              provider: config.providers[0],
              baseURL: config.baseURL,
              patched: patchedAdapters > 0,
              adapters: patchedAdapters,
              injections: affinityInjections,
              present: affinityPresent,
              ring: config.ring,
              retryConfig: {
                enabled: config.retry.enabled,
                delaysMs: config.retry.delaysMs,
                maxAttempts: config.retry.maxAttempts,
                codes: config.retry.codes,
              },
              perfConfig: {
                concurrency: config.concurrency,
                auxConcurrency: config.auxConcurrency,
                auxLanes: config.auxLanes,
                stableTools: config.stableTools,
                streamFlush: config.streamFlush,
                stall: config.stall,
              },
              limiter: limiter === undefined ? null : {
                limit: limiter.limit,
                active: limiter.active,
                queued: limiter.queued,
              },
              limiterAux: auxLimiter === undefined ? null : {
                limit: auxLimiter.limit,
                active: auxLimiter.active,
                queued: auxLimiter.queued,
              },
              quota: {
                enabled: config.quota.enabled,
                status: quotaState.status,
                refreshing: quotaState.refreshing,
                fetchedAt: quotaState.fetchedAt,
                error: quotaState.error,
                windows: quotaState.value === undefined ? null : remaining(quotaState.value),
              },
              stats: {
                session: {
                  ...presentStats(sessions.get(sessionKey)),
                  lastChange: sessions.get(sessionKey)?.lastChange ?? null,
                },
                global: presentStats(globalStats),
              },
              retry: { active },
              interrupted,
              journal: await store.tail(6),
            })
          }
          if (url.pathname === `${ROUTE_PREFIX}/quota/refresh`) {
            if (req.method !== 'POST') {
              res.writeHead(405, { allow: 'POST' })
              return res.end()
            }
            await refreshQuota(true)
            return jsonResponse(res, 200, {
              ok: true,
              quota: {
                status: quotaState.status,
                fetchedAt: quotaState.fetchedAt,
                error: quotaState.error,
                windows: quotaState.value === undefined ? null : remaining(quotaState.value),
              },
            })
          }
          return jsonResponse(res, 404, { ok: false, error: 'not found' })
        } catch (error) {
          jsonResponse(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    })

    // 启动恢复：把上一次进程留下的在飞请求标成「中断」。
    void (async () => {
      const stale = await store.loadInflight()
      if (stale.length === 0) return
      interrupted = stale.map(entry => ({
        session: entry.session,
        model: entry.model,
        startedAt: entry.startedAt,
      }))
      for (const entry of interrupted) {
        void store.append({ ...entry, t: Date.now(), kind: 'interrupted' })
      }
      await store.clearInflight()
    })()

    webCtx.effect(() => () => {
      disposeRoute()
    }, 'ocgo-turbo: state route')
  })

  ctx.effect(() => () => {
    lifetime.abort(new Error('ocgo-turbo disposed'))
    if (flushTimer !== undefined) clearTimeout(flushTimer)
    void flushStats()
    void store.flush()
  }, 'ocgo-turbo: shutdown')
}

/** 可被 signal 打断的 sleep。 */
function sleep(ms, signal) {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timer.unref?.()
  })
}
