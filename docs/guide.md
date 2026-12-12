# Limeade guide

`limeade help` lists the commands; each has its own help (`limeade roles help`).

## The Assistant and chats

The **Assistant** page is one long conversation. It does small things itself, hands bigger jobs to
workers and tells you when they finish or need you. Pick its model with the chip under the message box.
**Chats** are your own conversations with any model, in a folder you pick.

The shield chip sets when an agent asks you first. Approvals show as cards and as notifications (Settings ›
Notifications).

## Workers

A worker is an agent the Assistant starts for one job. The **Workers** page shows each one's last report;
**Open conversation** lets you read along or answer. Only the Assistant starts, steers or stops workers.

## Monitors

A monitor runs a job by itself on a schedule (`weekdays 07:30`) or when a check command's output changes.
Ask the Assistant to set one up. Runs show on the **Monitors** page; only ones that fail or need you notify.
A run can call the worker tools `done`, `ask` or `report` to tell the Assistant (that becomes its outcome);
a quiet run calls none, and one that errors without reporting is told to the Assistant.

## Roles, runtimes and models

A worker is a **role** + a **runtime** + a **model**, fixed for the whole job.

- **Role**: a `.md` file (the **Roles** page): who the worker is and how it works.
- **Runtime**: what runs it: Claude Code, Codex, or any agent that speaks ACP (Gemini CLI, OpenCode).
  Agents without ACP connect through an adapter plugin.
- **Model**: `claude:opus`, a Codex model, `local:<name>` (Ollama) or `agent:<runtime>:<model>`.

A role can list the combos it may use, in order; the first is the default. Limeade never quietly switches
combos. Ask the Assistant ("writers on the local model, Opus for hard work"), or `limeade roles`.

- **Add a runtime**: ask the Assistant, or Settings › Runtimes › Add a runtime. A definition names its keys
  (`"${GEMINI_API_KEY}"`), never holds them. `limeade agents help`.
- **MCP servers** (GitHub, a database): set up once on the **MCP** page, keys too, and shared by the runtimes.
- **Local models**: add Ollama models on the **Local models** page. Ones that use tools run inside Claude
  Code or Codex; give Ollama a 32k context. Limeade never downloads a model by itself.
- **Claude sign-in**: checked every 6 hours; you get one notification when it breaks. Monitors can use a
  one-year background token from Claude Code's page. `limeade claude-sign-in help`.

## Phone, settings and files

Limeade listens only on this computer. For your phone, use [Tailscale](https://tailscale.com):
`tailscale serve --bg 8797`, then `limeade phone <name>.ts.net`, and add that address to the Home Screen.

Settings are in `~/.config/limeade/limeade.env` (then `limeade restart`); chats, workers and traces in
`~/.local/state/limeade/`. Nothing phones home; telemetry is off in the runtimes Limeade starts.

## Under the hood

- **Control-plane MCP**: the Assistant and every worker get Limeade's MCP server, `limeade`. Workers get `report`, `ask`, `done` and
  `brief`; the Assistant gets tools for workers, its inbox, tasks, monitors, roles and runtimes. A worker
  turn that ends without a report gets one nudge, then the Assistant hears it stopped without reporting. Runtimes without MCP use the `fleet` command.
- **Insights** (Settings › Debug): traces of every turn and job (time, tokens, context, checks, judge
  scores). `limeade insights help`.
- **Playground**: try a role on a runtime and model in a sandboxed scratch folder, skills and MCP servers on
  or off, and see its context and cost.

## Developing Limeade

```
npm install && npm run check
DEV_LOGIN=1 PORT=8798 STATE_DIR=/tmp/lm CONFIG_DIR=/tmp/lm node src/main.ts
```

Never point a test hub at your live folders. User docs: the README and this guide, each under 4,000
characters (a test checks).
