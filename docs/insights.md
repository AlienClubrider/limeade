# Insights

**Insights** shows how the Assistant and its workers spend their time, tokens and context, and whether
finished jobs did what they should.

## Turning it on

Settings › Debug › **Debug mode** (per device) puts Insights in the menu and a Trace entry on each worker.
**Record traces** (for the whole computer) records every Assistant turn and every worker job from then on;
**Keep traces** sets how many days they're kept.

A **trace** is a timed tree of steps: model calls, tools, skills loaded, waits, handoffs, with tokens and
context. Traces hold numbers and names only. The text of commands and messages is looked up from the
conversation, and only while Debug mode is on. Everything stays on this computer.

## Boards, Traces and Experiments

- **Boards**: pages of charts over the traces. The **Overview** board ships with Limeade. Ask the Assistant
  for a new board or panel ("how long do writers take, by model?"); the board shows who made it and what you
  asked.
- **Traces**: every turn and job, filtered by role, runtime, model, skill or status. Open one to see its
  steps on a timeline, its checks and details.
- **Experiments**: re-run a finished worker job with up to three changes (another model, one extra
  instruction line, a skill on or off, another role), 1 to 3 runs each, and compare time, tokens, checks and
  judge scores side by side. Runs happen in the OS sandbox with a time cap; without a sandbox on this
  computer, Experiments says why and stays off.

## Checks, the judge and thumbs

- **Checks** are rules every finished job is held to, such as "a writer never publishes" or "a developer ran
  its tests". A new or changed check is tried on last week's jobs before it's saved.
- **The judge** (off by default) is a model that scores chosen roles' jobs from 1 to 5 against a rubric.
- **Thumbs**: your own up or down on a job.

Together they make a job's scorecard. Set them up in Settings › Debug › Checks and judge, or ask the
Assistant.

## Asking questions

The Assistant answers "how long do my workers take?", "why was that slow?", "which skills get used?" or
"which jobs failed their checks?" from the same data, using the `limeade-insights` skill. From a terminal:

```
limeade insights status
limeade insights traces [--role r] [--runtime r] [--model m] [--since 7d]
limeade insights trace <id>
limeade insights query '{"from":"jobs","measures":["count","p50:durationMs"],"by":"role","since":"7d"}'
limeade insights boards | checks | scores <traceId> | judge
```

`limeade insights help` lists every command, and `limeade insights fields` what a query can read.
