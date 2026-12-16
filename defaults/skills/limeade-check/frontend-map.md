# Where things live in Limeade's front end

Plain scripts in public/, loaded in order by index.html (no build step), app.js last. The `*-view.js`,
`board-view.js`, `trace-view.js`, `playground.js`, `roles.js`, `route.js` … files have no DOM and are unit
tested in test/; the others draw. Styles are all in public/styles.css (sections marked `/* ---------- … */`).

## public/app.js (the shell, ~3,900 lines): search for its `// ---------- <name> ----------` lines
- tiny DOM helpers (`h`, `put`, `svg`, `$`), file viewer, hub API (`api()`), state (`S`, `debugOn()`)
- live updates (the event stream from the hub), Assistant (its thread), composer
- sheets and dialogs (`sheet`), local models (`openLocalModels`)
- pages: `openPage(build, { route })`, `pageBar`, `closePage`, `closeAllPages`, `setPageRoute`, `syncRoute`
- Chat (`openChat`), Workers (no page: `loadWorkers`, the top bar's `workersButton` opens the `openRunning` sheet, `openWorker` opens its chat, `workerChatActions` its … menu, `openWorkerReports`), Monitors (`openMonitor`, `openRun`)
- Toolbox: MCP / Skills / Roles (`openTool`), a role's runtimes and models; the built-in router role (`openRouterRole`)
- Settings (`openSettings`, the Debug card), Settings › Runtimes (install, sign in, the agent registry)
- tabs and top bar (`setTab`), the bell (`openBell`, `openItem`), the left drawer
- coming back after a reload: `REOPEN` (one entry per page kind) and `restoreRoute`

## The other files
- route.js: the URL hash ⇄ what's on screen (`#/assistant/worker:w1/worker-reports:w1`: worker w1's chat over the Assistant, its reports over it; an old `#/workers/…` link opens over the Assistant)
- insights.js: the Insights page, its Boards / Traces / Experiments tabs, boards; board-view.js: a panel's numbers
- insights-traces.js: the traces list, a trace (`openTrace`, its Timeline / Checks / Details tabs), a span's sheet; trace-view.js: its pure parts
- insights-checks.js: a job's Checks tab, the judge, a check's page, Settings › Debug › Checks and judge
- insights-experiments.js: Insights › Experiments
- playground-page.js: the Playground page (setup | test chat | Assistant panel); playground.js: its pure parts
- playground-assistant.js / playground-assistant-view.js: the Playground's Assistant panel and the skill editor
- monitors.js, roles.js, agent-registry.js, step-line.js, live-turn.js, follow.js, md.js, file-view.js, clip.js,
  composer-draft.js, list-width.js, on-screen.js: the words and rules each named part uses
- sw.js: the service worker (install and push only, no caching)

## The hub side
- src/adapters/http.ts: every route the page calls; src/adapters/web-files.ts serves public/
- src/app/*: what each route does; src/domain/*: the rules
