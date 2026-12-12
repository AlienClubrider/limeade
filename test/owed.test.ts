// What the Assistant owes its workers: the rules (domain), and the hub carrying them out (header on every
// Assistant turn, reminders, stall nudges, a bare `fleet ack` that never skips an undelivered event).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import { NUDGE, REPORT_NUDGE, nudgeDue, owedHeader, owedItems, reminderDue, type OwedWorker } from '../src/domain/owed.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, Notice, NoticeLog, TurnRequest, TurnResult } from '../src/ports.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-01T00:00:00Z')
const w = (o: Partial<OwedWorker> & Pick<OwedWorker, 'slug'>): OwedWorker => ({ busy: false, last: null, toldAt: null, idleSince: null, nudgedAt: null, ...o })
const st = (state: string, at: number, text = 'x') => ({ state, at, text })

test('owed: an unanswered question or block, a stalled worker, a done one left open; oldest first', () => {
  const now = T0 + 10 * 60 * MIN
  const items = owedItems([
    w({ slug: 'asks', last: st('needs-decision', T0 + 60 * MIN, 'which colour?') }),
    w({ slug: 'answered', last: st('blocked', T0), toldAt: T0 + MIN }),
    w({ slug: 'stalled', last: st('working', T0), idleSince: T0 + 30 * MIN }),
    w({ slug: 'just-idle', last: st('working', T0), idleSince: now - 10 * MIN }),
    w({ slug: 'busy', busy: true, last: st('needs-decision', T0) }),
    w({ slug: 'done-open', last: st('done', T0 + 5 * MIN) }),
    w({ slug: 'done-fresh', last: st('done', now - 5 * MIN) }),
    w({ slug: 'followed-up', last: st('done', T0), toldAt: now - 10 * MIN }),
    w({ slug: 'failed', last: st('failed', T0) }),
    w({ slug: 'new', last: null }),
  ], now)
  assert.deepEqual(items.map((i) => [i.slug, i.kind]), [['done-open', 'done'], ['stalled', 'stalled'], ['asks', 'needs']])
  const head = owedHeader(items, now)
  assert.match(head, /^Owed: 3 workers waiting on you/)
  assert.deepEqual(head.split('\n').slice(1), [
    '- done-open · done, not stopped · 9h: x',
    '- stalled · stalled · 9h: x',
    '- asks · needs-decision · 9h: which colour?',
  ])
  assert.equal(owedHeader([], now), '')
})

test('paused: back after 4 h when the wait is on the Assistant, a result, a forward, or nobody named', () => {
  const now = T0 + 5 * 60 * MIN
  const p = (slug: string, text: string, o: Partial<OwedWorker> = {}) => w({ slug, last: st('paused', T0, text), ...o })
  const items = owedItems([
    p('result', "Waiting for the 'tap counting check' result. Left open: that check (dev)"),
    p('assistant', 'Draft ready, waiting on the Assistant to pick a developer'),
    p('forward', 'Copy done; assistant forwards it to the writer'),
    p('nobody', 'Paused until the store review settles'),
    p('named', "Apple rejected 2.1, waiting on Sam's video link"),
    p('with', 'Pinterest with Sam; 19 Dec indexing check'),
    p('vendor', 'Waiting for Apple review'),
    p('steered', 'Paused until the store review settles', { toldAt: T0 + MIN }),
    p('fresh', 'Paused until the store review settles', { last: st('paused', now - 3 * 60 * MIN, 'Paused until later') }),
  ], now)
  assert.deepEqual(items.map((i) => [i.slug, i.kind]), [['result', 'paused'], ['assistant', 'paused'], ['forward', 'paused'], ['nobody', 'paused']])
  assert.match(owedHeader(items, now), /- nobody · paused 4h\+, wait is on you · 5h: Paused until/)
})

test('a question asked again after an answer is owed again', () => {
  const items = owedItems([w({ slug: 'a', last: st('needs-decision', T0 + 2 * MIN), toldAt: T0 + MIN })], T0 + 3 * MIN)
  assert.deepEqual(items.map((i) => i.since), [T0 + 2 * MIN])
})

test('nudge: idle over 60 min while working, at most once per 6 h', () => {
  const quiet = w({ slug: 'q', last: st('working', T0), idleSince: T0 })
  assert.equal(nudgeDue(quiet, T0 + 59 * MIN), false)
  assert.equal(nudgeDue(quiet, T0 + 61 * MIN), true)
  assert.equal(nudgeDue({ ...quiet, nudgedAt: T0 + 61 * MIN }, T0 + 5 * 60 * MIN), false)
  assert.equal(nudgeDue({ ...quiet, nudgedAt: T0 + 61 * MIN }, T0 + 7 * 60 * MIN + 2 * MIN), true)
  assert.equal(nudgeDue({ ...quiet, busy: true }, T0 + 61 * MIN), false)
  assert.equal(nudgeDue({ ...quiet, last: st('needs-decision', T0) }, T0 + 61 * MIN), false)
})

test('reminder: after 2 h owed, then every 2 h; a new item starts over', () => {
  const [item] = owedItems([w({ slug: 'a', last: st('blocked', T0) })], T0 + 3 * 60 * MIN)
  assert.equal(reminderDue(item!, null, T0 + 119 * MIN), false)
  assert.equal(reminderDue(item!, null, T0 + 121 * MIN), true)
  assert.equal(reminderDue(item!, T0 + 121 * MIN, T0 + 200 * MIN), false)
  assert.equal(reminderDue(item!, T0 + 121 * MIN, T0 + 242 * MIN), true)
  assert.equal(reminderDue(item!, T0 - MIN, T0 + 121 * MIN), true) // the reminder was for an older item
})

// ---------- the hub ----------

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

const folders = { home: '/h', resolve: async (p: string) => (p.startsWith('/h/') ? p : null), list: async () => [], search: async () => [] }

function setup(worker: (req: TurnRequest, fleet: (...args: string[]) => Promise<string>) => Promise<TurnResult>) {
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-owed-'))
  const records = new FleetDir(dir)
  const calls: TurnRequest[] = []
  const notices = new MemNotices()
  const fleet = (env: Record<string, string> = {}) => async (...args: string[]) =>
    (await run(FLEET, args, { env: { ...process.env, FLEET_HOME: dir, LIMEADE_NODE: process.execPath, FLEET_SLUG: '', ...env } })).stdout
  const engine = {
    run: async (req: TurnRequest) => {
      calls.push(req)
      return req.env?.FLEET_SLUG ? worker(req, fleet(req.env)) : { text: '**TL;DR:** noted', sessionId: 'a-1' }
    },
  }
  const c = new Conversations({
    store: new MemStore(), notices, engines: { claude: engine, local: engine }, fleet: records, fleetMode: new HubFleetMode(),
    claudeVersions: { get: () => ({}), set: async () => {} }, defaultChatModel: 'claude:opus', folders, defaultFolder: '/h/dev', fleetNotes: { kind: 'builtin' },
  })
  const clock = { at: Date.now() }
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async () => true, now: () => clock.at })
  c.setOwed(async () => owedHeader(await workers.owed(), clock.at))
  const assistantPrompts = () => calls.filter((r) => !r.env?.FLEET_SLUG).map((r) => r.prompt)
  return { c, workers, records, dir, calls, notices, clock, fleet: fleet(), assistantPrompts, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const idle = (c: Conversations, id: string) =>
  new Promise<void>((resolve) => {
    const check = () => (c.get(id).busy ? setTimeout(check, 5) : resolve())
    check()
  })
const settle = () => new Promise((r) => setTimeout(r, 30))
const events = (dir: string) => readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n')

test('an unanswered question rides on every Assistant turn until the Assistant answers the worker', async () => {
  let turns = 0
  const t = setup(async (_req, fleet) => {
    if (turns++ === 0) await fleet('status', 'needs-decision', 'blue or green?')
    return { text: 'ok', sessionId: 'w-1' }
  })
  try {
    const wk = await t.workers.start({ persona: '-', title: 'Colours', folder: '/h/dev', brief: 'pick a colour' })
    await idle(t.c, wk.chatId)
    await t.workers.watch()
    assert.deepEqual((await t.workers.owed()).map((i) => [i.slug, i.kind]), [['colours', 'needs']])
    // The event's turn and his own message both carry it.
    assert.equal(await t.c.checkFleet(), true)
    await settle()
    await idle(t.c, 'assistant')
    await t.c.send('assistant', 'hello')
    await settle()
    await idle(t.c, 'assistant')
    const [woken, his] = t.assistantPrompts().slice(-2)
    assert.match(woken!, /Owed: 1 worker waiting on you[^\n]*\n- colours · needs-decision · 0m: blue or green\?\n\n\[fleet event\]/)
    assert.match(his!, /^Owed: 1 worker[\s\S]*\n\nhello$/)
    // His message in the thread is still just his words.
    assert.equal(t.c.get('assistant').messages.find((m) => m.role === 'user')?.text, 'hello')
    // Acking the event doesn't clear it; answering the worker does.
    await t.fleet('ack')
    assert.equal((await t.workers.owed()).length, 1)
    t.clock.at = Date.now()
    await t.workers.send('colours', 'blue')
    await idle(t.c, wk.chatId)
    assert.deepEqual(await t.workers.owed(), [])
  } finally {
    t.done()
  }
})

test('owed over 2 h: one reminder event, again after 2 h, and it never buzzes the user', async () => {
  const t = setup(async (_req, fleet) => {
    await fleet('status', 'blocked', 'no API key')
    return { text: 'ok', sessionId: 'w-1' }
  })
  try {
    const wk = await t.workers.start({ persona: '-', title: 'Keys', folder: '/h/dev', brief: 'b' })
    await idle(t.c, wk.chatId)
    await t.workers.watch()
    await t.c.checkFleet()
    await settle()
    await idle(t.c, 'assistant')
    const buzzed = t.notices.items.length
    const base = t.clock.at
    t.clock.at = base + 121 * MIN
    await t.workers.watch()
    await t.workers.watch()
    const reminders = () => events(t.dir).filter((l) => / owed reminder: /.test(l))
    assert.equal(reminders().length, 1)
    assert.match(reminders()[0]!, /still owed after 2h\+: keys · blocked · 2h: no API key$/)
    assert.equal(await t.c.checkFleet(), true)
    await settle()
    await idle(t.c, 'assistant')
    assert.match(t.assistantPrompts().at(-1)!, /owed reminder: still owed/)
    assert.equal(t.notices.items.length, buzzed)
    t.clock.at = base + 200 * MIN
    await t.workers.watch()
    assert.equal(reminders().length, 1)
    t.clock.at = base + 242 * MIN
    await t.workers.watch()
    assert.equal(reminders().length, 2)
  } finally {
    t.done()
  }
})

test('a worker idle over 60 min while working is restarted with the nudge, once per 6 h, and shows in owed', async () => {
  const t = setup(async (_req, fleet) => {
    await fleet('status', 'working', 'waiting on a monitor')
    return { text: 'waiting', sessionId: 'w-1' }
  })
  try {
    const wk = await t.workers.start({ persona: '-', title: 'Rebase', folder: '/h/dev', brief: 'b' })
    // Its turn ends on "working": the hub asks once for a report first (and it says "working" again).
    while (!t.calls.some((r) => r.prompt === REPORT_NUDGE)) await settle()
    await idle(t.c, wk.chatId)
    await settle()
    const base = t.clock.at
    t.clock.at = base + 31 * MIN
    assert.deepEqual((await t.workers.owed()).map((i) => [i.slug, i.kind]), [['rebase', 'stalled']])
    await t.workers.watch()
    assert.equal(t.calls.filter((r) => r.prompt === NUDGE).length, 0)
    t.clock.at = base + 61 * MIN
    await t.workers.watch()
    await idle(t.c, wk.chatId)
    assert.equal(t.calls.filter((r) => r.prompt === NUDGE).length, 1)
    // Still quiet afterwards: owed, marked nudged, and not nudged again within 6 h.
    t.clock.at = base + 3 * 60 * MIN
    await t.workers.watch()
    assert.equal(t.calls.filter((r) => r.prompt === NUDGE).length, 1)
    assert.match(owedHeader(await t.workers.owed(), t.clock.at), /rebase · stalled, nudged \d+h ago/)
    t.clock.at = base + 61 * MIN + 6 * 60 * MIN
    await t.workers.watch()
    await idle(t.c, wk.chatId)
    assert.equal(t.calls.filter((r) => r.prompt === NUDGE).length, 2)
  } finally {
    t.done()
  }
})

test('a bare fleet ack stops at the last event a turn was handed; fleet ack <seq> still goes anywhere', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 'w' }))
  try {
    await t.records.addEvent('a', 'reported', 'done: one')
    await t.records.addEvent('b', 'reported', 'done: two')
    // Before the hub has handed anything over, a bare ack acks the newest, as before.
    assert.equal(await t.fleet('ack'), 'acked through 2\n')
    writeFileSync(join(t.dir, 'cursor'), '0\n')
    await t.c.checkFleet()
    await settle()
    await idle(t.c, 'assistant')
    assert.equal(readFileSync(join(t.dir, 'delivered-seq'), 'utf8'), '2\n')
    // One more arrives while the Assistant is busy: its bare ack must not swallow it.
    await t.records.addEvent('c', 'reported', 'needs-decision: three')
    assert.equal(await t.fleet('ack'), 'acked through 2\n')
    assert.match(await t.fleet('events'), /^3 .* c reported: needs-decision: three\n$/)
    // Never backwards.
    assert.equal(await t.fleet('ack', '9'), 'acked through 9\n')
    assert.equal(await t.fleet('ack'), 'acked through 9\n')
  } finally {
    t.done()
  }
})
