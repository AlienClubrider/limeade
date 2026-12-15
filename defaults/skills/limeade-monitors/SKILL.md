---
name: limeade-monitors
description: Set up and manage Limeade monitors, jobs an agent runs by itself on a schedule or when something changes. Use when the user wants something done regularly or when something happens ("every morning", "remind me", "let me know when", "watch for"), or asks about, changes, pauses, runs or removes a monitor.
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Limeade monitors

A monitor is a job Limeade runs unattended: on a schedule, or whenever a cheap check's output changes. Each run is one fresh agent turn with no chat history, and nobody can answer it or approve anything while it runs.

## The tools

The Assistant has two tools on the `limeade` MCP server:
- `monitors`: every monitor; with `monitor` (id or name), its instructions and recent runs.
- `monitor_set` with `action`: `add` (`name`, `description`, `when` or `check` + `every`, `instructions`, optional `role`, `folder`), `change`, `pause`, `resume`, `run` or `remove` (each with `monitor`).

Only with the command (works from any folder; `{{limeade}} monitor help` for the rest), and for agents without the tools:

```
{{limeade}} monitor log <id|name> [run-id]    # a run's full log (newest when no run-id)
{{limeade}} monitor list | show | add | edit | run | pause | resume | rm
```

`--file -` reads instructions from stdin (`--file - <<'BRIEF' … BRIEF`). If the command says Limeade isn't answering, Limeade isn't running: tell the user. Don't make a monitor any other way (cron, launchd, a scheduled cloud agent).

## Setting one up

1. **Check first**: `monitors`. If one already does this, edit it rather than adding a second.
2. **When**: `when` takes "every 30 min", "every 2 hours", "daily 21:00", "weekdays 07:30", "mon,wed,fri 9am" (the computer's local time). Pick the least frequent schedule that does the job. For "tell me when X happens", use `check` with `every`: a quick shell command whose output changes when X happens (e.g. `curl -s <url> | grep -c <word>`, `ls <folder>`). It runs every N minutes and the job runs only when the output changes, so no agent time is spent while nothing happens.
3. **Who**: `role` runs it as one of the user's roles, when one fits. Leave it off for a general job.
4. **Where**: `folder` is the folder it works in, when the job is about one project or set of files.
5. **Description**: always give `description`, one plain line for the user on what it does ("Checks the shop's open orders and flags any stuck over a day"). It isn't the brief.
6. **Instructions**: a full brief (see below).
7. **Test it**: `monitor_set` `run`, wait for it to finish, then read its log (`monitor log`). Fix the brief with `change` and run again until a run does the right thing. Only then tell the user it's set, with when it runs next.

## Writing the instructions

The run starts from nothing, so the brief must stand alone. Write it so any model from about 27B up follows it:
- One rule per line, standing alone. A rule inside a long sentence gets skipped.
- Short: every line costs context and makes small models slower and worse.
- Name each tool exactly, in backticks (`done`), and only tools the run has.

Say:
- **What to do**: exactly what to check or make, where (paths, URLs, commands, accounts it may use), and how.
- **What counts as worth telling**: the condition that means the user must know or act. Everything else is a quiet run.
- **What it must not do**: anything destructive or outward-facing (sending, posting, buying, deleting) unless the user asked for exactly that.
- **Where results go** if it makes something (a file path), so the user can find it.
- **How to end**: each run has Limeade's worker tools (`done`, `ask`, `report`), and the brief should say which to use when:
  - nothing worth telling: no tool, just a last line `SUMMARY: <one line>`. Stays quiet.
  - `done` (summary, one check with its output, not_checked, left_open; proof files if it made any): it found something the Assistant should hear about or act on. Limeade checks the proof before recording it.
  - `ask`: the user must decide something (nobody answers during the run, so it ends there).
  - `report` failed or blocked: it couldn't do the job.
  Runtimes without the tools end with `NEEDS-YOU: …` or `FAILED: …` instead.

Don't make every run "report": a monitor that pings when nothing happened gets ignored. Notify only when something needs the user.

## How results reach the user

- Every run is on Limeade's Monitors page as a conversation: the brief it got, what it did, and its reply.
- Fine runs stay quiet. A failed or needs-you run puts one item in the user's bell, with a notification, that opens that run on the Monitors page. To look at a run yourself, read its log.
- A run's `done`, `ask` or `report` (not working) comes to you as an event from `monitor-<id>`, ending `[monitor "<name>", run <id>]`, and is that run's outcome on its page. A run that errors without reporting comes as "stopped without reporting". Handle and ack these like a worker's; there's nothing to send back (the next run starts fresh, so change its instructions if needed).
- Removing a monitor can't be undone: ask the user before removing one you didn't just make. Pausing keeps it.
