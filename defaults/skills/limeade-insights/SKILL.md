---
name: limeade-insights
description: Answer how Limeade's Assistant and workers spend time, tokens and context; make or change Insights boards; read and set the checks and the judge that score finished jobs; run the evals. Use for "how long do my workers take", "why was that slow", "which skills get used", "which jobs failed their checks", "add a check that…", "make a board", "run the evals".
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Limeade Insights

Limeade records a **trace** for every Assistant turn and every worker job: timed steps (model calls, tools, skills loaded, waits, handoffs) with tokens and context. Insights shows them on **boards** (panels of charts) and a trace viewer. It lives behind Settings › Debug mode in the app; you reach the same data with the command below.

Traces hold no prompt or reply text, only timings, counts and names. Roles, runtimes, models and skills are whatever names this user's agents report: read them from the data, don't assume any.

## The command

Run every command exactly like this; it works from any folder:

```
{{limeade}} insights help
```

If it says Limeade isn't answering, Limeade isn't running: tell the user. Exit codes: 0 ok, 1 Limeade said no (its reason is printed), 2 bad usage.

```
{{limeade}} insights status                   # recording on? how much is kept, since when
{{limeade}} insights fields                   # every view, its fields, what it can be grouped by, the measures
{{limeade}} insights query '<query JSON>'     # or @file, or - for stdin; --json for raw numbers
{{limeade}} insights traces [--kind job|turn] [--role r] [--runtime r] [--model m] [--skill s] [--status error] [--q "title words"] [--since 7d] [--limit n]
{{limeade}} insights trace <id>               # one trace as a tree of steps with times and tokens
{{limeade}} insights boards                   # the boards (overview first)
{{limeade}} insights board show <id>
{{limeade}} insights board set <id> '<board JSON>'
{{limeade}} insights board remove <id>
{{limeade}} insights panel add <board> '<panel JSON>' [--at <n>]
{{limeade}} insights panel edit <board> <panel> '<changes JSON>'
{{limeade}} insights panel remove <board> <panel>
{{limeade}} insights checks                   # the checks every finished job is held to
{{limeade}} insights check show|remove <id>
{{limeade}} insights check try '<check JSON>' [--trace <id> | --since 7d]   # results only, nothing saved
{{limeade}} insights check set <id> '<check JSON>' --by <who> --asked "<their words>"
{{limeade}} insights checks run [--trace <id> | --since 24h]
{{limeade}} insights scores <traceId>         # a job's checks, judge score and the user's thumbs
{{limeade}} insights judge [set '<settings JSON>' | run <traceId> | estimate <traceId>…]
```

Start with `status`. If recording is off or there are no traces, say so and that it's turned on in Settings › Debug mode › Record traces; don't guess numbers. If it says the data is made-up test data, say that too.

## Queries

A query reads one **view** and either lists rows or measures groups. Never write SQL; there is none.

| View | One row per | Good for |
|---|---|---|
| `jobs` | worker job | how long jobs take (`durationMs`, `activeMs` = time minus waits), time to get going (`spawnMs`), waiting on the user (`waitYouMs`), tokens, outcome |
| `turns` | turn (`chat` is `assistant` or `worker`) | how fast the Assistant replies (`durationMs`, `ttftMs` = time to first output), context in use |
| `spans` | single step | where time goes (`category`: read, edit, test, build, web, …), which tools fail (`status`, `exitCode`) |
| `skills` | skill loaded | which skills get used, by whom |
| `daily` | day total | trends over months (`traces`, tokens, time) |
| `checks` | one check's result on one job | what fails (`result`: pass, fail, na, error; `check`; `reason`) |
| `scores` | judged or thumbed job | the judge's `score` (1–5), `judge` model, `rubric` version, `thumbs` (1 up, -1 down) |

`jobs` also has `checks` (`pass`, `fail`, or empty when not checked), `checksFailed`, `score` and `thumbs`.

Shape: `{"from": view, "measures": [...], "by": field, "where": {...}, "since": "7d", "limit": 50}`.
- `measures`: `count`, or `sum|avg|min|max|p50|p90:<number field>`. Leave measures out to list plain rows (pick `fields`).
- `by`: a grouping such as `role`, `engine` (the runtime), `model`, `project`, `skill`, `category`, `outcome`, `day`, `hour` (check `fields`).
- `where`: `{"role": "writer"}`, a list for any of several (`{"engine": ["claude","codex"]}`), or a range (`{"durationMs": {"gte": 600000}}`).
- `since`: `24h`, `7d`, `30d` or an ISO time (default 7 days). Times are ms since epoch and durations are ms; the command prints them readable.

Always try a query with `query` before you put it on a board. A refused query says which views, fields or measures are allowed.

## Answering questions

Use p50 for "typical" and p90 for "slow ones", give the count so the user knows how much it rests on, and say the time range. Answer in a sentence or two; don't paste the table unless asked.

"How long do my workers take?"
```
{{limeade}} insights query '{"from":"jobs","measures":["count","p50:activeMs","p90:activeMs","p50:waitYouMs"],"by":"role","since":"30d"}'
```
"How long from my message until a worker is working?"
```
{{limeade}} insights query '{"from":"jobs","measures":["count","p50:spawnMs","p90:spawnMs"],"since":"7d"}'
```
"How fast does the Assistant reply?"
```
{{limeade}} insights query '{"from":"turns","measures":["count","p50:durationMs","p90:durationMs","p50:ttftMs"],"where":{"chat":"assistant"},"since":"7d"}'
```
"Where does worker time go?"
```
{{limeade}} insights query '{"from":"spans","measures":["sum:durationMs","count"],"by":"category","where":{"kind":"TOOL"},"since":"7d"}'
```
"Which skills get used?"
```
{{limeade}} insights query '{"from":"skills","measures":["count"],"by":"skill","since":"30d"}'
```
"Which jobs failed, and why was one slow?" List them, then open one:
```
{{limeade}} insights query '{"from":"jobs","fields":["traceId","title","role","model","durationMs","outcome"],"where":{"outcome":"failed"},"since":"30d"}'
{{limeade}} insights trace <traceId>
```
In a trace, look for long `wait` steps (on the user, CI or another worker), slow first output, many model calls with a growing context, and failing tools (`exit`, `ERROR`).

Comparing runtimes or models: group by `model` (or `engine`, the runtime) with a `where` on one `role`, so like is compared with like.

## Boards

A board: `{"title": "…", "panels": [panel, …]}` (up to 24 panels). A panel:

```
{"id":"spawn","title":"Message to worker working","chart":"number","note":"p50, last 7 days","query":{"from":"jobs","measures":["p50:spawnMs"],"since":"7d"}}
```

- `id`: lowercase letters, digits and dashes, unique on the board. `title` up to 80 characters; `note` (optional) a small line under it.
- `chart`: `number` (the first measure of the first row; add `"by":"day"` for a sparkline), `line` or `bar` (x = the `by` group, y = each measure), `stack` (one bar split by group: where time goes), `table` (rows as they come), `jobs` (plain `jobs` rows as job cards).
- `width`: `half` or `full` (default: numbers half, the rest full).

**"Make a board showing X"**: check `boards` first and add to a fitting one instead of making a near copy. Try each query, then save the whole board (each new or changed panel's query is run once before saving; a bad one is refused and named):

```
{{limeade}} insights board set worker-speed --by assistant --asked "how long do jobs take per role?" '{"title":"Worker speed","panels":[{"id":"active","title":"Job time by role","chart":"bar","note":"p50 active, last 30 days","query":{"from":"jobs","measures":["p50:activeMs"],"by":"role","since":"30d"}},{"id":"trend","title":"Jobs per day","chart":"line","query":{"from":"jobs","measures":["count"],"by":"day","since":"30d"}}]}'
```

Always pass `--by` (`assistant`, or your role if you're a worker) and `--asked` with the user's request in their own words, short; the board shows "You asked: …" and who made it. Leave `--asked` out only when nobody asked (then don't make up a request).

**"Update the Overview" / "add X to a board"**: change one panel at a time, with the same `--by` and `--asked` (the request that led to this change).

```
{{limeade}} insights panel add overview '{"id":"failed","title":"Failed jobs","chart":"jobs","query":{"from":"jobs","where":{"outcome":"failed"},"since":"30d","limit":10}}'
{{limeade}} insights panel edit overview failed '{"title":"Failed jobs this week","query":{"since":"7d"}}'
{{limeade}} insights panel remove overview failed
```

`panel edit` replaces the keys you give; inside `query` it changes only the keys you give, and `null` removes one. The Overview is built in: changing it keeps the user's own copy, and `board remove overview` puts it back as shipped. Ask before removing a board or panel you didn't just make. Afterwards, tell the user the board's name and that it's in Insights › Boards (it updates by itself).

## Checks and the judge

Every worker job is checked when it ends against **checks**: rules over its trace (did its done report say what's left open, did a test run after the last code edit, a screenshot after a UI edit, limits on time and calls, skills it should load). Results sit with the trace. The **judge** is a model (on the user's own runtime, the cheapest by default) that scores a job 1–5 against a rubric; it runs only for roles the user picked or when asked, and it costs tokens, so give the estimate before running it on many jobs. **Thumbs** are the user's own; never set them.

"Which jobs failed their checks this week?"
```
{{limeade}} insights query '{"from":"checks","fields":["traceId","title","role","check","reason"],"where":{"result":"fail"},"since":"7d"}'
```
"Which check fails most, per role?"
```
{{limeade}} insights query '{"from":"checks","measures":["count"],"by":"check","where":{"result":"fail"},"since":"30d"}'
```
"How do the judge's scores compare by model?"
```
{{limeade}} insights query '{"from":"scores","measures":["count","avg:score"],"by":"model","since":"30d"}'
```

A check: `{"name": "…", "about": "…", "severity": "minor", "roles": [...], "rule": {...}, "on": true, "notify": false}`. Always write `about` (up to 200 characters): one plain line for the user, what it checks and what failing means for them (slower, cost more, result may be wrong). `severity` is `minor` (slower or dearer, nothing broke) or `look` (the result may be wrong or unfinished). The Failing checks board shows both; without `about` it shows only the name. `roles` empty means every role; `notify` puts a bell item (never a push) on the user's bell when it fails. Rules (`{{limeade}} insights check show tests-before-done` shows a real one):

- `{"type":"report","state":"done","text":"<pattern>","label":"what’s left to do"}`: the last report in that state matches the pattern; `label` is how results name it.
- `{"type":"after","after":<match>,"require":<match>}`: after the last step matching `after`, one matching `require` ran (before the done report). Doesn't apply when nothing matched `after`.
- `{"type":"skills","require":[{"skill":"<name>","when":"<pattern on the title>"}]}`
- `{"type":"limits","max":{"activeMs":2400000,"llmCalls":150,"contextPct":80}}` (also durationMs, toolCalls, tokensIn, tokensOut, contextPeak).
- `{"type":"parallel","minPct":10}`: that share of tool calls ran side by side.
- `{"type":"count","match":<match>,"min":n,"max":n,"when":<match>}`
- A match: any of `op`, `category`, `tool`, `skill` (a name or a list), `name`, `detail` (case-insensitive patterns on the step's name or masked command/file), `status`, and `label` (how results name it, like "edit to a code file").

**"Add a check that writers never push"**: try it first, then save it with who asked:
```
{{limeade}} insights check try '{"name":"Never pushes","roles":["writer"],"rule":{"type":"count","match":{"category":"publish"},"max":0}}' --since 30d
{{limeade}} insights check set no-push --by assistant --asked "writers should never push" '{"name":"Never pushes","about":"Writers should leave publishing to you. If one pushed, something may be public before you saw it.","severity":"look","roles":["writer"],"rule":{"type":"count","match":{"category":"publish"},"max":0}}'
```
To change a built-in check, `check show` it, change what was asked and `check set` the whole thing; `check remove` puts a built-in one back as shipped. Ask before removing a check you didn't just make. Turn one off with `"on": false`.

The judge: `{{limeade}} insights judge` shows its model, which roles it scores by itself, the rubric and what's waiting. `judge set '{"roles":["developer"]}'` (or `["*"]` for all, `[]` for only when asked), `judge set '{"model":"claude:haiku"}'` (`null` = the cheapest here). Changing `rubric.criteria` makes a new rubric version. A score waiting with an error (signed out, no model) fills in by itself once that's fixed; tell the user what to fix.

## Evals (is it the model, the instructions or Limeade?)

`{{limeade}} evals` runs a fixed task set (easy to hard: delegate to two workers, follow "do exactly X", act without asking, remember after a session swap, done with proof, split and merge…) on throwaway Limeades, scored by code checks, across models, with the Assistant (`assistant`) or as one plain chat (`solo`), with Limeade's default Assistant instructions or the user's own (`mine`). Rows land on the **Evals** board (`from: "evals"`; `avg:pass` by `combo` is the pass rate).
```
{{limeade}} evals tasks
{{limeade}} evals run --tasks one-file,two-workers --models haiku,opus --modes assistant,solo --instructions default,mine --dry-run
{{limeade}} evals results            # the newest suite as a task × combo table
```
A run takes minutes, so hand `evals run` to a worker with a full brief; never run it inside your own turn. Runs go one at a time on the user's subscription: keep suites small (it refuses more than `--max-runs`, 40), and a rate limit stops the suite. Run it after changing Assistant instructions or orchestration, and compare with the last suite. Read a failure from `failed` (the checks that failed) and the run's record file before blaming the model.

## Commands and text

`trace <id> --text` adds each tool step's command, masked and cut short. Use it only when the user asks what a run actually ran and they use Debug mode (it's how they see the same in the app). Never copy commands from a trace into other places such as boards, files or messages, and never try to get prompt or reply text out of Insights.
