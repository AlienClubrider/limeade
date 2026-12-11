// Built-in workers end to end inside the hub: the Assistant starts one, it reports with the bundled
// `fleet` command, and what needs the Assistant lands in events.log and wakes it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import { workerSlug } from '../src/domain/fleet.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, Notice, NoticeLog, TurnRequest, TurnResult } from '../src/ports.ts'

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
function setup(reply: (req: TurnRequest, fleet: (...args: string[]) => Promise<string>) => Promise<TurnResult>, now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-fleet-'))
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
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async (id) => id === 'developer', ...(now ? { now } : {}) })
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
    await idle(t.c, w.chatId)
    await t.workers.watch()
    const events = readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n')
    assert.equal(events.length, 1)
    assert.match(events[0]!, /^1 \S+Z dark-theme reported: done: dark theme added, tests pass \[developer started by assistant\]$/)
    assert.equal(await t.c.checkFleet(), true)
    await idle(t.c, 'assistant')
    const wake = t.calls.at(-1)!
    assert.match(wake.prompt, /\[fleet event\] Fleet events \(handle each, then fleet ack\):\n1 .* dark-theme reported: done/)
    const listed = await t.workers.list()
    assert.deepEqual(listed.map((x) => [x.id, x.state, x.now, x.agent]), [['dark-theme', 'done', 'dark theme added, tests pass', 'developer']])
    // Seen once: the next look adds nothing.
    await t.workers.watch()
    assert.equal(readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n').length, 1)
  } finally {
    t.done()
  }
})

test('a worker turn that ends without a report, or fails, is an event too; a stopped worker leaves the list', async () => {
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
    assert.match(events[0]!, / quiet-one idle: finished a turn without a status line \[worker started by assistant\]$/)
    assert.match(events[1]!, / quiet-one stopped: the turn failed: .*model went away/)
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
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-fleet-'))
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
    assert.deepEqual(t.c.get(w.chatId).messages.map((m) => [m.role, m.text]), [['user', 'explain it'], ['assistant', 'on it']])
  } finally {
    t.done()
  }
})

test('a worker started by another worker reports to it (woken when idle), not to the Assistant', async () => {
  let later = 0
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG === 'fmt-tests') {
      await fleet('status', 'done', 'all 4 items, tests pass')
      return { text: 'Done.', sessionId: 'c' }
    }
    if (req.env?.FLEET_SLUG === 'manager') {
      if (req.prompt.startsWith('[fleet event]')) await fleet('status', 'done', 'checked the developer\'s work')
      else await fleet('status', 'paused', 'waiting for fmt-tests')
      return { text: 'ok', sessionId: 'm' }
    }
    return { text: '[quiet] ok', sessionId: 'a' }
  }, () => Date.now() + later)
  try {
    const m = await t.workers.start({ persona: '-', title: 'Manager', folder: '/h/dev', brief: 'plan it' })
    await idle(t.c, m.chatId)
    const d = await t.workers.start({ persona: 'developer', title: 'Fmt tests', folder: '/h/dev', brief: 'do it', parent: 'manager' })
    assert.equal(d.parent, 'manager')
    await idle(t.c, d.chatId)
    await t.workers.watch()
    await settle()
    await idle(t.c, m.chatId)
    // The manager was woken with its developer's report, named with its role and parent.
    const woke = t.calls.filter((c) => c.env?.FLEET_SLUG === 'manager').at(-1)!
    assert.match(woke.prompt, /^\[fleet event\] News from workers you started.*\n1 \S+ fmt-tests reported: done: all 4 items, tests pass \[developer started by manager\]$/)
    assert.ok(t.c.get(m.chatId).messages.some((x) => x.role === 'event' && x.text === 'Fmt tests · developer started by manager: done'))
    await t.workers.watch()
    // The Assistant hears only from the manager.
    const events = readFileSync(join(t.dir, 'events.log'), 'utf8').trim().split('\n')
    assert.ok(events.every((l) => !/^\d+ \S+ fmt-tests /.test(l)), events.join('\n'))
    assert.match(events.at(-1)!, / manager reported: done: checked the developer's work \[worker started by assistant\]$/)
    assert.deepEqual((await t.workers.list()).map((w) => [w.id, w.parent]).sort(), [['fmt-tests', 'manager'], ['manager', null]])
    // A done worker the manager hasn't stopped is the manager's to clear, not the Assistant's.
    later = 2 * 60 * 60_000
    assert.deepEqual((await t.workers.owed()).map((o) => o.slug), ['manager'])
  } finally {
    t.done()
  }
})

test('fleet wait returns a child\'s report to its parent, which is then not woken with it again', async () => {
  process.env.FLEET_WAIT_POLL_MS = '40'
  let waited = ''
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG === 'fmt-tests') {
      await new Promise((r) => setTimeout(r, 150))
      await fleet('status', 'done', 'all 4 items')
      return { text: 'Done.', sessionId: 'c' }
    }
    if (req.env?.FLEET_SLUG === 'manager') {
      await t.workers.start({ persona: 'developer', title: 'Fmt tests', folder: '/h/dev', brief: 'do it', parent: 'manager' })
      waited = await fleet('wait', 'fmt-tests', '--timeout', '20')
      await fleet('status', 'done', 'checked it')
      return { text: 'ok', sessionId: 'm' }
    }
    return { text: '[quiet] ok', sessionId: 'a' }
  })
  const tick = setInterval(() => void t.workers.watch().catch(() => undefined), 25)
  try {
    const m = await t.workers.start({ persona: '-', title: 'Manager', folder: '/h/dev', brief: 'plan it' })
    await idle(t.c, m.chatId)
    await settle()
    await idle(t.c, m.chatId)
    assert.match(waited, /^1 \S+ fmt-tests reported: done: all 4 items \[developer started by manager\]\n$/)
    assert.equal(t.calls.filter((c) => c.env?.FLEET_SLUG === 'manager').length, 1, 'had it from fleet wait: no second wake')
    // Nothing new: wait says so and how the worker is doing, then can be run again.
    const again = (await run(FLEET, ['wait', 'fmt-tests', '--timeout', '0'], { env: { ...process.env, FLEET_HOME: t.dir, FLEET_SLUG: 'manager', LIMEADE_NODE: process.execPath, LIMEADE_HUB: 'http://127.0.0.1:9', LIMEADE_CONFIG: t.dir } })).stdout
    assert.match(again, /^no news from fmt-tests \(Limeade isn't answering/)
    await assert.rejects(run(FLEET, ['wait', 'fmt-tests'], { env: { ...process.env, FLEET_HOME: t.dir, FLEET_SLUG: '', LIMEADE_NODE: process.execPath } }), /fleet wait is for a worker/)
  } finally {
    clearInterval(tick)
    delete process.env.FLEET_WAIT_POLL_MS
    t.done()
  }
})

test("a child whose parent stopped reports to the Assistant, still naming who started it", async () => {
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG === 'fmt-tests') await fleet('status', 'done', 'all 4 items')
    return { text: 'ok', sessionId: 's' }
  })
  try {
    const m = await t.workers.start({ persona: '-', title: 'Manager', folder: '/h/dev', brief: 'plan it' })
    await idle(t.c, m.chatId)
    const d = await t.workers.start({ persona: 'developer', title: 'Fmt tests', folder: '/h/dev', brief: 'do it', parent: 'manager' })
    await t.workers.stop('manager')
    await idle(t.c, d.chatId)
    await t.workers.watch()
    assert.match(readFileSync(join(t.dir, 'events.log'), 'utf8'), / fmt-tests reported: done: all 4 items \[developer started by manager\]\n$/)
    // A parent that isn't an open worker isn't recorded.
    const e = await t.workers.start({ persona: 'developer', title: 'Orphan', folder: '/h/dev', brief: 'x', parent: 'manager' })
    assert.equal(e.parent, null)
  } finally {
    t.done()
  }
})

test('fleet start from inside a worker names it as the new worker\'s parent; the Assistant\'s names none', async () => {
  const { createServer } = await import('node:http')
  const { writeFileSync } = await import('node:fs')
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      bodies.push(JSON.parse(data))
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'fmt-tests', role: 'developer', model: 'Sonnet 5.5', dir: '/h/dev' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-start-'))
  try {
    writeFileSync(join(dir, 'key'), 'k\n')
    writeFileSync(join(dir, 'brief.md'), 'do it')
    const env = { ...process.env, FLEET_HOME: dir, LIMEADE_NODE: process.execPath, LIMEADE_HUB: `http://127.0.0.1:${(server.address() as any).port}`, LIMEADE_CONFIG: dir }
    await run(FLEET, ['start', 'developer', 'Fmt tests', dir, join(dir, 'brief.md')], { env: { ...env, FLEET_SLUG: 'manager' } })
    await run(FLEET, ['start', 'developer', 'Fmt tests', dir, join(dir, 'brief.md')], { env: { ...env, FLEET_SLUG: '' } })
    assert.equal(bodies[0].parent, 'manager')
    assert.equal(bodies[1].parent, undefined)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
