import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Conversations, HANDED_OFF, RESTARTED, WORKER_CLI_NOTE, WORKER_NOTE, assistantNote, freshStart, handoffPrompt, type FleetNotes } from '../src/app/conversations.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { HandoffNote } from '../src/domain/carry-over.ts'
import type { FleetMode } from '../src/domain/fleet.ts'
import type { ChatStore, ControlCaller, LimeadeServerFor, Notice, NoticeLog, OneShot, TurnEngine, TurnRequest, TurnResult } from '../src/ports.ts'

/** A server with its own fleet scripts, as the homelab hub is set up. */
const SCRIPTS: FleetNotes = { kind: 'scripts', fleet: '~/bin/fleet', fleetDir: '~/.claude/fleet', handoff: '~/.claude/handoffs/assistant.md' }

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

/** Replies with a scripted function; records every request. */
class FakeEngine implements TurnEngine {
  calls: TurnRequest[] = []
  reply: (req: TurnRequest) => Promise<TurnResult>
  constructor(reply: (req: TurnRequest) => Promise<TurnResult>) {
    this.reply = reply
  }
  run(req: TurnRequest) {
    this.calls.push(req)
    return this.reply(req)
  }
}

class MemInbox {
  items: import('../src/domain/inbox.ts').InboxItem[] = []
  all() { return this.items }
  async put(i: import('../src/domain/inbox.ts').InboxItem) { this.items = [...this.items.filter((x) => x.id !== i.id), i] }
  async remove(id: string) { this.items = this.items.filter((x) => x.id !== id) }
}

/** Home is /h; ~/dev and ~/dev/app exist; ~/link escapes. */
const fakeFolders = {
  home: '/h',
  resolve: async (p: string) => ({ '~/dev': '/h/dev', '/h/dev': '/h/dev', '~/dev/app': '/h/dev/app', '/h/dev/app': '/h/dev/app' } as Record<string, string>)[p] ?? null,
  list: async () => [],
  search: async () => [],
}

function setup(opts: { claude?: FakeEngine; local?: FakeEngine; codex?: FakeEngine; codexLocal?: FakeEngine; mode?: FleetMode; events?: string[]; titler?: { claude: OneShot; local: OneShot }; fleetNotes?: FleetNotes | null; workersNotify?: boolean; limeadeServer?: LimeadeServerFor; handoffNote?: () => Promise<HandoffNote | null>; openItems?: () => Promise<string[]>; assistantContextHeadroom?: number } = {}) {
  const store = new MemStore()
  const inbox = new MemInbox()
  const notices = new MemNotices()
  const fleetState = { mode: opts.mode ?? 'claude-app', lastWake: 0, cursor: 0 }
  const claude = opts.claude ?? new FakeEngine(async (r) => ({ text: `claude: ${r.prompt}`, sessionId: 'sess-1' }))
  const local = opts.local ?? new FakeEngine(async (r) => ({ text: `local: ${r.prompt}`, sessionId: null }))
  const c = new Conversations({
    store,
    notices,
    engines: { claude, local, ...(opts.codex ? { codex: opts.codex } : {}), ...(opts.codexLocal ? { codexLocal: opts.codexLocal } : {}) },
    fleet: {
      lines: async () => opts.events ?? [],
      cursor: async () => fleetState.cursor,
      lastWake: async () => fleetState.lastWake,
      setLastWake: async (s) => { fleetState.lastWake = s },
    },
    fleetMode: { get: async () => fleetState.mode as FleetMode, set: async (m) => { fleetState.mode = m } },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:llama3.1-8b',
    inbox,
    folders: fakeFolders,
    defaultFolder: '/h/dev',
    ...(opts.titler ? { titler: opts.titler } : {}),
    fleetNotes: opts.fleetNotes === undefined ? SCRIPTS : opts.fleetNotes,
    ...(opts.workersNotify ? { workersNotify: true } : {}),
    ...(opts.limeadeServer ? { limeadeServer: opts.limeadeServer } : {}),
    ...(opts.handoffNote ? { handoffNote: opts.handoffNote } : {}),
    ...(opts.openItems ? { openItems: opts.openItems } : {}),
    ...(opts.assistantContextHeadroom ? { assistantContextHeadroom: opts.assistantContextHeadroom } : {}),
  })
  return { c, store, notices, claude, local, fleetState, inbox }
}

const idle = (c: Conversations, id: string) =>
  new Promise<void>((resolve) => {
    const check = () => (c.get(id).busy ? setTimeout(check, 5) : resolve())
    check()
  })

test('a local chat sends the history and gets a title from the first message', async () => {
  const { c, local } = setup()
  const chat = await c.create({})
  await c.send(chat.id, 'Quick dinner idea?')
  await idle(c, chat.id)
  await c.send(chat.id, 'Something else')
  await idle(c, chat.id)
  const got = c.get(chat.id)
  assert.equal(got.title, 'Quick dinner idea?')
  assert.deepEqual(got.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(local.calls[1]!.history.length, 2) // first question + answer, not the new message
  assert.equal(local.calls[1]!.prompt, 'Something else')
})

test('a Claude chat resumes its session and switches model on request', async () => {
  const { c, claude } = setup()
  const chat = await c.create({ model: 'claude:sonnet', effort: 'high' })
  await c.send(chat.id, 'one')
  await idle(c, chat.id)
  await c.send(chat.id, 'two')
  await idle(c, chat.id)
  assert.equal(claude.calls[0]!.sessionId, null)
  assert.equal(claude.calls[1]!.sessionId, 'sess-1')
  assert.equal(claude.calls[1]!.model, 'sonnet')
  assert.equal(claude.calls[1]!.effort, 'high')
  assert.equal(claude.calls[1]!.agent, undefined)
  assert.equal(claude.calls[1]!.noSubagents, undefined) // Chat-page turns keep their subagents
  await assert.rejects(c.update(chat.id, { model: 'claude:gpt' }), /Unknown model/)
})

test('the Assistant can run on Fable or a local model', async () => {
  const { c, claude, local } = setup()
  await c.update('assistant', { model: 'claude:claude-fable-5-2', effort: 'low' })
  await c.send('assistant', 'one')
  await idle(c, 'assistant')
  assert.equal(claude.calls[0]!.model, 'claude-fable-5-2')
  assert.equal(claude.calls[0]!.effort, 'low')
  await c.update('assistant', { model: 'local:mac-llama3.1-8b' })
  await c.send('assistant', 'two')
  await idle(c, 'assistant')
  assert.equal(local.calls.length, 1)
  assert.equal(local.calls[0]!.model, 'mac-llama3.1-8b')
  assert.equal(local.calls[0]!.history.length, 2) // for a chat-only model
  assert.equal(local.calls[0]!.sessionId, 'sess-1') // the same Claude Code session carries on
  assert.equal(local.calls[0]!.prompt, 'two') // a session already running: no fresh-start chores
  assert.equal(local.calls[0]!.agent, 'assistant')
  assert.equal(claude.calls[0]!.noSubagents, true)
  assert.equal(local.calls[0]!.noSubagents, true) // a local model's Assistant turn has none either
  assert.equal(c.get('assistant').messages.at(-1)!.text, 'local: two')
  assert.equal(c.get('assistant').claudeSession, 'sess-1') // a chat-only reply (no session) keeps it
})

test('turns in one chat run one at a time, in order', async () => {
  let active = 0
  let maxActive = 0
  const local = new FakeEngine(async (r) => {
    maxActive = Math.max(maxActive, ++active)
    await new Promise((res) => setTimeout(res, 10))
    active--
    return { text: r.prompt, sessionId: null }
  })
  const { c } = setup({ local })
  const chat = await c.create({})
  await c.send(chat.id, 'a')
  await c.send(chat.id, 'b')
  await idle(c, chat.id)
  assert.equal(maxActive, 1)
  assert.deepEqual(c.get(chat.id).messages.filter((m) => m.role === 'assistant').map((m) => m.text), ['a', 'b'])
})

test('the Assistant runs as the assistant agent and starts fresh sessions with the handoff', async () => {
  const { c, claude } = setup()
  await c.send('assistant', 'hello')
  await idle(c, 'assistant')
  assert.equal(claude.calls[0]!.agent, 'assistant')
  assert.equal(claude.calls[0]!.noSubagents, true) // everything it hands off goes to a worker
  assert.ok(claude.calls[0]!.prompt.startsWith(freshStart(SCRIPTS)))
  assert.match(claude.calls[0]!.appendSystemPrompt!, /~\/bin\/fleet ack/)
  assert.equal(c.get('assistant').mode, 'auto')
  await c.send('assistant', 'again')
  await idle(c, 'assistant')
  assert.equal(claude.calls[1]!.prompt, 'again')
  await c.newAssistantSession()
  await c.send('assistant', 'third')
  await idle(c, 'assistant')
  assert.equal(claude.calls[2]!.sessionId, null)
})

test('a lost Claude session is retried once as a new one', async () => {
  let n = 0
  const claude = new FakeEngine(async () => (++n === 1 ? { text: '', sessionId: null, error: 'gone', sessionLost: true } : { text: 'ok', sessionId: 's2' }))
  const { c } = setup({ claude })
  await c.update('assistant', { mode: 'plan' })
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  assert.equal(claude.calls.length, 2)
  assert.equal(c.get('assistant').claudeSession, 's2')
  assert.equal(c.get('assistant').messages.at(-1)!.text, 'ok')
})

test('approvals are answered from the app and expire with their turn', async () => {
  let answered: string | undefined
  const claude = new FakeEngine((r) => new Promise((resolve) => {
    r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'npm test' } })
    r.onEvent({
      type: 'approval',
      request: { tool: 'Bash', text: 'npm test', description: 'Run tests', alwaysLabel: 'npm test:*' },
      answer: (d) => {
        answered = d
        resolve({ text: 'ran it', sessionId: 's' })
      },
    })
  }))
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'run the tests')
  await new Promise((r) => setTimeout(r, 5))
  const [pending] = c.pendingApprovals()
  assert.equal(pending!.text, 'npm test')
  assert.equal(notices.items[0]!.kind, 'approval')
  assert.equal(notices.items[0]!.approvalId, pending!.id)
  assert.deepEqual(pending!.choices, ['yes', 'always', 'no'])
  assert.deepEqual(notices.items[0]!.choices, ['yes', 'always', 'no'])
  assert.throws(() => c.answer(pending!.id, 'maybe'), /decision/)
  c.answer(pending!.id, 'always')
  await idle(c, 'assistant')
  assert.equal(answered, 'always')
  assert.deepEqual(c.get('assistant').messages.at(-1)!.steps!.map(({ tool, text }) => ({ tool, text })), [{ tool: 'Bash', text: 'npm test' }])
  assert.throws(() => c.answer(pending!.id, 'yes'), /already/)
})

test("an approval offers only the choices the agent offered, everywhere, and refuses the rest", async () => {
  const offers = async (request: { alwaysLabel: string; choices?: ('yes' | 'always' | 'no')[] }) => {
    let answered: string | undefined
    const claude = new FakeEngine((r) => new Promise((resolve) => {
      r.onEvent({ type: 'approval', request: { tool: 'Bash', text: 'rm x', description: '', ...request }, answer: (d) => { answered = d; resolve({ text: 'ok', sessionId: 's' }) } })
    }))
    const { c, notices } = setup({ claude })
    await c.send('assistant', 'go')
    await new Promise((r) => setTimeout(r, 5))
    const [pending] = c.pendingApprovals()
    return { c, pending: pending!, notice: notices.items[0]!, answered: () => answered }
  }
  // Nothing to remember: no "always" anywhere, and an "always" sent anyway isn't stretched from a yes.
  const plain = await offers({ alwaysLabel: '' })
  assert.deepEqual(plain.pending.choices, ['yes', 'no'])
  assert.deepEqual(plain.notice.choices, ['yes', 'no'])
  assert.throws(() => plain.c.answer(plain.pending.id, 'always'), /didn't offer "always"/)
  // An added agent that offered only always and no.
  const agent = await offers({ alwaysLabel: 'rm', choices: ['always', 'no'] })
  assert.deepEqual(agent.notice.choices, ['always', 'no'])
  assert.throws(() => agent.c.answer(agent.pending.id, 'yes'), /didn't offer "yes"/)
  agent.c.answer(agent.pending.id, 'no')
  await idle(agent.c, 'assistant')
  assert.equal(agent.answered(), 'no')
})

test('fleet events reach the Assistant only in app mode, once, and notify', async () => {
  const events = ['7 2026-11-14T01:00:00Z cc-echo-test reported: done: echoed hi']
  const off = setup({ events })
  assert.equal(await off.c.checkFleet(), false)

  const on = setup({ events, mode: 'app' })
  on.claude.reply = async () => ({ text: '**TL;DR:** Echo test is done.', sessionId: 's' })
  assert.equal(await on.c.checkFleet(), true)
  await idle(on.c, 'assistant')
  assert.equal(await on.c.checkFleet(), false) // already woken
  assert.equal(on.fleetState.lastWake, 7)
  assert.ok(on.claude.calls[0]!.prompt.includes('[fleet event]'))
  const n = on.notices.items.at(-1)!
  assert.deepEqual([n.kind, n.title, n.body], ['done', 'Echo test is done', 'Echo test is done.'])
})

test('quiet replies and failures', async () => {
  const claude = new FakeEngine(async (r) =>
    r.prompt.includes('fail') ? { text: '', sessionId: null, error: 'boom' } : { text: '[quiet] fine', sessionId: 's' })
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'x')
  await idle(c, 'assistant')
  assert.equal(notices.items.length, 0)
  assert.equal(c.get('assistant').messages.at(-1)!.text, 'fine')
  await c.send('assistant', 'please fail')
  await idle(c, 'assistant')
  assert.equal(c.get('assistant').messages.at(-1)!.role, 'error')
})

test('stop aborts the running turn', async () => {
  const local = new FakeEngine((r) => new Promise((resolve) => r.signal.addEventListener('abort', () => resolve({ text: 'part', sessionId: null }))))
  const { c } = setup({ local })
  const chat = await c.create({})
  await c.send(chat.id, 'long')
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(c.stop(chat.id), true)
  await idle(c, chat.id)
  assert.equal(c.get(chat.id).messages.at(-1)!.text, 'part')
  assert.equal(c.stop(chat.id), false)
})

test('chats list newest first and the Assistant cannot be deleted', async () => {
  const { c } = setup()
  const a = await c.create({})
  await new Promise((r) => setTimeout(r, 2))
  const b = await c.create({})
  assert.deepEqual(c.list().map((x) => x.id), [b.id, a.id])
  await c.remove(a.id)
  assert.deepEqual(c.list().map((x) => x.id), [b.id])
  await assert.rejects(c.remove('assistant'), /can't be deleted/)
})

test('a failed turn always shows an error line, even after partial text', async () => {
  const claude = new FakeEngine(async () => ({ text: 'Started on it', sessionId: 's', error: 'it ran for more than 30 min, so it was stopped' }))
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'long job')
  await idle(c, 'assistant')
  const msgs = c.get('assistant').messages
  assert.deepEqual(msgs.slice(-2).map((m) => [m.role, m.text]), [
    ['assistant', 'Started on it'],
    ['error', "That didn't finish: it ran for more than 30 min, so it was stopped"],
  ])
  assert.match(notices.items.at(-1)!.body, /didn't finish/)
  assert.equal(c.get('assistant').busy, false)
})

test('an engine that throws ends the turn with an error', async () => {
  const claude = new FakeEngine(async () => { throw new Error('spawn claude ENOENT') })
  const { c } = setup({ claude })
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  assert.match(c.get('assistant').messages.at(-1)!.text, /ENOENT/)
  assert.equal(c.get('assistant').busy, false)
})

test('bell: a question goes in, buzzes as needs-you, and clears when the user replies', async () => {
  const claude = new FakeEngine(async (r) => ({ text: r.prompt.includes('ship') ? 'Notes app is done. Merge it?' : 'Merged.', sessionId: 's' }))
  const { c, inbox, notices } = setup({ claude })
  await c.send('assistant', 'ship the notes app')
  await idle(c, 'assistant')
  assert.equal(inbox.items.length, 1)
  assert.deepEqual([inbox.items[0]!.kind, inbox.items[0]!.title], ['question', 'Merge it?'])
  const n = notices.items.at(-1)!
  assert.deepEqual([n.kind, n.inboxId], ['needs', inbox.items[0]!.id])
  await c.send('assistant', 'yes')
  assert.equal(inbox.items.length, 0)
})

test('bell: a monitor run alert is one item per monitor, opens its run, and stays out of the Assistant chat', async () => {
  const { c, inbox, notices } = setup()
  await c.monitorAlert('news', { runId: 'r1', title: 'News: failed', body: 'site down' })
  await c.monitorAlert('news', { runId: 'r2', title: 'News: needs you', body: 'pick one' })
  await c.monitorAlert('bible', { runId: 'r9', title: 'Bible: failed', body: 'x' })
  assert.deepEqual(inbox.items.map((i) => [i.kind, i.monitorId, i.runId, i.title]), [['monitor', 'news', 'r2', 'News: needs you'], ['monitor', 'bible', 'r9', 'Bible: failed']])
  assert.deepEqual([notices.items.at(-1)!.kind, notices.items.at(-1)!.inboxId], ['needs', inbox.items[1]!.id])
  assert.deepEqual(c.get('assistant').messages, [])
  // Talking to the Assistant doesn't clear it (it isn't the Assistant's); deleting the monitor does.
  await c.monitorAlert('news', null)
  assert.deepEqual(inbox.items.map((i) => i.monitorId), ['bible'])
})

test('bell: [needs you] is stripped; dismiss and re-ask', async () => {
  const claude = new FakeEngine(async (r) => ({ text: r.prompt.startsWith('[from the app]') ? 'Quick reminder: the preview is up. Merge?' : '[needs you] Preview is up at https://x', sessionId: 's' }))
  const { c, inbox } = setup({ claude })
  await c.send('assistant', 'go')
  await idle(c, 'assistant')
  assert.equal(c.get('assistant').messages.at(-1)!.text, 'Preview is up at https://x')
  const [look] = inbox.items
  assert.equal(look!.kind, 'look')
  await c.reask(look!.id)
  await idle(c, 'assistant')
  assert.ok(claude.calls.at(-1)!.prompt.startsWith('[from the app] The user opened a pending item'))
  assert.equal(c.get('assistant').messages.filter((m) => m.role === 'user').length, 1) // the hidden prompt isn't a bubble
  assert.deepEqual(inbox.items.map((i) => i.kind), ['question'])
  await c.dismiss(inbox.items[0]!.id)
  assert.equal(inbox.items.length, 0)
})

test('bell: approvals come and go with their answer', async () => {
  const claude = new FakeEngine((r) => new Promise((resolve) => {
    r.onEvent({ type: 'approval', request: { tool: 'Bash', text: 'npm test', description: '', alwaysLabel: '' }, answer: () => resolve({ text: 'Ran it.', sessionId: 's' }) })
  }))
  const { c, inbox, notices } = setup({ claude })
  await c.send('assistant', 'test it')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(inbox.items.map((i) => [i.kind, i.body]), [['approval', 'npm test']])
  assert.equal(notices.items.at(-1)!.inboxId, inbox.items[0]!.id)
  await assert.rejects(c.dismiss(inbox.items[0]!.id), /Answer the approval/)
  c.answer(c.pendingApprovals()[0]!.id, 'yes')
  await idle(c, 'assistant')
  assert.equal(inbox.items.length, 0)
})

test('a plain chat runs where it was put: Claude Code works in that folder', async () => {
  const { c, claude } = setup()
  const chat = await c.create({ model: 'claude:sonnet', where: { machine: 'homelab', folder: '~/dev/app' } })
  assert.deepEqual(chat.where, { machine: 'homelab', folder: '/h/dev/app' })
  await c.send(chat.id, 'make a file')
  await idle(c, chat.id)
  assert.equal(claude.calls[0]!.cwd, '/h/dev/app')
  assert.deepEqual(c.list()[0]!.where, { machine: 'homelab', folder: '/h/dev/app' })
})

test('a new chat without a place starts in the default folder; old chats read as there too', async () => {
  const { c, store, claude } = setup()
  const chat = await c.create({ model: 'claude:opus' })
  assert.deepEqual(chat.where, { machine: 'homelab', folder: '/h/dev' })
  const old = { ...store.get(chat.id)! }
  delete old.where
  await store.save(old)
  assert.deepEqual(c.get(chat.id).where, { machine: 'homelab', folder: '/h/dev' })
  await c.send(chat.id, 'hi')
  await idle(c, chat.id)
  assert.equal(claude.calls[0]!.cwd, '/h/dev')
})

test('moving a chat to another folder starts a fresh Claude session there', async () => {
  const { c } = setup()
  const chat = await c.create({ model: 'claude:opus' })
  await c.send(chat.id, 'hi')
  await idle(c, chat.id)
  assert.equal(c.get(chat.id).claudeSession, 'sess-1')
  const same = await c.update(chat.id, { where: { machine: 'homelab', folder: '/h/dev' } })
  assert.equal(same.claudeSession, 'sess-1')
  const moved = await c.update(chat.id, { where: { machine: 'homelab', folder: '~/dev/app' } })
  assert.equal(moved.where!.folder, '/h/dev/app')
  assert.equal(moved.claudeSession, null)
})

test('places that are refused: outside home, unknown machines, and the Assistant', async () => {
  const { c } = setup()
  const chat = await c.create({})
  await assert.rejects(c.update(chat.id, { where: { machine: 'homelab', folder: '~/link' } }), /not inside your home folder/)
  await assert.rejects(c.update(chat.id, { where: { machine: 'macbook', folder: '~/dev' } }), /Unknown machine/)
  await assert.rejects(c.update(chat.id, { where: { machine: 'nas', folder: '~/dev' } }), /Unknown machine/)
  await assert.rejects(c.create({ where: { folder: '/etc' } }), /not inside your home folder/)
  await assert.rejects(c.update('assistant', { where: { folder: '~/dev' } }), /Assistant/)
})

test('a local-model chat works in its folder too, and keeps its Claude Code session', async () => {
  const local = new FakeEngine(async (r) => ({ text: `local: ${r.prompt}`, sessionId: 'local-sess' }))
  const { c } = setup({ local })
  const chat = await c.create({ where: { folder: '~/dev/app' } })
  await c.send(chat.id, 'hi')
  await idle(c, chat.id)
  assert.equal(local.calls[0]!.cwd, '/h/dev/app')
  assert.equal(c.get(chat.id).claudeSession, 'local-sess')
  await c.send(chat.id, 'again')
  await idle(c, chat.id)
  assert.equal(local.calls[1]!.sessionId, 'local-sess')
})

/** A titler that records its calls and answers with `answer` (or throws it). */
function fakeTitler(answer: string | Error) {
  const calls: { engine: string; model: string; prompt: string }[] = []
  const one = (engine: string): OneShot => ({
    complete: async (r) => {
      calls.push({ engine, model: r.model, prompt: r.prompt })
      if (answer instanceof Error) throw answer
      return answer
    },
  })
  return { calls, titler: { claude: one('claude'), local: one('local') } }
}
const titled = (c: Conversations, id: string, title: string) =>
  new Promise<void>((resolve, reject) => {
    const until = Date.now() + 1000
    const check = () => (c.get(id).title === title ? resolve() : Date.now() > until ? reject(new Error(`title stayed ${c.get(id).title}`)) : setTimeout(check, 5))
    check()
  })

test('after the first exchange a chat gets a short title: Haiku for Claude chats, once', async () => {
  const t = fakeTitler('"Static Site With Nginx."\nextra')
  const { c } = setup({ titler: t.titler })
  const chat = await c.create({ model: 'claude:opus' })
  const seen: string[] = []
  c.on('chat', (s) => seen.push(s.title))
  await c.send(chat.id, 'how do I make nginx serve a static site from /srv on my homelab box?')
  await idle(c, chat.id)
  await titled(c, chat.id, 'Static Site With Nginx')
  assert.deepEqual(t.calls.map((x) => [x.engine, x.model]), [['claude', 'haiku']])
  assert.match(t.calls[0]!.prompt, /nginx serve a static site/)
  assert.equal(seen.at(-1), 'Static Site With Nginx')
  await c.send(chat.id, 'thanks')
  await idle(c, chat.id)
  assert.equal(t.calls.length, 1)
})

test('a local chat is titled by its own model, so it stays on his machines', async () => {
  const t = fakeTitler('Dinner Ideas')
  const { c } = setup({ titler: t.titler })
  const chat = await c.create({})
  await c.send(chat.id, 'Quick dinner idea?')
  await idle(c, chat.id)
  await titled(c, chat.id, 'Dinner Ideas')
  assert.deepEqual(t.calls.map((x) => [x.engine, x.model]), [['local', 'llama3.1-8b']])
})

test('a chat he renamed is never auto-titled, and a failed title call keeps the first words', async () => {
  const slow = fakeTitler('Ignored Title')
  const a = setup({ titler: slow.titler })
  const chat = await a.c.create({})
  await a.c.update(chat.id, { title: 'My name' })
  await a.c.send(chat.id, 'Quick dinner idea?')
  await idle(a.c, chat.id)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.c.get(chat.id).title, 'My name')
  assert.equal(slow.calls.length, 0)

  const broken = fakeTitler(new Error('offline'))
  const b = setup({ titler: broken.titler })
  const chat2 = await b.c.create({})
  await b.c.send(chat2.id, 'Quick dinner idea?')
  await idle(b.c, chat2.id)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(broken.calls.length, 1)
  assert.equal(b.c.get(chat2.id).title, 'Quick dinner idea?')
})

test('a turn whose final reply is empty still lands and ends the turn', async () => {
  const claude = new FakeEngine(async (r) => {
    r.onEvent({ type: 'text', text: 'Checking that:' })
    return { text: '', sessionId: 'sess-1' }
  })
  const { c, store } = setup({ claude })
  const messages: string[] = []
  c.on('message', (e) => messages.push(e.message.role))
  await c.send('assistant', 'are the other models ready')
  await idle(c, 'assistant')
  const got = c.get('assistant')
  assert.deepEqual(got.messages.map((m) => m.role), ['user', 'assistant'])
  assert.equal(got.busy, false)
  assert.equal(store.get('assistant')!.turnRunning, undefined)
  assert.deepEqual(messages, ['user', 'assistant'])
})

test('a hub stopping mid-turn keeps a chat-only turn\'s interim text and says it was cut off; queued turns wait for the next hub', async () => {
  const claude = new FakeEngine((r) => new Promise((resolve) => {
    r.onEvent({ type: 'text', text: 'Both Mac models are in. Checking the GPU:' })
    r.signal.addEventListener('abort', () => resolve({ text: 'Both Mac models are in. Checking the GPU:', sessionId: 'sess-1' }))
  }))
  const { c, store } = setup({ claude })
  await c.send('assistant', 'are the other models ready')
  while (!claude.calls.length) await new Promise((r) => setTimeout(r, 5))
  assert.ok(store.get('assistant')!.turnRunning)
  await c.send('assistant', 'and the GPU?') // queued behind it: kept for the next hub
  await c.close()
  const msgs = c.get('assistant').messages
  // What it said stays above the message still waiting its turn.
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'error', 'user'])
  assert.equal(msgs[1]!.text, 'Both Mac models are in. Checking the GPU:')
  assert.equal(msgs[2]!.text, RESTARTED)
  assert.equal(claude.calls.length, 1)
  assert.equal(store.get('assistant')!.turnRunning, undefined)
  assert.deepEqual(store.get('assistant')!.queuedTurns?.map((q) => q.prompt), ['and the GPU?'])
})

/** Runs on in a "keeper" that outlives the hub; reattach() finishes it. */
class KeptEngine extends FakeEngine {
  finish!: (r: TurnResult) => void
  reattached: string[] = []
  constructor() {
    super((r) => !r.prompt.includes('restart') ? Promise.resolve({ text: `ok: ${r.prompt}`, sessionId: 'sess-1' }) : new Promise((resolve) => {
      r.onStart?.('turn-1')
      r.onEvent({ type: 'text', text: 'Shipped. Restarting the hub' })
      this.finish = resolve
    }))
  }
  async reattach(handle: string, r: TurnRequest) {
    this.reattached.push(handle)
    if (handle !== 'turn-1') return null
    r.onEvent({ type: 'resumed', text: 'Shipped. Restarting the hub', steps: [{ tool: 'Bash', text: 'systemctl --user restart agent-hub' }] })
    r.onEvent({ type: 'text', text: ' now. Done.' })
    return { text: 'Shipped. Restarting the hub now. Done.', sessionId: 'sess-1' }
  }
}

const hubWith = (store: MemStore, claude: TurnEngine, notices = new MemNotices()) => new Conversations({
  store, notices, engines: { claude, local: new FakeEngine(async () => ({ text: '', sessionId: null })) },
  fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
  fleetMode: { get: async () => 'claude-app', set: async () => {} },
  claudeVersions: { get: () => ({}), set: async () => {} },
  defaultChatModel: 'local:llama3.1-8b',
})

test('a Claude Code turn outlives a hub restart: the next hub lands its reply, no red line', async () => {
  const before = new KeptEngine()
  const { c, store } = setup({ claude: before })
  await c.send('assistant', 'ship it and restart the hub')
  while (!store.get('assistant')?.liveTurn) await new Promise((r) => setTimeout(r, 5))
  await c.send('assistant', 'then check the logs') // queued behind it
  const live = store.get('assistant')!.liveTurn!
  assert.equal(live.handle, 'turn-1')
  await c.close()
  // The old hub said nothing more; the turn is still marked running for the next one.
  assert.deepEqual(c.get('assistant').messages.map((m) => m.role), ['user', 'user'])
  assert.ok(store.get('assistant')!.turnRunning)

  const after = new KeptEngine()
  const notices = new MemNotices()
  const events: [string, any][] = []
  const c2 = hubWith(store, after, notices)
  for (const name of ['live', 'delta', 'message', 'busy']) c2.on(name, (e) => events.push([name, e]))
  assert.equal(c2.get('assistant').busy, true)
  await new Promise((r) => setTimeout(r, 20))
  await idle(c2, 'assistant')
  const msgs = c2.get('assistant').messages
  assert.deepEqual(msgs.map((m) => [m.role, m.text]), [
    ['user', 'ship it and restart the hub'],
    ['assistant', 'Shipped. Restarting the hub now. Done.'],
    ['user', 'then check the logs'],
    ['assistant', 'ok: then check the logs'],
  ])
  assert.equal(msgs[1]!.id, live.replyId) // the same bubble the app was streaming
  assert.equal(msgs[1]!.steps?.[0]?.tool, 'Bash')
  assert.ok(!msgs.some((m) => m.role === 'error'))
  assert.equal(after.reattached[0], 'turn-1')
  // The queued message ran after it, on the new hub.
  assert.equal(after.calls.at(-1)!.prompt, 'then check the logs')
  assert.equal(store.get('assistant')!.turnRunning, undefined)
  assert.equal(store.get('assistant')!.liveTurn, undefined)
  assert.deepEqual(store.get('assistant')!.queuedTurns, [])
  const deltas = events.filter(([n]) => n === 'delta').map(([, e]) => [e.text, e.at])
  assert.deepEqual(deltas.slice(0, 1), [[' now. Done.', 'Shipped. Restarting the hub'.length]])
  const liveEv = events.find(([n]) => n === 'live')![1]
  assert.deepEqual([liveEv.messageId, liveEv.text], [live.replyId, 'Shipped. Restarting the hub'])
  assert.equal(notices.items[0]?.body.startsWith('Shipped'), true)
})

test('a kept turn that is gone after the restart (the box went down) is said out loud', async () => {
  const { store } = setup()
  const at = '2026-11-16T02:56:01.000Z'
  store.chats.set('assistant', {
    id: 'assistant', kind: 'assistant', title: 'Assistant', model: 'claude:opus', effort: 'medium', mode: 'auto',
    claudeSession: 's', createdAt: at, updatedAt: at, turnRunning: at,
    liveTurn: { engine: 'claude', handle: 'gone', replyId: 'r1', source: 'chat', model: 'claude:opus' },
    messages: [{ id: 'u1', at, role: 'user', source: 'chat', text: 'are the other models ready' }],
  })
  const c = hubWith(store, new KeptEngine())
  while (store.get('assistant')!.turnRunning) await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [['user', 'are the other models ready'], ['error', RESTARTED]])
})

test('a turn the hub died in the middle of is said out loud after the restart', async () => {
  const { store } = setup()
  const at = '2026-11-16T02:56:01.000Z'
  store.chats.set('assistant', {
    id: 'assistant', kind: 'assistant', title: 'Assistant', model: 'claude:opus', effort: 'medium', mode: 'auto',
    claudeSession: 's', createdAt: at, updatedAt: at, turnRunning: at,
    messages: [{ id: 'u1', at, role: 'user', source: 'chat', text: 'are the other models ready' }],
  })
  const c = new Conversations({
    store, notices: new MemNotices(), engines: { claude: new FakeEngine(async () => ({ text: '', sessionId: null })), local: new FakeEngine(async () => ({ text: '', sessionId: null })) },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app', set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:llama3.1-8b',
  })
  while (store.get('assistant')!.turnRunning) await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [['user', 'are the other models ready'], ['error', RESTARTED]])
})

test('reading a chat mid-turn includes what the turn has said so far', async () => {
  let finish!: (r: TurnResult) => void
  const claude = new FakeEngine((r) => new Promise((resolve) => {
    r.onEvent({ type: 'text', text: 'Checking ' })
    r.onEvent({ type: 'text', text: 'the logs' })
    r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'journalctl' } })
    finish = resolve
  }))
  const { c } = setup({ claude })
  await c.send('assistant', 'check the logs')
  while (!claude.calls.length) await new Promise((r) => setTimeout(r, 5))
  const mid = c.get('assistant')
  assert.equal(mid.live?.text, 'Checking the logs')
  assert.equal(mid.live?.steps.length, 1)
  finish({ text: 'Checking the logs: all fine', sessionId: 's' })
  await idle(c, 'assistant')
  assert.equal(c.get('assistant').live, undefined)
})

test('a note written between tool calls is placed before its step, timed, and never buzzes the phone', async () => {
  let finish!: (r: TurnResult) => void
  const claude = new FakeEngine((r) => new Promise((resolve) => {
    r.onEvent({ type: 'text', text: 'Now move the other five lectures into the course folder.' })
    r.onEvent({ type: 'step', step: { tool: 'mcp__obsidian__vault_move', text: 'lecture-2.md' } })
    finish = resolve
  }))
  const { c, notices } = setup({ claude })
  const seen: string[] = []
  c.on('step', (d: { step: { at: number; since: string } }) => seen.push(`${d.step.at} ${d.step.since}`))
  await c.send('assistant', 'tidy the lectures')
  while (!claude.calls.length || !seen.length) await new Promise((r) => setTimeout(r, 5))
  const step = c.get('assistant').live!.steps[0]!
  assert.equal(step.at, 'Now move the other five lectures into the course folder.'.length)
  assert.ok(step.since && !Number.isNaN(Date.parse(step.since)))
  assert.equal(seen.length, 1)
  assert.equal(notices.items.length, 0, 'no notification while the turn runs')
  finish({ text: 'All six lectures are in the course folder.', sessionId: 's' })
  await idle(c, 'assistant')
  assert.deepEqual(notices.items.map((n) => [n.kind, n.body]), [['reply', 'All six lectures are in the course folder.']])
})

test('a turn with several progress updates lands them apart from its reply, which says its last words once', async () => {
  let said = ''
  const claude = new FakeEngine(async (r) => {
    const say = (text: string) => { said += text; r.onEvent({ type: 'text', text }) }
    say('[quiet] Started a worker on the diagram.')
    r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'fleet start diagram' } })
    say('\n\nThe worker is halfway.')
    r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'fleet show diagram' } })
    say('\n\nDone: open diagram.svg in Files.')
    r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'fleet ack' } })
    // It ended on a step with no words after it: the engine hands back all it streamed.
    return { text: said, sessionId: 's' }
  })
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'draw the diagram')
  await idle(c, 'assistant')
  const reply = c.get('assistant').messages.at(-1)!
  assert.equal(reply.text, 'Done: open diagram.svg in Files.')
  assert.deepEqual(reply.notes, [{ text: 'Started a worker on the diagram.', before: 0 }, { text: 'The worker is halfway.', before: 1 }])
  assert.equal(reply.steps!.length, 3)
  assert.deepEqual(notices.items.map((n) => n.body), ['Done: open diagram.svg in Files.'])
})

test('a browser-complete directive never shows in the thread, saved history or notifications; one alone leaves nothing (#27)', async () => {
  const d = '::browser-complete{title="Stopped browser access attempt"}'
  let said = ''
  const claude = new FakeEngine(async (r) => {
    const say = (text: string) => { said += text; r.onEvent({ type: 'text', text }) }
    if (r.prompt === 'only') {
      say(d)
      return { text: said, sessionId: 's' }
    }
    say('Opening the page.')
    r.onEvent({ type: 'step', step: { tool: 'Browser', text: 'open' } })
    say(`\n\n${d}`)
    r.onEvent({ type: 'step', step: { tool: 'Browser', text: 'close' } })
    say(`\n\n${d}\nI'll check the available connection and use that route.`)
    return { text: said, sessionId: 's' }
  })
  const { c, store, notices } = setup({ claude })
  await c.send('assistant', 'look it up')
  await idle(c, 'assistant')
  const reply = c.get('assistant').messages.at(-1)!
  assert.equal(reply.text, "I'll check the available connection and use that route.")
  assert.deepEqual(reply.notes, [{ text: 'Opening the page.', before: 0 }])
  assert.ok(!JSON.stringify([...store.list()]).includes('::browser'))
  assert.deepEqual(notices.items.map((n) => n.body), ["I'll check the available connection and use that route."])
  said = ''
  const before = c.get('assistant').messages.length
  await c.send('assistant', 'only')
  await idle(c, 'assistant')
  const alone = c.get('assistant').messages.slice(before).filter((m) => m.role === 'assistant')
  assert.deepEqual(alone.map((m) => [m.text, m.notes ?? null, m.steps?.length ?? 0]), [['', null, 0]])
  assert.equal(notices.items.length, 1)
})

test('a chat on Codex runs its own models in Codex and local models in Codex too', async () => {
  const codex = new FakeEngine(async (r) => ({ text: `codex: ${r.prompt}`, sessionId: 'thread-1' }))
  const codexLocal = new FakeEngine(async (r) => ({ text: `codex local: ${r.prompt}`, sessionId: 'thread-1' }))
  const { c, claude, local } = setup({ codex, codexLocal })
  const chat = await c.create({ agent: 'codex', model: 'codex:gpt-6.1-sol', effort: 'high' })
  assert.equal(chat.agent, 'codex')
  assert.equal(c.list()[0]!.agent, 'codex')
  await c.send(chat.id, 'one')
  await idle(c, chat.id)
  assert.equal(codex.calls[0]!.model, 'gpt-6.1-sol')
  assert.equal(codex.calls[0]!.effort, 'high')
  assert.equal(codex.calls[0]!.cwd, '/h/dev')
  assert.equal(c.get(chat.id).claudeSession, 'thread-1')
  assert.equal(c.get(chat.id).sessionAgent, 'codex')
  await c.update(chat.id, { model: 'local:mac-gemma4-26b' })
  await c.send(chat.id, 'two')
  await idle(c, chat.id)
  assert.equal(codexLocal.calls[0]!.model, 'mac-gemma4-26b')
  assert.equal(codexLocal.calls[0]!.sessionId, 'thread-1') // the same Codex session carries on
  assert.equal(codexLocal.calls[0]!.prompt, 'two')
  assert.equal(claude.calls.length + local.calls.length, 0)
})

test('switching a chat to the other agent starts its own session, told what was said so far', async () => {
  const codex = new FakeEngine(async (r) => ({ text: `codex: ${r.prompt.slice(-3)}`, sessionId: 'thread-1' }))
  const { c, claude } = setup({ codex, codexLocal: codex })
  const chat = await c.create({ model: 'claude:opus' })
  await c.send(chat.id, 'one')
  await idle(c, chat.id)
  await c.update(chat.id, { agent: 'codex', model: 'local:mac-gemma4-26b' })
  await c.send(chat.id, 'two')
  await idle(c, chat.id)
  const first = codex.calls[0]!
  assert.equal(first.sessionId, null) // Claude's session is no use to Codex
  // A local model: the engine puts the recent messages before the prompt when it runs as an agent.
  assert.equal(first.prompt, 'two')
  assert.match(first.recap!, /^\(From Limeade: this conversation was with Claude Code until now/)
  assert.match(first.recap!, /--- User · [^\n]+ ---\none\n\n--- Claude Code · [^\n]+ ---\nclaude: one/)
  assert.match(first.recap!, /The new message:\)\n\n$/)
  await c.send(chat.id, 'six')
  await idle(c, chat.id)
  assert.equal(codex.calls[1]!.sessionId, 'thread-1')
  assert.equal(codex.calls[1]!.prompt, 'six')
  // And back: Claude starts fresh too, told about the Codex part.
  await c.update(chat.id, { agent: 'claude', model: 'claude:sonnet' })
  assert.equal(c.get(chat.id).agent, undefined)
  await c.send(chat.id, 'ten')
  await idle(c, chat.id)
  assert.equal(claude.calls[1]!.sessionId, null)
  assert.match(claude.calls[1]!.prompt, /^\(From Limeade: this conversation was with Codex until now[\s\S]*--- Codex · [^\n]+ ---\ncodex: two[\s\S]*ten$/)
  assert.equal(claude.calls[1]!.recap, undefined)
  assert.equal(c.get(chat.id).sessionAgent, undefined)
  assert.equal(c.get(chat.id).claudeSession, 'sess-1')
})

test('without the fleet scripts the Assistant is told nothing about fleets or handoffs', async () => {
  const { c, claude } = setup({ fleetNotes: null })
  await c.send('assistant', 'hello')
  await idle(c, 'assistant')
  assert.equal(claude.calls[0]!.prompt, 'hello')
  assert.doesNotMatch(claude.calls[0]!.appendSystemPrompt!, /fleet|handoff|wrap-up|homelab/i)
  assert.match(claude.calls[0]!.appendSystemPrompt!, /\[quiet\].*\[needs you\]/)
})

test('the Assistant switches to Codex as the same agent, told the recent conversation, and back', async () => {
  const codex = new FakeEngine(async (r) => ({ text: '[needs you] **TL;DR:** look at this', sessionId: 'thread-1' }))
  const { c, claude, inbox } = setup({ codex, codexLocal: codex })
  await c.send('assistant', 'one')
  await idle(c, 'assistant')
  const switched = await c.update('assistant', { agent: 'codex', model: 'local:mac-gemma4-26b' })
  assert.equal(switched.agent, 'codex')
  await c.send('assistant', 'two')
  await idle(c, 'assistant')
  const first = codex.calls[0]!
  assert.equal(first.agent, 'assistant')
  assert.equal(first.sessionId, null)
  assert.equal(first.appendSystemPrompt, claude.calls[0]!.appendSystemPrompt)
  assert.equal(first.prompt, `${freshStart(SCRIPTS)}two`)
  assert.match(first.recap!, /this conversation was with Claude Code until now[\s\S]*--- User · [^\n]+ ---\none\n/)
  // Its reply lands like Claude's: [needs you] goes to the bell.
  assert.equal(c.get('assistant').messages.at(-1)!.text, '**TL;DR:** look at this')
  assert.equal(inbox.items.length, 1)
  await c.send('assistant', 'three')
  await idle(c, 'assistant')
  assert.equal(codex.calls[1]!.sessionId, 'thread-1')
  assert.equal(codex.calls[1]!.prompt, 'three')
  await c.update('assistant', { agent: 'claude', model: 'claude:opus' })
  await c.send('assistant', 'four')
  await idle(c, 'assistant')
  assert.equal(claude.calls[1]!.sessionId, null)
  assert.match(claude.calls[1]!.prompt, /this conversation was with Codex until now[\s\S]*TL;DR:\*\* look at this/)
  await assert.rejects(c.update('assistant', { where: { folder: '~/dev/app' } }), /Assistant always works/)
})

test('Codex only where the hub has it, and only on models it runs', async () => {
  const { c } = setup()
  await assert.rejects(c.create({ agent: 'codex', model: 'local:m' }), /Codex isn't set up/)
  const codex = new FakeEngine(async () => ({ text: 'x', sessionId: 't' }))
  const { c: c2 } = setup({ codex, codexLocal: codex })
  await assert.rejects(c2.create({ agent: 'codex', model: 'claude:opus' }), /Codex can't run that model/)
  await assert.rejects(c2.create({ agent: 'robot' }), /agent must be/)
  const chat = await c2.create({ model: 'claude:opus' })
  await assert.rejects(c2.update(chat.id, { agent: 'codex' }), /Codex can't run that model/)
  await assert.rejects(c2.update(chat.id, { model: 'codex:gpt-6.1-sol' }), /Claude Code can't run that model/)
  assert.equal((await c2.update(chat.id, { agent: 'codex', model: 'codex:gpt-6-luna' })).agent, 'codex')
  await assert.rejects(c2.update('assistant', { agent: 'codex' }), /Codex can't run that model/)
})

test('a Codex turn that outlives a hub restart is picked up by Codex, in its own session', async () => {
  const { c, store } = setup()
  const chat = await c.create({ agent: undefined, model: 'local:m' })
  // As an earlier hub left it: a Codex turn running in its keeper.
  const saved = store.get(chat.id)!
  store.chats.set(chat.id, { ...saved, agent: 'codex', model: 'codex:gpt-6.1-sol', claudeSession: 'thread-9', sessionAgent: 'codex', turnRunning: 'x',
    liveTurn: { engine: 'codex', handle: 'codex-1', replyId: 'r1', source: 'chat', model: 'codex:gpt-6.1-sol' } })
  const picked: TurnRequest[] = []
  const codex: TurnEngine = { run: async () => ({ text: '', sessionId: null }), reattach: async (_h, r) => { picked.push(r); return { text: 'done after restart', sessionId: 'thread-9' } } }
  const c2 = new Conversations({
    store, notices: new MemNotices(), engines: { claude: new FakeEngine(async () => ({ text: '', sessionId: null })), local: new FakeEngine(async () => ({ text: '', sessionId: null })), codex },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app' as FleetMode, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} }, defaultChatModel: 'local:m',
  })
  await idle(c2, chat.id)
  assert.equal(picked[0]!.sessionId, 'thread-9')
  assert.equal(c2.get(chat.id).messages.at(-1)!.text, 'done after restart')
  assert.equal(c2.get(chat.id).sessionAgent, 'codex')
})

test('with fleet scripts the Assistant is told exactly what it was told before workers were built in', () => {
  assert.equal(freshStart(SCRIPTS), '(New assistant conversation, reached through Limeade. Before anything else, run ' +
    '~/bin/fleet digest and read ~/.claude/handoffs/assistant.md to pick up where the last assistant left off.)\n\n')
  const note = assistantNote(SCRIPTS)
  assert.ok(note.endsWith([
    'Fleet events arrive as messages starting with "[fleet event]": handle them exactly as you would a fleet-rewake wake-up, then ~/bin/fleet ack.',
    'Do not write your session id to ~/.claude/fleet/assistant-session; the hub delivers fleet events to you.',
    'When your context gets large, hand off yourself: run the wrap-up skill, tell the user in one line, then after your reply schedule POST /chats/assistant/new-session (see assistant.md); never ask them to start it.',
  ].join(' ')))
})

test('with built-in workers the Assistant is told the bundled fleet command, and events say fleet ack', async () => {
  const { c, claude } = setup({ fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-11-17T10:00:00Z dark-theme reported: done: shipped'] })
  await c.checkFleet()
  await idle(c, 'assistant')
  const call = claude.calls[0]!
  assert.match(call.appendSystemPrompt!, /fleet start <role> "<Title>" <folder> <brief-file>/)
  // A worker = role + engine + model: the role's first combo unless it picks one, and it escalates on a failed check.
  assert.match(call.appendSystemPrompt!, /its role's first combo .* `limeade roles` .* `--escalates <worker>`/)
  // Handed-off work goes to visible workers, not subagents Limeade can't show (issue #6).
  assert.match(call.appendSystemPrompt!, /You have no subagents of your own here, so any job you hand off goes to a worker/)
  assert.doesNotMatch(call.appendSystemPrompt!, /quick lookups/)
  assert.match(call.appendSystemPrompt!, /only after `fleet start` succeeded/)
  assert.doesNotMatch(call.appendSystemPrompt!, /~\/bin|\.claude|homelab/i)
  assert.match(call.prompt, /^\(New assistant conversation[^)]*fleet digest/)
  assert.match(call.prompt, /\[fleet event\] Fleet events \(handle each, then fleet ack\):\n1 2026-11-17T10:00:00Z dark-theme reported: done: shipped$/)
})

test('finished work leads with what was made, and says so when it cannot point to it (issue #11)', () => {
  for (const fleet of [null, SCRIPTS, { kind: 'builtin' } as const]) {
    const note = assistantNote(fleet)
    assert.match(note, /lead with it: the first line names it and the next line is where to open it \(a link or its full path\)/)
    assert.match(note, /Don't retell the workers' progress or the checks they ran/)
    assert.match(note, /any limitation that matters/)
    assert.match(note, /If you can't point to it .* say that plainly .* never just that it's ready/)
  }
  // Workers hand the Assistant where the result is, so it has something to lead with.
  assert.match(WORKER_CLI_NOTE, /your done line says where it is: its link or full path/)
  assert.match(WORKER_NOTE, /`links` saying where it is: its link or full path/)
  const defaults = readFileSync(new URL('../defaults/assistant.md', import.meta.url), 'utf8')
  assert.match(defaults, /When a job made something .* put it first/)
  // A job with independent parts is split by the Assistant itself, one worker per part (any runtime or model).
  assert.match(defaults, /Split a job with independent parts yourself, however small each looks \(an app, a feature, "X with a, b and c"\): one worker per part \(own worktree and branch\), all started at once with `worker_start`, plus one worker to merge them/)
  assert.match(defaults, /Keep a truly small change in one worker\. Never hand the splitting to a worker\. Stay within any limit on running workers\./)
  // He never has to open a terminal: the Assistant runs it, or has a worker do it.
  assert.match(defaults, /Never ask the user to run a command or open a terminal; run it yourself or have a worker do it\./)
  // It stays free while work runs (busy-day eval): only quick things itself, everything else and every long command to a worker.
  assert.match(defaults, /Answer each message fast: do only quick things yourself \(an answer, a lookup, a one-command check\)\./)
  assert.match(defaults, /Hand everything else to a worker with `worker_start`/)
  assert.match(defaults, /Never run long commands \(tests, builds, installs\) yourself, even in the background: a worker runs them\./)
})

test('a worker chat runs as its persona in its folder, told how to report, with its name in the environment', async () => {
  const { c, claude } = setup({ fleetNotes: { kind: 'builtin' } })
  await c.update('assistant', { model: 'claude:sonnet' })
  const w = await c.createWorker({ title: 'Dark theme', worker: { slug: 'dark-theme', persona: 'developer' }, folder: '/h/dev/app', brief: 'Add a dark theme' })
  await idle(c, w.id)
  const call = claude.calls[0]!
  assert.equal(call.agent, 'developer')
  assert.equal(call.model, 'sonnet')
  assert.equal(call.mode, 'auto')
  assert.equal(call.cwd, '/h/dev/app')
  assert.equal(call.prompt, 'Add a dark theme')
  assert.equal(call.appendSystemPrompt, WORKER_CLI_NOTE)
  assert.equal(call.controlPlane, undefined)
  assert.deepEqual(call.env, { FLEET_SLUG: 'dark-theme' })
  assert.equal(call.noSubagents, undefined) // workers keep their own subagents
  assert.equal(c.get(w.id).title, 'Dark theme')
  assert.equal(c.get(w.id).renamed, true)
})

test("workers' chats send no notifications by default; the Assistant and his own chats still do", async () => {
  const claude = new FakeEngine((r) => r.prompt !== 'Ask first' ? Promise.resolve({ text: `ok: ${r.prompt}`, sessionId: 's' }) : new Promise((resolve) => {
    r.onEvent({ type: 'approval', request: { tool: 'Bash', text: 'npm test', description: '', alwaysLabel: '' }, answer: () => resolve({ text: 'Ran it.', sessionId: 's' }) })
  }))
  const { c, notices, inbox } = setup({ claude, fleetNotes: { kind: 'builtin' } })
  const approvals: { id: string; chatId: string }[] = []
  c.on('approval', (a) => approvals.push(a))
  await c.update('assistant', { model: 'claude:sonnet' })
  const w = await c.createWorker({ title: 'Push check', worker: { slug: 'push-check' }, folder: '/h/dev', brief: 'Report done' })
  await idle(c, w.id)
  await c.send(w.id, 'Ask first')
  while (!approvals.length) await new Promise((r) => setTimeout(r, 5))
  // The approval still reaches the app (and, through the worker records, the Assistant), but no buzz or bell.
  assert.equal(approvals[0]!.chatId, w.id)
  c.answer(approvals[0]!.id, 'yes')
  await idle(c, w.id)
  assert.equal(notices.items.length, 0)
  assert.equal(inbox.all().length, 0)
  await c.send('assistant', 'hello')
  await idle(c, 'assistant')
  const chat = await c.create({ model: 'claude:sonnet' })
  await c.send(chat.id, 'hi')
  await idle(c, chat.id)
  assert.deepEqual(notices.items.map((n) => [n.kind, n.chatId]), [['reply', 'assistant'], ['reply', chat.id]])
})

test("workers' chats stay off the Chat list: not listed, and no list updates about them", async () => {
  const { c } = setup({ fleetNotes: { kind: 'builtin' } })
  const listed: { id: string }[] = []
  c.on('chat', (d) => listed.push(d))
  await c.update('assistant', { model: 'claude:sonnet' })
  const w = await c.createWorker({ title: 'Push check', worker: { slug: 'push-check' }, folder: '/h/dev', brief: 'Report done' })
  await idle(c, w.id)
  await c.update(w.id, { title: 'Push check 2', model: 'claude:opus' })
  await c.send(w.id, 'again')
  await idle(c, w.id)
  const mine = await c.create({ model: 'claude:sonnet' })
  assert.deepEqual(listed.map((d) => d.id), [mine.id])
  assert.deepEqual(c.list().map((x) => x.id), [mine.id])
  assert.deepEqual(c.workerChats().map((x) => x.id), [w.id])
})

test('with workers notifying turned on, a worker\'s reply notifies like a chat', async () => {
  const { c, notices } = setup({ fleetNotes: { kind: 'builtin' }, workersNotify: true })
  await c.update('assistant', { model: 'claude:sonnet' })
  const w = await c.createWorker({ title: 'Push check', worker: { slug: 'push-check' }, folder: '/h/dev', brief: 'Report done' })
  await idle(c, w.id)
  assert.deepEqual(notices.items.map((n) => [n.kind, n.chatId]), [['reply', w.id]])
})

test('with an agent that cannot steer, a message sent while a reply streams waits below it, and the reply lands above it', async () => {
  let finish!: (r: TurnResult) => void
  const claude = new FakeEngine((r) => (!r.prompt.includes('look into it') ? Promise.resolve({ text: `ok: ${r.prompt}`, sessionId: 's' }) : new Promise((resolve) => {
    r.onEvent({ type: 'text', text: 'Found the first part.' })
    finish = resolve
  })))
  const { c } = setup({ claude })
  const events: [string, any][] = []
  for (const name of ['message', 'busy']) c.on(name, (e) => events.push([name, e]))
  await c.send('assistant', 'look into it')
  while (!claude.calls.length) await new Promise((r) => setTimeout(r, 5))
  const follow = await c.send('assistant', 'and the second part?')
  // It waits, and the app is told before the message itself arrives.
  assert.deepEqual(c.get('assistant').waiting, [follow.id])
  const told = events.findIndex(([n, e]) => n === 'busy' && e.waiting.includes(follow.id))
  const shown = events.findIndex(([n, e]) => n === 'message' && e.message.id === follow.id)
  assert.ok(told >= 0 && told < shown)
  finish({ text: 'Found the first part. And the rest.', sessionId: 's' })
  await idle(c, 'assistant')
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Found the first part. And the rest.'],
    ['user', 'and the second part?'],
    ['assistant', 'ok: and the second part?'],
  ])
  // The app is told where the reply goes; the next one, with nothing waiting, goes at the end.
  const landed = events.filter(([n, e]) => n === 'message' && e.message.role === 'assistant').map(([, e]) => e.before)
  assert.deepEqual(landed, [follow.id, undefined])
  assert.deepEqual(c.get('assistant').waiting, [])
})

test('[quiet] and [needs you] opening later updates of a reply never show; only the leading one counts', async () => {
  const claude = new FakeEngine(async () => ({ text: 'Initial update\n\n[quiet] Second update\n\n[needs you] Third update', sessionId: 's' }))
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'go')
  await idle(c, 'assistant')
  const reply = c.get('assistant').messages.at(-1)!
  assert.equal(reply.text, 'Initial update\n\nSecond update\n\nThird update')
  assert.equal(reply.quiet, undefined)
  assert.equal(notices.items.length, 1) // not quiet: it still buzzes
})

test('a reply of exactly [silent] shows nothing, buzzes nothing and leaves the bell alone; the turn still ends', async () => {
  for (const said of ['[silent]', '  [SILENT]\n']) {
    const claude = new FakeEngine(async () => ({ text: said, sessionId: 's' }))
    const { c, notices } = setup({ claude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-12-17T10:00:00Z deps reported: working: installing'] })
    const silent: string[] = []
    c.on('silent', (e: { chatId: string }) => silent.push(e.chatId))
    const before = c.get('assistant').messages.filter((m) => m.role === 'assistant').length
    await c.checkFleet()
    await idle(c, 'assistant')
    assert.equal(claude.calls.length, 1)
    assert.equal(c.get('assistant').messages.filter((m) => m.role === 'assistant').length, before)
    assert.equal(c.get('assistant').busy, false)
    assert.equal(notices.items.length, 0)
    assert.deepEqual(c.inboxItems(), [])
    assert.deepEqual(silent, ['assistant'])
  }
})

test('a reply that starts with [silent] and says more shows as [quiet]: in the thread, no buzz', async () => {
  const claude = new FakeEngine(async () => ({ text: '[silent] The deploy finished but the smoke test is flaky.', sessionId: 's' }))
  const { c, notices } = setup({ claude })
  await c.send('assistant', 'go')
  await idle(c, 'assistant')
  const reply = c.get('assistant').messages.at(-1)!
  assert.equal(reply.text, 'The deploy finished but the smoke test is flaky.')
  assert.equal(reply.quiet, true)
  assert.equal(notices.items.length, 0)
})

test('router mode: a worker reply of exactly [silent] adds nothing', async () => {
  const { c, notices } = setup()
  const before = c.get('assistant').messages.length
  await c.routerReply('Shop codes', '[silent]', null)
  assert.equal(c.get('assistant').messages.length, before)
  assert.equal(notices.items.length, 0)
})

/** A turn that takes his messages as it runs (steering), driven step by step by the test. */
class SteerEngine extends FakeEngine {
  turn!: TurnRequest
  finish!: (r: TurnResult) => void
  steered: { id: string; prompt: string }[] = []
  /** How each steer goes: taken in (true) unless the test says otherwise. */
  takes: (prompt: string) => boolean = () => true
  constructor() {
    super((r) => !r.prompt.includes('look into it') ? Promise.resolve({ text: `ok: ${r.prompt}`, sessionId: 's' }) : new Promise((resolve) => {
      this.turn = r
      r.onStart?.('turn-s')
      r.onSteerable?.(async (m) => {
        this.steered.push({ id: m.id, prompt: m.prompt })
        return this.takes(m.prompt)
      })
      this.finish = resolve
    }))
  }
  async reattach(_handle: string, r: TurnRequest) {
    r.onEvent({ type: 'resumed', text: 'Found the first part. Now the second.', steps: [{ tool: 'Bash', text: 'ls' }, { tool: 'Read', text: 'b.md', at: 21 }] })
    r.onEvent({ type: 'text', text: ' Done.' })
    return { text: 'Done.', sessionId: 's' }
  }
}

const turnStarted = async (e: SteerEngine) => {
  while (!e.turn) await new Promise((r) => setTimeout(r, 5))
}

test('a message sent while a reply streams goes into that turn at once, in place, and the reply carries on below it', async () => {
  const claude = new SteerEngine()
  const { c } = setup({ claude })
  const events: [string, any][] = []
  for (const name of ['message', 'delta']) c.on(name, (e) => events.push([name, e]))
  const first = await c.send('assistant', 'look into it')
  await turnStarted(claude)
  claude.turn.onEvent({ type: 'text', text: '[quiet] Found the first part.' })
  claude.turn.onEvent({ type: 'step', step: { tool: 'Bash', text: 'ls' } })
  const follow = await c.send('assistant', 'and the second part?')
  // Into the running turn: nothing waits, and no second turn is started.
  assert.deepEqual(claude.steered, [{ id: follow.id, prompt: 'and the second part?' }])
  assert.deepEqual(c.get('assistant').waiting, [])
  claude.turn.onEvent({ type: 'text', text: 'Second part done.' })
  claude.finish({ text: 'Second part done.', sessionId: 's' })
  await idle(c, 'assistant')
  const msgs = c.get('assistant').messages
  assert.deepEqual(msgs.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Found the first part.'],
    ['user', 'and the second part?'],
    ['assistant', 'Second part done.'],
  ])
  assert.equal(msgs[0]!.id, first.id)
  assert.deepEqual(msgs[1]!.steps?.map((s) => s.tool), ['Bash'])
  assert.equal(msgs[3]!.steps?.length, 0)
  assert.equal(claude.calls.length, 1)
  // The app puts the part above his message wherever it already is, and streams the rest as a new reply.
  const part = events.find(([n, e]) => n === 'message' && e.message.id === msgs[1]!.id)![1]
  assert.equal(part.before, follow.id)
  const lastDelta = events.filter(([n]) => n === 'delta').at(-1)![1]
  assert.deepEqual([lastDelta.messageId, lastDelta.at], [msgs[3]!.id, 0])
})

test('a message sent mid-link, mid-code-block or mid-bold leaves both replies readable Markdown', async () => {
  const cases: [string, string, string, string][] = [
    ['See the [documentation](https://example', '.com/guide) for more.', 'See the', '[documentation](https://example.com/guide) for more.'],
    ['Run this:\n\n```sh\nnpm i', 'nstall\n```\nThen start it.', 'Run this:', '```sh\nnpm install\n```\nThen start it.'],
    ['This is **very imp', 'ortant** to know.', 'This is', '**very important** to know.'],
  ]
  for (const [before, after, part, rest] of cases) {
    const claude = new SteerEngine()
    const { c } = setup({ claude })
    const events: [string, any][] = []
    for (const name of ['message', 'delta', 'live']) c.on(name, (e) => events.push([name, e]))
    await c.send('assistant', 'look into it')
    await turnStarted(claude)
    claude.turn.onEvent({ type: 'text', text: before })
    await c.send('assistant', 'and?')
    // A page reloaded now shows the carried piece as the start of the reply below his message.
    assert.equal(c.get('assistant').live?.text, rest.slice(0, rest.length - after.length))
    claude.turn.onEvent({ type: 'text', text: after })
    claude.finish({ text: before + after, sessionId: 's' })
    await idle(c, 'assistant')
    const msgs = c.get('assistant').messages
    assert.deepEqual(msgs.map((m) => [m.role, m.text]), [['user', 'look into it'], ['assistant', part], ['user', 'and?'], ['assistant', rest]])
    // Live: the app is handed the carried piece for the new reply, and the next piece lines up after it.
    const below = msgs[3]!.id
    let shown = ''
    for (const [n, e] of events) {
      if (e.messageId !== below) continue
      if (n === 'live') shown = e.text
      if (n === 'delta') shown = shown.slice(0, e.at) + e.text
    }
    assert.equal(shown, before.slice(before.length - (rest.length - after.length)) + after)
  }
})

test('several messages in a row all go into the running turn, in the order sent', async () => {
  const claude = new SteerEngine()
  const { c } = setup({ claude })
  await c.send('assistant', 'look into it')
  await turnStarted(claude)
  claude.turn.onEvent({ type: 'text', text: 'Looking.' })
  await c.send('assistant', 'one')
  await c.send('assistant', 'two')
  claude.turn.onEvent({ type: 'text', text: 'Got both.' })
  await c.send('assistant', 'three')
  claude.turn.onEvent({ type: 'text', text: 'Done.' })
  claude.finish({ text: 'Done.', sessionId: 's' })
  await idle(c, 'assistant')
  assert.deepEqual(claude.steered.map((s) => s.prompt), ['one', 'two', 'three'])
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Looking.'],
    ['user', 'one'],
    ['user', 'two'],
    ['assistant', 'Got both.'],
    ['user', 'three'],
    ['assistant', 'Done.'],
  ])
  assert.equal(claude.calls.length, 1)
})

test('a message the turn never took in runs as a turn of its own after it', async () => {
  const claude = new SteerEngine()
  claude.takes = () => false
  const { c } = setup({ claude })
  await c.send('assistant', 'look into it')
  await turnStarted(claude)
  claude.turn.onEvent({ type: 'text', text: 'Almost done.' })
  await c.send('assistant', 'one more thing')
  claude.finish({ text: 'Almost done. Done.', sessionId: 's' })
  await idle(c, 'assistant')
  await new Promise((r) => setTimeout(r, 20))
  await idle(c, 'assistant')
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Almost done.'],
    ['user', 'one more thing'],
    ['assistant', 'ok: one more thing'],
  ])
  assert.equal(claude.calls.at(-1)!.prompt, 'one more thing')
})

test('a steered turn picked up after a hub restart shows and lands only what came after his message', async () => {
  const before = new SteerEngine()
  const { c, store } = setup({ claude: before })
  await c.send('assistant', 'look into it')
  await turnStarted(before)
  while (!store.get('assistant')?.liveTurn) await new Promise((r) => setTimeout(r, 5))
  before.turn.onEvent({ type: 'text', text: 'Found the first part.' })
  before.turn.onEvent({ type: 'step', step: { tool: 'Bash', text: 'ls' } })
  await c.send('assistant', 'and the second?')
  const live = store.get('assistant')!.liveTurn!
  assert.deepEqual(live.cut, { text: 'Found the first part.'.length, steps: 1 })
  await c.close()

  const after = new SteerEngine()
  const events: [string, any][] = []
  const c2 = hubWith(store, after)
  c2.on('live', (e) => events.push(['live', e]))
  await new Promise((r) => setTimeout(r, 20))
  await idle(c2, 'assistant')
  const msgs = c2.get('assistant').messages
  assert.deepEqual(msgs.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Found the first part.'],
    ['user', 'and the second?'],
    ['assistant', 'Now the second. Done.'],
  ])
  assert.equal(msgs[3]!.id, live.replyId)
  assert.deepEqual(msgs[3]!.steps?.map((s) => [s.tool, s.at]), [['Read', 0]])
  assert.equal(events[0]![1].text, ' Now the second.')
})

test('a chat-only model that cannot steer still queues, with its message shown waiting', async () => {
  // The plain engine never calls onSteerable, like LiteLLM's chat-only turns.
  let finish!: (r: TurnResult) => void
  const local = new FakeEngine((r) => (r.prompt !== 'first' ? Promise.resolve({ text: `local: ${r.prompt}`, sessionId: null }) : new Promise((resolve) => { finish = resolve })))
  const { c } = setup({ local })
  const chat = await c.create({})
  await c.send(chat.id, 'first')
  while (!local.calls.length) await new Promise((r) => setTimeout(r, 5))
  const next = await c.send(chat.id, 'second')
  assert.deepEqual(c.get(chat.id).waiting, [next.id])
  finish({ text: 'one', sessionId: null })
  await idle(c, chat.id)
  assert.deepEqual(c.get(chat.id).messages.map((m) => m.text), ['first', 'one', 'second', 'local: second'])
})

test('cantSteer: true only for a turn under way on a runtime that cannot take a message as it runs', async () => {
  let finish!: (r: TurnResult) => void
  let steerable = false
  const local = new FakeEngine((r) => new Promise((resolve) => {
    finish = resolve
    if (steerable) r.onSteerable?.(() => new Promise(() => {}))
    r.onEvent({ type: 'text', text: 'Working' })
  }))
  const { c } = setup({ local })
  const chat = await c.create({})
  assert.equal(c.cantSteer(chat.id), false)
  await c.send(chat.id, 'first')
  while (!c.cantSteer(chat.id)) await new Promise((r) => setTimeout(r, 5))
  finish({ text: 'one', sessionId: null })
  await idle(c, chat.id)
  assert.equal(c.cantSteer(chat.id), false)
  steerable = true
  await c.send(chat.id, 'again')
  while (!local.calls[1]) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(c.cantSteer(chat.id), false)
  finish({ text: 'two', sessionId: null })
  await idle(c, chat.id)
})

test('"Just chat" is kept on the chat and asks a local model for a plain chat; Claude chats ignore it', async () => {
  const { c, local, claude } = setup()
  const chat = await c.create({})
  assert.equal((await c.update(chat.id, { plainChat: true })).plainChat, true)
  await assert.rejects(c.update(chat.id, { plainChat: 'yes' }), /true or false/)
  await c.send(chat.id, 'hi')
  await idle(c, chat.id)
  assert.equal(local.calls[0]!.plainChat, true)
  await c.update(chat.id, { model: 'claude:sonnet' })
  await c.send(chat.id, 'again')
  await idle(c, chat.id)
  assert.equal(claude.calls[0]!.plainChat, undefined)
  assert.equal((await c.update(chat.id, { plainChat: false })).plainChat, undefined)
})

test('a message sent into a kept turn that comes back after a hub restart runs once, as a turn of its own', async () => {
  // The first hub hands his message into the running turn, then goes away before it's settled.
  const before = new FakeEngine((r) => new Promise(() => {
    r.onStart?.('turn-1')
    r.onSteerable?.(() => new Promise(() => {}))
    r.onEvent({ type: 'text', text: 'Working' })
  }))
  const { c, store } = setup({ claude: before })
  await c.send('assistant', 'start the job')
  while (!store.get('assistant')?.liveTurn) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 10))
  const steered = await c.send('assistant', 'use the staging db')
  assert.deepEqual(store.get('assistant')!.queuedTurns ?? [], []) // it went into the turn, not the queue
  await c.close()
  // The next hub picks the turn up; its engine says that message came back (twice: a replay and the end).
  const after = new FakeEngine(async (r) => ({ text: `ok: ${r.prompt}`, sessionId: 'sess-1' }))
  ;(after as TurnEngine).reattach = async (_h, r) => {
    r.onSteerReturned?.(steered.id)
    r.onSteerReturned?.(steered.id)
    return { text: 'Working. Done.', sessionId: 'sess-1' }
  }
  const c2 = hubWith(store, after)
  await new Promise((r) => setTimeout(r, 20))
  await idle(c2, 'assistant')
  assert.deepEqual(after.calls.map((x) => x.prompt), ['use the staging db'])
  assert.deepEqual(store.get('assistant')!.queuedTurns, [])
})

/** Codex replying as the Assistant, reporting `used` of a 100k window after each turn. */
function codexAt(used: (req: TurnRequest) => number, fail?: (req: TurnRequest) => boolean) {
  return new FakeEngine(async (r) => {
    r.onTrace?.({ type: 'usage', at: 0, used: used(r), size: 100_000 })
    if (fail?.(r)) throw new Error('handoff broke')
    return { text: `codex: ${r.prompt.slice(-20)}`, sessionId: 'thread-1' }
  })
}

test('the Assistant on Codex hands off by itself when its context is nearly full, before a queued message runs', async () => {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const codex = new FakeEngine(async (r) => {
    if (r.prompt.endsWith('one')) await held
    r.onTrace?.({ type: 'usage', at: 0, used: r.prompt.endsWith('one') ? 80_000 : 10_000, size: 100_000 })
    return { text: '[quiet] ok', sessionId: 'thread-1' }
  })
  const { c } = setup({ codex, codexLocal: codex })
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  await c.send('assistant', 'one')
  await c.send('assistant', 'two') // queued behind the running turn
  release()
  await idle(c, 'assistant')
  assert.equal(codex.calls.length, 3)
  assert.equal(codex.calls[1]!.prompt, handoffPrompt(SCRIPTS, 80))
  assert.equal(codex.calls[1]!.sessionId, 'thread-1') // written in the full session
  assert.match(codex.calls[1]!.prompt, /wrap-up.*~\/\.claude\/handoffs\/assistant\.md/)
  // His queued message runs in a fresh session that reads the digest and the handoff, told its recent messages.
  assert.equal(codex.calls[2]!.sessionId, null)
  assert.ok(codex.calls[2]!.prompt.startsWith(freshStart(SCRIPTS)))
  assert.match(codex.calls[2]!.prompt, /new session of the same conversation[\s\S]*--- User · [^\n]+ ---\none\n\n--- You · [^\n]+ ---\nok\n[\s\S]*\(The new message:\)\n\ntwo$/)
  assert.equal(c.get('assistant').messages.filter((m) => m.text === HANDED_OFF).length, 1)
  // Not full any more: no second handoff.
  await c.send('assistant', 'three')
  await idle(c, 'assistant')
  assert.equal(codex.calls.length, 4)
})

test('the handoff turn shows nothing in the chat, even when it replies in words; the handed-off line shows once', async () => {
  // A model that ignores [silent]: it streams words and a tool step, then replies "Handoff saved."
  const codex = new FakeEngine(async (r) => {
    const handoff = r.prompt.startsWith('(From Limeade')
    if (handoff) {
      r.onEvent({ type: 'step', step: { tool: 'Bash', text: 'cat > ~/.claude/handoffs/assistant.md' } })
      r.onEvent({ type: 'text', text: 'Handoff saved.' })
    }
    r.onTrace?.({ type: 'usage', at: 0, used: handoff ? 85_000 : 80_000, size: 100_000 })
    return { text: handoff ? 'Handoff saved.' : 'ok', sessionId: 'thread-1' }
  })
  const { c, notices } = setup({ codex, codexLocal: codex })
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  const streamed: string[] = []
  for (const name of ['delta', 'step', 'live']) c.on(name, (e: { chatId: string }) => { if (codex.calls.length > 1) streamed.push(name) })
  const shown: string[] = []
  c.on('message', (e: { message: { text: string } }) => shown.push(e.message.text))
  await c.send('assistant', 'one')
  await idle(c, 'assistant')
  assert.equal(codex.calls.length, 2)
  assert.match(codex.calls[1]!.prompt, /reply with exactly \[silent\]\.\)$/)
  assert.doesNotMatch(codex.calls[1]!.prompt, /\[quiet\]/)
  const texts = c.get('assistant').messages.map((m) => m.text)
  assert.ok(!texts.some((t) => /Handoff saved/.test(t)))
  assert.ok(!c.get('assistant').messages.some((m) => m.steps?.some((s) => /handoffs/.test(s.text))))
  assert.deepEqual(streamed, [])
  assert.ok(!shown.some((t) => /Handoff saved/.test(t)))
  assert.ok(!notices.items.some((n) => /Handoff saved/.test(n.body)))
  assert.equal(texts.filter((t) => t === HANDED_OFF).length, 1)
  assert.equal(texts.at(-1), HANDED_OFF)
})

test('a failed handoff turn says nothing in the chat but the handed-off line', async () => {
  const codex = codexAt(() => 90_000, (r) => r.prompt.startsWith('(From Limeade'))
  const { c, notices } = setup({ codex })
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  const was = console.error
  console.error = () => undefined
  try {
    await c.send('assistant', 'one')
    await idle(c, 'assistant')
  } finally {
    console.error = was
  }
  const after = c.get('assistant').messages.slice(c.get('assistant').messages.findIndex((m) => m.role === 'assistant') + 1)
  assert.deepEqual(after.map((m) => m.text), [HANDED_OFF])
  assert.ok(!notices.items.some((n) => /handoff broke/.test(n.body)))
})

test('a handoff turn that outlives a hub restart still shows nothing, and the next hub finishes the swap', async () => {
  const { c, store } = setup()
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  // As an earlier hub left it: the handoff turn running in its keeper.
  store.chats.set('assistant', { ...store.get('assistant')!, claudeSession: 'sess-full', turnRunning: 'x',
    liveTurn: { engine: 'claude', handle: 'turn-9', replyId: 'r9', source: 'system', model: 'claude:opus', hush: true } })
  const kept: TurnEngine = {
    run: async () => ({ text: '', sessionId: null }),
    reattach: async (_h, r) => { r.onEvent({ type: 'text', text: 'Handoff saved.' }); return { text: 'Handoff saved.', sessionId: 'sess-full' } },
  }
  const notices = new MemNotices()
  const c2 = hubWith(store, kept, notices)
  const streamed: string[] = []
  for (const name of ['delta', 'step', 'live']) c2.on(name, () => streamed.push(name))
  await new Promise((r) => setTimeout(r, 20))
  await idle(c2, 'assistant')
  const texts = c2.get('assistant').messages.map((m) => m.text)
  assert.ok(!texts.some((t) => /Handoff saved/.test(t)))
  assert.deepEqual(streamed, [])
  assert.equal(notices.items.length, 0)
  assert.equal(texts.filter((t) => t === HANDED_OFF).length, 1)
  assert.equal(c2.get('assistant').claudeSession, null)
})

test('no automatic handoff below the line, or for a worker on Codex', async () => {
  const claude = new FakeEngine(async (r) => {
    r.onTrace?.({ type: 'usage', at: 0, used: 74_000, size: 100_000 })
    return { text: 'ok', sessionId: 'sess-1' }
  })
  const codex = codexAt(() => 74_000)
  const { c } = setup({ claude, codex })
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  assert.equal(claude.calls.length, 1)
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  assert.equal(codex.calls.length, 1)
  const full = codexAt(() => 99_000)
  const w = setup({ codex: full })
  const chat = await w.c.create({ agent: 'codex', model: 'codex:gpt-6.1-sol' })
  await w.c.send(chat.id, 'job')
  await idle(w.c, chat.id)
  assert.equal(full.calls.length, 1)
})

test('the context headroom counts from the session\'s own starting size, not from zero', async () => {
  // A fresh session starts at 55k (instructions and tool lists), then grows 3k a model call; a 1M window.
  let used = 0
  const claude = new FakeEngine(async (r) => {
    used = r.sessionId ? used + 3_000 : 55_000
    r.onTrace?.({ type: 'usage', at: 0, used, size: 1_000_000 })
    used += 3_000
    r.onTrace?.({ type: 'usage', at: 0, used, size: 1_000_000 })
    return { text: 'ok', sessionId: 'sess-1' }
  })
  const { c, store } = setup({ claude, assistantContextHeadroom: 60_000 })
  for (const m of ['a', 'b', 'c', 'd', 'e']) await c.send('assistant', m)
  await idle(c, 'assistant')
  // 58k, 64k, 70k, 76k, 82k: an absolute 60k cap would have handed off after the second message.
  assert.equal(claude.calls.length, 5)
  assert.equal(store.get('assistant')!.contextStart, 55_000)
  assert.equal(c.get('assistant').messages.filter((m) => m.text === HANDED_OFF).length, 0)
  // Past 55k + 60k it hands off.
  for (let i = 0; i < 6; i++) await c.send('assistant', `more ${i}`)
  await idle(c, 'assistant')
  assert.equal(c.get('assistant').messages.filter((m) => m.text === HANDED_OFF).length, 1)
})

test('a failed handoff still starts a fresh session', async () => {
  const codex = codexAt(() => 90_000, (r) => r.prompt.startsWith('(From Limeade'))
  const { c } = setup({ codex })
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  const errors: unknown[] = []
  const was = console.error
  console.error = (...a: unknown[]) => void errors.push(a)
  try {
    await c.send('assistant', 'one')
    await idle(c, 'assistant')
  } finally {
    console.error = was
  }
  assert.equal(codex.calls.length, 2)
  assert.equal(c.get('assistant').claudeSession, null)
  assert.equal(c.get('assistant').messages.at(-1)!.text, HANDED_OFF)
  assert.equal(errors.length, 1)
  await c.send('assistant', 'two')
  await idle(c, 'assistant')
  assert.equal(codex.calls[2]!.sessionId, null)
})

const SERVER = (c: ControlCaller) => ({ name: 'limeade', command: '/usr/bin/node', args: ['limeade.mjs', 'mcp'], env: [{ name: 'LIMEADE_MCP_TOKEN', value: `tok-${c.kind}-${c.slug}` }] })

test("with the control plane, a worker's session gets its own limeade server and is told the tools", async () => {
  const asked: ControlCaller[] = []
  const { c, claude } = setup({ fleetNotes: { kind: 'builtin' }, limeadeServer: (who) => (asked.push(who), SERVER(who)) })
  const w = await c.createWorker({ title: 'Dark theme', worker: { slug: 'dark-theme', persona: 'developer' }, folder: '/h/dev/app', brief: 'Add a dark theme' })
  await idle(c, w.id)
  const call = claude.calls[0]!
  assert.deepEqual(asked, [{ kind: 'worker', slug: 'dark-theme' }])
  assert.deepEqual(call.controlPlane, SERVER({ kind: 'worker', slug: 'dark-theme' }))
  assert.equal(call.appendSystemPrompt, WORKER_NOTE)
  for (const tool of ['report', 'ask', 'done', 'brief']) assert.match(WORKER_NOTE, new RegExp(`\`${tool}\``))
  assert.match(WORKER_NOTE, /`left_open`/)
  // The fleet command stays only as the fallback, and nothing tells a worker to start workers.
  assert.match(WORKER_NOTE, /Only if you have no limeade tools, report with `fleet status/)
  assert.doesNotMatch(WORKER_NOTE + WORKER_CLI_NOTE, /fleet (start|wait|show|stop)/)
  assert.match(WORKER_NOTE, /You can't start, steer or stop other workers/)
  // A new change keeps the earlier ones, on every runtime.
  for (const note of [WORKER_NOTE, WORKER_CLI_NOTE]) assert.match(note, /never undo, restore or rewrite away earlier changes/)
  // The token is in the server entry only: never in the brief, the note or the environment.
  assert.doesNotMatch(call.prompt + call.appendSystemPrompt + JSON.stringify(call.env), /tok-/)
})

test("with the control plane, the Assistant's session gets its server and is told its tools, not the fleet command", async () => {
  const { c, claude } = setup({ fleetNotes: { kind: 'builtin', handoff: '~/h.md' }, limeadeServer: SERVER })
  await c.send('assistant', 'hi')
  await idle(c, 'assistant')
  const call = claude.calls[0]!
  assert.deepEqual(call.controlPlane, SERVER({ kind: 'assistant', slug: 'assistant' }))
  for (const tool of ['worker_start', 'worker_send', 'worker_restart', 'worker_stop', 'workers', 'inbox', 'ack', 'tasks', 'task_set']) {
    assert.match(call.appendSystemPrompt!, new RegExp(`\`${tool}\``))
  }
  assert.match(call.appendSystemPrompt!, /a role \+ a runtime \+ a model/)
  assert.match(call.appendSystemPrompt!, /only after `worker_start` succeeded/)
  assert.doesNotMatch(call.appendSystemPrompt!, /fleet start <role>/)
  assert.match(call.prompt, /^\(New assistant conversation[^)]*call `workers`, `inbox` and `tasks` and read ~\/h.md/)
  // A hub without the control plane tells it the fleet command, as before.
  assert.match(assistantNote({ kind: 'builtin' }), /fleet start <role>/)
  // A plain chat gets no server.
  const chat = await c.create({ model: 'claude:sonnet' })
  await c.send(chat.id, 'hello')
  await idle(c, chat.id)
  assert.equal(claude.calls.at(-1)!.controlPlane, undefined)
})

// Reported 2026-12-14: a fresh Assistant session forgot what it had just told the user. Whatever the model wrote
// in its handoff, the new session is told its recent messages word for word from the hub's record.
const LONG_ANSWER = `**TL;DR:** The hub listens on 127.0.0.1:8797 and the tunnel is the only way in.\n\n${'Details of the setup, line after line. '.repeat(300)}\nLast line of the answer.`

test('a fresh Assistant session after a swap can answer "what did you just tell me?"', async () => {
  let n = 0
  const codex = new FakeEngine(async (r) => {
    n++
    r.onTrace?.({ type: 'usage', at: 0, used: n === 1 ? 80_000 : 10_000, size: 100_000 })
    return { text: n === 1 ? LONG_ANSWER : n === 2 ? '[quiet] Handoff written.' : 'ok', sessionId: `thread-${n}` }
  })
  const { c } = setup({
    codex,
    // A handoff that left the answer out, as the model at work did.
    handoffNote: async () => ({ path: '~/.claude/handoffs/assistant.md', text: 'Working on the hub. Nothing urgent.', at: '2026-12-14T15:00:00Z' }),
    openItems: async () => ['job #4 running: Fix the tunnel (worker tunnel-fix)'],
  })
  await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  await c.send('assistant', 'How is the hub reached from outside?')
  await idle(c, 'assistant')
  await c.send('assistant', 'What did you just tell me?')
  await idle(c, 'assistant')
  assert.equal(codex.calls.length, 3)
  const fresh = codex.calls[2]!
  assert.equal(fresh.sessionId, null)
  // Its own last answer, whole (it is longer than any old cut), and the question it answered.
  assert.ok(fresh.prompt.includes(`--- You · `))
  assert.ok(fresh.prompt.includes(LONG_ANSWER))
  assert.match(fresh.prompt, /--- User · [^\n]+ ---\nHow is the hub reached from outside\?/)
  assert.match(fresh.prompt, /"You" are your own replies, exactly as you sent them/)
  // The handoff note inline (so the read instruction goes), then the open items, then his message last.
  assert.match(fresh.prompt, /handoff note you wrote \(~\/\.claude\/handoffs\/assistant\.md, written 2026-12-14 15:00 UTC\)[\s\S]*Working on the hub/)
  assert.doesNotMatch(fresh.prompt, /and read ~\/\.claude\/handoffs/)
  assert.match(fresh.prompt, /Open items, from Limeade's records:\)\n- job #4 running: Fix the tunnel/)
  assert.ok(fresh.prompt.endsWith('(The new message:)\n\nWhat did you just tell me?'))
  // The next turn carries on in the new session: told once.
  await c.send('assistant', 'thanks')
  await idle(c, 'assistant')
  assert.equal(codex.calls[3]!.prompt, 'thanks')
})

test('a new session asked for on Claude Code, and a lost session, are told the recent messages too', async () => {
  const { c, claude } = setup()
  await c.send('assistant', 'Pick a colour')
  await idle(c, 'assistant')
  await c.newAssistantSession()
  await c.send('assistant', 'what did you just tell me?')
  await idle(c, 'assistant')
  assert.equal(claude.calls[1]!.sessionId, null)
  assert.match(claude.calls[1]!.prompt, /--- You · [^\n]+ ---\nclaude: [\s\S]*Pick a colour[\s\S]*\(The new message:\)\n\nwhat did you just tell me\?$/)
  // A worker whose session the runtime lost: the retry is a fresh session that's told the conversation.
  let lose = false
  const eng = new FakeEngine(async (r) => (lose && r.sessionId ? { text: '', sessionId: null, error: 'gone', sessionLost: true } : { text: `said: ${r.prompt.slice(-4)}`, sessionId: 's1' }))
  const w = setup({ claude: eng })
  const chat = await w.c.create({ model: 'claude:opus' })
  await w.c.send(chat.id, 'first')
  await idle(w.c, chat.id)
  lose = true
  await w.c.send(chat.id, 'next')
  await idle(w.c, chat.id)
  assert.equal(eng.calls[1]!.prompt, 'next')
  assert.equal(eng.calls[2]!.sessionId, null)
  assert.match(eng.calls[2]!.prompt, /--- User · [^\n]+ ---\nfirst\n\n--- You · [^\n]+ ---\nsaid: irst\n[\s\S]*next$/)
})

test('a brand-new session with nothing said yet gets no carry-over', async () => {
  const { c, claude } = setup({ fleetNotes: null })
  const chat = await c.create({ model: 'claude:opus' })
  await c.send(chat.id, 'hello')
  await idle(c, chat.id)
  assert.equal(claude.calls[0]!.prompt, 'hello')
})

// Reported 2026-12-15: every morning the Assistant on Claude Code had forgotten what was talked about the
// evening before. Overnight, monitor and worker events filled its context; Claude Code compacted it (a summary)
// and the replies to those events were what a fresh session would have been told. Now the hub hands Claude
// Code off before it compacts, and the conversation comes first in what the fresh session is told.
for (const runtime of ['claude', 'codex'] as const) test(`overnight events fill the context on ${runtime}: in the morning a fresh session still knows what was discussed`, async () => {
  const events: string[] = []
  let night = 0
  const claude = new FakeEngine(async (r) => {
    const woken = r.prompt.includes('[fleet event]')
    if (woken) night++
    r.onTrace?.({ type: 'usage', at: 0, used: woken && night === 30 ? 160_000 : 20_000, size: 200_000 })
    if (r.prompt.includes('And the DNS')) return { text: '**TL;DR:** Point the domain at the new tunnel id right after the move.', sessionId: 'sess-1' }
    if (r.prompt.includes('Should we move the tunnel')) return { text: '**TL;DR:** Yes: move the tunnel to the new box on Saturday and keep the old one as a fallback.', sessionId: 'sess-1' }
    if (woken) return { text: `[quiet] Noted: monitor "Store watch" run ${night} stopped. ${'It ran for more than 30 min, so it was stopped. '.repeat(20)}`, sessionId: 'sess-1' }
    return { text: '[quiet] ok', sessionId: r.sessionId ?? 'sess-2' }
  })
  const { c } = setup({ ...(runtime === 'codex' ? { codex: claude } : { claude }), mode: 'app', events })
  if (runtime === 'codex') await c.update('assistant', { agent: 'codex', model: 'codex:gpt-6.1-sol' })
  await c.send('assistant', 'Should we move the tunnel to the new box?')
  await idle(c, 'assistant')
  await c.send('assistant', 'And the DNS?')
  await idle(c, 'assistant')
  for (let i = 1; i <= 30; i++) {
    events.push(`${i} 2026-12-15T0${i % 10}:00:00Z monitor-store-watch reported: failed: it ran for more than 30 min, so it was stopped`)
    assert.equal(await c.checkFleet(), true)
    await new Promise((r) => setTimeout(r, 5))
    await idle(c, 'assistant')
  }
  assert.equal(night, 30)
  // The night's last turn left it 80% full: it wrote its handoff, and the next turn starts fresh.
  assert.equal(c.get('assistant').messages.filter((m) => m.text === HANDED_OFF).length, 1)
  await c.send('assistant', 'What did we just discuss?')
  await idle(c, 'assistant')
  const morning = claude.calls.at(-1)!
  assert.equal(morning.sessionId, null)
  assert.match(morning.prompt, /--- User · [^\n]+ ---\nShould we move the tunnel to the new box\?\n\n--- You · [^\n]+ ---\n\*\*TL;DR:\*\* Yes: move the tunnel/)
  assert.match(morning.prompt, /--- User · [^\n]+ ---\nAnd the DNS\?\n\n--- You · [^\n]+ ---\n\*\*TL;DR:\*\* Point the domain/)
  assert.ok(morning.prompt.endsWith('(The new message:)\n\nWhat did we just discuss?'))
})

test('router mode: a worker question lands in the bell and buzzes as needs-you; a done buzzes as done', async () => {
  const { c, notices, inbox } = setup()
  await c.routerReply('Landlord reply', 'Should I accept the increase?', { state: 'needs-decision', text: 'Accept or push back?' })
  await c.routerReply('Shop codes', 'Codes added and committed.', { state: 'done', text: 'Codes added' })
  assert.deepEqual(inbox.all().map((i) => [i.kind, i.title]), [['question', 'Landlord reply: Accept or push back?']])
  assert.deepEqual(notices.items.map((n) => [n.kind, n.title]), [['needs', 'Landlord reply asks'], ['done', 'Shop codes']])
  assert.match(c.get('assistant').messages.at(-1)!.text, /^\[Shop codes\] Codes added/)
})

test('router mode: the Assistant chat shows busy while a message is routed, idle after', async () => {
  const { c } = setup()
  let release!: () => void
  c.setRouter(() => new Promise<void>((r) => (release = r)))
  await c.send('assistant', 'Add discount codes')
  assert.equal(c.get('assistant').busy, true)
  release()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(c.get('assistant').busy, false)
})

test('router mode: routed to the Assistant, the chat never reads idle between the router finishing and its turn running', async () => {
  let release!: () => void
  const claude = new FakeEngine(() => new Promise<TurnResult>((r) => (release = () => r({ text: 'Done.', sessionId: 's' } as TurnResult))))
  const { c } = setup({ claude })
  // The turn's set-up (owed work, handoff) takes a moment before it runs: the router finishes meanwhile.
  let owed!: () => void
  c.setOwed(() => new Promise<string>((r) => (owed = () => r(''))))
  const busy: boolean[] = []
  c.on('busy', (e: { chatId: string; busy: boolean }) => { if (e.chatId === 'assistant') busy.push(e.busy) })
  c.setRouter((text) => c.routerToAssistant(text))
  await c.send('assistant', 'What is on today?')
  while (!owed) await new Promise((r) => setTimeout(r, 1))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(c.get('assistant').busy, true)
  owed()
  while (!release) await new Promise((r) => setTimeout(r, 1))
  release()
  await idle(c, 'assistant')
  assert.equal(busy.indexOf(false), busy.length - 1, `busy went false mid-turn: ${busy}`)
})

test('router mode: a message routed to the Assistant mid-turn steers that turn, never queues (the owner, 2026-12-16)', async () => {
  const claude = new SteerEngine()
  const { c } = setup({ claude })
  const routed: Promise<void>[] = []
  c.setRouter((text) => { const p = c.routerToAssistant(text, '(his jobs: none)'); routed.push(p); return p })
  await c.send('assistant', 'look into it')
  await turnStarted(claude)
  claude.turn.onEvent({ type: 'text', text: 'Found the first part.' })
  const follow = await c.send('assistant', 'and the second part?')
  await Promise.all(routed)
  // Into the running turn, with the router's note for the Assistant; nothing waits, no "I'll answer after" line.
  assert.deepEqual(claude.steered, [{ id: follow.id, prompt: 'and the second part?\n\n(his jobs: none)' }])
  assert.deepEqual(c.get('assistant').waiting, [])
  claude.turn.onEvent({ type: 'text', text: 'Second part done.' })
  claude.finish({ text: 'Second part done.', sessionId: 's' })
  await idle(c, 'assistant')
  assert.deepEqual(c.get('assistant').messages.map((m) => [m.role, m.text]), [
    ['user', 'look into it'],
    ['assistant', 'Found the first part.'],
    ['user', 'and the second part?'],
    ['assistant', 'Second part done.'],
  ])
  assert.equal(c.get('assistant').messages[2]!.steered, true)
  assert.equal(claude.calls.length, 1)
})

test('router mode: a runtime that cannot steer runs his mid-turn message next, and says so', async () => {
  let release!: () => void
  const claude = new FakeEngine((r) => r.prompt.includes('first thing') ? new Promise<TurnResult>((res) => (release = () => res({ text: 'One.', sessionId: 's' } as TurnResult))) : Promise.resolve({ text: 'Two.', sessionId: 's' } as TurnResult))
  const { c } = setup({ claude })
  c.setRouter((text) => c.routerToAssistant(text))
  await c.send('assistant', 'first thing')
  while (!release) await new Promise((r) => setTimeout(r, 1))
  await c.send('assistant', 'second thing')
  await new Promise((r) => setTimeout(r, 5))
  assert.match(c.get('assistant').messages.at(-1)!.text, /as soon as I finish/)
  release()
  await idle(c, 'assistant')
  assert.equal(claude.calls.length, 2)
})

test('router mode: a message sent to a worker reaches the Assistant at once, his exact words and the worker named, with no message from him or poll', async () => {
  const claude = new FakeEngine(async () => ({ text: '[silent]', sessionId: 's' } as TurnResult))
  const { c, notices } = setup({ claude })
  const text = 'https://youtu.be/nsFKkeQg-V0\n\nCome back with learning from this as well'
  c.setRouter(() => c.sentToWorker('Dice & Deck: names', text))
  await c.send('assistant', text)
  while (!claude.calls.length) await new Promise((r) => setTimeout(r, 1))
  await idle(c, 'assistant')
  assert.equal(claude.calls.length, 1)
  assert.match(claude.calls[0]!.prompt, /sent this message of his to the worker "Dice & Deck: names", not to you/)
  assert.ok(claude.calls[0]!.prompt.endsWith(`His message: ${text}`))
  // Rightly sent: the Assistant's [silent] shows him nothing.
  assert.deepEqual(c.get('assistant').messages.map((m) => m.text), [text])
  assert.equal(notices.items.length, 0)
})

test('router mode: a worker reply marked [quiet] shows without the marker and never buzzes; router lines are quiet', async () => {
  const { c, notices } = setup()
  await c.routerReply('Shop codes', '[quiet] Still running the slow suite.', null)
  await c.routerSay('assistant', 'On it → **Shop codes**.')
  const msgs = c.get('assistant').messages.slice(-2)
  assert.deepEqual(msgs.map((m) => [m.text, m.quiet]), [['[Shop codes] Still running the slow suite.', true], ['On it → **Shop codes**.', true]])
  assert.equal(notices.items.length, 0)
})

test('router mode: an Assistant turn woken only by a worker report he already read stays quiet unless it needs him', async () => {
  const claude = new FakeEngine(async () => ({ text: 'The install failed with a 404; should I drop that dependency?', sessionId: 's1' }) as TurnResult)
  const { c, notices } = setup({ claude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-11-17T10:00:00Z deps reported: done: npm install failed (404)'] })
  c.setRouter(async () => {})
  await c.checkFleet()
  await idle(c, 'assistant')
  // A question still needs him: it buzzes.
  assert.equal(notices.items.at(-1)?.kind, 'needs')
  const quietClaude = new FakeEngine(async () => ({ text: 'The install failed with a 404 and nothing changed.', sessionId: 's1' }) as TurnResult)
  const h = setup({ claude: quietClaude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-11-17T10:00:00Z deps reported: done: npm install failed (404)'] })
  h.c.setRouter(async () => {})
  await h.c.checkFleet()
  await idle(h.c, 'assistant')
  assert.equal(h.notices.items.length, 0)
  assert.equal(h.c.get('assistant').messages.at(-1)!.quiet, true)
  // A part of the Assistant's own split reached him quiet, so its reply on it (the outcome) isn't forced quiet.
  const a = setup({ claude: quietClaude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-11-17T10:00:00Z upper reported: done: --upper on feat-upper'] })
  a.c.setRouter(async () => {})
  const p = await a.c.createWorker({ title: 'Upper', worker: { slug: 'upper', byAssistant: true }, folder: '/h/dev', brief: 'part one' })
  await idle(a.c, p.id)
  await a.c.checkFleet()
  await idle(a.c, 'assistant')
  assert.notEqual(a.c.get('assistant').messages.at(-1)!.quiet, true)
  // While another job it started still runs, its line on this one still lands; only its own [quiet] holds the buzz.
  const progress = new FakeEngine(async () => ({ text: '[quiet] Upper is in; waiting on count.', sessionId: 's1' }) as TurnResult)
  const m = setup({ claude: progress, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1 2026-11-17T10:00:00Z upper reported: done: --upper on feat-upper'] })
  m.c.setRouter(async () => {})
  for (const slug of ['upper', 'count']) {
    const w = await m.c.createWorker({ title: slug, worker: { slug, byAssistant: true }, folder: '/h/dev', brief: 'a part' })
    await idle(m.c, w.id)
  }
  await m.c.checkFleet()
  await idle(m.c, 'assistant')
  const line = m.c.get('assistant').messages.at(-1)!
  assert.deepEqual([line.role, line.text, line.quiet], ['assistant', 'Upper is in; waiting on count.', true])
  assert.equal(m.notices.items.length, 0)
})

// Reported 2026-12-16: the Assistant's reply to one of its workers' done ("slack-session-mcp v0.2.0 is out") was
// written but never reached his chat or buzzed, because another job it had started was still running.
test('router mode: the Assistant reply on its worker\'s done lands and buzzes while another job it started still runs', async () => {
  const claude = new FakeEngine(async () => ({ text: 'slack-session-mcp v0.2.0 is out and merged to main.', sessionId: 's1' }) as TurnResult)
  const h = setup({ claude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: ['1502 2026-12-16T21:04:58Z slack reported: done: v0.2.0 live, main merged'] })
  h.c.setRouter(async () => {}, () => false, () => false)
  for (const slug of ['slack', 'remove-workers-page']) {
    const w = await h.c.createWorker({ title: slug, worker: { slug, byAssistant: true }, folder: '/h/dev', brief: 'a job' })
    await idle(h.c, w.id)
  }
  await h.c.checkFleet()
  await idle(h.c, 'assistant')
  const reply = h.c.get('assistant').messages.at(-1)!
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.text, 'slack-session-mcp v0.2.0 is out and merged to main.')
  assert.notEqual(reply.quiet, true)
  assert.equal(h.notices.items.at(-1)?.body?.includes('v0.2.0'), true)
  // It was told the other job still runs, so it can mark a split's progress line [quiet] itself.
  assert.match(claude.calls.at(-1)!.prompt, /Still running, started by you: remove-workers-page\./)
})

test('router mode: an event turn followed at once by another event keeps both replies', async () => {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let armed = false
  const claude = new FakeEngine(async () => {
    if (armed) {
      armed = false
      await held
      return { text: 'Slack MCP v0.2.0 is out.', sessionId: 's1' } as TurnResult
    }
    return { text: 'The Workers page is gone in 1.21.0.', sessionId: 's1' } as TurnResult
  })
  const lines = ['1502 2026-12-16T21:04:58Z slack reported: done: v0.2.0 live']
  const h = setup({ claude, fleetNotes: { kind: 'builtin' }, mode: 'app', events: lines })
  h.c.setRouter(async () => {}, () => false, () => false)
  for (const slug of ['slack', 'pages']) {
    const w = await h.c.createWorker({ title: slug, worker: { slug, byAssistant: true }, folder: '/h/dev', brief: 'a job' })
    await idle(h.c, w.id)
  }
  armed = true
  const before = claude.calls.length
  await h.c.checkFleet()
  while (claude.calls.length === before) await new Promise((r) => setTimeout(r, 2))
  // The second event arrives while the first turn is still running.
  lines.push('1503 2026-12-16T21:05:10Z pages reported: done: Workers page removed')
  await h.c.checkFleet()
  release()
  await idle(h.c, 'assistant')
  const replies = h.c.get('assistant').messages.filter((m) => m.role === 'assistant').map((m) => m.text)
  assert.ok(replies.includes('Slack MCP v0.2.0 is out.'), JSON.stringify(replies))
  assert.ok(replies.includes('The Workers page is gone in 1.21.0.'), JSON.stringify(replies))
  assert.equal(h.notices.items.filter((n) => n.kind !== 'needs').length >= 2, true)
})

test('router mode: a worker question only for the Assistant leaves no line in his chat; one it bounces to him still shows', async () => {
  const ev = '1 2026-11-17T10:00:00Z splits reported: needs-decision: Who else is editing my worktree? [developer started by assistant]'
  const answered = new FakeEngine(async () => ({ text: 'Answered the worker: nobody else, commit on your branch.', sessionId: 's1' }) as TurnResult)
  const { c, notices } = setup({ claude: answered, fleetNotes: { kind: 'builtin' }, mode: 'app', events: [ev] })
  c.setRouter(async () => {}, () => false, (e) => /^needs-decision:/.test(e.text))
  const before = c.get('assistant').messages.length
  await c.checkFleet()
  while (!answered.calls.length) await new Promise((r) => setTimeout(r, 5))
  await idle(c, 'assistant')
  // The Assistant was woken and handled it, with nothing in his chat and no buzz.
  assert.equal(answered.calls.length, 1)
  assert.equal(c.get('assistant').messages.length, before)
  assert.equal(notices.items.length, 0)
  const bounced = new FakeEngine(async () => ({ text: 'The worker wants to spend $40 on a domain: OK?', sessionId: 's1' }) as TurnResult)
  const h = setup({ claude: bounced, fleetNotes: { kind: 'builtin' }, mode: 'app', events: [ev] })
  h.c.setRouter(async () => {}, () => false, (e) => /^needs-decision:/.test(e.text))
  await h.c.checkFleet()
  while (!bounced.calls.length) await new Promise((r) => setTimeout(r, 5))
  await idle(h.c, 'assistant')
  assert.match(h.c.get('assistant').messages.at(-1)!.text, /\$40/)
  assert.equal(h.notices.items.at(-1)?.kind, 'needs')
})

test('router mode: the Assistant reply lands exactly as it streamed, links and all', async () => {
  const said = 'Four shots are ready for you to look at. They show the new bubble in light and dark. ' +
    'Each one is linked below. ' +
    ['a', 'b', 'c', 'd'].map((n) => `[${n}.png](/srv/shots/${n}.png)`).join(' ')
  const claude = new FakeEngine(async (r) => {
    r.onEvent({ type: 'text', text: said.slice(0, 40) })
    r.onEvent({ type: 'text', text: said.slice(40) })
    return { text: said, sessionId: 's' } as TurnResult
  })
  const { c } = setup({ claude })
  const deltas: string[] = []
  c.on('delta', (e: { chatId: string; text: string }) => { if (e.chatId === 'assistant') deltas.push(e.text) })
  // What main.ts handed in before: a rewording of the reply by the role's talk rules. It must not touch it.
  ;(c as unknown as { setRouter: (...a: unknown[]) => void }).setRouter(async () => {}, undefined, async () => 'Reworded, links gone.')
  await c.routerToAssistant('show me the shots')
  while (!claude.calls.length) await new Promise((r) => setTimeout(r, 5))
  await idle(c, 'assistant')
  const reply = c.get('assistant').messages.at(-1)!
  assert.equal(reply.text, said)
  assert.equal(deltas.join(''), reply.text)
  assert.equal((reply.text.match(/\]\(\/srv\/shots\//g) ?? []).length, 4)
})

test('router mode: his message answered by starting workers shows at once but stays quiet; only the outcome buzzes', async () => {
  const claude = new FakeEngine(async (r) => {
    r.onEvent({ type: 'step', step: { tool: 'mcp__limeade__worker_start', text: 'Store part' } })
    return { text: "I've started three workers, one per part.", sessionId: 's' } as TurnResult
  })
  const { c, notices } = setup({ claude, fleetNotes: { kind: 'builtin' }, mode: 'app' })
  c.setRouter(async () => {})
  await c.routerToAssistant('Build me a reading-list tool with a store, an import and a CLI')
  await idle(c, 'assistant')
  const last = c.get('assistant').messages.at(-1)!
  assert.match(last.text, /started three workers/)
  assert.equal(last.quiet, true)
  assert.equal(notices.items.length, 0)
})

// Reported 2026-12-18: he asked about his scratchy throat, the dispatcher answered it in the Assistant chat
// ("Gargle warm salt water…"), and his follow-up "rest my voice?" reached the Assistant, which had never seen
// that reply. Every reply shown in its chat reaches its session before its next input, without a turn or line of its own.
const GARGLE = 'Gargle warm salt water, sip warm honey-lemon tea, and rest your voice.'
const throatRouter = (c: Conversations) => (text: string) =>
  /scratchy throat/.test(text) ? c.routerSay('assistant', GARGLE) : c.routerToAssistant(text)

test('router mode: a reply the router showed mid-turn reaches the Assistant with his follow-up steered into that turn', async () => {
  const claude = new SteerEngine()
  const { c } = setup({ claude })
  const routed: Promise<void>[] = []
  c.setRouter((text) => { const p = throatRouter(c)(text); routed.push(p); return p })
  await c.send('assistant', 'look into it: are we good to continue')
  await turnStarted(claude)
  await c.send('assistant', 'What can I do for my scratchy throat')
  await Promise.all(routed)
  const follow = await c.send('assistant', "Rest my voice i don't sing so talking in general is bad for it")
  await Promise.all(routed)
  assert.equal(claude.steered.length, 1)
  const input = claude.steered[0]!.prompt
  assert.match(input, /^Shown to the user since your last turn/)
  assert.match(input, /- He: What can I do for my scratchy throat\n- Shown to him, by the router: Gargle warm salt water/)
  assert.ok(input.endsWith("Rest my voice i don't sing so talking in general is bad for it"))
  assert.equal(claude.steered[0]!.id, follow.id)
  claude.turn.onEvent({ type: 'text', text: 'Talking less helps too.' })
  claude.finish({ text: 'Talking less helps too.', sessionId: 's' })
  await idle(c, 'assistant')
  // No extra turn, and nothing shown in the chat besides what he and the router said and the one reply.
  assert.equal(claude.calls.length, 1)
  assert.deepEqual(c.get('assistant').messages.map((m) => m.text), [
    'look into it: are we good to continue', 'What can I do for my scratchy throat', GARGLE,
    "Rest my voice i don't sing so talking in general is bad for it", 'Talking less helps too.',
  ])
})

test('router mode: replies shown between turns (the router\'s, a worker\'s) are in the next turn\'s input, once', async () => {
  const claude = new FakeEngine(async (r) => ({ text: `ok ${r.prompt.length}`, sessionId: 's1' }))
  const { c } = setup({ claude })
  c.setRouter(throatRouter(c))
  await c.send('assistant', 'So are we good to continue')
  await new Promise((r) => setTimeout(r, 5))
  await idle(c, 'assistant')
  await c.send('assistant', 'What can I do for my scratchy throat')
  await c.routerReply('Trip', 'Take the A Line to Union Station.', null, 'w1')
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(claude.calls.length, 1)
  await c.send('assistant', 'Rest my voice?')
  await new Promise((r) => setTimeout(r, 5))
  await idle(c, 'assistant')
  assert.equal(claude.calls.length, 2)
  const input = claude.calls[1]!.prompt
  assert.match(input, /- He: What can I do for my scratchy throat\n- Shown to him, by the router: Gargle warm salt water.*\n- Shown to him, by a worker: \[Trip\] Take the A Line to Union Station\./)
  assert.doesNotMatch(input, /He: So are we good/)
  assert.ok(input.endsWith('Rest my voice?'))
  await c.send('assistant', 'thanks')
  await new Promise((r) => setTimeout(r, 5))
  await idle(c, 'assistant')
  assert.doesNotMatch(claude.calls[2]!.prompt, /Shown to the user|Gargle/)
})
