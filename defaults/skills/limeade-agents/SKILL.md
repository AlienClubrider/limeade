---
name: limeade-agents
description: Add, test, turn on or off, give MCP servers to and remove the runtimes (coding agents) Limeade runs besides Claude Code and Codex, such as Gemini CLI, OpenCode or any agent that speaks ACP. Use when the user asks to add, connect, check, fix, enable, disable or remove a runtime, which runtimes Limeade has, or to give one MCP servers.
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Limeade's runtimes

Limeade is an agent control plane. It calls the programs that run agents **Runtimes** and drives them through ACP (a worker is a Role + a Runtime + a Model; for which role runs on which runtime and model, see the limeade-roles skill). Limeade runs Claude Code and Codex itself (built in, set up in Settings › Runtimes). Any other coding agent is added by a small JSON **definition**. Once added and working, the user picks it in the chat's model picker like any other.

You manage definitions with your tools on the `limeade` MCP server (the Assistant has them). They go through the same checks as Settings › Runtimes, so never write the files by hand.

- `runtimes`: every runtime and its models, then added ones that are off or not usable (with why). With `runtime`: what it can do (NOT SUPPORTED and unknown spelled out) and its current definition.
- `runtime_set`, `action`:
  - `add` with `definition` (the JSON object): checks it, adds it, then runs the connection test. Errors come back as `<path>: <message>` with how to fix them; nothing is written.
  - `replace` with `definition` (and `runtime`, or the definition's `id`): changes an existing one, then tests it.
  - `test` with `runtime`: starts it and asks what it supports.
  - `enable` / `disable` with `runtime`.

Only with the command (and for agents without the tools; it works from any folder, `{{limeade}} agents help` for all of it):

```
{{limeade}} agents check --file <def.json>         # check a definition, writes nothing
{{limeade}} agents test <id> --prompt              # the test, plus one short message
{{limeade}} agents remove <id>                     # its file goes to Limeade's bin
{{limeade}} agents mcp <id> [add|remove|set <server>...|check]   # its MCP servers from the MCP page
```

`--file -` reads the definition from stdin. The command also does everything the tools do (`agents list|show|add --file … [--replace] --test|test|enable|disable`). If it says Limeade isn't answering, Limeade isn't running: tell the user.

## Adding an agent ("add Gemini", "connect OpenCode")

1. **Look first**: `runtimes`. If it's already there, show or test it instead of adding a second one.
2. **Find how it speaks ACP.** Check it's installed (`command -v <name>`) and read its `--help` or docs for an ACP mode (often a flag such as `--acp` or a subcommand such as `acp`). Don't guess: if it has no ACP mode, see "Agents without ACP" below. If it isn't installed, tell the user how to install it, or install it if they asked you to. Limeade can't run it until it's on the PATH.
3. **Write the definition.** Smallest that works:
   ```json
   { "id": "gemini", "name": "Gemini CLI", "transport": "acp", "command": "gemini", "args": ["--acp"] }
   ```
   - `id`: lowercase letters, digits and dashes. Not `claude`, `codex`, `local`, `assistant` or `agent`.
   - `name`: what the picker shows.
   - `command`: the program (on the PATH, or a full path); `args`: its ACP flags.
   - Optional: `cwd` (`"chat"`, the default, works in the chat's folder), `env`, `models`, `modes`, `instructions`, `sessionMeta`, `config`, `effortConfig`, `capabilities`, `sandbox` (for Experiments, below). Leave them out until the test shows they're needed.
4. **Keys and other secrets never go in the definition, and never in the chat.** If the agent needs a key, the definition only names it: `"env": { "GEMINI_API_KEY": "${GEMINI_API_KEY}" }`. Ask the user to save the key themselves: a `GEMINI_API_KEY=…` line in Limeade's `limeade.env` (then `{{limeade}} restart`), or Limeade's key store where Settings offers it. A variable already set in the environment Limeade started with works too. Don't ask them to paste it to you; if they do anyway, don't repeat it or write it anywhere. An agent that keeps its own sign-in (its own login command) needs no `env` at all.
5. **Add it**: `runtime_set` `add` with the definition checks it, adds it and tests it. The test starts the agent, asks it what it supports (ACP `initialize` and a new session in a scratch folder) and stops it. It spends nothing.
6. **Modes.** If the test lists the agent's own modes (`Its modes: …`), map Limeade's modes to them in `modes`. Limeade's modes are `ask` (asks before changes), `acceptEdits` (edits files without asking, asks for the rest), `auto` (doesn't ask) and `plan`. Map each to the agent mode that allows **no more** than it. If nothing fits a mode, leave it out: a chat in that mode then fails with a clear message rather than running with more access.
   - **Settings per mode.** If `runtimes` with its id lists settings (`Its settings: …`, such as approval or sandbox/access), give each mode its settings too: `"ask": { "mode": "default", "config": { "approval": "manual", "sandbox": "read-only" } }`. Use only the option ids and values it lists. Every setting one mode sets must be set in every mode you map (the check says which is missing), so going back from Auto to Ask or Plan puts every restriction back. Pick for each mode the values that allow **no more** than it: Ask and Plan read-only with approval, Accept edits for workspace edits with commands still asked, Auto the broadest the user is happy with. If the agent has no value restrictive enough for a mode, leave that mode out and tell the user.
   - Then `runtime_set` `replace` with the whole definition.
7. **Models.** If the agent reports models (`Its models: …`) and the user wants to pick between them, add `"models": [{ "id": "<its id>", "label": "<short name>", "window": <context window in tokens> }]` (`window` from the model maker's docs, so the Playground's context bar is right before the first reply). Without `models` it runs on its own default.
8. **Lean tools.** Every turn gets only the tools its role needs (the role's `tools:` line; with none, a lean set and no MCP servers but Limeade's). Fill in the definition's `leanTools` hook so the runtime can switch off what a role doesn't use (see "Lean tools" below). Gemini CLI and OpenCode already get Limeade's presets.
9. **Tell the user plainly**: that it's added and passed the test, its name in the picker, and every line marked NOT SUPPORTED or unknown in what it can do, in everyday words (for example "it doesn't keep sessions, so Limeade tells it the conversation each turn", "photos go to it as file paths", "messages you send while it's working wait for the next turn"). Don't say it can do something the test didn't show.
10. If the test fails, read its failing step (`start`: the command or a key is missing, `initialize`: it isn't speaking ACP, likely a wrong flag), fix the definition and try again. Stop after a few tries and tell the user what's wrong.

Only run `{{limeade}} agents test <id> --prompt` if the user wants proof it answers: it sends one short message, which the agent may charge for.

## Lean tools (`leanTools`)

Limeade always cuts what it hands a runtime (its own tools, the picked MCP servers) to the turn's role. A runtime's built-ins and the MCP servers in its own config can only be cut through a switch of its own, which the definition's `leanTools` block names (Gemini CLI and OpenCode get Limeade's presets). When you add a runtime, fill it in from its docs: `{{limeade}} agents help lean` shows how. With no switch, Limeade runs it in its `modes.ask` mode and refuses calls outside the role, but its prompt still lists all its tools and the MCP servers in its own config aren't cut: tell the user so.

## Messages mid-turn (steering)

By default a message sent while an added agent works waits for the next turn. Set up steering only when the agent's docs (or the user) name its steering extension; never guess one. The standard extension (`_session/steering`): add `"capabilities": { "steering": true }`. Anything else: `{{limeade}} agents help steering` explains the `steering` block, then `runtime_set` `replace`.

## Agents without ACP

An agent that only has its own API, CLI or SDK needs an **adapter plugin**: a folder `agent-adapters/<name>/index.mjs` in Limeade's config folder (next to `limeade.env`) whose code turns Limeade's turns into the agent's calls. The definition then says `"transport": "adapter", "adapter": "<name>"` (and `options` for the plugin, never keys) instead of `command` and `args`. Limeade ships an example, `defaults/agent-adapters/echo-cli/`, in its app folder, and the comment at the top of its `index.mjs` explains the plugin interface.

A plugin runs inside Limeade with all its access. Only install one the user asked for and whose source they trust; say so when you do. If you write one for them, tell them it's code you wrote and that they should read it.

## MCP servers ("give Gemini my GitHub tools")

An added ACP agent can use the MCP servers on Limeade's MCP page (the ones Claude Code and Codex share), picked by name. The servers and their keys stay on the MCP page; the agent's definition only lists names (`"mcpServers": ["github"]`), so never copy a server's command, URL or key into a definition.

1. `{{limeade}} agents mcp <id>` shows which servers it has and which others it could take, each with a state: `ready`, `not known yet` (test it with `runtime_set` so Limeade learns which kinds of server the agent takes), `NOT SUPPORTED` (the agent can't take that kind of server, such as HTTP or SSE, or the server gets its headers from a command), `NEEDS A KEY` (the user saves it on the MCP page; never ask for it in chat), `GONE` (no longer on the MCP page) or `FAILED` (the last check couldn't connect).
2. Give it only the servers its jobs need: every server's tools cost context on every turn and give a model more to call wrongly.
3. `{{limeade}} agents mcp <id> add <server>`, then `{{limeade}} agents mcp <id> check`. Tell the user plainly about every server that isn't ready and what to do. A chat turn on that agent stops with the same message until it's fixed or the server is taken away; Limeade never drops a server quietly.
4. A server that isn't on the MCP page yet is added there first (by the user, or by you only if they asked).
5. These servers are added to the agent's own MCP setup (its own config file still counts). If both have a server with the same name, the agent decides which wins, so tell the user to keep only one. Tool approvals don't change: the agent's MCP tools ask through the same approval cards, by the chat's mode.
6. Built-in Claude Code and Codex get their MCP servers from the MCP page directly; plugin agents don't take them.

## Experiments ("re-run this job on Gemini")

Insights › Experiments re-runs a finished job on an added ACP agent only inside Limeade's OS sandbox, so the definition needs a `sandbox` block (the hosts its model is reached on, the sign-in files it needs). `{{limeade}} agents help sandbox` explains it.

## Changing, turning off, removing

- Change: `runtimes` with its id gives the current definition; edit it and `runtime_set` `replace` with the whole of it.
- Turn off (keeps it, out of the picker): `runtime_set` `disable`; back on: `enable`.
- Remove: **ask the user first** unless they just asked for exactly that. `{{limeade}} agents remove <id>` (command only) moves the file to Limeade's bin, so it can be got back.
- Built-in Claude Code and Codex can't be changed here: send the user to Settings › Runtimes.
