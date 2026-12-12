# Playground

The **Playground** is where you try a role on a runtime and model before you trust it with real work, for
example to see whether a local model can handle a writer's job, or which skills a role really needs.

## A test

A **test** is a throwaway chat with one role on one runtime + model + effort. Pick the role, then turn its
skills and MCP servers on or off for this test. Picking a role turns its own skills and servers on; the rest
start off. Toggles change this test only: they never touch the role, your skills or the MCP page.

The Playground opens on a list of your tests, like the Chat list: open, rename or delete one, or start a new
one. Tests never show in Chat, on the Workers page or in the Assistant's owed list.

- Changing the role or runtime on a test that has messages starts a new test. Model and effort can change
  mid-test; the next turn uses them.
- A skill or server toggled mid-test applies from the next turn.

## Kept apart from your files

Every test runs in a **scratch folder**: a new, empty git repo. No folder of yours is copied or read. Each
turn runs in the runtime's OS sandbox:

- writes only inside the scratch folder; no remotes, so nothing is pushed;
- no hooks and none of your own settings, and only the MCP servers on in this test;
- your secrets can't be read, and shell commands have no network.

The test runs in *Auto-accept edits* mode. Anything else that would need your yes is answered no, with a
note. The scratch folder is deleted with the test, or after 7 days unused.

## What it shows

- **Context**: every piece of what the model is given (role, skills, tools, the chat so far), measured for
  that runtime, against the model's real window.
- **Cost**: what each reply and the whole test would cost at API prices, for Claude, Codex and local models,
  even when you run on a subscription.

On a wide screen the Assistant panel sits on the right, so you can ask it about the test while you run it.
On a phone, the side panels open as sheets.

When a test shows what works, set the role's combos (see [roles-runtimes-models.md](roles-runtimes-models.md))
or ask the Assistant to.
