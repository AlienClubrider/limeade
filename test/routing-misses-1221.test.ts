// The three routing misses fixed on 2026-12-21 (Routing review run 9d4f3cde, and one seen live on 12-19):
// a named job needs a distinctive title match, a worker's note about the Assistant goes to the Assistant, and a
// quick question right after the Assistant spoke is the Assistant's (it has the thread).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assistantTalkingLast, followUpToAssistant, forTheAssistant, jobTitled, routeAssistantFirst, showsToHim, TALKING_MS, type RouterJob } from '../src/domain/router.ts'
import { askLine } from '../src/domain/control-tools.ts'
import { caseFor, findMisses, type ChatFile, type LogLine } from '../src/domain/routing-misses.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'c1', title: 'Contacts CSV', said: ['turn contacts.json into contacts.csv'], busy: false, lastReply: '', ...over })

test('named: one word from a job\'s brief names no job; a distinctive title match does', () => {
  const jobs = [
    job({ chatId: 'qr', title: 'Dice & Deck: QR on printables', said: ['Each PDF already ends with "Made by The Printing Pixel".'] }),
    job({ chatId: 'scout', title: 'Marketing scout: next 2 weeks', said: ['research for the fortnight plan'] }),
    job({ chatId: 'writer', title: 'Marketing writer: next 2 weeks', said: ['drafts for review'] }),
  ]
  assert.equal(jobTitled('printing', jobs), null)
  assert.notEqual(routeAssistantFirst('For the printing, no. For Rule Buddy, email only.', jobs)?.route.kind, 'job')
  // A word two titles share is not distinctive.
  assert.equal(jobTitled('marketing', jobs), null)
  assert.equal(jobTitled('marketing writer', jobs)?.chatId, 'writer')
  assert.equal(jobTitled('QR printables', jobs)?.chatId, 'qr')
  // Less than half of what he named is in the title: not that job.
  assert.equal(jobTitled('scout of the snowboard shops in town', jobs), null)
  // The usual ways he names a job still work.
  assert.deepEqual(routeAssistantFirst('for the printables job: use a bigger code', jobs)?.route, { kind: 'job', chatId: 'qr' })
  assert.deepEqual(routeAssistantFirst('tell the writer to keep it short', jobs)?.route, { kind: 'job', chatId: 'writer' })
})

test('relay: a worker\'s note about asking or waiting on the Assistant goes to the Assistant, his own job or not', () => {
  const note = "I've asked the Assistant who else is editing my worktree and how to commit. I'll wait for the answer before going on."
  assert.equal(forTheAssistant(note), true)
  assert.equal(forTheAssistant('I paused the job and asked the assistant whether to stop.'), true)
  assert.equal(forTheAssistant('Waiting on the Assistant\'s answer before I push.'), true)
  assert.equal(forTheAssistant('Which greeting word do you want?'), false)
  assert.equal(forTheAssistant('You asked the assistant for a summary, so here it is.'), false)
  assert.equal(showsToHim(true, null, note), false)
  assert.equal(showsToHim(true, { state: 'needs-decision', text: askLine('Who else edits my worktree?') }, note), false)
  // His own job's other replies, and any result, failure or ask marked for him, still show.
  assert.equal(showsToHim(true, null, 'Here are three greeting ideas.'), true)
  assert.equal(showsToHim(true, { state: 'done', text: 'done' }, "Done. I've told the Assistant too."), true)
  assert.equal(showsToHim(false, { state: 'failed', text: 'no disk' }, 'Waiting on the Assistant.'), true)
  assert.equal(showsToHim(true, { state: 'needs-decision', text: askLine('Buy the domain?', [], true) }, 'I asked the Assistant and it says this one is yours.'), true)
})

test('relay: his own job\'s note for the Assistant is held from his chat and handed to the Assistant', async () => {
  const notes: { job: string; text: string }[] = []
  const shown: string[] = []
  const chat = { id: 'w1', title: 'Limeade: router keeps parallel splits', worker: { slug: 'w1', byAssistant: false }, messages: [{ id: 'u', role: 'user', text: 'fix it', at: new Date().toISOString() }] } as unknown as ChatState
  const r = new AssistantRouter({
    workerChats: () => [chat], sendTo: async () => {}, startWorker: async () => ({ slug: 'x' }), say: async () => {},
    reply: async (_j: string, text: string) => { shown.push(text) }, workerNote: async (job: string, text: string) => { notes.push({ job, text }) },
    lastReport: async () => null, classify: async () => '', roles: async () => [], folder: () => '/tmp',
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  ;(r as unknown as { ownJob: () => boolean }).ownJob = () => true
  await r.mirror(chat, { id: 'm', role: 'assistant', text: "I've asked the Assistant how to commit. I'll wait for the answer.", at: new Date().toISOString() } as never)
  assert.deepEqual(shown, [])
  assert.deepEqual(notes.map((n) => n.job), ['Limeade: router keeps parallel splits'])
})

const at = (min: number) => new Date(Date.parse('2026-12-19T15:50:00Z') + min * 60_000).toISOString()
const thread = [
  { role: 'user' as const, source: 'chat' as const, text: 'Ok is 165 the length from tip to tail and wide is for wide feet', at: at(4) },
  { role: 'assistant' as const, source: 'chat' as const, text: 'Yes on both. 165 is the board\'s length in centimetres.', at: at(4.1) },
  { role: 'user' as const, source: 'chat' as const, text: 'What is a good board feet angle I use to do 12 - 12', at: at(7.5) },
]

test('follow-up: a quick question minutes after the Assistant spoke goes to the Assistant, not the quick answer', () => {
  const msg = thread[2]!.text
  assert.equal(assistantTalkingLast(thread, msg, Date.parse(at(7.5))), true)
  // Too long after, or a job's relayed reply or a router line last: not talking with the Assistant.
  assert.equal(assistantTalkingLast(thread, msg, Date.parse(at(4.1)) + TALKING_MS + 1), false)
  assert.equal(assistantTalkingLast([thread[0]!, { ...thread[1]!, source: 'system' as never }, thread[2]!], msg, Date.parse(at(7.5))), false)
  assert.deepEqual(followUpToAssistant({ route: { kind: 'answer' }, reason: 'dispatch' }, true), { route: { kind: 'assistant' }, reason: 'dispatch:follow-up' })
  assert.deepEqual(followUpToAssistant({ route: { kind: 'answer' }, reason: 'dispatch' }, false), { route: { kind: 'answer' }, reason: 'dispatch' })
  // Thanks is still answered at once; work and jobs are untouched.
  assert.equal(followUpToAssistant({ route: { kind: 'answer' }, reason: 'rule:small-talk' }, true).route.kind, 'answer')
  assert.equal(followUpToAssistant({ route: { kind: 'new', title: 'x' }, reason: 'rule:work' }, true).route.kind, 'new')
})

test('follow-up: the router\'s plan sends a dispatch "answer" to the Assistant while he talks with it', async () => {
  const r = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, startWorker: async () => ({ slug: 'x' }), say: async () => {}, toAssistant: async () => {},
    dispatch: () => true, classify: async () => '{"parts":[{"text":"What is a good board feet angle","to":"answer"}]}', roles: async () => [], folder: () => '/tmp',
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  const talking = await r.plan('What is a good board feet angle', [], null, { assistantAsked: false, assistantTalking: true })
  const fresh = await r.plan('What is a good board feet angle', [], null, { assistantAsked: false, assistantTalking: false })
  assert.equal(talking.map((p) => p.d.route.kind).join(), 'assistant')
  assert.equal(fresh.map((p) => p.d.route.kind).join(), 'answer')
})

test('corrected: the Assistant saying the earlier answer was wrong tags the quick answer as a miss, with the thread', () => {
  const assistant: ChatFile = {
    id: 'assistant', title: 'Assistant', createdAt: at(0),
    messages: [
      ...thread,
      { role: 'assistant', source: 'system', text: 'A 12-12 pitch is 45° from horizontal.', at: at(7.6) },
      { role: 'user', source: 'chat', text: "I'm lost can you show me a picture of degree and angle for board", at: at(9) },
      { role: 'assistant', source: 'chat', text: 'Here\'s a picture. The earlier answer was wrong: it took "board" to mean a roof, so ignore it.', at: at(9.8) },
    ],
  }
  const log: LogLine[] = [
    { at: at(7.5), text: thread[2]!.text, route: 'answer', to: null, reason: 'dispatch', jobs: [] },
    { at: at(9), text: "I'm lost can you show me a picture of degree and angle for board", route: 'assistant', to: null, reason: 'dispatch', jobs: [] },
  ]
  const [m, ...rest] = findMisses(log, [assistant], Date.parse(at(60)))
  assert.equal(rest.length, 0)
  assert.equal(m!.signal, 'corrected')
  assert.equal(m!.wentTo, 'answer')
  assert.equal(m!.shouldGo, 'assistant')
  assert.equal(m!.assistantTalking, true)
  const c = caseFor(m!)
  assert.equal(c.routing.assistantTalking, true)
  assert.deepEqual((c.checks[0] as { routed?: unknown }).routed, { step: 1, to: 'assistant' })
})
