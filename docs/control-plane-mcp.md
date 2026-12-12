# Limeade's own tools for agents (the control-plane MCP)

Limeade gives the Assistant and every worker an MCP server named `limeade`, whatever their runtime and model.
It's how they report to Limeade and how the Assistant runs workers, monitors, roles and runtimes. Plain chats
and monitor runs don't get it.

Each session gets its own token, so the hub knows who is calling. A worker sees only the worker tools; the
Assistant sees only its own. A worker's token stops working once the worker is stopped.

## A worker's four tools

| Tool | What it's for |
|---|---|
| `report` | Progress (`working`) or a stop that isn't a question: `paused`, `blocked`, `failed`, with one line why |
| `ask` | A question it needs answered to go on (with choices, if any). It then ends its turn; the answer is its next message |
| `done` | The job is finished: the outcome, `left_open` (each loose end and who it waits on, or none) and `links` to what it made |
| `brief` | Its brief, its last message from the Assistant and its last report, again (after a restart or a full context) |

Every turn that stops work should end with `done`, `ask` or a `report` that isn't working.

**One nudge.** A turn that ends with no report (or only "working") gets one reminder from the hub: "call done,
ask or report now". If that turn also ends without one, or the turn ended on an error, a crash or a timeout,
the Assistant is told the worker **stopped without reporting**, why, and the end of its last reply.

Workers have no tools to start, steer or stop other workers, and `fleet start|send|restart|stop` refuse to
run inside a worker.

## The Assistant's fifteen tools

| Area | Tools |
|---|---|
| Workers | `workers`, `worker_start`, `worker_send`, `worker_restart`, `worker_stop` |
| News | `inbox` (unhandled events and what it owes), `ack` |
| Backlog | `tasks`, `task_set` |
| Monitors | `monitors`, `monitor_set` (add, change, pause, resume, run, remove) |
| Roles | `roles`, `role_set` (a role's combos, in order) |
| Runtimes | `runtimes`, `runtime_set` (enable, disable, test, add, replace) |

`worker_start` takes a role, title, folder and full brief; with no runtime or model it uses the role's
first combo. It also takes `escalates`, a backlog `task` and `picked_by` (who chose the combo).

These tools call what the commands do (`fleet`, `limeade monitor`, `limeade roles`, `limeade agents`), with
the same checks, and print the same text.

## When the tools aren't there

A runtime that can't load MCP servers still works: the worker reports with
`fleet status <state> "<one line>"`, and the Assistant uses the `fleet` and `limeade` commands, which every
agent Limeade runs has on its `PATH`.

Under the hood, the runtime starts `bin/limeade-mcp.mjs`, which passes each message to the hub's `POST /mcp`
with the session's token.
