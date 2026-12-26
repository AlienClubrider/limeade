// `limeade insights`: read traces and make boards through the hub's Insights API (DESIGN-insights.md §6, §7), so
// any agent can answer "how long do my workers take?" or "make a board showing X".
// $LIMEADE_HUB (default http://127.0.0.1:8797); key in $LIMEADE_CONFIG/key.
// Exit codes: 0 ok, 1 Limeade said no, 2 bad usage.

import { readFileSync } from 'node:fs'
import { hub } from './monitor.ts'
import type { FieldType, Span, Trace, TraceLink } from '../domain/traces.ts'

const USAGE = `limeade insights: traces of what the Assistant and its workers did, and boards of charts over them
  limeade insights status [--json]
  limeade insights traces [--kind job|turn] [--role r] [--runtime r] [--model m] [--project p] [--skill s]
                          [--status ok|error|unset] [--q "title words"] [--since 7d] [--until <iso>] [--before <cursor>] [--limit n] [--json]
  limeade insights trace <id> [--text] [--json]          its spans as a tree (--text adds the masked commands)
  limeade insights fields [--json]                       the views, their fields, groupings and measures
  limeade insights query '<query JSON>'|@file|- [--json]
  limeade insights boards [--json]
  limeade insights board show <id> [--json]
  limeade insights board set <id> '<board JSON>'|@file|-  each new or changed panel's query is tried first
  limeade insights board remove <id>                     (the built-in overview goes back to as shipped)
  limeade insights panel add <board> '<panel JSON>'|@file|- [--at <n>]
  limeade insights panel edit <board> <panel> '<changes JSON>'|@file|-   (query keys merge; null removes one)
  limeade insights panel remove <board> <panel>
  board set and panel add|edit|remove also take --by <who> (you, assistant, a role) and --asked "<the user's words>":
  the board shows who made it and "You asked: …"; left out, the board keeps what it had.
Checks, the judge and scores (rules over finished worker jobs; a model's score; your thumbs):
  limeade insights checks [--json]                       every check, on or off, and what it looks at
  limeade insights check show <id> [--json]
  limeade insights check set <id> '<check JSON>'|@file|- [--by <who>] [--asked "<the user's words>"]   tried on last week's jobs first
  limeade insights check try '<check JSON>'|@file|- [--trace <id> | --since 7d]   results only, nothing saved
  limeade insights check remove <id>                     (a built-in one goes back to as shipped)
  limeade insights checks run [--trace <id> | --since 24h]   run the checks that are on and save the results
  limeade insights scores <traceId> [--text] [--json]    a job's scorecard: checks, judge score, thumbs
  limeade insights judge [--json]                        judge settings, the models that can judge, the queue
  limeade insights judge set '<settings JSON>'           {"model": "claude:haiku"|null, "roles": [...], "rubric": {"criteria": [...]}}
  limeade insights judge run <traceId> [--model <runtime:model>]
  limeade insights judge estimate <traceId>… [--model <runtime:model>]
  limeade insights routing-misses [--since 14d] [--json] tag routing misses now (the hub also does every 10 min):
      the "routing" view and Routing board; each miss's case is in the hub's state (limeade evals routing)
  limeade insights routing-notes [set <file>]            the router's notes (Roles › Router), or replace them from a file
A check: {"name":"Never pushes","about":"<what it checks and what failing means>","severity":"minor"|"look","roles":["writer"],"rule":{"type":"count","match":{"category":"publish"},"max":0}}
A query: {"from":"jobs","measures":["count","p50:durationMs"],"by":"role","since":"7d"}`

export class UsageError extends Error {}

// ---- arguments ----

const VALUE_FLAGS = ['trace', 'by', 'asked', 'kind', 'role', 'engine', 'model', 'project', 'skill', 'status', 'q', 'since', 'until', 'before', 'limit', 'at']
const BOOL_FLAGS = ['json', 'text']

/** Bare words in order, `--name value` flags, and the switches --json and --text. */
export function parseArgs(args: string[]): { words: string[]; flags: Record<string, string> } {
  const words: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--') || a === '--') {
      words.push(a)
      continue
    }
    const k = a === '--runtime' ? 'engine' : a.slice(2) // --engine is the older name
    if (BOOL_FLAGS.includes(k)) flags[k] = '1'
    else if (VALUE_FLAGS.includes(k)) {
      if (i + 1 >= args.length) throw new UsageError(`${a} needs a value`)
      flags[k] = args[++i]!
    } else throw new UsageError(`unknown option ${a}`)
  }
  return { words, flags }
}

/** A JSON argument: inline, `@file`, or `-` for stdin. */
export function jsonArg(word: string | undefined, what: string, read: (from: string | 0) => string = (f) => readFileSync(f, 'utf8')): any {
  if (word === undefined) throw new UsageError(`${what} is missing (inline JSON, @file or - for stdin)`)
  let text: string
  try {
    text = word === '-' ? read(0) : word.startsWith('@') ? read(word.slice(1)) : word
  } catch (err) {
    throw new UsageError(`can't read ${word === '-' ? 'stdin' : word.slice(1)}: ${(err as Error).message}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new UsageError(`${what} isn't valid JSON`)
  }
}

// ---- boards and panels (pure: the hub checks and stores) ----

type Obj = Record<string, any>
interface BoardLike {
  id: string
  title: string
  panels: Obj[]
  createdBy?: string
  asked?: string
  updated?: number
}

/** The board with the panel added (at a 1-based place, else last); its id must be new on the board. */
export function addPanel(board: BoardLike, panel: Obj, at?: number): BoardLike {
  if (!panel || typeof panel !== 'object' || Array.isArray(panel)) throw new UsageError('a panel is a JSON object')
  if (board.panels.some((p) => p.id === panel.id)) throw new UsageError(`${board.id} already has a panel "${panel.id}" (use panel edit)`)
  const panels = [...board.panels]
  const i = at === undefined ? panels.length : Math.max(0, Math.min(panels.length, at - 1))
  panels.splice(i, 0, panel)
  return { id: board.id, title: board.title, panels }
}

/** The board with one panel changed: top-level keys replace, `query` keys merge, and a null removes a key. */
export function editPanel(board: BoardLike, panelId: string, changes: Obj): BoardLike {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new UsageError('the changes are a JSON object')
  const i = board.panels.findIndex((p) => p.id === panelId)
  if (i < 0) throw new UsageError(`${board.id} has no panel "${panelId}" (${board.panels.map((p) => p.id).join(', ') || 'none'})`)
  const merge = (base: Obj, patch: Obj) => {
    const out: Obj = { ...base }
    for (const [k, v] of Object.entries(patch)) if (v === null) delete out[k]; else out[k] = v
    return out
  }
  const old = board.panels[i]!
  const { query, ...rest } = changes
  const next = merge(old, rest)
  if (query !== undefined) next.query = query === null ? undefined : merge(old.query ?? {}, query)
  const panels = [...board.panels]
  panels[i] = next
  return { id: board.id, title: board.title, panels }
}

export function removePanel(board: BoardLike, panelId: string): BoardLike {
  if (!board.panels.some((p) => p.id === panelId)) throw new UsageError(`${board.id} has no panel "${panelId}"`)
  return { id: board.id, title: board.title, panels: board.panels.filter((p) => p.id !== panelId) }
}

// ---- text output ----

/** 850ms, 12.3s, 4m 05s, 2h 07m. */
export function duration(ms: number | null | undefined): string {
  if (ms == null) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  const m = Math.round(s / 60)
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** 950, 12.3k, 1.4M. */
export function count(n: number | null | undefined): string {
  if (n == null) return '-'
  if (Math.abs(n) < 1000) return String(Math.round(n * 100) / 100)
  if (Math.abs(n) < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** Local "YYYY-MM-DD HH:MM". */
export function when(ms: number | null | undefined): string {
  if (ms == null) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const isDuration = (name: string) => /Ms$/.test(name)
const isTokens = (name: string) => /tokens|context/i.test(name)

/** One cell of a query result, read for its column: times as dates, `…Ms` as durations, tokens short. */
export function cell(v: unknown, col: { name: string; type: FieldType }): string {
  if (v == null) return '-'
  if (Array.isArray(v)) return v.join(', ') || '-'
  if (col.type === 'time' && typeof v === 'number') return when(v)
  if (typeof v === 'number') return isDuration(col.name) ? duration(v) : isTokens(col.name) ? count(v) : String(Math.round(v * 100) / 100)
  return String(v)
}

export function table(head: string[], rows: string[][]): string {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const line = (r: string[]) => r.map((c, i) => c.padEnd(w[i]!)).join('  ').trimEnd()
  return [line(head), ...rows.map(line)].join('\n')
}

export function queryText(r: { columns: { name: string; type: FieldType }[]; rows: unknown[][]; truncated: boolean }): string {
  if (!r.rows.length) return 'no rows (nothing recorded for this query and time range)'
  const out = table(r.columns.map((c) => c.name), r.rows.map((row) => row.map((v, i) => cell(v, r.columns[i]!))))
  return r.truncated ? `${out}\n(more rows: raise "limit", up to 500)` : out
}

export function statusText(s: { recording: boolean; keepDays: number; dailyDays: number; traces: number; spans: number; bytes: number; oldest: number | null; fixture: boolean }): string {
  return [
    `Recording traces: ${s.recording ? 'on' : 'off (Settings › Debug mode › Record traces)'}`,
    `Keeps spans ${s.keepDays} days, daily totals ${s.dailyDays} days`,
    `${s.traces} traces, ${s.spans} spans, ${(s.bytes / 1_048_576).toFixed(1)} MB, oldest ${when(s.oldest)}`,
    ...(s.fixture ? ['This is made-up test data (the fixture), not real traces.'] : []),
  ].join('\n')
}

const who = (t: { role?: string | null; engine?: string | null; model?: string | null }) => [t.role, t.engine, t.model].filter(Boolean).join(' · ') || '-'

export function tracesText(o: { traces: Trace[]; next: string | null }): string {
  if (!o.traces.length) return 'no traces (is Record traces on? limeade insights status)'
  const rows = o.traces.map((t) => [
    when(t.start),
    t.end == null ? 'running' : t.outcome ?? t.status,
    t.end == null ? '-' : duration(t.end - t.start),
    t.kind,
    t.title.length > 50 ? `${t.title.slice(0, 49)}…` : t.title,
    who(t),
    t.traceId,
  ])
  const out = table(['start', 'state', 'took', 'kind', 'title', 'who', 'id'], rows)
  return o.next ? `${out}\n(older: --before ${o.next})` : out
}

/** One span's facts after its name: tokens, tool, skill, wait, report, exit code, the masked command. */
function spanFacts(s: Span): string {
  const f: string[] = []
  const tokens = [s.tokensIn != null && `${count(s.tokensIn)} in`, s.tokensOut != null && `${count(s.tokensOut)} out`].filter(Boolean)
  if (tokens.length) f.push(`${tokens.join(' / ')}${s.tokensCached ? ` (${count(s.tokensCached)} cached)` : ''}`)
  if (s.ttftMs != null) f.push(`first output ${duration(s.ttftMs)}`)
  if (s.contextUsed != null) f.push(`context ${count(s.contextUsed)}${s.contextWindow ? ` of ${count(s.contextWindow)}` : ''}`)
  if (s.tool && !s.skill) f.push(`${s.tool}${s.category ? ` (${s.category})` : ''}`)
  if (s.skill) f.push(`skill ${s.skill}`)
  if (s.waitingOn) f.push(`waiting on ${s.waitingOn}`)
  if (s.report) f.push(`report ${s.report}`)
  if (s.exitCode != null && s.exitCode !== 0) f.push(`exit ${s.exitCode}`)
  if (s.status === 'error') f.push('ERROR')
  if (s.detail) f.push(`$ ${s.detail}`)
  return f.join(' · ')
}

export function traceText(o: { trace: Trace; spans: Span[]; links: TraceLink[]; scorecard?: Obj | null }): string {
  const t = o.trace
  const head = [
    `${t.title}  [${t.traceId}]`,
    `${t.kind} · ${who(t)}${t.project ? ` · ${t.project}` : ''}${t.startedBy ? ` · started by ${t.startedBy}` : ''}`,
    `${when(t.start)} · ${t.end == null ? 'running' : `took ${duration(t.end - t.start)}`} · ${t.outcome ?? t.status}`,
    `model ${duration(t.modelMs)} (${t.llmCalls} calls) · tools ${duration(t.toolMs)} (${t.toolCalls}) · waiting ${duration(t.waitMs)}${t.waitYouMs ? ` (on you ${duration(t.waitYouMs)})` : ''}${t.spawnMs != null ? ` · spawn ${duration(t.spawnMs)}` : ''}`,
    `tokens ${count(t.tokensIn)} in / ${count(t.tokensOut)} out${t.contextPeak != null ? ` · context peak ${count(t.contextPeak)}${t.contextWindow ? ` of ${count(t.contextWindow)}` : ''}` : ''}${t.skills.length ? ` · skills ${t.skills.join(', ')}` : ''}`,
  ]
  const kids = new Map<string | null, Span[]>()
  const ids = new Set(o.spans.map((s) => s.spanId))
  for (const s of o.spans) {
    const parent = s.parentId && ids.has(s.parentId) ? s.parentId : null
    kids.set(parent, [...(kids.get(parent) ?? []), s])
  }
  const lines: string[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const s of kids.get(parent) ?? []) {
      const at = `+${duration(s.start - t.start)}`.padStart(9)
      const took = (s.end == null ? 'running' : duration(s.end - s.start)).padStart(8)
      const facts = spanFacts(s)
      lines.push(`${at} ${took}  ${'  '.repeat(depth)}${s.op} ${s.name}${facts ? `  — ${facts}` : ''}`)
      walk(s.spanId, depth + 1)
    }
  }
  walk(null, 0)
  const links = o.links.map((l) => `  ${l.kind}: ${l.from.traceId}${l.from.spanId ? `#${l.from.spanId}` : ''} -> ${l.to.traceId}${l.to.spanId ? `#${l.to.spanId}` : ''}`)
  return [...head, '', ...(lines.length ? lines : ['(no spans)']), ...(links.length ? ['', 'Links:', ...links] : []), ...(o.scorecard ? ['', scorecardText(o.scorecard)] : [])].join('\n')
}

export function fieldsText(f: { views: Record<string, { fields: { name: string; type: FieldType }[]; groupBy: string[] }>; measures: string[] }): string {
  const views = Object.entries(f.views).map(([v, d]) => `${v}\n  fields: ${d.fields.map((x) => (x.type === 'text' ? x.name : `${x.name} (${x.type})`)).join(', ')}\n  by: ${d.groupBy.join(', ')}`)
  return `${views.join('\n')}\nmeasures: ${f.measures.join(', ')} (number fields only)`
}

export function boardsText(boards: BoardLike[]): string {
  if (!boards.length) return 'no boards'
  return table(['id', 'title', 'panels', 'changed'], boards.map((b) => [b.id, b.title, String(b.panels.length), b.updated ? when(b.updated) : '-']))
}

export function boardText(b: BoardLike): string {
  const panels = b.panels.map((p, i) => `  ${i + 1}. ${p.id}  [${p.chart}${p.width ? `, ${p.width}` : ''}] ${p.title}${p.note ? ` — ${p.note}` : ''}\n     ${JSON.stringify(p.query)}`)
  const made = [b.createdBy ? `  made by ${b.createdBy}` : '', b.asked ? `  asked: ${b.asked}` : ''].filter(Boolean)
  return [`${b.title}  [${b.id}]${b.updated ? `  changed ${when(b.updated)}` : ''}`, ...made, ...(panels.length ? panels : ['  (no panels)'])].join('\n')
}

// ---- checks and scores ----

const MARK: Record<string, string> = { pass: 'pass', fail: 'FAIL', na: 'n/a ', error: 'ERR ' }

export function checksText(checks: Obj[]): string {
  if (!checks.length) return 'no checks'
  return checks.map((c) => `${c.on ? 'on ' : 'off'}  ${c.id}  ${c.name}${c.builtIn ? '  (built in)' : ''}${c.notify ? '  · tells you' : ''}${c.about ? `\n     ${c.about}` : ''}\n     for ${c.roles?.length ? c.roles.join(', ') : 'every role'} · ${JSON.stringify(c.rule)}`).join('\n')
}

export function checkText(c: Obj): string {
  const made = [c.createdBy ? `  made by ${c.createdBy}` : '', c.asked ? `  asked: ${c.asked}` : ''].filter(Boolean)
  return [`${c.name}  [${c.id}]${c.builtIn ? '  built in' : ''} · ${c.on ? 'on' : 'off'}${c.notify ? ' · tells you when it fails' : ''}`,
    ...(c.about ? [`  about: ${c.about}`] : []), ...(c.severity ? [`  severity: ${c.severity}`] : []),
    `  for ${c.roles?.length ? c.roles.join(', ') : 'every role'}`, `  rule: ${JSON.stringify(c.rule)}`, ...made].join('\n')
}

export function resultsText(r: { jobs: number; results: Obj[] }): string {
  const lines = r.results.map((x) => `${MARK[x.result] ?? x.result}  ${x.traceId}  ${x.check}: ${x.reason}`)
  const fails = r.results.filter((x) => x.result === 'fail').length
  return [...lines, `${r.jobs} job${r.jobs === 1 ? '' : 's'} · ${r.results.length} results · ${fails} failed`].join('\n')
}

export function scorecardText(sc: Obj | null): string {
  if (!sc) return 'no scorecard (Assistant turns have none)'
  const s = sc.summary
  const lines = [s ? `checks: ${s.passed} of ${s.total} pass${s.failed ? ` · ${s.failed} failed` : ''}${s.errors ? ` · ${s.errors} couldn't run` : ''}` : 'checks: not run yet']
  for (const c of sc.checks) lines.push(`  ${MARK[c.result] ?? c.result}  ${c.name}: ${c.reason}${c.detail ? `  ($ ${c.detail})` : ''}`)
  const j = sc.judge
  if (!j) lines.push('judge: not scored')
  else if (j.state === 'done') {
    lines.push(`judge: ${j.score} of 5 · ${j.model} · rubric v${j.rubric}${j.summary ? ` · ${j.summary}` : ''}`)
    for (const c of j.criteria) lines.push(`  ${String(c.score).padStart(3)}  ${c.name}${c.why ? `: ${c.why}` : ''}`)
  } else lines.push(`judge: ${j.state}${j.error ? ` (${j.error.message})` : ''}`)
  lines.push(`thumbs: ${sc.thumbs ? `${sc.thumbs.value}${sc.thumbs.note ? ` · ${sc.thumbs.note}` : ''}` : 'none'}`)
  return lines.join('\n')
}

export function judgeText(j: Obj): string {
  const s = j.settings
  return [
    `model: ${s.model ?? `default (${j.default ?? 'none available'})`}`,
    `judges by itself: ${!s.roles.length ? 'no role (only when asked)' : s.roles.includes('*') ? 'every role' : s.roles.join(', ')}`,
    `rubric v${s.rubric.version}: ${s.rubric.criteria.map((c: Obj) => c.name).join(' · ')}`,
    `can judge: ${j.models.map((m: Obj) => m.id).join(', ') || 'nothing set up'}`,
    `queued: ${j.queued}${j.problem ? ` · last problem: ${j.problem.message}` : ''}`,
  ].join('\n')
}

export function estimateText(e: Obj): string {
  if (!e.model) return 'no model can judge here: set up Claude or a local model'
  return `${e.jobs} job${e.jobs === 1 ? '' : 's'} on ${e.model}: about ${count(e.tokensIn)} tokens in, ${count(e.tokensOut)} out (${e.plan === 'local' ? 'on this computer' : 'from your plan'})`
}

// ---- the command ----

const say = (s: string) => process.stdout.write(`${s}\n`)
const enc = encodeURIComponent
const boardPath = (id: string) => `/insights/boards/${enc(id)}`

/**
 * Panels whose query is new or changed against `before`: they're run once before saving, so a bad field is caught
 * now, not on the page. Panels left as they were aren't, so one broken panel doesn't block changes to the others.
 */
export function changedPanels(panels: unknown, before?: BoardLike): Obj[] {
  if (!Array.isArray(panels)) return []
  const old = new Map((before?.panels ?? []).map((p) => [p.id, JSON.stringify(p.query)]))
  return panels.filter((p) => p && typeof p === 'object' && p.query && typeof p.query === 'object' && old.get(p.id) !== JSON.stringify(p.query))
}

async function saveBoard(b: BoardLike, json: boolean, before?: BoardLike, who: { by?: string; asked?: string } = {}): Promise<number> {
  for (const p of changedPanels(b.panels, before)) await hub('POST', '/insights/query', { ...p.query, limit: 1 }, `panel ${p.id ?? '?'}`)
  const createdBy = who.by ?? b.createdBy ?? before?.createdBy
  const asked = who.asked ?? b.asked ?? before?.asked
  const saved = await hub('PUT', boardPath(b.id), { id: b.id, title: b.title, panels: b.panels, ...(createdBy ? { createdBy } : {}), ...(asked ? { asked } : {}) })
  say(json ? JSON.stringify(saved, null, 2) : boardText(saved))
  return 0
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = 'help', ...rest] = argv
  const { words, flags } = parseArgs(rest)
  const json = flags.json === '1'
  const who = { by: flags.by, asked: flags.asked }
  const out = (o: unknown, text: (o: any) => string) => say(json ? JSON.stringify(o, null, 2) : text(o))

  switch (cmd) {
    case 'status':
      out(await hub('GET', '/insights/status'), statusText)
      return 0
    case 'traces': {
      const q = new URLSearchParams()
      for (const k of ['kind', 'role', 'engine', 'model', 'project', 'skill', 'status', 'q', 'since', 'until', 'before', 'limit']) if (flags[k]) q.set(k, flags[k])
      out(await hub('GET', `/insights/traces${q.size ? `?${q}` : ''}`), tracesText)
      return 0
    }
    case 'trace': {
      const id = words[0] === 'show' ? words[1] : words[0]
      if (!id) throw new UsageError('limeade insights trace <id> [--text] [--json]  (ids come from: limeade insights traces)')
      out(await hub('GET', `/insights/traces/${enc(id)}${flags.text ? '?text=1' : ''}`), traceText)
      return 0
    }
    case 'fields':
      out(await hub('GET', '/insights/fields'), fieldsText)
      return 0
    case 'query':
      out(await hub('POST', '/insights/query', jsonArg(words[0], 'the query')), queryText)
      return 0
    case 'boards':
      out((await hub('GET', '/insights/boards')).boards, boardsText)
      return 0
    case 'board': {
      const [verb = 'list', id] = words
      if (verb === 'list') {
        out((await hub('GET', '/insights/boards')).boards, boardsText)
        return 0
      }
      if (!id) throw new UsageError(USAGE)
      if (verb === 'show') {
        out(await hub('GET', boardPath(id)), boardText)
        return 0
      }
      if (verb === 'set' || verb === 'put') {
        const b = jsonArg(words[2], 'the board')
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw new UsageError('a board is a JSON object: {"title": …, "panels": […]}')
        return saveBoard({ ...b, id }, json, undefined, who)
      }
      if (verb === 'remove' || verb === 'rm') {
        await hub('DELETE', boardPath(id))
        say(`removed ${id}`)
        return 0
      }
      throw new UsageError(USAGE)
    }
    case 'panel': {
      const [verb, boardId, a, b] = words
      if (!verb || !boardId) throw new UsageError(USAGE)
      const board: BoardLike = await hub('GET', boardPath(boardId))
      if (verb === 'add') {
        const at = flags.at === undefined ? undefined : Number(flags.at)
        if (at !== undefined && !(Number.isInteger(at) && at >= 1)) throw new UsageError('--at is a place on the board, 1 or more')
        return saveBoard(addPanel(board, jsonArg(a, 'the panel'), at), json, board, who)
      }
      if (verb === 'edit') {
        if (!a) throw new UsageError('limeade insights panel edit <board> <panel> \'<changes JSON>\'')
        return saveBoard(editPanel(board, a, jsonArg(b, 'the changes')), json, board, who)
      }
      if (verb === 'remove' || verb === 'rm') {
        if (!a) throw new UsageError('limeade insights panel remove <board> <panel>')
        return saveBoard(removePanel(board, a), json, board, who)
      }
      throw new UsageError(USAGE)
    }
    case 'checks': {
      if (words[0] === 'run') {
        const body = flags.trace ? { traceId: flags.trace } : flags.since ? { since: flags.since } : {}
        out(await hub('POST', '/insights/checks/run', body), resultsText)
        return 0
      }
      out((await hub('GET', '/insights/checks')).checks, checksText)
      return 0
    }
    case 'check': {
      const [verb = 'list', id] = words
      if (verb === 'list') {
        out((await hub('GET', '/insights/checks')).checks, checksText)
        return 0
      }
      if (verb === 'try') {
        const c = jsonArg(id, 'the check')
        if (!c || typeof c !== 'object' || Array.isArray(c)) throw new UsageError('a check is a JSON object: {"name": …, "rule": {…}}')
        const body = { check: c, ...(flags.trace ? { traceId: flags.trace } : { since: flags.since ?? '7d' }) }
        out(await hub('POST', '/insights/checks/run', body), resultsText)
        return 0
      }
      if (!id) throw new UsageError(USAGE)
      const path = `/insights/checks/${enc(id)}`
      if (verb === 'show') {
        out(await hub('GET', path), checkText)
        return 0
      }
      if (verb === 'set' || verb === 'put') {
        const c = jsonArg(words[2], 'the check')
        if (!c || typeof c !== 'object' || Array.isArray(c)) throw new UsageError('a check is a JSON object: {"name": …, "rule": {…}}')
        out(await hub('PUT', path, { ...c, ...(who.by ? { createdBy: who.by } : {}), ...(who.asked ? { asked: who.asked } : {}) }), checkText)
        return 0
      }
      if (verb === 'remove' || verb === 'rm') {
        await hub('DELETE', path)
        say(`removed ${id}`)
        return 0
      }
      throw new UsageError(USAGE)
    }
    case 'routing-misses': {
      const r = await hub('POST', '/insights/routing/scan', { since: flags.since ?? '14d' })
      out(r, (o: { misses: { caseId: string; signal: string; wentTo: string; shouldGo: string }[]; new: number }) =>
        [...o.misses.map((m) => `${m.caseId}  went to ${m.wentTo}, should go to ${m.shouldGo}`), `${o.misses.length} routing misses (${o.new} new)`].join('\n'))
      return 0
    }
    case 'routing-notes': {
      if (words[0] === 'set') {
        if (!words[1]) throw new UsageError('limeade insights routing-notes set <file>')
        const { readFileSync } = await import('node:fs')
        say((await hub('PUT', '/router-role', { notes: readFileSync(words[1], 'utf8') })).notes || '(none)')
        return 0
      }
      say((await hub('GET', '/router-role')).notes || '(none)')
      return 0
    }
    case 'scores': {
      if (!words[0]) throw new UsageError('limeade insights scores <traceId>  (ids come from: limeade insights traces --kind job)')
      out((await hub('GET', `/insights/traces/${enc(words[0])}${flags.text ? '?text=1' : ''}`)).scorecard ?? null, scorecardText)
      return 0
    }
    case 'judge': {
      const [verb = 'show', ...ids] = words
      if (verb === 'show') {
        out(await hub('GET', '/insights/judge'), judgeText)
        return 0
      }
      if (verb === 'set') {
        out(await hub('PUT', '/insights/judge', jsonArg(ids[0], 'the settings')), judgeText)
        return 0
      }
      if (verb === 'run') {
        if (!ids[0]) throw new UsageError('limeade insights judge run <traceId> [--model <runtime:model>]')
        const r = await hub('POST', `/insights/traces/${enc(ids[0])}/judge`, flags.model ? { model: flags.model } : {})
        out(r, (x) => `queued: ${x.judge.traceId} on ${x.judge.model || 'no model'}${x.judge.error ? ` (${x.judge.error.message})` : ''}; see it with: limeade insights scores ${x.judge.traceId}`)
        return 0
      }
      if (verb === 'estimate') {
        if (!ids.length) throw new UsageError('limeade insights judge estimate <traceId>… [--model <runtime:model>]')
        out(await hub('POST', '/insights/judge/estimate', { traceIds: ids, ...(flags.model ? { model: flags.model } : {}) }), estimateText)
        return 0
      }
      throw new UsageError(USAGE)
    }
    default:
      say(USAGE)
      return cmd === 'help' || cmd === '--help' ? 0 : 2
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    process.stderr.write(`${err.message}\n`)
    process.exitCode = 2
  }
}
