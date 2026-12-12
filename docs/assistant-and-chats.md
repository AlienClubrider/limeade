# The Assistant and chats

## The Assistant

The **Assistant** page is one long-running conversation. You tell it what you want; it does small things
itself and hands every job you'd want to follow to a [worker](workers.md). It says a job has started only
once the worker really started, and it tells you when workers finish, get stuck or need you.

The Assistant is a role like any other (`~/.claude/agents/assistant.md` and `~/.codex/agents/assistant.toml`
on a new install). Pick its model with the chip under the message box: a Claude or Codex model, a model of
an added runtime, or a local model that can use tools. It learns how you like things done, with your OK.

Its runtime's own subagents (helpers inside one turn, which the Workers page can't show) are switched off for
the Assistant; workers and chats keep theirs. When its context is nearly full, it writes a handoff and a
fresh session takes over by itself ("Context nearly full: a fresh session took over").

## Chats

Chats are your own conversations with any model, each in a folder you pick. They are not workers: the
Assistant doesn't follow them, and they don't get Limeade's control-plane tools.

## Things every conversation has

- **Modes** (the shield chip, "When to ask you"): *Ask before running*, *Auto-accept edits*, *Auto* or
  *Plan only*. Local models that can use tools also offer *Just chat*: answers only, no files or commands.
- **Approvals** show as cards in the thread and in notifications, so you can answer from your lock screen.
- **Messages while it works**: on runtimes that support it, a message you send mid-turn reaches the running
  turn; otherwise it runs as the next turn. Never twice.
- **Long threads** open on the latest 40 messages. **Show earlier messages** at the top loads 40 more each
  tap, keeping your place.
- **Photos and files**: attach them to a message; runtimes that can't take images get a file path instead.

## Notifications

Settings › Notifications turns on Web Push for this browser (and your phone, see [phone.md](phone.md)). You
pick what you hear about: work done, a worker needs you, a command needs approval. Workers' own chats stay
quiet unless `WORKERS_NOTIFY=1` (see [settings.md](settings.md)); their news goes to the Assistant.
