# Experiments ("re-run this job on Gemini")

Insights › Experiments can re-run a finished worker job on an added ACP agent, but only inside Limeade's own OS sandbox (bubblewrap on Linux, Seatbelt on macOS): no network except the model hosts named, writes only in a throwaway copy, a temporary home, no MCP servers, no keys but its own. Until the definition says what the agent needs in there, Experiments lists it as "no sandbox" and won't run it. Add a `sandbox`:

```json
"sandbox": { "hosts": ["<model API host>", "<sign-in host>"], "home": [".gemini/settings.json", ".gemini/oauth_creds.json"] }
```

- `hosts`: the hosts its **model** is reached on, as `host`, `host:port` or `*.example.org`. Find them in the agent's own config (a provider's base URL, such as an Ollama `http://<machine>:11434/v1` → `"<machine>:11434"`) or docs. Nothing else: not GitHub, not package registries.
- `home`: only the sign-in and model-config files it needs, relative to the home folder. MCP servers and hooks in JSON files are taken out on the way in; other tools' keys (`.ssh`, all of `.config`, `.codex/auth.json`…) are refused by the check.
- `scratch` (only if needed): folders under home the agent writes whatever HOME says, such as Tirion's `".local/share/Tirion"` (you see `Read-only file system` on that path in its errors). Each gets an empty throwaway folder at that path; nothing of the real folder goes in or comes back. Linux only: on macOS such a run stops with a message.
- Then `runtime_set` `replace` with the definition. Tell the user the agent can now be picked in Experiments, and which hosts it may reach. Adapter (plugin) agents can't be sandboxed.
