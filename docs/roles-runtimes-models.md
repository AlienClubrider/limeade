# Roles, runtimes and models

A worker is a **role** + a **runtime** + a **model**, fixed for the whole job.

- **Role**: a `.md` file (the **Roles** page): who the worker is, its instructions and tools. Roles live in
  Claude Code's and Codex's own folders (`~/.claude/agents`, `~/.codex/agents`); the Roles page shows both.
- **Runtime**: the program that runs it, driven through ACP: Claude Code (`claude`), Codex (`codex`), or one
  added in Settings › Runtimes (Gemini CLI, OpenCode, any ACP agent), by its id. See
  [adding-runtimes.md](adding-runtimes.md).
- **Model**: the model inside the runtime, by the id the model picker uses: `claude:opus`,
  `codex:gpt-6.1-sol`, `local:<name>` (an Ollama model, run by Claude Code or Codex) or
  `agent:<runtime>:<model>`.

## Combos

Each role can list the runtime + model **combos** it may use, in order, each with a short "good for" note.
The first is the default. So a role can do quick jobs on a local model and hard ones on a big one.

- A worker started with no runtime or model gets its role's first combo.
- One asked for by name must be on the role's list.
- A combo that can't run now (runtime not installed, model removed, machine offline) is an error that says
  why. Limeade never quietly switches to another, and never downloads a model for a combo.
- A role with no list runs on the Assistant's runtime and model.

Limeade keeps the lists in its own state folder (`roles.json`), so one list covers a role whether it lives in
Claude Code, Codex or both.

Ask the Assistant ("run writers on the local model first, Opus for hard work"): it uses its `roles` and
`role_set` tools. Or from a terminal:

```
limeade runtimes                       each runtime and the models it can run
limeade roles [show <role>]            roles and their combos
limeade roles set <role> codex/local:llama3.1-8b --note "summaries" claude/claude:opus --note "hard work"
limeade roles add|remove|clear <role> …
```

## Runs: which combos work

Every worker run is logged on this computer (`runs.json`, the newest 2,000): role, runtime, model, start and
end, outcome (running, done, failed, escalated, stopped) and who picked the combo.

- A worker's `done` (or a failed report) sets the outcome. The Assistant can overrule it when the result
  fails its check: `limeade runs set <worker> failed`.
- To re-run a job on a bigger combo, start a new worker that **escalates** the first (`escalates` on
  `worker_start`, `--escalates` on `fleet start`). The first worker stops and its run is marked escalated.
- `limeade runs [--role r] [--runtime r] [--model m] [--outcome o]` shows which combos succeed for which
  roles.

Run `limeade roles help` for every option. Older names still work: "engine" for runtime (`limeade engines`,
`--engine`).
