# Limeade guide

`limeade help` lists the commands; each has its own help (`limeade roles help`).

## The Assistant and chats

The **Assistant** page is one conversation. The **router** (a built-in role on the Roles page) sends each
message to its job (a new worker, the one on it, or a status answer) on a small model, set there or in
Settings › Assistant (default: the Assistant runtime's fastest; `ROUTER_MODEL` wins). If it fails, the Assistant answers. Monitors,
reminders and the backlog go to the Assistant (`ROUTER_ASSISTANT=0`: all of it). Its reply of exactly `[silent]`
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
- **Model**: `claude:opus`, a Codex model, `local:<name>` (Ollama) or `agent:<runtime>:<model>`.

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

## Slack

Settings › Slack bridge mirrors the Assistant chat into one Slack channel, both ways (default off). Make a
Slack app with Socket Mode, interactivity, `message.*` events and scopes to post, react, and read history and
files; paste its bot and app tokens, the channel id and your user id. Only your messages there count; 👀
means it's being handled.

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
