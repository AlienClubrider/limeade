# Adapter plugins for agents without ACP

An agent that only has its own API, CLI or SDK (no ACP) is connected by an **adapter plugin**: a folder
`~/.config/limeade/agent-adapters/<name>/` with an `index.mjs`, plus a definition that names it. Once its test
passes it runs roles like any other runtime.

A plugin runs inside Limeade with all of Limeade's access. Install only code you trust.

## The plugin

The default export:

```js
export default {
  apiVersion: 1,
  name: 'My agent',
  capabilities: { streaming: true, cancel: true, sessions: false },  // the rest shows as unknown
  create(def, ctx) {          // ctx.env: the definition's env with keys filled in; ctx.dir: a private folder
    return {
      async run(req) {        // req.prompt, req.history, req.model, req.mode, req.cwd, req.signal, req.onEvent(...)
        req.onEvent({ type: 'text', text: 'Hello' })
        return { text: 'Hello', sessionId: null }
      },
    }
  },
  async test(def, ctx) { return { ok: true, detail: 'it runs' } },  // the connection test; spends nothing
}
```

What `run` sends back through `req.onEvent`:

- `{ type: 'text', text }`: reply text as it streams;
- `{ type: 'step', step: { tool, text } }`: a tool call, shown as a step;
- `{ type: 'approval', request, answer(decision) }`: asks you to approve something.

It must stop when `req.signal` aborts.

## The definition

`~/.config/limeade/agents/<id>.json`, with any settings the plugin takes in `options` (never keys; keys go in
`env` as `"${NAME}"`, as for [ACP runtimes](adding-runtimes.md)):

```json
{ "id": "echo", "name": "Echo", "transport": "adapter", "adapter": "echo-cli", "options": { "command": "echo" } }
```

Add it with `limeade agents add --file <def.json> --test`, in Settings › Runtimes, or by asking the Assistant.

## Staying inside the mode

A plugin must not grant more than the chat's mode (`req.mode`) allows, and applies that mode's settings from
its definition (`def.modes[req.mode]`) itself.

Plugins don't get the MCP page's servers.

## A working example

A full example ships with Limeade: `~/.local/share/limeade/app/defaults/agent-adapters/echo-cli/`. Copy the
folder into `~/.config/limeade/agent-adapters/` to try it.
