// OpenCode Go 余量：GET {baseURL}/usage，Bearer 用凭据服务里的引用解析。
//
// 返回体形状（实测 2026-11-24）：
//   {"usage":{"rolling":{"status":"ok","percent":0,"resetsAt":"..."},
//             "weekly":{...},"monthly":{...}}}
// percent 是「已用百分比」，三个窗口共享同一份额度（5h / 周 / 月）。
// 本模块只读百分比与重置时间，绝不回传密钥。
const MAX_BYTES = 1024 * 1024
const WINDOWS = ['rolling', 'weekly', 'monthly']

/** 把上游 JSON 收敛成严格结构；任何字段不合法都抛错而不是猜。 */
export function parseUsage(body) {
  const usage = body?.usage ?? body
  if (usage === null || typeof usage !== 'object') throw new Error('invalid usage response')
  const result = {}
  for (const key of WINDOWS) {
    const row = usage[key]
    if (row === null || typeof row !== 'object') throw new Error(`missing usage window ${key}`)
    const status = row.status
    if (status !== 'ok' && status !== 'rate-limited') throw new Error(`invalid status for ${key}`)
    const percent = row.percent
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw new Error(`invalid percent for ${key}`)
    }
    const resetsAt = row.resetsAt
    if (typeof resetsAt !== 'string' || !Number.isFinite(Date.parse(resetsAt))) {
      throw new Error(`invalid resetsAt for ${key}`)
    }
    result[key] = { status, percent, resetsAt }
  }
  return result
}

function trimBase(baseURL) {
  return String(baseURL).replace(/\/+$/, '')
}

/**
 * 读取一次余量。网络/HTTP/解析错误都收敛成带 `reason` 的 Error。
 * @param {{ baseURL: string, apiKey: string, signal?: AbortSignal, fetchImpl?: typeof fetch }} request
 */
export async function fetchUsage({ baseURL, apiKey, signal, fetchImpl = fetch }) {
  const endpoint = `${trimBase(baseURL)}/usage`
  const timeout = AbortSignal.timeout(10_000)
  const fused = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetchImpl(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: fused,
      redirect: 'error',
    })
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'timeout' : 'network'
    throw Object.assign(new Error(`usage request failed: ${reason}`), { reason })
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw Object.assign(new Error(`usage unavailable (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`), {
      reason: response.status === 401 || response.status === 403 ? 'auth' : response.status === 429 ? 'rate-limited' : 'http',
      status: response.status,
    })
  }
  const text = await response.text()
  if (text.length > MAX_BYTES) throw Object.assign(new Error('usage response too large'), { reason: 'size' })
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw Object.assign(new Error('usage response is not JSON'), { reason: 'parse' })
  }
  try {
    return parseUsage(body)
  } catch (error) {
    throw Object.assign(new Error(error.message), { reason: 'parse' })
  }
}

/** 余量快照的展示辅助：剩余 = 100 - 已用。 */
export function remaining(usage) {
  const out = {}
  for (const key of WINDOWS) {
    const row = usage?.[key]
    out[key] = row === undefined
      ? null
      : {
        status: row.status,
        usedPercent: row.percent,
        remainingPercent: row.status === 'rate-limited' ? 0 : Math.max(0, 100 - row.percent),
        resetsAt: row.resetsAt,
      }
  }
  return out
}
