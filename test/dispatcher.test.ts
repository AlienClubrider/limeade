import { test } from 'node:test'
import assert from 'node:assert/strict'
import { asks, dispatchPrompt, hisWords, quotedChat, quoteIn, readDispatch, splitNote } from '../src/domain/dispatcher.ts'
import { AssistantRouter, HAND_BACK } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'
import type { RouterJob } from '../src/domain/router.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'c1', title: 'Contacts CSV', said: ['turn contacts.json into contacts.csv'], busy: false, lastReply: '', ...over })
const two = [job(), job({ chatId: 'c2', title: 'Shop logo', said: ['redo the shop logo'], busy: true })]
const msg = 'For the CSV use semicolons, and also write a haiku about rain into rain.md'

test('dispatch: a split into a job and new work, each in his words; bad job numbers become new work', () => {
  const parts = readDispatch('{"parts":[{"to":1,"text":"For the CSV use semicolons"},{"to":"new","text":"write a haiku about rain into rain.md","title":"Rain haiku","role":"writer"}]}', msg, two, ['writer'])
  assert.deepEqual(parts, [
    { to: 'job', chatId: 'c1', text: 'For the CSV use semicolons' },
    { to: 'new', title: 'Rain haiku', role: 'writer', text: 'write a haiku about rain into rain.md' },
  ])
  assert.equal(readDispatch('{"parts":[{"to":9,"text":"x"}]}', 'x', two, [])![0]!.to, 'new')
  assert.equal(readDispatch('{"parts":[{"to":"new","text":"x","role":"wizard"}]}', 'x', two, ['writer'])![0]!.to, 'new')
  assert.equal((readDispatch('{"parts":[{"to":"new","text":"x","role":"wizard"}]}', 'x', two, ['writer'])![0] as { role?: string }).role, undefined)
})

test('dispatch: one part always carries his whole message; a rewritten part in a split is unreadable', () => {
  assert.deepEqual(readDispatch('{"parts":[{"to":"answer","text":"what is 2+2"}]}', 'quick: what is 2+2?', [], []), [{ to: 'answer', text: 'quick: what is 2+2?' }])
  assert.equal(readDispatch('{"parts":[{"to":1,"text":"Change delimiter to semicolon please"},{"to":"new","text":"haiku rain"}]}', msg, two, []), null)
  assert.equal(readDispatch('not json', msg, two, []), null)
  assert.equal(readDispatch('{"parts":[]}', msg, two, []), null)
})

test('dispatch: two parts for the same job are one message to it', () => {
  const parts = readDispatch('{"parts":[{"to":2,"text":"make the logo green"},{"to":2,"text":"and bigger"}]}', 'make the logo green and bigger', two, [])
  assert.deepEqual(parts, [{ to: 'job', chatId: 'c2', text: 'make the logo green\n\nand bigger' }])
})

test('dispatch prompt: jobs numbered with state and open question; his words check', () => {
  const p = dispatchPrompt('yes', [job({ report: { state: 'needs-decision', text: 'Commas or semicolons?' } }), two[1]!])
  assert.match(p, /1\. Contacts CSV \(waiting on his answer\): .*it asked him: Commas or semicolons\?/)
  assert.match(p, /2\. Shop logo \(working\)/)
  assert.ok(hisWords('use semicolons', msg))
  assert.ok(!hisWords('switch the delimiter', msg))
  assert.equal(splitNote(msg, 'x', 1), '')
  assert.match(splitNote(msg, 'x', 2), /^\n\n\(His whole message, for context/)
})

test('quote: a quoted line of a worker reply finds that worker', () => {
  assert.equal(quoteIn('> Should I use commas?\nsemicolons'), 'Should I use commas?')
  assert.equal(quoteIn('> just a quote'), null)
  assert.equal(quoteIn('no quote here'), null)
  const chats = [{ id: 'a', replies: ['[Logo] Here is the **new logo**.'] }, { id: 'b', replies: ['Should I use commas or semicolons?'] }]
  assert.equal(quotedChat('Should I use commas', chats), 'b')
  assert.equal(quotedChat('Here is the new logo', chats), 'a')
  assert.equal(quotedChat('nothing like this', chats), null)
})

function hub(answer: string) {
  const chats: ChatState[] = [
    { id: 'c1', title: 'Contacts CSV', worker: { slug: 'c1' }, messages: [{ id: 'u', at: '', role: 'user', source: 'chat', text: 'turn contacts.json into contacts.csv' }, { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Commas or semicolons for the CSV?' }] },
  ] as unknown as ChatState[]
  const said: string[] = []
  const sent: { chatId: string; text: string }[] = []
  const toAssistant: string[] = []
  const briefs: string[] = []
  let calls = 0
  let n = 0
  const router = new AssistantRouter({
    workerChats: () => chats,
    sendTo: async (chatId, text) => void sent.push({ chatId, text }),
    startWorker: async (o) => {
      briefs.push(o.brief)
      const id = `w${++n}`
      chats.push({ id, title: o.title, worker: { slug: id }, messages: [] } as unknown as ChatState)
      return { slug: id, chatId: id }
    },
    say: async (_r, text) => void said.push(text),
    toAssistant: async (text) => void toAssistant.push(text),
    classify: async () => { calls++; return answer },
    dispatch: () => true,
    roles: async () => ['writer'],
    folder: () => '/tmp',
    logFile: null,
  })
  return { router, said, sent, toAssistant, briefs, calls: () => calls }
}

const quietly = async (f: () => Promise<void>) => {
  const orig = console.log
  console.log = () => {}
  try { await f() } finally { console.log = orig }
}

test('dispatcher: one call splits a message; the job gets its part, a new worker its own with the whole as context, the Assistant one turn', async () => {
  const h = hub('{"parts":[{"to":1,"text":"For the CSV use semicolons"},{"to":"new","text":"write a haiku about rain into rain.md","title":"Rain haiku"},{"to":"assistant","text":"remind me at 5 to call mum"}]}')
  await quietly(() => h.router.handle(`${msg}, and remind me at 5 to call mum`))
  assert.equal(h.calls(), 1)
  assert.deepEqual(h.sent, [{ chatId: 'c1', text: `For the CSV use semicolons\n\n${HAND_BACK}` }])
  assert.equal(h.briefs.length, 1)
  assert.match(h.briefs[0]!, /^write a haiku about rain into rain\.md\n\n\(His whole message, for context/)
  assert.deepEqual(h.toAssistant, ['remind me at 5 to call mum'])
})

test('dispatcher: a reply to a worker message or a quote of it goes there with no model call; unreadable goes to the Assistant', async () => {
  const h = hub('garbage')
  await quietly(async () => {
    await h.router.handle('semicolons', { replyTo: 'c1' })
    await h.router.handle('> Commas or semicolons\nsemicolons please')
  })
  assert.equal(h.calls(), 0)
  assert.equal(h.sent.length, 2)
  assert.ok(h.sent.every((s) => s.chatId === 'c1'))
  await quietly(() => h.router.handle('build me a thing and another thing'))
  assert.deepEqual(h.toAssistant, ['build me a thing and another thing'])
})

test('dispatcher: a finished worker never gets his text, not even a reply to its message; a same-topic ask is new work', async () => {
  // The model sees only open jobs: the finished CSV worker isn't in the list it numbers, so job 1 can't be it.
  let prompt = ''
  const h = hub('{"parts":[{"to":"new","text":"add a header row to the contacts CSV","title":"CSV header"}]}')
  const inner = h.router as unknown as { d: { classify: (s: string, p: string) => Promise<string>; workerChats: () => ChatState[] } }
  const classify = inner.d.classify
  inner.d.classify = async (s, p) => ((prompt = p), classify(s, p))
  ;(inner.d.workerChats()[0]!.worker as { stopped?: boolean }).stopped = true
  await quietly(async () => {
    await h.router.handle('in contacts.csv add a header row')
    assert.doesNotMatch(prompt, /Contacts CSV/)
    assert.equal(h.briefs.length, 1)
    // A reply ↩ to its message or a quote of it: routed like any message, never to it.
    await h.router.handle('add a header row', { replyTo: 'c1' })
    await h.router.handle('> Commas or semicolons\nadd a header row')
  })
  assert.deepEqual(h.sent, [])
  assert.equal(h.briefs.length, 3)
})

test('dispatch prompt: when the reply he read last is a finished job\'s, no open job is marked as read last', () => {
  const p = dispatchPrompt('do that', [job({ repliedAt: 5 }), job({ chatId: 'c2', title: 'Shop logo', repliedAt: 3 })], '', 9)
  assert.doesNotMatch(p, /last thing he read/)
  assert.match(dispatchPrompt('do that', [job({ repliedAt: 5 })]), /last thing he read/)
})

test('context cap: a fresh Assistant session past the cap in tokens, whatever its window', async () => {
  const { nearlyFull } = await import('../src/domain/context-budget.ts')
  assert.equal(nearlyFull(61_000, 1_000_000, 60_000), true)
  assert.equal(nearlyFull(59_000, 1_000_000, 60_000), false)
  assert.equal(nearlyFull(59_000, 1_000_000), false)
  assert.equal(nearlyFull(160_000, 200_000), true)
})

test('context cap: headroom past the session\'s starting size; a set cap wins; an unmeasured start is taken as 80k', async () => {
  const { contextCap } = await import('../src/domain/context-budget.ts')
  assert.equal(contextCap({ start: 55_000, headroom: 60_000 }), 115_000)
  assert.equal(contextCap({ start: 20_000, headroom: 60_000 }), 80_000)
  assert.equal(contextCap({ headroom: 60_000 }), 140_000)
  assert.equal(contextCap({ start: 55_000, headroom: 60_000, cap: 140_000 }), 140_000)
  assert.equal(contextCap({ start: 55_000 }), undefined)
})

test('dispatch: a question to a job not waiting on his answer is the Assistant\'s; an instruction or his answer still goes to the job', () => {
  const verify = [job({ chatId: 'v', title: 'Verify: ready for Java projects', busy: true })]
  for (const m of ['did you publish to git so i can pull it and try it out?', 'what are you doin you are just rnning command but not feedback that can\'t happen eitehr']) {
    assert.deepEqual(readDispatch(`{"parts":[{"to":1,"text":${JSON.stringify(m)}}]}`, m, verify, []), [{ to: 'assistant', text: m }], m)
  }
  assert.deepEqual(readDispatch('{"parts":[{"to":1,"text":"also add Gradle support"}]}', 'also add Gradle support', verify, []), [{ to: 'job', chatId: 'v', text: 'also add Gradle support' }])
  assert.deepEqual(readDispatch('{"parts":[{"to":1,"text":"Can you also add Gradle support?"}]}', 'Can you also add Gradle support?', verify, []), [{ to: 'job', chatId: 'v', text: 'Can you also add Gradle support?' }])
  // Its question waits on him: "what about tabs?" answers it.
  const waiting = [job({ chatId: 'w', lastReply: 'Commas or semicolons?' })]
  assert.equal(readDispatch('{"parts":[{"to":1,"text":"what about tabs?"}]}', 'what about tabs?', waiting, [])![0]!.to, 'job')
})

test('dispatch: in a split message a part that only asks goes to the Assistant, not a new worker; a work part stays new', () => {
  const m = 'add Gradle support to the verify tool, also any thoughts on a name that is not taken?'
  const parts = readDispatch('{"parts":[{"to":"new","text":"add Gradle support to the verify tool","title":"Gradle"},{"to":"new","text":"also any thoughts on a name that is not taken?","title":"Names"}]}', m, [], [])!
  assert.deepEqual(parts.map((p) => p.to), ['new', 'assistant'])
})

test('asks: questions vs requests for work', () => {
  for (const q of ['did you publish it?', 'but names we can talk about now right?', 'what are you doing', 'So is it pushed yet', 'any thoughts on it that are not taken?']) assert.ok(asks(q), q)
  for (const w of ['Can you add a dark theme?', 'add a dark theme', 'have the writer draft three posts', 'Make the button red?', 'but names we can talk about now right']) assert.ok(!asks(w), w)
})

test('dispatcher: his message for a busy job goes in now, and the chat says so (never "mid-task, answers later")', async () => {
  const h = hub('{"parts":[{"to":1,"text":"use semicolons"}]}')
  const inner = h.router as unknown as { d: { workerChats: () => ChatState[] } }
  ;(inner.d.workerChats()[0] as unknown as { busy: boolean }).busy = true
  await quietly(() => h.router.handle('use semicolons'))
  assert.deepEqual(h.sent, [{ chatId: 'c1', text: `use semicolons\n\n${HAND_BACK}` }])
  assert.deepEqual(h.said, ['→ sent to **Contacts CSV** now.'])
})
