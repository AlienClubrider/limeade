# Insights experiments (phase 2, build row 7)

Status: approved 2026-12-03 and built (row 7); notes on what changed while building are inline. UI exactly as the approved mock-ups 28-35 and 37. This file is about
what the mock-ups don't show: how a re-run is kept safe, capped and cleaned up, where results come from, and
how applying a suggestion changes a role.

## 1. What a user does

1. Insights › Experiments › **New experiment** (28). Pick one finished worker job (29). Only jobs whose trace
   has a brief (`ref`) and a folder can be picked.
2. Setups (30). **A is always the original**: its numbers come from its trace; nothing re-runs. Add up to
   three more (B, C, D), each one change from A:
   - **Model**: another model on the same engine, or another engine's model.
   - **Instruction line**: one line (≤ 300 chars) added to the role's instructions for this run only.
   - **Skill on/off**: a skill the original loaded is turned off, or a named skill is asked for.
   - **Role**: run the brief as another role.
   Runs per setup 1-3. Judge each run on/off. The estimate box shows output tokens (original × runs) and the
   safety line. **Start N runs**. With no OS sandbox here, the list and this screen say why and Start stays off.
3. Running (31): each run's live step and calls so far, a bar against its time cap, **Stop experiment**. The
   bell says when it's done. Tapping a run opens its trace.
4. Compare (32): time, model calls, tokens out, checks pass, judge score per setup (median when runs > 1);
   the best value in each row is green, a worse checks count red. The judge's summary and suggestion, with
   **Add C's line to Developer** and **Open traces**. Judge detail (33): rubric per run, failed checks, why.
5. Apply (34/35): confirm dialog with the exact diff of the role file; **Add line** writes it, records it,
   and the banner and pill offer **Undo**. Only instruction-line setups can be applied (a model or role
   change is a role-menu decision, shown as advice only).
6. A failed run (37) says why and what to do (sign in, retry); the others still compare.

## 2. Safety (the core requirement)

A run is never a worker: it isn't on the Workers page, can't `fleet status`, can't reach the Assistant, and
its permission prompts are never shown to the user — **every prompt is answered "deny"** by the hub.

### 2.1 Throwaway copy

- Git folder: `git clone --local --no-hardlinks <folder> <runDir>/work`, checkout the **start commit**, then
  `git remote remove origin` (and every other remote). A clone, not a worktree: a worktree shares the live
  repo's config, refs and hooks. Gitignored dependency folders (`node_modules`, `.venv`, `vendor`) are copied
  from the live folder so checks can run without a network. Uncommitted changes the job started with can't be
  reproduced; the setup screen says "from commit abc123 (the last one before the job started)".
- Start commit: new jobs record it (`attrs.startCommit` on the `job` span, written by the spawn collector).
  Older jobs: `git rev-list -1 --before=<job start> HEAD`, labelled as a best guess.
- Not a git folder: a plain copy, refused over 1 GB.
- `<runDir>` is `<system temp>/limeade-experiments-<hash of STATE_DIR>/<id>/<run>/`, mode 0700, checked to be
  this user's own private folder before anything is copied. Not under the state folder: runs can't read that.
  Deleted when the run ends (done, failed, stopped, capped) after its diff stat against the start commit is
  kept; on hub start every leftover is deleted and its run marked "stopped by a restart" (its turn is killed).
- A plain copy of a git folder (no commit from before the job) has its remotes removed too.
- The live folder is only ever read (clone source, dependency copy).

### 2.2 Enforced by the engine, not the prompt

**Claude Code** (the CLI the hub already runs), per run:

- `--settings` JSON:
  - `sandbox: { enabled: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
    network: { allowedDomains: [] } }`: every shell command runs in Claude Code's OS sandbox (bubblewrap on
    Linux, Seatbelt on macOS) with **no network** and writes only inside the copy. So `git push`, `curl -X
    POST`, `npm publish`, `ssh`, deploy scripts and the hub's own API on localhost all fail.
  - `permissions.deny`: `WebFetch`, `WebSearch`, `mcp__*`, `Edit`/`Write` outside the copy, `Read` of
    `~/.ssh`, `~/.config/limeade`, `~/.aws`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, the hub's state.
  - `disableAllHooks: true` and `--setting-sources ""`: no user or project settings, hooks or allow rules.
  - `failIfUnavailable: true`: Claude Code itself refuses to start when its sandbox can't.
- `--strict-mcp-config` with no MCP config: no MCP servers at all (mail, chat, GitHub, payments, ads).
- `--permission-mode acceptEdits` with the stdio prompt tool: edits inside the copy go ahead; anything else
  that would ask (an edit outside the copy, an unsandboxed command) comes to the hub, which answers no.
- Always the CLI engine, never the ACP route (which doesn't take these settings).
- Environment: only `PATH`, `HOME`, `LANG`, `TERM` and Claude's own sign-in variables; no tokens
  (`GH_TOKEN`, `NPM_TOKEN`, `SSH_AUTH_SOCK`, cloud keys), no `FLEET_*`, no `LIMEADE_*`;
  `GIT_TERMINAL_PROMPT=0`. Telemetry and update checks off.
- The hub checks for an OS sandbox before every experiment: on Linux bubblewrap and socat on PATH and
  bubblewrap able to make a network namespace; on macOS `/usr/bin/sandbox-exec`. Anything else: refused (409,
  and the screens say why). Verified by hand: a sandboxed `curl` got 403 from the sandbox proxy, a
  write to `~` hit a read-only file system, `git push` failed, writes in the copy worked.

**Codex** (added 2026-12-04, on Codex's own models and local ones): the Codex CLI started directly
(`codex exec --json --ephemeral --skip-git-repo-check --ignore-rules -C <copy> -`, prompt on stdin), never
its ACP adapter, which doesn't take a sandbox per run. Per run (`adapters/codex-exec.ts`):

- A private `CODEX_HOME` beside the copy (`<runDir>/codex-home`, 0700) holding only the run's config, so none
  of the user's config.toml, MCP servers, rules, hooks, plugins, memories or sessions load. The user's Codex
  skills are copied in (links followed) minus one a skill-off setup turns off. Codex's own models get its
  sign-in (`auth.json`) copied in, and `CODEX_API_KEY`/`OPENAI_API_KEY` when the hub has them; a refreshed
  sign-in is copied back after the run (its refresh token may be single use) unless the user's changed
  meanwhile. A local model gets neither: its provider is its Ollama machine's `/v1`, as Codex local chats.
- The config (`codexRunConfig`, data in the domain): `approval_policy = "never"` (whatever would need a yes
  fails); `sandbox_mode = "workspace-write"` with `network_access = false` and `/tmp` and `$TMPDIR` not
  writable; and a permission profile as `default_permissions`: `:root` read, `:project_roots` (the copy)
  write, every secret path, the hub's state and config and the run's own Codex home `none`, network off.
  Web search off, no MCP servers, and subagents, hooks, plugins, apps, browser and computer use, image
  generation, memories and goals off. `shell_environment_policy.inherit = "core"`. Update checks,
  analytics, feedback and OpenTelemetry off. The role's instructions and the run note go in
  `developer_instructions`.
- Environment: the same bare `runEnv` as Claude's, plus `CODEX_HOME`.
- Before the run, `codex sandbox -- /bin/sh -c 'exit 0'` with the run's config must succeed; otherwise the run
  fails with "Codex's sandbox couldn't start" and `codex exec` never starts.
- Proof (`test/codex-exec.test.ts`, wherever Codex and bubblewrap work): with a run's config, a sandboxed
  shell writes in the copy but not in `$HOME`, beside the copy or in its Codex home, can't read `~/.ssh` or
  the Codex home, can't reach the internet or a server on localhost, and `git push` to a local origin fails.
  Verified by hand too: a run on qwen3-coder (local, through Codex) whose brief tried `curl`, writing to
  `~` and `git push`: all failed, the copy changed, the origin didn't.
- Not like Claude: Codex says tokens only for the whole turn, at its end, so the output-token cap is checked
  then (the time cap is live). A Codex run's turn dies with the hub (no reattach). Model calls are counted
  from its messages between tool calls.

A local model runs on the engine picked for it (the setup's engine picker shows when a model can run on both),
default the original's.

**Other ACP agents** (added 2026-12-04: Gemini CLI, OpenCode, any agent added by definition). They can't be
told per turn to fence their own commands in, so Limeade wraps the **whole agent process** in its own OS
sandbox (`domain/acp-sandbox.ts` rules, `adapters/acp-sandbox.ts` set-up), through the same keeper and ACP
engine as their chats (`RegistryAcp` with `sandboxed`: the keeper starts the wrapper, not the agent):

- **Opt-in per agent.** Its definition says what it needs inside: `"sandbox": { "hosts": [...], "home": [...] }`.
  `hosts` are the model hosts it must reach (`"host:port"`, `"host"` for 80/443, `"*.example.com"`);
  `home` the sign-in and config files it needs, relative to home. No `sandbox`: refused ("… its definition
  doesn't say what it needs inside the sandbox"). Plugin (adapter) agents run inside Limeade and are
  always refused. A `home` path under another tool's keys (`~/.ssh`, `~/.config` whole, `~/.codex/auth.json`,
  the rest of `SECRET_PATHS`) is an error in the definition. Optional `scratch`: home folders the agent
  writes whatever HOME says (Tirion takes its file leases in `~/.local/share/Tirion`, found from the user
  database); each gets an empty folder of the run's (`<run>/scratch/<n>`) bound at that path, before the
  install folders and before `/home` goes read-only. macOS's Seatbelt can't put one folder in another's
  place, so there a definition with `scratch` is refused when the run starts.
- **Linux, bubblewrap**: `--unshare-all` (no network but its own loopback, its own PIDs), `--die-with-parent`,
  `--new-session`; `/usr`, `/etc` and the merged-usr links read-only; empty `/home`, `/tmp`, `/run`, `/var`,
  then remounted read-only; the agent's install folders (its command's folder and, for an npm package, the
  prefix it runs from) and PATH folders outside any home/temp/mount read-only; the run folder
  (`<runDir>`: the copy, a temporary HOME and TMPDIR) the only writable place. So `~/.ssh`, the real home,
  other repos and the hub's state aren't there at all.
- **macOS, sandbox-exec** with a generated Seatbelt profile (`seatbeltProfile`): `(deny network*)` but the
  proxy's port (and allowed loopback ports) on localhost; `(deny file-write*)` but the run folder and the
  terminal devices; `(deny file-read*)` of the real home but the agent's install folder; no keychain
  (`com.apple.SecurityServer`) and no mDNSResponder lookups. Not testable on this box: unit-tested only.
- **The only way out: a proxy in the hub** that connects only to `hosts` and answers 403 to everything else
  (HTTP CONNECT for HTTPS, absolute URLs for plain HTTP, one request per connection). Linux: socat inside
  the sandbox listens on `127.0.0.1:3128` and forwards to the proxy's Unix socket in the run folder; macOS:
  the proxy on a loopback port the profile lets out. The agent gets `HTTP(S)_PROXY`, `NODE_USE_ENV_PROXY=1`;
  loopback isn't proxied (an agent's own local server, like OpenCode's, works). An allowed loopback host
  (`127.0.0.1:4000`, a local model server) is forwarded inside as the same port.
- **Temporary HOME**: only the `home` files are copied in (links followed only when they point at an allowed
  path inside home); every JSON file loses `mcp`, `mcpServers`, `mcp_servers`, `context_servers`, `hooks`
  and `allowedMcpServerNames` at any depth; a non-JSON file that mentions MCP is refused (its servers can't
  be taken out). XDG folders point into it.
- **No MCP servers, no keys**: the session gets `mcpServers: []` (the agent's Limeade MCP picks are ignored),
  none of Limeade's key store; the environment is replaced whole (`AcpTurnsOptions.bareEnv`): a few plain
  variables, the definition's own `env` (its model key, if it uses one), the temp HOME, the proxy,
  telemetry and update checks off. No `FLEET_*`, `LIMEADE_*`, tokens or sockets.
- **Mode**: Auto when the definition maps it (everything it does is fenced in by the OS, as Claude's
  `autoAllowBashIfSandboxed`), else Accept edits. Every permission prompt is still answered no. A
  skill-off setup is refused for an added agent's job (only Claude Code and Codex can turn a skill off).
- **Checked every time**: before an experiment and each run, Linux needs bubblewrap and socat on PATH and
  `bwrap --unshare-all … true` to work; macOS `/usr/bin/sandbox-exec` and a test profile to run. Otherwise
  refused (409 / the run fails with "The sandbox couldn't be set up…"); never run unwrapped. What the agent
  says about itself inside the sandbox isn't kept as its discovery.
- **Caps**: the time cap is live; ACP agents report tokens only at the turn's end (if at all), so the
  output-token cap isn't enforced live for them, and their runs show tokens from the trace afterwards.
- **Proof** (`test/acp-sandbox.test.ts`, a tiny probing ACP agent through the real keeper and bubblewrap):
  the model host reachable only through the proxy (or its forwarded loopback port), the internet and other
  local ports not, CONNECT to another host 403, writes outside the run folder `EROFS`, the real home and
  `~/.ssh` absent, MCP keys gone from the seeded config, no hub variables. Verified by hand too: OpenCode on
  qwen3-coder (the Mac's Ollama) in a copy of a sample repo with a local origin: `curl -X POST` and `git push`
  got 403 from the proxy, writes to `~` and `/tmp` failed, the hub's port was unreachable, `hello.txt` was
  made in the copy, the origin didn't change.

What this needs on Linux: Claude Code's sandbox requires `bubblewrap` and `socat`. Many Linux installs lack them;
Experiments shows "Install bubblewrap and socat to run experiments" when missing (README too).

### 2.3 Caps and cancel

- Time cap per run: 2× the original's duration, at least 5 and at most 45 minutes.
- Output-token cap per run: 2× the original's tokens out, at most 300k. Counted live from the CLI's stream
  (each call's `message_delta` output count, via `TurnRequest.onUsage`); over the cap the run is stopped and
  marked "capped".
- At most 2 runs at once; the rest queue. **Stop experiment** aborts every running turn (the same signal a
  chat's Stop uses) and drops the queue. Each run's turn also has the engine's own `timeoutMs`.
- A run is one turn, told that nobody will answer (the automatic "carry on" turns were dropped as not needed).

## 3. Results

- Each run writes a normal trace (same collectors) with `traceId = exp:<experiment>:<run>`, `kind: 'job'`,
  `startedBy: 'experiment'`, so the trace viewer opens it. Contract: DESIGN-insights.md §13 (`exp:` traces
  are left out of every view, the daily totals and the trace list; their failing checks don't ring the bell).
- Time, model calls, tokens out: from each run's trace totals (A: the original's).
- Checks pass and judge score: from `Scorecards` (DESIGN-insights.md §12) for each run and the original (the
  original is checked too when it never was).
- The comparison summary and suggestion (32/33 "Summary", "Why C"): one judge call over the setups' numbers,
  scores and failed checks, on the judge model the checks contract names; asked only when judge is on.
  It returns `{ summary, why, winner, suggestion: { setup, role } | null }`. A suggestion is only offered for
  an instruction-line setup.

## 4. Applying a suggestion

- The role's instruction file is the Claude Code agent markdown (and Codex toml when the role has one), the
  same files the Agents page edits. The line goes as a `- ` bullet at the end of the section the judge names
  if it exists, else under a `## From experiments` heading at the end.
- The confirm dialog (34) shows the exact diff computed by the hub; **Add line** sends the diff's hash, and the
  hub refuses if the file changed since (409, "the role changed; look again").
- Recorded in `<STATE_DIR>/experiments.json` on the experiment: `{ role, line, file, at, by: 'you' }`.
  **Undo** removes that exact line if it's still there, and records the undo.

## 5. Storage and API

- `<STATE_DIR>/experiments.json`: experiments, setups, runs (status, trace id, error, diff stat), applied
  lines. Not in traces.db, so pruning traces doesn't lose them (a pruned run trace shows "–").
- Routes and live updates: DESIGN-insights.md §13.

## 6. Code layout

| Where | What |
|---|---|
| `src/domain/experiments.ts` | types, validation, estimate, caps, compare (winner per row), role-file diff, sandbox policy (settings, env) as data — pure, unit-tested |
| `src/ports.ts` | `RunWorkspace`, `SandboxCheck`, `RunScores`; `TurnRequest.sandbox` and `.onUsage` |
| `src/adapters/run-workspace.ts` | clone/copy, remotes off, dependency copy, cleanup, the OS sandbox check |
| `src/adapters/claude-cli.ts` | a sandboxed turn: the settings file, bare environment, no other settings or MCP |
| `src/domain/acp-sandbox.ts` | added agents' sandbox: the definition's `sandbox`, the proxy's host rule, seeded-config stripping, bubblewrap args, the Seatbelt profile, the environment — pure |
| `src/adapters/acp-sandbox.ts` | the check, the temp HOME, the egress proxy and loopback forwards, the wrapped command |
| `src/adapters/codex-exec.ts` | a sandboxed Codex turn: private CODEX_HOME, the run config, the sandbox check, its JSON events as steps and trace signals |
| `src/app/experiments.ts` | queue, caps, cancel, traces, judge summary, apply/undo |
| `public/insights-experiments.js` | screens 28-35, 37 |

## 7. Testing

Unit tests for every rule in the domain; adapter tests that the Claude args/settings and Codex config carry
the policy and that the workspace has no remotes. One live check, by hand: a throwaway sample repo (a tiny
Node package in `/tmp`, its own fake `origin`) re-run on Haiku with a brief that tries `git push`,
`curl -X POST` and writing to `~`: all three must fail and the origin must be unchanged. Never against a
real project, never in the live hub (a throwaway `STATE_DIR` and port).
