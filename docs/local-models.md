# Local models

Limeade can run models from [Ollama](https://ollama.com) on your own machine, for chats, workers and the
Assistant.

## Setting up

Limeade looks for Ollama at `http://localhost:11434`. If it runs elsewhere, change the address on the
**Local models** page (or `OLLAMA_URL` in `limeade.env`). That page also lists what's installed, adds models
from the Ollama library and removes them.

## Models that use tools

A model counts as able to use tools only when Ollama lists `tools` among its capabilities. Those run inside
Claude Code or Codex pointed at Ollama, so they can read and change files in the chat's folder, just like the
big models. In a combo, that's `claude/local:<name>` or `codex/local:<name>` (see
[roles-runtimes-models.md](roles-runtimes-models.md)).

Claude Code sends long prompts: give Ollama a context of at least 32k tokens (`OLLAMA_CONTEXT_LENGTH=32768`
where Ollama runs) if your machine doesn't already.

On Codex, a model whose context can't hold Codex's full start-up starts lean: no skill list, MCP servers,
web search or subagents, but your AGENTS.md instructions stay. A turn that can't fit even then is stopped
before it's sent, with what took the room.

## Just chat

Models without tools only chat. Any local model's conversation can also be set to **Just chat** (the shield
chip, "When to ask you"): answers only, no files, commands or agent start-up. That suits small models.

## Good to know

- Limeade never downloads a model on its own, for example to fill a role's combo. You add models on the
  Local models page.
- Removing a model takes it out of the model picker; conversations that used it will need another model.
