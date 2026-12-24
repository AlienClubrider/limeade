// The routing miss of 2026-12-24 02:43Z: "also for a new ui for this limeade did you give a desitpion of every page
// in detila or no last time?" asked what the Assistant had said before; the dispatcher split off "also for a new ui
// for this limeade" and started a designer on it. A question about this chat's own past is the Assistant's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aboutThisChat, routeAssistantFirst, BRIEF_SPLIT, type RouterJob } from '../src/domain/router.ts'
import { dispatchSystem } from '../src/domain/dispatcher.ts'
import { AssistantRouter, briefFor } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'c1', title: 'Limeade: router keeps parallel splits', said: ['fix the router'], busy: true, lastReply: '', ...over })
const MISS = 'also for a new ui for this limeade did you give a desitpion of every page in detila or no last time?'

const ASKS_ABOUT_CHAT = [
  MISS,
  'did you give a description of every page last time?',
  'for the new limeade ui, did you send me the page list or not',
  'what did you say last time about the settings page?',
  'did you get my message about the logo?',
  'you said the insights page would be split in two, is that still the plan',
]

const JOBS_STILL = [
  'make a new UI for Limeade',
  'design a new UI for Limeade with a page per job',
  'build the settings page like last time',
  'Write a short description of every page in Limeade',
]

test('about this chat: his question about what the Assistant said or did goes to the Assistant, not a new worker', () => {
  for (const text of ASKS_ABOUT_CHAT) {
    assert.equal(aboutThisChat(text), true, text)
    assert.deepEqual(routeAssistantFirst(text, [job()]), { route: { kind: 'assistant' }, reason: 'rule:about-chat' }, text)
    assert.equal(routeAssistantFirst(text, [])?.route.kind, 'assistant', text)
  }
})

test('about this chat: a real request for work still starts a job', async () => {
  for (const text of JOBS_STILL) {
    assert.equal(aboutThisChat(text), false, text)
    assert.notEqual(routeAssistantFirst(text, [])?.reason, 'rule:about-chat', text)
    // In dispatch mode no rule takes it: the dispatcher's "new" stands.
    const r = new AssistantRouter({
      workerChats: () => [], sendTo: async () => {}, startWorker: async () => ({ slug: 'x' }), say: async () => {},
      toAssistant: async () => {}, dispatch: () => true, assistantLast: () => '',
      classify: async () => JSON.stringify({ parts: [{ to: 'new', text, title: 'New UI for Limeade' }] }),
      roles: async () => ['designer'], folder: () => '/tmp', logFile: null,
    } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
    assert.deepEqual((await r.plan(text, [], null, { assistantAsked: false })).map((p) => p.d.route.kind), ['new'], text)
  }
  // Naming a job still reaches it.
  assert.deepEqual(routeAssistantFirst('tell the router job to check what you said', [job({ title: 'Router' })])?.route, { kind: 'job', chatId: 'c1' })
})

test('about this chat: in dispatch mode the rule answers before the dispatcher splits it', async () => {
  let calls = 0
  const r = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, startWorker: async () => ({ slug: 'x' }), say: async () => {},
    toAssistant: async () => {}, dispatch: () => true, assistantLast: () => 'Here is the new UI: Home, Jobs, Insights.',
    classify: async () => { calls++; return '{"parts":[{"to":"new","text":"also for a new ui for this limeade","title":"New UI for Limeade"},{"to":"assistant","text":"did you give a desitpion of every page in detila or no last time?"}]}' },
    roles: async () => ['designer'], folder: () => '/tmp', logFile: null,
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  const parts = await r.plan(MISS, [], null, { assistantAsked: false })
  assert.deepEqual(parts.map((p) => [p.d.route.kind, p.d.reason]), [['assistant', 'rule:about-chat']])
  assert.equal(calls, 0)
  assert.match(dispatchSystem([]), /never split its topic off as new work/)
})

test('brief: a worker started from his words also gets the Assistant\'s last reply as background, trimmed', async () => {
  const b = briefFor('make a new UI for Limeade', [], '', `Here are the pages:\n${'x'.repeat(900)}`)
  assert.match(b, /His Assistant last told him \(background only[^)]*\):\n> Here are the pages: x+…/)
  assert.ok(b.length < 1600, String(b.length))
  // His words still come first, and the routing log reads them back alone.
  assert.equal(b.split(BRIEF_SPLIT)[0], 'make a new UI for Limeade')
  assert.doesNotMatch(briefFor('make a new UI for Limeade'), /His Assistant last told him/)
  // Wired: the router's new worker gets it.
  const briefs: string[] = []
  const chats: ChatState[] = []
  const r = new AssistantRouter({
    workerChats: () => chats, sendTo: async () => {}, say: async () => {},
    startWorker: async (o: { brief: string }) => { briefs.push(o.brief); return { slug: 'w', chatId: 'w1' } },
    toAssistant: async () => {}, assistantLast: () => 'I listed every page with its purpose.',
    classify: async () => '', roles: async () => [], folder: () => '/tmp', logFile: null,
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  await r.handle('write a haiku into haiku.md')
  assert.equal(briefs.length, 1)
  assert.match(briefs[0]!, /> I listed every page with its purpose\./)
})
