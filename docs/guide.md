# Limeade guide

`limeade help` lists the commands; each has its own help (`limeade roles help`).

## The Assistant and chats

The **Assistant** page is one conversation. The **router** (Roles page) splits each message into its asks
and sends each to the open worker on it, a new worker or a quick answer, on a small model (Settings › Assistant;
`ROUTER_MODEL` wins). A worker gets only instructions for its own job (or your answer to its question), at once,
even mid-task. Tap ↩ on its reply to answer it. Questions (and "did you…/last time" about its own replies), remarks, feedback, decisions, monitors and anything you say to save for later go to the
Assistant (even while a worker on that topic is open), fresh 60k tokens past its session's start. `ROUTER_ASSISTANT=1`: the old router; `0`: no router. A reply of exactly `[silent]`
shows nowhere; `[quiet]` ones don't buzz. **Chats** are your own.

The shield chip sets when an agent asks first; approvals show as cards and notifications.

## Workers

A worker is an agent for one job. The top-right workers icon lists
the running ones; tap one for its chat. Its **…** menu has reports, proof, Trace, Stop.

A worker ends with `done` and proof: what changed, the checks it ran, proof files and what it didn't check.
Limeade checks it first (files exist, are the worker's, are new; `rerun` checks run again) and
refuses a bad one. **Proof** under a done report shows it.
Proof folders: `PROOF_DIRS`.

## Monitors

A monitor runs a job by itself on a schedule (`weekdays 07:30`) or when a check command's output changes.
Ask the Assistant. Runs show on the **Monitors** page; only failing or needs-you runs notify.

## Roles, runtimes and models

A worker is a **role** + a **runtime** + a **model**, fixed for the whole job.

- **Role**: a `.md` file (**Roles** page): who the worker is and how it works. Limeade ships a
  **designer** (Opus); delete its first comment line to keep your edits.
- **Runtime**: what runs it: Claude Code, Codex, or any agent that speaks ACP.
- **Model**: `claude:opus`, a Codex model, `local:<name>` (Ollama) or `agent:<runtime>:<model>`. Claude's models
  are the ones your Claude Code lists, so new ones show once you update it.

A role can list its combos in order; the first is the default, never quietly switched.
Ask the Assistant, or `limeade roles`.

- **Add a runtime**: ask the Assistant, or Settings › Runtimes › Add a runtime. A definition names its keys
  (`"${GEMINI_API_KEY}"`), never holds them. `limeade agents help`.
- **MCP servers** (GitHub, a database): set up once on the **MCP** page, keys too, shared by the runtimes.
- **Local models**: add Ollama models on the **Local models** page. Ones that use tools run inside Claude
  Code or Codex; give Ollama a 32k context.
- **Claude sign-in**: checked every 6 hours; one notification on a break. `limeade claude-sign-in help`.

## Phone, settings and files

Limeade listens only on this computer. For your phone, use [Tailscale](https://tailscale.com):
`tailscale serve --bg 8797`, then `limeade phone <name>.ts.net`; add it to the Home Screen.

Settings: `~/.config/limeade/limeade.env` (then `limeade restart`); chats, workers, traces:
`~/.local/state/limeade/`. Nothing phones home; telemetry is off in the runtimes Limeade starts.

## Under the hood

- **Control-plane MCP** (`limeade`): workers get `report`, `ask`, `done` and `brief`; the Assistant gets tools
  for workers, inbox, tasks, monitors, roles and runtimes. Runtimes without MCP use `fleet`.
- **Insights** (Settings › Debug): traces of each turn and job (time, tokens, context, checks)
  and routing misses. `limeade insights help`.
- **Playground**: try a role, runtime and model in a sandboxed folder and see its context and cost.

## Developing Limeade

```
npm install && npm run check
DEV_LOGIN=1 PORT=8798 STATE_DIR=/tmp/lm CONFIG_DIR=/tmp/lm node src/main.ts
```

Never point a test hub at your live folders. README and guide: under 4,000 characters each.
