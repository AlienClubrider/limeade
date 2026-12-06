// Monitor threads: each monitor's runs in one thread with his replies, carrying on the latest run's session,
// apart from the Assistant, and never buzzing on a reply.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withoutRunTag, latestSession, recentReplies, runMarkId, runThreadMessages, threadPrimer, type Monitor, type MonitorRun } from '../src/domain/monitors.ts'
import { Monitors } from '../src/app/monitors.ts'
import { Conversations } from '../src/app/conversations.ts'
import { ASSISTANT_ID, type Chat, type Message } from '../src/domain/chat.ts'
import type { MonitorTurn, MonitorTurnResult, Notice, TurnRequest, TurnResult } from '../src/ports.ts'

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)) }

const run = (o: Partial<MonitorRun>): MonitorRun => ({ id: 'r1', status: 'ok', startedAt: '2026-12-05T09:00:00.000Z', endedAt: '2026-12-05T09:01:00.000Z', summary: 'Posted', reason: 'schedule', ...o })

test('a run goes into the thread as a line saying which run it was, then its conversation', () => {
  const msgs = runThreadMessages(run({}), 'Posted it.\nSUMMARY: Posted', 'Post the reading')
  assert.deepEqual(msgs.map((m) => [m.id, m.role, m.text]), [
    ['run-r1', 'event', 'Scheduled run · OK'],
    ['r1-brief', 'user', 'Post the reading'],
    ['r1-reply', 'assistant', 'Posted it.'],
  ])
  assert.equal(runThreadMessages(run({ status: 'needs-you', summary: 'Pick one', reason: 'manual' }), 'NEEDS-YOU: Pick one', null)[0]!.text, 'Run now · Needs you: Pick one')
  // A skipped run is only its line.
  assert.deepEqual(runThreadMessages(run({ status: 'skipped', summary: 'Skipped: the last run was still going' }), '', null).map((m) => m.text), ['Scheduled run · Skipped: the last run was still going'])
})

test('the latest finished run with a session is where a reply carries on', () => {
  const s = { id: 'sess-2', agent: 'claude', model: 'claude:opus', effort: 'medium' as const }
  assert.deepEqual(latestSession({ runs: [run({ id: 'r3', status: 'running', session: { ...s, id: 'x' } }), run({ id: 'r2', session: s }), run({ id: 'r1', session: { ...s, id: 'old' } })] }), s)
  assert.equal(latestSession({ runs: [run({})] }), null)
})

test('recent replies are only his and the answers to them, never the runs', () => {
  const m = (id: string, role: Message['role'], source: Message['source'], text: string): Message => ({ id, at: '2026-12-05T10:00:00.000Z', role, source, text })
  const text = recentReplies([m('a', 'user', 'system', 'the brief'), m('b', 'assistant', 'system', 'run reply'), m('c', 'user', 'chat', 'Use the ESV please'), m('d', 'assistant', 'chat', 'Will do')])
  assert.equal(text, 'The user (2026-12-05 10:00): Use the ESV please\nYou (2026-12-05 10:00): Will do')
  assert.equal(recentReplies([m('a', 'user', 'system', 'brief')]), '')
  const primer = threadPrimer({ name: 'Bible', instructions: 'Post the reading', runs: [run({ id: 'r2', status: 'failed', summary: 'site down' }), run({})] }, text)
  assert.match(primer, /Post the reading[\s\S]*OK: Posted\n- .* Failed: site down[\s\S]*Use the ESV please[\s\S]*The user says:$/)
})

// ---------- the monitor, its thread and the chat it is ----------

function world() {
  const chats = new Map<string, Chat>()
  const notices: Notice[] = []
  const chatRuns: TurnRequest[] = []
  let chatReply: (req: TurnRequest) => TurnResult = () => ({ text: 'Sure, ESV from now on.', sessionId: 'sess-run' })
  const conversations: Conversations = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (c) => { chats.set(c.id, structuredClone(c)) }, remove: async (id) => { chats.delete(id) } },
    notices: { since: () => [], append: async (n) => { const x = { ...n, seq: notices.length + 1, at: 'now' }; notices.push(x); return x } },
    engines: {
      claude: { run: async (req) => { chatRuns.push(req); return chatReply(req) } },
      local: { run: async () => ({ text: '', sessionId: null }) },
    },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app', set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:sonnet',
    folders: { home: '/work', resolve: async (p) => (p.startsWith('/work') ? p : null), list: async () => [], search: async () => [] },
    workersNotify: true,
    monitorPrimer: (id) => monitors.primer(id),
  })
  const files = new Map<string, Monitor>()
  const logs = new Map<string, string>()
  const prompts = new Map<string, string>()
  const started: { t: MonitorTurn; end: (r: MonitorTurnResult) => void }[] = []
  /** Each alert, with whether its run was already in the thread when it rang. */
  const alerts: { id: string; runId: string; inThread: boolean }[] = []
  const monitors: Monitors = new Monitors({
    store: {
      list: async () => [...files.values()].map((m) => structuredClone(m)),
      save: async (m) => { files.set(m.id, structuredClone(m)) },
      remove: async (id) => { files.delete(id) },
      writeLog: async (id, r, text) => { logs.set(`${id}/${r}`, text) },
      readLog: async (id, r) => logs.get(`${id}/${r}`) ?? null,
      writePrompt: async (id, r, text) => { prompts.set(`${id}/${r}`, text) },
      readPrompt: async (id, r) => prompts.get(`${id}/${r}`) ?? null,
      removeLog: async () => {},
    },
    turns: { run: (t) => new Promise((end) => { started.push({ t, end }) }), reattach: async () => null },
    threads: {
      create: (o) => conversations.createMonitorThread(o),
      addRun: (id, m, s) => conversations.addMonitorRun(id, m, s),
      update: (id, o) => conversations.updateMonitorThread(id, o),
      remove: (id) => conversations.remove(id),
      messages: (id) => conversations.monitorThreadMessages(id),
    },
    checks: { run: async () => ({ output: '', code: 0 }) },
    alert: async (id, a) => {
      const thread = [...chats.values()].find((c) => c.monitor?.id === id)
      if (a) alerts.push({ id, runId: a.runId, inThread: !!thread?.messages.some((m) => m.id === runMarkId(a.runId)) })
    },
    resolveFolder: async (p) => (p.startsWith('/work') ? p : null),
    defaultFolder: '/work/dev',
    hasAgent: async () => true,
    log: () => {},
  })
  const ranOn = { agent: 'claude', model: 'claude:opus', effort: 'high' as const }
  return { chats, notices, chatRuns, conversations, monitors, started, alerts, ranOn, setReply: (f: typeof chatReply) => { chatReply = f } }
}

test('runs land in the thread in order; a reply resumes the latest run’s session as the monitor’s agent, in its folder', async () => {
  const w = world()
  await w.monitors.create({ name: 'Bible study', instructions: 'Post the reading', agent: 'apologist', trigger: 'daily 21:00', cwd: '/work/bible' })
  await w.monitors.runNow('bible-study')
  w.started[0]!.end({ text: 'Posted John 3.\nSUMMARY: Posted John 3', sessionId: 'sess-1', ranOn: w.ranOn })
  await flush()
  await w.monitors.runNow('bible-study')
  w.started[1]!.end({ text: 'Posted John 4.\nSUMMARY: Posted John 4', sessionId: 'sess-2', ranOn: w.ranOn })
  await flush()
  const [first, second] = [...w.monitors.get('bible-study').runs].reverse()
  const threadId = await w.monitors.thread('bible-study')
  const chat = w.conversations.get(threadId)
  assert.deepEqual(chat.messages.map((m) => m.id), [runMarkId(first!.id), `${first!.id}-brief`, `${first!.id}-reply`, runMarkId(second!.id), `${second!.id}-brief`, `${second!.id}-reply`])
  assert.equal(chat.claudeSession, 'sess-2')
  assert.equal(chat.model, 'claude:opus')
  assert.equal(chat.effort, 'high')

  await w.conversations.send(threadId, 'Use the ESV from now on')
  await flush()
  const req = w.chatRuns[0]!
  assert.equal(req.sessionId, 'sess-2')
  assert.equal(req.prompt, 'Use the ESV from now on')
  assert.equal(req.cwd, '/work/bible')
  assert.equal(req.agent, 'apologist')
  assert.equal(req.model, 'opus')
  assert.match(req.appendSystemPrompt ?? '', /monitor "Bible study".*apart from his Assistant/)
  assert.deepEqual(w.conversations.get(threadId).messages.slice(-2).map((m) => [m.role, m.text]), [['user', 'Use the ESV from now on'], ['assistant', 'Sure, ESV from now on.']])
  assert.equal(chat.messages[2]!.text, 'Posted John 3.') // the run's SUMMARY: line isn't shown

  // The next scheduled run is a fresh one, told what he said; it lands after his reply.
  await w.monitors.runNow('bible-study')
  assert.match(w.started[2]!.t.note, /SUMMARY:[\s\S]*thread lately[\s\S]*The user .*Use the ESV from now on\nYou .*Sure, ESV/)
  assert.equal(w.started[2]!.t.prompt, 'Post the reading')
  w.started[2]!.end({ text: 'SUMMARY: Posted John 5 (ESV)', sessionId: 'sess-3', ranOn: w.ranOn })
  await flush()
  const msgs = w.conversations.get(threadId).messages
  assert.equal(msgs.at(-1)!.text, 'Posted John 5 (ESV)')
  assert.equal(w.conversations.get(threadId).claudeSession, 'sess-3')
})

test('a session that can’t be resumed starts a new one told the job and the last runs', async () => {
  const w = world()
  await w.monitors.create({ name: 'Bible study', instructions: 'Post the reading', trigger: 'daily 21:00' })
  await w.monitors.runNow('bible-study')
  w.started[0]!.end({ text: 'SUMMARY: Posted John 3', sessionId: 'gone', ranOn: w.ranOn })
  await flush()
  w.setReply((req) => (req.sessionId ? { text: '', sessionId: null, sessionLost: true } : { text: 'Fresh here.', sessionId: 'new' }))
  const threadId = await w.monitors.thread('bible-study')
  await w.conversations.send(threadId, 'What did you post?')
  await flush()
  assert.deepEqual(w.chatRuns.map((r) => r.sessionId), ['gone', null])
  assert.match(w.chatRuns[1]!.prompt, /couldn't be picked up[\s\S]*Post the reading[\s\S]*OK: Posted John 3[\s\S]*The user says:\n\nWhat did you post\?$/)
  assert.equal(w.conversations.get(threadId).claudeSession, 'new')
})

test('nothing reaches the Assistant: no message in its chat, not on the Chat list, and replies never notify', async () => {
  const w = world()
  await w.monitors.create({ name: 'Bible study', instructions: 'Post the reading', trigger: 'daily 21:00' })
  const threadId = await w.monitors.thread('bible-study') // a monitor that hasn't run yet has an empty thread
  assert.deepEqual(w.conversations.get(threadId).messages, [])
  const listed: unknown[] = []
  w.conversations.on('chat', (c) => listed.push(c))
  w.setReply(() => ({ text: '', sessionId: null, error: 'boom' }))
  await w.conversations.send(threadId, 'hello')
  await flush()
  w.setReply(() => ({ text: 'Hi there\nSUMMARY: greeted him', sessionId: 's' }))
  await w.conversations.send(threadId, 'hello again')
  await flush()
  assert.equal(w.chats.get(threadId)!.messages.at(-1)!.text, 'Hi there') // stored without the tag
  assert.deepEqual(w.notices, [])
  assert.deepEqual(listed, [])
  assert.deepEqual(w.conversations.list(), [])
  assert.deepEqual(w.conversations.get(ASSISTANT_ID).messages, [])
  assert.equal(w.chatRuns[0]!.sessionId, null) // no run yet: a fresh session, primed with the job
  assert.match(w.chatRuns[0]!.prompt, /It has not run yet/)
})

test('a failed run alerts with its run, and that run is in the thread before the bell rings; ok runs stay quiet', async () => {
  const w = world()
  await w.monitors.create({ name: 'Bible study', instructions: 'Post', trigger: 'daily 21:00' })
  const id = 'bible-study'
  await w.monitors.runNow(id)
  w.started[0]!.end({ text: 'SUMMARY: fine', sessionId: null })
  await flush()
  assert.deepEqual(w.alerts, [])
  await w.monitors.runNow(id)
  w.started[1]!.end({ text: 'FAILED: site down', sessionId: null })
  await flush()
  const failed = w.monitors.get(id).runs[0]!
  assert.deepEqual(w.alerts, [{ id, runId: failed.id, inThread: true }])
  assert.deepEqual(w.notices, []) // the bell's own notification is monitorAlert's, not a chat notice
})

test('deleting the monitor deletes its thread; renaming or moving it follows', async () => {
  const w = world()
  await w.monitors.create({ name: 'Bible study', instructions: 'Post', trigger: 'daily 21:00', agent: 'apologist' })
  const threadId = await w.monitors.thread('bible-study')
  await w.monitors.update('bible-study', { name: 'Bible plan', cwd: '/work/other', agent: '-' })
  const chat = w.conversations.get(threadId)
  assert.equal(chat.title, 'Bible plan')
  assert.equal(chat.where?.folder, '/work/other')
  assert.deepEqual(chat.monitor, { id: 'bible-study' })
  await w.monitors.remove('bible-study')
  assert.equal(w.chats.has(threadId), false)
})

test('the run tag line is for the hub: hidden from replies in the thread', () => {
  assert.equal(withoutRunTag('Posted John 3.\n\n**SUMMARY:** Posted John 3'), 'Posted John 3.')
  assert.equal(withoutRunTag('Tried.\nNEEDS-YOU: pick a passage'), 'Tried.')
  assert.equal(withoutRunTag('FAILED: site down'), 'site down') // only the tag: what it says stays
  assert.equal(withoutRunTag('The summary: all fine\nThanks'), 'The summary: all fine\nThanks')
  assert.equal(withoutRunTag('SUMMARY: early\nThen more'), 'SUMMARY: early\nThen more') // only the last line
})
