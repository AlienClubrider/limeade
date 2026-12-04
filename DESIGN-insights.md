# Insights: traces, boards and experiments (design + contract)

Status: phase 1 contract, 2026-12-04. Phase 1 = trace core, collectors, trace viewer, Insights page, agent
access. Phase 2 = checks, judge, thumbs and experiments (only the parts the contract must leave room for are
described here).

This file is the contract the phase 1 workers build against. Change it only through the Insights lead
(integrator); every change lands here first, in the same commit as the code that needs it.

## 1. What it is

- Every Assistant turn and every worker job leaves a **trace**: a tree of timed **spans**.
- Span kinds follow Phoenix / OpenInference (`AGENT`, `CHAIN`, `LLM`, `TOOL`), so the ideas carry over.
  Limeade adds an `op` that says which of its own steps a span is (spawn, turn, model call, tool, skill load,
  handoff, wait).
- Traces live in one SQLite file in Limeade's own state folder, written through Node's built-in
  `node:sqlite` (no new package, no separate service). Nothing leaves the computer.
- **No prompt or reply text is copied into traces.** A span holds a *pointer* (`ref`) to where the text
  already lives (a chat message, a brief file). Tool commands are kept masked and cut to 200 characters,
  as the activity rows already show them. The API returns text and commands only when asked (`text=1`),
  and the app asks only while Debug mode is on.
- **No hub-side gate on text (decided 2026-12-04).** Debug mode is a per-device view setting, so the hub
  can't know it, and it isn't a security boundary: any caller with the owner's session or key can already
  read the chats and brief files the refs point to. `text=1` (and `limeade insights trace --text`) is
  therefore gated by the app (asks only with Debug mode on) and by the limeade-insights skill's rule (use
  `--text` only when the user asks what a run ran, never copy commands elsewhere). What keeps text safe is
  that traces never store it: `detail` is masked and cut to 200 characters, everything else is a pointer.
- It is generic: roles, skills, projects, engines and models are whatever names the user's own agents
  report. Nothing assumes this computer's roles or folders.

Nothing about Insights appears in chats. There is no context bar and no per-reply footer or trace link under
Assistant or worker replies; context and timings are seen only inside Insights (Boards and Traces).

## 2. Switches

| Switch | Where | Default | Effect |
|---|---|---|---|
| **Debug mode** | Settings, per device: `localStorage['limeade.debug'] === '1'` | off | On: the menu shows **Insights** (tabs Boards / Traces / Experiments); the app asks for text (`text=1`). Off: nothing about Insights is visible anywhere. |
| **Record traces** | Settings › Debug mode section (shown only when Debug mode is on); hub setting `traces` | on | Off: collectors write nothing (a no-op sink). Existing traces stay until retention removes them. |
| Keep spans (days) | hub setting `tracesKeepDays` | 30 | Spans and traces older than this are deleted. 1–365. |
| Keep daily totals (days) | hub setting `tracesDailyDays` | 365 | Daily totals older than this are deleted. 7–1825. |

Hub settings go through the existing `GET/PUT /settings`:

```
GET /settings  -> { …, traces: true, tracesKeepDays: 30, tracesDailyDays: 365 }
PUT /settings  { traces: false }            -> the same shape back
PUT /settings  { tracesKeepDays: 14 }       (also tracesDailyDays; out of range: 400)
```

Recording with Debug mode off is deliberate: it costs one batched insert a second at most, and the history is
there when Debug mode is turned on.

## 3. Span model

```ts
type SpanKind = 'AGENT' | 'CHAIN' | 'LLM' | 'TOOL'
type SpanOp = 'job' | 'spawn' | 'turn' | 'llm' | 'tool' | 'skill' | 'handoff' | 'wait' | 'step'
type SpanStatus = 'ok' | 'error' | 'unset'
type ToolCategory = 'read' | 'edit' | 'test' | 'build' | 'screenshot' | 'server' | 'ci' | 'publish'
                  | 'search' | 'web' | 'delegate' | 'mcp' | 'other'
type WaitingOn = 'you' | 'ci' | 'worker' | 'other'

/** Where text lives; the trace never holds it. Resolved by GET /insights/text. */
type TextRef =
  | { kind: 'message'; chat: string; id: string }        // a chat message (the Assistant's, a worker's)
  | { kind: 'file'; path: string }                        // a brief file, under the user's home
  | { kind: 'step'; chat: string; id: string; index: number } // one step of a reply (its masked command)

interface Span {
  traceId: string            // e.g. "job:<workerId>" or "turn:<chatId>:<messageId>"; any unique string
  spanId: string             // unique within the trace
  parentId: string | null    // null: the trace's root
  kind: SpanKind
  op: SpanOp
  name: string               // short label: "Spawn", "npm check", "Write the brief", "limeade-monitors"
  start: number              // ms since epoch
  end: number | null         // null while running
  status: SpanStatus
  // Who and what (copied down from the trace when not set)
  role?: string | null       // role name as the agent reports it ("developer")
  engine?: string | null     // engine id ("claude", "codex", "gemini", "opencode", "acp:<id>")
  model?: string | null      // model id as the engine reports it ("claude-opus-5-5")
  effort?: string | null
  // LLM spans
  tokensIn?: number | null       // prompt tokens including cached
  tokensOut?: number | null      // output tokens including thinking
  tokensCached?: number | null   // cache reads
  tokensCacheWrite?: number | null
  tokensThinking?: number | null
  ttftMs?: number | null         // time to first output
  contextUsed?: number | null    // context in use after this call
  contextWindow?: number | null
  // TOOL spans
  tool?: string | null           // tool name ("Bash", "Edit", "mcp__github__create_pr", "Skill")
  category?: ToolCategory | null
  detail?: string | null         // masked command / file / URL, <= 200 chars; returned only with text=1
  exitCode?: number | null
  skill?: string | null          // op 'skill': the skill's name
  // wait spans
  waitingOn?: WaitingOn | null
  // handoff spans
  report?: string | null         // the fleet state: done, failed, needs-decision, blocked, paused, working
  ref?: TextRef | null           // the text behind this span (asked / prompt / reply)
  attrs?: Record<string, string | number | boolean> | null  // anything else, small (<= 2 KB JSON)
}
```

Which spans make a trace:

| op | kind | Parent | Holds |
|---|---|---|---|
| `job` | AGENT | root of a worker trace | title, role, engine, model, project, `ref` = the brief |
| `spawn` | AGENT | `job` | from the user's message to the worker's first output; children: `llm` "Brief" (the Assistant writing the brief), `tool` "fleet start", `step` "Engine up", `step` "First words" |
| `turn` | CHAIN | `job`, or root of an Assistant trace | who started it (`attrs.startedBy`: user, worker, monitor, assistant), engine, model, effort, `ref` = the prompt message |
| `llm` | LLM | `turn` or `spawn` | tokens, time to first output, context, `ref` = the reply |
| `tool` | TOOL | `turn` | tool, category, masked detail, exit code |
| `skill` | TOOL | `turn` | `skill` name |
| `handoff` | AGENT | `job` | a worker status report (`report`), linked to the Assistant turn it caused |
| `wait` | CHAIN | `job` or `turn` | time waiting on you / CI / another worker (`waitingOn`) |
| `step` | CHAIN | any | anything else worth a bar (engine start, first words) |

Traces:

```ts
type TraceKind = 'job' | 'turn'   // a worker job, or one Assistant turn

interface Trace {
  traceId: string
  kind: TraceKind
  title: string              // the worker's title, or the first line of the asked message (masked, <= 120)
  role: string | null
  engine: string | null
  model: string | null
  project: string | null     // the folder's last part ("my-app"), never a full path
  chat: string | null        // the chat id (the Assistant's, or the worker's chat)
  worker: string | null      // the worker id, for jobs
  startedBy: 'user' | 'worker' | 'monitor' | 'assistant' | null
  start: number
  end: number | null
  status: SpanStatus
  outcome: string | null     // jobs: done | failed | stopped | … (the last report)
  ref: TextRef | null        // what was asked
  // Totals, kept up to date by the store as spans land (§5)
  spans: number
  llmCalls: number
  toolCalls: number
  tokensIn: number
  tokensOut: number
  tokensCached: number
  contextPeak: number | null
  contextWindow: number | null
  modelMs: number            // sum of LLM span time
  toolMs: number             // sum of TOOL span time
  waitMs: number             // sum of wait spans
  waitYouMs: number          // wait spans with waitingOn 'you'
  spawnMs: number | null     // the spawn span's length (message -> worker working)
  skills: string[]           // skills loaded, in order, no repeats
}

interface TraceLink {
  from: { traceId: string; spanId: string }   // e.g. the Assistant turn's "fleet start" tool span
  to: { traceId: string; spanId: string | null }
  kind: 'spawned' | 'caused' | 'resumed'      // spawned a worker; a handoff caused a turn; a restart
}
```

## 4. Storage

One file: `<STATE_DIR>/traces.db` (default `~/.local/state/limeade/traces.db`), mode 0600, WAL, incremental
auto-vacuum. `PRAGMA user_version` holds the schema version (1). Opened read-write by the store's writer and
again read-only (`readOnly: true`, defensive) for every query.

```sql
CREATE TABLE traces (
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
CREATE INDEX traces_start ON traces(start_ms);

CREATE TABLE spans (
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
CREATE INDEX spans_start ON spans(start_ms);
CREATE INDEX spans_skill ON spans(skill) WHERE skill IS NOT NULL;

CREATE TABLE links (
  from_trace TEXT NOT NULL, from_span TEXT NOT NULL, to_trace TEXT NOT NULL, to_span TEXT, kind TEXT NOT NULL,
  PRIMARY KEY (from_trace, from_span, to_trace, kind)
);
CREATE INDEX links_to ON links(to_trace);

-- Daily totals, kept longer than spans (trends over a year).
CREATE TABLE daily (
  day TEXT NOT NULL,            -- local date, YYYY-MM-DD
  kind TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', engine TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  traces INTEGER NOT NULL, llm_calls INTEGER NOT NULL, tool_calls INTEGER NOT NULL,
  tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, tokens_cached INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL, model_ms INTEGER NOT NULL, tool_ms INTEGER NOT NULL,
  wait_ms INTEGER NOT NULL, wait_you_ms INTEGER NOT NULL,
  PRIMARY KEY (day, kind, role, engine, model)
);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);  -- 'fixture' = '1' when loaded from the fixture
```

Phase 2 adds (version 2, not created in phase 1): `annotations(trace_id, span_id, name, value, label, reason,
source 'check'|'judge'|'you', at_ms)` and the experiment tables.

### Writing

Collectors write through one port, in process (`src/ports.ts`):

```ts
interface TraceSink {
  /** A span started or changed: upsert by (traceId, spanId); fields not given keep their value, null clears one. */
  span(s: SpanInput): void
  /** A trace started or changed: upsert; the store keeps the totals itself. */
  trace(t: TraceInput): void
  link(l: TraceLink): void
}
```

In the hub the sink is `insights.sink` (`src/app/insights.ts`, made in `src/main.ts`): pass it to collectors.
It drops everything while Record traces is off.

`SpanInput` is `Span` with only `traceId`, `spanId`, `kind`, `op`, `name` and `start` required on first write
(later writes for the same span need only `traceId`, `spanId` and the fields that changed). A field given as
`null` is cleared (a reopened job's `end`), except kind, op, name, title, start and status, which keep their value. `TraceInput` is
`Trace` without the totals, with only `traceId`, `kind` and `start` required on first write.

- Calls never throw and never block a turn: they queue, and the store flushes every second (or at 500
  queued writes) in one transaction. A failed flush is logged once a minute and dropped.
- Spans for a trace not written yet create a bare trace row (kind from the span's root op: `job` -> job,
  else turn) so collectors may write in any order.
- Totals (§3, `Trace`) are recomputed from the trace's spans at each flush that touched it; the daily row
  for the trace's start day is recomputed when the trace ends (`end` set).
- With Record traces off the sink is a no-op.

Outside the hub process (a server's own `fleet` scripts), the same writes go through
`POST /insights/spans` (§6), same shapes, bearer key only.

### Retention

At start and then every hour: delete traces (and their spans and links) whose `start_ms` is older than
`tracesKeepDays`, daily rows older than `tracesDailyDays`, then `PRAGMA incremental_vacuum`. About 130 MB at
60k spans a week with the 30-day default.

## 5. Read model: views for boards and checks

Boards and checks never write SQL. A query is a small JSON spec over five named views; the store turns it into
a parameterised SELECT on the read-only connection. Unknown views, fields or measures are refused with a 400
that names what is allowed.

| View | One row per | Fields |
|---|---|---|
| `jobs` | worker trace | traceId, title, role, engine, model, project, startedBy, start, end, status, outcome, durationMs, activeMs (duration − wait), modelMs, toolMs, waitMs, waitYouMs, spawnMs, llmCalls, toolCalls, tokensIn, tokensOut, tokensCached, contextPeak, contextWindow, skills |
| `turns` | `turn` span (Assistant turns and worker turns) | traceId, spanId, chat (`assistant` or `worker`), role, engine, model, effort, startedBy, start, durationMs, ttftMs (first LLM's), llmCalls, toolCalls, tokensIn, tokensOut, contextUsed (last), contextWindow |
| `spans` | span | traceId, spanId, kind, op, name, role, engine, model, start, durationMs, status, tool, category, skill, waitingOn, report, tokensIn, tokensOut, tokensCached, ttftMs, contextUsed, exitCode |
| `skills` | `skill` span | traceId, skill, role, engine, model, project, start |
| `daily` | daily total row | day, kind, role, engine, model, traces, llmCalls, toolCalls, tokensIn, tokensOut, tokensCached, durationMs, modelMs, toolMs, waitMs, waitYouMs |

```ts
interface InsightsQuery {
  from: 'jobs' | 'turns' | 'spans' | 'skills' | 'daily'
  /** Grouped: measures per group. Absent: plain rows (fields). */
  measures?: Measure[]               // e.g. ['count', 'p50:durationMs', 'sum:tokensOut']
  by?: GroupBy | null                // role | engine | model | project | skill | tool | category | op | kind | status | outcome | day | hour
  fields?: string[]                  // plain rows only; default: every field of the view
  where?: Record<string, string | number | boolean | (string | number)[] | { gte?: number; lte?: number }>
  since?: string                     // "24h", "7d", "30d", or an ISO time; default "7d"; max 400d (daily) or the span retention
  until?: string                     // ISO time; default now
  order?: { field: string; dir: 'asc' | 'desc' }  // default: start desc (rows), first measure desc (groups), day asc (by day)
  limit?: number                     // default 50, max 500
}
type Measure = 'count' | `${'sum' | 'avg' | 'min' | 'max' | 'p50' | 'p90'}:${string}`

interface QueryResult {
  columns: { name: string; type: 'text' | 'number' | 'time' | 'list' }[]
  rows: (string | number | null | string[])[][]
  truncated: boolean
}
```

- `by: 'skill'` on `jobs` counts a job once per skill it loaded; `by: 'day'`/`'hour'` uses local time.
- Percentiles are exact, worked out over at most 50k values per query; more than that returns 400
  ("narrow the time range").
- Time fields are ms since epoch; durations are ms; the UI formats them.

## 6. HTTP API

All under the hub's normal sign-in (browser session or bearer key). Read routes answer 200 with an empty
result when nothing is recorded; the store being unusable (disk, corrupt file) answers 503
`{ error: "Traces can't be read: <reason>" }`.

| Method | Route | Body / query | Answer | Built by |
|---|---|---|---|---|
| GET | `/insights/status` | | `{ recording, keepDays, dailyDays, traces, spans, bytes, oldest, fixture }` | row 1 |
| GET | `/insights/traces` | `kind, role, engine, model, project, skill, status, since, until, q` (title words), `before` (cursor), `limit` (≤ 200, default 50) | `{ traces: Trace[], next: string \| null }` newest first | row 1 |
| GET | `/insights/traces/:id` | `text=1` to include `detail` | `{ trace: Trace, spans: Span[], links: TraceLink[] }` spans by start | row 1 |
| POST | `/insights/query` | `InsightsQuery` | `QueryResult` | row 1 |
| GET | `/insights/fields` | | `{ views: { [view]: { fields: {name,type}[], groupBy: string[] } }, measures: string[] }` (for Add panel and the skill) | row 1 |
| GET | `/insights/text` | `ref=<JSON TextRef>` | `{ text: string, truncated: boolean }`; ≤ 20k chars; file refs only under the home folder | row 3 |
| GET | `/insights/boards` | | `{ boards: Board[] }` (Overview first) | row 4 |
| GET / PUT / DELETE | `/insights/boards/:id` | PUT: `Board` | the board / `{ ok: true }`; PUT on the Overview saves your own copy; DELETE on it drops that copy, so the built-in one shows again (it can't be removed); a PUT without `createdBy`/`asked` keeps the board's earlier ones | row 4 |
| POST | `/insights/spans` | `{ spans?: SpanInput[], traces?: TraceInput[], links?: TraceLink[] }` (≤ 1000 items) | 202 `{ ok: true }`; bearer key only | row 2 |

Live updates: after a flush that changed anything, the hub broadcasts `insights` on `/stream`
(`{ at: <ms>, traces: [<changed trace ids, at most 50>] }`), at most once every 5 s. Open boards and an open
trace re-fetch on it; nothing else listens.

## 7. CLI and the limeade-insights skill (row 5)

`limeade insights …` (src/cli/insights.ts) calls the HTTP API above with `$LIMEADE_HUB` and the key file, like
`limeade runs`:

```
limeade insights status [--json]
limeade insights traces [--kind job|turn] [--role r] [--engine e] [--model m] [--project p] [--skill s]
                        [--status ok|error|unset] [--q "title words"] [--since 7d] [--until <iso>] [--before <cursor>] [--limit n] [--json]
limeade insights trace <id> [--text] [--json]           spans as a tree; --text adds the masked commands (§1)
limeade insights fields [--json]                        views, fields, groupings and measures
limeade insights query '<InsightsQuery JSON>'|@file|- [--json]
limeade insights boards [--json]
limeade insights board show <id> [--json]
limeade insights board set <id> '<Board JSON>'|@file|-   each new or changed panel's query is tried first
limeade insights board remove <id>                      the built-in overview goes back to as shipped
limeade insights panel add <board> '<Panel JSON>'|@file|- [--at <n>]
limeade insights panel edit <board> <panel> '<changes JSON>'|@file|-   query keys merge; null removes one
limeade insights panel remove <board> <panel>
```

`board set` and `panel add|edit|remove` also take `--by <who>` and `--asked "<text>"`, which set the board's
`createdBy` and `asked` (§8); left out, the board keeps what it had.

`panel add|edit|remove` are CLI conveniences: each reads the board (`GET /insights/boards/:id`), changes
its `panels`, tries the changed panel's query (`POST /insights/query`) and saves the whole board
(`PUT /insights/boards/:id`). There is no per-panel HTTP route.

Exit codes: 0 ok, 1 Limeade said no, 2 bad usage. The bundled skill `defaults/skills/limeade-insights/SKILL.md`
(kept up to date like limeade-monitors) teaches agents: read `fields`, build a query, try it with `query`, then
`board set` or `panel add|edit`.

## 8. Boards

Stored in `<STATE_DIR>/insights-boards.json` (not in traces.db, so pruning or deleting traces never loses a
board): `{ boards: Board[] }`.

```ts
interface Board {
  id: string                 // [a-z0-9-]{1,40}; 'overview' is the built-in one
  title: string              // <= 60
  panels: Panel[]            // <= 24
  createdBy?: string         // <= 40: "you" (made by hand in the app), "assistant", or another agent's role
  asked?: string             // <= 300: the user's request in their words; the board shows "You asked: …"
  updated?: number           // set by the hub
}
interface Panel {
  id: string                 // [a-z0-9-]{1,40}, unique on the board
  title: string              // <= 80
  chart: 'number' | 'line' | 'bar' | 'table' | 'stack' | 'jobs'
  query: InsightsQuery
  /** number: which measure is the big figure, and an optional second line ("p90", "of window"). */
  note?: string              // <= 80, shown small under the title
  width?: 'full' | 'half'    // default: number half, others full
}
```

- `number`: the first measure of the first row is the figure; with `by: 'day'` the rest of the rows draw the
  sparkline.
- `line` / `bar`: x = the group (`by`), y = each measure.
- `stack`: one bar split by group (where worker time goes).
- `table`: rows as they come.
- `jobs`: plain `jobs` rows drawn as the recent-jobs cards (title, asked, time split, chips).

The built-in Overview (defined in code, `src/domain/insights-boards.ts`, row 4) is: message → worker working
(p50 spawnMs), Assistant reply (p50 / p90 turn durationMs, chat assistant), worker job active (p50 activeMs,
plus waitYouMs), Assistant context (last contextUsed of contextWindow), where worker time goes (stack of
spans.durationMs by category plus model time), recent jobs, by role (jobs count, p50 durationMs, avg llmCalls
by role), slowest tools (p50 span durationMs by tool), skills loaded (skills count by skill), trends by day
(daily).

The board shows who made it: `asked` as "You asked: …", and `createdBy` other than "you" as "made by …". The
app sets `createdBy: "you"` on boards made by hand; agents pass `--by` and `--asked` (§7).

## 9. Fake data for building UI

`test/fixtures/insights.ts` exports `insightsFixture(now: number)`: a deterministic set of traces, spans and
links laid out relative to `now` (the last 7 days): 12 worker jobs over four roles (developer, writer,
general, researcher), three engines (claude, codex, an ACP agent `acp:gemini`) and seven models, 79 Assistant
turns (some started by a monitor or a worker's report), spawns linked to the turns that started them, handoffs linked to the turns they caused, skills loaded,
a failed tool, a failed job, a job waiting on you twice, a running job, and one trace with no LLM detail (an
engine that reports only tools and context). Names and text are made up.

Load it into a **throwaway** state folder, never the live one:

```
node test/fixtures/load-insights.ts /tmp/limeade-ui-state     # writes /tmp/limeade-ui-state/traces.db
STATE_DIR=/tmp/limeade-ui-state CONFIG_DIR=/tmp/limeade-ui-config PORT=8899 node src/main.ts
```

The loader refuses a folder whose traces.db already holds non-fixture data, and marks the file
(`meta.fixture = '1'`, shown in `/insights/status`). Tests load it with `loadInsightsFixture(store, now)` from the same file (see test/insights.test.ts).
`FIXTURE_ASKED` (test/fixtures/insights.ts) has each job's made-up "asked" text, for UIs built before
`/insights/text` exists.

## 10. Code layout

| Where | What | Row |
|---|---|---|
| `src/domain/traces.ts` | the types above, query validation, totals, percentiles, retention cut-offs (pure) | 1 |
| `src/ports.ts` | `TraceSink` | 1 |
| `src/adapters/trace-store.ts` | SQLite: schema, batched writer, reads, queries, pruning | 1 |
| `src/app/insights.ts` | settings (record, keep days), the hourly prune, the `insights` broadcast | 1 |
| `src/adapters/http.ts` | the `/insights/*` read routes and settings fields | 1 (reads), 2 (`spans`), 3 (`text`), 4 (boards) |
| collectors (`src/app/trace-*.ts`) | ACP events, fleet spawn/handoff, Claude/Codex session files | 2 |
| `public/insights*.js` | Insights page, trace viewer, Settings switch | 3, 4 |
| `src/cli/insights.ts`, `defaults/skills/limeade-insights` | agent access | 5 |

## 11. Limits

- Debug mode off: no visible change anywhere; the only cost is the batched writer.
- No text leaves its own store; no network calls; no telemetry.
- `detail` is masked by the same masking the activity rows use before it reaches the sink (collectors' job),
  and the store cuts it to 200 characters regardless.
