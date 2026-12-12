---
name: limeade-roles
description: Pick which runtime and model each Limeade worker runs on. A worker = Role (a .md file such as Developer or Writer) + Runtime (Claude Code, Codex, Gemini CLI, OpenCode, any ACP agent) + Model (Opus, GPT, a local Ollama model). Use when the user asks which models or runtimes (older name: engines) a role may use, wants some work on local models (to be faster or cheaper) and the rest on big ones, asks to set, add or remove a role's combos, to start a worker on a particular runtime or model, to re-run a job on a bigger model, or which combos have worked ("how did the local model do?").
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Roles, Runtimes and Models

- **Role**: a .md file (the Roles page): who the worker is, its instructions and tools.
- **Runtime**: the program that runs it, by id: `claude` (Claude Code), `codex` (Codex), or an added runtime's id. Limeade drives each one through ACP.
- **Model**: the model inside the runtime, by the picker's id: `claude:opus`, `codex:gpt-6.1-sol`, `local:<name>` (a local model; Claude Code and Codex both run these through Ollama), `agent:<runtime>:<model>`.
- A **combo** is written `<runtime>/<model>`, like `codex/local:llama3.1-8b` or `claude/claude:opus`.

A worker's combo is fixed for the whole job. Each role may list the combos it may use, in order, each with a short "good for" note; the first is the default. A role with no list runs on the Assistant's own runtime and model.

## The tools

Use your tools on the `limeade` MCP server (the Assistant has them):

- `runtimes`: each runtime, whether it's ready, and every model it can run (offline ones marked).
- `roles` (optionally `role`): each role and its combos; a combo that can't run now says why.
- `role_set` with `role` and `combos`: the whole list, in order, each `{runtime, model, note}` (note: a short "good for"). To add or remove one, read the list with `roles`, change it, and set it all. `[]` clears it.

Only use runtimes and models `runtimes` lists. Never download or pull a model to make a combo work: if the model the user wants isn't there, say so (they add models on the Local models page).

No limeade tools (you're not the Assistant): the same through the command, from any folder: `{{limeade}} runtimes`, `{{limeade}} roles [show <role>]`, `{{limeade}} roles set <role> <runtime>/<model> [--note "…"]…` (`{{limeade}} roles help` for the rest). If it says Limeade isn't answering, Limeade isn't running: tell the user.

## Starting a worker on a combo

Start workers with your `worker_start` tool (on the `limeade` MCP server): `role`, `title`, `folder`, `brief`, and optionally `runtime` and `model`.

- No `runtime`/`model`: the role's first combo. Name one to pick another; it must be on the role's list.
- If the combo can't run now (machine asleep, runtime not signed in), `worker_start` fails and says why. Don't quietly switch: pick another of the role's combos on purpose, or tell the user.
- One worker, one combo. If a job needs different models (say a local model for the summary and a big one for the code), split it into separate workers.
- Only if you have no limeade tools: `fleet start <role> "<Title>" <folder> <brief-file> [--runtime <id>] [--model <id>] [--escalates <worker>]` does the same.

## Escalating

When a worker on a cheap combo finishes but its result fails your check:

1. `worker_stop` it with outcome `failed` (or skip this; escalating marks it).
2. Start the same job again with `worker_start` on a bigger combo from the role's list, with `escalates` set to the first worker. The first worker stops and its run is marked escalated.

## Which combos work

`{{limeade}} runs [--role r] [--runtime r] [--model m] [--outcome o] [--limit n]` lists recent runs (role · runtime · model, outcome, who picked it) and totals per combo. Use it before choosing, and when the user asks how a local model is doing. `{{limeade}} runs set <worker> done|failed|escalated` records your verdict. Runs stay on this computer.

Changing which combos the user's roles use is their call: suggest, then set it when they agree.
