// The control-plane MCP: which tools each caller gets, tokens that can't be forged, what each tool does in
// the hub, and the whole path a runtime takes (the stdio relay -> POST /mcp -> the hub's workers).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { ASSISTANT_TOOLS, WORKER_TOOLS, argProblem, oldDoneHint, askLine, doneLine, handleRpc, mayCall, toolsFor } from '../src/domain/control-tools.ts'
import { addTask, parseBacklog, setTask, backlogText } from '../src/domain/backlog.ts'
import { ControlPlane, ControlTokens, type ControlMonitors, type ControlRuntimes } from '../src/app/control-plane.ts'
import { Roles } from '../src/app/roles.ts'
import { JsonDoc } from '../src/adapters/files.ts'
import { HubError } from '../src/app/conversations.ts'
import type { AgentEntry } from '../src/app/agent-registry.ts'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import { createHub } from '../src/adapters/http.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ControlCaller, TurnRequest, TurnResult } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const W: ControlCaller = { kind: 'worker', slug: 'dark-theme' }
const A: ControlCaller = { kind: 'assistant', slug: 'assistant' }
const RELAY = new URL('../bin/limeade-mcp.mjs', import.meta.url).pathname

// ---------- toolsets ----------

test('a worker sees four tools and none that touch other workers; the Assistant sees its own', () => {
  assert.deepEqual(toolsFor(W).map((t) => t.name), ['report', 'ask', 'done', 'brief'])
  for (const t of ['worker_start', 'worker_stop', 'worker_send', 'worker_restart', 'ack', 'monitor_set']) assert.equal(mayCall(W, t), false, t)
  assert.equal(mayCall(A, 'worker_start'), true)
  assert.equal(mayCall(A, 'done'), false)
  assert.equal(ASSISTANT_TOOLS.length, 15)
  for (const t of ['roles', 'role_set', 'runtimes', 'runtime_set']) assert.equal(mayCall(W, t), false, t)
  assert.ok('picked_by' in ASSISTANT_TOOLS.find((t) => t.name === 'worker_start')!.inputSchema.properties)
  // Short on purpose: every description is one line.
  for (const t of [...WORKER_TOOLS, ...ASSISTANT_TOOLS]) assert.ok(t.description.length <= 140, t.name)
  // done carries its proof's shape (checks, proof files, not checked) and ask its audience, so the budget is a little bigger than four plain tools.
  const worker = JSON.stringify(WORKER_TOOLS)
  assert.ok(worker.length < 2750, `worker toolset is ${worker.length} chars`)
})

test('arguments are checked against the tool schema', () => {
  const done = WORKER_TOOLS.find((t) => t.name === 'done')!
  const full = { summary: 'x', checks: [{ what: 'tests', result: 'pass' }], proof: [], not_checked: ['nothing'], left_open: [] }
  assert.equal(argProblem(done, { outcome: 'x', left_open: [] }), 'summary is required')
  assert.equal(argProblem(done, { summary: 'x', left_open: [] }), 'checks is required')
  assert.equal(argProblem(done, { ...full, left_open: 'none' }), 'left_open must be a list of text')
  assert.equal(argProblem(done, { ...full, who: 'assistant' }), 'unknown argument who')
  assert.equal(argProblem(done, { ...full, checks: [{ what: 'tests', result: 'ok' }] }), 'checks 1: result must be one of: pass, fail')
  assert.equal(argProblem(done, { ...full, checks: [{ what: 'tests', result: 'pass', rerun: 'yes' }] }), 'checks 1: rerun must be true or false')
  assert.equal(argProblem(done, full), null)
  // A session from before proof sends the old shape: told how to go on.
  assert.match(oldDoneHint({ outcome: 'x', left_open: [] }), /started before done needed proof.*worker_restart.*fleet status done.*no proof/)
  assert.equal(oldDoneHint({ summary: 'x', left_open: [] }), '')
  const report = WORKER_TOOLS.find((t) => t.name === 'report')!
  assert.match(argProblem(report, { state: 'done', text: 'x' })!, /state must be one of/)
  const ack = ASSISTANT_TOOLS.find((t) => t.name === 'ack')!
  assert.equal(argProblem(ack, { through: 1.5 }), 'through must be a whole number')
  const roleSet = ASSISTANT_TOOLS.find((t) => t.name === 'role_set')!
  assert.equal(argProblem(roleSet, { role: 'writer', combos: [] }), null)
  assert.equal(argProblem(roleSet, { role: 'writer', combos: 'codex/x' }), 'combos must be a list')
  assert.equal(argProblem(roleSet, { role: 'writer', combos: [{ runtime: 'codex' }] }), 'combos 1: model is required')
  assert.equal(argProblem(roleSet, { role: 'writer', combos: [{ runtime: 'codex', model: 'm', engine: 'x' }] }), 'combos 1: unknown argument engine')
  const runtimeSet = ASSISTANT_TOOLS.find((t) => t.name === 'runtime_set')!
  assert.equal(argProblem(runtimeSet, { action: 'add', definition: '{"id":"x"}' }), 'definition must be an object')
  assert.equal(argProblem(runtimeSet, { action: 'remove', runtime: 'x' }), 'action must be one of: enable, disable, test, add, replace')
})

test('done and ask lines: the hub writes Left open itself', () => {
  assert.equal(doneLine('Dark theme added.', [], ['/h/a.png']), 'Dark theme added (/h/a.png). Left open: none')
  assert.equal(doneLine('Shipped', ['store review (Apple)', ' copy (Sam) ']), 'Shipped. Left open: store review (Apple); copy (Sam)')
  assert.equal(askLine('Blue or green?', ['blue', 'green']), 'Blue or green? Options: blue | green')
})

test('MCP messages: initialize, tools/list per caller, a refused call, notifications get no answer', async () => {
  const calls: string[] = []
  const call = async (_c: ControlCaller, name: string) => { calls.push(name); return { text: 'ok' } }
  const init: any = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, W, call)
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(init.result.serverInfo.name, 'limeade')
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, W, call), null)
  const list: any = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, W, call)
  assert.equal(list.result.tools.length, 4)
  const refused: any = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'worker_start', arguments: {} } }, W, call)
  assert.equal(refused.result.isError, true)
  assert.match(refused.result.content[0].text, /^NOT DONE: No tool worker_start for a worker\. Its tools: report, ask, done, brief\./)
  assert.deepEqual(calls, [])
  const bad: any = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, W, call)
  assert.equal(bad.error.code, -32601)
})

// ---------- tokens ----------

test('tokens: the same caller always gets the same token, and a changed one is refused', () => {
  const dir = tempDir('limeade-test-cp-')
  try {
    const t = new ControlTokens(join(dir, 'secret'))
    const tok = t.mint(W, 'chat-1')
    assert.equal(t.mint(W, 'chat-1'), tok)
    assert.deepEqual(t.read(tok), { kind: 'worker', slug: 'dark-theme', chatId: 'chat-1' })
    // Same secret after a restart.
    assert.deepEqual(new ControlTokens(join(dir, 'secret')).read(tok), { kind: 'worker', slug: 'dark-theme', chatId: 'chat-1' })
    // A worker can't turn its token into the Assistant's: the payload is under the mac.
    const [, , mac] = tok.split('.')
    const forged = `lm1.${Buffer.from(JSON.stringify({ k: 'assistant', s: 'assistant', c: 'assistant' })).toString('base64url')}.${mac}`
    assert.equal(t.read(forged), null)
    assert.equal(t.read('the-app-key'), null)
    assert.equal(new ControlTokens(join(dir, 'other')).read(tok), null)
    assert.equal((readFileSync(join(dir, 'secret'), 'utf8').trim()).length, 64)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backlog: add, change, and only the 20 newest done are kept', () => {
  let tasks = parseBacklog('')
  for (let i = 0; i < 22; i++) tasks = addTask(tasks, { title: `job ${i}` }, `2026-12-12T00:00:${String(i).padStart(2, '0')}Z`).tasks
  for (let i = 1; i <= 22; i++) tasks = setTask(tasks, String(i), { state: 'done' }, `2026-12-12T01:00:${String(i).padStart(2, '0')}Z`)
  assert.equal(tasks.length, 20)
  assert.equal(tasks[0]!.id, '3')
  const t = addTask(tasks, { title: 'tab\there', worker: 'w-1' }, 'now')
  assert.equal(t.id, '23')
  assert.match(backlogText(t.tasks), /\n23\tqueued\tw-1\ttab here\t-\tnow\n$/)
  assert.throws(() => setTask(tasks, '99', { state: 'done' }, 'now'), /no task #99/)
})

// ---------- the hub side, end to end ----------

function setup(reply: (req: TurnRequest) => Promise<TurnResult>) {
  const dir = tempDir('limeade-test-cp-')
  const records = new FleetDir(dir)
  const calls: TurnRequest[] = []
  const engine = { run: async (req: TurnRequest) => { calls.push(req); return reply(req) } }
  const chats = new Map<string, Chat>()
  const c = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (x) => { chats.set(x.id, structuredClone(x)) }, remove: async (id) => { chats.delete(id) } },
    notices: { since: () => [], append: async (n) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: engine, local: engine },
    fleet: records,
    fleetMode: new HubFleetMode(),
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:opus',
    folders: { home: '/h', resolve: async (p: string) => (p.startsWith('/h/') ? p : null), list: async () => [], search: async () => [] },
    defaultFolder: '/h/dev',
    fleetNotes: { kind: 'builtin' },
  })
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async (id) => id === 'developer' })
  const mons: { id: string; name: string; enabled: boolean; b: Record<string, unknown> }[] = []
  const monitors: ControlMonitors = {
    list: () => mons.map((m) => ({ id: m.id, name: m.name, description: '', agent: null, trigger: { text: String((m.b.trigger as any)?.text ?? '') }, enabled: m.enabled, nextRunAt: null, lastRun: null })),
    get: (id) => { const m = mons.find((x) => x.id === id)!; return { id, name: m.name, description: '', agent: null, trigger: { text: 'x' }, enabled: m.enabled, instructions: String(m.b.instructions), cwd: '/h', nextRunAt: null, runs: [] } },
    create: async (b) => {
      if (!b.trigger) throw new Error('Give it a schedule or a check')
      const m = { id: `m${mons.length + 1}`, name: String(b.name), enabled: b.enabled !== false, b }
      mons.push(m)
      return m
    },
    update: async (id, b) => { const m = mons.find((x) => x.id === id)!; if (b.enabled !== undefined) m.enabled = !!b.enabled; Object.assign(m.b, b); return m },
    remove: async (id) => { mons.splice(mons.findIndex((x) => x.id === id), 1) },
    runNow: async () => ({ id: 'r1' }),
    isOpen: (id, chatId) => id === 'inbox-watch' && monitorOpen.has(chatId),
    report: async (id, chatId, r) => { monitorReports.push(`${id} ${chatId} ${r.state}`) },
    proofContext: (id, chatId) => (id === 'inbox-watch' && monitorOpen.has(chatId) ? { slug: id, folder: dir, startedAt: 0, brief: '' } : null),
  }
  const monitorOpen = new Set(['run:r1'])
  const monitorReports: string[] = []
  const verdicts: string[] = []
  const cp = new ControlPlane({
    tokens: new ControlTokens(join(dir, 'secret')), workers, records, monitors, verdict: (w, o) => { verdicts.push(`${w}:${o}`) },
    relay: { node: process.execPath, script: RELAY, hub: 'http://127.0.0.1:1' }, assistantChat: 'assistant',
  })
  // Reports only: a fake turn that ends without one is a "stopped without reporting" event, which isn't what these tests look at.
  const events = () => { try { return readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n').filter((l) => / reported: /.test(l)) } catch { return [] } }
  return { c, workers, records, cp, dir, calls, mons, verdicts, events, monitorOpen, monitorReports, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const idle = (c: Conversations, id: string) => new Promise<void>((r) => { const check = () => (c.get(id).busy ? setTimeout(check, 5) : r()); check() })
const text = (r: { text: string }) => r.text

test('a monitor run gets the worker tools under its own token, which dies when the run ends', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    const M: ControlCaller = { kind: 'monitor', slug: 'inbox-watch', chatId: 'run:r1' }
    assert.deepEqual(toolsFor(M).map((x) => x.name), ['report', 'ask', 'done', 'brief'])
    assert.equal(mayCall(M, 'worker_start'), false)
    assert.equal(mayCall(M, 'monitor_set'), false)
    const server = t.cp.serverFor(M)!
    const token = (server as { env: { name: string; value: string }[] }).env.find((e) => e.name === 'LIMEADE_MCP_TOKEN')!.value
    assert.deepEqual(t.cp.caller(token), M)
    // Not for a run that isn't going, nor without a chat.
    assert.equal(t.cp.serverFor({ kind: 'monitor', slug: 'inbox-watch', chatId: 'run:r2' }), null)
    assert.equal(t.cp.serverFor({ kind: 'monitor', slug: 'inbox-watch' }), null)
    // A monitor run's light job: one check with its output is proof enough.
    assert.match(text(await t.cp.call(M, 'done', { summary: 'Filed', checks: [{ what: 'inbox read', result: 'pass', output: '2 invoices' }], proof: [], not_checked: ['nothing'], left_open: [] })), /told the Assistant\. End your turn/)
    assert.match(text(await t.cp.call(M, 'ask', { question: 'Pay?' })), /nobody answers during this run/)
    assert.deepEqual(t.monitorReports, ['inbox-watch run:r1 done', 'inbox-watch run:r1 needs-decision'])
    const old: any = await t.cp.rpc(M, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'done', arguments: { outcome: 'Filed', left_open: [] } } })
    assert.equal(old.result.isError, true)
    assert.match(old.result.content[0].text, /^NOT DONE: done: summary is required\. Nothing happened; fix the arguments and call it again\. Your session started before done needed proof/)
    const refused: any = await t.cp.rpc(M, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_start', arguments: {} } })
    assert.match(refused.result.content[0].text, /No tool worker_start for a monitor/)
    t.monitorOpen.delete('run:r1')
    assert.equal(t.cp.caller(token), null)
  } finally {
    t.done()
  }
})

test('worker tools: a done report is an event at once, with Left open; a stopped worker is told no', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    const a = (name: string, args: Record<string, unknown> = {}) => t.cp.call(A, name, args)
    assert.match(text(await a('worker_start', { role: 'developer', title: 'Dark theme', folder: '/h/dev/app', brief: 'Add a dark theme' })), /^Started dark-theme \(developer · /)
    await idle(t.c, t.c.workerChats()[0]!.id)
    const w = (name: string, args: Record<string, unknown> = {}) => t.cp.call(W, name, args)
    assert.equal(text(await w('report', { state: 'working', text: 'on it' })), 'Recorded. Carry on.')
    assert.deepEqual(t.events(), []) // working is no news
    assert.match(text(await w('done', { summary: 'Dark theme added', checks: [{ what: 'typecheck', command: 'npm run typecheck', result: 'pass', output: 'no errors' }], proof: [], not_checked: ['nothing'], left_open: [], links: ['/h/dev/app/shot.png'] })), /End your turn/)
    // No fleet tick needed.
    assert.match(t.events()[0]!, / dark-theme reported: done: Dark theme added \(\/h\/dev\/app\/shot\.png\)\. Left open: none \| Proof: 1 check \(1 pass\), 0 files; not checked: nothing \(details: workers dark-theme\) \[developer started by assistant\]$/)
    await t.workers.watch()
    assert.equal(t.events().length, 1) // the tick doesn't tell it again
    assert.match(text(await w('brief')), /^# Dark theme\n\nAdd a dark theme\n\n## Your last report: done: Dark theme added/)
    assert.match(text(await w('ask', { question: 'Blue or green?', options: ['blue', 'green'] })), /End your turn now/)
    assert.match(t.events()[1]!, /reported: needs-decision: Blue or green\? Options: blue \| green/)
    // The Assistant's side of it.
    assert.match(text(await a('workers')), /^dark-theme {2}needs {2}Dark theme: Blue or green\?/)
    assert.match(text(await a('workers', { worker: 'dark-theme' })), /done: Dark theme added[\s\S]*Last reply:\nok/)
    const inbox = text(await a('inbox'))
    assert.match(inbox, /Unhandled events \(handle each, then ack through 3\):\n1 .* stopped without reporting: .*\n2 .*\n3 /)
    assert.match(inbox, /Owed: 1 worker waiting on you/)
    assert.equal(text(await a('ack', { through: 2 })), 'Acked through 2; 1 newer event still unhandled.')
    assert.equal(text(await a('ack', { through: 99 })), 'Acked through 3.')
    assert.match(text(await a('inbox')), /^No unhandled events\./)
    assert.equal(text(await a('worker_send', { worker: 'dark-theme', text: 'blue' })), 'Sent to dark-theme.')
    await idle(t.c, t.c.workerChats()[0]!.id)
    assert.equal(text(await a('worker_stop', { worker: 'dark-theme', outcome: 'failed' })), "Stopped dark-theme; its run is marked failed. It hadn't reported done: its job is not finished, so don't tell the user it is.")
    assert.deepEqual(t.verdicts, ['dark-theme:failed'])
    const late = await w('report', { state: 'working', text: 'still here' })
    assert.equal(late.isError, true)
    assert.match(late.text, /stopped/)
    assert.equal((await a('worker_send', { worker: 'nobody', text: 'hi' })).isError, true)
    // A refusal can't be read as success: it says nothing was done and how to go on.
    assert.equal(text(await a('worker_stop', { worker: 'nobody' })), 'NOT DONE: No worker nobody; `workers` lists the open ones. Nothing was changed.')
  } finally {
    t.done()
  }
})

test('the Assistant keeps the backlog and monitors through its tools, with the hub checking them', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    const a = (name: string, args: Record<string, unknown> = {}) => t.cp.call(A, name, args)
    assert.equal(text(await a('tasks')), 'The backlog is empty.')
    assert.equal(text(await a('task_set', { title: 'Dark theme' })), 'Task #1 added.')
    assert.match(text(await a('worker_start', { role: '-', title: 'Dark theme', folder: '/h/dev/x', brief: 'go', task: '#1' })), /task #1 is running on it/)
    assert.match(text(await a('tasks')), /^#1 running Dark theme \| session: dark-theme \| - \| /)
    assert.equal(text(await a('task_set', { id: '1', state: 'done', note: 'shipped' })), 'Task #1 updated.')
    assert.equal((await a('task_set', { id: '7', state: 'done' })).isError, true)
    assert.equal((await a('worker_start', { role: '-', title: 'x', folder: 'relative/dir', brief: 'go' })).isError, true)
    // Monitors: the hub's own checks answer (here: a missing schedule).
    const noWhen = await a('monitor_set', { action: 'add', name: 'Morning', instructions: 'do it' })
    assert.equal(noWhen.isError, true)
    assert.match(noWhen.text, /schedule or a check/)
    assert.equal(text(await a('monitor_set', { action: 'add', name: 'Morning', when: 'daily 07:00', instructions: 'do it' })), 'Monitor Morning (m1) added.')
    assert.deepEqual(t.mons[0]!.b.trigger, { kind: 'schedule', text: 'daily 07:00' })
    assert.equal((await a('monitor_set', { action: 'add', name: 'Both', when: 'daily 07:00', check: 'ls', instructions: 'x' })).isError, true)
    assert.equal(text(await a('monitor_set', { action: 'pause', monitor: 'morning' })), 'Monitor m1 paused.')
    assert.match(text(await a('monitors')), /^m1 {2}\[paused\] Morning · daily 07:00/)
    assert.match(text(await a('monitors', { monitor: 'm1' })), /Instructions:\ndo it/)
    assert.match(text(await a('monitor_set', { action: 'run', monitor: 'm1' })), /running \(run r1\)/)
    assert.equal(text(await a('monitor_set', { action: 'remove', monitor: 'm1' })), 'Monitor m1 removed.')
    assert.equal((await a('monitor_set', { action: 'pause', monitor: 'gone' })).isError, true)
  } finally {
    t.done()
  }
})

test('the server entry carries a token naming the caller; a stopped worker gets none and its token stops working', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    await t.cp.call(A, 'worker_start', { role: '-', title: 'Dark theme', folder: '/h/dev', brief: 'go' })
    await idle(t.c, t.c.workerChats()[0]!.id)
    const entry = t.cp.serverFor(W) as { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
    assert.equal(entry.name, 'limeade')
    assert.deepEqual(entry.args, [RELAY])
    const token = entry.env.find((e) => e.name === 'LIMEADE_MCP_TOKEN')!.value
    assert.deepEqual(t.cp.caller(token), W)
    const asst = (t.cp.serverFor(A) as typeof entry).env[0]!.value
    assert.deepEqual(t.cp.caller(asst), A)
    assert.equal(t.cp.serverFor({ kind: 'worker', slug: 'nobody' }), null)
    await t.workers.stop('dark-theme')
    assert.equal(t.cp.caller(token), null)
    assert.equal(t.cp.serverFor(W), null)
  } finally {
    t.done()
  }
})

test('a runtime calls the tools through the stdio relay and POST /mcp; the app key and a bad token get nothing', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  const hub = createHub({
    key: 'app-key', control: t.cp, conversations: t.c,
    notices: { since: () => [], append: async (n) => ({ ...n, seq: 1, at: 'now' }) },
    fleetMode: new HubFleetMode(), localModels: { groups: async () => [] }, claudeVersions: { get: () => ({}), set: async () => {} },
    toolbox: null, oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: t.workers, version: 'test', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  try {
    await t.cp.call(A, 'worker_start', { role: '-', title: 'Dark theme', folder: '/h/dev', brief: 'go' })
    await idle(t.c, t.c.workerChats()[0]!.id)
    const token = (t.cp.serverFor(W) as any).env[0].value
    const post = (key: string, body: unknown) => fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await post('app-key', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401)
    assert.equal((await post(`${token}x`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401)

    const relay = spawn(process.execPath, [RELAY], { env: { ...process.env, LIMEADE_MCP_TOKEN: token, LIMEADE_HUB: base }, stdio: ['pipe', 'pipe', 'inherit'] })
    const answers: any[] = []
    let buf = ''
    relay.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
    const send = (m: unknown) => relay.stdin.write(`${JSON.stringify(m)}\n`)
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'done', arguments: { summary: 'All set', checks: [{ what: 'tests', result: 'pass', output: 'ok 3' }], proof: [], not_checked: ['nothing'], left_open: ['review (Sam)'] } } })
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'worker_stop', arguments: { worker: 'dark-theme' } } })
    for (let i = 0; i < 200 && answers.length < 4; i++) await new Promise((r) => setTimeout(r, 10))
    relay.stdin.end()
    assert.deepEqual(answers.map((x) => x.id), [1, 2, 3, 4])
    assert.equal(answers[0].result.serverInfo.name, 'limeade')
    assert.deepEqual(answers[1].result.tools.map((x: any) => x.name), ['report', 'ask', 'done', 'brief'])
    assert.equal(answers[2].result.content[0].text, 'Recorded with its proof (1 check, 0 files) and told the Assistant. End your turn.')
    assert.equal(answers[3].result.isError, true)
    assert.match(t.events()[0]!, /dark-theme reported: done: All set\. Left open: review \(Sam\)/)
    assert.equal((await t.workers.list()).length, 1) // the worker couldn't stop itself
  } finally {
    hub.close()
    hub.closeAllConnections()
    t.done()
  }
})

// ---------- roles and runtimes ----------

test('the Assistant reads and sets a role\'s combos with the same checks as limeade roles, and the app hears of it', async () => {
  const dir = tempDir('limeade-test-cp-roles-')
  try {
    const roles = new Roles({
      models: async () => ({
        groups: [
          { title: 'Claude', engine: 'claude', online: true, models: [{ id: 'claude:opus', label: 'Opus', hint: '', efforts: true }] },
          { title: 'Mac', engine: 'local', online: false, models: [{ id: 'local:llama3.1-8b', label: 'Llama 3.1 8B', hint: '', efforts: false }] },
        ] as any,
        agents: { claude: { installed: true, signedIn: true }, codex: { installed: true, signedIn: false } },
      }),
      roles: async () => [{ id: 'writer', name: 'Writer', description: 'Writes', has: 'both' }],
      menus: new JsonDoc(join(dir, 'roles.json')),
      runs: new JsonDoc(join(dir, 'runs.json')),
    })
    let heard = 0
    roles.on('roles', () => heard++)
    const cp = new ControlPlane({
      tokens: new ControlTokens(join(dir, 'secret')), workers: {} as any, records: {} as any, roles,
      relay: { node: process.execPath, script: RELAY, hub: 'http://127.0.0.1:1' }, assistantChat: 'assistant',
    })
    const a = (name: string, args: Record<string, unknown> = {}) => cp.call(A, name, args)
    assert.match(text(await a('roles')), /^writer \(Writer\): no combos/)
    const set = await a('role_set', { role: 'writer', combos: [{ runtime: 'codex', model: 'local:llama3.1-8b', note: 'small edits' }, { runtime: 'claude', model: 'claude:opus' }] })
    assert.equal(set.isError, undefined)
    assert.match(set.text, /1\. codex\/local:llama3\.1-8b {2}\(Codex · Llama 3\.1 8B\) \[default\] — small edits\n {5}! Llama 3\.1 8B is offline/)
    assert.equal(heard, 1)
    assert.match(text(await a('roles', { role: 'writer' })), /2\. claude\/claude:opus/)
    const bad = await a('role_set', { role: 'writer', combos: [{ runtime: 'aider', model: 'claude:opus' }] })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /no runtime 'aider'/)
    assert.equal((await a('role_set', { role: 'nobody', combos: [] })).isError, true)
    assert.match(text(await a('role_set', { role: 'writer', combos: [] })), /no combos/)
    assert.match(text(await a('runtimes')), /^Claude Code \[claude\]: ready\n {2}claude\/claude:opus {2}Opus[\s\S]*Codex \[codex\]: installed, not signed in/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Assistant turns runtimes on and off, tests them, and adds or replaces one (tested at once); it cannot remove one', async () => {
  const dir = tempDir('limeade-test-cp-rt-')
  const home = '/h'
  const entry = (id: string, o: Partial<AgentEntry> = {}): AgentEntry => ({
    id, name: id, builtIn: false, enabled: true, transport: 'acp', definition: null, file: `${home}/.config/limeade/agents/${id}.json`, problems: [], usable: true,
    capabilities: {} as any, discoveredAt: null, modes: null, models: null, configOptions: null, testFailed: null, steering: null, ...o,
  })
  const have = new Map<string, AgentEntry>([['gemini', entry('gemini', { enabled: false })]])
  const log: string[] = []
  const runtimes: ControlRuntimes = {
    list: async () => [entry('claude', { builtIn: true, transport: 'builtin', file: null }), ...have.values()],
    get: async (id) => { const e = have.get(id); if (!e) throw new HubError(404, `There's no agent '${id}'`); return e },
    create: async (raw: any) => {
      if (!raw?.command) throw new HubError(400, 'The definition has problems: command: required')
      if (have.has(raw.id)) throw new HubError(409, `There's already an agent '${raw.id}'`)
      have.set(raw.id, entry(raw.id)); log.push(`create ${raw.id}`); return have.get(raw.id)!
    },
    replace: async (id, raw: any) => { if (!have.has(id)) throw new HubError(404, `There's no agent '${id}'`); log.push(`replace ${id} ${raw.command}`); return have.get(id)! },
    setEnabled: async (id, on) => { const e = have.get(id)!; e.enabled = on; e.usable = false; e.problems = [{ path: 'env.KEY', level: 'error', message: 'not set' } as any]; return e },
    test: async (id) => { log.push(`test ${id}`); return { ok: id !== 'broken', steps: [{ step: 'start', ok: id !== 'broken', detail: 'started', ms: 3 }], entry: have.get(id)! } },
  }
  const roles = { engines: async () => [{ id: 'claude', label: 'Claude Code', installed: true, ready: true, models: [] }] } as any
  const cp = new ControlPlane({
    tokens: new ControlTokens(join(dir, 'secret')), workers: {} as any, records: {} as any, roles, runtimes, home,
    relay: { node: process.execPath, script: RELAY, hub: 'http://127.0.0.1:1' }, assistantChat: 'assistant',
  })
  const a = (name: string, args: Record<string, unknown> = {}) => cp.call(A, name, args)
  try {
    assert.match(text(await a('runtimes')), /Added runtimes that are off or not usable:\ngemini +off +gemini/)
    have.get('gemini')!.definition = { id: 'gemini', name: 'Gemini CLI', transport: 'acp', command: 'gemini', args: ['--acp'] } as any
    assert.match(text(await a('runtimes', { runtime: 'gemini' })), /^gemini \(gemini\) · off · acp · ~\/\.config[\s\S]*Definition \(change it and runtime_set replace\):\n\{"id":"gemini",.*"args":\["--acp"\]\}$/)
    assert.equal((await a('runtimes', { runtime: 'nope' })).isError, true)
    assert.equal(text(await a('runtime_set', { action: 'enable', runtime: 'gemini' })), 'gemini is on, but not usable yet: env.KEY: not set.')
    const added = await a('runtime_set', { action: 'add', definition: { id: 'opencode', command: 'opencode' } })
    assert.match(added.text, /^Added opencode\.\nConnection test passed\.[\s\S]*~\/\.config\/limeade\/agents\/opencode\.json/)
    assert.deepEqual(log, ['create opencode', 'test opencode'])
    const again = await a('runtime_set', { action: 'add', definition: { id: 'opencode', command: 'opencode' } })
    assert.equal(again.isError, true)
    assert.match(again.text, /already an agent/)
    assert.match((await a('runtime_set', { action: 'add', definition: { id: 'x' } })).text, /command: required/)
    assert.match(text(await a('runtime_set', { action: 'replace', definition: { id: 'opencode', command: 'opencode2' } })), /^Changed opencode\./)
    assert.equal((await a('runtime_set', { action: 'replace', runtime: 'gemini', definition: { id: 'opencode' } })).isError, true)
    assert.equal((await a('runtime_set', { action: 'test' })).isError, true)
    have.set('broken', entry('broken'))
    const t = await a('runtime_set', { action: 'test', runtime: 'broken' })
    assert.equal(t.isError, true)
    assert.match(t.text, /^Connection test FAILED/)
    // Removing stays with the CLI: the tool refuses the action before the hub sees it.
    const rm = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'runtime_set', arguments: { action: 'remove', runtime: 'gemini' } } }, A, cp.call) as any
    assert.equal(rm.result.isError, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker_start: an unknown role starts it with none and says so; a refused start says plainly nothing started', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    const a = (name: string, args: Record<string, unknown> = {}) => t.cp.call(A, name, args)
    const started = await a('worker_start', { role: 'nobody', title: 'Pages', folder: '/h/dev/site', brief: 'Make two pages' })
    assert.ok(!started.isError)
    assert.match(text(started), /^Started pages \(.*There's no worker role named nobody, so it runs with no role\./)
    const refused = await a('worker_start', { role: '-', title: 'Pages', folder: 'site', brief: 'x' })
    assert.equal(refused.isError, true)
    assert.match(text(refused), /^NOT STARTED: folder must be a full path .*No worker is running and nothing was done\./)
    const empty = await a('worker_start', { role: '-', title: 'Other', folder: '/h/dev/site', brief: '' })
    assert.match(text(empty), /^NOT STARTED: The brief is empty\. No worker is running/)
    // Stopped before it reported done: said plainly, so it can't be told as finished.
    await idle(t.c, t.c.workerChats()[0]!.id)
    assert.match(text(await a('worker_stop', { worker: 'pages' })), /^Stopped pages\. It hadn't reported done: its job is not finished/)
  } finally {
    t.done()
  }
})
