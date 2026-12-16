---
name: limeade-check
description: Check a change to Limeade's web app in a real (headless) browser in seconds, without writing browser code. Use whenever you changed Limeade's front end (public/*.js, styles.css, index.html) or its pages and need to prove it works on a phone or desktop, in light or dark: open a page, tap, reload, Back, expect text or a URL, take screenshots. Read-only: it never sends messages or changes anything on the hub. Also tells you where things live in the front end.
---
<!-- Limeade keeps this skill up to date. To keep your own changes instead, delete this line. -->

# Checking Limeade in a browser

Don't write your own Playwright script: `{{limeade}} check` already knows how to reach every page, waits for the right things (never for the network to go quiet: Limeade keeps a live connection open) and blocks every change (only reads reach the hub; a Playground test is made up in the browser when there are none). One POST gets through: opening a monitor's thread (`POST /monitors/<id>/thread`) hands back its chat id, and makes that thread from the runs kept the first time (the hub would after the next run anyway). It sends and starts nothing. Anything else blocked is listed as `blocked (read-only): …`. A run of 20 steps takes about 15 s.

Each argument is one step. It prints PASS/FAIL per step and any page errors, stops at the first failure (with a screenshot of it), and exits 1 on a failure.

```
# Your worktree's web app over the live hub's data, on a phone, light and dark:
{{limeade}} check --public ./public --light --dark --out /tmp/shots \
  "open worker" reload "expect url /worker:" "shot worker"

# A trace's Checks tab survives a reload:
{{limeade}} check "open trace-checks" reload "expect url :checks" back back

# Tap through by text, check the words:
{{limeade}} check --desktop --no-debug "open settings" "tap Debug mode" "expect Record traces" "shot debug"

# A long list, from a file (a JSON list of step strings):
{{limeade}} check --steps steps.json
```

Steps:
- `open <page> [text]`: assistant, workers (the Assistant's top-right sheet of running workers), worker, worker-chat, monitors, monitor, playground, test, insights, traces, experiments, trace, trace-timeline, trace-checks, trace-details, settings, models, mcp, skills, agents. `[text]` picks the row with that text (`open worker "Fix login"`); without it, the first row (for `trace`, the first worker job).
- `tap <text>` (or `tap css=<selector>`), `reload` (checks the same page and the pages over it come back), `back`, `forward`, `goto <#hash or /path>` (a fresh load), `expect <text>`, `expect not <text>`, `expect url <part>`, `expect playing` (read aloud: an `<audio>` on the page has started), `shot <name>`, `wait <ms>`.

Options: `--phone` (412x915, default) or `--desktop`; `--light`, `--dark` (both runs twice); `--public <dir>` serves the web app from a checkout's public/ folder; `--hub <url>`; `--out <dir>`; `--timeout <ms>` (default 5000); `--no-debug` (Insights shows in the drawer only in Debug mode, on by default here, in this browser only).

It needs Playwright with Chromium where Node can find it (the folder you run it from, your home folder, or `$LIMEADE_PLAYWRIGHT`); if it isn't there, it says how to install it.

Where things live in the front end (which file and app.js section draws what): `{{limeade}} check map`.
