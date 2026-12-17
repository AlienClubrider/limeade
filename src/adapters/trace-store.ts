// Insights traces in one SQLite file (Node's built-in node:sqlite, no package): a batched writer the
// collectors call through TraceSink, and read-only queries for the Insights page, the CLI and agents.
// Schema and rules: DESIGN-insights.md §4–§5.

import { chmodSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import type { TraceSink } from '../ports.ts'
import {
  DETAIL_MAX, PERCENTILE_VALUES_MAX, QueryError, SPAN_KINDS, SPAN_OPS, TITLE_MAX, clip, cutoffs, dayBounds, localDay, measureOf, planQuery,
  storedAttrs, traceTotals, type PlannedQuery, type QueryResult, type Span, type SpanInput, type TextRef, type TotalsSpan, type Trace,
  type TraceInput, type TraceLink, type TraceSettings,
} from '../domain/traces.ts'
import type { CheckResult, JudgeScore, Thumbs } from '../domain/insights-checks.ts'
import type { EvalRow } from '../domain/evals.ts'
import type { MissRow } from '../domain/routing-misses.ts'

const SCHEMA_VERSION = 2

const SCHEMA = `
CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  role TEXT, engine TEXT, model TEXT, project TEXT, chat TEXT, worker TEXT, started_by TEXT,
  start_ms INTEGER NOT NULL, end_ms INTEGER, status TEXT NOT NULL DEFAULT 'unset', outcome TEXT, ref TEXT,
  spans INTEGER NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, tokens_cached INTEGER NOT NULL DEFAULT 0,
  context_peak INTEGER, context_window INTEGER,
  model_ms INTEGER NOT NULL DEFAULT 0, tool_ms INTEGER NOT NULL DEFAULT 0,
  wait_ms INTEGER NOT NULL DEFAULT 0, wait_you_ms INTEGER NOT NULL DEFAULT 0, spawn_ms INTEGER,
  skills TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS traces_start ON traces(start_ms);
CREATE TABLE IF NOT EXISTS spans (
  trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT,
  kind TEXT NOT NULL, op TEXT NOT NULL, name TEXT NOT NULL,
  start_ms INTEGER NOT NULL, end_ms INTEGER, status TEXT NOT NULL DEFAULT 'unset',
  role TEXT, engine TEXT, model TEXT, effort TEXT,
  tokens_in INTEGER, tokens_out INTEGER, tokens_cached INTEGER, tokens_cache_write INTEGER, tokens_thinking INTEGER,
  ttft_ms INTEGER, context_used INTEGER, context_window INTEGER,
  tool TEXT, category TEXT, detail TEXT, exit_code INTEGER, skill TEXT,
  waiting_on TEXT, report TEXT, ref TEXT, attrs TEXT,
  PRIMARY KEY (trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS spans_start ON spans(start_ms);
CREATE INDEX IF NOT EXISTS spans_skill ON spans(skill) WHERE skill IS NOT NULL;
CREATE TABLE IF NOT EXISTS links (
  from_trace TEXT NOT NULL, from_span TEXT NOT NULL, to_trace TEXT NOT NULL, to_span TEXT, kind TEXT NOT NULL,
  PRIMARY KEY (from_trace, from_span, to_trace, kind)
);
CREATE INDEX IF NOT EXISTS links_to ON links(to_trace);
CREATE TABLE IF NOT EXISTS daily (
  day TEXT NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', engine TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  traces INTEGER NOT NULL, llm_calls INTEGER NOT NULL, tool_calls INTEGER NOT NULL,
  tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, tokens_cached INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL, model_ms INTEGER NOT NULL, tool_ms INTEGER NOT NULL,
  wait_ms INTEGER NOT NULL, wait_you_ms INTEGER NOT NULL,
  PRIMARY KEY (day, kind, role, engine, model)
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Orchestration evals (docs/designs/orchestration-evals.md): one row per run, kept until deleted (no prune).
CREATE TABLE IF NOT EXISTS eval_runs (
  suite TEXT NOT NULL, task TEXT NOT NULL, tier TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, instructions TEXT,
  combo TEXT NOT NULL, start_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, pass INTEGER NOT NULL, score REAL NOT NULL,
  end_reason TEXT NOT NULL, failed TEXT NOT NULL DEFAULT '', tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL,
  llm_calls INTEGER NOT NULL, workers INTEGER NOT NULL, questions INTEGER NOT NULL, record TEXT,
  PRIMARY KEY (suite, task, combo)
);
-- Routing misses (docs/designs/routing-misses.md): one row per missed message, no message text; kept until deleted.
CREATE TABLE IF NOT EXISTS routing_misses (
  key TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, tag TEXT NOT NULL, signal TEXT NOT NULL, went_to TEXT NOT NULL,
  should_go TEXT NOT NULL, rule TEXT NOT NULL, week TEXT NOT NULL, case_id TEXT NOT NULL, record TEXT
);
CREATE TABLE IF NOT EXISTS annotations (
  trace_id TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, span_id TEXT, value REAL, label TEXT, reason TEXT,
  detail TEXT, version TEXT, data TEXT, at_ms INTEGER NOT NULL,
  PRIMARY KEY (trace_id, source, name)
);
CREATE INDEX IF NOT EXISTS annotations_label ON annotations(source, label);
`

type Row = Record<string, SQLInputValue>
type Conv = (v: unknown) => SQLInputValue | undefined

const str: Conv = (v) => (typeof v === 'string' ? v : v === null ? null : undefined)
const int: Conv = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : v === null ? null : undefined)
const json: Conv = (v) => (v === null ? null : v && typeof v === 'object' ? JSON.stringify(v) : undefined)
const oneOf = (allowed: readonly string[]): Conv => (v) => (typeof v === 'string' && allowed.includes(v) ? v : undefined)

/** Span fields -> columns, with how each is stored. */
const SPAN_COLS: [keyof Span, string, Conv][] = [
  ['parentId', 'parent_id', str], ['kind', 'kind', oneOf(SPAN_KINDS)], ['op', 'op', oneOf(SPAN_OPS)], ['name', 'name', (v) => clip(str(v) as string, TITLE_MAX)],
  ['start', 'start_ms', int], ['end', 'end_ms', int], ['status', 'status', oneOf(['ok', 'error', 'unset'])],
  ['role', 'role', str], ['engine', 'engine', str], ['model', 'model', str], ['effort', 'effort', str],
  ['tokensIn', 'tokens_in', int], ['tokensOut', 'tokens_out', int], ['tokensCached', 'tokens_cached', int], ['tokensCacheWrite', 'tokens_cache_write', int],
  ['tokensThinking', 'tokens_thinking', int], ['ttftMs', 'ttft_ms', int], ['contextUsed', 'context_used', int], ['contextWindow', 'context_window', int],
  ['tool', 'tool', str], ['category', 'category', str], ['detail', 'detail', (v) => clip(str(v) as string, DETAIL_MAX)], ['exitCode', 'exit_code', int],
  ['skill', 'skill', str], ['waitingOn', 'waiting_on', str], ['report', 'report', str], ['ref', 'ref', json],
  ['attrs', 'attrs', (v) => storedAttrs(v as Span['attrs'])],
]

const TRACE_COLS: [keyof TraceInput, string, Conv][] = [
  ['kind', 'kind', oneOf(['job', 'turn'])], ['title', 'title', (v) => clip(str(v) as string, TITLE_MAX)], ['role', 'role', str], ['engine', 'engine', str],
  ['model', 'model', str], ['project', 'project', str], ['chat', 'chat', str], ['worker', 'worker', str],
  ['startedBy', 'started_by', oneOf(['user', 'worker', 'monitor', 'assistant', 'experiment'])], ['start', 'start_ms', int], ['end', 'end_ms', int],
  ['status', 'status', oneOf(['ok', 'error', 'unset'])], ['outcome', 'outcome', str], ['ref', 'ref', json],
]

const q = (name: string) => `"${name}"`

/** Each view as a SELECT with the field names of DESIGN-insights.md §5. */
const VIEW_SQL = {
  jobs: `SELECT trace_id AS traceId, title, role, engine, model, project, started_by AS startedBy, start_ms AS start, end_ms AS "end",
    status, outcome, end_ms - start_ms AS durationMs, end_ms - start_ms - wait_ms AS activeMs, model_ms AS modelMs, tool_ms AS toolMs,
    wait_ms AS waitMs, wait_you_ms AS waitYouMs, spawn_ms AS spawnMs, llm_calls AS llmCalls, tool_calls AS toolCalls, tokens_in AS tokensIn,
    tokens_out AS tokensOut, tokens_cached AS tokensCached, context_peak AS contextPeak, context_window AS contextWindow, skills,
    (SELECT CASE WHEN count(*) = 0 THEN NULL WHEN total(a.label = 'fail') > 0 THEN 'fail' ELSE 'pass' END FROM annotations a
      WHERE a.trace_id = traces.trace_id AND a.source = 'check') AS checks,
    (SELECT count(*) FROM annotations a WHERE a.trace_id = traces.trace_id AND a.source = 'check' AND a.label = 'fail') AS checksFailed,
    (SELECT a.value FROM annotations a WHERE a.trace_id = traces.trace_id AND a.source = 'judge' AND a.label = 'done') AS score,
    (SELECT a.value FROM annotations a WHERE a.trace_id = traces.trace_id AND a.source = 'you' AND a.name = 'thumbs') AS thumbs
    FROM traces WHERE kind = 'job' AND trace_id NOT LIKE 'exp:%'`,
  turns: `SELECT s.trace_id AS traceId, s.span_id AS spanId, CASE t.kind WHEN 'turn' THEN 'assistant' ELSE 'worker' END AS chat,
    s.role AS role, s.engine AS engine, s.model AS model, s.effort AS effort,
    COALESCE(json_extract(s.attrs, '$.startedBy'), t.started_by) AS startedBy, s.start_ms AS start, s.end_ms - s.start_ms AS durationMs,
    (SELECT c.ttft_ms FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.op = 'llm' ORDER BY c.start_ms LIMIT 1) AS ttftMs,
    (SELECT count(*) FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.op = 'llm') AS llmCalls,
    (SELECT count(*) FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.op = 'tool') AS toolCalls,
    (SELECT total(c.tokens_in) FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.op = 'llm') AS tokensIn,
    (SELECT total(c.tokens_out) FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.op = 'llm') AS tokensOut,
    (SELECT c.context_used FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.context_used IS NOT NULL ORDER BY c.start_ms DESC LIMIT 1) AS contextUsed,
    (SELECT c.context_window FROM spans c WHERE c.trace_id = s.trace_id AND c.parent_id = s.span_id AND c.context_window IS NOT NULL ORDER BY c.start_ms DESC LIMIT 1) AS contextWindow
    FROM spans s JOIN traces t ON t.trace_id = s.trace_id WHERE s.op = 'turn' AND s.trace_id NOT LIKE 'exp:%'`,
  spans: `SELECT trace_id AS traceId, span_id AS spanId, kind, op, name, role, engine, model, start_ms AS start, end_ms - start_ms AS durationMs,
    status, tool, category, skill, waiting_on AS waitingOn, report, tokens_in AS tokensIn, tokens_out AS tokensOut,
    tokens_cached AS tokensCached, ttft_ms AS ttftMs, context_used AS contextUsed, exit_code AS exitCode FROM spans WHERE trace_id NOT LIKE 'exp:%'`,
  skills: `SELECT s.trace_id AS traceId, s.skill AS skill, s.role AS role, s.engine AS engine, s.model AS model, t.project AS project,
    s.start_ms AS start FROM spans s JOIN traces t ON t.trace_id = s.trace_id WHERE s.op = 'skill' AND s.skill IS NOT NULL AND s.trace_id NOT LIKE 'exp:%'`,
  daily: `SELECT day, kind, role, engine, model, traces, llm_calls AS llmCalls, tool_calls AS toolCalls, tokens_in AS tokensIn,
    tokens_out AS tokensOut, tokens_cached AS tokensCached, duration_ms AS durationMs, model_ms AS modelMs, tool_ms AS toolMs,
    wait_ms AS waitMs, wait_you_ms AS waitYouMs FROM daily`,
  checks: `SELECT a.trace_id AS traceId, t.title AS title, t.role AS role, t.engine AS engine, t.model AS model, t.project AS project,
    t.start_ms AS start, a.name AS "check", json_extract(a.data, '$.name') AS name, a.label AS result, a.reason AS reason, a.at_ms AS at
    FROM annotations a JOIN traces t ON t.trace_id = a.trace_id WHERE a.source = 'check'`,
  evals: `SELECT suite, task, tier, model, mode, instructions, combo, start_ms AS start, duration_ms AS durationMs, pass, score,
    end_reason AS "end", failed, tokens_in AS tokensIn, tokens_out AS tokensOut, llm_calls AS llmCalls, workers, questions, record FROM eval_runs`,
  routing: `SELECT key, start_ms AS start, tag, signal, went_to AS wentTo, should_go AS shouldGo, rule, week, case_id AS caseId, record FROM routing_misses`,
  scores: `SELECT t.trace_id AS traceId, t.title AS title, t.role AS role, t.engine AS engine, t.model AS model, t.project AS project,
    t.start_ms AS start, json_extract(j.data, '$.model') AS judge, CAST(j.version AS INTEGER) AS rubric, j.value AS score, th.value AS thumbs
    FROM traces t LEFT JOIN annotations j ON j.trace_id = t.trace_id AND j.source = 'judge' AND j.label = 'done'
    LEFT JOIN annotations th ON th.trace_id = t.trace_id AND th.source = 'you' AND th.name = 'thumbs'
    WHERE t.kind = 'job' AND (j.trace_id IS NOT NULL OR th.trace_id IS NOT NULL)`,
} as const

export interface TraceFilter {
  kind?: string
  role?: string
  engine?: string
  model?: string
  project?: string
  skill?: string
  status?: string
  since?: number
  until?: number
  /** Words in the title. */
  q?: string
  /** The `next` of the previous page. */
  before?: string
  limit?: number
}

export interface StoreStatus {
  traces: number
  spans: number
  bytes: number
  oldest: number | null
  fixture: boolean
}

export interface TraceStoreOptions {
  /** traces.db, or ':memory:' (tests; no separate read-only connection). */
  file: string
  flushMs?: number
  /** Flush at once when this many writes are waiting. */
  batch?: number
  now?: () => number
  log?: (line: string) => void
  /** After a flush that changed something: the traces it touched, and the worker jobs among them that just ended. */
  onFlush?: (traceIds: string[], endedJobs: string[]) => void
}

export class TraceStore implements TraceSink {
  private db: DatabaseSync
  private ro: DatabaseSync | null = null
  private o: TraceStoreOptions
  private now: () => number
  private log: (line: string) => void
  private spansQ = new Map<string, SpanInput>()
  private tracesQ = new Map<string, TraceInput>()
  private linksQ: TraceLink[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private lastFailLog = 0
  private st: Record<string, StatementSync> = {}

  constructor(o: TraceStoreOptions) {
    this.o = o
    this.now = o.now ?? Date.now
    this.log = o.log ?? ((l) => console.log(l))
    if (o.file !== ':memory:') mkdirSync(dirname(o.file), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(o.file)
    this.db.exec('PRAGMA busy_timeout = 2000')
    if (o.file !== ':memory:') {
      chmodSync(o.file, 0o600)
      // auto_vacuum only takes on a new file, before any table.
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
    }
    const version = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version)
    if (version > SCHEMA_VERSION) throw new Error(`traces.db is from a newer Limeade (schema ${version})`)
    this.db.exec(SCHEMA)
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    // Each column: (given, value). A field left out keeps its value; one given as null is cleared (a reopened job).
    const sets = (cols: [unknown, string, Conv][]) => cols.map(([, c]) => `${c} = CASE WHEN ? THEN ? ELSE ${c} END`).join(', ')
    this.st.updSpan = this.db.prepare(`UPDATE spans SET ${sets(SPAN_COLS)} WHERE trace_id = ? AND span_id = ?`)
    this.st.insSpan = this.db.prepare(`INSERT INTO spans (trace_id, span_id, ${SPAN_COLS.map(([, c]) => c).join(', ')}, status)
      VALUES (?, ?, ${SPAN_COLS.map(() => '?').join(', ')}, 'unset') ON CONFLICT DO NOTHING`)
    this.st.updTrace = this.db.prepare(`UPDATE traces SET ${sets(TRACE_COLS)} WHERE trace_id = ?`)
    this.st.insTrace = this.db.prepare(`INSERT INTO traces (trace_id, ${TRACE_COLS.map(([, c]) => c).join(', ')}) VALUES (?, ${TRACE_COLS.map(() => '?').join(', ')})`)
    this.st.bareTrace = this.db.prepare(`INSERT OR IGNORE INTO traces (trace_id, kind, start_ms)
      SELECT ?, CASE WHEN max(op = 'job') THEN 'job' ELSE 'turn' END, min(start_ms) FROM spans WHERE trace_id = ? HAVING count(*) > 0`)
    this.st.link = this.db.prepare('INSERT OR IGNORE INTO links (from_trace, from_span, to_trace, to_span, kind) VALUES (?, ?, ?, ?, ?)')
    this.st.totalsSpans = this.db.prepare(`SELECT span_id AS spanId, parent_id AS parentId, op, start_ms AS start, end_ms AS "end", tokens_in AS tokensIn,
      tokens_out AS tokensOut, tokens_cached AS tokensCached, context_used AS contextUsed, context_window AS contextWindow, skill, waiting_on AS waitingOn
      FROM spans WHERE trace_id = ?`)
    this.st.setTotals = this.db.prepare(`UPDATE traces SET spans = ?, llm_calls = ?, tool_calls = ?, tokens_in = ?, tokens_out = ?, tokens_cached = ?,
      context_peak = ?, context_window = ?, model_ms = ?, tool_ms = ?, wait_ms = ?, wait_you_ms = ?, spawn_ms = ?, skills = ? WHERE trace_id = ?`)
    this.st.copyDown = this.db.prepare(`UPDATE spans SET role = COALESCE(role, ?), engine = COALESCE(engine, ?), model = COALESCE(model, ?)
      WHERE trace_id = ? AND (role IS NULL OR engine IS NULL OR model IS NULL)`)
    this.st.traceRow = this.db.prepare('SELECT * FROM traces WHERE trace_id = ?')
    this.st.dailyCalc = this.db.prepare(`SELECT count(*) AS n, total(llm_calls) AS llm, total(tool_calls) AS tools, total(tokens_in) AS tin,
      total(tokens_out) AS tout, total(tokens_cached) AS tcached, total(end_ms - start_ms) AS dur, total(model_ms) AS model_ms,
      total(tool_ms) AS tool_ms, total(wait_ms) AS wait_ms, total(wait_you_ms) AS wait_you_ms
      FROM traces WHERE kind = ? AND COALESCE(role, '') = ? AND COALESCE(engine, '') = ? AND COALESCE(model, '') = ?
      AND start_ms >= ? AND start_ms < ? AND end_ms IS NOT NULL AND trace_id NOT LIKE 'exp:%'`)
    this.st.dailyPut = this.db.prepare(`INSERT OR REPLACE INTO daily (day, kind, role, engine, model, traces, llm_calls, tool_calls, tokens_in,
      tokens_out, tokens_cached, duration_ms, model_ms, tool_ms, wait_ms, wait_you_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    if (o.file !== ':memory:') this.ro = new DatabaseSync(o.file, { readOnly: true })
    this.timer = setInterval(() => this.flush(), o.flushMs ?? 1000)
    this.timer.unref()
  }

  // ---- TraceSink: queue, never throw ----

  span(s: SpanInput): void {
    if (!s || typeof s.traceId !== 'string' || typeof s.spanId !== 'string') return
    const key = `${s.traceId}\u0000${s.spanId}`
    this.spansQ.set(key, { ...this.spansQ.get(key), ...defined(s) } as SpanInput)
    this.maybeFlush()
  }

  trace(t: TraceInput): void {
    if (!t || typeof t.traceId !== 'string') return
    this.tracesQ.set(t.traceId, { ...this.tracesQ.get(t.traceId), ...defined(t) } as TraceInput)
    this.maybeFlush()
  }

  link(l: TraceLink): void {
    if (!l?.from?.traceId || !l.from.spanId || !l.to?.traceId || !['spawned', 'caused', 'resumed'].includes(l.kind)) return
    this.linksQ.push(l)
    this.maybeFlush()
  }

  private maybeFlush() {
    if (this.spansQ.size + this.tracesQ.size + this.linksQ.length >= (this.o.batch ?? 500)) this.flush()
  }

  /** Writes everything waiting in one transaction. Returns the traces it touched. */
  flush(): string[] {
    if (!this.spansQ.size && !this.tracesQ.size && !this.linksQ.length) return []
    const spans = [...this.spansQ.values()]
    const traces = [...this.tracesQ.values()]
    const links = this.linksQ
    this.spansQ = new Map()
    this.tracesQ = new Map()
    this.linksQ = []
    const touched = new Set<string>()
    const ended = new Set<string>()
    try {
      this.db.exec('BEGIN')
      for (const t of traces) {
        const vals = TRACE_COLS.map(([f, , conv]) => conv(t[f]) ?? null)
        if (Number(this.st.updTrace!.run(...given(TRACE_COLS, t), t.traceId).changes) === 0) {
          if (t.kind !== 'job' && t.kind !== 'turn') continue
          if (typeof t.start !== 'number') continue
          this.st.insTrace!.run(t.traceId, ...vals.map((v, i) => (TRACE_COLS[i]![1] === 'title' ? (v ?? '') : TRACE_COLS[i]![1] === 'status' ? (v ?? 'unset') : v)))
        }
        touched.add(t.traceId)
        if (typeof t.end === 'number') ended.add(t.traceId)
      }
      for (const s of spans) {
        const vals = SPAN_COLS.map(([f, , conv]) => conv(s[f]) ?? null)
        if (Number(this.st.updSpan!.run(...given(SPAN_COLS, s), s.traceId, s.spanId).changes) === 0) {
          const has = (col: string) => vals[SPAN_COLS.findIndex(([, c]) => c === col)] != null
          if (!has('kind') || !has('op') || !has('name') || !has('start_ms')) continue
          const status = SPAN_COLS.findIndex(([, c]) => c === 'status')
          if (vals[status] == null) vals[status] = 'unset'
          this.st.insSpan!.run(s.traceId, s.spanId, ...vals)
        }
        touched.add(s.traceId)
      }
      for (const l of links) {
        this.st.link!.run(l.from.traceId, l.from.spanId, l.to.traceId, l.to.spanId ?? null, l.kind)
        touched.add(l.from.traceId)
      }
      for (const id of touched) {
        this.st.bareTrace!.run(id, id)
        this.recompute(id)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      const at = this.now()
      if (at - this.lastFailLog > 60_000) {
        this.lastFailLog = at
        this.log(`traces: couldn't save ${spans.length} spans: ${(err as Error).message}`)
      }
      return []
    }
    const ids = [...touched]
    const jobs = [...ended].filter((id) => {
      const r = this.st.traceRow!.get(id) as Row | undefined
      return r?.kind === 'job' && r.end_ms != null
    })
    if (ids.length) this.o.onFlush?.(ids, jobs)
    return ids
  }

  private recompute(traceId: string) {
    const row = this.st.traceRow!.get(traceId) as Row | undefined
    if (!row) return
    if (row.role != null || row.engine != null || row.model != null) this.st.copyDown!.run(row.role, row.engine, row.model, traceId)
    const t = traceTotals(this.st.totalsSpans!.all(traceId) as unknown as TotalsSpan[])
    this.st.setTotals!.run(
      t.spans, t.llmCalls, t.toolCalls, t.tokensIn, t.tokensOut, t.tokensCached, t.contextPeak, t.contextWindow,
      t.modelMs, t.toolMs, t.waitMs, t.waitYouMs, t.spawnMs, JSON.stringify(t.skills), traceId,
    )
    if (row.end_ms != null) {
      const day = localDay(Number(row.start_ms))
      const [from, to] = dayBounds(day)
      const key = [String(row.kind), String(row.role ?? ''), String(row.engine ?? ''), String(row.model ?? '')]
      const d = this.st.dailyCalc!.get(...key, from, to) as Row
      if (Number(d.n) > 0) {
        this.st.dailyPut!.run(day, ...key, d.n, d.llm, d.tools, d.tin, d.tout, d.tcached, d.dur, d.model_ms, d.tool_ms, d.wait_ms, d.wait_you_ms)
      }
    }
  }

  // ---- Retention ----

  /** Deletes traces past the span retention and daily totals past theirs. */
  prune(s: Pick<TraceSettings, 'keepDays' | 'dailyDays'>): { traces: number } {
    this.flush()
    const c = cutoffs(this.now(), s)
    this.db.exec('BEGIN')
    try {
      const old = 'SELECT trace_id FROM traces WHERE start_ms < ?'
      this.db.prepare(`DELETE FROM spans WHERE trace_id IN (${old})`).run(c.spans)
      this.db.prepare(`DELETE FROM links WHERE from_trace IN (${old}) OR to_trace IN (${old})`).run(c.spans, c.spans)
      this.db.prepare(`DELETE FROM annotations WHERE trace_id IN (${old})`).run(c.spans)
      const gone = Number(this.db.prepare('DELETE FROM traces WHERE start_ms < ?').run(c.spans).changes)
      this.db.prepare('DELETE FROM daily WHERE day < ?').run(c.dailyDay)
      this.db.exec('COMMIT')
      this.db.exec('PRAGMA incremental_vacuum')
      return { traces: gone }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // ---- Reads (read-only connection) ----

  private get reader(): DatabaseSync {
    return this.ro ?? this.db
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
  }

  meta(key: string): string | null {
    return ((this.reader.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined)?.value as string) ?? null
  }

  /** An eval run's row (a re-run of the same task and combo in the same suite replaces it). */
  addEvalRun(r: EvalRow, record: string | null): void {
    this.db.prepare(`INSERT OR REPLACE INTO eval_runs (suite, task, tier, model, mode, instructions, combo, start_ms, duration_ms, pass, score,
      end_reason, failed, tokens_in, tokens_out, llm_calls, workers, questions, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.suite, r.task, r.tier, r.model, r.mode, r.instructions, r.combo, Math.round(r.start), Math.round(r.durationMs), r.pass ? 1 : 0, r.score,
        r.end, r.failed, Math.round(r.tokensIn), Math.round(r.tokensOut), Math.round(r.llmCalls), Math.round(r.workers), Math.round(r.questions), record)
  }

  /** A routing miss's row (seen again, e.g. after the weekly review filled in where it should go, it's replaced). */
  addRoutingMiss(r: MissRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO routing_misses (key, start_ms, tag, signal, went_to, should_go, rule, week, case_id, record)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.key, Math.round(r.start), r.tag, r.signal, r.wentTo, r.shouldGo, r.rule, r.week, r.caseId, r.record)
  }

  status(): StoreStatus {
    const r = this.reader.prepare('SELECT (SELECT count(*) FROM traces) AS traces, (SELECT count(*) FROM spans) AS spans, (SELECT min(start_ms) FROM traces) AS oldest').get() as Row
    let bytes = 0
    if (this.o.file !== ':memory:') for (const f of [this.o.file, `${this.o.file}-wal`]) {
      try {
        bytes += statSync(f).size
      } catch {}
    }
    return { traces: Number(r.traces), spans: Number(r.spans), bytes, oldest: r.oldest == null ? null : Number(r.oldest), fixture: this.meta('fixture') === '1' }
  }

  traces(f: TraceFilter = {}): { traces: Trace[]; next: string | null } {
    // Experiment runs open from their experiment, not the list.
    const where: string[] = ["trace_id NOT LIKE 'exp:%'"]
    const args: SQLInputValue[] = []
    for (const k of ['kind', 'role', 'engine', 'model', 'project', 'status'] as const) {
      if (f[k]) {
        where.push(`${k} = ?`)
        args.push(f[k]!)
      }
    }
    if (f.skill) {
      where.push('EXISTS (SELECT 1 FROM json_each(traces.skills) WHERE value = ?)')
      args.push(f.skill)
    }
    if (f.since != null) {
      where.push('start_ms >= ?')
      args.push(f.since)
    }
    if (f.until != null) {
      where.push('start_ms < ?')
      args.push(f.until)
    }
    if (f.q) {
      for (const word of f.q.split(/\s+/).filter(Boolean).slice(0, 8)) {
        where.push("title LIKE ? ESCAPE '\\'")
        args.push(`%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
      }
    }
    const cursor = f.before ? /^(\d+)_(.+)$/.exec(f.before) : null
    if (cursor) {
      where.push('(start_ms < ? OR (start_ms = ? AND trace_id < ?))')
      args.push(Number(cursor[1]), Number(cursor[1]), cursor[2]!)
    }
    const limit = Math.min(200, Math.max(1, Math.floor(f.limit ?? 50)))
    const rows = this.reader
      .prepare(`SELECT * FROM traces ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY start_ms DESC, trace_id DESC LIMIT ?`)
      .all(...args, limit + 1) as Row[]
    const page = rows.slice(0, limit).map(traceFrom)
    const last = page.at(-1)
    return { traces: page, next: rows.length > limit && last ? `${last.start}_${last.traceId}` : null }
  }

  traceDetail(id: string, o: { text?: boolean } = {}): { trace: Trace; spans: Span[]; links: TraceLink[] } | null {
    const row = this.reader.prepare('SELECT * FROM traces WHERE trace_id = ?').get(id) as Row | undefined
    if (!row) return null
    const spans = (this.reader.prepare('SELECT * FROM spans WHERE trace_id = ? ORDER BY start_ms, span_id').all(id) as Row[]).map((r) => spanFrom(r, !!o.text))
    const links = (this.reader.prepare('SELECT * FROM links WHERE from_trace = ? OR to_trace = ?').all(id, id) as Row[]).map((r) => ({
      from: { traceId: String(r.from_trace), spanId: String(r.from_span) },
      to: { traceId: String(r.to_trace), spanId: r.to_span == null ? null : String(r.to_span) },
      kind: r.kind as TraceLink['kind'],
    }))
    return { trace: traceFrom(row), spans, links }
  }

  /** A board panel's or check's query (DESIGN-insights.md §5). Throws QueryError for a bad one. */
  query(spec: unknown): QueryResult {
    const p = planQuery(spec, this.now())
    return p.measures.length ? this.grouped(p) : this.plain(p)
  }

  private filters(p: PlannedQuery, alias = 'v'): { sql: string; args: SQLInputValue[] } {
    const parts: string[] = []
    const args: SQLInputValue[] = []
    if (p.view === 'daily') {
      parts.push(`${alias}.day >= ? AND ${alias}.day <= ?`)
      args.push(localDay(p.since), localDay(p.until))
    } else {
      parts.push(`${alias}.start >= ? AND ${alias}.start < ?`)
      args.push(p.since, p.until)
    }
    for (const w of p.where) {
      const col = p.view === 'jobs' && w.field === 'skill' ? null : `${alias}.${q(w.field)}`
      if ('eq' in w) {
        const marks = w.eq.map(() => '?').join(', ')
        parts.push(col ? `${col} IN (${marks})` : `EXISTS (SELECT 1 FROM json_each(${alias}.skills) WHERE value IN (${marks}))`)
        args.push(...w.eq)
      } else {
        if (!col) throw new QueryError('skill takes a value, not a range')
        if (w.gte !== undefined) {
          parts.push(`${col} >= ?`)
          args.push(w.gte)
        }
        if (w.lte !== undefined) {
          parts.push(`${col} <= ?`)
          args.push(w.lte)
        }
      }
    }
    return { sql: parts.join(' AND '), args }
  }

  private groupKey(p: PlannedQuery): { from: string; key: string | null } {
    const base = `(${VIEW_SQL[p.view]}) v`
    if (!p.by) return { from: base, key: null }
    if (p.view === 'jobs' && p.by === 'skill') return { from: `${base}, json_each(v.skills) sk`, key: 'sk.value' }
    if (p.by === 'day' && p.view !== 'daily') return { from: base, key: "date(v.start / 1000, 'unixepoch', 'localtime')" }
    if (p.by === 'hour') return { from: base, key: "strftime('%Y-%m-%d %H:00', v.start / 1000, 'unixepoch', 'localtime')" }
    return { from: base, key: `v.${q(p.by)}` }
  }

  private plain(p: PlannedQuery): QueryResult {
    const w = this.filters(p)
    const rows = this.reader
      .prepare(`SELECT ${p.fields.map((f) => `v.${q(f)}`).join(', ')} FROM (${VIEW_SQL[p.view]}) v WHERE ${w.sql}
        ORDER BY v.${q(p.order.field)} ${p.order.dir === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`)
      .all(...w.args, p.limit + 1) as Row[]
    return {
      columns: p.columns,
      rows: rows.slice(0, p.limit).map((r) => p.fields.map((f) => (f === 'skills' ? parseList(r[f]) : cell(r[f])))),
      truncated: rows.length > p.limit,
    }
  }

  private grouped(p: PlannedQuery): QueryResult {
    const { from, key } = this.groupKey(p)
    const w = this.filters(p)
    const pct = p.measures.some((m) => m.fn === 'p50' || m.fn === 'p90')
    let out: (string | number | null)[][]
    if (!pct) {
      const sel = p.measures.map((m, i) => (m.fn === 'count' ? `count(*) AS m${i}` : `${m.fn}(v.${q(m.field)}) AS m${i}`))
      const rows = this.reader
        .prepare(`SELECT ${key ? `${key} AS k, ` : ''}${sel.join(', ')} FROM ${from} WHERE ${w.sql} ${key ? 'GROUP BY k' : ''}`)
        .all(...w.args) as Row[]
      out = rows.map((r) => [...(key ? [cell(r.k) as string | null] : []), ...p.measures.map((_, i) => num(r[`m${i}`]))])
    } else {
      const fields = [...new Set(p.measures.flatMap((m) => (m.fn === 'count' ? [] : [m.field])))]
      const rows = this.reader
        .prepare(`SELECT ${key ? `${key} AS k` : 'NULL AS k'}${fields.map((f) => `, v.${q(f)} AS ${q(f)}`).join('')} FROM ${from} WHERE ${w.sql} LIMIT ?`)
        .all(...w.args, PERCENTILE_VALUES_MAX + 1) as Row[]
      if (rows.length > PERCENTILE_VALUES_MAX) throw new QueryError('Too many rows for p50/p90; narrow the time range or add a filter')
      const groups = new Map<string | null, Row[]>()
      for (const r of rows) {
        const k = r.k == null ? null : String(r.k)
        groups.set(k, [...(groups.get(k) ?? []), r])
      }
      if (!key && !groups.size) groups.set(null, [])
      out = [...groups].map(([k, rs]) => [
        ...(key ? [k] : []),
        ...p.measures.map((m) => measureOf(m, rs.length, m.fn === 'count' ? [] : rs.map((r) => r[m.field]).filter((v): v is number => typeof v === 'number'))),
      ])
    }
    const col = p.columns.findIndex((c) => c.name === p.order.field)
    const dir = p.order.dir === 'asc' ? 1 : -1
    out.sort((a, b) => dir * compare(a[col] ?? null, b[col] ?? null))
    return { columns: p.columns, rows: out.slice(0, p.limit), truncated: out.length > p.limit }
  }

  // ---- Scorecards (DESIGN-insights.md §12.5): written straight away, not queued ----

  /** Finished worker jobs that started in [since, until), newest first. */
  endedJobs(since: number, until: number, limit: number): string[] {
    return (this.reader.prepare(`SELECT trace_id FROM traces WHERE kind = 'job' AND end_ms IS NOT NULL AND start_ms >= ? AND start_ms < ?
      ORDER BY start_ms DESC LIMIT ?`).all(since, until, limit) as Row[]).map((r) => String(r.trace_id))
  }

  /** A job's check results, replacing whatever ran before. */
  setChecks(traceId: string, results: readonly CheckResult[]) {
    this.db.exec('BEGIN')
    try {
      this.db.prepare(`DELETE FROM annotations WHERE trace_id = ? AND source = 'check'`).run(traceId)
      const ins = this.db.prepare(`INSERT INTO annotations (trace_id, source, name, span_id, value, label, reason, detail, version, data, at_ms)
        VALUES (?, 'check', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const r of results) {
        ins.run(traceId, r.check, r.spanId ?? null, r.result === 'pass' ? 1 : r.result === 'fail' ? 0 : null, r.result, r.reason,
          clip(r.detail ?? null, DETAIL_MAX) ?? null, r.rev, JSON.stringify({ name: r.name }), r.at)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  setJudge(j: JudgeScore & { tries?: number }) {
    this.db.prepare(`INSERT OR REPLACE INTO annotations (trace_id, source, name, span_id, value, label, reason, detail, version, data, at_ms)
      VALUES (?, 'judge', 'score', NULL, ?, ?, ?, NULL, ?, ?, ?)`).run(j.traceId, j.score, j.state, j.summary, String(j.rubric),
      JSON.stringify({ model: j.model, criteria: j.criteria, error: j.error, tokensIn: j.tokensIn, tokensOut: j.tokensOut, tries: j.tries ?? 0 }), j.at)
  }

  /** Judge scores still to run (queued or cut off mid-run by a restart). */
  pendingJudges(): (JudgeScore & { tries: number })[] {
    return (this.reader.prepare(`SELECT * FROM annotations WHERE source = 'judge' AND label IN ('queued', 'running') ORDER BY at_ms`).all() as Row[]).map(judgeFrom)
  }

  setThumbs(traceId: string, t: Thumbs | null) {
    if (!t) this.db.prepare(`DELETE FROM annotations WHERE trace_id = ? AND source = 'you' AND name = 'thumbs'`).run(traceId)
    else this.db.prepare(`INSERT OR REPLACE INTO annotations (trace_id, source, name, value, label, reason, at_ms) VALUES (?, 'you', 'thumbs', ?, ?, ?, ?)`)
      .run(traceId, t.value === 'up' ? 1 : -1, t.value, t.note, t.at)
  }

  /** What's stored for a trace's scorecard, in the order written (the app orders checks by the list). */
  annotations(traceId: string, o: { text?: boolean } = {}): { checks: CheckResult[]; judge: (JudgeScore & { tries: number }) | null; thumbs: Thumbs | null } {
    const rows = this.reader.prepare('SELECT * FROM annotations WHERE trace_id = ?').all(traceId) as Row[]
    const checks = rows.filter((r) => r.source === 'check').map((r) => ({
      traceId, check: String(r.name), name: String(parseObj(r.data).name ?? r.name), result: r.label as CheckResult['result'],
      reason: String(r.reason ?? ''), detail: o.text ? sOrNull(r.detail) : null, spanId: sOrNull(r.span_id), rev: String(r.version ?? ''), at: Number(r.at_ms),
    }))
    const j = rows.find((r) => r.source === 'judge')
    const th = rows.find((r) => r.source === 'you' && r.name === 'thumbs')
    return {
      checks,
      judge: j ? judgeFrom(j) : null,
      thumbs: th ? { traceId, value: th.label === 'down' ? 'down' : 'up', note: sOrNull(th.reason), at: Number(th.at_ms) } : null,
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.flush()
    this.ro?.close()
    this.db.close()
  }
}

/** Columns that can't be cleared: a null for one of these is ignored. */
const REQUIRED = new Set(['kind', 'op', 'name', 'title', 'start_ms', 'status'])

/** UPDATE arguments: for each column whether the write names it (a bad value counts as not named), then the value. */
function given<T extends object>(cols: [keyof T, string, Conv][], o: T): SQLInputValue[] {
  return cols.flatMap(([f, c, conv]) => {
    const v = o[f] === undefined ? undefined : conv(o[f])
    return v === undefined || (v === null && REQUIRED.has(c)) ? [0, null] : [1, v]
  })
}

function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>
}

function compare(a: string | number | null, b: string | number | null): number {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a < b ? -1 : 1
}

const cell = (v: SQLInputValue): string | number | null => (v == null ? null : typeof v === 'bigint' ? Number(v) : typeof v === 'number' || typeof v === 'string' ? v : null)
const num = (v: SQLInputValue): number | null => (v == null ? null : Number(v))
const n0 = (v: SQLInputValue) => Number(v ?? 0)
const nOrNull = (v: SQLInputValue) => (v == null ? null : Number(v))
const sOrNull = (v: SQLInputValue) => (v == null ? null : String(v))

function parseList(v: SQLInputValue): string[] {
  try {
    const a = JSON.parse(String(v ?? '[]'))
    return Array.isArray(a) ? a.map(String) : []
  } catch {
    return []
  }
}

function parseRef(v: SQLInputValue): TextRef | null {
  if (v == null) return null
  try {
    return JSON.parse(String(v)) as TextRef
  } catch {
    return null
  }
}

function parseObj(v: SQLInputValue): Record<string, unknown> {
  try {
    const o = JSON.parse(String(v ?? '{}'))
    return o && typeof o === 'object' ? o : {}
  } catch {
    return {}
  }
}

function judgeFrom(r: Row): JudgeScore & { tries: number } {
  const d = parseObj(r.data)
  return {
    traceId: String(r.trace_id), state: r.label as JudgeScore['state'], model: String(d.model ?? ''), rubric: Number(r.version ?? 0),
    score: nOrNull(r.value), criteria: Array.isArray(d.criteria) ? (d.criteria as JudgeScore['criteria']) : [], summary: sOrNull(r.reason),
    error: (d.error as JudgeScore['error']) ?? null, tokensIn: (d.tokensIn as number) ?? null, tokensOut: (d.tokensOut as number) ?? null,
    at: Number(r.at_ms), tries: Number(d.tries ?? 0),
  }
}

function traceFrom(r: Row): Trace {
  return {
    traceId: String(r.trace_id), kind: r.kind as Trace['kind'], title: String(r.title ?? ''), role: sOrNull(r.role), engine: sOrNull(r.engine),
    model: sOrNull(r.model), project: sOrNull(r.project), chat: sOrNull(r.chat), worker: sOrNull(r.worker), startedBy: sOrNull(r.started_by) as Trace['startedBy'],
    start: Number(r.start_ms), end: nOrNull(r.end_ms), status: r.status as Trace['status'], outcome: sOrNull(r.outcome), ref: parseRef(r.ref),
    spans: n0(r.spans), llmCalls: n0(r.llm_calls), toolCalls: n0(r.tool_calls), tokensIn: n0(r.tokens_in), tokensOut: n0(r.tokens_out),
    tokensCached: n0(r.tokens_cached), contextPeak: nOrNull(r.context_peak), contextWindow: nOrNull(r.context_window), modelMs: n0(r.model_ms),
    toolMs: n0(r.tool_ms), waitMs: n0(r.wait_ms), waitYouMs: n0(r.wait_you_ms), spawnMs: nOrNull(r.spawn_ms), skills: parseList(r.skills),
  }
}

function spanFrom(r: Row, text: boolean): Span {
  const s: Span = {
    traceId: String(r.trace_id), spanId: String(r.span_id), parentId: sOrNull(r.parent_id), kind: r.kind as Span['kind'], op: r.op as Span['op'],
    name: String(r.name), start: Number(r.start_ms), end: nOrNull(r.end_ms), status: r.status as Span['status'],
  }
  const opt: [keyof Span, string, 'n' | 's'][] = [
    ['role', 'role', 's'], ['engine', 'engine', 's'], ['model', 'model', 's'], ['effort', 'effort', 's'], ['tokensIn', 'tokens_in', 'n'],
    ['tokensOut', 'tokens_out', 'n'], ['tokensCached', 'tokens_cached', 'n'], ['tokensCacheWrite', 'tokens_cache_write', 'n'],
    ['tokensThinking', 'tokens_thinking', 'n'], ['ttftMs', 'ttft_ms', 'n'], ['contextUsed', 'context_used', 'n'], ['contextWindow', 'context_window', 'n'],
    ['tool', 'tool', 's'], ['category', 'category', 's'], ['exitCode', 'exit_code', 'n'], ['skill', 'skill', 's'], ['waitingOn', 'waiting_on', 's'],
    ['report', 'report', 's'],
  ]
  const out = s as unknown as Record<string, unknown>
  for (const [f, c, t] of opt) if (r[c] != null) out[f] = t === 'n' ? Number(r[c]) : String(r[c])
  if (text && r.detail != null) s.detail = String(r.detail)
  if (r.ref != null) s.ref = parseRef(r.ref)
  if (r.attrs != null) {
    try {
      s.attrs = JSON.parse(String(r.attrs))
      // A model call's first words are text: only with text=1, like commands.
      if (!text && s.attrs && 'says' in s.attrs) delete s.attrs.says
    } catch {}
  }
  return s
}
