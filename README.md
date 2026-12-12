# Limeade

Limeade is an agent control plane that runs on your own computer and opens in your browser. It drives
coding-agent **runtimes** (Claude Code, Codex, Gemini CLI, OpenCode, or any agent that speaks ACP, the
Agent Client Protocol) and local models in [Ollama](https://ollama.com).

You talk to one **Assistant**. It does small things itself and hands bigger jobs to **workers**. A worker is
a **role** (a `.md` file: who it is and how it works) + a **runtime** + a **model**. Workers report back,
and the Assistant tells you what happened. **Monitors** run jobs on a schedule or when something changes.

Limeade runs as a small background service on macOS or Linux at `http://localhost:8797`, and installs as an
app from the browser. Nothing in it phones home.

## Install

You need **Node.js 24 or newer** (`node -v` to check). Then, in a terminal:

```
npx -y github:<owner>/limeade
```

This copies Limeade to `~/.local/share/limeade/app`, makes its settings folder `~/.config/limeade/`, starts it
as a service that comes back after a restart (launchd on macOS, `systemd --user` on Linux) and opens the page.
Run the same command again to update; your chats and settings stay.

To install it as an app: in Chrome, the install icon in the address bar; in Safari, File › Add to Dock.

## First run

Open **Settings** (the gear):

1. **Runtimes**: Claude Code and Codex show here once installed, green when ready. **Add a runtime**
   installs a missing one, or adds another such as Gemini CLI. Each runtime signs in on its own page, with a
   link (your subscription) or an API key. Limeade never copies their sign-ins.
2. **Notifications**: turn them on for this browser.

Then say hello on the **Assistant** page. A new install gets a default Assistant role in Claude Code and
Codex (unless you already have one). Pick its model with the chip under the message box.

Optional: add MCP servers on the **MCP** page, and local models on the **Local models** page.

## Learn more

Each topic has one short page:

- [The Assistant and chats](docs/assistant-and-chats.md)
- [Workers](docs/workers.md)
- [Roles, runtimes and models](docs/roles-runtimes-models.md)
- [Limeade's own tools for agents (the control-plane MCP)](docs/control-plane-mcp.md)
- [Monitors](docs/monitors.md)
- [Adding a runtime through ACP](docs/adding-runtimes.md)
- [Adapter plugins for agents without ACP](docs/adapter-plugins.md)
- [MCP servers for runtimes](docs/mcp-servers.md)
- [Local models](docs/local-models.md)
- [Playground](docs/playground.md)
- [Insights](docs/insights.md)
- [Claude sign-in](docs/claude-sign-in.md)
- [Use it from your phone](docs/phone.md)
- [Commands, settings and files](docs/settings.md)
- [Developing Limeade](docs/develop.md)

## License

MIT (LICENSE). The bundled fonts, Inter Tight and IBM Plex Mono, are under the SIL Open Font License 1.1
(public/fonts/OFL.txt).
