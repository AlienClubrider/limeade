// Insights boards: a board is a list of panels, and a panel is a chart plus the query that feeds it. Boards are
// data, so the Assistant can write them through the API as well as the user by hand. Also the built-in Overview.
// Pure rules only. The query's fields are checked by the trace store when the panel runs (a bad one shows as
// that panel's error), so a board stays valid when traces later learn new fields.

export type View = 'jobs' | 'turns' | 'spans' | 'skills' | 'daily' | 'checks' | 'scores' | 'evals' | 'routing'
export type Chart = 'number' | 'line' | 'bar' | 'table' | 'stack' | 'jobs' | 'failing'

/** The query a panel runs (DESIGN-insights.md §5). Only its shape is checked here. */
export interface PanelQuery {
  from: View
  measures?: string[]
  by?: string | null
  fields?: string[]
  where?: Record<string, unknown>
  since?: string
  until?: string
  order?: { field: string; dir: 'asc' | 'desc' }
  limit?: number
}

export interface Panel {
  id: string
  title: string
  chart: Chart
  query: PanelQuery
  note?: string
  width?: 'full' | 'half'
  /** A board id: the panel shows "See …›" that opens it. */
  link?: string
}

export interface Board {
  id: string
  title: string
  panels: Panel[]
  /** Who made it: "you" (by hand in the app), "assistant", or another agent's role. Shown on the board. */
  createdBy?: string
  /** What the user asked for, in their words ("show me X and Y"); shown as "You asked: …". */
  asked?: string
  /** Set by the hub when saved. The built-in Overview has none until the user changes it. */
  updated?: number
}

export const OVERVIEW_ID = 'overview'
export const FAILING_ID = 'failing-checks'
export const MAX_BOARDS = 50
export const MAX_PANELS = 24

const VIEWS: readonly View[] = ['jobs', 'turns', 'spans', 'skills', 'daily', 'checks', 'scores', 'evals', 'routing']
const CHARTS: readonly Chart[] = ['number', 'line', 'bar', 'table', 'stack', 'jobs', 'failing']
const GROUPS = ['role', 'engine', 'model', 'project', 'skill', 'tool', 'category', 'op', 'kind', 'status', 'outcome', 'day', 'hour', 'checks', 'check', 'result', 'judge', 'suite', 'task', 'tier', 'mode', 'instructions', 'combo', 'end', 'week', 'signal', 'wentTo', 'shouldGo', 'rule', 'tag']
const ID = /^[a-z0-9-]{1,40}$/
const MEASURE = /^(count|(sum|avg|min|max|p50|p90):[A-Za-z]{1,40})$/
const FIELD = /^[A-Za-z]{1,40}$/
const SINCE = /^(\d{1,3}[hd]|\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?)$/

export class BoardError extends Error {}

const fail = (msg: string): never => {
  throw new BoardError(msg)
}

function text(v: unknown, what: string, max: number, required = true): string | undefined {
  if (v == null || v === '') {
    if (required) fail(`${what} is missing`)
    return undefined
  }
  if (typeof v !== 'string') return fail(`${what} must be text`)
  const t = v.replace(/\s+/g, ' ').trim()
  if (required && !t) fail(`${what} is missing`)
  if (t.length > max) fail(`${what} is longer than ${max} characters`)
  return t || undefined
}

function list(v: unknown, what: string, item: RegExp, max: number): string[] | undefined {
  if (v == null) return undefined
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && item.test(x))) {
    return fail(`${what} must be a list of up to ${max} names`)
  }
  return [...v]
}

/** The query's shape: its view, measures, grouping, filter, window and order. Field names are the store's to check. */
export function parseQuery(q: unknown, where = 'query'): PanelQuery {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return fail(`${where} must be an object`)
  const o = q as Record<string, unknown>
  if (!VIEWS.includes(o.from as View)) return fail(`${where}.from must be one of ${VIEWS.join(', ')}`)
  const out: PanelQuery = { from: o.from as View }
  const measures = list(o.measures, `${where}.measures`, MEASURE, 8)
  if (measures) out.measures = measures
  if (o.by != null) {
    if (!GROUPS.includes(o.by as string)) fail(`${where}.by must be one of ${GROUPS.join(', ')}`)
    out.by = o.by as string
  }
  const fields = list(o.fields, `${where}.fields`, FIELD, 30)
  if (fields) out.fields = fields
  if (o.where != null) {
    if (typeof o.where !== 'object' || Array.isArray(o.where)) fail(`${where}.where must be an object`)
    const w = o.where as Record<string, unknown>
    if (Object.keys(w).length > 12 || Object.keys(w).some((k) => !FIELD.test(k))) fail(`${where}.where has a bad field name`)
    out.where = w
  }
  for (const k of ['since', 'until'] as const) {
    if (o[k] == null) continue
    if (typeof o[k] !== 'string' || !SINCE.test(o[k] as string)) fail(`${where}.${k} must be like "24h", "7d" or an ISO time`)
    out[k] = o[k] as string
  }
  if (o.order != null) {
    const ord = o.order as Record<string, unknown>
    if (typeof ord !== 'object' || typeof ord.field !== 'string' || !/^[\w:]{1,50}$/.test(ord.field) || (ord.dir !== 'asc' && ord.dir !== 'desc')) {
      fail(`${where}.order must be { field, dir: "asc" | "desc" }`)
    }
    out.order = { field: ord.field as string, dir: ord.dir as 'asc' | 'desc' }
  }
  if (o.limit != null) {
    if (!Number.isInteger(o.limit) || (o.limit as number) < 1 || (o.limit as number) > 500) fail(`${where}.limit must be 1 to 500`)
    out.limit = o.limit as number
  }
  // Keep the whole thing small: a board file holds up to 24 of these.
  if (JSON.stringify(out).length > 4000) fail(`${where} is too big`)
  return out
}

export function parsePanel(p: unknown, at: string): Panel {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return fail(`${at} must be an object`)
  const o = p as Record<string, unknown>
  if (typeof o.id !== 'string' || !ID.test(o.id)) fail(`${at}.id must be 1-40 of a-z, 0-9 and -`)
  if (!CHARTS.includes(o.chart as Chart)) fail(`${at}.chart must be one of ${CHARTS.join(', ')}`)
  const panel: Panel = { id: o.id as string, title: text(o.title, `${at}.title`, 80)!, chart: o.chart as Chart, query: parseQuery(o.query, `${at}.query`) }
  const note = text(o.note, `${at}.note`, 80, false)
  if (note) panel.note = note
  if (o.width != null) {
    if (o.width !== 'full' && o.width !== 'half') fail(`${at}.width must be "full" or "half"`)
    panel.width = o.width as 'full' | 'half'
  }
  if (o.link != null) {
    if (typeof o.link !== 'string' || !ID.test(o.link)) fail(`${at}.link must be a board id`)
    panel.link = o.link as string
  }
  return panel
}

/** A board as sent to PUT /insights/boards/:id. The id in the path wins; `updated` is the hub's to set. */
export function parseBoard(b: unknown, id: string): Board {
  if (!ID.test(id)) fail('A board id is 1-40 of a-z, 0-9 and -')
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail('A board must be an object')
  const o = b as Record<string, unknown>
  if (o.id != null && o.id !== id) fail(`The board's id "${String(o.id)}" doesn't match the address ("${id}")`)
  if (!Array.isArray(o.panels)) return fail('panels must be a list')
  if (o.panels.length > MAX_PANELS) fail(`A board holds up to ${MAX_PANELS} panels`)
  const panels = o.panels.map((p, i) => parsePanel(p, `panels[${i}]`))
  const seen = new Set<string>()
  for (const p of panels) {
    if (seen.has(p.id)) fail(`Two panels have the id "${p.id}"`)
    seen.add(p.id)
  }
  const board: Board = { id, title: text(o.title, 'title', 60)!, panels }
  const createdBy = text(o.createdBy, 'createdBy', 40, false)
  if (createdBy) board.createdBy = createdBy
  const asked = text(o.asked, 'asked', 300, false)
  if (asked) board.asked = asked
  return board
}

/** A panel's width when it doesn't say: big numbers sit two to a row, everything else takes the row. */
export const panelWidth = (p: Panel): 'full' | 'half' => p.width ?? (p.chart === 'number' ? 'half' : 'full')

/**
 * The built-in Overview: how long a message takes to become a working worker, how long the Assistant takes to
 * reply, how long a worker job is busy, how full the Assistant's context is, where worker time goes, recent
 * jobs, which skills load and trends by day. Number panels are grouped by day, newest first: the first row is
 * the figure, the rest draw its sparkline.
 */
export const OVERVIEW: Board = {
  id: OVERVIEW_ID,
  title: 'Overview',
  panels: [
    {
      id: 'spawn',
      title: 'Message → worker working',
      chart: 'number',
      note: 'median',
      query: { from: 'jobs', measures: ['p50:spawnMs', 'count'], by: 'day', since: '7d', order: { field: 'day', dir: 'desc' } },
    },
    {
      id: 'reply',
      title: 'Assistant reply',
      chart: 'number',
      note: 'median',
      query: { from: 'turns', measures: ['p50:durationMs', 'p90:durationMs'], by: 'day', where: { chat: 'assistant' }, since: '7d', order: { field: 'day', dir: 'desc' } },
    },
    {
      id: 'active',
      title: 'Worker job, active',
      chart: 'number',
      note: 'median',
      query: { from: 'jobs', measures: ['p50:activeMs', 'sum:waitYouMs'], by: 'day', since: '7d', order: { field: 'day', dir: 'desc' } },
    },
    {
      id: 'context',
      title: 'Assistant context',
      chart: 'number',
      query: { from: 'turns', fields: ['contextUsed', 'contextWindow'], where: { chat: 'assistant' }, since: '7d', limit: 30 },
    },
    {
      id: 'time',
      title: 'Where worker time goes',
      chart: 'stack',
      note: 'last 24 h',
      query: { from: 'spans', measures: ['sum:durationMs'], by: 'category', where: { op: ['llm', 'tool'] }, since: '24h' },
    },
    {
      id: 'recent',
      title: 'Recent jobs',
      chart: 'jobs',
      query: { from: 'jobs', since: '7d', limit: 6 },
    },
    {
      id: 'roles',
      title: 'By role',
      chart: 'table',
      note: '7 days',
      query: { from: 'jobs', measures: ['count', 'p50:durationMs', 'avg:llmCalls'], by: 'role', since: '7d' },
    },
    {
      id: 'tools',
      title: 'Slowest tools',
      chart: 'table',
      note: '7 days',
      query: { from: 'spans', measures: ['p50:durationMs', 'count'], by: 'tool', where: { op: 'tool' }, since: '7d', limit: 6 },
    },
    {
      id: 'checks',
      title: 'Jobs passing all checks',
      chart: 'stack',
      note: '7 days',
      link: FAILING_ID,
      query: { from: 'jobs', measures: ['count'], by: 'checks', where: { checks: ['pass', 'fail'] }, since: '7d' },
    },
    {
      id: 'skills',
      title: 'Skills loaded',
      chart: 'bar',
      note: '7 days',
      query: { from: 'skills', measures: ['count'], by: 'skill', since: '7d', limit: 8 },
    },
    {
      id: 'trend',
      title: 'Jobs and turns by day',
      chart: 'line',
      note: '14 days',
      query: { from: 'daily', measures: ['sum:traces'], by: 'day', since: '14d' },
    },
  ],
}

/** Failing checks across jobs (DESIGN-insights.md §12.6): grouped by check, newest first, each opening its trace. */
export const FAILING: Board = {
  id: FAILING_ID,
  title: 'Failing checks',
  panels: [
    {
      id: 'failing',
      title: 'Failing checks',
      chart: 'failing',
      query: { from: 'checks', fields: ['traceId', 'title', 'role', 'start', 'check', 'name', 'reason'], where: { result: 'fail' }, since: '7d', limit: 200 },
    },
  ],
}

export const EVALS_ID = 'evals'

/** Orchestration evals (docs/designs/orchestration-evals.md): `limeade evals run` fills it. avg:pass is the pass rate. */
export const EVALS: Board = {
  id: EVALS_ID,
  title: 'Evals',
  panels: [
    {
      id: 'combos',
      title: 'Pass rate by combo',
      chart: 'bar',
      note: '30 days',
      query: { from: 'evals', measures: ['avg:pass'], by: 'combo', since: '30d', order: { field: 'avg:pass', dir: 'desc' } },
    },
    {
      id: 'combo-costs',
      title: 'Time and tokens by combo',
      chart: 'table',
      note: '30 days',
      query: { from: 'evals', measures: ['count', 'avg:pass', 'p50:durationMs', 'avg:tokensOut', 'avg:llmCalls'], by: 'combo', since: '30d' },
    },
    {
      id: 'tasks',
      title: 'Pass rate by task',
      chart: 'table',
      note: '30 days',
      width: 'half',
      query: { from: 'evals', measures: ['avg:pass', 'count'], by: 'task', since: '30d', order: { field: 'avg:pass', dir: 'asc' } },
    },
    {
      id: 'tiers',
      title: 'Pass rate by tier',
      chart: 'bar',
      note: '30 days',
      width: 'half',
      query: { from: 'evals', measures: ['avg:pass'], by: 'tier', since: '30d' },
    },
    {
      id: 'failures',
      title: 'Latest failures',
      chart: 'table',
      note: 'which check failed',
      query: { from: 'evals', fields: ['start', 'task', 'combo', 'failed', 'end'], where: { pass: 0 }, since: '30d', limit: 30 },
    },
  ],
}

export const ROUTING_ID = 'routing'

/** Routing misses (docs/designs/routing-misses.md): the hub tags them from the router log and chats. */
export const ROUTING: Board = {
  id: ROUTING_ID,
  title: 'Routing',
  panels: [
    { id: 'this-week', title: 'Misses in the last 7 days', chart: 'number', query: { from: 'routing', measures: ['count'], since: '7d' } },
    { id: 'weekly', title: 'Misses per week', chart: 'bar', note: 'week starting Monday, 90 days', query: { from: 'routing', measures: ['count'], by: 'week', since: '90d', order: { field: 'week', dir: 'asc' } } },
    { id: 'signals', title: 'How they were spotted', chart: 'bar', note: '90 days', query: { from: 'routing', measures: ['count'], by: 'signal', since: '90d' } },
    { id: 'rules', title: 'Which routing step missed', chart: 'bar', note: '90 days', query: { from: 'routing', measures: ['count'], by: 'rule', since: '90d' } },
    { id: 'latest', title: 'Latest misses', chart: 'table', note: 'each is an eval case (limeade evals routing)', query: { from: 'routing', fields: ['start', 'signal', 'wentTo', 'shouldGo', 'rule', 'caseId'], since: '90d', limit: 30 } },
  ],
}

/** The boards that ship, in the order they're listed. */
export const BUILT_IN_BOARDS: readonly Board[] = [OVERVIEW, FAILING, EVALS, ROUTING]
