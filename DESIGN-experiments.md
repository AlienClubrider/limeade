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

**Codex and other engines** (ACP agents): not in this build. Codex runs through its ACP adapter, which doesn't
take the sandbox settings per turn the way the CLI does, so its models aren't offered and a request naming
one is refused ("Experiments only run on Claude Code…"). A later row can add Codex's own workspace-write
sandbox with network off. Local models through Claude Code
(the `local` engine) use the Claude path above.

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
| `src/app/experiments.ts` | queue, caps, cancel, traces, judge summary, apply/undo |
| `public/insights-experiments.js` | screens 28-35, 37 |

## 7. Testing

Unit tests for every rule in the domain; adapter tests that the Claude args/settings and Codex config carry
the policy and that the workspace has no remotes. One live check, by hand: a throwaway sample repo (a tiny
Node package in `/tmp`, its own fake `origin`) re-run on Haiku with a brief that tries `git push`,
`curl -X POST` and writing to `~`: all three must fail and the origin must be unchanged. Never against a
real project, never in the live hub (a throwaway `STATE_DIR` and port).
