import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseFor, findMisses, missRow, noWorse, routedRight, samePlace, weekOf, type ChatFile, type LogLine } from '../src/domain/routing-misses.ts'
import { parseTask, score, type Observation } from '../src/domain/evals.ts'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { RoutingMisses } from '../src/app/routing-misses.ts'
import { ROUTING } from '../src/domain/insights-boards.ts'

const T = (hhmmss: string) => `2026-12-17T${hhmmss}.000Z`

// Modelled on the real 2026-12-17 21:23Z miss: "For the printing, no…" answered the Assistant's question, but the
// rule for a named job sent it to the Dice & Deck printables job, which asked whether it was meant for it.
const dice: ChatFile = {
  id: 'dice', title: 'Dice & Deck: QR on printables', createdAt: T('21:21:54'), worker: { byAssistant: true },
  messages: [
    { at: T('21:21:54'), role: 'user', text: 'Dev request: Dice & Deck printables lead back to the app' },
    { at: T('21:23:34'), role: 'user', text: 'For the printing, no. For Rule Buddy, email only.' },
    { at: T('21:23:41'), role: 'assistant', text: 'I\'ve paused and asked the assistant whether "For the printing, no" means stop. The rest looks meant for the assistant.' },
  ],
}
const csv: ChatFile = {
  id: 'csv', title: 'Contacts CSV', createdAt: T('20:00:00'), worker: {},
  messages: [{ at: T('20:00:00'), role: 'user', text: 'turn contacts.json into contacts.csv' }, { at: T('20:01:00'), role: 'assistant', text: 'Done: contacts.csv' }],
}
const orders: ChatFile = {
  id: 'orders', title: 'Orders export', createdAt: T('20:05:00'), worker: {},
  messages: [{ at: T('20:05:00'), role: 'user', text: 'export orders.json as orders.csv' }],
}
const assistant: ChatFile = {
  id: 'assistant', title: 'Assistant', createdAt: T('00:00:00'),
  messages: [
    { at: T('21:21:37'), role: 'assistant', source: 'chat', text: 'Should the team send them from the Discord account, or will you?' },
    { at: T('21:23:34'), role: 'user', source: 'chat', text: 'For the printing, no. For Rule Buddy, email only.' },
    { at: T('22:00:00'), role: 'event', source: 'fleet', text: 'Limeade router keeps parallel splits · developer started by the Assistant: needs decision' },
    { at: T('22:00:03'), role: 'assistant', source: 'system', text: '[Limeade: router keeps parallel splits] I\'ve asked the Assistant who else is editing my worktree.' },
    { at: T('22:02:00'), role: 'user', source: 'chat', text: 'I see this text here and I don\'t know if that\'s for me. It says the Limeade router thing.' },
  ],
}
const log: LogLine[] = [
  { at: T('20:10:00'), text: 'add a header row', route: 'job', to: 'csv', reason: 'classifier' },
  { at: T('20:10:30'), text: 'that was for the orders export', route: 'move', to: 'orders', reason: 'rule:move' },
  { at: T('20:20:00'), text: 'sort the rows by date please', route: 'job', to: 'csv', reason: 'classifier' },
  { at: T('20:20:20'), text: "that wasn't for you", route: 'assistant', to: null, reason: 'rule:to-you' },
  { at: T('20:30:00'), text: 'make a backup of the photos folder tonight', route: 'answer', to: null, reason: 'classifier' },
  { at: T('20:31:00'), text: 'make a backup of the photos folder tonight!', route: 'new', to: 'x', reason: 'rule:work' },
  { at: T('21:23:34'), text: 'For the printing, no. For Rule Buddy, email only.', route: 'job', to: 'dice', reason: 'rule:named "printing"' },
  { at: T('21:23:41'), text: 'I\'ve paused…', route: 'held', to: 'dice', reason: 'router:for-assistant (needs-decision)' },
]
const chats = [assistant, dice, csv, orders]
const NOW = Date.parse(T('23:00:00'))

test('routing misses: each signal tags the message that missed, with where it went and where it should go', () => {
  const m = findMisses(log, chats, NOW)
  const by = Object.fromEntries(m.map((x) => [x.signal, x]))
  assert.deepEqual(m.map((x) => x.signal), ['moved', 'not-for-you', 'resent', 'worker-asks', 'wrong-chat'])
  assert.equal(by.moved!.message, 'add a header row')
  assert.equal(by.moved!.wentTo, 'job:Contacts CSV')
  assert.equal(by.moved!.shouldGo, 'job:Orders export')
  assert.equal(by['not-for-you']!.message, 'sort the rows by date please')
  assert.equal(by['not-for-you']!.shouldGo, 'unknown')
  assert.equal(by.resent!.wentTo, 'answer')
  assert.equal(by.resent!.shouldGo, 'new')
  const w = by['worker-asks']!
  assert.equal(w.wentTo, 'job:Dice & Deck: QR on printables')
  assert.equal(w.shouldGo, 'assistant')
  assert.equal(w.rule, 'rule:named "printing"')
  assert.equal(w.assistantAsked, true, 'the Assistant had just asked him')
  assert.ok(w.jobs.some((j) => j.title === 'Contacts CSV'), 'the jobs open then are kept')
  assert.ok(!w.jobs.some((j) => j.id === 'dice' && j.said.includes(w.message)), 'only what was said before the miss')
  const r = by['wrong-chat']!
  assert.equal(r.kind, 'relay')
  assert.deepEqual(r.relay, { job: 'Limeade: router keeps parallel splits', ownJob: false, report: { state: 'needs-decision', text: "I've asked the Assistant who else is editing my worktree." } })
})

test('routing misses: a meta complaint about wrong chats, or one relay among several unnamed, is not a miss', () => {
  const quiet: LogLine[] = [{ at: T('10:00:00'), text: 'Ok for those issues of wrong chats go and figure out a way to fix', route: 'job', to: 'csv', reason: 'classifier' }]
  assert.deepEqual(findMisses(quiet, [csv], NOW), [])
})

test('routing misses: the Insights row keeps no message text or job title, and groups by week (Monday)', () => {
  const m = findMisses(log, chats, NOW).find((x) => x.signal === 'worker-asks')!
  const row = missRow(m, '/x.json')
  assert.equal(row.tag, 'routing-miss')
  assert.equal(row.wentTo, 'job')
  assert.equal(row.rule, 'rule:named')
  assert.ok(!JSON.stringify(row).includes('printing'))
  assert.equal(weekOf(Date.parse('2026-12-17T12:00:00')), '2026-12-14')
  assert.equal(weekOf(Date.parse('2026-12-14T00:30:00')), '2026-12-14')
})

test('routing cases: the eval task format; a known place is "to", an unknown one "not where it went"', () => {
  const m = findMisses(log, chats, NOW)
  const w = caseFor(m.find((x) => x.signal === 'worker-asks')!)
  assert.equal(w.id, 'routing-20261217-212334-worker-asks')
  parseTask(JSON.parse(JSON.stringify(w)))
  assert.deepEqual((w.checks[0] as { routed: unknown }).routed, { step: w.steps.length, to: 'assistant' })
  assert.equal((w.steps.at(-1) as { say: string }).say, 'For the printing, no. For Rule Buddy, email only.')
  const n = caseFor(m.find((x) => x.signal === 'not-for-you')!)
  assert.deepEqual((n.checks[0] as { routed: unknown }).routed, { step: n.steps.length, not: 'job:Contacts CSV' })
  assert.throws(() => parseTask({ ...w, checks: [{ name: 'x', routed: { step: 1 } }] }), /routed is/)
})

test('routing cases: a run is scored on where the router sent that message', () => {
  const task = caseFor(findMisses(log, chats, NOW).find((x) => x.signal === 'worker-asks')!)
  const obs = (routes: string[]): Observation => ({ files: {}, runs: {}, tools: [], workersStarted: 0, openWorkers: 0, prompts: 0, replies: [], proofs: [], judged: {}, end: 'settled', routes })
  const n = task.steps.length
  assert.equal(score(task.checks, obs([...Array(n - 1).fill('new'), 'assistant']), '/w').pass, true)
  assert.equal(score(task.checks, obs([...Array(n - 1).fill('new'), 'job:Dice and Deck QR']), '/w').pass, false)
  assert.equal(samePlace('job:Dice & Deck: QR on printables', 'job:QR codes on Dice & Deck printables'), true)
  assert.equal(routedRight({ not: 'job:Contacts CSV' }, 'assistant').pass, true)
})

test('weekly gate: ships only when every case that passed still passes and no fewer pass', () => {
  const before = [{ id: 'a', pass: true, got: 'x', why: '' }, { id: 'b', pass: false, got: 'x', why: '' }]
  assert.equal(noWorse(before, [{ id: 'a', pass: true, got: 'x', why: '' }, { id: 'b', pass: true, got: 'x', why: '' }]).ok, true)
  const worse = noWorse(before, [{ id: 'a', pass: false, got: 'x', why: '' }, { id: 'b', pass: true, got: 'x', why: '' }])
  assert.equal(worse.ok, false)
  assert.deepEqual(worse.broke, ['a'])
})

test('routing misses app: tags into the routing view, writes private records and cases, replays them; twice is the same', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-misses-'))
  mkdirSync(join(dir, 'chats'))
  for (const c of chats) writeFileSync(join(dir, 'chats', `${c.id}.json`), JSON.stringify({ ...c, updatedAt: T('22:30:00') }))
  writeFileSync(join(dir, 'router-log.jsonl'), log.map((l) => JSON.stringify(l)).join('\n') + '\n')
  const store = new TraceStore({ file: join(dir, 'traces.db'), now: () => NOW, log: () => {} })
  const rm = new RoutingMisses({
    logFile: join(dir, 'router-log.jsonl'), chatsDir: join(dir, 'chats'), recordsDir: join(dir, 'misses'), casesDir: join(dir, 'cases'),
    keep: (r) => store.addRoutingMiss(r), replay: async (c) => (c.kind === 'relay' ? 'assistant' : c.message.startsWith('For the printing') ? 'assistant' : 'job:Contacts CSV'),
    now: () => NOW, log: () => {},
  })
  const first = await rm.scan(NOW - 14 * 86_400_000)
  assert.equal(first.new, 5)
  assert.equal((await rm.scan(NOW - 14 * 86_400_000)).new, 0)
  assert.equal(readdirSync(join(dir, 'cases')).length, 5)
  const rec = JSON.parse(readFileSync(join(dir, 'misses', 'routing-20261217-212334-worker-asks.json'), 'utf8'))
  assert.equal(rec.message, 'For the printing, no. For Rule Buddy, email only.')
  const q = store.query({ from: 'routing', measures: ['count'], by: 'week', since: '14d' })
  assert.deepEqual(q.rows, [['2026-12-14', 5]])
  for (const p of ROUTING.panels) store.query(p.query)
  const results = await rm.replay()
  const byId = Object.fromEntries(results.map((r) => [r.id, r.pass]))
  assert.equal(byId['routing-20261217-212334-worker-asks'], true)
  assert.equal(byId['routing-20261217-202000-not-for-you'], false, 'went to the same wrong job again')
  store.close()
})
