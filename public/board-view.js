// Insights boards: the words, numbers and shapes a panel shows, worked out from its query's result
// (DESIGN-insights.md §5, §8). No DOM here, so it's tested on its own; public/insights.js draws it.
'use strict'
;(function () {
  // ---------- numbers in words ----------

  /** The field a column measures: "p50:spawnMs" -> "spawnMs", "count" -> "count". */
  const fieldOf = (col) => String(col).split(':').pop()
  const aggOf = (col) => (String(col).includes(':') ? String(col).split(':')[0] : null)
  const isDuration = (f) => /Ms$/.test(f)
  const isTokens = (f) => /^(tokens|context)/.test(f)
  const trim = (n) => String(n).replace(/\.0$/, '')

  /** "850 ms", "21 s", "9.8 min", "1.4 h". */
  function duration(ms) {
    if (ms == null || !isFinite(ms)) return '–'
    if (ms < 1000) return `${Math.round(ms)} ms`
    const s = ms / 1000
    if (s < 10) return `${trim(s.toFixed(1))} s`
    if (s < 60) return `${Math.round(s)} s`
    const m = s / 60
    if (m < 60) return `${trim(m.toFixed(1))} min`
    return `${trim((m / 60).toFixed(1))} h`
  }
  /** "940", "197k", "1.2M". */
  function compact(n) {
    if (n == null || !isFinite(n)) return '–'
    const a = Math.abs(n)
    if (a < 1000) return trim(a < 10 && n % 1 ? n.toFixed(1) : Math.round(n))
    if (a < 1e6) return `${trim((n / 1e3).toFixed(a < 1e4 ? 1 : 0))}k`
    return `${trim((n / 1e6).toFixed(1))}M`
  }
  /** One value of a column, in the unit its field implies. */
  function value(col, v) {
    if (v == null) return '–'
    if (Array.isArray(v)) return v.length ? v.join(', ') : 'none'
    if (typeof v !== 'number') return String(v)
    const f = fieldOf(col)
    if (f === 'start' || f === 'end') return new Date(v).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    if (isDuration(f)) return duration(v)
    // Evals: pass (1/0, so its average is the pass rate) and score (0-1) read as percentages.
    if (f === 'pass' || f === 'score') return `${Math.round(v * 100)}%`
    return compact(v)
  }

  /** What a counted row is, per view. */
  const NOUN = { jobs: 'jobs', turns: 'turns', spans: 'calls', skills: 'loads', daily: 'days', evals: 'runs' }
  /** Short words for fields after a number ("96 model calls", "31k out"). */
  const WORD = {
    waitYouMs: 'on you', waitMs: 'waiting', modelMs: 'model', toolMs: 'tools', activeMs: 'active', spawnMs: 'to start',
    tokensIn: 'in', tokensOut: 'out', tokensCached: 'cached', llmCalls: 'model calls', toolCalls: 'tool calls',
    traces: 'traces', contextUsed: 'context', contextPeak: 'peak', exitCode: 'exit',
  }
  const words = (f) => WORD[f] || f.replace(/Ms$/, '').replace(/([A-Z])/g, ' $1').toLowerCase()

  /** A measure as a short phrase: "median 21 s", "p90 59 s", "+30 min on you", "96 model calls", "11 jobs". */
  function phrase(col, v, view) {
    const agg = aggOf(col)
    const f = fieldOf(col)
    if (col === 'count') return `${compact(v ?? 0)} ${(NOUN[view] || 'rows').replace(/s$/, v === 1 ? '' : 's')}`
    const val = value(col, v)
    if (agg === 'p50') return `median ${val}`
    if (agg === 'p90') return `p90 ${val}`
    if (agg === 'sum' && f === 'waitYouMs') return `+${val} on you`
    const tail = isDuration(f) ? (WORD[f] && f !== 'durationMs' ? ` ${WORD[f]}` : '') : ` ${words(f)}`
    if (agg === 'avg' && f === 'pass') return `${val} pass`
    if (agg === 'avg') return `avg ${val}${tail}`
    if (agg === 'min' || agg === 'max') return `${agg} ${val}${tail}`
    return `${val}${tail}`
  }

  // ---------- group labels ----------

  const CATEGORY = {
    read: 'Reads', edit: 'Edits', test: 'Tests', build: 'Builds', screenshot: 'Screenshots', server: 'Scratch servers',
    ci: 'CI', publish: 'Publishing', search: 'Search', web: 'Web', delegate: 'Workers', mcp: 'MCP', other: 'Other',
  }
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s)
  const DAY = /^\d{4}-\d{2}-\d{2}$/
  /** A group's name as people read it. `few`: short day names fit ("Th"); else "Dec 3". */
  function groupLabel(by, g, few = true) {
    if (g == null || g === '') return by === 'category' ? 'Model' : by === 'skill' ? 'no skill' : 'none'
    if (by === 'category') return CATEGORY[g] || cap(String(g))
    if (by === 'checks' || by === 'result') return { pass: 'Passed', fail: 'Failed a check', na: 'Didn’t apply', error: 'Couldn’t run' }[g] || cap(String(g))
    if (by === 'role' || by === 'status' || by === 'outcome' || by === 'kind' || by === 'op') return cap(String(g))
    if (by === 'day' && DAY.test(g)) {
      const d = new Date(`${g}T12:00:00`)
      return few ? d.toLocaleDateString('en-US', { weekday: 'short' }).slice(0, 2) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    }
    if (by === 'hour' && typeof g === 'number') return `${String(g).padStart(2, '0')}:00`
    return String(g)
  }

  // ---------- results to shapes ----------

  const names = (result) => (result?.columns || []).map((c) => c.name)
  /** Rows as objects keyed by column name. */
  function objects(result) {
    const cols = names(result)
    return (result?.rows || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])))
  }
  /** The query's value columns: its measures, or its fields for plain rows (never the group column). */
  function valueCols(query, result) {
    const cols = names(result)
    const by = query.by
    return cols.filter((c) => c !== by)
  }
  const isDesc = (query) => query.order?.dir === 'desc'

  /**
   * number: the first value of the first row is the figure (rows without one, a day with nothing finished yet,
   * are skipped); the rest of its line and the other columns make the
   * small text; with more than one row, the first column across rows draws the sparkline (oldest first).
   */
  function numberModel(panel, result) {
    const q = panel.query
    const rows = objects(result)
    const cols = valueCols(q, result)
    if (!rows.length || !cols.length) return { figure: '–', sub: panel.note || '', spark: [] }
    const [main, ...rest] = cols
    const first = rows.find((r) => typeof r[main] === 'number') || rows[0]
    const sub = []
    if (panel.note) sub.push(panel.note)
    for (const c of rest) {
      if (fieldOf(c) === 'contextWindow' && fieldOf(main).startsWith('context')) {
        if (first[c]) sub.push(`of ${compact(first[c])} · ${Math.round((100 * (first[main] || 0)) / first[c])}%`)
      } else sub.push(phrase(c, first[c], q.from))
    }
    let spark = rows.length > 1 ? rows.map((r) => r[main]).filter((v) => typeof v === 'number') : []
    if (q.order ? isDesc(q) : q.by !== 'day') spark = spark.reverse()
    return { figure: value(main, first[main]), sub: sub.join(' · '), spark }
  }

  /** bar and line: one point per group, for the first measure (one axis only). */
  function seriesModel(panel, result) {
    const q = panel.query
    const rows = objects(result)
    const [col] = valueCols(q, result)
    const few = rows.length <= 8
    // A line skips groups with no value (a day whose only job is still running); a bar shows them as 0.
    const points = rows.filter((r) => panel.chart !== 'line' || typeof r[col] === 'number')
      .map((r) => ({ label: groupLabel(q.by, q.by ? r[q.by] : null, few), value: typeof r[col] === 'number' ? r[col] : 0 }))
    if (q.by === 'day' && isDesc(q)) points.reverse()
    return { col, points: points.map((p) => ({ ...p, text: value(col, p.value) })) }
  }

  /** The fixed series order: colours follow the group, never its rank. */
  const STACK_MAX = 6
  /** stack: one bar split by group, biggest first, small ones folded into "Other". */
  function stackModel(panel, result) {
    const q = panel.query
    const rows = objects(result)
    const [col] = valueCols(q, result)
    let parts = rows.map((r) => ({ key: r[q.by] ?? null, label: groupLabel(q.by, r[q.by]), value: Math.max(0, Number(r[col]) || 0) }))
    parts.sort((a, b) => b.value - a.value)
    if (parts.length > STACK_MAX) {
      const rest = parts.slice(STACK_MAX - 1)
      parts = [...parts.slice(0, STACK_MAX - 1), { key: '__other', label: 'Other', value: rest.reduce((s, p) => s + p.value, 0) }]
    }
    const total = parts.reduce((s, p) => s + p.value, 0)
    return { total, parts: total ? parts.filter((p) => p.value > 0).map((p) => ({ ...p, pct: Math.round((100 * p.value) / total) })) : [] }
  }

  /** table: grouped rows show "<group> · <count>" on the left and the other measures on the right. */
  function tableModel(panel, result) {
    const q = panel.query
    const cols = valueCols(q, result)
    return objects(result).map((r) => {
      if (!q.by) return { label: value(cols[0], r[cols[0]]), count: '', right: cols.slice(1).map((c) => value(c, r[c])).join(' · '), mono: false }
      return {
        label: groupLabel(q.by, r[q.by], false),
        count: cols.includes('count') ? phrase('count', r.count, q.from) : '',
        right: cols.filter((c) => c !== 'count').map((c) => phrase(c, r[c], q.from)).join(' · '),
        mono: q.by === 'tool',
      }
    })
  }

  /** jobs: one card per job: what it was, how long, where its time went, and its chips. */
  function jobCards(result) {
    return objects(result).map((j) => {
      const dur = j.durationMs ?? ((j.end ?? Date.now()) - j.start)
      const you = j.waitYouMs || 0
      const otherWait = Math.max(0, (j.waitMs || 0) - you)
      const parts = [
        { key: 'model', value: j.modelMs || 0 },
        { key: 'tools', value: j.toolMs || 0 },
        { key: 'you', value: you },
        { key: 'wait', value: otherWait },
      ]
      const known = parts.reduce((s, p) => s + p.value, 0)
      const whole = Math.max(dur || 0, known) || 1
      const chips = []
      const calls = (j.llmCalls || 0) + (j.toolCalls || 0)
      if (j.end == null) chips.push({ text: 'running', tone: 'live' })
      if (j.status === 'error' || j.outcome === 'failed') chips.push({ text: 'failed', tone: 'bad' })
      chips.push({ text: `${calls} calls` })
      if (you >= 60000) chips.push({ text: `${duration(you)} waiting on you`, tone: 'warn' })
      const skills = Array.isArray(j.skills) ? j.skills : []
      chips.push(...(skills.length ? skills.slice(0, 2).map((s) => ({ text: s })) : [{ text: 'no skill' }]))
      if (skills.length > 2) chips.push({ text: `+${skills.length - 2}` })
      if (j.contextPeak) chips.push({ text: `peak ${compact(j.contextPeak)}` })
      return {
        traceId: j.traceId,
        title: j.title || 'Untitled job',
        sub: [cap(j.role), j.model, j.project].filter(Boolean).join(' · '),
        took: duration(j.activeMs ?? dur),
        split: parts.filter((p) => p.value > 0).map((p) => ({ key: p.key, pct: (100 * p.value) / whole })),
        chips,
      }
    })
  }

  // ---------- describing and building panels (Edit board, Add panel) ----------

  const CHART_WORD = { number: 'Number', line: 'Line', bar: 'Bar', table: 'Table', stack: 'Split bar', jobs: 'Job cards' }
  const sinceWord = (s) => {
    const m = /^(\d+)([hd])$/.exec(s || '7d')
    if (!m) return `since ${String(s).slice(0, 10)}`
    return m[2] === 'h' ? `${m[1]} h` : m[1] === '1' ? '1 day' : `${m[1]} days`
  }
  const MEASURE_WORD = (m) => (m === 'count' ? NOUN.jobs : words(fieldOf(m)).replace(/^duration$/, 'time'))

  /** "Line · time · by day · 7 days". */
  function describe(panel) {
    const q = panel.query || {}
    const what = q.measures?.length ? [...new Set(q.measures.map(MEASURE_WORD))].join(', ') : q.from
    return [CHART_WORD[panel.chart] || panel.chart, what, q.by ? `by ${q.by}` : null, sinceWord(q.since)].filter(Boolean).join(' · ')
  }

  /** What Add panel offers. Every pick works on the jobs view, so any measure goes with any grouping. */
  const MEASURES = [
    { id: 'time', label: 'Time', measures: ['p50:durationMs'] },
    { id: 'active', label: 'Active time', measures: ['p50:activeMs'] },
    { id: 'you', label: 'Waiting on you', measures: ['sum:waitYouMs'] },
    { id: 'calls', label: 'Model calls', measures: ['avg:llmCalls'] },
    { id: 'tokens', label: 'Tokens', measures: ['sum:tokensIn', 'sum:tokensOut'] },
    { id: 'jobs', label: 'Jobs', measures: ['count'] },
  ]
  const GROUPS = [
    { id: 'role', label: 'Role' }, { id: 'model', label: 'Model' }, { id: 'engine', label: 'Runtime' },
    { id: 'skill', label: 'Skill' }, { id: 'project', label: 'Project' }, { id: 'day', label: 'Day' },
  ]
  const WINDOWS = [{ id: '24h', label: '24 hours' }, { id: '7d', label: '7 days' }, { id: '30d', label: '30 days' }, { id: '90d', label: '90 days' }]
  const CHARTS = [{ id: 'bar', label: 'Bar' }, { id: 'line', label: 'Line' }, { id: 'number', label: 'Number' }, { id: 'table', label: 'Table' }]

  /** The panel for a set of picks. A number shows the whole window (no grouping); a table keeps every measure. */
  function buildPanel({ id, title, measure, by, since, chart }) {
    const m = MEASURES.find((x) => x.id === measure) || MEASURES[0]
    const query = { from: 'jobs', measures: chart === 'number' ? m.measures.slice(0, 1) : m.measures, since }
    if (chart !== 'number') query.by = by
    if (chart === 'line' && by !== 'day') query.by = 'day'
    if (chart === 'table' && m.id !== 'jobs') query.measures = [...query.measures, 'count']
    return { id, title: title.trim() || m.label, chart, query }
  }
  /** The picks a panel was built from, when Add panel could have built it; else null (hand-written queries). */
  function picksOf(panel) {
    const q = panel.query || {}
    if (q.from !== 'jobs' || q.where || q.fields || !['bar', 'line', 'number', 'table'].includes(panel.chart)) return null
    const ms = (q.measures || []).filter((x, i) => !(panel.chart === 'table' && x === 'count' && i > 0))
    const m = MEASURES.find((x) => x.measures[0] === ms[0])
    if (!m) return null
    return { title: panel.title, measure: m.id, by: q.by || 'day', since: q.since || '7d', chart: panel.chart }
  }
  const defaultTitle = (measure, by, chart) => {
    const m = MEASURES.find((x) => x.id === measure)
    const g = GROUPS.find((x) => x.id === (chart === 'line' ? 'day' : by))
    return chart === 'number' ? m.label : `${m.label} by ${g.label.toLowerCase()}`
  }

  /** A new id from a title, not one of `taken` ("Failed checks" -> "failed-checks", then "failed-checks-2"). */
  function freshId(title, taken, fallback) {
    const used = new Set(taken)
    const base = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34) || fallback
    if (!used.has(base)) return base
    for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`
  }

  /** The page's line under "Insights" for a board. */
  function boardSub(board, failed) {
    const n = board.panels.length
    const base = `${n} panel${n === 1 ? '' : 's'}`
    return failed ? `${base} · ${failed} need${failed === 1 ? 's' : ''} fixing` : `${base} · updates as traces arrive`
  }

  /** Who made a board, for its header: nothing for the user's own, else "made by the Assistant" / "made by <role>". */
  function madeBy(board) {
    const who = String(board?.createdBy || '').trim()
    if (!who || who.toLowerCase() === 'you') return ''
    return who.toLowerCase() === 'assistant' ? 'made by the Assistant' : `made by ${who}`
  }

  const api = {
    madeBy, duration, compact, value, phrase, groupLabel, objects, numberModel, seriesModel, stackModel, tableModel, jobCards,
    describe, buildPanel, freshId, picksOf, defaultTitle, boardSub, MEASURES, GROUPS, WINDOWS, CHARTS, sinceWord,
  }
  if (typeof window !== 'undefined') window.boardView = api
  if (typeof module !== 'undefined') module.exports = api
})()
