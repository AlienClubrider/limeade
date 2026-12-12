# Monitors

A **monitor** is a job that runs by itself, again and again: "every morning, check the shop's orders",
"tell me when this page changes". Each one has instructions, a one-line description, an optional role to run
as, a folder, and a trigger.

## Triggers

- **A schedule**: `every 30 min`, `every 2 hours`, `daily 21:00`, `weekdays 07:30`, `mon,wed,fri 9am`, in
  this computer's time zone.
- **A check**: a cheap shell command run every few minutes (`--every "10 min"`). The job runs only when the
  command's output differs from last time. The first look only records it, and the exit code doesn't matter.
  No agent time is spent while nothing changes.

## How a run works

Each run is one fresh agent turn on the Assistant's runtime and model, in auto mode, in the monitor's
folder. Nobody is there to approve anything: approvals are declined and the run is marked as needing you.
The run ends with one line: `SUMMARY:` (went fine), `NEEDS-YOU:` or `FAILED:`.

- A run still going when the next is due makes that one a skipped run.
- A run missed while Limeade was off happens once when it's back.
- Each monitor keeps its last 50 runs with their logs.

## Where results show up

The **Monitors** page shows each run as a conversation: the brief it got, what it did and its reply. Fine
runs stay quiet. A run that fails or needs you puts one item in the bell, with a notification, that opens
that run. Nothing goes to the Assistant's chat.

You can reply in a monitor's thread to talk with it about its job; later runs take what you said into
account.

## Setting one up

Ask the Assistant ("check my orders every weekday at 7:30 and tell me about stuck ones"). It uses its
`monitors` and `monitor_set` tools, and the `limeade-monitors` skill tells it how to write a brief that
stands alone and to test it with one run before telling you it's set. Claude Code and Codex get that skill
too (Limeade keeps it up to date), so they can set one up outside Limeade.

From a terminal:

```
limeade monitor list | show <id> | log <id> [run]
limeade monitor add "<name>" --when "<schedule>" --description "<one line>" (--text "…" | --file <file>) [--agent <role>] [--folder <dir>] [--paused]
limeade monitor add "<name>" --check "<command>" --every "10 min" (--text … | --file …)
limeade monitor edit <id> … | pause <id> | resume <id> | run <id> | rm <id>
```

`--file -` reads the instructions from stdin. `limeade monitor help` lists every option.

Monitors on Claude's own models can run on a long-lived background token, so a schedule doesn't depend on
your sign-in. See [claude-sign-in.md](claude-sign-in.md).
