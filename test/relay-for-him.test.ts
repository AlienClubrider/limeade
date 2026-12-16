// Only what is for him reaches his chat: a job the Assistant started talks to the Assistant, so its questions to
// the Assistant, progress and waiting lines never show; its result, a failure or an ask marked for him do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { forAssistantOnly, sawAsReply, showsToHim, waitingJobs, type RouterJob } from '../src/domain/router.ts'
import { askLine, isForUser, WORKER_TOOLS } from '../src/domain/control-tools.ts'
import { statusText } from '../src/domain/eval-router.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'

const GIT_ASK = 'Who else is editing my worktree, and how should I commit?'

test('ask: for defaults to the Assistant; only for user marks the line as his', () => {
  const ask = WORKER_TOOLS.find((t) => t.name === 'ask')!
  assert.deepEqual((ask.inputSchema.properties.for as { enum: string[] }).enum, ['assistant', 'user'])
  assert.equal(isForUser(askLine(GIT_ASK)), false)
  assert.equal(isForUser(askLine('Spend $20 on the domain?', ['yes', 'no'], true)), true)
})

test('showsToHim: an Assistant job shows only a failure or block, or an ask for him (its result reports to the Assistant)', () => {
  const r = (state: string, text = 'x') => ({ state, text })
  assert.equal(showsToHim(false, r('needs-decision', askLine(GIT_ASK))), false)
  assert.equal(showsToHim(false, r('needs-decision', askLine('Delete the old bucket?', [], true))), true)
  assert.equal(showsToHim(false, null), false) // "I'll wait for the answer…", "working…"
  assert.equal(showsToHim(false, r('working')), false)
  assert.equal(showsToHim(false, r('paused')), false)
  for (const s of ['failed', 'blocked']) assert.equal(showsToHim(false, r(s)), true, s)
  // Its result reports to the Assistant, which tells him the outcome.
  assert.equal(showsToHim(false, r('done')), false)
  // His own job (the router started it on his words): he is talking to it, so everything shows.
  assert.equal(showsToHim(true, r('needs-decision', askLine(GIT_ASK))), true)
  assert.equal(showsToHim(true, null), true)
})

test('waiting: an Assistant job asking the Assistant is not waiting on him, and status says so', () => {
  const j = (o: Partial<RouterJob>): RouterJob => ({ chatId: 'a', title: 'Router splits', said: [], busy: false, lastReply: '', ...o })
  const toAssistant = j({ assistantJob: true, report: { state: 'needs-decision', text: askLine(GIT_ASK) } })
  const toHim = j({ chatId: 'b', assistantJob: true, report: { state: 'needs-decision', text: askLine('Post it publicly?', [], true) } })
  const own = j({ chatId: 'c', report: { state: 'needs-decision', text: 'Which greeting?' } })
  assert.deepEqual(waitingJobs([toAssistant, toHim, own]).map((x) => x.chatId), ['b', 'c'])
  assert.match(statusText([toAssistant]), /1 waiting on the Assistant/)
  assert.doesNotMatch(statusText([toAssistant]), /waiting on you/)
})

function hub(report: { at: string; state: string; text: string } | null) {
  const replies: { job: string; text: string }[] = []
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), classify: async () => '{"answered": false}',
    lastReport: async () => report,
    reply: async (job, text) => void replies.push({ job, text }),
  })
  return { router, replies }
}

const chat = (byAssistant: boolean) => ({
  id: 'w', title: 'Limeade: router keeps parallel splits',
  worker: { slug: 'w', ...(byAssistant ? { byAssistant: true } : {}) },
  messages: [{ role: 'user', at: '2026-12-16T07:50:00Z', text: 'brief' }],
}) as unknown as ChatState
const reply = (text: string) => ({ id: 'r', at: '', role: 'assistant' as const, source: 'chat' as const, text })

test('mirror: the worker asking the Assistant a git question puts nothing in his chat', async () => {
  const { router, replies } = hub({ at: '2026-12-16T07:55:00Z', state: 'needs-decision', text: askLine(GIT_ASK) })
  await router.mirror(chat(true), reply("I've asked the Assistant who else is editing my worktree and how to commit. I'll wait for the answer before going on."))
  assert.deepEqual(replies, [])
})

test('mirror: an Assistant job\'s progress line and its done put nothing in his chat; its ask for him does', async () => {
  assert.deepEqual((await (async () => { const h = hub(null); await h.router.mirror(chat(true), reply('Working on the tests now.')); return h.replies })()), [])
  const ask = hub({ at: '2026-12-16T07:55:00Z', state: 'needs-decision', text: askLine('Spend $12 on the domain?', ['yes', 'no'], true) })
  await ask.router.mirror(chat(true), reply('I need your OK to buy the domain for $12.'))
  assert.equal(ask.replies.length, 1)
  const done = hub({ at: '2026-12-16T07:55:00Z', state: 'done', text: 'Router keeps parallel splits. Left open: none' })
  await done.router.mirror(chat(true), reply('Done: the router keeps parallel splits.'))
  // Its done reports to the Assistant, which tells him the outcome: not relayed.
  assert.equal(done.replies.length, 0)
})

test('mirror: his own job (the router started it) still shows its question to the Assistant tool', async () => {
  const { router, replies } = hub({ at: '2026-12-16T07:55:00Z', state: 'needs-decision', text: askLine('Which greeting word?') })
  await router.mirror(chat(false), reply('Which greeting word do you want?'))
  assert.equal(replies.length, 1)
})

test("fleet event: an Assistant job's ask to the Assistant still wakes the Assistant; what he saw does not", () => {
  const ev = (text: string) => ({ kind: 'reported', text })
  assert.equal(sawAsReply(ev(`needs-decision: ${askLine(GIT_ASK)} [developer started by assistant]`), false, '[closes]'), false)
  assert.equal(sawAsReply(ev(`needs-decision: ${askLine('Buy it?', [], true)}`), false, '[closes]'), true)
  assert.equal(sawAsReply(ev(`needs-decision: ${askLine('Which word?')}`), true, '[closes]'), true)
  // A job the Assistant started (a part of its split): its result, failure or block wakes it, which owes the merge.
  assert.equal(sawAsReply(ev('failed: no disk'), false, '[closes]'), false)
  assert.equal(sawAsReply(ev('done: ok [closes]'), false, '[closes]'), false)
  // His own job's (the router started it): he saw it as its reply.
  assert.equal(sawAsReply(ev('failed: no disk'), true, '[closes]'), true)
  assert.equal(sawAsReply(ev('done: ok [closes]'), true, '[closes]'), true)
  assert.equal(sawAsReply(ev('done: ok'), false, '[closes]'), false)
  assert.equal(sawAsReply(ev('paused: waiting on CI'), false, '[closes]'), false)
})

test("fleet event: only an Assistant job's question to the Assistant or waiting line is the Assistant's alone", () => {
  const ev = (text: string) => ({ kind: 'reported', text })
  assert.equal(forAssistantOnly(ev(`needs-decision: ${askLine(GIT_ASK)}`), false), true)
  assert.equal(forAssistantOnly(ev('paused: waiting on CI'), false), true)
  assert.equal(forAssistantOnly(ev(`needs-decision: ${askLine('Buy it?', [], true)}`), false), false)
  for (const t of ['done: ok', 'failed: no disk', 'blocked: no key']) assert.equal(forAssistantOnly(ev(t), false), false, t)
  assert.equal(forAssistantOnly(ev(`needs-decision: ${askLine(GIT_ASK)}`), true), false)
  assert.equal(forAssistantOnly({ kind: 'stopped without reporting', text: 'x' }, false), false)
})
