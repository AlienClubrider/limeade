---
name: limeade-agents
description: Add, test, turn on or off, give MCP servers to and remove the runtimes (coding agents) Limeade can run besides Claude Code and Codex (Gemini CLI, OpenCode or any agent that speaks ACP, the Agent Client Protocol, or one connected through an adapter plugin). Use when the user asks to add, connect, set up, register, check, test, fix, disable, enable or remove a runtime or coding agent in Limeade, or asks which runtimes or agents Limeade has and what they can do, or wants an added agent to use MCP servers (tools such as GitHub) from the MCP page.
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Limeade's runtimes

Limeade is an agent control plane. It calls the programs that run agents **Runtimes** and drives them through ACP (a worker is a Role + a Runtime + a Model; for which role runs on which runtime and model, see the limeade-roles skill). Limeade runs Claude Code and Codex itself (built in, set up in Settings › Runtimes). Any other coding agent is added by a small JSON **definition**. Once added and working, the user picks it in the chat's model picker like any other.

You manage definitions with Limeade's command. It goes through the same checks as Settings › Runtimes, so never write the files by hand.

## The command

Run every command exactly like this. It works from any folder:

```
{{limeade}} agents help
```

If it says Limeade isn't answering, Limeade isn't running: tell the user.

```
{{limeade}} agents list                            # every agent: ready, off, not usable (with why)
{{limeade}} agents show <id>                       # what it can do; NOT SUPPORTED and unknown are spelled out
{{limeade}} agents check --file <def.json>         # check a definition, writes nothing
{{limeade}} agents add --file <def.json> --test    # add it, then run the connection test
{{limeade}} agents add --file <def.json> --replace --test   # change an existing one
{{limeade}} agents test <id> [--prompt]            # start it and ask what it supports (--prompt also sends one short message)
{{limeade}} agents enable <id>  |  disable <id>
{{limeade}} agents remove <id>                     # its file goes to Limeade's bin
{{limeade}} agents mcp <id>                        # its MCP servers, and the others on the MCP page it could use
{{limeade}} agents mcp <id> add|remove <server>... # give it servers from the MCP page, or take them away
{{limeade}} agents mcp <id> set [<server>...]      # exactly these (no names: none)
{{limeade}} agents mcp <id> check                  # connect to each of its servers and say how it went
```

`--file -` reads the definition from stdin, so a heredoc works: `--file - <<'DEF' … DEF`. Exit code 2 means the definition has errors: each is printed as `<path>: <message>` with how to fix it. Fix and run again. Exit code 1 means Limeade or the agent failed.

## Adding an agent ("add Gemini", "connect OpenCode")

1. **Look first**: `agents list`. If it's already there, show or test it instead of adding a second one.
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
5. **Check, then add with the test**: `agents check --file def.json`, then `agents add --file def.json --test`. The test starts the agent, asks it what it supports (ACP `initialize` and a new session in a scratch folder) and stops it. It spends nothing.
6. **Modes.** If the test lists the agent's own modes (`Its modes: …`), map Limeade's modes to them in `modes`. Limeade's modes are `ask` (asks before changes), `acceptEdits` (edits files without asking, asks for the rest), `auto` (doesn't ask) and `plan`. Map each to the agent mode that allows **no more** than it. If nothing fits a mode, leave it out: a chat in that mode then fails with a clear message rather than running with more access.
   - **Settings per mode.** If `agents show <id>` lists settings (`Its settings: …`, such as approval or sandbox/access), give each mode its settings too: `"ask": { "mode": "default", "config": { "approval": "manual", "sandbox": "read-only" } }`. Use only the option ids and values it lists. Every setting one mode sets must be set in every mode you map (the check says which is missing), so going back from Auto to Ask or Plan puts every restriction back. Pick for each mode the values that allow **no more** than it: Ask and Plan read-only with approval, Accept edits for workspace edits with commands still asked, Auto the broadest the user is happy with. If the agent has no value restrictive enough for a mode, leave that mode out and tell the user.
   - Then `agents add --file def.json --replace --test`.
7. **Models.** If the agent reports models (`Its models: …`) and the user wants to pick between them, add `"models": [{ "id": "<its id>", "label": "<short name>", "window": <context window in tokens> }]` (`window` from the model maker's docs, so the Playground's context bar is right before the first reply). Without `models` it runs on its own default.
8. **Tell the user plainly**: that it's added and passed the test, its name in the picker, and every line marked NOT SUPPORTED or unknown in what it can do, in everyday words (for example "it doesn't keep sessions, so Limeade tells it the conversation each turn", "photos go to it as file paths", "messages you send while it's working wait for the next turn"). Don't say it can do something the test didn't show.
9. If the test fails, read its failing step (`start`: the command or a key is missing, `initialize`: it isn't speaking ACP, likely a wrong flag), fix the definition and try again. Stop after a few tries and tell the user what's wrong.

Only run `agents test <id> --prompt` if the user wants proof it answers: it sends one short message, which the agent may charge for.

## Messages mid-turn (steering)

By default a message the user sends while an added agent is working waits and runs as the next turn. Some agents can take it into the running turn through an ACP extension. Only set this up from evidence: the agent's docs (or the user) must name its steering extension. Never guess one.

1. **The standard extension** (the one Limeade's own Claude and Codex adapters speak: the method `_session/steering`, advertised as `_meta.steering.supported` in `initialize`): add `"capabilities": { "steering": true }`.
2. **Anything else**: write a `steering` block from its docs:
   ```json
   "steering": {
     "initializeMeta": { "<what the client sends in initialize _meta, if its docs ask>": {} },
     "require": [ { "path": "_meta.<where it advertises it>", "equals": true }, { "path": "_meta.<version path>", "min": 1, "max": 2 } ],
     "enable": { "method": "<opt-in method, if any>", "params": { "sessionId": "$session" }, "require": [ { "path": "<in its answer>", "equals": true } ] },
     "turnState": { "method": "<turn query, if any>", "params": { "sessionId": "$session" }, "require": [ { "path": "state", "equals": "running" } ], "turnId": "turnId" },
     "request": { "method": "<its steer method>", "params": { "sessionId": "$session", "prompt": "$prompt", "inputId": "$input" } },
     "response": { "state": "<path to its word in the answer>", "inputId": "<path to its own id, if any>", "map": { "<word>": "delivered", "<word>": "queued", "<word>": "rejected" } },
     "updates": { "method": "<its notification>", "inputId": "<path>", "turnId": "<path, optional>", "state": "<path>", "map": { "<word>": "delivered", "<word>": "returned" } }
   }
   ```
   Leave out `initializeMeta`, `enable`, `turnState` and `updates` when its docs don't have them. States: `delivered` (in the turn), `accepted`/`queued` (received, not final: needs `updates`), `rejected`/`returned` (Limeade keeps it and runs it next). Placeholders, as whole values only: `$session`, `$prompt`, `$input` (Limeade's id for the message), `$turn` (from `turnState.turnId`). No keys anywhere in it.

   **Connection-scoped extensions** (a namespaced key such as `com.example.engine/steering`, a connection id from `initialize`, several input ids per notice, input the agent keeps past the turn):
   - Paths: a value starting with `/` is a JSON Pointer, so keys with dots or slashes work: `"/agentCapabilities/_meta/com.example.engine~1steering/version"` (`~1` is a `/`, `~0` a `~`).
   - `clientCapabilitiesMeta`: merged into initialize's `clientCapabilities._meta` (where such extensions take the opt-in); `initializeMeta` is the top-level `_meta`.
   - `connection`: path in the initialize answer to this connection's id; use it as `$connection`. `$request` is a fresh id per request; `$agentInput` the agent's id for a message (from `response.inputId`), sent back in the JSON type the agent gave it (a number stays a number).
   - `response.turnId`: path to the turn it took it into. `updates.inputIds`: a path to a list of ids (instead of `inputId`); `updates.when`: conditions that pick its notices out of a shared method such as `session/update` (paths into `params`). Update maps may use any state.
   - Two more states: `carried` (the agent keeps it for its next turn; needs `turnState.waiting`: `{"list": "<path to the list it keeps>", "inputId": "<path to each one's id>"}`) and `deferred` (it won't deliver it and holds it until returned; needs `return`: `{"method": …, "params": {… "inputId": "$agentInput"}, "returned": "<path to the ids it confirms>"}`).
   Limeade only runs a message again once it's its own: handed back, or let go when the agent stopped cleanly. If the agent stops unexpectedly while holding one, it's **held** (shown under "Takes messages mid-turn") until that chat's next turn asks the agent whether it still keeps it.
3. `agents check --file def.json` (each error says how to fix it), then `agents add --file def.json --replace --test`. The test's `steering` step negotiates without spending anything.
4. Tell the user what `agents show <id>` says under "Takes messages mid-turn": **Negotiated** (messages go into the running turn), **Set up, not negotiated yet** (run the test), **doesn't offer it** (with what was missing, such as a version), **negotiation failed**, or **the block can't be used** (it fails its checks: fix what it names). With no block, it says when the agent advertises an extension nobody set up. In those cases messages wait for the next turn; nothing is lost.

If the agent's protocol needs more than this (code, signatures, its own transport), it needs an adapter plugin (below), which handles messages mid-turn itself.

## Agents without ACP

An agent that only has its own API, CLI or SDK needs an **adapter plugin**: a folder `agent-adapters/<name>/index.mjs` in Limeade's config folder (next to `limeade.env`) whose code turns Limeade's turns into the agent's calls. The definition then says `"transport": "adapter", "adapter": "<name>"` (and `options` for the plugin, never keys) instead of `command` and `args`. Limeade ships an example, `defaults/agent-adapters/echo-cli/`, in its app folder; its README explains the plugin interface.

A plugin runs inside Limeade with all its access. Only install one the user asked for and whose source they trust; say so when you do. If you write one for them, tell them it's code you wrote and that they should read it.

## MCP servers ("give Gemini my GitHub tools")

An added ACP agent can use the MCP servers on Limeade's MCP page (the ones Claude Code and Codex share), picked by name. The servers and their keys stay on the MCP page; the agent's definition only lists names (`"mcpServers": ["github"]`), so never copy a server's command, URL or key into a definition.

1. `agents mcp <id>` shows which servers it has and which others it could take, each with a state: `ready`, `not known yet` (run `agents test <id>` so Limeade learns which kinds of server the agent takes), `NOT SUPPORTED` (the agent can't take that kind of server, such as HTTP or SSE, or the server gets its headers from a command), `NEEDS A KEY` (the user saves it on the MCP page; never ask for it in chat), `GONE` (no longer on the MCP page) or `FAILED` (the last check couldn't connect).
2. `agents mcp <id> add <server>`, then `agents mcp <id> check`. Tell the user plainly about every server that isn't ready and what to do. A chat turn on that agent stops with the same message until it's fixed or the server is taken away; Limeade never drops a server quietly.
3. A server that isn't on the MCP page yet is added there first (by the user, or by you only if they asked).
4. These servers are added to the agent's own MCP setup (its own config file still counts). If both have a server with the same name, the agent decides which wins, so tell the user to keep only one. Tool approvals don't change: the agent's MCP tools ask through the same approval cards, by the chat's mode.
5. Built-in Claude Code and Codex get their MCP servers from the MCP page directly; plugin agents don't take them.

## Experiments ("re-run this job on Gemini")

Insights › Experiments can re-run a finished worker job on an added ACP agent, but only inside Limeade's own OS sandbox (bubblewrap on Linux, Seatbelt on macOS): no network except the model hosts named, writes only in a throwaway copy, a temporary home, no MCP servers, no keys but its own. Until the definition says what the agent needs in there, Experiments lists it as "no sandbox" and won't run it. Add a `sandbox`:

```json
"sandbox": { "hosts": ["<model API host>", "<sign-in host>"], "home": [".gemini/settings.json", ".gemini/oauth_creds.json"] }
```

- `hosts`: the hosts its **model** is reached on, as `host`, `host:port` or `*.example.org`. Find them in the agent's own config (a provider's base URL, such as an Ollama `http://<machine>:11434/v1` → `"<machine>:11434"`) or docs. Nothing else: not GitHub, not package registries.
- `home`: only the sign-in and model-config files it needs, relative to the home folder. MCP servers and hooks in JSON files are taken out on the way in; other tools' keys (`.ssh`, all of `.config`, `.codex/auth.json`…) are refused by the check.
- `scratch` (only if needed): folders under home the agent writes whatever HOME says, such as Tirion's `".local/share/Tirion"` (you see `Read-only file system` on that path in its errors). Each gets an empty throwaway folder at that path; nothing of the real folder goes in or comes back. Linux only: on macOS such a run stops with a message.
- Then `agents add --file … --replace --test`. Tell the user the agent can now be picked in Experiments, and which hosts it may reach. Adapter (plugin) agents can't be sandboxed.

## Changing, turning off, removing

- Change: `agents show <id> --json` gives the current definition (`definition`); edit it and `agents add --file … --replace --test`.
- Turn off (keeps it, out of the picker): `agents disable <id>`; back on: `agents enable <id>`.
- Remove: **ask the user first** unless they just asked for exactly that. `agents remove <id>` moves the file to Limeade's bin, so it can be got back.
- Built-in Claude Code and Codex can't be changed here: send the user to Settings › Runtimes.
