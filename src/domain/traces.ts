// Insights traces: what a trace and its spans are, the views boards query, and the rules for totals,
// queries and how long traces are kept. Pure: no I/O. The contract is DESIGN-insights.md.

export type SpanKind = 'AGENT' | 'CHAIN' | 'LLM' | 'TOOL'
export type SpanOp = 'job' | 'spawn' | 'turn' | 'llm' | 'tool' | 'skill' | 'handoff' | 'wait' | 'step'
export type SpanStatus = 'ok' | 'error' | 'unset'
export type ToolCategory = 'read' | 'edit' | 'test' | 'build' | 'screenshot' | 'server' | 'ci' | 'publish' | 'search' | 'web' | 'delegate' | 'mcp' | 'other'
export type WaitingOn = 'you' | 'ci' | 'worker' | 'other'
export type TraceKind = 'job' | 'turn'
export type StartedBy = 'user' | 'worker' | 'monitor' | 'assistant' | 'experiment'
/** Experiment runs' traces start with this; boards, daily totals and the trace list leave them out. */
export const EXPERIMENT_TRACE = 'exp:'

export const SPAN_KINDS: readonly SpanKind[] = ['AGENT', 'CHAIN', 'LLM', 'TOOL']
export const SPAN_OPS: readonly SpanOp[] = ['job', 'spawn', 'turn', 'llm', 'tool', 'skill', 'handoff', 'wait', 'step']

/** Where text lives; a trace never holds it. */
export type TextRef =
  | { kind: 'message'; chat: string; id: string }
  | { kind: 'file'; path: string }
  | { kind: 'step'; chat: string; id: string; index: number }
  | { kind: 'report'; worker: string; index: number }

export type Attrs = Record<string, string | number | boolean>

export interface Span {
  traceId: string
  spanId: string
  parentId: string | null
  kind: SpanKind
  op: SpanOp
  name: string
  start: number
  end: number | null
  status: SpanStatus
  role?: string | null
  engine?: string | null
  model?: string | null
  effort?: string | null
  tokensIn?: number | null
  tokensOut?: number | null
  tokensCached?: number | null
  tokensCacheWrite?: number | null
  tokensThinking?: number | null
  ttftMs?: number | null
  contextUsed?: number | null
  contextWindow?: number | null
  tool?: string | null
  category?: ToolCategory | null
  detail?: string | null
  exitCode?: number | null
  skill?: string | null
  waitingOn?: WaitingOn | null
  report?: string | null
  ref?: TextRef | null
  attrs?: Attrs | null
}

/** A span write: the first one needs kind, op, name and start; later ones only what changed. */
export type SpanInput = Pick<Span, 'traceId' | 'spanId'> & Partial<Omit<Span, 'traceId' | 'spanId'>>

export interface TraceTotals {
  spans: number
  llmCalls: number
  toolCalls: number
  tokensIn: number
  tokensOut: number
  tokensCached: number
  contextPeak: number | null
  contextWindow: number | null
  modelMs: number
  toolMs: number
  waitMs: number
  waitYouMs: number
  spawnMs: number | null
  skills: string[]
}

export interface Trace extends TraceTotals {
  traceId: string
  kind: TraceKind
  title: string
  role: string | null
  engine: string | null
  model: string | null
  project: string | null
  chat: string | null
  worker: string | null
  startedBy: StartedBy | null
  start: number
  end: number | null
  status: SpanStatus
  outcome: string | null
  ref: TextRef | null
}

/** A trace write: the first one needs kind and start; the store keeps the totals itself. */
export type TraceInput = Pick<Trace, 'traceId'> & Partial<Omit<Trace, 'traceId' | keyof TraceTotals>>

export interface TraceLink {
  from: { traceId: string; spanId: string }
  to: { traceId: string; spanId: string | null }
  kind: 'spawned' | 'caused' | 'resumed'
}

export const LINK_KINDS: readonly TraceLink['kind'][] = ['spawned', 'caused', 'resumed']

// ---- Limits on what is stored ----

export const DETAIL_MAX = 200
export const TITLE_MAX = 120
export const ATTRS_MAX = 2048

export function clip(s: string | null | undefined, max: number): string | null | undefined {
  if (s == null) return s
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** Attributes as stored: flat scalars only, dropped whole when too big. */
export function storedAttrs(a: Attrs | null | undefined): string | null | undefined {
  if (a == null) return a
  const flat: Attrs = {}
  for (const [k, v] of Object.entries(a)) if (['string', 'number', 'boolean'].includes(typeof v)) flat[k] = v
  const json = JSON.stringify(flat)
  return json.length > ATTRS_MAX ? null : json
}

// ---- Totals ----

/** The spans a trace's totals are worked out from (the store's own rows). */
export type TotalsSpan = Pick<Span, 'spanId' | 'parentId' | 'op' | 'start' | 'end' | 'tokensIn' | 'tokensOut' | 'tokensCached' | 'contextUsed' | 'contextWindow' | 'skill' | 'waitingOn'>

/**
 * A trace's totals from its spans. Work inside a spawn (the Assistant writing the brief) counts toward the
 * spawn time, not the worker's own model and tool time. Running spans count nothing yet.
 */
export function traceTotals(spans: readonly TotalsSpan[]): TraceTotals {
  const byId = new Map(spans.map((s) => [s.spanId, s]))
  const inSpawn = (s: TotalsSpan): boolean => {
    for (let p = s.parentId, hops = 0; p && hops < 64; hops++) {
      const parent = byId.get(p)
      if (!parent) return false
      if (parent.op === 'spawn') return true
      p = parent.parentId
    }
    return false
  }
  const t: TraceTotals = {
    spans: spans.length, llmCalls: 0, toolCalls: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, contextPeak: null, contextWindow: null,
    modelMs: 0, toolMs: 0, waitMs: 0, waitYouMs: 0, spawnMs: null, skills: [],
  }
  const ordered = [...spans].sort((a, b) => a.start - b.start)
  for (const s of ordered) {
    const ms = s.end == null ? 0 : Math.max(0, s.end - s.start)
    if (s.op === 'spawn') t.spawnMs = s.end == null ? null : ms
    if (s.op === 'skill' && s.skill && !t.skills.includes(s.skill)) t.skills.push(s.skill)
    if (s.op === 'wait') {
      t.waitMs += ms
      if (s.waitingOn === 'you') t.waitYouMs += ms
    }
    if (inSpawn(s)) continue
    if (s.op === 'llm') {
      t.llmCalls++
      t.modelMs += ms
      t.tokensIn += s.tokensIn ?? 0
      t.tokensOut += s.tokensOut ?? 0
      t.tokensCached += s.tokensCached ?? 0
    }
    if (s.op === 'tool') {
      t.toolCalls++
      t.toolMs += ms
    }
    if (s.contextUsed != null) t.contextPeak = Math.max(t.contextPeak ?? 0, s.contextUsed)
    if (s.contextWindow != null) t.contextWindow = s.contextWindow
  }
  return t
}

// ---- Retention and settings ----

export const KEEP_DAYS = { default: 30, min: 1, max: 365 }
export const DAILY_DAYS = { default: 365, min: 7, max: 1825 }

export interface TraceSettings {
  recording: boolean
  keepDays: number
  dailyDays: number
}

/** Hub settings (strings in settings.json) -> trace settings, with defaults for anything missing or bad. */
export function traceSettings(s: Readonly<Record<string, string | undefined>>): TraceSettings {
  const days = (v: string | undefined, r: { default: number; min: number; max: number }) => {
    const n = Number(v)
    return Number.isInteger(n) && n >= r.min && n <= r.max ? n : r.default
  }
  return { recording: s.traces !== 'off', keepDays: days(s.tracesKeepDays, KEEP_DAYS), dailyDays: days(s.tracesDailyDays, DAILY_DAYS) }
}

/** A days setting from a request, or why not. */
export function daysSetting(v: unknown, r: { min: number; max: number }): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= r.min && v <= r.max ? v : null
}

const DAY_MS = 86_400_000
export function cutoffs(now: number, s: Pick<TraceSettings, 'keepDays' | 'dailyDays'>): { spans: number; dailyDay: string } {
  return { spans: now - s.keepDays * DAY_MS, dailyDay: localDay(now - s.dailyDays * DAY_MS) }
}

/** The local date of a moment, YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** [start, end) of a local day. */
export function dayBounds(day: string): [number, number] {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()]
}

// ---- Views and queries (boards, checks, the CLI) ----

export type FieldType = 'text' | 'number' | 'time' | 'list'
export type ViewName = 'jobs' | 'turns' | 'spans' | 'skills' | 'daily' | 'checks' | 'scores' | 'evals' | 'routing'
export const VIEW_NAMES: readonly ViewName[] = ['jobs', 'turns', 'spans', 'skills', 'daily', 'checks', 'scores', 'evals', 'routing']

const T = 'text' as const
const N = 'number' as const
const TM = 'time' as const

export const VIEWS: Record<ViewName, Record<string, FieldType>> = {
  jobs: {
    traceId: T, title: T, role: T, engine: T, model: T, project: T, startedBy: T, start: TM, end: TM, status: T, outcome: T,
    durationMs: N, activeMs: N, modelMs: N, toolMs: N, waitMs: N, waitYouMs: N, spawnMs: N, llmCalls: N, toolCalls: N,
    tokensIn: N, tokensOut: N, tokensCached: N, contextPeak: N, contextWindow: N, skills: 'list', checks: T, checksFailed: N, score: N, thumbs: N,
  },
  turns: {
    traceId: T, spanId: T, chat: T, role: T, engine: T, model: T, effort: T, startedBy: T, start: TM, durationMs: N, ttftMs: N,
    llmCalls: N, toolCalls: N, tokensIn: N, tokensOut: N, contextUsed: N, contextWindow: N,
  },
  spans: {
    traceId: T, spanId: T, kind: T, op: T, name: T, role: T, engine: T, model: T, start: TM, durationMs: N, status: T,
    tool: T, category: T, skill: T, waitingOn: T, report: T, tokensIn: N, tokensOut: N, tokensCached: N, ttftMs: N, contextUsed: N, exitCode: N,
  },
  skills: { traceId: T, skill: T, role: T, engine: T, model: T, project: T, start: TM },
  daily: {
    day: T, kind: T, role: T, engine: T, model: T, traces: N, llmCalls: N, toolCalls: N, tokensIn: N, tokensOut: N, tokensCached: N,
    durationMs: N, modelMs: N, toolMs: N, waitMs: N, waitYouMs: N,
  },
  checks: { traceId: T, title: T, role: T, engine: T, model: T, project: T, start: TM, check: T, name: T, result: T, reason: T, at: TM },
  scores: { traceId: T, title: T, role: T, engine: T, model: T, project: T, start: TM, judge: T, rubric: N, score: N, thumbs: N },
  // One orchestration eval run (docs/designs/orchestration-evals.md); pass is 1 or 0, so avg:pass is the pass rate.
  evals: {
    suite: T, task: T, tier: T, model: T, mode: T, instructions: T, combo: T, start: TM, durationMs: N, pass: N, score: N, end: T,
    failed: T, tokensIn: N, tokensOut: N, llmCalls: N, workers: N, questions: N, record: T,
  },
  // One routing miss (docs/designs/routing-misses.md), tagged routing-miss; week is the Monday it falls in.
  routing: { key: T, start: TM, tag: T, signal: T, wentTo: T, shouldGo: T, rule: T, week: T, caseId: T, record: T },
}

/** The fields a view can be grouped by: its text fields, a job's skills, and day/hour (except daily: day). */
export function groupByFields(view: ViewName): string[] {
  const text = Object.entries(VIEWS[view]).filter(([k, t]) => t === 'text' && !['traceId', 'spanId', 'title', 'name', 'day', 'reason', 'failed', 'record', 'key', 'caseId'].includes(k)).map(([k]) => k)
  if (view === 'jobs') text.push('skill')
  return [...text, ...(view === 'daily' ? ['day'] : ['day', 'hour'])]
}

export const MEASURE_FNS = ['sum', 'avg', 'min', 'max', 'p50', 'p90'] as const
export type MeasureFn = (typeof MEASURE_FNS)[number]

type Where = string | number | boolean | (string | number)[] | { gte?: number; lte?: number }

export interface InsightsQuery {
  from: ViewName
  measures?: string[]
  by?: string | null
  fields?: string[]
  where?: Record<string, Where>
  since?: string
  until?: string
  order?: { field: string; dir: 'asc' | 'desc' }
  limit?: number
}

export interface QueryResult {
  columns: { name: string; type: FieldType }[]
  rows: (string | number | null | string[])[][]
  truncated: boolean
}

export type Measure = { name: string; fn: 'count' } | { name: string; fn: MeasureFn; field: string }
export type WhereClause = { field: string; eq: (string | number)[] } | { field: string; gte?: number; lte?: number }

/** A query checked against the views: everything named exists, the window and limit are in range. */
export interface PlannedQuery {
  view: ViewName
  measures: Measure[]
  by: string | null
  fields: string[]
  where: WhereClause[]
  since: number
  until: number
  order: { field: string; dir: 'asc' | 'desc' }
  limit: number
  columns: { name: string; type: FieldType }[]
}

export class QueryError extends Error {}

export const QUERY_LIMIT = { default: 50, max: 500 }
export const MAX_SINCE_DAYS = 400
export const PERCENTILE_VALUES_MAX = 50_000

/** "24h", "7d", "90m" or an ISO time -> ms since epoch. */
export function parseSince(v: string, now: number): number | null {
  const m = /^(\d{1,4})([mhd])$/.exec(v.trim())
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: DAY_MS }[m[2] as 'm' | 'h' | 'd']
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : t
}

const list = (xs: readonly string[]) => xs.join(', ')

export function planQuery(q: unknown, now: number): PlannedQuery {
  if (!q || typeof q !== 'object') throw new QueryError('A query is a JSON object like {"from":"jobs","measures":["count"],"by":"role"}')
  const o = q as Record<string, unknown>
  const view = o.from as ViewName
  if (!VIEW_NAMES.includes(view)) throw new QueryError(`"from" must be one of: ${list(VIEW_NAMES)}`)
  const fields = VIEWS[view]
  const numeric = Object.keys(fields).filter((k) => fields[k] === 'number' || fields[k] === 'time')
  const known = (f: unknown, what: string, allowed: readonly string[]): string => {
    if (typeof f !== 'string' || !allowed.includes(f)) throw new QueryError(`${what} "${String(f)}" isn't in ${view}; use one of: ${list(allowed)}`)
    return f
  }

  const measures: Measure[] = []
  if (o.measures !== undefined) {
    if (!Array.isArray(o.measures) || o.measures.length === 0 || o.measures.length > 8) throw new QueryError('"measures" is a list of 1 to 8, like ["count", "p50:durationMs"]')
    for (const m of o.measures) {
      if (m === 'count') {
        measures.push({ name: 'count', fn: 'count' })
        continue
      }
      const [fn, field] = typeof m === 'string' ? m.split(':') : []
      if (!MEASURE_FNS.includes(fn as MeasureFn) || !field) throw new QueryError(`measure "${String(m)}" should be count or <${list(MEASURE_FNS)}>:<field>`)
      measures.push({ name: m as string, fn: fn as MeasureFn, field: known(field, 'measure field', numeric) })
    }
  }
  const groupable = groupByFields(view)
  const by = o.by == null ? null : known(o.by, '"by"', groupable)
  if (by && !measures.length) throw new QueryError('"by" needs "measures"')
  const plainFields = Object.keys(fields)
  let chosen: string[] = []
  if (!measures.length) {
    if (o.fields !== undefined && (!Array.isArray(o.fields) || !o.fields.length)) throw new QueryError('"fields" is a non-empty list')
    chosen = o.fields ? (o.fields as unknown[]).map((f) => known(f, 'field', plainFields)) : plainFields
  } else if (o.fields !== undefined) throw new QueryError('"fields" is for plain rows; with "measures" use "by"')

  const where: WhereClause[] = []
  if (o.where !== undefined) {
    if (!o.where || typeof o.where !== 'object' || Array.isArray(o.where)) throw new QueryError('"where" is an object like {"role":"developer"}')
    const filterable = view === 'jobs' ? [...plainFields, 'skill'] : plainFields
    for (const [f, v] of Object.entries(o.where as Record<string, unknown>)) {
      known(f, 'where field', filterable)
      if (typeof v === 'string' || typeof v === 'number') where.push({ field: f, eq: [v] })
      else if (typeof v === 'boolean') where.push({ field: f, eq: [v ? 1 : 0] })
      else if (Array.isArray(v) && v.length && v.length <= 50 && v.every((x) => typeof x === 'string' || typeof x === 'number')) where.push({ field: f, eq: v })
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const r = v as Record<string, unknown>
        const num = (x: unknown) => (x === undefined ? undefined : typeof x === 'number' && Number.isFinite(x) ? x : NaN)
        const gte = num(r.gte)
        const lte = num(r.lte)
        if (Number.isNaN(gte) || Number.isNaN(lte) || (gte === undefined && lte === undefined) || Object.keys(r).some((k) => k !== 'gte' && k !== 'lte')) {
          throw new QueryError(`where.${f}: a range is {"gte": n, "lte": n}`)
        }
        where.push({ field: f, gte, lte })
      } else throw new QueryError(`where.${f}: a value, a list of up to 50 values, or {"gte","lte"}`)
    }
  }

  const since = o.since === undefined ? now - 7 * DAY_MS : typeof o.since === 'string' ? parseSince(o.since, now) : null
  if (since == null) throw new QueryError('"since" is like "24h", "7d" or an ISO time')
  const until = o.until === undefined ? now : typeof o.until === 'string' ? Date.parse(o.until) : NaN
  if (Number.isNaN(until)) throw new QueryError('"until" is an ISO time')
  const earliest = now - MAX_SINCE_DAYS * DAY_MS

  const limit = o.limit === undefined ? QUERY_LIMIT.default : Number(o.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > QUERY_LIMIT.max) throw new QueryError(`"limit" is 1 to ${QUERY_LIMIT.max}`)

  const columns = measures.length
    ? [...(by ? [{ name: by, type: 'text' as FieldType }] : []), ...measures.map((m) => ({ name: m.name, type: 'number' as FieldType }))]
    : chosen.map((f) => ({ name: f, type: fields[f]! }))
  const timeField = view === 'daily' ? 'day' : 'start'
  const defaultOrder = measures.length
    ? by === 'day' || by === 'hour' ? { field: by, dir: 'asc' as const } : { field: measures[0]!.name, dir: 'desc' as const }
    : { field: chosen.includes(timeField) ? timeField : chosen[0]!, dir: 'desc' as const }
  let order = defaultOrder
  if (o.order !== undefined) {
    const r = o.order as Record<string, unknown>
    if (!r || typeof r !== 'object' || (r.dir !== 'asc' && r.dir !== 'desc')) throw new QueryError('"order" is {"field": …, "dir": "asc"|"desc"}')
    order = { field: known(r.field, 'order field', columns.map((c) => c.name)), dir: r.dir }
  }
  return { view, measures, by, fields: chosen, where, since: Math.max(since, earliest), until, order, limit, columns }
}

/** The p-th percentile (0–100) of numbers, nearest-rank; null when there are none. */
export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!
}

/** One measure over a group's values (count is the number of rows; others skip nulls). */
export function measureOf(m: Measure, rows: number, values: readonly number[]): number | null {
  if (m.fn === 'count') return rows
  if (!values.length) return null
  switch (m.fn) {
    case 'sum': return values.reduce((a, b) => a + b, 0)
    case 'avg': return values.reduce((a, b) => a + b, 0) / values.length
    case 'min': return values.reduce((a, b) => Math.min(a, b))
    case 'max': return values.reduce((a, b) => Math.max(a, b))
    case 'p50': return percentile(values, 50)
    case 'p90': return percentile(values, 90)
  }
}
