# Claude sign-in

Everything that runs Claude Code as you (the Assistant, chats, workers, monitors) shares one sign-in. When it
stops working, because the CLI can't refresh it, they all stop with it. Limeade watches for that so you find
out once, early.

## How Limeade watches it

- It checks the sign-in every 6 hours with a one-word call (`CLAUDE_CHECK_MS`; `0` turns it off).
- It notices at once when a chat or monitor fails on it.
- Workers and scripts can report one: `limeade claude-sign-in failed "<what>"`.

Then you get **one** notification, "Claude needs you to sign in again". Tapping it opens Claude Code's page in
Settings › Runtimes: sign in with the link, paste the code back, and you're done. Afterwards, monitor runs
that failed on it run again, and the Assistant is told, so it can pick up workers that stopped.

Settings › Runtimes shows Claude Code red, with what's wrong, until it's fixed.

## The background token (for monitors)

Monitors can run on a **background token**: a one-year token from `claude setup-token`, set up or renewed on
Claude Code's page with one sign-in. With it, a scheduled run doesn't depend on your sign-in at all.

- It only reaches the model (no Remote Control, no connectors), so chats and workers keep using the
  sign-in.
- It lives in one private file, `~/.config/limeade/claude-token.env` (`CLAUDE_CODE_OAUTH_TOKEN=…`), which
  other apps on this computer can load too, for example as a systemd `EnvironmentFile`. Change the path with
  `CLAUDE_TOKEN_FILE`.
- Limeade reminds you a month before it runs out.

## Commands

```
limeade claude-sign-in                     what Limeade last saw
limeade claude-sign-in check               check the sign-in and the token now
limeade claude-sign-in failed "<what>" [--token]   something failed on it (--token: on the background token)
```
