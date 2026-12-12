# Workers

A **worker** is an agent session the Assistant starts for one job, in a folder of its own. It runs as a
[role + runtime + model](roles-runtimes-models.md), fixed for the whole job, and reports back when it's
done, stuck or needs an answer.

## Seeing them

The **Workers** page lists them with their last report (Working, Paused, Needs you, Blocked, Done, Failed).
Open one and tap **Open conversation** to read along or answer it yourself. Workers don't show on the Chat
list.

## How they report

Every worker gets Limeade's own tools (see [control-plane-mcp.md](control-plane-mcp.md)): `report`, `ask`,
`done` and `brief`. A runtime without them falls back to the `fleet status` command. The Assistant hears
about a worker when it:

- reports needs-decision, blocked, paused, done or failed, or asks a question;
- ends a turn without reporting (after one reminder, see below);
- fails, waits on an approval, or is busy 30 minutes with nothing new.

Workers listed in the fleet folder's `quiet` file (`~/.local/state/limeade/fleet/quiet` unless `FLEET_HOME`
says otherwise; one name per line) are ones you drive yourself: their
turns ending without a report are no news.

**Workers can't start workers.** Only the Assistant starts, steers or stops them. A worker that needs more
hands says so in its report.

## Nothing gets lost: the owed list

The hub keeps a list of what the Assistant **owes** workers, worked out from their state, not from events,
so it can't be acked away:

- a question or blocked report the Assistant hasn't answered;
- a worker idle over 30 minutes whose last report says working;
- a done worker left open over 30 minutes;
- a worker paused over 4 hours on something the Assistant should handle.

Every message to the Assistant starts with an `Owed:` line per item. Anything owed over 2 hours comes back as
a reminder, every 2 hours.

## Nudges

- A worker that ends a turn without reporting gets **one** reminder: "call done, ask or report now". If it
  still doesn't report (or the turn ended on an error, its runtime exited or it timed out), the Assistant
  gets a "stopped without reporting" message with the reason and the end of its last reply.
- A worker idle for an hour while working is restarted with a nudge to carry on (at most every 6 hours).

## The fleet command

Every agent Limeade runs has `fleet` on its `PATH`. The Assistant uses its MCP tools first; `fleet` does the
same from a shell:

```
fleet start <role|-> "<Title>" <folder> <brief-file> [--runtime <id>] [--model <id>]
fleet list | show <name> | send <name> "<text>" | restart <name> ["<text>"] | stop <name>
fleet digest | events | ack [seq] | owed | task add|set|list
fleet status <state> "<one line>"        (workers)
```

`fleet restart` ends a stuck turn; the worker carries on in the same conversation. Run `fleet help` for the
rest, including `import-scripts` and `export-scripts` for moving from the old tmux fleet scripts.

A worker's turn may run up to 8 hours (`WORKER_TURN_TIMEOUT_MS`).
