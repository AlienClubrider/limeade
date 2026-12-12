# Limeade

Limeade is an agent control plane on your own computer: your assistant, its workers and your chats, in the
browser. It drives coding-agent **runtimes** through ACP (the Agent Client Protocol):
[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex](https://github.com/openai/codex),
Gemini CLI, OpenCode or any other agent that speaks ACP, plus local models in [Ollama](https://ollama.com).
A worker is a **role** (a `.md` file: who it is and how it works) + a **runtime** + a **model**. Limeade runs
as a small background service on your Mac or Linux computer, on `http://localhost:8797`, and installs as an
app from the browser.

- **Assistant**: one long-running conversation that takes your requests, does small things itself and
  hands bigger jobs to workers, then tells you what happened. It learns how you like things done (with your
  OK).
- **Workers**: agent sessions the Assistant starts, each in its own folder. They report back
  (`fleet status …`), and the Assistant hears when one is done, stuck or needs you.
- **Monitors**: recurring jobs that run on their own, on a schedule or when a check changes. Ask the
  Assistant for one; the Monitors page shows each one's runs, each as a conversation. Claude Code and Codex get a
  `limeade-monitors` skill (kept up to date by Limeade), so they know how to set one up even outside Limeade.
- **Chat**: your own chats with any model, each in a folder you pick.
- **Notifications**: Web Push to this computer's browser (and your phone, if you set that up). Approvals
  can be answered from the notification.
- **Local models**: chat with Ollama models, add and remove them from the library.
- **MCP servers, skills and roles**: configured once, shared by Claude Code and Codex. Keys MCP servers
  need are kept in the macOS Keychain (on Linux, a private file) and never written into either runtime's config.

## Install

You need **Node.js 24 or newer** ([nodejs.org](https://nodejs.org); `node -v` to check). Then, in Terminal:

```
npx -y github:<owner>/limeade
```

That's all. It:

1. copies Limeade to `~/.local/share/limeade/app` and installs its three packages there (no install
   scripts run, no audit or update checks);
2. makes `~/.config/limeade/` with its settings (`limeade.env`) and a private key for scripts;
3. starts it as a background service that comes back after a restart (launchd on macOS,
   `systemd --user` on Linux);
4. opens `http://localhost:8797`.

To install it as an app: in Chrome, the install icon in the address bar; in Safari, File › Add to Dock.
Run the same command again to update; your chats and settings stay.

Nothing in Limeade phones home. The service runs with `DO_NOT_TRACK=1` and `DISABLE_TELEMETRY=1`; Claude
Code runs with its telemetry, error reports and auto-updates off; a Codex that Limeade installs gets a config
with its telemetry off (a Codex you already set up keeps your config).

## First run

Open **Settings** (the gear):

1. **Runtimes**: Claude Code and Codex show here once they're installed, green when they're ready.
   **Add a runtime** installs a missing one in one tap (or adds another, such as Gemini CLI), and its page signs
   in with a link (your subscription) or an API key. Limeade never copies their sign-ins; each runtime keeps its own.
2. **Notifications**: turn them on for this browser.

Optional: Limeade looks for Ollama at `http://localhost:11434`; change the address on the **Local models** page
if it runs elsewhere. That page also lists what's installed and adds models from the Ollama library. MCP
servers and their keys go on the **MCP** page (keys go to the Keychain).

A new install also gets a default **Assistant** role in both runtimes (`~/.claude/agents/assistant.md` and
`~/.codex/agents/assistant.toml`), unless you already have one. Pick its model with the chip under the message
box: a Claude or Codex model, or a local model that can use tools.

Local models that use tools run in Claude Code (or Codex) pointed at Ollama, so they can read and change files
in the chat's folder. Claude Code sends long prompts; give Ollama a context of at least 32k tokens
(`OLLAMA_CONTEXT_LENGTH=32768` where Ollama runs) if your machine doesn't already.
A model counts as able to use tools only when Ollama lists `tools` among its capabilities; others just chat.
Any local model's chat can also be set to **Just chat** under *When to ask you* (the shield chip): no files,
commands or agent start-up, which suits small models. On Codex, a model whose context can't hold Codex's full
start-up starts lean (no skill list, MCP servers, web search or subagents; your AGENTS.md instructions stay), and
a turn that can't fit even then is stopped before it's sent, with what took the room.

## Workers

The Assistant starts workers with the bundled `fleet` command, which every agent Limeade runs has on its
`PATH`:

```
fleet start <role|-> "<Title>" <folder> <brief-file> [--runtime <id>] [--model <id>] [--picked-by <who>] [--escalates <worker>]
fleet list | show <name> | send <name> "<text>" | restart <name> ["<text>"] | stop <name>
fleet digest | events | ack | owed | task add|set|list
fleet status <working|paused|needs-decision|blocked|done|failed> "<one line>"   (workers)
```

A worker is a chat of its own, shown on the Workers page and not in the Chat list: open it there and tap
**Open conversation** to read along or answer it.
When a worker reports needs-decision, blocked, paused, done or failed (or says something is ready or waiting
for something), ends a turn without reporting, fails, waits on an approval, or is busy for 30 minutes with
nothing new, the Assistant gets a message about it and decides what to tell you. `fleet restart` ends a stuck
turn and has the worker carry on in the same conversation. Workers named in `fleet/quiet` (one per line) are
ones you drive yourself: their turns ending without a report are no news.

Nothing a worker waits on can be acked away. The hub keeps an **owed** list from the workers' state (not from
events): a needs-decision or blocked report the Assistant hasn't answered with `fleet send`, `restart` or
`stop`; a worker idle over 30 minutes whose last report says working; a done worker left open over 30 minutes;
a worker paused over 4 hours whose pause names the Assistant, says it forwards something or waits for a
result, or names nobody it waits on ("waiting on Sam's link" names someone).
Every message the Assistant gets (worker news and yours) starts with an `Owed:` line per item, oldest first,
and `fleet owed` prints it. An item owed over 2 hours comes back as one reminder event (no notification),
again every 2 hours. A worker idle an hour while working is restarted with a nudge to carry on and report
(at most every 6 hours). A bare `fleet ack` acks only through the last event the Assistant was actually
handed, so news that came in meanwhile stays unread; `fleet ack <seq>` acks through any event.

Moving from fleet scripts (tmux sessions listed in `~/.claude/agent-sessions.tsv`, `FLEET=scripts`): start
Limeade without `FLEET=scripts` but with `FLEET_HOME` on the same fleet folder, then run
`fleet import-scripts` (`--dry-run` first). Each idle session becomes a worker with the same name that resumes
its Claude Code conversation; busy ones are skipped until you run it again. `fleet export-scripts` is the way
back: it lists the open workers in `agent-sessions.tsv` for the scripts' restore to bring up.

### Roles, Runtimes and Models

A worker is a **Role** + a **Runtime** + a **Model**, fixed for the whole job:

- **Role**: a `.md` file (the Roles page): who the worker is, its instructions and tools.
- **Runtime**: the program that runs it, driven through ACP: Claude Code (`claude`), Codex (`codex`), or a
  runtime added in Settings › Runtimes (Gemini CLI, OpenCode, any ACP agent), by its id.
- **Model**: the model inside the runtime, by the id the model picker uses: `claude:opus`, `codex:gpt-6.1-sol`,
  `local:<name>` (a local model from Local models; Claude Code and Codex both run these, pointed at Ollama) or
  `agent:<runtime>:<model>`.

Each role can list the runtime+model **combos** it may use, in order, with a short "good for" note; the first
is the default. A worker started with no runtime or model gets its role's first combo; one asked for by name
must be on the role's list. A combo that can't run now (runtime not installed, model removed, machine offline)
is an error that says why, never a quiet switch to another. A role with no list runs on the Assistant's
runtime and model, as before. Limeade keeps the lists in its own state folder (`roles.json`, by role id)
rather than in the role's files, so one list covers a role whether it lives in Claude Code, Codex or both.
Limeade only uses models that are already there; it never downloads one for a combo.

```
limeade runtimes                                 each runtime and the models it can run
limeade roles [show <role>]                      roles and their combos
limeade roles set <role> codex/local:llama3.1-8b --note "summaries" claude/claude:opus --note "hard work"
limeade roles add|remove|clear <role> …
limeade runs [--role r] [--runtime r] [--model m] [--outcome o]
limeade runs set <worker> done|failed|escalated
```

The older names still work: `limeade engines`, `--engine` (on `fleet start`, `limeade runs` and
`limeade insights traces`) and `GET /engines`.

Every worker run is logged on this computer (`runs.json`, the newest 2000; nothing leaves the machine): role,
runtime, model, start and end, outcome (running, done, failed, escalated, stopped) and who picked the combo.
A worker's `fleet status done|failed` sets the outcome, and the Assistant can overrule it (`limeade runs set`)
when the result fails its check. To re-run a job on a bigger combo, start a new worker with
`--escalates <worker>`: the first worker stops and its run is marked escalated. `limeade runs` shows which
combos succeed for which roles. The same is on the API: `GET /runtimes`, `GET /roles`,
`PUT /roles/<role>/combos`, `GET /runs`, `PATCH /runs/<worker>`, and `POST /workers` takes `role`, `runtime`
(or `engine`), `model`, `pickedBy` and `escalates`. Stored records and replies keep the `engine` key.

The Assistant is told to hand off every job you'd follow to a worker, and to say a job has started only once
`fleet start` succeeded. Its agent's own subagents (helpers inside one of its turns, which the Workers page can't
show) are switched off in the Assistant, on Claude Code and on Codex; workers and Chat-page chats keep theirs.

## Monitors

A monitor is a job that runs every so often by itself: instructions, an optional agent to run as, a folder,
and a trigger. The trigger is a schedule (`every 30 min`, `daily 21:00`, `weekdays 07:30`, `mon,wed,fri 9am`,
in this computer's time zone) or a check: a cheap shell command run every few minutes, where the job runs
when the command's output differs from the last look (the first look only records it; the exit code doesn't
matter). Each run is one agent turn on the Assistant's agent and model, in auto mode, with nobody to approve
anything: approvals are declined and the run is marked as needing you. A run that is still going when the
next one is due makes that one a skipped run. Each monitor keeps its last 50 runs with their logs; the
Monitors page shows a run as a conversation (its brief, what it did, its reply). A run that fails or needs
you puts one item in the bell, with a notification, that opens that run; nothing goes to the Assistant's
chat. Runs that went fine stay quiet. A run
missed while Limeade was off happens once when it's back.

The Assistant manages them with `limeade monitor` (on the PATH of every agent Limeade runs):

```
limeade monitor list | show <id> | log <id> [run]
limeade monitor add "<name>" --when "<schedule>" (--text "<instructions>" | --file <file>) [--agent <name>] [--folder <dir>]
limeade monitor add "<name>" --check "<command>" [--every "10 min"] (--text … | --file …)
limeade monitor edit <id> … | pause <id> | resume <id> | run <id> | rm <id>
```

## Other coding agents

Besides Claude Code and Codex, Limeade can run any coding agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP), and agents that don't, through an adapter
plugin. Each one is a small JSON file, `~/.config/limeade/agents/<id>.json`. No change to Limeade, no
rebuild, no restart: once it's there and works, it shows in the model picker.

Three ways to add one, all checked the same way:

- **Ask the Assistant**: "add Gemini CLI as an agent". Every agent Limeade runs gets a `limeade-agents`
  skill (kept up to date by Limeade): it finds the agent's ACP command, writes the definition, checks it,
  runs the connection test and tells you what the agent can't do. It also tests, turns off and removes agents.
- **Settings › Coding agents**: a form (or the raw JSON) with the same checks, the test and what's supported.
- **The command**:

```
limeade agents list | show <id> [--json]
limeade agents check --file <def.json>              check only, writes nothing
limeade agents add --file <def.json> [--test] [--replace]
limeade agents test <id> [--prompt]                 start it, ask what it supports, stop it
limeade agents enable <id> | disable <id> | remove <id>
```

`--file -` reads stdin; `--json '<definition>'` takes it inline. A definition with errors isn't written:
each error is printed as `<field>: <what to do>` and the command exits with 2.

### An ACP agent

```json
{ "id": "opencode", "name": "OpenCode", "transport": "acp", "command": "opencode", "args": ["acp"] }
```

`command` is a program on the `PATH` (or a full path), `args` the flags that start its ACP mode (see the
agent's docs). Optional fields:

| Field | |
|---|---|
| `enabled` | `false` keeps it listed but out of the picker |
| `cwd` | `"chat"` (default): the chat's folder. Or a fixed folder under your home (`"~/code"`) |
| `env` | Extra environment: `"${NAME}"` references (see Keys) or harmless literals like `"1"` |
| `models` | `[{ "id": "<its model id>", "label": "Short name", "hint": "…", "window": 1048576 }]`; none = its own default. `window` (optional): the model's context window in tokens, for the Playground's context bar when the agent doesn't report one |
| `modes` | Limeade's modes (`ask`, `acceptEdits`, `auto`, `plan`) to the agent's own mode id, or to `{ "mode": "<its mode id>", "config": { "<option>": "<value>" } }` with its settings for that mode (below) |
| `instructions` | How the Assistant's instructions reach it: `"prompt"` (default), `"session"` or `"none"` |
| `sessionMeta`, `config`, `effortConfig` | Agent-specific session controls, config options and the effort chip |
| `capabilities` | `{ "images": false }` turns photos off; `{ "steering": true }` sends mid-turn messages through the standard `_session/steering` extension, once the agent advertises it |
| `steering` | Its own protocol for messages sent mid-turn (below) |

The connection test (`limeade agents test <id>`, or Test in Settings) starts the agent, asks what it can do
(ACP `initialize` and a new session in a scratch folder), and stops it. It spends nothing unless you add
`--prompt`. What it finds (sessions, photos, modes, models) is shown with the agent; anything it doesn't
support is marked as such, and Limeade works around it: an agent without sessions is told the conversation
each turn, photos go by file path, and a chat mode the definition doesn't map fails with a clear message
instead of running with more access. Permission requests show only the choices the agent offered.

**Messages sent mid-turn (steering).** An agent whose steering extension differs from the standard one
describes it in a `steering` block: what to add to `initialize` and what its answer must say (including
version checks), an optional opt-in request and turn-state query, the steer request (`$session`,
`$prompt`, `$input`, `$turn` placeholders), and how its answers and later notifications map to
`accepted`, `queued`, `rejected`, `delivered` and `returned`:

```json
"steering": {
  "require": [ { "path": "_meta.steering.supported", "equals": true }, { "path": "_meta.steering.version", "min": 1, "max": 2 } ],
  "request": { "method": "_x/steer", "params": { "sessionId": "$session", "prompt": "$prompt", "inputId": "$input" } },
  "response": { "state": "outcome", "map": { "taken": "delivered", "queued": "queued", "busy": "rejected" } },
  "updates": { "method": "_x/steer_update", "inputId": "inputId", "state": "state", "map": { "delivered": "delivered", "returned": "returned" } }
}
```

Steering is on for a turn only after this negotiation succeeds on that turn's connection; otherwise, and
for any message not delivered, the message runs as the next turn, never twice. The runtime's page and
`limeade agents show` say whether it's set up, negotiated, unsupported (and why) or failed. Anything a
block can't describe belongs in an adapter plugin.

A Gemini CLI that needs a key and has its own modes:

```json
{
  "id": "gemini", "name": "Gemini CLI", "transport": "acp", "command": "gemini", "args": ["--acp"],
  "env": { "GEMINI_API_KEY": "${GEMINI_API_KEY}" },
  "modes": { "ask": "default", "acceptEdits": "autoEdit", "auto": "autoEdit" }
}
```

### Settings per mode

Some agents keep the kind of work (their mode) and what they may do without asking (approval, file or
network access) as separate session settings. Give each Limeade mode all of its settings, and Limeade sets
the whole lot at the start of every turn, on a new session, a resumed one or after you change the mode,
before the agent does anything. The connection test lists the settings the agent offers and the values each
takes (`limeade agents show <id>`, or the agent's page in Settings); the mode editor in Settings has a
settings line for each mode.

```json
"modes": {
  "ask":         { "mode": "default", "config": { "approval": "manual",  "sandbox": "read-only" } },
  "acceptEdits": { "mode": "default", "config": { "approval": "on-request", "sandbox": "workspace" } },
  "auto":        { "mode": "default", "config": { "approval": "never",   "sandbox": "workspace" } },
  "plan":        { "mode": "plan",    "config": { "approval": "manual",  "sandbox": "read-only" } }
}
```

The option names and values are the agent's own (these are examples). The rules keep a mode from running
with more access than you set for it:

- A setting one mode sets must be set in every mode, so a broader value (Auto's, say) can't stay in the
  session when you go back to Ask or Plan. The definition check says which mode is missing what.
- A setting or value the agent doesn't offer, one it refuses, or one that another setting changed back
  stops the turn with a message that says what to fix. Limeade never picks a different value for you.
- A plain string (`"ask": "default"`) still works and means the mode alone.


A definition never holds a key. It names one, `"${GEMINI_API_KEY}"`, and Limeade fills it in when it starts
the agent, from its key store, `~/.config/limeade/limeade.env` (`GEMINI_API_KEY=…`, then `limeade restart`)
or the environment it started with. A key written straight into a definition is refused with how to fix it.
An agent with its own sign-in (its own login command) needs no `env` at all.

### MCP servers for added agents

An added ACP agent can use the MCP servers on the **MCP page** (the ones Claude Code and Codex share), so
you set each server and its key up once. Pick them per agent in Settings › Coding agents, ask the Assistant
("give Gemini the GitHub server"), or:

```
limeade agents mcp <id>                         its servers, and the others it could use, with their state
limeade agents mcp <id> add|remove <server>...  set [<server>...] for exactly these
limeade agents mcp <id> check                   connect to each and say how it went
```

The definition only names them, `"mcpServers": ["github"]`; commands, URLs and keys stay on the MCP page, and
keys are filled in only when the agent starts. Every new, resumed or reopened session gets them.

- An agent takes local (stdio) servers; HTTP and SSE ones only if it says so when Limeade connects to it (run
  its connection test to find out). A server it can't take, one whose key isn't saved, one that gets its
  headers from a command (`headersHelper`) or one no longer on the MCP page stops the turn with a message that
  says what to fix. Nothing is dropped quietly.
- They're added to the agent's own MCP setup, which keeps working. If both have a server with the same name,
  the agent decides which wins: keep one.
- Tool approvals are unchanged: the agent's MCP tools ask through the same approval cards, by the chat's mode.
- Built-in Claude Code and Codex keep getting their servers from the MCP page; plugin agents don't take them.

### An agent without ACP (adapter plugins)

An agent with only its own API, CLI or SDK is connected by a plugin: a folder
`~/.config/limeade/agent-adapters/<name>/` with an `index.mjs` whose default export is

```js
export default {
  apiVersion: 1,
  name: 'My agent',
  capabilities: { streaming: true, cancel: true, sessions: false },   // what it supports; the rest shows as unknown
  create(def, ctx) {            // ctx.env: the definition's env with keys filled in; ctx.dir: a private folder
    return {
      async run(req) {          // req.prompt, req.history, req.model, req.mode, req.cwd, req.signal, req.onEvent(...)
        req.onEvent({ type: 'text', text: 'Hello' })
        return { text: 'Hello', sessionId: null }
      },
    }
  },
  async test(def, ctx) { return { ok: true, detail: 'it runs' } },     // the connection test; spends nothing
}
```

and a definition that names it, with any settings it takes in `options` (never keys):

```json
{ "id": "echo", "name": "Echo", "transport": "adapter", "adapter": "echo-cli", "options": { "command": "echo" } }
```

A full, working example ships with Limeade: `~/.local/share/limeade/app/defaults/agent-adapters/echo-cli/`
(copy the folder into `~/.config/limeade/agent-adapters/`). A plugin must not grant more than the chat's mode
(`req.mode`) allows, and applies that mode's settings from its definition (`def.modes[req.mode]`) itself; it streams text with `{ type: 'text' }`, shows tool calls with
`{ type: 'step', step: { tool, text } }`, asks for approval with
`{ type: 'approval', request, answer(decision) }`, and stops when `req.signal` aborts.

A plugin runs inside Limeade with all of Limeade's access: install only code you trust.

## Claude sign-in

Everything that runs Claude Code as you shares one sign-in, and when it stops working (the CLI can't
refresh it), chats, workers and monitors all stop with it. Limeade checks it every 6 hours with a one-word
call, and notices at once when a chat or monitor fails on it. Then you get **one** notification, "Claude
needs you to sign in again". Tapping it opens Settings › Coding agents › Claude Code: sign in with the link, paste
the code back, and you're done. Afterwards the monitor runs that failed on it run again, and the Assistant is
told, so it can pick up workers that stopped. Settings shows "Claude sign-in: OK / Needs you" at the top.

Monitors can also run on a **background token**: a long-lived (one year) token from `claude setup-token`,
set up or renewed on the same page with one sign-in. It only reaches the model (no Remote Control, no
connectors), so chats and workers keep using the sign-in. With it, a scheduled run doesn't depend on the
sign-in at all. Limeade keeps it in one private file (`~/.config/limeade/claude-token.env`,
`CLAUDE_CODE_OAUTH_TOKEN=…`), which other apps on this computer can load too (for example as a systemd
`EnvironmentFile`). It reminds you a month before the token runs out.

Workers and other scripts can report a failure with `limeade claude-sign-in failed "<what>"`, which raises the
same notification. `limeade claude-sign-in check` checks both now.

## Use it from your phone (optional)

Limeade only listens on this computer. To reach it from your phone, use [Tailscale](https://tailscale.com):

1. Install Tailscale on the computer and the phone, signed in to the same account.
2. On the computer: `tailscale serve --bg 8797`. It prints an address like `https://my-mac.tail1234.ts.net`.
3. `limeade phone my-mac.tail1234.ts.net` so Limeade answers to that name.
4. Open that address on the phone and add it to the Home Screen; turn on notifications there.

Anyone on your tailnet can open it, so keep the tailnet to your own devices.

## Commands

```
limeade status | start | stop | restart | logs | open
limeade phone <name>          let Limeade answer to another name (see above)
limeade monitor …             recurring jobs (see Monitors)
limeade agents …              coding agents added by configuration (see Other coding agents)
limeade claude-sign-in [check | failed "<what>"]   is Claude's sign-in working? (see Claude sign-in)
limeade uninstall [--all]     remove the service and app (--all: chats, settings and keys too)
```

The `limeade` command is linked into `~/.local/bin`. If that isn't on your `PATH`, use
`~/.local/bin/limeade`.

## Settings

`~/.config/limeade/limeade.env` (then `limeade restart`):

| Setting | Default | |
|---|---|---|
| `PORT` | `8797` | The page and API, on `127.0.0.1` only |
| `WORK_DIR` | your home folder | Where the Assistant and new chats work |
| `OLLAMA_URL` | `http://localhost:11434` | First value of Settings › Local models |
| `TRUSTED_HOSTS` | none | Other names the page is reached by (`limeade phone`) |
| `MACHINE_NAME` | `This computer` | How this computer is named in the app |
| `CLAUDE_TOKEN_FILE` | `~/.config/limeade/claude-token.env` | Claude's background token (see Claude sign-in) |
| `CLAUDE_CHECK_MS` | `21600000` | How often Claude's sign-in is checked; `0` turns the check off |
| `AGENT_ADD_DIRS` | none | More folders (comma-separated) every agent may use besides its own |
| `WORKER_TURN_TIMEOUT_MS` | `28800000` | How long one turn of a worker may run (8 h; chats keep `TURN_TIMEOUT_MS`, 30 min) |
| `WORKERS_NOTIFY` | `0` | `1`: workers' chats send notifications too (replies, approvals); off, their news goes only to the Assistant |
| `FLEET_STUCK_SECS` | `1800` | A busy worker with nothing new for this long is reported to the Assistant as stuck |

Anything else in the file (an agent's API key, a custom provider's key) reaches the agents too. A value set in
`limeade.env` wins over the same name in the environment the service or shell started with.

Where things are:

| | |
|---|---|
| `~/.local/share/limeade/app` | the app |
| `~/.config/limeade/` | settings, the script key, push keys, MCP key names |
| `~/.local/state/limeade/` | chats, uploads, worker records (`fleet/`), notifications |
| `~/Library/Logs/Limeade/` (macOS) or `journalctl --user -u limeade` (Linux) | logs |

Requests from this computer's browser (to `localhost`) are let in; changes must come from Limeade's own page.
Scripts use the key in `~/.config/limeade/key` as `Authorization: Bearer <key>`.

## Develop

```
npm install
npm run check        # typecheck, web syntax check, tests
DEV_LOGIN=1 PORT=8798 STATE_DIR=/tmp/limeade-dev CONFIG_DIR=/tmp/limeade-dev node src/main.ts
```

A second hub on the same home (like this dev one) leaves the shared `~/.claude` and `~/.codex` alone: only the
first hub that started there writes Limeade's skills and default Assistant (the mark is in
`~/.config/limeade-shared-owner.json`; `LIMEADE_SHARED=take` moves it). Give a throwaway hub its own `HOME` too.

Node runs the TypeScript directly; there is no build step. Rules in `src/domain`, the conversation core in
`src/app`, I/O behind the ports in `src/ports.ts`, adapters in `src/adapters`, the web app in `public/`.

## License

MIT (LICENSE). The bundled fonts, Inter Tight and IBM Plex Mono, are under the SIL Open Font
License 1.1 (public/fonts/OFL.txt).
