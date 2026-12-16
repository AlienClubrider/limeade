// Built-in workers end to end inside the hub: the Assistant starts one, it reports with the bundled
// `fleet` command, and what needs the Assistant lands in events.log and wakes it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import { ackWorker, endReason, noReportText, workerSlug } from '../src/domain/fleet.ts'
import { REPORT_NUDGE } from '../src/domain/owed.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, Notice, NoticeLog, TurnRequest, TurnResult } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const run = promisify(execFile)
const FLEET = new URL('../bin/fleet', import.meta.url).pathname

class MemStore implements ChatStore {
  chats = new Map<string, Chat>()
  list() { return [...this.chats.values()] }
  get(id: string) { return this.chats.get(id) ?? null }
  async save(c: Chat) { this.chats.set(c.id, structuredClone(c)) }
  async remove(id: string) { this.chats.delete(id) }
}

class MemNotices implements NoticeLog {
  items: Notice[] = []
  since(seq: number) { return this.items.filter((n) => n.seq > seq) }
  async append(n: Omit<Notice, 'seq' | 'at'>) {
    const saved = { ...n, seq: this.items.length + 1, at: 'now' }
    this.items.push(saved)
    return saved
  }
}

const folders = {
  home: '/h',
  resolve: async (p: string) => (p.startsWith('/h/') ? p : null),
  list: async () => [],
  search: async () => [],
}

/** The worker's agent: runs the bundled `fleet` the way a real agent's shell would, with the turn's env. */
function setup(
  reply: (req: TurnRequest, fleet: (...args: string[]) => Promise<string>) => Promise<TurnResult>, now?: () => number, more: Partial<ConstructorParameters<typeof HubWorkers>[0]> = {},
) {
  const dir = tempDir('limeade-test-fleet-')
  const records = new FleetDir(dir)
  const calls: TurnRequest[] = []
  const engine = {
    run: async (req: TurnRequest) => {
      calls.push(req)
      const fleet = async (...args: string[]) => (await run(FLEET, args, { env: { ...process.env, FLEET_HOME: dir, LIMEADE_NODE: process.execPath, ...req.env } })).stdout
      return reply(req, fleet)
    },
  }
  const c = new Conversations({
    store: new MemStore(),
    notices: new MemNotices(),
    engines: { claude: engine, local: engine },
    fleet: records,
    fleetMode: new HubFleetMode(),
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:opus',
    folders,
    defaultFolder: '/h/dev',
    fleetNotes: { kind: 'builtin' },
  })
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async (id) => id === 'developer', ...(now ? { now } : {}), ...more })
  return { c, workers, records, dir, calls, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const idle = (c: Conversations, id: string) =>
  new Promise<void>((resolve) => {
    const check = () => (c.get(id).busy ? setTimeout(check, 5) : resolve())
    check()
  })
const settle = () => new Promise((r) => setTimeout(r, 30))

test('a worker reports done with fleet status; the Assistant is woken with the event', async () => {
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG) {
      assert.match(await fleet('status', 'working', 'on it'), /recorded for dark-theme/)
      await fleet('status', 'done', 'dark theme added, tests pass')
      return { text: 'Done.', sessionId: 'w-1' }
    }
    return { text: '[quiet] **TL;DR:** noted', sessionId: 'a-1' }
  })
  try {
    const w = await t.workers.start({ persona: 'developer', title: 'Dark theme', folder: '/h/dev/app', brief: 'Add a dark theme' })
    assert.equal(w.id, 'dark-theme')
    assert.equal(w.agent, 'developer')
    // Started by the Assistant (not the router on his words): only its result or an ask for him reaches his chat.
    assert.equal(t.c.get(w.chatId!)?.worker?.byAssistant, true)
    await idle(t.c, w.chatId)
    await t.workers.watch()
    const events = readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n')
    assert.equal(events.length, 1)
    assert.match(events[0]!, /^1 \S+Z dark-theme reported: done: dark theme added, tests pass \[no proof: reported with fleet status\] \[developer started by assistant\]$/)
    assert.equal(await t.c.checkFleet(), true)
    await idle(t.c, 'assistant')
    const wake = t.calls.at(-1)!
    assert.match(wake.prompt, /\[fleet event\] Fleet events \(handle each, then fleet ack\):\n1 .* dark-theme reported: done/)
    const listed = await t.workers.list()
    assert.deepEqual(listed.map((x) => [x.id, x.state, x.now, x.agent]), [['dark-theme', 'done', 'dark theme added, tests pass', 'developer']])
    // Tapping it in the list opens its chat straight away.
    assert.ok(listed[0]!.chatId)
    assert.equal(listed[0]!.chatId, (await t.workers.get('dark-theme'))!.chatId)
    // Seen once: the next look adds nothing.
    await t.workers.watch()
    assert.equal(readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n').length, 1)
  } finally {
    t.done()
  }
})

test('a worker turn that ends without a report is nudged once, then an event; a failed one is an event at once; a stopped worker leaves the list', async () => {
  let fail = false
  const t = setup(async (req) => (req.env?.FLEET_SLUG ? (fail ? { text: '', sessionId: 'w', error: 'model went away' } : { text: 'hmm', sessionId: 'w' }) : { text: 'ok', sessionId: 'a' }))
  try {
    const w = await t.workers.start({ persona: '-', title: 'Quiet one', folder: '/h/dev', brief: 'go' })
    await idle(t.c, w.chatId)
    await settle()
    assert.equal((await t.workers.list())[0]!.agent, null) // a plain session names no agent
    fail = true
    await t.workers.send('quiet-one', 'try again')
    await idle(t.c, w.chatId)
    await settle()
    const events = readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n')
    assert.equal(events.length, 2)
    assert.match(events[0]!, / quiet-one stopped without reporting: ended normally\. Last reply: "hmm hmm" \[worker started by assistant\]$/)
    assert.match(events[1]!, / quiet-one stopped without reporting: failed: model went away\. Last reply: "" \[worker started by assistant\]$/)
    // One nudge, for the first turn only: never after a failure.
    assert.deepEqual(t.c.get(w.chatId).messages.filter((m) => m.role === 'user').map((m) => m.text), ['go', REPORT_NUDGE, 'try again'])
    await t.workers.stop('quiet-one')
    assert.deepEqual(await t.workers.list(), [])
    await assert.rejects(t.workers.send('quiet-one', 'more'), /No such worker/)
  } finally {
    t.done()
  }
})

test('a worker needs a real persona, a title and a brief', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    await assert.rejects(t.workers.start({ persona: 'nobody', title: 'X', folder: '/h/dev', brief: 'b' }), /no agent named nobody/)
    await assert.rejects(t.workers.start({ persona: '-', title: ' ', folder: '/h/dev', brief: 'b' }), /title/)
    await assert.rejects(t.workers.start({ persona: '-', title: 'X', folder: '/h/dev', brief: '' }), /brief/)
    await assert.rejects(t.workers.start({ persona: '-', title: 'X', folder: '/etc', brief: 'b' }), /home folder/)
  } finally {
    t.done()
  }
})

test('worker names are the title in lowercase words, made unique', () => {
  assert.equal(workerSlug('Dark theme: settings!', new Set()), 'dark-theme-settings')
  assert.equal(workerSlug('Dark theme', new Set(['dark-theme', 'dark-theme-2'])), 'dark-theme-3')
  assert.equal(workerSlug('!!!', new Set()), 'worker')
})

test('fleet keeps jobs and the ack cursor in its folder, and says when it is not a worker', async () => {
  const dir = tempDir('limeade-test-fleet-')
  const fleet = async (...args: string[]) => (await run(FLEET, args, { env: { ...process.env, FLEET_HOME: dir, FLEET_SLUG: '' } })).stdout
  try {
    assert.match(await fleet('status', 'done', 'x'), /not a fleet session/)
    assert.equal(await fleet('task', 'add', 'Dark theme', 'running', 'dark-theme'), 'task 1 added\n')
    await fleet('task', 'add', 'Second')
    await fleet('task', 'set', '2', 'state=waiting', 'note=asked about colours')
    assert.match(await fleet('task', 'list'), /#1 running Dark theme \| session: dark-theme[\s\S]*#2 waiting Second \| session: - \| asked about colours/)
    assert.equal(await fleet('ack', '7'), 'acked through 7\n')
    assert.equal(readFileSync(join(dir, 'cursor'), 'utf8'), '7\n')
    await assert.rejects(fleet('status', 'bogus', 'x'), /state must be one of/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a worker the Assistant starts shows on Workers, not in the Chat list; his own chats still do", async () => {
  const t = setup(async (req) => ({ text: req.env?.FLEET_SLUG ? 'on it' : 'ok', sessionId: 's' }))
  try {
    const told: unknown[] = []
    t.c.on('chat', (e) => told.push(e))
    const mine = await t.c.create({})
    const w = await t.workers.start({ persona: 'developer', title: 'Explain the timeline', folder: '/h/dev', brief: 'explain it' })
    await idle(t.c, w.chatId)
    await t.c.update(w.chatId, { mode: 'plan' })
    assert.deepEqual(t.c.list().map((x) => x.id), [mine.id])
    assert.deepEqual(told.map((e: any) => e.id), [mine.id]) // the open Chat list is never told of it either
    assert.deepEqual((await t.workers.list()).map((x) => x.id), ['explain-the-timeline'])
    // Its conversation stays reachable from the worker.
    const detail = await t.workers.get('explain-the-timeline')
    assert.equal(detail?.chatId, w.chatId)
    assert.deepEqual(t.c.get(w.chatId).messages.slice(0, 2).map((m) => [m.role, m.text]), [['user', 'explain it'], ['assistant', 'on it']])
  } finally {
    t.done()
  }
})

test("a worker's news goes to the Assistant, naming its role; a parent in the request is ignored (workers don't start workers)", async () => {
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG === 'fmt-tests') await fleet('status', 'done', 'all 4 items')
    return { text: 'ok', sessionId: 's' }
  })
  try {
    const m = await t.workers.start({ persona: '-', title: 'Manager', folder: '/h/dev', brief: 'plan it' })
    await idle(t.c, m.chatId)
    const d = await t.workers.start({ persona: 'developer', title: 'Fmt tests', folder: '/h/dev', brief: 'do it', parent: 'manager' } as any)
    assert.equal((d as any).parent, undefined)
    assert.equal(t.c.get(d.chatId).worker!.slug, 'fmt-tests')
    assert.equal((t.c.get(d.chatId).worker as any).parent, undefined)
    await idle(t.c, d.chatId)
    await t.workers.watch()
    assert.match(readFileSync(join(t.dir, 'events.log'), 'utf8'), / fmt-tests reported: done: all 4 items \[no proof: reported with fleet status\] \[developer started by assistant\]\n$/)
    assert.ok(t.calls.every((c) => !c.prompt.startsWith('[fleet event]') || !c.env?.FLEET_SLUG), 'no worker is woken with another worker\'s news')
  } finally {
    t.done()
  }
})

test('inside a worker, fleet start, send, restart and stop are refused; the Assistant\'s start sends no parent; fleet wait is gone', async () => {
  const { createServer } = await import('node:http')
  const { writeFileSync } = await import('node:fs')
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      bodies.push(JSON.parse(data || '{}'))
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'fmt-tests', role: 'developer', model: 'Sonnet 5.5', dir: '/h/dev' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const dir = tempDir('limeade-test-start-')
  try {
    writeFileSync(join(dir, 'key'), 'k\n')
    writeFileSync(join(dir, 'brief.md'), 'do it')
    const env = { ...process.env, FLEET_HOME: dir, LIMEADE_NODE: process.execPath, LIMEADE_HUB: `http://127.0.0.1:${(server.address() as any).port}`, LIMEADE_CONFIG: dir }
    const inWorker = { env: { ...env, FLEET_SLUG: 'manager' } }
    for (const args of [['start', 'developer', 'Fmt tests', dir, join(dir, 'brief.md')], ['send', 'fmt-tests', 'hi'], ['restart', 'fmt-tests'], ['stop', 'fmt-tests']]) {
      await assert.rejects(run(FLEET, args, inWorker), new RegExp(`fleet ${args[0]} is for the Assistant: a worker can't start, steer or stop workers`))
    }
    assert.equal(bodies.length, 0, 'nothing reached the hub')
    await run(FLEET, ['start', 'developer', 'Fmt tests', dir, join(dir, 'brief.md')], { env: { ...env, FLEET_SLUG: '' } })
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].parent, undefined)
    // A worker still reports with fleet status (the fallback when it has no limeade tools).
    assert.match((await run(FLEET, ['status', 'working', 'on it'], inWorker)).stdout, /recorded for manager/)
    assert.doesNotMatch((await run(FLEET, ['wait', 'fmt-tests'], inWorker)).stdout, /no news/)
    assert.doesNotMatch((await run(FLEET, ['help'], { env })).stdout, /fleet wait/)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- the no-report fallbacks (control-plane design §6) ----------

const events = (dir: string) => readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n').filter(Boolean)
/**
 * Waits for the hub's follow-up to land. idle() alone can't: between a turn's end and the nudge turn it
 * starts, the chat is briefly not busy, and the nudge turn's own `fleet` call takes ~80 ms.
 */
const until = async (ok: () => boolean) => { for (let i = 0; i < 300 && !ok(); i++) await settle() }
const hasEvents = (dir: string) => existsSync(join(dir, 'events.log')) && events(dir).length > 0

test('why a turn ended, and the last 400 characters of what it said', () => {
  assert.equal(endReason(null), 'ended normally')
  assert.equal(endReason("That didn't finish: it ran for more than 30 min, so it was stopped"), 'failed: it ran for more than 30 min, so it was stopped')
  assert.equal(endReason('timed out after 480 min'), 'timed out')
  assert.equal(endReason("That didn't work: Claude Code exited with code 1"), 'runtime exited')
  assert.equal(endReason("That didn't finish: You've hit your limit · resets 5pm"), "failed: You've hit your limit · resets 5pm")
  assert.equal(noReportText('ended normally', 'all\n  done'), 'ended normally. Last reply: "all done"')
  const long = `${'a'.repeat(500)}END`
  assert.equal(noReportText('timed out', long), `timed out. Last reply: "…${long.slice(-400)}"`)
})

test('the implicit ack handles only that worker\'s handed events; the cursor moves over every handled one in a row', () => {
  const lines = ['1 t a reported: done: x', '2 t b reported: blocked: y', '3 t a stuck: z', '4 t a reported: done: later']
  // Handed through 3: a's 1 and 3 are handled, b's 2 holds the cursor at 1, a's 4 isn't handed yet.
  const first = ackWorker(lines, 'a', 0, 3, new Set())
  assert.deepEqual(first, { cursor: 1, handled: [3] })
  // Then b: the cursor runs on over 3 to 3.
  assert.deepEqual(ackWorker(lines, 'b', first.cursor, 3, new Set(first.handled)), { cursor: 3, handled: [] })
})

test('a nudged worker that then reports is no "stopped without reporting" event', async () => {
  const t = setup(async (req, fleet) => {
    if (!req.env?.FLEET_SLUG) return { text: 'ok', sessionId: 'a' }
    if (req.prompt === REPORT_NUDGE) await fleet('status', 'done', 'wrote it')
    return { text: 'wrote it', sessionId: 'w' }
  })
  try {
    const w = await t.workers.start({ persona: '-', title: 'Forgetful', folder: '/h/dev', brief: 'go' })
    await until(() => t.calls.some((r) => r.prompt === REPORT_NUDGE) && !t.c.get(w.chatId).busy)
    await t.workers.watch()
    const got = events(t.dir)
    assert.equal(got.length, 1)
    assert.match(got[0]!, / forgetful reported: done: wrote it/)
  } finally {
    t.done()
  }
})

test('a quiet turn is nudged once; when that gets no report either, the Assistant hears its last report still said working', async () => {
  const t = setup(async (req, fleet) => {
    if (!req.env?.FLEET_SLUG) return { text: 'ok', sessionId: 'a' }
    await fleet('status', 'working', 'starting')
    return { text: 'I will now wait for CI', sessionId: 'w' }
  })
  try {
    const w = await t.workers.start({ persona: '-', title: 'Waiter', folder: '/h/dev', brief: 'go' })
    await until(() => hasEvents(t.dir))
    assert.equal(t.calls.filter((r) => r.prompt === REPORT_NUDGE).length, 1)
    assert.match(events(t.dir)[0]!, / waiter stopped without reporting: ended normally with its last report still saying working\. Last reply: "I will now wait for CI I will now wait for CI"/)
  } finally {
    t.done()
  }
})

test('a tool report is an event at once, and a fleet status report made just before a stop is never lost', async () => {
  const t = setup(async (req) => ({ text: 'ok', sessionId: req.env?.FLEET_SLUG ? 'w' : 'a' }))
  const status = (slug: string, line: string) => run(FLEET, ['status', ...line.split('|')], { env: { ...process.env, FLEET_HOME: t.dir, LIMEADE_NODE: process.execPath, FLEET_SLUG: slug } })
  try {
    const a = await t.workers.start({ persona: '-', title: 'Alpha', folder: '/h/dev', brief: 'go' })
    const b = await t.workers.start({ persona: '-', title: 'Beta', folder: '/h/dev', brief: 'go' })
    await idle(t.c, a.chatId)
    await idle(t.c, b.chatId)
    await settle()
    const before = events(t.dir).length
    // The report tool's line is told now: no fleet tick needed.
    await t.workers.report('alpha', { state: 'blocked', text: 'no key' })
    assert.match(events(t.dir).at(-1)!, / alpha reported: blocked: no key/)
    // `fleet status done` then a stop 2 s later, before any tick: still told.
    await status('beta', 'done|hello.txt written')
    await t.workers.stop('beta')
    assert.match(events(t.dir).at(-1)!, / beta reported: done: hello.txt written/)
    assert.equal(events(t.dir).length, before + 2)
    await t.workers.watch()
    assert.equal(events(t.dir).length, before + 2) // told once
  } finally {
    t.done()
  }
})

test("answering a worker acks its handed events; what's left unhandled is put to the Assistant once more, then not again", async () => {
  const t = setup(async (req, fleet) => {
    if (!req.env?.FLEET_SLUG) return { text: '**TL;DR:** noted', sessionId: 'a' }
    if (!/answer/.test(req.prompt)) await fleet('status', 'needs-decision', `${req.env.FLEET_SLUG}: blue or green?`)
    return { text: 'asked', sessionId: 'w' }
  })
  try {
    const a = await t.workers.start({ persona: '-', title: 'Alpha', folder: '/h/dev', brief: 'go' })
    const b = await t.workers.start({ persona: '-', title: 'Beta', folder: '/h/dev', brief: 'go' })
    await idle(t.c, a.chatId)
    await idle(t.c, b.chatId)
    await t.workers.watch()
    assert.equal(events(t.dir).length, 2)
    assert.equal(await t.c.checkFleet(), true)
    await idle(t.c, 'assistant')
    await settle()
    // The Assistant answers alpha (but forgets the ack): alpha's event is handled, beta's isn't.
    await t.workers.send('alpha', 'answer: blue')
    const fleet = (...args: string[]) => run(FLEET, args, { env: { ...process.env, FLEET_HOME: t.dir, LIMEADE_NODE: process.execPath, FLEET_SLUG: '' } })
    // (Its answer turn's own news comes after, as event 3.)
    const open = (await fleet('events')).stdout.trim().split('\n').filter((l) => Number.parseInt(l, 10) <= 2)
    assert.equal(open.length, 1)
    assert.match(open[0]!, /^2 .* beta reported: needs-decision/)
    // The turn that was handed them ended before that send, so both were left unhandled then; alpha's is handled now.
    // An Assistant turn the hub has run (its prompt reads a file or two first, so it may not look busy at once).
    const ask = async (text: string) => {
      await t.c.send('assistant', text)
      while (!t.calls.some((r) => !r.env?.FLEET_SLUG && r.prompt.endsWith(text))) await settle()
      await idle(t.c, 'assistant')
    }
    await ask('anything new?')
    const said = () => t.calls.filter((r) => !r.env?.FLEET_SLUG).at(-1)!.prompt
    const next = said()
    assert.match(next, /Still unhandled from your last turn[^\n]*\n\d+ \S+ beta reported: needs-decision/)
    assert.doesNotMatch(next, /alpha reported/)
    // Once only: after that, the owed list's reminders take over.
    await ask('and now?')
    assert.match(said(), /and now\?/)
    assert.doesNotMatch(said(), /Still unhandled/)
  } finally {
    t.done()
  }
})

const proofOf = (results: ('pass' | 'fail')[]) => ({
  at: 'now', line: '', summary: 'done', files: [], notChecked: ['nothing'],
  checks: results.map((result, i) => ({ what: `check ${i}`, result })),
})

test('a done whose proof passed closes its worker when the turn ends; the Assistant is still told, and one with a failed check stays open', async () => {
  const t = setup(async (req) => {
    const slug = req.env?.FLEET_SLUG
    if (slug && req.prompt === 'go') {
      await t.workers.report(slug, { state: 'done', outcome: `${slug} finished`, leftOpen: [], proof: proofOf(slug === 'good' ? ['pass', 'pass'] : ['pass', 'fail']) } as any)
      return { text: 'Done.', sessionId: slug }
    }
    return { text: 'ok', sessionId: slug ?? 'a' }
  })
  try {
    const good = await t.workers.start({ persona: '-', title: 'Good', folder: '/h/dev', brief: 'go' })
    const bad = await t.workers.start({ persona: '-', title: 'Bad', folder: '/h/dev', brief: 'go' })
    await idle(t.c, good.chatId)
    await idle(t.c, bad.chatId)
    await until(() => !!t.c.get(good.chatId).worker?.stopped)
    assert.deepEqual((await t.workers.list()).map((w) => w.id), ['bad'])
    const told = events(t.dir)
    assert.match(told.find((l) => / good reported: done/.test(l))!, /no worker_stop needed/)
    assert.doesNotMatch(told.find((l) => / bad reported: done/.test(l))!, /no worker_stop needed/)
    // Stopping it again (an Assistant that still calls worker_stop) is harmless.
    await t.workers.stop('good')
  } finally {
    t.done()
  }
})

for (const closeFailed of [true, false]) {
  test(`a worker that reports failed is ${closeFailed ? 'closed by the hub in router mode' : 'left for the Assistant to stop'}`, async () => {
    const t = setup(async (req) => {
      const slug = req.env?.FLEET_SLUG
      if (slug && req.prompt === 'go') await t.workers.report(slug, { state: 'failed', text: 'The API is down, gave up' } as any)
      return { text: 'ok', sessionId: slug ?? 'a' }
    }, undefined, { closeFailed })
    try {
      const w = await t.workers.start({ persona: '-', title: 'Gave up', folder: '/h/dev', brief: 'go' })
      await idle(t.c, w.chatId)
      if (closeFailed) await until(() => !!t.c.get(w.chatId).worker?.stopped)
      else assert.deepEqual((await t.workers.list()).map((x) => x.id), ['gave-up'])
    } finally {
      t.done()
    }
  })
}

test('a worker told more after its done stays open', async () => {
  let sent = false
  const t = setup(async (req) => {
    const slug = req.env?.FLEET_SLUG
    if (slug && req.prompt === 'go') {
      await t.workers.report(slug, { state: 'done', outcome: 'finished', leftOpen: [], proof: proofOf(['pass']) } as any)
      await t.workers.send(slug, 'one more thing')
      sent = true
    }
    return { text: 'ok', sessionId: slug ?? 'a' }
  })
  try {
    const w = await t.workers.start({ persona: '-', title: 'More', folder: '/h/dev', brief: 'go' })
    await until(() => sent)
    await idle(t.c, w.chatId)
    await settle()
    assert.deepEqual((await t.workers.list()).map((x) => x.id), ['more'])
  } finally {
    t.done()
  }
})

test('with orNoRole, a role that does not exist starts the worker with none and says so', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    const w = await t.workers.start({ persona: 'nobody', title: 'X', folder: '/h/dev', brief: 'b', orNoRole: true })
    assert.equal(w.droppedRole, 'nobody')
    assert.ok(!w.agent)
    const real = await t.workers.start({ persona: 'developer', title: 'Y', folder: '/h/dev', brief: 'b', orNoRole: true })
    assert.equal(real.droppedRole, undefined)
    // The Assistant's own role is never a worker's, even though its file exists.
    const self = await t.workers.start({ persona: 'assistant', title: 'Z', folder: '/h/dev', brief: 'b', orNoRole: true })
    assert.equal(self.droppedRole, 'assistant')
    assert.equal(self.role ?? null, null)
    await assert.rejects(t.workers.start({ persona: 'assistant', title: 'W', folder: '/h/dev', brief: 'b' }), /isn't for workers/)
    assert.equal(real.agent, 'developer')
  } finally {
    t.done()
  }
})

test("a hub that pins workers to the Assistant's model starts every worker on it, whatever the role or the start asked", async () => {
  const roles = { choose: async () => ({ engine: 'claude', model: 'claude:sonnet', defaulted: false }), started: async () => {}, escalated: () => {} }
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }), undefined, { onAssistantModel: true, roles: roles as any })
  try {
    await t.c.update('assistant', { model: 'claude:haiku' })
    const asked = await t.workers.start({ persona: 'developer', title: 'A', folder: '/h/dev', brief: 'b', model: 'claude:opus' })
    assert.equal(asked.modelId, 'claude:haiku')
    assert.equal(asked.pinnedFrom, 'claude:opus')
    const plain = await t.workers.start({ persona: 'developer', title: 'B', folder: '/h/dev', brief: 'b' })
    assert.equal(plain.modelId, 'claude:haiku', "not the role's combo")
    assert.equal(plain.pinnedFrom, undefined)
  } finally {
    t.done()
  }
  // Without the pin, the role's combo decides as before.
  const u = setup(async () => ({ text: 'ok', sessionId: 's' }), undefined, { roles: roles as any })
  try {
    await u.c.update('assistant', { model: 'claude:haiku' })
    assert.equal((await u.workers.start({ persona: 'developer', title: 'C', folder: '/h/dev', brief: 'b' })).modelId, 'claude:sonnet')
  } finally {
    u.done()
  }
})
