# Commands, settings and files

## Commands

```
limeade status | start | stop | restart | logs | open
limeade phone <name>          answer to another name (see phone.md)
limeade monitor …             monitors (monitors.md)
limeade roles … | runtimes | runs …   roles, runtimes and runs (roles-runtimes-models.md)
limeade agents …              added runtimes (adding-runtimes.md)
limeade insights …            traces, boards, checks (insights.md)
limeade check …               check the web app in a headless browser (develop.md)
limeade claude-sign-in …      is Claude's sign-in working? (claude-sign-in.md)
limeade uninstall [--all]     remove the service and app (--all: chats, settings and keys too)
```

Each has its own help: `limeade monitor help`, `limeade agents help` and so on. Agents also get `fleet`
(see [workers.md](workers.md)). The `limeade` command is linked into `~/.local/bin`; if that isn't on your
`PATH`, use `~/.local/bin/limeade`.

## Settings

In `~/.config/limeade/limeade.env`, then `limeade restart`:

| Setting | Default | |
|---|---|---|
| `PORT` | `8797` | The page and API, on `127.0.0.1` only |
| `WORK_DIR` | your home folder | Where the Assistant and new chats work |
| `OLLAMA_URL` | `http://localhost:11434` | Where Ollama is |
| `TRUSTED_HOSTS` | none | Other names the page is reached by |
| `MACHINE_NAME` | `This computer` | How this computer is named in the app |
| `CLAUDE_TOKEN_FILE` | `~/.config/limeade/claude-token.env` | Claude's background token |
| `CLAUDE_CHECK_MS` | `21600000` (6 h) | How often Claude's sign-in is checked; `0`: never |
| `AGENT_ADD_DIRS` | none | More folders (comma-separated) every agent may use |
| `WORKER_TURN_TIMEOUT_MS` | `28800000` (8 h) | One worker turn's limit (chats: `TURN_TIMEOUT_MS`, 30 min) |
| `WORKERS_NOTIFY` | `0` | `1`: workers' chats send notifications too |
| `FLEET_STUCK_SECS` | `1800` | A busy worker with nothing new this long is reported as stuck |

Anything else in the file (a runtime's API key, say) reaches the agents too. A value in `limeade.env` wins
over the same name in the environment the service started with.

## Where things are

| | |
|---|---|
| `~/.local/share/limeade/app` | the app |
| `~/.config/limeade/` | settings, the script key, push keys, added runtimes, MCP key names |
| `~/.local/state/limeade/` | chats, uploads, workers (`fleet/`), roles' combos, runs, traces |
| `~/Library/Logs/Limeade/` (macOS) or `journalctl --user -u limeade` (Linux) | logs |

## Access and privacy

Requests from this computer's browser (to `localhost`) are let in; changes must come from Limeade's own page.
Scripts use the key in `~/.config/limeade/key` as `Authorization: Bearer <key>`.

Nothing in Limeade phones home. The service runs with `DO_NOT_TRACK=1` and `DISABLE_TELEMETRY=1`. Claude
Code runs with telemetry, error reports and auto-updates off, and a Codex that Limeade installs gets a config
with telemetry off (a Codex you set up yourself keeps your config).
