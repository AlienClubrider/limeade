# Limeade guide

`limeade help` lists the commands; each has its own help (`limeade roles help`).

## The Assistant and chats

The **Assistant** page is one conversation. Each message goes to its job (a new worker, the one on it, or
a status answer), picked by a small model: any runtime, in Settings › Assistant; by default the Assistant's
runtime's fastest; `ROUTER_MODEL` wins. If it fails, the Assistant answers. Monitors, reminders and the
backlog go to the Assistant (`ROUTER_ASSISTANT=0`: all of it). **Chats** are your own.

The shield chip sets when an agent asks you first; approvals show as cards and notifications.

## Workers

A worker is an agent started for one job. The **Workers** page shows each one's last report;
**Open conversation** lets you read along. Only the Assistant starts, steers or stops workers.

A worker ends with `done` and proof: what changed, the checks it ran, proof files and what it didn't check.
Limeade's code checks it first (files exist, are the worker's, are new; checks marked `rerun` run again) and
refuses a bad one. **Proof** under a done report shows it.
Shared proof folders: `PROOF_DIRS`.

## Monitors

A monitor runs a job by itself on a schedule (`weekdays 07:30`) or when a check command's output changes.
Ask the Assistant for one. Runs show on the **Monitors** page; only failing or needs-you runs notify.
A run tells the Assistant with `done`, `ask` or `report` (its outcome); a quiet run calls none.

## Roles, runtimes and models

A worker is a **role** + a **runtime** + a **model**, fixed for the whole job.

- **Role**: a `.md` file (the **Roles** page): who the worker is and how it works. Limeade ships a
  **designer** (Opus by default); delete its first comment line to keep your own edits.
- **Runtime**: what runs it: Claude Code, Codex, or any agent that speaks ACP (Gemini CLI, OpenCode).
  Others connect through an adapter plugin.
- **Model**: `claude:opus`, a Codex model, `local:<name>` (Ollama) or `agent:<runtime>:<model>`.

A role can list the combos it may use, in order; the first is the default. Limeade never quietly switches
combos. Ask the Assistant ("writers on the local model, Opus for hard work"), or `limeade roles`.

- **Add a runtime**: ask the Assistant, or Settings › Runtimes › Add a runtime. A definition names its keys
  (`"${GEMINI_API_KEY}"`), never holds them. `limeade agents help`.
- **MCP servers** (GitHub, a database): set up once on the **MCP** page, keys too, and shared by the runtimes.
- **Local models**: add Ollama models on the **Local models** page. Ones that use tools run inside Claude
  Code or Codex; give Ollama a 32k context. Limeade never downloads a model by itself.
- **Claude sign-in**: checked every 6 hours; one notification on a break. `limeade claude-sign-in help`.

## Phone, settings and files

Limeade listens only on this computer. For your phone, use [Tailscale](https://tailscale.com):
`tailscale serve --bg 8797`, then `limeade phone <name>.ts.net`, and add that address to the Home Screen.

Settings: `~/.config/limeade/limeade.env` (then `limeade restart`); chats, workers, traces:
`~/.local/state/limeade/`. Nothing phones home; telemetry is off in the runtimes Limeade starts.

## Under the hood

- **Control-plane MCP** (`limeade`): workers get `report`, `ask`, `done` and `brief`; the Assistant gets tools
  for workers, inbox, tasks, monitors, roles and runtimes. A worker turn that ends without a report gets
  one nudge, then the Assistant is told. Runtimes without MCP use the `fleet` command.
- **Insights** (Settings › Debug): traces of each turn and job (time, tokens, context, checks, scores).
  `limeade insights help`.
- **Playground**: try a role, runtime and model in a sandboxed folder and see its context and cost.

## Developing Limeade

```
npm install && npm run check
DEV_LOGIN=1 PORT=8798 STATE_DIR=/tmp/lm CONFIG_DIR=/tmp/lm node src/main.ts
```

Never point a test hub at your live folders. README and guide: under 4,000 characters each.
