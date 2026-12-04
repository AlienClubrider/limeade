// Insights traces, the pure parts: how long things took in words, the time split under a trace, which spans
// show as timeline rows (runs of the same kind grouped), the time axis, and the list's query. No DOM here.
'use strict'
;(function () {
  /** "0.5s", "40s", "1.6m", "1h 12m": short, for timeline rows and axis ticks. */
  function short(ms) {
    if (ms == null || !isFinite(ms)) return ''
    const s = ms / 1000
    if (s < 10) return `${s.toFixed(1)}s`
    if (s < 90) return `${Math.round(s)}s`
    const m = s / 60
    if (m < 60) return `${m.toFixed(1)}m`
    return `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`
  }

  /** "48 s", "21.7 min", "1 h 12 m": for sentences. */
  function long(ms) {
    if (ms == null || !isFinite(ms)) return ''
    const s = ms / 1000
    if (s < 10) return `${s.toFixed(1)} s`
    if (s < 90) return `${Math.round(s)} s`
    const m = s / 60
    if (m < 60) return `${m.toFixed(1)} min`
    return `${Math.floor(m / 60)} h ${Math.round(m % 60)} m`
  }

  /** "950", "1.4k", "82k", "1M", "1.2M". */
  function tokens(n) {
    if (n == null) return ''
    if (n < 1000) return String(n)
    if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
    if (n < 1_000_000) return `${Math.round(n / 1000)}k`
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }

  /** How long a trace or span has been going: to its end, or to `now` while it runs. */
  const length = (x, now) => Math.max(0, (x.end ?? now) - x.start)

  /**
   * Where a trace's time went, as parts of a bar that add up to at most 1: model, tools, waiting on you,
   * other waiting. What's left is time no span accounts for (the bar's track shows through).
   */
  function split(t, now) {
    const total = length(t, now)
    if (!total) return []
    const parts = [
      ['model', t.modelMs || 0],
      ['tool', t.toolMs || 0],
      ['you', t.waitYouMs || 0],
      ['wait', Math.max(0, (t.waitMs || 0) - (t.waitYouMs || 0))],
    ]
    let left = 1
    const out = []
    for (const [part, ms] of parts) {
      const f = Math.min(left, ms / total)
      if (f > 0.004) { out.push({ part, f }); left -= f }
    }
    return out
  }

  /** The tool categories a timeline row is coloured by (anything else is a plain tool). */
  const CATEGORY_WORD = {
    read: 'reads', edit: 'edits', test: 'tests', build: 'builds', screenshot: 'screenshots', server: 'servers', ci: 'CI',
    publish: 'publishing', search: 'searches', web: 'web pages', delegate: 'workers', mcp: 'MCP calls', other: 'tools',
  }

  /** What colours a row: its op first (spawn, wait, handoff), then its kind; tools by category. */
  function tone(s) {
    if (s.op === 'wait') return s.waitingOn === 'you' ? 'you' : 'wait'
    if (s.op === 'spawn' || s.op === 'handoff' || s.kind === 'AGENT') return 'agent'
    if (s.op === 'skill') return 'skill'
    if (s.kind === 'LLM') return 'model'
    if (s.kind === 'TOOL') return ['server', 'build', 'ci'].includes(s.category) ? 'server' : s.category === 'screenshot' ? 'shot' : 'tool'
    return 'chain'
  }

  /** Two neighbours are one run when they're the same kind of thing: same op, and for tools the same category. */
  const sameRun = (a, b) => a.op === b.op && a.kind === b.kind && (a.kind !== 'TOOL' || a.op === 'skill' || (a.category || 'other') === (b.category || 'other')) &&
    a.status !== 'error' && b.status !== 'error' && a.op !== 'turn' && a.op !== 'spawn' && a.op !== 'handoff'

  /**
   * The timeline's rows. A worker job's root is the page itself, so its children are the top rows; an
   * Assistant turn's root is a row. Each top row is followed by its children, one level in, with runs of
   * the same kind side by side grouped into one row ("npm check ×2", "reads ×14"). Deeper spans aren't rows.
   * Rows: { depth, spans (one, or the run), name, start, end, tone, kind, children (of a single span) }.
   */
  function rows(trace, spans) {
    const kids = new Map()
    for (const s of spans) {
      const k = s.parentId ?? null
      if (!kids.has(k)) kids.set(k, [])
      kids.get(k).push(s)
    }
    for (const list of kids.values()) list.sort((a, b) => a.start - b.start)
    const roots = kids.get(null) || []
    // Spans whose parent isn't in the trace (written out of order) count as roots too.
    const known = new Set(spans.map((s) => s.spanId))
    for (const s of spans) if (s.parentId != null && !known.has(s.parentId)) roots.push(s)
    roots.sort((a, b) => a.start - b.start)
    let top = []
    for (const r of roots) {
      if (r.op === 'job' && trace.kind === 'job') top.push(...(kids.get(r.spanId) || []))
      else top.push(r)
    }
    top = top.sort((a, b) => a.start - b.start)
    const out = []
    // Same name side by side: one row ("npm check ×2"). Tools of one category: one row only when there are
    // three or more ("reads ×14"); two model calls or steps with their own names stay their own rows.
    const run = (list, depth) => {
      for (let i = 0; i < list.length;) {
        let j = i + 1
        while (j < list.length && sameRun(list[i], list[j])) j++
        const group = list.slice(i, j)
        const tools = group[0].kind === 'TOOL' && group[0].op !== 'skill'
        if (group.length >= 3 && tools) out.push(row(group, depth, kids))
        else {
          for (let a = 0; a < group.length;) {
            let b = a + 1
            while (b < group.length && group[b].name === group[a].name) b++
            out.push(row(group.slice(a, b), depth, kids))
            a = b
          }
        }
        i = j
      }
    }
    for (const t of top) {
      out.push(row([t], 0, kids))
      run(kids.get(t.spanId) || [], 1)
    }
    return out
  }

  function row(group, depth, kids) {
    const first = group[0]
    const n = group.length
    const end = group.some((s) => s.end == null) ? null : Math.max(...group.map((s) => s.end))
    const names = new Set(group.map((s) => s.name))
    const name = n === 1 ? first.name
      : names.size === 1 ? `${first.name} ×${n}`
      : first.kind === 'TOOL' && first.op !== 'skill' ? `${CATEGORY_WORD[first.category || 'other'] || 'tools'} ×${n}`
      : first.op === 'skill' ? `skills ×${n}`
      : first.kind === 'LLM' ? `model calls ×${n}` : `${first.name} ×${n}`
    return {
      depth, spans: group, name, start: first.start, end,
      // A run's own time is its calls' time added up, not first start to last end.
      ms: (now) => group.reduce((sum, s) => sum + length(s, now), 0),
      tone: tone(first), kind: first.kind, op: first.op,
      failed: group.some((s) => s.status === 'error'),
      children: n === 1 ? (kids.get(first.spanId) || []) : [],
    }
  }

  const NICE = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000)
  /** Axis ticks for a span of `total` ms: about four, at round steps, from 0. */
  function ticks(total) {
    if (!(total > 0)) return [0]
    const step = NICE.find((s) => total / s <= 4) || NICE[NICE.length - 1]
    const out = []
    for (let t = 0; t < total; t += step) out.push(t)
    return out
  }
  /** A tick's label: "0", "10s", "5m", "2h". */
  const tickLabel = (ms) => (ms === 0 ? '0' : ms < 60_000 ? `${ms / 1000}s` : ms < 3_600_000 ? `${ms / 60_000}m` : `${ms / 3_600_000}h`)

  /**
   * Where a span's time went, from its children: model calls together ("model"), everything else by its own
   * name, in the order they first came. [{ label, tone, ms }].
   */
  function wentWhere(children, now) {
    const by = new Map()
    for (const c of children) {
      const key = c.kind === 'LLM' ? 'model' : c.name
      const cur = by.get(key) || { label: key, tone: tone(c), ms: 0 }
      cur.ms += length(c, now)
      by.set(key, cur)
    }
    return [...by.values()].filter((x) => x.ms > 0)
  }

  /** "When" choices for the list: since (and until) as the API takes them. */
  function when(choice, now, from, to) {
    if (choice === 'today') { const d = new Date(now); d.setHours(0, 0, 0, 0); return { since: d.toISOString() } }
    if (choice === '30d') return { since: '30d' }
    if (choice === 'dates' && from) {
      const a = new Date(`${from}T00:00:00`)
      const b = to ? new Date(`${to}T00:00:00`) : null
      if (b) b.setDate(b.getDate() + 1)
      return { since: a.toISOString(), ...(b ? { until: b.toISOString() } : {}) }
    }
    return { since: '7d' }
  }

  /** The list's query string from its filters (server-side ones only; Slow and Monitors are applied after). */
  function listQuery(f, now) {
    const q = new URLSearchParams()
    if (f.show === 'job') q.set('kind', 'job')
    if (f.show === 'turn' || f.show === 'monitor') q.set('kind', 'turn')
    for (const k of ['role', 'model', 'engine', 'project', 'skill']) if (f[k]) q.set(k, f[k])
    if (f.failed) q.set('status', 'error')
    const w = when(f.when, now, f.from, f.to)
    q.set('since', w.since)
    if (w.until) q.set('until', w.until)
    if (f.q && f.q.trim()) q.set('q', f.q.trim())
    if (f.before) q.set('before', f.before)
    q.set('limit', String(f.limit || 50))
    return q.toString()
  }

  /** The filters only the app can apply: started by a monitor; slow (as long as or longer than `slowMs`). */
  function keep(t, f, now, slowMs) {
    if (f.show === 'monitor' && t.startedBy !== 'monitor') return false
    if (f.show === 'turn' && t.startedBy === 'monitor') return false
    if (f.slow && slowMs != null && length(t, now) < slowMs) return false
    return true
  }

  /** The 90th percentile of the traces' lengths: what "Slow (top 10%)" keeps. */
  function slowCut(traces, now) {
    const ms = traces.map((t) => length(t, now)).sort((a, b) => a - b)
    if (!ms.length) return null
    return ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.9))]
  }

  /** Context at the turn's start and end ("189k → 197k"), from its model calls in order; null when none say. */
  function contextMove(spans) {
    const used = spans.filter((s) => s.kind === 'LLM' && s.contextUsed != null).sort((a, b) => a.start - b.start).map((s) => s.contextUsed)
    if (!used.length) return null
    return used.length === 1 ? tokens(used[0]) : `${tokens(used[0])} → ${tokens(used[used.length - 1])}`
  }

  const api = { short, long, tokens, length, split, tone, rows, ticks, tickLabel, wentWhere, when, listQuery, keep, slowCut, contextMove }
  if (typeof window !== 'undefined') window.traceView = api
  if (typeof module !== 'undefined') module.exports = api
})()
