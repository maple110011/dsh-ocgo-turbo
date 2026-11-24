// 流式吞吐的可控与可观测：
//   1. 并发闸门 —— 同一账号上同时开太多流，网关会分摊/限速，每个流都变慢且抖。
//   2. 首块停顿看门狗 —— 连接建立后迟迟没有第一个 chunk（网络/TLS/网关排队），
//      在「还没有任何内容」时中止并交回一个可重试的 TIMEOUT，让 agent 步重跑，
//      而不是让用户对着转圈等内置的长时间空闲超时。
//   3. 逐请求测量 —— 队列等待、首字、解码时长、块间隔 >阈值的次数与最大间隔、
//      有效速度；这些数字用来区分「网络抖」和「上游慢」。
//
// 只包异步迭代器，不碰 HTTP 层，也不改 provider 的重试策略。

/** 可中断的 FIFO 并发闸门。 */
export function createLimiter(limit) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Number.POSITIVE_INFINITY
  let active = 0
  const queue = []

  function release() {
    active = Math.max(0, active - 1)
    const next = queue.shift()
    if (next !== undefined) next()
  }

  /**
   * 取得一个槽位。已中止的调用抛 AbortError，不会占位。
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<() => void>} release
   */
  function take(signal) {
    if (signal?.aborted) return Promise.reject(abortError())
    if (active < max) {
      active += 1
      return Promise.resolve(release)
    }
    return new Promise((resolve, reject) => {
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort)
        active += 1
        resolve(release)
      }
      function onAbort() {
        const index = queue.indexOf(waiter)
        if (index >= 0) queue.splice(index, 1)
        reject(abortError())
      }
      queue.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  return {
    take,
    get active() { return active },
    get queued() { return queue.length },
    get limit() { return max },
  }
}

function abortError() {
  const error = new Error('ocgo-turbo: stream aborted while waiting for a concurrency slot')
  error.name = 'AbortError'
  return error
}

/**
 * 包一层异步迭代器，测量并可选地中止「首块迟迟不来」的流。
 *
 * `start` 在拿到并发槽位之后才被调用，所以排队中的请求不会提前建立连接；
 * 它收到的 signal 已经融合了调用方信号与本地中止器，停顿看门狗能真正取消上游。
 *
 * @param {object} input
 * @param {(signal: AbortSignal) => AsyncIterable<object>} input.start 建立 chunk 流
 * @param {AbortSignal | undefined} input.signal 调用方（turn）信号
 * @param {{ take: (signal?: AbortSignal) => Promise<() => void> }} [input.limiter]
 * @param {number} [input.stallAbortMs] 首块超时；0 关闭
 * @param {number} [input.stallGapMs] 认为「卡顿」的块间隔阈值
 * @param {(report: object) => void} [input.onReport]
 * @param {(detail: object) => void} [input.onStall]
 * @returns {AsyncIterable<object>}
 */
export function observeStream(input) {
  const {
    start,
    signal,
    limiter,
    stallAbortMs = 0,
    stallGapMs = 3_000,
    onReport,
    onStall,
  } = input

  const measured = {
    queueWaitMs: undefined,
    ttfbMs: undefined,
    decodeMs: undefined,
    chunks: 0,
    stalls: 0,
    maxGapMs: 0,
    speedTokS: undefined,
    outputTokens: undefined,
    buffered: false,
    aborted: false,
  }

  const startedAt = Date.now()
  const controller = new AbortController()
  const fused = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  let reported = false

  const report = () => {
    if (reported) return
    reported = true
    try { onReport?.({ ...measured }) } catch { /* 观测不该打断推理 */ }
  }

  async function* run() {
    const queuedAt = Date.now()
    let release = () => {}
    if (limiter !== undefined) {
      release = await limiter.take(fused)
      measured.queueWaitMs = Date.now() - queuedAt
    }
    let iterable
    try {
      iterable = start(fused)
    } catch (error) {
      release()
      throw error
    }
    const iterator = iterable?.[Symbol.asyncIterator]?.()
    if (iterator === undefined) {
      release()
      return
    }
    let firstAt
    let lastAt
    let lastContentAt
    let usage
    try {
      while (true) {
        const result = await nextChunk(iterator, measured.chunks === 0 ? stallAbortMs : 0, controller)
        if (result.stalled === true) {
          measured.aborted = true
          void iterator.return?.().catch(() => undefined)
          try { onStall?.({ ttfbMs: Date.now() - startedAt }) } catch { /* ignore */ }
          report()
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'TIMEOUT',
                message: `ocgo-turbo: no first chunk within ${stallAbortMs}ms; aborted for a retryable retry`,
              },
            },
          }
          return
        }
        if (result.done) break
        const now = Date.now()
        measured.chunks += 1
        if (firstAt === undefined) {
          firstAt = now
          measured.ttfbMs = now - startedAt - (measured.queueWaitMs ?? 0)
        } else {
          const gap = now - lastAt
          if (gap > stallGapMs) measured.stalls += 1
          if (gap > measured.maxGapMs) measured.maxGapMs = gap
        }
        lastAt = now
        const chunk = result.value
        if (chunk !== null && typeof chunk === 'object') {
          if (chunk.type === 'usage' && chunk.usage !== undefined) usage = chunk.usage
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
            || chunk.type === 'tool-call-delta' || chunk.type === 'block-end') {
            lastContentAt = now
          }
        }
        yield chunk
      }
    } finally {
      release()
      controller.abort(new Error('ocgo-turbo: observed stream finished'))
      if (usage !== undefined && typeof usage.outputTokens === 'number') {
        measured.outputTokens = usage.outputTokens
      }
      const decodeEnd = lastContentAt ?? lastAt
      if (firstAt !== undefined && decodeEnd !== undefined) {
        measured.decodeMs = Math.max(0, decodeEnd - firstAt)
      }
      // 整段下发（网关/代理把 SSE 缓冲到最后一并发出来）时，块数与解码时长
      // 都不代表真实吐字速度，此时不报速度，只把它标成 buffered。
      measured.buffered = measured.chunks <= 3 && (measured.outputTokens ?? 0) >= 40
      if (!measured.buffered && measured.outputTokens !== undefined
        && measured.decodeMs !== undefined && measured.decodeMs >= 250) {
        measured.speedTokS = measured.outputTokens / (measured.decodeMs / 1_000)
      }
      report()
    }
  }

  return { [Symbol.asyncIterator]: () => run() }
}

/**
 * 拿下一个 chunk；首块阶段带超时。超时返回 `{ stalled: true }` 并中止上游。
 * @param {AsyncIterator<object>} iterator
 * @param {number} timeoutMs - 0 表示不设超时
 * @param {AbortController} controller
 */
function nextChunk(iterator, timeoutMs, controller) {
  if (!(timeoutMs > 0)) return iterator.next()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort(new Error('ocgo-turbo: first-chunk stall'))
      resolve({ stalled: true })
    }, timeoutMs)
    timer.unref?.()
    iterator.next().then(
      result => {
        clearTimeout(timer)
        resolve(result)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** 把一次流的测量并入会话统计。 */
export function foldPerf(stats, perf) {
  if (perf === undefined) return stats
  if (typeof perf.queueWaitMs === 'number') {
    stats.queueWaitMsSum = (stats.queueWaitMsSum ?? 0) + perf.queueWaitMs
    stats.queueWaitSamples = (stats.queueWaitSamples ?? 0) + 1
  }
  if (typeof perf.ttfbMs === 'number' && perf.ttfbMs >= 0) {
    stats.ttfbMsSum += perf.ttfbMs
    stats.ttfbSamples += 1
  }
  if (typeof perf.speedTokS === 'number' && Number.isFinite(perf.speedTokS) && perf.speedTokS > 0) {
    stats.speedSum = (stats.speedSum ?? 0) + perf.speedTokS
    stats.speedSamples = (stats.speedSamples ?? 0) + 1
    stats.lastSpeedTokS = perf.speedTokS
  }
  if (typeof perf.chunks === 'number') {
    stats.chunkSum = (stats.chunkSum ?? 0) + perf.chunks
    stats.chunkSamples = (stats.chunkSamples ?? 0) + 1
  }
  if (perf.buffered === true) stats.bufferedRequests = (stats.bufferedRequests ?? 0) + 1
  if (typeof perf.stalls === 'number') stats.stalls = (stats.stalls ?? 0) + perf.stalls
  if (typeof perf.maxGapMs === 'number' && perf.maxGapMs > (stats.maxGapMs ?? 0)) stats.maxGapMs = perf.maxGapMs
  if (perf.aborted === true) stats.stalledRequests = (stats.stalledRequests ?? 0) + 1
  return stats
}
