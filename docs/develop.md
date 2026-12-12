# Developing Limeade

## Run it from a checkout

```
npm install
npm run check        # typecheck, web syntax check, tests
DEV_LOGIN=1 PORT=8798 STATE_DIR=/tmp/limeade-dev CONFIG_DIR=/tmp/limeade-dev node src/main.ts
```

Node runs the TypeScript directly; there is no build step.

Give a throwaway hub its own `STATE_DIR` and `CONFIG_DIR`, never your live ones, and its own `HOME` too. A
second hub on the same home leaves the shared `~/.claude` and `~/.codex` alone: only the first hub that started
there writes Limeade's skills and default Assistant (the mark is in `~/.config/limeade-shared-owner.json`;
`LIMEADE_SHARED=take` moves it).

## Where the code is

| | |
|---|---|
| `src/domain` | rules, pure functions |
| `src/app` | the conversation core, workers, monitors, the control plane, Insights |
| `src/ports.ts` | the interfaces all I/O goes through |
| `src/adapters` | the I/O: runtimes, files, Ollama, push |
| `src/cli` | the `limeade …` and `fleet` commands |
| `public/` | the web app (plain JavaScript, no build) |
| `defaults/` | the skills, default Assistant and example adapter Limeade installs |
| `test/` | `node --test` tests |

## Checking a web app change

`limeade check` drives the web app in a headless browser and checks what it shows, without you writing
browser code. It's read-only: it never sends messages or changes anything on the hub.

```
limeade check --public ./public "open workers" "expect Workers" reload "shot workers"
limeade check --desktop --light "open settings" "expect Notifications"
limeade check map        where things live in the front end
```

Each argument is one step (`open`, `tap`, `reload`, `back`, `goto`, `expect`, `shot`, `wait`). It runs on a
phone-sized screen (412x915) by default, or `--desktop`; `--light` and `--dark` together run it twice.
`--public <dir>` serves a worktree's `public/` over the live hub's data. Agents get the same as the
`limeade-check` skill. `limeade check help` has the rest.

## Docs

User docs are `README.md` and `docs/*.md`, one idea per page, each under 4,000 characters (a test fails
otherwise; cut detail and point to `limeade <command> help` rather than splitting a page). Design records
(the `DESIGN-*.md` files and anything in a folder under `docs/`) are dated and aren't user docs.
