// Built-in workers doing what a server's fleet scripts did: the same reports wake the Assistant, a quiet
// worker's turns are no news, a stuck one is said once, a worker restarts in its session, and a fleet
// script's session can move in (and back out).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Conversations, freshStart } from '../src/app/conversations.ts'
import { CARRY_ON, HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import { ScriptSessions } from '../src/adapters/script-sessions.ts'
import { turnLimit, writeLimit } from '../src/adapters/turn-files.ts'
import { progressStep, reportsToAssistant } from '../src/domain/fleet.ts'
import { latestSession, projectFolderName } from '../src/domain/workers.ts'
import { hubConfig } from '../src/config.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, Notice, NoticeLog, TurnRequest, TurnResult } from '../src/ports.ts'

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

function setup(reply: (req: TurnRequest) => Promise<TurnResult>) {
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-parity-'))
  const records = new FleetDir(dir)
  const calls: TurnRequest[] = []
  const engine = { run: async (req: TurnRequest) => (calls.push(req), reply(req)) }
  let clock = 0
  const c = new Conversations({
    store: new MemStore(), notices: new MemNotices(), engines: { claude: engine, local: engine }, fleet: records, fleetMode: new HubFleetMode(),
    claudeVersions: { get: () => ({}), set: async () => {} }, defaultChatModel: 'claude:opus', folders, defaultFolder: '/h/dev',
    fleetNotes: { kind: 'builtin' }, workerTurnTimeoutMs: 8 * 3600_000,
  })
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async (id) => id === 'developer', stuckMs: 1000, now: () => clock })
  const events = () => { try { return readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }
  const status = (slug: string, line: string) => {
    mkdirSync(join(dir, 'status'), { recursive: true })
    writeFileSync(join(dir, 'status', `${slug}.status`), `${line}\n`, { flag: 'a' })
  }
  return { c, workers, dir, calls, events, status, tick: (ms: number) => { clock += ms }, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const idle = (c: Conversations, id: string) => new Promise<void>((resolve) => {
  const check = () => (c.get(id).busy ? setTimeout(check, 5) : resolve())
  check()
})
const settle = () => new Promise((r) => setTimeout(r, 30))
/** Waits (up to 3 s) for the hub's own follow-ups, such as the report nudge's turn, to land. */
const until = async (ok: () => boolean) => { for (let i = 0; i < 300 && !ok(); i++) await settle() }

/** A turn that runs until it's stopped. */
const hang = (req: TurnRequest) => new Promise<TurnResult>((resolve) => req.signal.addEventListener('abort', () => resolve({ text: '', sessionId: req.sessionId ?? 'w-1' })))

test('the same status lines reach the Assistant as with fleet-watch: paused, and anything ready or waiting', () => {
  assert.equal(reportsToAssistant('paused', 'waiting on CI'), true)
  assert.equal(reportsToAssistant('working', 'PR ready for review'), true)
  assert.equal(reportsToAssistant('working', 'waiting for the build'), true)
  assert.equal(reportsToAssistant('working', 'step 2: tests'), false)
  for (const s of ['needs-decision', 'blocked', 'done', 'failed']) assert.equal(reportsToAssistant(s, 'x'), true)
})

test('a busy worker with nothing new is stuck once, and again only after it moved', () => {
  let p = progressStep(undefined, 'a', 0, 100)
  assert.equal(p.stuck, false)
  p = progressStep(p.next, 'a', 50, 100)
  assert.equal(p.stuck, false)
  p = progressStep(p.next, 'a', 100, 100)
  assert.equal(p.stuck, true)
  p = progressStep(p.next, 'a', 500, 100)
  assert.equal(p.stuck, false)
  p = progressStep(p.next, 'b', 600, 100)
  assert.equal(p.stuck, false)
  assert.equal(progressStep(p.next, 'b', 700, 100).stuck, true)
})

test("a worker's turns get the long worker limit; a paused report wakes the Assistant; a quiet worker's silent turn is no news", async () => {
  const t = setup(async (req) => ({ text: 'ok', sessionId: req.env?.FLEET_SLUG ? 'w-1' : 'a-1' }))
  try {
    const w = await t.workers.start({ persona: '-', title: 'Watch PRs', folder: '/h/dev', brief: 'watch' })
    await idle(t.c, w.chatId)
    await settle()
    assert.equal(t.calls[0]!.timeoutMs, 8 * 3600_000)
    // Nudged once for a report; the nudge's turn said nothing either, so the Assistant hears both replies.
    await until(() => t.events().length > 0)
    assert.match(t.events().at(-1)!, / watch-prs stopped without reporting: ended normally\. Last reply: "ok ok" \[worker started by assistant\]$/)
    writeFileSync(join(t.dir, 'quiet'), 'watch-prs\n')
    await t.workers.send('watch-prs', 'next')
    await idle(t.c, w.chatId)
    await settle()
    assert.equal(t.events().length, 1)
    t.status('watch-prs', '2026-12-03T10:00:00Z paused: waiting on CI until 11:00')
    await t.workers.watch()
    assert.match(t.events().at(-1)!, / watch-prs reported: paused: waiting on CI until 11:00 \[worker started by assistant\]$/)
    // The Assistant's own turn has no worker limit.
    await t.c.send('assistant', 'hi')
    await idle(t.c, 'assistant')
    assert.equal(t.calls.at(-1)!.timeoutMs, undefined)
  } finally {
    t.done()
  }
})

test("a turn that ends with the worker's last report still saying working is said like a quiet one", async () => {
  const t = setup(async (req) => {
    // Reports come once the turn is under way (the hub counts lines as it starts).
    if (req.env?.FLEET_SLUG) await settle().then(() => t.status(req.env!.FLEET_SLUG!, '2026-12-03T10:00:00Z working: started the build in the background'))
    return { text: "I'll report when it finishes", sessionId: 'w-1' }
  })
  try {
    const w = await t.workers.start({ persona: '-', title: 'Builder', folder: '/h/dev', brief: 'build' })
    await idle(t.c, w.chatId)
    await until(() => t.events().length > 0)
    assert.match(t.events().at(-1)!, / builder stopped without reporting: ended normally with its last report still saying working\. Last reply: "I'll report when it finishes I'll report when it finishes" \[worker started by assistant\]$/)
  } finally {
    t.done()
  }
})

test('a stuck worker is said once; restart ends its turn and carries on in the same session without an idle event', async () => {
  let n = 0
  const t = setup(async (req) => (req.env?.FLEET_SLUG && n++ === 0 ? hang(req) : { text: 'carrying on', sessionId: 'w-1' }))
  try {
    const w = await t.workers.start({ persona: '-', title: 'Long job', folder: '/h/dev', brief: 'go' })
    await settle()
    assert.equal(t.c.get(w.chatId).busy, true)
    await t.workers.watch()
    t.tick(1500)
    await t.workers.watch()
    t.tick(1500)
    await t.workers.watch()
    const stuck = t.events().filter((l) => / long-job stuck: /.test(l))
    assert.equal(stuck.length, 1)
    await t.workers.restart('long-job', '')
    await idle(t.c, w.chatId)
    await until(() => t.events().some((l) => / long-job stopped without reporting: /.test(l)))
    const carried = t.calls.find((r) => r.prompt === CARRY_ON)!
    assert.equal(carried.sessionId, 'w-1')
    assert.equal(t.events().filter((l) => / long-job stopped without reporting: /.test(l)).length, 1) // the carried-on turn's, not the stopped one's
    assert.deepEqual((await t.workers.list()).map((x) => x.id), ['long-job'])
  } finally {
    t.done()
  }
})

test("a fleet script's session moves in as a worker that resumes it; its old reports aren't news again", async () => {
  const t = setup(async (req) => ({ text: 'back', sessionId: req.sessionId ?? 'new' }))
  const session = '0b8f6a0e-1111-4222-8333-944455556666'
  try {
    t.status('cc-weekly-plan', '2026-12-01T10:00:00Z done: weekly plan written')
    const w = await t.workers.adopt!({ slug: 'cc-weekly-plan', title: 'Weekly plan', role: 'developer', folder: '/h/notes', session })
    assert.equal(w.id, 'cc-weekly-plan')
    assert.equal(w.session, session)
    assert.equal(w.agent, 'developer')
    await t.workers.watch()
    assert.deepEqual(t.events(), [])
    assert.equal(t.calls.length, 0) // nothing runs until it's sent something
    await t.workers.send('cc-weekly-plan', 'next week please')
    await idle(t.c, w.chatId)
    assert.equal(t.calls[0]!.sessionId, session)
    assert.equal(t.calls[0]!.agent, 'developer')
    assert.equal(t.calls[0]!.env?.FLEET_SLUG, 'cc-weekly-plan')
    await assert.rejects(t.workers.adopt!({ slug: 'cc-weekly-plan', title: 'X', folder: '/h/notes', session }), /already a worker/)
    await assert.rejects(t.workers.adopt!({ slug: 'x', title: 'X', folder: '/h/notes', session: 'nope' }), /session id/)
    await assert.rejects(t.workers.adopt!({ slug: 'x', title: 'X', role: 'nobody', folder: '/h/notes', session }), /no agent named/)
  } finally {
    t.done()
  }
})

test("a moved-in session's reports after the scripts' watcher last looked are news", async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    t.status('cc-late', '2026-12-03T10:00:00Z working: on it')
    mkdirSync(join(t.dir, 'watch'), { recursive: true })
    writeFileSync(join(t.dir, 'watch', 'cc-late.lines'), '1\n')
    t.status('cc-late', '2026-12-03T11:00:00Z done: shipped')
    await t.workers.adopt!({ slug: 'cc-late', title: 'Late', folder: '/h/dev', session: '0b8f6a0e-1111-4222-8333-944455556666' })
    await t.workers.watch()
    assert.match(t.events().at(-1)!, / cc-late reported: done: shipped \[worker started by assistant\]$/)
  } finally {
    t.done()
  }
})

test('the newest transcript of a Remote Control chain is the one resumed', () => {
  const bridge = (id: string) => JSON.stringify({ type: 'bridge-session', bridgeSessionId: id })
  const msg = (at: string) => `{"type":"user","timestamp":"${at}"}`
  const first = { id: 'a', jsonl: [bridge('b1'), msg('2026-12-01T00:00:00Z')].join('\n') }
  const later = { id: 'b', jsonl: [bridge('b1'), bridge('b2'), msg('2026-12-02T00:00:00Z')].join('\n') }
  const other = { id: 'c', jsonl: [bridge('zz'), msg('2026-12-09T00:00:00Z')].join('\n') }
  assert.equal(latestSession(first, [later, other]), 'b')
  assert.equal(latestSession({ id: 'a', jsonl: msg('2026-12-01T00:00:00Z') }, [later]), 'a')
  assert.equal(projectFolderName('/home/x/my-share/a_b.c'), '-home-x-my-share-a-b-c')
})

test('moving rows out of agent-sessions.tsv and back keeps the rest as they were', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-scripts-'))
  try {
    writeFileSync(join(dir, 'agent-sessions.tsv'), 'u1\tsession_1\tdeveloper\tOne\t/h/dev\tcc-one\nu2\tsession_2\tgeneral\tTwo\t/h/dev\tcc-two\n')
    const proj = join(dir, 'projects', projectFolderName('/h/dev'))
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, 'u1.jsonl'), '{"type":"bridge-session","bridgeSessionId":"x"}\n{"type":"user","timestamp":"2026-12-01T00:00:00Z"}\n')
    writeFileSync(join(proj, 'u9.jsonl'), '{"type":"bridge-session","bridgeSessionId":"x"}\n{"type":"user","timestamp":"2026-12-02T00:00:00Z"}\n')
    const s = new ScriptSessions(dir)
    const [one] = await s.list()
    assert.equal(await s.latest(one!), 'u9')
    assert.equal(await s.latest({ ...one!, uuid: 'missing' }), null)
    await s.moveOut('cc-one', 'u9')
    assert.equal(readFileSync(join(dir, 'agent-sessions.tsv'), 'utf8'), 'u2\tsession_2\tgeneral\tTwo\t/h/dev\tcc-two\n')
    assert.equal(readFileSync(join(dir, 'agent-sessions.imported.tsv'), 'utf8'), 'u9\tsession_1\tdeveloper\tOne\t/h/dev\tcc-one\n')
    await s.add([{ uuid: 'u9', remoteId: '-', agent: 'developer', title: 'One', dir: '/h/dev', slug: 'cc-one' }])
    assert.deepEqual((await s.list()).map((r) => r.slug), ['cc-two', 'cc-one'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a turn's own limit is kept with it, so a new hub keeps it too", () => {
  const dir = mkdtempSync(join(tmpdir(), 'limeade-test-limit-'))
  try {
    assert.equal(turnLimit(dir, 1800_000), 1800_000)
    writeLimit(dir, 28_800_000)
    assert.equal(turnLimit(dir, 1800_000), 28_800_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings: worker limit, stuck time and extra folders', () => {
  const d = hubConfig({}, '/h', '/app')
  assert.equal(d.workerTurnTimeoutMs, 8 * 3600_000)
  assert.equal(d.workerStuckMs, 1800_000)
  assert.deepEqual(d.agentAddDirs, [])
  const c = hubConfig({ WORKER_TURN_TIMEOUT_MS: '60000', FLEET_STUCK_SECS: '60', AGENT_ADD_DIRS: '~/notes, /srv/share' }, '/h', '/app')
  assert.equal(c.workerTurnTimeoutMs, 60_000)
  assert.equal(c.workerStuckMs, 60_000)
  assert.deepEqual(c.agentAddDirs, ['/h/notes', '/srv/share'])
})

test('a fresh built-in Assistant is told to read its handoff when there is one', () => {
  assert.match(freshStart({ kind: 'builtin', handoff: '~/.claude/handoffs/assistant.md' }), /run `fleet digest` and read ~\/.claude\/handoffs\/assistant.md to see/)
  assert.match(freshStart({ kind: 'builtin' }), /run `fleet digest` to see/)
  assert.equal(hubConfig({ HANDOFF_FILE: '~/h.md' }, '/h', '/app').fleet.handoff, '/h/h.md')
})
