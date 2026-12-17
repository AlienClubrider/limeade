# Limeade

Limeade is an agent control plane that runs on your own computer and opens in your browser. It drives
coding-agent **runtimes** (Claude Code, Codex, Gemini CLI, OpenCode, or any agent that speaks ACP, the
Agent Client Protocol) and local models in [Ollama](https://ollama.com).

You talk to one **Assistant**. Send several asks in one message and each goes at once to the worker on it or a new one; the Assistant answers questions and decisions itself. A worker is
a **role** (a `.md` file: who it is and how it works) + a **runtime** + a **model**. A worker finishes with
proof (the checks it ran, files, what it didn't check) that Limeade checks before the Assistant tells you. **Monitors** run jobs on a schedule or when something changes.

Limeade runs as a small background service on macOS or Linux at `http://localhost:8797`, and installs as an
app from the browser. Nothing in it phones home.

## Install

You need **Node.js 24 or newer** (`node -v` to check). Then, in a terminal:

```
npx -y github:<owner>/limeade
```

This copies Limeade to `~/.local/share/limeade/app`, makes its settings folder `~/.config/limeade/`, starts it
as a service that comes back after a restart (launchd on macOS, `systemd --user` on Linux) and opens the page.
Run the same command again to update; your chats and settings stay. The bottom of Settings shows which version runs.

To install it as an app: in Chrome, the install icon in the address bar; in Safari, File › Add to Dock.

## First run

Open **Settings** (the gear):

1. **Runtimes**: Claude Code and Codex show here once installed, green when ready. **Add a runtime**
   installs a missing one, or adds another such as Gemini CLI. Each runtime signs in on its own page, with a
   link (your subscription) or an API key. Limeade never copies their sign-ins.
2. **Assistant**: its runtime and model, and the small model that routes your messages to their jobs (any
   runtime; by default the Assistant's runtime on its fastest model).
3. **Notifications**: turn them on for this browser.

Then say hello on the **Assistant** page. A new install gets a default Assistant role in Claude Code and
Codex (unless you already have one), and a **designer** role for UI work (with Anthropic's `frontend-design`
skill; it also uses [impeccable](https://impeccable.style) when installed). Pick the Assistant's model with the
chip under the message box.

Optional: add MCP servers on the **MCP** page, local models on the **Local models** page, and a Slack
channel that mirrors the Assistant chat under Settings › Slack bridge (see the guide). For the speaker
button under replies to play as normal media audio (Bluetooth, the car), run `limeade voice`: it installs
[Kokoro](https://huggingface.co/hexgrad/Kokoro-82M), a smooth offline voice (about 500 MB on disk and 600 MB of
memory while it reads; needs `python3` and `ffmpeg`). On a small computer, `limeade voice piper` installs the
lighter [Piper](https://github.com/OHF-Voice/piper1-gpl) instead (about 100 MB). Without either, the browser's
own voice reads.

## Learn more

The [guide](docs/guide.md) covers the rest on one page: workers, monitors, roles, runtimes and models,
your phone, settings, and what's under the hood. Each command has its own help (`limeade roles help`).
To check a change to the Assistant's instructions or to Limeade itself, `limeade evals run` scores a fixed task
set across models, with and without the Assistant (Insights › Evals). Each routing miss (a message that went
to the wrong place) is tagged on Insights › Routing and kept as a private case; `limeade evals routing` replays them.

## License

MIT (LICENSE). The bundled fonts, Inter Tight and IBM Plex Mono, are under the SIL Open Font License 1.1
(public/fonts/OFL.txt).
