import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import { routedStep, whyWords, type ActivityStep } from '../src/domain/router-activity.ts'
import type { ChatState } from '../src/app/conversations.ts'

const require = createRequire(import.meta.url)
const jobs = require('../public/running-jobs.js')
const stepLine = require('../public/step-line.js')

const job = { chatId: 'w1', title: 'Shop codes', said: [], busy: false, lastReply: '' }

test('activity: a routing decision says where it went and why, in a few words', () => {
  assert.deepEqual(routedStep({ route: { kind: 'assistant' }, reason: 'assistant-first' }, []), { who: 'Router', text: '→ Assistant', why: 'a question or follow-up' })
  assert.deepEqual(routedStep({ route: { kind: 'job', chatId: 'w1' }, reason: 'classifier:answer' }, [job]), { who: 'Router', text: '→ Shop codes', why: 'answers its question' })
  assert.deepEqual(routedStep({ route: { kind: 'new', title: 'Logo ideas' }, reason: 'rule:work' }, []), { who: 'Router', text: '→ new job: Logo ideas', why: 'new work' })
  assert.equal(whyWords('rule:named "CSV"'), 'you named the job')
  assert.equal(whyWords('classifier:unreadable'), '')
})

test('activity: the router says it is reading, then where the message went', async () => {
  const steps: ActivityStep[] = []
  const chats = [] as unknown as ChatState[]
  const router = new AssistantRouter({
    workerChats: () => chats, sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'w1', chatId: 'w1' }),
    classify: async () => '{"assistant": true}',
    toAssistant: async () => {},
    activity: (s) => void steps.push(s),
  })
  const orig = console.log
  console.log = () => {}
  try { await router.handle('why is the chat slow?') } finally { console.log = orig }
  assert.deepEqual(steps.map((s) => `${s.who}: ${s.text}`), ['Router: Reading your message', 'Router: → Assistant'])
})

test('activity line: router steps then the Assistant turn, newest last; gone when idle', () => {
  const routerSteps = [{ who: 'Router', text: 'Reading your message' }, { who: 'Router', text: '→ Assistant', why: 'a question or follow-up' }]
  const line = stepLine.line
  assert.deepEqual(jobs.activity(routerSteps, [], { busy: false, writing: false, line }), [])
  // Routed to the Assistant, its turn not started a step yet: thinking.
  let rows = jobs.activity(routerSteps, [], { busy: true, writing: false, line })
  assert.equal(jobs.now(rows), 'Assistant: Thinking…')
  // A command running, one before it done.
  const steps = [{ tool: 'Read', text: '/a/b/notes.md' }, { tool: 'Bash', text: 'fleet send shop "hi"' }]
  rows = jobs.activity(routerSteps, steps, { busy: true, writing: false, line })
  assert.deepEqual(rows.map((r: { who: string; text: string }) => `${r.who}: ${r.text}`), ['Router: Reading your message', 'Router: → Assistant', 'Assistant: Read notes.md', 'Assistant: Running fleet send shop "hi"'])
  assert.equal(jobs.now(rows), 'Assistant: Running fleet send shop "hi"…')
  assert.equal(rows[1].why, 'a question or follow-up')
  assert.equal(rows.filter((r: { now?: boolean }) => r.now).length, 1)
  // Writing its reply: every step done, "Writing reply…" last.
  rows = jobs.activity(routerSteps, steps, { busy: true, writing: true, line })
  assert.equal(rows.at(-2).text, 'Ran fleet send shop "hi"')
  assert.equal(jobs.now(rows), 'Assistant: Writing reply…')
  // Sent to a job: the router's line is the last word (no Assistant "Thinking").
  rows = jobs.activity([{ who: 'Router', text: 'Reading your message' }, { who: 'Router', text: '→ Shop codes' }], [], { busy: true, writing: false, line })
  assert.equal(jobs.now(rows), 'Router: → Shop codes')
  // Still deciding.
  assert.equal(jobs.now(jobs.activity([{ who: 'Router', text: 'Reading your message' }], [], { busy: true, writing: false, line })), 'Router: Reading your message…')
  // An Assistant turn of its own (worker news), no router steps.
  assert.equal(jobs.now(jobs.activity(undefined, [], { busy: true, writing: false, line })), 'Assistant: Thinking…')
})

test('router: mid-turn, a message no rule sends to a job goes into the Assistant\'s running turn at once, no classifier wait', async () => {
  const chats = [] as unknown as ChatState[]
  let classified = 0
  const sent: string[] = []
  const router = new AssistantRouter({
    workerChats: () => chats, sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'w1', chatId: 'w1' }),
    classify: async () => { classified++; return '{"new": "Short answer", "role": "general"}' },
    toAssistant: async (text) => void sent.push(text),
    assistantSteerable: () => true,
  })
  const d = await router.decide('Also keep it short, 3 bullets max', [])
  assert.deepEqual(d, { route: { kind: 'assistant' }, reason: 'rule:steer' })
  assert.equal(classified, 0)
  assert.equal(whyWords('rule:steer'), 'into its running turn')
  // Plain new work still starts its own job.
  assert.equal((await router.decide('Write a haiku into haiku.md', [])).route.kind, 'new')
})
