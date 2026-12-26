# Insights: traces, boards and experiments (design + contract)

Status: phase 1 contract, 2026-12-04; phase 2 scores contract (checks, judge, thumbs: §12) added 2026-12-04.
Phase 1 = trace core, collectors, trace viewer, Insights page, agent access. Phase 2 = checks, judge, thumbs
(§12) and experiments (built against §12's shapes).

This file is the contract the Insights workers build against. Change it only through the Insights lead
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
  | { kind: 'report'; worker: string; index: number }    // a worker's status report line (phase 2: handoff spans)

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
| `llm` | LLM | `turn` or `spawn` | tokens, time to first output, context, `ref` = the reply, `attrs.says` = its first words (masked, ≤ 80 characters; returned only with `text=1`, like `detail`) |
| `tool` | TOOL | `turn` | tool, category, masked detail, exit code |
| `skill` | TOOL | `turn` | `skill` name |
| `handoff` | AGENT | `job` | a worker status report (`report`), linked to the Assistant turn it caused |
| `wait` | CHAIN | `job` or `turn` | time waiting on you / CI / another worker (`waitingOn`) |
| `step` | CHAIN | any | anything else worth a bar (engine start, first words) |

**Row names.** The stored names stay as above; the timeline names each row when it draws it
(`trace-view.js` `names()`), from what the spans hold, so old traces read the same way: who did it and what.
The spawn is the Assistant's ("Assistant: wrote the brief", "Assistant: started the worker"), the rest is the
worker's by its role ("Developer starting", "Developer's first reply", "Developer's job", "Developer reported
done"). A model call says the tool it chose next ("Developer: decided to run git commit") or its first words; a
shell command says its first real command and key argument ("git commit", "curl …/terms", "for loop: curl"); a
file tool its file ("Edit Terms.tsx"); a skill or MCP tool its name. Whatever isn't known keeps its stored name.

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
  startedBy: 'user' | 'worker' | 'monitor' | 'assistant' | 'experiment' | null   // experiment: §13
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

Phase 2 (schema version 2) adds the `annotations` table (§12.5); a version-1 file is upgraded in place on
open. Experiments keep no tables here: they live in `<STATE_DIR>/experiments.json` (§13).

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

Boards and checks never write SQL. A query is a small JSON spec over seven named views; the store turns it into
a parameterised SELECT on the read-only connection. Unknown views, fields or measures are refused with a 400
that names what is allowed.

| View | One row per | Fields |
|---|---|---|
| `jobs` | worker trace | traceId, title, role, engine, model, project, startedBy, start, end, status, outcome, durationMs, activeMs (duration − wait), modelMs, toolMs, waitMs, waitYouMs, spawnMs, llmCalls, toolCalls, tokensIn, tokensOut, tokensCached, contextPeak, contextWindow, skills, checks (`pass` \| `fail` \| null: not checked), checksFailed, score (judge, 1–5), thumbs (1 \| -1 \| null) |
| `turns` | `turn` span (Assistant turns and worker turns) | traceId, spanId, chat (`assistant` or `worker`), role, engine, model, effort, startedBy, start, durationMs, ttftMs (first LLM's), llmCalls, toolCalls, tokensIn, tokensOut, contextUsed (last), contextWindow |
| `spans` | span | traceId, spanId, kind, op, name, role, engine, model, start, durationMs, status, tool, category, skill, waitingOn, report, tokensIn, tokensOut, tokensCached, ttftMs, contextUsed, exitCode |
| `skills` | `skill` span | traceId, skill, role, engine, model, project, start |
| `checks` | check result (§12) | traceId, title, role, engine, model, project, start (the job's), check, result, reason, at |
| `scores` | judged job (§12) | traceId, title, role, engine, model, project, start (the job's), judge, rubric, score, thumbs |
| `daily` | daily total row | day, kind, role, engine, model, traces, llmCalls, toolCalls, tokensIn, tokensOut, tokensCached, durationMs, modelMs, toolMs, waitMs, waitYouMs |

```ts
interface InsightsQuery {
  from: 'jobs' | 'turns' | 'spans' | 'skills' | 'daily' | 'checks' | 'scores'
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
| GET | `/insights/traces/:id` (phase 2) | | adds `scorecard: Scorecard \| null` (null for Assistant turns) | row 6 |
| GET | `/insights/checks` | | `{ checks: Check[] }` built-in ones first, as shipped in order, then yours | row 6 |
| GET / PUT / DELETE | `/insights/checks/:id` | PUT: `Check` | the check / `{ ok: true }`; PUT on a built-in saves your copy; DELETE on a built-in puts it back as shipped (turn one off with `on: false`) | row 6 |
| POST | `/insights/checks/run` | `{ traceId?: string, since?: string, check?: Check }` | `{ jobs: number, results: CheckResult[] }` §12.2 | row 6 |
| PUT | `/insights/traces/:id/thumbs` | `{ value: 'up' \| 'down' \| null, note?: string }` | `Scorecard` | row 6 |
| POST | `/insights/traces/:id/judge` | `{ model?: string }` | 202 `{ judge: JudgeScore }` (queued) | row 6 |
| GET / PUT | `/insights/judge` | PUT: `Partial<JudgeSettings>` | `JudgeInfo` §12.3 | row 6 |
| POST | `/insights/judge/estimate` | `{ traceIds: string[], model?: string }` (≤ 50) | `JudgeEstimate` | row 6 |

Live updates: after a flush that changed anything, the hub broadcasts `insights` on `/stream`
(`{ at: <ms>, traces: [<changed trace ids, at most 50>] }`), at most once every 5 s. Open boards and an open
trace re-fetch on it; nothing else listens. A scorecard change (checks ran, a judge score landed, thumbs) is
broadcast the same way with the trace's id.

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

Phase 2 (row 6, §12):

```
limeade insights checks [--json]                        every check, on or off, and what it looks at
limeade insights check show <id> [--json]
limeade insights check set <id> '<Check JSON>'|@file|-  tried on the last 7 days of jobs first; --by, --asked as for boards
limeade insights check try '<Check JSON>'|@file|- [--trace <id> | --since 7d]   results, nothing saved
limeade insights check remove <id>                      a built-in goes back to as shipped
limeade insights checks run [--trace <id> | --since 7d] run the checks that are on, and save the results
limeade insights scores <traceId> [--json]              a job's scorecard: checks, judge score, thumbs
limeade insights judge [--json]                         judge settings, models, queue
limeade insights judge set '<Partial JudgeSettings JSON>'
limeade insights judge run <traceId> [--model <engine:model>]
limeade insights judge estimate <traceId>… [--model <engine:model>]
```

Failing checks and scores are also plain queries (`from: 'checks'`, `from: 'scores'`, or the `checks` /
`score` fields of `jobs`), so boards and `query` cover them. Thumbs are the user's own: no CLI.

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
  chart: 'number' | 'line' | 'bar' | 'table' | 'stack' | 'jobs' | 'failing'
  query: InsightsQuery
  /** number: which measure is the big figure, and an optional second line ("p90", "of window"). */
  note?: string              // <= 80, shown small under the title
  width?: 'full' | 'half'    // default: number half, others full
  link?: string              // phase 2: a board id; the panel shows "See …›" that opens it
}
```

- `number`: the first measure of the first row is the figure; with `by: 'day'` the rest of the rows draw the
  sparkline.
- `line` / `bar`: x = the group (`by`), y = each measure.
- `stack`: one bar split by group (where worker time goes).
- `table`: rows as they come.
- `jobs`: plain `jobs` rows drawn as the recent-jobs cards (title, asked, time split, chips).
- `failing` (phase 2): plain `checks` rows with `result: 'fail'`, drawn grouped by check, newest first, each
  row opening its trace (mock-up 26). The board shows Role and Check chips that narrow the query.

The built-in Overview (defined in code, `src/domain/insights-boards.ts`, row 4) is: message → worker working
(p50 spawnMs), Assistant reply (p50 / p90 turn durationMs, chat assistant), worker job active (p50 activeMs,
plus waitYouMs), Assistant context (last contextUsed of contextWindow), where worker time goes (stack of
spans.durationMs by category plus model time), recent jobs, by role (jobs count, p50 durationMs, avg llmCalls
by role), slowest tools (p50 span durationMs by tool), skills loaded (skills count by skill), trends by day
(daily). Phase 2 adds, after slowest tools, "Jobs passing all checks" (stack of jobs count by `checks`, `link:
'failing-checks'`), and a second built-in board `failing-checks` ("Failing checks", one `failing` panel over 7
days). Built-in boards are listed first and follow the Overview's rules (PUT keeps your copy, DELETE restores).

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
HOME=/tmp/limeade-ui-home STATE_DIR=/tmp/limeade-ui-state CONFIG_DIR=/tmp/limeade-ui-config PORT=8899 node src/main.ts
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
| `src/domain/insights-checks.ts` | §12 types, check parsing, rules (pure: a trace in, results out), rubric, judge prompt and answer parsing | 6 |
| `src/app/insights-scores.ts` | `Scorecards`: checks file, run on finish and on demand, judge queue, thumbs, bell items | 6 |
| `public/insights-checks.js` | job Checks tab (25, 38), failing checks (26), a check (27), judge settings | 6 |

## 11. Limits

- Debug mode off: no visible change anywhere; the only cost is the batched writer.
- No text leaves its own store; no network calls; no telemetry. The one exception is the judge (§12.3): opt-in,
  it sends a job's brief, last report and masked step list to the judge model the user picked, on the user's
  own engine (the same place the job itself ran).
- `detail` is masked by the same masking the activity rows use before it reaches the sink (collectors' job),
  and the store cuts it to 200 characters regardless.

## 12. Phase 2: checks, judge and thumbs (the scores contract)

A finished worker job gets a **scorecard**: each **check** (a rule over its trace) passed, failed or didn't
apply; optionally a **judge score** from a model reading the job against a versioned rubric; and the user's
**thumbs**. Experiments (row 7) compare runs by the same scorecard. Types live in `src/domain/insights-checks.ts`.

### 12.1 Checks

```ts
/** Which spans a rule looks at. Every key given must match; patterns are case-insensitive regexes, <= 200 chars. */
interface SpanMatch {
  op?: SpanOp | SpanOp[]
  category?: ToolCategory | ToolCategory[]
  tool?: string | string[]
  skill?: string | string[]
  name?: string              // pattern on the span's name
  detail?: string            // pattern on the masked detail (the command, the file)
  status?: SpanStatus
  label?: string             // <= 60, how results name it: "edit to a code file"; default from category/tool/op
}

type CheckRule =
  /** The job's last report with this state (default 'done') has text matching `text`. N/a: never reported it. */
  | { type: 'report'; state?: string; text: string; label?: string }   // label: what it looks for, in words
  /** After the last span matching `after`, a span matching `require` ran (and before the last done report).
   *  N/a: nothing matched `after` ("no code edits"). Tests after the last edit; a screenshot after a UI change. */
  | { type: 'after'; after: SpanMatch; require: SpanMatch }
  /** Each listed skill whose `when` (pattern on the job's title; absent = always) matches was loaded. N/a: none apply. */
  | { type: 'skills'; require: { skill: string; when?: string }[] }
  /** Each given figure of the job is at most this. contextPct = contextPeak / contextWindow × 100. */
  | { type: 'limits'; max: Partial<Record<'durationMs' | 'activeMs' | 'llmCalls' | 'toolCalls' | 'tokensIn' | 'tokensOut' | 'contextPeak' | 'contextPct', number>> }
  /** At least minPct % of tool calls ran side by side with another (overlapping in time). N/a: fewer than minCalls (default 10). */
  | { type: 'parallel'; minPct: number; minCalls?: number }
  /** The number of spans matching `match` is within [min, max]. N/a: `when` given and no span matches it. */
  | { type: 'count'; match: SpanMatch; min?: number; max?: number; when?: SpanMatch }

interface Check {
  id: string                 // [a-z0-9-]{1,40}
  name: string               // <= 80: "Test code changes"
  about?: string             // <= 200, one plain line: what it checks and what failing means for the user
  severity?: 'minor' | 'look' // minor: slower or dearer, nothing broke; look: the result may be wrong or unfinished
  roles: string[]            // role names as agents report them; [] = every role ("Applies to")
  rule: CheckRule
  on: boolean                // "Run on every finished job"
  notify: boolean            // "Tell me when it fails": a bell item, never a push notification
  builtIn?: boolean          // set by the hub: shipped with Limeade (DELETE puts it back as shipped)
  createdBy?: string         // <= 40, as for boards
  asked?: string             // <= 300, as for boards
  updated?: number           // set by the hub
}
```

Stored in `<STATE_DIR>/insights-checks.json` (`{ checks: Check[], judge: JudgeSettings }`), not traces.db. At
most 40 checks. Shipped (built-in), generic for any roles: `left-open` (report done with "Left open:"),
`tests-before-done` (a `test` or `build` tool after the last edit to a code file), `screenshot-ui` (a
`screenshot` tool after the last edit to a UI file), `batches` (parallel, 10 %), `limits` (40 min active, 150
model calls), `skills` (no skills required until you add some: n/a). A PUT that changes `rule` is tried on the
last 7 days of jobs first; a rule that can't be read is a 400 that says why.

### 12.2 Check results

```ts
type CheckOutcome = 'pass' | 'fail' | 'na' | 'error'

interface CheckResult {
  traceId: string
  check: string              // the check's id
  name: string               // its name when it ran
  result: CheckOutcome       // na: the rule didn't apply ("no code edits"); error: it couldn't run (says why)
  reason: string             // <= 120, a plain sentence, no commands or text: "Ran 2 of 49 steps together; the goal is 10%"
  detail?: string | null     // <= 200, masked evidence (the command, the matching report line); only with text=1
  spanId?: string | null     // the span it points at, if one
  rev: string                // the rule's revision (a short hash) when it ran, so a result from an older rule shows as such
  at: number
}

interface CheckSummary { total: number; passed: number; failed: number; errors: number }  // passed counts 'na': "5 of 6 checks"
```

- **When**: every check that is `on` and applies to the job's role runs when a job trace ends (its `end` is
  set; a reopened job that ends again runs again, replacing the results), and on demand (`POST
  /insights/checks/run`, `limeade insights checks run`). Running jobs are not checked.
- `POST /insights/checks/run`: `traceId` = one job; else `since` (default `"24h"`, max `"30d"`, at most 500
  jobs). Without `check`, every check that's on runs and results are saved. With `check` (a draft, need not be
  saved) only it runs and nothing is saved: the way to try a rule.
- Rules are pure functions of the trace, its spans and its report lines (`domain/insights-checks.ts`
  `runCheck(check, job)`); report text is read in process through the `report` TextRef and never stored, only
  the masked matching line as `detail`.
- A failing check with `notify` adds one bell item per job ("Didn’t pass: <check name>" / "<job title>: <reason>"),
  never a push.

### 12.3 Judge

```ts
interface Rubric {
  version: number            // goes up by one whenever criteria change; scores keep the version they used
  criteria: { id: string; name: string; ask: string }[]   // 1–8; id [a-z0-9-]{1,40}, name <= 40, ask <= 300
}
/** Built in, version 1: did-what-was-asked "Did what was asked", right-tools "Right skills and tools",
 *  no-waste "No wasted steps", checked-claims "Claims it checked". */

interface JudgeSettings {
  model: string | null       // "<engine>:<model>": "claude:haiku", "local:qwen2.5-7b"; null = the default
  roles: string[]            // judge every finished job of these roles; [] = only when asked; ['*'] = all. Opt-in.
  rubric: Rubric
}

type JudgeErrorCode = 'no-model' | 'signed-out' | 'unavailable' | 'bad-answer'
interface JudgeScore {
  traceId: string
  state: 'queued' | 'running' | 'done' | 'error'
  model: string              // engine:model it ran (or will run) on
  rubric: number             // the rubric version
  score: number | null       // mean of the criteria, one decimal, 1–5
  criteria: { id: string; name: string; score: number; why: string }[]   // score 1–5 in halves; why <= 200
  summary: string | null     // <= 300: "Fixed and verified; lost time restarting a scratch server 4 times."
  error: { code: JudgeErrorCode; message: string } | null   // state 'error', or 'queued' waiting to retry
  tokensIn: number | null    // what it took (estimated from length when the engine doesn't say)
  tokensOut: number | null
  at: number
}

interface JudgeInfo {
  settings: JudgeSettings
  default: string | null     // the model used when settings.model is null; null: none available
  models: { id: string; label: string; local: boolean }[]   // what can judge here
  queued: number
  problem: { code: JudgeErrorCode; message: string } | null // the last run's failure, while it lasts
}

interface JudgeEstimate {
  model: string | null
  jobs: number
  tokensIn: number           // about, all jobs together
  tokensOut: number
  plan: 'subscription' | 'local' | null   // where the tokens come from: your engine's plan, or this computer
}
```

- **Default model**: the cheapest capable one the user has: `claude:haiku` when Claude is set up here, else the
  first local model, else none (`no-model`: checks still run, the judge waits).
- **What it reads**: the brief (the trace's `ref`), the last report line, and an outline of the job (each
  step's category, tool, masked detail, time, exit code; skills; totals), cut to ~24k characters (the outline is
  shortened first). One one-shot call, no tools, through the `OneShot` port (`src/ports.ts`), on the user's
  own engine.
- **Queue**: one at a time. A failure the user can fix (`signed-out`, `unavailable`, `no-model`) leaves the score
  `queued` with its `error` and retries when the hub hears the sign-in is back, or every 10 min (at most 6
  tries); `bad-answer` retries once, then `error`. Mock-up 38: "No judge score yet… Scores are queued and fill
  in after." with Renew token / Pick another judge.
- A Claude auth failure is also reported to Claude's sign-in health (one bell item, as monitors do).
- Cost is shown before anything runs: `POST /insights/judge/estimate` (the setup screen of experiments uses it,
  and the job's "Score this job" and the judge settings show it).

### 12.4 Thumbs

```ts
interface Thumbs { traceId: string; value: 'up' | 'down'; note: string | null; at: number }   // note <= 200

interface Scorecard {
  traceId: string
  checks: CheckResult[]      // in the order of the checks list
  summary: CheckSummary | null   // null: not checked yet (running, or finished before checks existed)
  judge: JudgeScore | null
  thumbs: Thumbs | null
}
```

"Good job" / "Not right" under the judge card (mock-up 25); tapping the chosen one again clears it.

### 12.5 Storage (traces.db, schema version 2)

```sql
CREATE TABLE annotations (
  trace_id TEXT NOT NULL,
  source TEXT NOT NULL,          -- 'check' | 'judge' | 'you'
  name TEXT NOT NULL,            -- check: the check's id; judge: 'score'; you: 'thumbs'
  span_id TEXT,                  -- check: the span it points at
  value REAL,                    -- check: 1 pass, 0 fail, null na/error; judge: the score; thumbs: 1 / -1
  label TEXT,                    -- check: the CheckOutcome; judge: the state; thumbs: up / down
  reason TEXT,                   -- check: reason; judge: summary; thumbs: note
  detail TEXT,                   -- check: masked evidence (text=1 only)
  version TEXT,                  -- check: rule revision; judge: the rubric version ("1")
  data TEXT,                     -- check: {"name"}; judge: {"model","criteria","error","tokensIn","tokensOut","tries"}
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (trace_id, source, name)
);
CREATE INDEX annotations_label ON annotations(source, label);
```

Annotations go when their trace goes (retention §4). Running a job's checks replaces all its `check` rows
(a check removed since leaves no stale row). Experiment runs are ordinary job traces: their scorecards use the
same rows, and the experiments worker calls the same app methods (`Scorecards.runChecks(traceId)`,
`.judge(traceId, { model })`, `.scorecard(traceId)`, `.estimate(traceIds, model)`) rather than HTTP.

### 12.6 Screens (Debug mode only, mock-ups 25–27, 38)

- A job's page gets **Timeline / Checks / Details** (Details: what was asked and the facts). Its subtitle shows
  "5 of 6 checks · judge 4.6" (or "judge waiting"). Checks: one row per result (✓ pass, ✕ fail, grey ✓ n/a),
  reason under the name and, with Debug text, the evidence; then the judge card (model · rubric vN, the score
  "of 5", each criterion, the summary, thumbs), or "Score this job" with its estimate, or the error card (38).
- **Failing checks** (26): the built-in `failing-checks` board; a sentence saying what it lists; chips 7 days / Role / Check; groups by check, each with its `about`, how much it matters and how many jobs.
- **A check** (27): Name, Applies to, Passes when (the rule in words), Failing jobs (n in 7 days); switches Run
  on every finished job / Tell me when it fails; "Ask the Assistant to change this rule". Reached from a
  result row, a failing group's header, and Settings › Debug › Checks (the list, plus Judge settings).

## 13. Phase 2: experiments

Re-run a finished worker job from its brief under changed setups and compare (mock-ups 28–35, 37). Full
design: `DESIGN-experiments.md`. What the rest of Insights must know:

- **Traces.** Each run is a job-like trace: `traceId = "exp:<experiment>:<run>"`, `kind: 'job'`,
  `startedBy: 'experiment'`, a root `job` span ("Experiment run") and the run's turn under it, written by the
  same collector (`TurnStart.kind: 'experiment'`). The trace viewer opens them as usual.
- **Kept out.** Every trace whose id starts with `exp:` is left out of the five query views (§5), the daily
  totals, `GET /insights/traces` and so boards, the Overview and the trace list: they show real work only.
  `POST /insights/spans` can't write `startedBy: 'experiment'`.
- **Scores.** Run traces get scorecards like any job (§12): checks run as they end, and the experiment asks
  `Scorecards.runChecks / judge / scorecard / estimate` in process. Their failing checks never ring the bell.
- **Storage.** `<STATE_DIR>/experiments.json` (experiments, setups, runs, the judge's verdict, applied lines);
  run copies in a private folder under the system temp folder, deleted as each run ends.
- **HTTP** (normal sign-in, Debug-mode UI only), under `/insights/experiments`: `GET` (list + `sandbox`: null
  or why experiments can't run here), `POST` (create and start), `GET jobs?q=`, `GET options?trace=`,
  `GET estimate?trace=&runs=&judge=1`, `GET /:id` (the experiment, labels, caps, the compare columns, marks,
  failed checks, rubric), `POST /:id/stop`, `POST /:id/runs/:run/retry`, `GET /:id/apply?setup=` (the diff and
  its hash), `POST /:id/apply {setup, hash}`, `POST /:id/undo`. Live: `experiment` on `/stream` (`{ ids }`).
- **Safety** (enforced by the engine, not the prompt): only Claude Code (on Claude or local models) runs
  experiments, with its OS sandbox required (`sandbox.failIfUnavailable`; bubblewrap + socat on Linux,
  Seatbelt on macOS), no network, writes only in the copy, no MCP servers, hooks, user settings or keys, every
  permission prompt answered no, a time and output-token cap. No OS sandbox: experiments refuse to start.
