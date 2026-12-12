# MCP servers for runtimes

MCP servers give agents extra tools, such as GitHub or a database. In Limeade you set each server and its key
up once, on the **MCP** page, and the runtimes share them.

## The MCP page

- Add a server with its command (a local, stdio server) or its URL (HTTP or SSE).
- Keys a server needs are kept in the macOS Keychain (on Linux, a private file) and are filled in only when a
  runtime starts. They are never written into Claude Code's or Codex's own config.
- Claude Code and Codex get the servers from this page.

Limeade's own `limeade` server, which the Assistant and workers get, is separate and always there (see
[control-plane-mcp.md](control-plane-mcp.md)).

## Added runtimes

A runtime added through ACP (see [adding-runtimes.md](adding-runtimes.md)) can use servers from the MCP page
too. Pick them on its page in Settings › Runtimes, ask the Assistant ("give Gemini the GitHub server"), or:

```
limeade agents mcp <id>                          its servers, and the others it could use
limeade agents mcp <id> add|remove <server>...
limeade agents mcp <id> set [<server>...]        exactly these (no names: none)
limeade agents mcp <id> check                    connect to each and say how it went
```

The definition only names them, `"mcpServers": ["github"]`. Commands, URLs and keys stay on the MCP page.
Every new, resumed or reopened session gets them.

## What can stop a turn

Nothing is dropped quietly. The turn stops with a message saying what to fix when a server:

- is HTTP or SSE and the agent didn't say it takes those (its connection test tells you);
- needs a key that isn't saved;
- gets its headers from a command (`headersHelper`);
- is no longer on the MCP page.

## Good to know

- The servers are added to the agent's own MCP setup, which keeps working. If both have one with the same
  name, the agent decides which wins, so keep one.
- Tool approvals don't change: MCP tools ask through the same approval cards, by the chat's mode.
- Adapter plugins don't take MCP servers.
- In the [Playground](playground.md), you turn servers on and off for one test without changing anything here.
