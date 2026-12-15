/**
 * dsh-ocgo-turbo 浏览器侧：输入栏下方的「Turbo 加速读数」。
 *
 * 数据全部来自宿主的只读接口 `/ocgo-turbo/state`，浏览器拿不到密钥。
 * 折叠时显示本会话的缓存命中 / 首字 / 速度，以及正在进行的定期重试；
 * 三个额度窗口收进展开卡片，不占折叠态的位置（避免变成又一个额度胶囊）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ocgo-turbo',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'ocgo-turbo'
    const ENDPOINT = '/ocgo-turbo/state'

    const ZH = {
      title: 'OpenCode Go Turbo',
      brand: 'Turbo',
      quotaShort: '余量',
      rolling: '5 小时',
      weekly: '每周',
      monthly: '每月',
      remaining: '剩余',
      resets: '后重置',
      refresh: '刷新余量',
      refreshing: '刷新中',
      cacheHit: '缓存命中',
      avgTtfb: '首字',
      speed: '速度',
      stalls: '卡顿',
      stallNote: '本会话有 {stalls} 次 >3s 的流停顿，首块超时中止 {aborts} 次；持续出现多半是网络或网关排队。',
      bufferedNote: '本会话有 {n} 次流被整段下发（块很少、一次吐完）：多半是代理/网关缓冲了 SSE，不是上游慢。',
      prefix: '前缀',
      repaid: '重付',
      repaidNote: '前缀变动让 {n} token 没吃到缓存（工具 {tools} / 系统 {system} / 历史 {history} / 顺序 {order}）；顺序项已由插件排序抹平。',
      lastChange: '上次前缀变动：{text}',
      addedTools: '新增 {names}',
      removedTools: '移除 {names}',
      changedTools: '改动 {names}',
      systemChanged: 'system 变了',
      requests: '次请求',
      retryActive: '正在重试',
      attempt: '第 {n} 次',
      nextIn: '{n} 后重试',
      interrupted: '上次中断 {n} 个请求',
      unavailable: '余量不可用',
      notConfigured: '未配置 OPENCODE_API_KEY',
      affinityOff: '会话亲和未生效',
      affinityOffHint: '没有找到 pi-ai 适配器；缓存命中会退化',
      updated: '{n}前更新',
      updatedNow: '刚刚更新',
      justNow: '刚刚',
      close: '收起',
      expand: '展开 OpenCode Go Turbo 详情',
      sessionStats: '本会话',
      sessionScope: '本会话（Go · 自装载）',
      globalStats: '本机累计（Go）',
      cacheNote: 'DSH 输入栏的「缓存命中」是整段会话、含所有模型，从会话开始算；此处只统计 OpenCode Go，且从插件装载起算。',
      empty: '尚无请求',
      day: '天',
      hour: '小时',
      minute: '分',
      second: '秒',
      ms: '毫秒',
    }

    const EN = {
      title: 'OpenCode Go Turbo',
      brand: 'Turbo',
      quotaShort: 'Quota',
      rolling: '5 hours',
      weekly: 'Weekly',
      monthly: 'Monthly',
      remaining: 'left',
      resets: 'until reset',
      refresh: 'Refresh quota',
      refreshing: 'Refreshing',
      cacheHit: 'Cache hit',
      avgTtfb: 'First token',
      speed: 'Speed',
      stalls: 'Stalls',
      stallNote: '{stalls} stream stall(s) over 3s in this session, {aborts} first-token abort(s); repeated stalls usually mean network or gateway queueing.',
      bufferedNote: '{n} stream(s) were delivered in one burst (very few chunks): a proxy or gateway buffered the SSE, the upstream was not slow.',
      prefix: 'Prefix',
      repaid: 'Repaid',
      repaidNote: '{n} prompt tokens missed the cache because the prefix changed (tools {tools} / system {system} / history {history} / order {order}); order-only cases are already healed by tool sorting.',
      lastChange: 'Last prefix change: {text}',
      addedTools: 'added {names}',
      removedTools: 'removed {names}',
      changedTools: 'changed {names}',
      systemChanged: 'system changed',
      requests: 'requests',
      retryActive: 'Retrying',
      attempt: 'attempt {n}',
      nextIn: 'next try {n}',
      interrupted: '{n} request(s) interrupted',
      unavailable: 'Quota unavailable',
      notConfigured: 'OPENCODE_API_KEY is not configured',
      affinityOff: 'Session affinity inactive',
      affinityOffHint: 'pi-ai adapter not found; prompt cache reuse degrades',
      updated: 'updated {n} ago',
      updatedNow: 'updated just now',
      justNow: 'just now',
      close: 'Collapse',
      expand: 'Expand OpenCode Go Turbo details',
      sessionStats: 'This session',
      sessionScope: 'This session (Go, since load)',
      globalStats: 'This machine (Go)',
      cacheNote: 'The cache-hit reading in the DSH composer covers the whole session across every model; this card covers OpenCode Go only, since the plugin loaded.',
      empty: 'No requests yet',
      day: 'd',
      hour: 'h',
      minute: 'm',
      second: 's',
      ms: 'ms',
    }

    const CSS = `
.ot-root{position:relative;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.ot-row{display:flex;align-items:center;gap:8px}
.ot-pill{display:inline-flex;align-items:center;gap:7px;padding:3px 9px 3px 7px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);border-left-width:3px;border-left-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;line-height:18px;transition:border-color .15s ease,background .15s ease}
.ot-pill:hover{border-top-color:var(--dsw-alias-border-l2);border-right-color:var(--dsw-alias-border-l2);border-bottom-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
.ot-pill[data-level="warn"]{border-left-color:var(--dsw-alias-state-warn-primary)}
.ot-pill[data-level="critical"]{border-left-color:var(--dsw-alias-state-error-primary)}
.ot-pill[data-level="unknown"]{border-left-color:var(--dsw-alias-label-tertiary)}
.ot-pill[data-open="true"]{border-color:var(--dsw-alias-brand-primary)}
.ot-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ot-brand{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-primary);font-weight:600;letter-spacing:.01em}
.ot-mark{color:var(--dsw-alias-brand-primary)}
.ot-metric{display:inline-flex;align-items:baseline;gap:3px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ot-metric .ot-mlabel{font-size:11px;opacity:.68}
.ot-metric .ot-mvalue{color:var(--dsw-alias-label-primary);font-weight:600}
.ot-sep{opacity:.45}
.ot-caret{opacity:.55;font-size:10px}
.ot-card{position:absolute;left:50%;bottom:calc(100% + 10px);z-index:80;width:min(420px, calc(100vw - 24px));max-width:420px;padding:12px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:8px;box-shadow:0 12px 32px rgb(0 0 0 / 14%), 0 2px 8px rgb(0 0 0 / 8%);transform-origin:50% 100%;opacity:0;visibility:hidden;pointer-events:none;transform:translate(-50%, 6px) scale(.98);transition:opacity .16s ease, transform .2s cubic-bezier(.2,.8,.2,1), visibility 0s linear .2s}
.ot-card[data-open="true"]{opacity:1;visibility:visible;pointer-events:auto;transform:translate(-50%,0) scale(1);transition:opacity .16s ease, transform .2s cubic-bezier(.2,.8,.2,1), visibility 0s}
.ot-card::after{content:'';position:absolute;left:50%;bottom:-6px;width:10px;height:10px;background:var(--dsw-alias-bg-layer-1);border-right:1px solid var(--dsw-alias-border-l2);border-bottom:1px solid var(--dsw-alias-border-l2);transform:translateX(-50%) rotate(45deg)}
@media (prefers-reduced-motion:reduce){.ot-card,.ot-card[data-open="true"]{transition:none}}
.ot-head{display:flex;align-items:center;gap:8px}
.ot-title{color:var(--dsw-alias-label-primary);font-weight:600}
.ot-age{margin-left:auto;font-size:11px;opacity:.65}
.ot-icon{width:22px;height:22px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.ot-icon:hover{border-color:var(--dsw-alias-border-l2)}
.ot-icon:focus-visible,.ot-link:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ot-icon[disabled]{opacity:.45;cursor:default}
.ot-spin{display:inline-block;animation:ot-spin 1s linear infinite}
@keyframes ot-spin{to{transform:rotate(360deg)}}
.ot-rows{display:grid;grid-template-columns:auto 1fr auto auto;gap:4px 8px;align-items:center}
.ot-win{color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ot-bar{position:relative;height:6px;border-radius:999px;background:var(--dsw-alias-border-l1);overflow:hidden}
.ot-bar i{position:absolute;inset:0 auto 0 0;border-radius:999px;background:var(--dsw-alias-state-success-primary);transition:width .4s ease}
.ot-bar i[data-level="warn"]{background:var(--dsw-alias-state-warn-primary)}
.ot-bar i[data-level="critical"]{background:var(--dsw-alias-state-error-primary)}
.ot-val{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);font-weight:600;min-width:34px;text-align:right}
.ot-reset{font-size:11px;opacity:.65;white-space:nowrap;min-width:72px;text-align:right}
.ot-stats{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);border-top:1px solid var(--dsw-alias-border-l1);padding-top:7px}
.ot-stats b{color:var(--dsw-alias-label-primary);font-weight:600;font-variant-numeric:tabular-nums}
.ot-note{font-size:11px;color:var(--dsw-alias-state-warn-primary)}
.ot-hint{font-size:11px;line-height:1.5;opacity:.62}
.ot-error{font-size:11px;color:var(--dsw-alias-state-error-primary);word-break:break-word}
.ot-foot{display:flex;align-items:center;gap:8px;font-size:11px;opacity:.7}
.ot-link{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-brand-primary);cursor:pointer;font:inherit;padding:2px 4px;border-radius:4px}
.ot-link:hover{text-decoration:underline}
.ot-aux{font-size:11px;opacity:.65}
`

    const WINDOW_KEYS = ['rolling', 'weekly', 'monthly']

    /** 把 lastChange 拼成一句人话：变化类型 + 具体工具名（只到名字，不含正文）。 */
    function changeText(change, t) {
      const parts = []
      if (change.added?.length) parts.push(t('addedTools', { names: change.added.join(', ') }))
      if (change.removed?.length) parts.push(t('removedTools', { names: change.removed.join(', ') }))
      if (change.changed?.length) parts.push(t('changedTools', { names: change.changed.join(', ') }))
      if (change.systemChanged === true) parts.push(t('systemChanged'))
      if (change.orderOnly === true) parts.push('order-only')
      return parts.length > 0 ? parts.join('; ') : change.kind
    }

    function level(remainingPercent) {
      if (typeof remainingPercent !== 'number') return 'unknown'
      if (remainingPercent <= 15) return 'critical'
      if (remainingPercent <= 40) return 'warn'
      return 'ok'
    }

    function pct(value) {
      return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)}%` : '—'
    }

    function shortDuration(ms, t) {
      if (!Number.isFinite(ms) || ms <= 0) return '0' + t('second')
      const seconds = Math.floor(ms / 1000)
      const days = Math.floor(seconds / 86400)
      const hours = Math.floor((seconds % 86400) / 3600)
      const minutes = Math.floor((seconds % 3600) / 60)
      if (days > 0) return `${days}${t('day')}${hours}${t('hour')}`
      if (hours > 0) return `${hours}${t('hour')}${minutes}${t('minute')}`
      if (minutes > 0) return `${minutes}${t('minute')}`
      return `${Math.max(1, seconds)}${t('second')}`
    }

    function ago(at, now, t) {
      const delta = now - at
      if (!Number.isFinite(delta) || delta < 5000) return t('justNow')
      return shortDuration(delta, t)
    }

    /** 三段前向速度标：与插件图标同源，不借用别的插件常见的环形/柱状额度图标。 */
    function TurboMark({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': 'true',
        className: 'ot-mark', style: { display: 'block', flex: 'none' },
      }, h('g', {
        fill: 'none', stroke: 'currentColor', strokeWidth: 3.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M5 9 L14 18 L5 27', opacity: 1 }),
      h('path', { d: 'M13 9 L22 18 L13 27', opacity: 0.66 }),
      h('path', { d: 'M21 9 L30 18 L21 27', opacity: 0.38 })))
    }

    function useQuotaState() {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(false)

      const load = useCallback(async (sessionId, refresh) => {
        setLoading(true)
        try {
          const query = new URLSearchParams()
          if (sessionId) query.set('session', sessionId)
          if (refresh) query.set('refresh', '1')
          const response = await fetch(`${ENDPOINT}?${query.toString()}`, {
            headers: { Accept: 'application/json' },
            cache: 'no-store',
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || body?.ok !== true) {
            throw new Error(body?.error ?? `HTTP ${response.status}`)
          }
          setState(body)
          setError(null)
          return body
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          return null
        } finally {
          setLoading(false)
        }
      }, [])

      return { state, error, loading, load }
    }

    function TurboMeter(props) {
      const t = props.t || (key => key)
      const sessionId = props.sessionId ?? props.session?.id ?? ''
      const { state, error, loading, load } = useQuotaState()
      const [open, setOpen] = useState(false)
      const [now, setNow] = useState(() => Date.now())
      const [manualBusy, setManualBusy] = useState(false)
      const rootRef = useRef(null)

      const pollSeconds = state?.ring?.pollSeconds ?? 60

      useEffect(() => {
        let alive = true
        const tick = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (!alive) return
          void load(sessionId, false)
        }
        tick()
        const timer = setInterval(tick, pollSeconds * 1000)
        const onVisible = () => {
          if (document.visibilityState === 'visible') tick()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load, pollSeconds, sessionId])

      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000)
        return () => clearInterval(timer)
      }, [])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = event => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      const windows = state?.quota?.windows ?? null

      if (state !== null && state.ring?.enabled === false) return null

      const sessionStats = state?.stats?.session ?? null
      const activeRetry = state?.retry?.active?.find(item => item.session === sessionId)
        ?? (state?.retry?.active?.length ? state.retry.active[0] : null)
      const quotaError = state?.quota?.status === 'error' ? state.quota.error : null
      const stale = state?.quota?.fetchedAt !== undefined && state.quota.fetchedAt > 0
        ? ago(state.quota.fetchedAt, now, t)
        : null

      const onRefresh = async () => {
        setManualBusy(true)
        try {
          await fetch('/ocgo-turbo/quota/refresh', { method: 'POST', cache: 'no-store' }).catch(() => undefined)
          await load(sessionId, true)
        } finally {
          setManualBusy(false)
        }
      }

      // 折叠态只显示三个额度窗口的剩余百分比；缓存命中/速度在 DSH 输入栏已有，不再重复。
      // 点击后展开的细节框是一个浮层，脱离文档流，不会把输入区顶高。
      const quotaTitle = windows === null
        ? t('unavailable')
        : WINDOW_KEYS.map(key => `${t(key)} ${pct(windows[key]?.remainingPercent)} ${t('remaining')}`).join(' · ')
      const quotaReadout = windows === null
        ? [{ key: 'quota', label: t('quotaShort'), value: '—' }]
        : WINDOW_KEYS.map(key => ({ key, label: t(key), value: pct(windows[key]?.remainingPercent) }))
      const health = activeRetry !== null ? 'warn' : state?.patched === false ? 'critical' : 'ok'

      return h('div', { className: 'ot-root', ref: rootRef },
        h('style', {}, CSS),
        h('div', { className: 'ot-row' },
          h('button', {
            type: 'button',
            className: 'ot-pill',
            'data-open': String(open),
            'data-level': health,
            'aria-expanded': open,
            'aria-label': t('expand'),
            title: `${t('title')} — ${quotaTitle}`,
            onClick: () => setOpen(value => !value),
          },
          h(TurboMark, { size: 16 }),
          h('span', { className: 'ot-brand' }, t('brand')),
          h('span', { className: 'ot-sep' }, '·'),
          quotaReadout.map((item, index) => h(React.Fragment, { key: item.key },
            index > 0 ? h('span', { className: 'ot-sep' }, '·') : null,
            h('span', { className: 'ot-metric' },
              h('span', { className: 'ot-mlabel' }, item.label),
              h('span', { className: 'ot-mvalue' }, item.value)))),
          h('span', { className: 'ot-caret' }, open ? '▴' : '▾')),
          activeRetry
            ? h('span', { className: 'ot-aux' }, `${t('retryActive')} · ${t('attempt', { n: activeRetry.attempt })}`)
            : null),
        h('div', { className: 'ot-card', role: 'group', 'aria-label': t('title'), 'data-open': String(open), 'aria-hidden': !open, inert: open ? undefined : true },
            h('div', { className: 'ot-head' },
              h('span', { className: 'ot-title' }, t('title')),
              stale !== null
                ? h('span', { className: 'ot-age' }, stale === t('justNow') ? t('updatedNow') : t('updated', { n: stale }))
                : null,
              h('button', {
                type: 'button',
                className: 'ot-icon',
                title: t('refresh'),
                'aria-label': t('refresh'),
                disabled: manualBusy || loading,
                onClick: onRefresh,
              },
              h('span', { className: manualBusy || loading ? 'ot-spin' : undefined }, '↻'))),
            windows === null
              ? h('div', { className: 'ot-error' }, quotaError ?? t('unavailable'))
              : h('div', { className: 'ot-rows' }, WINDOW_KEYS.flatMap(key => {
                const win = windows[key]
                const remainingPercent = win?.remainingPercent ?? null
                return [
                  h('span', { key: `${key}-name`, className: 'ot-win' }, t(key)),
                  h('span', { key: `${key}-bar`, className: 'ot-bar' },
                    h('i', {
                      'data-level': level(remainingPercent),
                      style: { width: `${Math.max(0, Math.min(100, remainingPercent ?? 0))}%` },
                    })),
                  h('b', { key: `${key}-val`, className: 'ot-val' }, pct(remainingPercent)),
                  h('span', { key: `${key}-reset`, className: 'ot-reset' },
                    win === null || win === undefined ? '' : `${shortDuration(Date.parse(win.resetsAt) - now, t)}${t('resets')}`),
                ]
              })),
            quotaError !== null && windows !== null ? h('div', { className: 'ot-note' }, quotaError) : null,
            state?.patched === false
              ? h('div', { className: 'ot-note', title: t('affinityOffHint') }, `⚠ ${t('affinityOff')}`)
              : null,
            state?.interrupted?.length
              ? h('div', { className: 'ot-note' }, t('interrupted', { n: state.interrupted.length }))
              : null,
            state?.ring?.showStats !== false
              ? h('div', { className: 'ot-stats' },
                h('span', {}, `${t('sessionScope')} · `, h('b', {}, String(sessionStats?.requests ?? 0)), ` ${t('requests')}`),
                h('span', {}, `${t('cacheHit')} `, h('b', {}, sessionStats?.cacheHitText === null || sessionStats?.cacheHitText === undefined
                  ? '—'
                  : `${sessionStats.cacheHitText}%`)),
                h('span', {}, `${t('speed')} `, h('b', {}, sessionStats?.avgSpeedTokS === null || sessionStats?.avgSpeedTokS === undefined
                  ? '—'
                  : `${sessionStats.avgSpeedTokS} tok/s`)),
                h('span', {}, `${t('avgTtfb')} `, h('b', {}, sessionStats?.avgTtfbMs === null || sessionStats?.avgTtfbMs === undefined
                  ? '—'
                  : sessionStats.avgTtfbMs >= 1000
                    ? `${(sessionStats.avgTtfbMs / 1000).toFixed(1)}s`
                    : `${sessionStats.avgTtfbMs} ${t('ms')}`)),
                h('span', {}, `${t('stalls')} `, h('b', {}, String(sessionStats?.stalls ?? 0))),
                h('span', {}, `${t('prefix')} `, h('b', {}, (() => {
                  const prefix = sessionStats?.prefix
                  if (prefix === null || prefix === undefined) return '—'
                  const total = prefix.stable + prefix.tools + (prefix.toolsOrder ?? 0) + prefix.system + prefix.history
                  return total === 0 ? '—' : `${prefix.stable}/${total}`
                })())),
                h('span', {}, `${t('repaid')} `, h('b', {}, (() => {
                  const repaid = sessionStats?.repaidTokens ?? 0
                  if (repaid <= 0) return '0'
                  return repaid >= 10_000 ? `${(repaid / 1000).toFixed(0)}k` : String(repaid)
                })())))
              : null,
            state?.ring?.showStats !== false
              ? h('div', { className: 'ot-hint' }, t('cacheNote'))
              : null,
            sessionStats !== null && ((sessionStats.stalls ?? 0) >= 2 || (sessionStats.stalledRequests ?? 0) > 0)
              ? h('div', { className: 'ot-note' }, t('stallNote', {
                stalls: sessionStats.stalls ?? 0,
                aborts: sessionStats.stalledRequests ?? 0,
              }))
              : null,
            sessionStats !== null && (sessionStats.bufferedRequests ?? 0) > 0
              ? h('div', { className: 'ot-note' }, t('bufferedNote', { n: sessionStats.bufferedRequests }))
              : null,
            sessionStats !== null && (sessionStats.repaidTokens ?? 0) > 0
              ? h('div', { className: 'ot-hint' }, t('repaidNote', {
                n: sessionStats.repaidTokens,
                tools: sessionStats.repaidByKind?.tools ?? 0,
                system: sessionStats.repaidByKind?.system ?? 0,
                history: sessionStats.repaidByKind?.history ?? 0,
                order: sessionStats.repaidByKind?.['tools-order'] ?? 0,
              }))
              : null,
            sessionStats?.lastChange
              ? h('div', { className: 'ot-hint' }, t('lastChange', {
                text: changeText(sessionStats.lastChange, t),
              }))
              : null,
            error !== null ? h('div', { className: 'ot-error' }, error) : null,
            h('div', { className: 'ot-foot' },
              h('span', {}, `${t('globalStats')} · ${state?.stats?.global?.requests ?? 0} ${t('requests')}`),
              h('button', { type: 'button', className: 'ot-link', onClick: () => setOpen(false) }, t('close'))))
        )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, { zh: ZH, en: EN })
          } catch (error) {
            // 旧版本没有把字典注册交给 effect；HMR 后同名语言可能已存在。
            // 先复用已有字典继续渲染，整页刷新后由新的 effect 正确接管与释放。
            if (error instanceof Error && error.message.includes('already has locale')) return () => {}
            throw error
          }
        }, 'ocgo-turbo: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'ocgo-turbo-ring',
          order: 20,
          locale: NS,
          inject: () => ({ t }),
        }, TurboMeter))
      },
    }
  },
})
