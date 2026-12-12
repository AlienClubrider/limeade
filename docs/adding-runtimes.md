# Adding a runtime through ACP

Besides Claude Code and Codex, Limeade can run any coding agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP), such as Gemini CLI or OpenCode. Each one is
a small JSON file, `~/.config/limeade/agents/<id>.json`. No rebuild, no restart: once it's there and its
test passes, it shows in the model picker and can run roles. (Agents without ACP: see
[adapter-plugins.md](adapter-plugins.md).)

## Three ways to add one

- **Ask the Assistant**: "add Gemini CLI as a runtime". It finds the agent's ACP command, writes the
  definition, checks and tests it (its `runtimes` and `runtime_set` tools, guided by the `limeade-agents`
  skill) and tells you what the agent can't do.
- **Settings › Runtimes › Add a runtime**: a form (or the raw JSON) with the same checks and test.
- **The command**: `limeade agents add --file <def.json> --test`. See `limeade agents help`.

A definition with errors isn't written: each error says `<field>: <what to do>`.

## A definition

```json
{ "id": "opencode", "name": "OpenCode", "transport": "acp", "command": "opencode", "args": ["acp"] }
```

`command` is a program on the `PATH` (or a full path) and `args` the flags that start its ACP mode. Optional:

| Field | |
|---|---|
| `enabled` | `false` keeps it listed but out of the picker |
| `cwd` | `"chat"` (default, the chat's folder) or a fixed folder under your home |
| `env` | Extra environment: `"${NAME}"` key references or harmless literals |
| `models` | `[{ "id", "label", "hint", "window" }]`; none means its own default |
| `modes` | Limeade's modes (`ask`, `acceptEdits`, `auto`, `plan`) to the agent's own (below) |
| `mcpServers` | Servers from the MCP page it gets (see [mcp-servers.md](mcp-servers.md)) |
| `instructions` | How the role's instructions reach it: `"prompt"` (default), `"session"` or `"none"` |
| `capabilities` | `{ "images": false }` turns photos off; `{ "steering": true }` for the standard steering extension |

## The connection test

`limeade agents test <id>` (or **Test** on its page) starts the agent, asks what it supports, opens a
session in a scratch folder and stops it. It spends nothing unless you add `--prompt`. What's missing is
marked, and Limeade works around it: an agent without sessions is told the conversation each turn, photos go
by file path, and a mode the definition doesn't map fails with a clear message instead of running with more
access.

## Modes and their settings

Map each mode to the agent's own mode id: `"modes": { "ask": "default", "auto": "autoEdit" }`. If the agent
keeps approval or sandbox as separate settings, give each mode all of them:
`"ask": { "mode": "default", "config": { "approval": "manual", "sandbox": "read-only" } }`. Limeade sets them at
the start of every turn. A setting one mode sets must be set in every mode, and any value the agent refuses
stops the turn. Limeade never picks a different value for you.

## Keys

A definition never holds a key. It names one, `"GEMINI_API_KEY": "${GEMINI_API_KEY}"`, and Limeade fills it in
when the agent starts, from its key store or `~/.config/limeade/limeade.env` (then `limeade restart`). A key
written into a definition is refused. An agent with its own login needs no `env`.

## Messages mid-turn

By default, a message you send while the agent works runs as its next turn. An agent that supports the
standard `_session/steering` extension takes it into the running turn with `"capabilities": { "steering": true }`.
Other steering protocols can be described in a `steering` block; the `limeade-agents` skill has the format.
Steering is used only after it's negotiated on that connection, and a message is never sent twice.

## Managing them

```
limeade agents list | show <id>
limeade agents enable <id> | disable <id> | remove <id>
```
