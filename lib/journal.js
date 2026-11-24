// 持久化观测：插件自己的状态目录里记两件浏览器看不到的事
//   1. inflight.json —— 当前正在跑的模型请求（进程被杀后就是「中断」证据）
//   2. journal.jsonl —— 重试/中断/恢复的时间线（只记元数据，不记正文）
//
// 为什么要落盘：DSH 的 session log 是工作内容的唯一真相，但不记录「这次请求
// 是不是还在飞」。掉线、崩溃、重启之后，插件至少能回答「上次有哪几个请求没
// 收尾、重试了几次」，而不是让用户对着一片空白猜。
import fs from 'node:fs/promises'
import path from 'node:path'

const JOURNAL_MAX_BYTES = 512 * 1024

export function createStore(dir) {
  const journalFile = path.join(dir, 'journal.jsonl')
  const inflightFile = path.join(dir, 'inflight.json')
  let journalBytes = -1
  let writeChain = Promise.resolve()

  async function ensure() {
    await fs.mkdir(dir, { recursive: true })
  }

  function enqueue(task) {
    writeChain = writeChain.then(task, task)
    return writeChain
  }

  async function rotateIfNeeded(text) {
    if (journalBytes < 0) {
      try {
        const stat = await fs.stat(journalFile)
        journalBytes = stat.size
      } catch {
        journalBytes = 0
      }
    }
    journalBytes += Buffer.byteLength(text, 'utf8')
    if (journalBytes <= JOURNAL_MAX_BYTES) return
    try {
      await fs.rename(journalFile, `${journalFile}.1`)
    } catch {
      // 轮转失败不阻塞写入：下一次仍会尝试。
    }
    journalBytes = 0
  }

  /** 追加一行日志；绝不抛给调用方（可观测性不该打断推理）。 */
  function append(record) {
    const line = `${JSON.stringify(record)}\n`
    return enqueue(async () => {
      try {
        await ensure()
        await rotateIfNeeded(line)
        await fs.appendFile(journalFile, line, 'utf8')
      } catch {
        // ignore
      }
    })
  }

  /** 读最近 N 条日志（启动时用）。 */
  async function tail(limit = 20) {
    try {
      const text = await fs.readFile(journalFile, 'utf8')
      const lines = text.split('\n').filter(line => line.length > 0)
      return lines.slice(-limit).map(line => {
        try { return JSON.parse(line) } catch { return { kind: 'corrupt' } }
      })
    } catch {
      return []
    }
  }

  /** 覆盖写当前在飞的请求表。 */
  function saveInflight(map) {
    const value = { version: 1, updatedAt: Date.now(), entries: [...map.values()] }
    return enqueue(async () => {
      try {
        await ensure()
        const tmp = `${inflightFile}.${process.pid}.tmp`
        await fs.writeFile(tmp, JSON.stringify(value), 'utf8')
        await fs.rename(tmp, inflightFile)
      } catch {
        // ignore
      }
    })
  }

  /** 启动时读取上次的在飞表，用来标记「被中断」。 */
  async function loadInflight() {
    try {
      const text = await fs.readFile(inflightFile, 'utf8')
      const value = JSON.parse(text)
      return Array.isArray(value?.entries) ? value.entries : []
    } catch {
      return []
    }
  }

  async function clearInflight() {
    try {
      await fs.writeFile(inflightFile, JSON.stringify({ version: 1, updatedAt: Date.now(), entries: [] }), 'utf8')
    } catch {
      // ignore
    }
  }

  function flush() {
    return writeChain
  }

  return { dir, append, tail, saveInflight, loadInflight, clearInflight, flush }
}
