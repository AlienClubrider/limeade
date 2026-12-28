// His message sent to a worker it had nothing to do with (2026-12-28: a video link with "learning from this as well",
// a follow-up to the Assistant's own video report, went to the only open job, a dice app's name list; and two like it).
// Not clearly a job's own: the Assistant's. Sent to a worker anyway: the Assistant is told now, and the worker hands it back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearlyForJob } from '../src/domain/dispatcher.ts'
import { BRIEF_SPLIT, showsToHim, waitingJobs, type RouterJob } from '../src/domain/router.ts'
import { caseFor, findMisses, type ChatFile } from '../src/domain/routing-misses.ts'
import { AssistantRouter, HAND_BACK } from '../src/app/assistant-router.ts'
import { WORKER_NOTE, WORKER_CLI_NOTE } from '../src/app/conversations.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'dice', title: 'Dice & Deck: paste a list of names in setup', said: ['Let a host paste a whole list of names in the setup form; each name becomes its own player. Prices and the 8-player limit stay. Test the form on a phone.'], busy: true, lastReply: '', assistantJob: true, ...over })
const VIDEO = 'https://youtu.be/nsFKkeQg-V0?is=SZ4iFQW2cpQNqrLr\n\nCome back with learning from this as well'
const LAST = 'Started: the **Dice & Deck: paste a list of names in setup** worker is on it. I\'ll tell you when it\'s live.'
const VERILIZER = job({ chatId: 'v', title: 'Verilizer: rename + one-command install', said: ['Rename the package, publish it, and make it install with one command. Prove it in a clean container.'] })
const PASS = job({ chatId: 'epic', title: 'Find ski pass emails', said: ['Can you check my email for some ski pass stuff that should be resent, probably within the recent 10 days?'], assistantJob: false })

/** The router in dispatch mode, its model always picking open job 1 (the miss), or `answer`. */
function hub(jobs: RouterJob[], o: { talking?: boolean; answer?: string; closed?: boolean } = {}) {
  const sent: { chatId: string; text: string }[] = []
  const told: { job: string; text: string }[] = []
  const toAssistant: string[] = []
  const said: string[] = []
  const router = new AssistantRouter({
    workerChats: () => jobs.map((j) => ({ id: j.chatId, title: j.title, busy: j.busy, worker: { slug: j.chatId, byAssistant: j.assistantJob }, messages: j.said.map((text, i) => ({ id: `${i}`, at: '', role: 'user', source: 'chat', text })) })),
    sendTo: async (chatId: string, text: string) => { if (o.closed) return 'assistant'; sent.push({ chatId, text }) },
    sentToWorker: async (name: string, text: string) => void told.push({ job: name, text }),
    startWorker: async () => ({ slug: 'x' }), say: async (_r: string, text: string) => void said.push(text),
    toAssistant: async (text: string) => void toAssistant.push(text),
    assistantTalking: () => o.talking ?? true, assistantLast: () => LAST,
    classify: async (_s: string, p: string) => o.answer ?? JSON.stringify({ parts: [{ to: 1, text: p.split('His message: ')[1] }] }),
    dispatch: () => true, roles: async () => [], folder: () => '/tmp', logFile: null,
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  return { router, sent, told, toAssistant, said }
}
const quietly = async (f: () => Promise<void>) => {
  const orig = console.log
  console.log = () => {}
  try { await f() } finally { console.log = orig }
}

test('wrong worker: his three real messages go to the Assistant even when the model picks the open job', async () => {
  for (const [text, j, talking] of [
    [VIDEO, job(), true],
    ['any more detail just descpr the page we have and oclors and everhthign', VERILIZER, false],
    ['You just got to find that. If it exists it might not be there.', PASS, false],
  ] as const) {
    const h = hub([j], { talking })
    await quietly(() => h.router.handle(text))
    assert.deepEqual([h.sent, h.toAssistant], [[], [text]], text)
  }
})

test('wrong worker: a link or an ask that follows what the Assistant said never goes to the one open job', async () => {
  for (const text of [
    'https://youtu.be/abc123 this one too', 'another one https://www.youtube.com/watch?v=names-list', 'same for this https://example.com/setup-form',
    'do the same with this one', 'and this article as well', 'what about this one https://youtu.be/xyz', 'Can you summarize that podcast for me as well',
    'get me a list of these as well', 'book a table for friday',
  ]) {
    const h = hub([job()])
    await quietly(() => h.router.handle(text))
    assert.deepEqual([h.sent, h.toAssistant], [[], [text]], text)
  }
})

test('wrong worker: what is clearly the job\'s own still goes straight to it', () => {
  const o = { spokeLast: false, talking: true }
  assert.equal(clearlyForJob('also let them paste names with commas', job(), o), true)
  assert.equal(clearlyForJob('for dice and deck do the scoring page as well', job(), o), true)
  assert.equal(clearlyForJob('keep the player limit on the form at 8', job({ title: 'Setup' }), o), true)
  // "make it bigger": the job that spoke last; not when the Assistant spoke after it.
  assert.equal(clearlyForJob('make it bigger', job(), { spokeLast: true, talking: false }), true)
  assert.equal(clearlyForJob('make it bigger', job(), { spokeLast: true, talking: true }), false)
  assert.equal(clearlyForJob('make it bigger', job(), { spokeLast: false, talking: false }), false)
  // A word its brief keeps coming back to is its topic; one passing word is not.
  assert.equal(clearlyForJob('show the token box in red', job({ title: 'Slack', said: ['Refresh the token. The token expires; save the token.'] }), o), true)
  assert.equal(clearlyForJob('show the token box in red', job({ title: 'Slack', said: ['Refresh the token.'] }), o), false)
})

test('wrong worker: an answer to a job\'s own question still reaches it', async () => {
  const h = hub([job({ busy: false, assistantJob: false, title: 'Logo', said: ['draw a logo'], lastReply: '' })], { talking: false })
  const chats = (h.router as unknown as { d: { workerChats: () => unknown[] } }).d
  const base = chats.workerChats() as { messages: object[] }[]
  base[0]!.messages.push({ id: 'q', at: '2026-12-28T06:00:00Z', role: 'assistant', source: 'chat', text: 'Which colour should it be?' })
  chats.workerChats = () => base
  await quietly(() => h.router.handle('teal'))
  assert.equal(h.sent.length, 1)
})

test('sent to a worker: the Assistant is told at once, in his exact words with the worker\'s name; not when he picked it', async () => {
  const h = hub([job()])
  const text = 'let them paste names split by commas'
  await quietly(() => h.router.handle(text))
  assert.deepEqual(h.told, [{ job: 'Dice & Deck: paste a list of names in setup', text }])
  assert.equal(h.sent[0]!.text, `${text}\n\n${HAND_BACK}`)
  // His words alone are what the router lists as said, and what the routing case keeps.
  assert.equal(h.sent[0]!.text.split(BRIEF_SPLIT)[0], text)
  await quietly(() => h.router.handle('yes', { replyTo: 'dice' }))
  assert.equal(h.told.length, 1)
  assert.equal(h.sent[1]!.text, 'yes')
})

test('sent to a worker that just closed: the Assistant has it, and he is never told the worker does', async () => {
  const h = hub([job()], { closed: true })
  await quietly(() => h.router.handle('let them paste names split by commas'))
  assert.deepEqual([h.told, h.said], [[], []])
})

test('worker: told to hand back a message that is not about its job, and the hand-back is never a question to him', () => {
  assert.match(HAND_BACK, /isn't yours: don't do it.*Hand it back with `ask`/)
  for (const note of [WORKER_NOTE, WORKER_CLI_NOTE]) assert.match(note, /isn't about your job isn't yours.*hand it back to the Assistant/)
  const report = { state: 'needs-decision', text: `This isn't for me: ${VIDEO.replace(/\s+/g, ' ')}` }
  assert.equal(showsToHim(true, report, 'That video isn\'t for this job.'), false)
  assert.deepEqual(waitingJobs([job({ busy: false, assistantJob: false, report })]), [])
  assert.equal(showsToHim(true, { state: 'needs-decision', text: 'Which colour?' }, 'Which colour?'), true)
})

test('a routing case keeps what the Assistant last said and which jobs were working', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 28, 6, 40, s)).toISOString()
  const chats: ChatFile[] = [
    { id: 'assistant', title: 'Assistant', createdAt: at(0), messages: [{ at: at(5), role: 'assistant', source: 'chat', text: LAST }, { at: at(20), role: 'user', source: 'chat', text: VIDEO }] },
    { id: 'dice', title: 'Dice & Deck names', createdAt: at(1), worker: { byAssistant: true }, messages: [{ at: at(2), role: 'user', text: 'paste names' }, { at: at(20), role: 'user', text: VIDEO }, { at: at(30), role: 'assistant', text: 'This isn\'t for me: a video link.' }] },
  ]
  const [m] = findMisses([{ at: at(20), text: VIDEO, route: 'job', to: 'dice', reason: 'dispatch', jobs: ['dice'] }], chats, Date.UTC(2026, 11, 29))
  assert.equal(m!.signal, 'worker-asks')
  const r = caseFor(m!).routing
  assert.equal(r.assistantLast, LAST)
  assert.equal(r.jobs[0]!.busy, true)
})
