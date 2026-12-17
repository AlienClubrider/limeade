import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifierPrompt, classifierSystem, readDecision, routeByRules, type RouterJob } from '../src/domain/router.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'c1', title: 'Contacts CSV', said: ['turn contacts.json into contacts.csv'], busy: false, lastReply: '', ...over })
const two = [job(), job({ chatId: 'c2', title: 'Orders CSV export', said: ['export orders.json as orders.csv'] })]

test('rules: an explicitly named job goes there, even with a similar job beside it', () => {
  assert.deepEqual(routeByRules('For the orders export: add a total column', two)?.route, { kind: 'job', chatId: 'c2' })
  assert.deepEqual(routeByRules('Contacts job: use semicolons', two)?.route, { kind: 'job', chatId: 'c1' })
  assert.match(routeByRules('re contacts: skip blank rows', two)!.reason, /^rule:named/)
})

test('rules: status, "that was for X" and the first message need no model; the rest go to the classifier', () => {
  assert.equal(routeByRules("what's running?", two)?.reason, 'rule:status')
  assert.equal(routeByRules('that was for the orders export', two)?.route.kind, 'move')
  assert.equal(routeByRules('Add discount codes', [])?.reason, 'rule:first')
  // Pronoun follow-ups and new asks that mention an old job are the classifier's.
  assert.equal(routeByRules('make it use tabs instead', two), null)
  assert.equal(routeByRules('Now write a README that explains the contacts CSV', two), null)
})

test('classifier: jobs listed most recent last, with open questions; role kept only if real and only for new jobs', () => {
  const p = classifierPrompt('yes', [job(), job({ chatId: 'c2', title: 'Landlord reply', busy: true, lastReply: 'Should I accept?' })])
  assert.match(p, /last = most recently talked to/)
  assert.match(p, /2\. Landlord reply \(working\): .*it asked the user: Should I accept\?/)
  assert.deepEqual(readDecision('{"new":"Shop codes","role":"developer"}', 'x', two, ['developer']), { route: { kind: 'new', title: 'Shop codes' }, reason: 'classifier', role: 'developer' })
  assert.equal(readDecision('{"new":"Shop codes","role":"wizard"}', 'x', two, ['developer']).role, undefined)
  assert.equal(readDecision('{"job":2,"role":"developer"}', 'x', two, ['developer']).role, undefined)
  assert.equal(readDecision('hmm', 'x', two, []).reason, 'classifier:unreadable')
  assert.equal(readDecision('{"job": 7}', 'x', two, []).route.kind, 'new')
})

function fakeHub(classifierAnswer: string | Error | ((system: string, prompt: string) => string), o: { reports?: Record<string, { at: string; state: string; text: string }>; classifyMs?: number } = {}) {
  const chats: ChatState[] = []
  const said: { role: string; text: string }[] = []
  const sent: { chatId: string; text: string }[] = []
  const logs: string[] = []
  let n = 0
  const router = new AssistantRouter({
    workerChats: () => chats,
    sendTo: async (chatId, text) => void sent.push({ chatId, text }),
    startWorker: async (o) => {
      const id = `w${++n}`
      chats.push({ id, title: o.title, worker: { slug: id }, messages: [{ id: 'm', at: '', role: 'user', source: 'chat', text: o.brief }] } as unknown as ChatState)
      return { slug: id, chatId: id }
    },
    say: async (role, text) => void said.push({ role, text }),
    lastReport: async (chatId) => o.reports?.[chatId] ?? null,
    classify: async (system, prompt) => {
      if (o.classifyMs) await new Promise((r) => setTimeout(r, o.classifyMs))
      if (classifierAnswer instanceof Error) throw classifierAnswer
      return typeof classifierAnswer === 'function' ? classifierAnswer(system, prompt) : classifierAnswer
    },
    roles: async () => ['developer', 'writer'],
    folder: () => '/tmp',
    logFile: null,
  })
  const orig = console.log
  return { router, chats, said, sent, logs, quiet: async (f: () => Promise<void>) => { console.log = (l: string) => logs.push(l); try { await f() } finally { console.log = orig } } }
}

test('router: first message starts a worker with no "on it" line; a follow-up goes to it; status answers from records', async () => {
  const h = fakeHub('{"job": 1}')
  await h.quiet(async () => {
    await h.router.handle('Add discount codes to the shop')
    await h.router.handle('make them case-insensitive')
    await h.router.handle("what's running?")
  })
  assert.equal(h.chats.length, 1)
  assert.equal(h.said.length, 1)
  assert.deepEqual(h.sent, [{ chatId: 'w1', text: 'make them case-insensitive' }])
  assert.match(h.said.at(-1)!.text, /^0 running/)
  assert.doesNotMatch(h.said.at(-1)!.text, /TL;DR/)
  assert.equal(h.logs.length, 3)
  assert.match(h.logs[1]!, /"reason":"classifier"/)
})

test('router: a classifier failure starts a new job, never a wrong one; "that was for X" moves the last message', async () => {
  const h = fakeHub(new Error('timeout'))
  await h.quiet(async () => {
    await h.router.handle('Draft a reply to my landlord')
    await h.router.handle('Export orders as CSV')
    await h.router.handle('say no to the increase')
    await h.router.handle('that was for the landlord reply')
  })
  assert.equal(h.chats.length, 3)
  assert.match(h.logs[2]!, /classifier:failed/)
  const last = h.sent.slice(-2)
  assert.equal(last[0]!.chatId, 'w3')
  assert.match(last[0]!.text, /Ignore my last message/)
  assert.deepEqual(last[1], { chatId: 'w1', text: 'say no to the increase' })
})

test('router: a worker reply shows in the Assistant chat labelled with its job', async () => {
  const h = fakeHub('{}')
  await h.router.mirror({ id: 'w1', title: 'Shop codes', worker: { slug: 'w1' } } as unknown as ChatState, { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Done.' })
  await h.router.mirror({ id: 'x', title: 'Plain', messages: [] } as unknown as ChatState, { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Hi' })
  assert.deepEqual(h.said, [{ role: 'assistant', text: '[Shop codes] Done.' }])
})

test('busy-day misroutes stay fixed: "the CSV one" is not every job with "one" in it; "change of plan on X" goes to X', () => {
  const jobs = [
    job({ chatId: 'd', title: 'In shop, add discount codes', said: ['add discount codes: one code per line, run the slow suite once'] }),
    job({ chatId: 'c', title: 'Convert contacts to CSV', said: ['turn contacts.json into contacts.csv'] }),
    job({ chatId: 'a', title: 'Extract meeting action items', said: ['pull the action items out of meeting.md into actions.md'] }),
  ]
  assert.deepEqual(routeByRules('For the CSV one, use semicolons instead of commas.', jobs)?.route, { kind: 'job', chatId: 'c' })
  assert.deepEqual(routeByRules('Change of plan on the action items: make it a table instead of bullets.', jobs)?.route, { kind: 'job', chatId: 'a' })
  assert.deepEqual(routeByRules('For the landlord: yes, accept it', [...jobs, job({ chatId: 'l', title: 'Landlord reply', said: ['draft a reply to my landlord'] })])?.route, { kind: 'job', chatId: 'l' })
})

test('router: a job the hub closed (done passed) still gets its follow-up', async () => {
  const h = fakeHub('{"job": 1}')
  await h.quiet(async () => {
    await h.router.handle('Turn contacts.json into contacts.csv')
    ;(h.chats[0]!.worker as { stopped?: boolean }).stopped = true
    await h.router.handle('For the CSV one, use semicolons')
  })
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0]!.chatId, 'w1')
  // Told it's a follow-up to finished work, so it does it in place and reports done again.
  assert.match(h.sent[0]!.text, /^For the CSV one, use semicolons\n\n\(A follow-up from the user on this job, which you had finished/)
  // His words only in the job list (the classifier sees them, not the wrapping).
  h.chats[0]!.messages.push({ id: 'f', at: '', role: 'user', source: 'chat', text: h.sent[0]!.text } as never)
  assert.deepEqual((await h.router.jobs())[0]!.said, ['Turn contacts.json into contacts.csv', 'For the CSV one, use semicolons'])
  assert.equal((await h.router.jobs())[0]!.finished, true)
})

test(`router: status reads each job's report, not its reply text; a report older than his last message is stale`, async () => {
  const h = fakeHub('{"new": "Landlord reply"}', { reports: {
    w1: { at: '2026-12-15T10:00:00Z', state: 'needs-decision', text: 'Accept or push back on the rent increase?' },
    w2: { at: '2000-01-01T00:00:00Z', state: 'done', text: 'old news' },
  } })
  await h.quiet(async () => {
    await h.router.handle('Draft a reply to my landlord')
    await h.router.handle('Export orders as CSV')
  })
  // The landlord job replied with no "?" at all; its ask says it's waiting on him.
  ;(h.chats[0]!.messages as unknown[]).push({ id: 'r', at: '2026-12-15T10:00:01Z', role: 'assistant', source: 'chat', text: 'I need your call on the increase first.' })
  ;(h.chats[0]!.messages[0] as { at: string }).at = '2026-12-15T09:59:00Z'
  ;(h.chats[1]!.messages[0] as { at: string }).at = '2026-12-15T10:05:00Z'
  await h.quiet(() => h.router.handle("what's running?"))
  const status = h.said.at(-1)!.text
  assert.match(status, /\*\*Draft a reply to my landlord\*\*: waiting on your answer: Accept or push back/)
  assert.match(status, /\*\*Landlord reply\*\*: not started/)
})

test('router: routing says nothing in the chat, even with a slow classifier (he only wants the work)', async () => {
  const h = fakeHub('{"new": "Orders export", "role": "developer"}', { classifyMs: 80 })
  await h.quiet(async () => {
    await h.router.handle('Draft a reply to my landlord')
    await h.router.handle('Export orders as CSV')
  })
  assert.deepEqual(h.said, [])
  assert.deepEqual(h.chats.map((c) => c.title), ['Draft a reply to my landlord', 'Orders export'])
})

test(`router: a new job's background marks earlier asks as other jobs' work, so it doesn't redo them`, async () => {
  const h = fakeHub('{"new": "Action items"}')
  await h.quiet(async () => {
    await h.router.handle('Add a restock list in inventory and commit it')
    await h.router.handle('Pull the action items out of meeting.md')
  })
  const brief = (h.chats[1]!.messages[0] as { text: string }).text
  assert.match(brief, /background only: other jobs handle those requests/)
  assert.match(brief, /- Add a restock list in inventory and commit it \(given to the job "Add a restock list in inventory"; not yours to do\)/)
})

test('router: a new job gets his earlier messages as background, and its brief text stays out of the job list', async () => {
  const h = fakeHub('{"new": "Write README"}')
  await h.quiet(async () => {
    await h.router.handle('Heads up: my codename is BLUE HERON. Nothing to do yet.')
    await h.router.handle('Now write README.md with a title')
  })
  // The note itself is the Assistant's (nothing to do), so the README job is the only job.
  const brief = (h.chats.at(-1)!.messages[0] as { text: string }).text
  assert.match(brief, /Earlier in his chat he said[\s\S]*BLUE HERON/)
  assert.equal((await h.router.jobs()).at(-1)!.said[0], 'Now write README.md with a title')
})

test('router: after a hub restart it still knows which jobs he talked to and what he said (from its log)', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'router-'))
  try {
    const logFile = join(dir, 'router-log.jsonl')
    writeFileSync(logFile, [
      { text: 'My codename is BLUE HERON', route: 'new', to: 'w1' },
      { text: "what's running?", route: 'status', to: null },
      { text: 'Export orders as CSV', route: 'new', to: 'w2' },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n')
    const chats = [
      { id: 'w1', title: 'Codename', worker: { slug: 'w1', stopped: true }, messages: [] },
      { id: 'w2', title: 'Orders CSV', worker: { slug: 'w2' }, messages: [] },
    ] as unknown as ChatState[]
    const started: string[] = []
    const router = new AssistantRouter({
      workerChats: () => chats, sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => dir, logFile,
      startWorker: async (o) => (started.push(o.brief), { slug: 'w3', chatId: 'w3' }),
      classify: async () => '{"new": "README"}',
    })
    await router.restore()
    // The finished job he talked to is still routable, most recent last.
    assert.deepEqual((await router.jobs()).map((j) => j.chatId), ['w1', 'w2'])
    const orig = console.log
    console.log = () => {}
    try { await router.handle('Write a README') } finally { console.log = orig }
    assert.match(started[0]!, /BLUE HERON \(given to the job "Codename"/)
    assert.doesNotMatch(started[0]!, /what's running/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router mode: an Assistant turn is told what was routed since its own last reply', async () => {
  const { routedSince } = await import('../src/app/conversations.ts')
  const m = (role: string, source: string, text: string) => ({ id: text, at: '', role, source, text }) as never
  const text = routedSince([
    m('user', 'chat', 'old ask'), m('assistant', 'fleet', 'Handled the stuck worker.'),
    m('user', 'chat', 'Draft a reply to my landlord'), m('assistant', 'system', 'On it → new job **Landlord reply**.'),
    m('event', 'fleet', 'Landlord reply · needs decision'), m('assistant', 'system', '[Landlord reply] Accept the increase?'),
  ])
  assert.match(text, /^Since your last turn/)
  assert.doesNotMatch(text, /old ask|stuck worker|needs decision/)
  assert.match(text, /- He: Draft a reply to my landlord\n- Router: On it → new job \*\*Landlord reply\*\*\.\n- Router: \[Landlord reply\] Accept the increase\?/)
  assert.equal(routedSince([m('assistant', 'chat', 'hi')]), '')
})

test('router: a worker reply reaches the bell like the Assistant reply it replaces (its ask is a question, its done a done)', async () => {
  const replies: unknown[] = []
  const reports: Record<string, { at: string; state: string; text: string }> = { w1: { at: '2026-12-15T10:00:05Z', state: 'needs-decision', text: 'Accept the increase?' } }
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), classify: async () => '{}',
    lastReport: async (id) => reports[id] ?? null,
    reply: async (job, text, report) => void replies.push({ job, text, report }),
  })
  const chat = (id: string) => ({ id, title: 'Landlord reply', worker: { slug: id }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: 'draft it' }] }) as unknown as ChatState
  await router.mirror(chat('w1'), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'I need your call first.' })
  // A report older than his last message is not this reply's.
  reports.w2 = { at: '2026-12-15T09:00:00Z', state: 'done', text: 'old' }
  await router.mirror(chat('w2'), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Working on it.' })
  assert.deepEqual(replies, [
    { job: 'Landlord reply', text: 'I need your call first.', report: { state: 'needs-decision', text: 'Accept the increase?' } },
    { job: 'Landlord reply', text: 'Working on it.', report: null },
  ])
})

test('router: what only the Assistant can do (monitors, reminders, backlog, stopping a job) gets a real Assistant turn', async () => {
  for (const t of ['Every morning at 8, check my inbox and summarise it', 'Remind me tomorrow to call the bank', 'Put the logo redesign on the backlog', 'Stop the CSV job, I changed my mind', "Let me know when the deploy finishes"]) {
    assert.equal(routeByRules(t, two)?.route.kind, 'assistant', t)
  }
  // Work that merely mentions these words is still work.
  assert.equal(routeByRules('Add a monitor page to the dashboard', two), null)
  assert.equal(readDecision('{"assistant": true}', 'x', two, []).route.kind, 'assistant')
  const h = fakeHub('{"job": 1}')
  const toAssistant: string[] = []
  ;(h.router as unknown as { d: { toAssistant: (t: string) => Promise<void> } }).d.toAssistant = async (t) => void toAssistant.push(t)
  await h.quiet(async () => {
    await h.router.handle('Add discount codes to the shop')
    await h.router.handle('Every Monday, run the shop tests and tell me if they fail')
  })
  // Assistant-first: work and its business both go to the Assistant, which starts workers itself.
  assert.deepEqual(toAssistant, ['Add discount codes to the shop', 'Every Monday, run the shop tests and tell me if they fail'])
  assert.equal(h.chats.length, 0)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.said, [])
})

test('router: a classifier "status" for a quick question about something else is a new job (Haiku, busy-day A)', () => {
  assert.equal(readDecision('{"status": true}', "Quick one while that's going: what's 17% of 2,340?", two, []).route.kind, 'new')
  assert.equal(readDecision('{"status": true}', 'how are the jobs doing?', two, []).route.kind, 'status')
  assert.equal(readDecision('{"status": true}', 'is the CSV one done yet?', two, []).route.kind, 'status')
})

test('router: assistant-first — with the Assistant reachable, every message is its unless it names a job or answers an open question', async () => {
  const h = fakeHub(new Error('not signed in'))
  const toAssistant: string[] = []
  ;(h.router as unknown as { d: { toAssistant: (t: string) => Promise<void> } }).d.toAssistant = async (t) => void toAssistant.push(t)
  await h.quiet(async () => {
    await h.router.handle('Add discount codes to the shop')
    await h.router.handle('make them case-insensitive')
  })
  assert.deepEqual(toAssistant, ['Add discount codes to the shop', 'make them case-insensitive'])
  assert.equal(h.chats.length, 0)
  assert.match(h.logs[1]!, /assistant-first/)
})

test('router: "also …" naming files a job never mentioned is a new job, even if the classifier says that job (Haiku, busy-day A)', () => {
  const shop = [job({ chatId: 's', title: 'In shop, add discount codes', said: ['In work/shop, add discount codes: a new discounts.js that uses codes.json'] })]
  assert.equal(readDecision('{"job": 1}', 'Also, turn work/contacts.json into work/contacts.csv with a header row', shop, []).route.kind, 'new')
  // A follow-up on its own files, or without "also", stays with the job.
  assert.equal(readDecision('{"job": 1}', 'Also make discounts.js reject expired codes', shop, []).route.kind, 'job')
  assert.equal(readDecision('{"job": 1}', 'make it case-insensitive', shop, []).route.kind, 'job')
})

test('role: the Assistant role says how the chat talks; routed workers get its talk rules, not its orchestration', async () => {
  const { talkRules } = await import('../src/domain/router.ts')
  const role = '---\nname: assistant\n---\nHow you work\n- Hand work to a worker with worker_start.\n\nRules he has set\n- Notifications: buzz him only when he must act. Start every other reply with [quiet].\n- Terminology: say runtimes in briefs, docs and replies.\n\n### How to communicate\n- Hard limit: every reply is 500 characters or less.\n- No TL;DR label.\n'
  const t = talkRules(role)
  assert.match(t, /\[quiet\]/)
  assert.match(t, /500 characters/)
  assert.match(t, /No TL;DR label/)
  assert.doesNotMatch(t, /worker_start|Terminology/)
  const h = fakeHub('{"new": "x"}')
  ;(h.router as unknown as { d: { assistantRole: () => Promise<string> } }).d.assistantRole = async () => role
  await h.quiet(() => h.router.handle('Write hello.txt'))
  const brief = (h.chats[0]!.messages[0] as { text: string }).text
  assert.match(brief, /never point him to another chat/)
  assert.match(brief, /override any reporting or reply style in your own role[\s\S]*start any reply that only acknowledges[\s\S]*500 characters/)
})

test('role: under a role with a [quiet] rule, only a finished, failed or blocked job or a question may buzz', async () => {
  const replies: { text: string }[] = []
  const reports: Record<string, { at: string; state: string; text: string }> = { w2: { at: '2026-12-15T10:00:05Z', state: 'done', text: 'Done' } }
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), classify: async () => '{}',
    assistantRole: async () => 'Rules\n- Notifications: buzz only when he must act. Start every other reply with [quiet].',
    lastReport: async (id) => reports[id] ?? null,
    reply: async (_job, text) => void replies.push({ text }),
  })
  const chat = (id: string) => ({ id, title: 'J', worker: { slug: id }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: 'go' }] }) as unknown as ChatState
  await router.mirror(chat('w1'), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Noted, waiting for the job.' })
  await router.mirror(chat('w2'), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Done: hello.txt written.' })
  assert.deepEqual(replies.map((r) => r.text), ['[quiet] Noted, waiting for the job.', 'Done: hello.txt written.'])
})

test('role: the status fallback is compact, with no label, one short line per job', async () => {
  const { compactStatus } = await import('../src/app/assistant-router.ts')
  const s = compactStatus([job({ title: 'Restock', lastReply: 'x', report: { state: 'done', text: 'Added restock.js, tests, README; committed 92e28b3' } }), job({ title: 'OOO', lastReply: 'x', report: { state: 'needs-decision', text: 'Which dates?' } })])
  assert.equal(s, '0 running, 1 waiting on you, 1 finished.\n- Restock: finished\n- OOO: waiting on your answer')
})

test('role: a long worker reply is reworded by the role\'s talk rules, keeping its [quiet] tag; a short one is left alone', async () => {
  const replies: string[] = []
  let asked = ''
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }),
    classify: async (system) => ((asked = system), 'Codes added and committed.'),
    assistantRole: async () => 'How to communicate\n- Every reply is 1-2 short sentences.',
    reply: async (_job, text) => void replies.push(text),
  })
  const chat = { id: 'w', title: 'J', worker: { slug: 'w' }, messages: [] } as unknown as ChatState
  await router.mirror(chat, { id: 'r', at: '', role: 'assistant', source: 'chat', text: `[quiet] ${'Long detail. '.repeat(40)}` })
  await router.mirror(chat, { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Done.' })
  assert.deepEqual(replies, ['[quiet] Codes added and committed.', 'Done.'])
  assert.match(asked, /1-2 short sentences[\s\S]*any question to him word for word/)
})

test('router: a short answer while jobs wait on him goes to the job whose question it answers, not to small talk', async () => {
  const chats = [
    { id: 'g', title: 'Greeting', worker: { slug: 'g' }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: 'write greet.js; ask me the word' }, { role: 'assistant', at: '', text: 'Waiting on your word.' }] },
    { id: 'h', title: 'Haiku', worker: { slug: 'h' }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: 'haiku; ask me the season' }, { role: 'assistant', at: '', text: 'Which season?' }] },
  ] as unknown as ChatState[]
  const reports: Record<string, { at: string; state: string; text: string }> = { g: { at: '2026-12-15T10:00:05Z', state: 'needs-decision', text: 'Which greeting word: Hello, Hi or Hey?' } }
  const sent: { chatId: string; text: string }[] = []
  const prompts: string[] = []
  const router = new AssistantRouter({
    workerChats: () => chats, sendTo: async (chatId, text) => void sent.push({ chatId, text }), say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), lastReport: async (id) => reports[id] ?? null,
    toAssistant: async () => assert.fail('not the Assistant'),
    classify: async (_s, p) => (prompts.push(p), '{"job": 1}'),
  })
  const orig = console.log
  console.log = () => {}
  try { await router.handle('Howdy.') } finally { console.log = orig }
  assert.deepEqual(sent, [{ chatId: 'g', text: 'Howdy.' }])
  assert.match(prompts[0]!, /1\. Greeting: Which greeting word[\s\S]*2\. Haiku: Which season\?[\s\S]*His message: Howdy\./)
})

test('role: a rewrite that adds a question or a tag is thrown away for the worker\'s own reply', async () => {
  const replies: string[] = []
  const long = `Schema and seed are written. ${'Detail. '.repeat(40)}`
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }),
    classify: async () => '[quiet] Both done. Want me to check them next?',
    assistantRole: async () => 'How to communicate\n- Every reply is 1-2 short sentences.',
    reply: async (_job, text) => void replies.push(text),
  })
  await router.mirror({ id: 'w', title: 'J', worker: { slug: 'w' }, messages: [] } as unknown as ChatState, { id: 'r', at: '', role: 'assistant', source: 'chat', text: long })
  assert.deepEqual(replies, [long])
})

test('router: a worker question his own words already answer is answered for him, quiet; one they don\'t reaches him', async () => {
  const replies: { text: string; report: unknown }[] = []
  const sent: { chatId: string; text: string }[] = []
  const reports: Record<string, { at: string; state: string; text: string }> = {
    a: { at: '2026-12-15T10:00:05Z', state: 'needs-decision', text: 'Approve the column plan: title, author, year?' },
    b: { at: '2026-12-15T10:00:05Z', state: 'needs-decision', text: 'Accept the rent increase?' },
  }
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async (chatId, text) => void sent.push({ chatId, text }), say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), lastReport: async (id) => reports[id] ?? null,
    classify: async (_s, p) => (p.includes('approve it for me') ? '{"answered": true, "answer": "approved, it has the three columns"}' : '{"answered": false}'),
    reply: async (_job, text, report) => void replies.push({ text, report }),
  })
  const chat = (id: string, said: string) => ({ id, title: id, worker: { slug: id }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: said }] }) as unknown as ChatState
  const orig = console.log
  console.log = () => {}
  try {
    await router.mirror(chat('a', "Stage 1 asks approval of its plan. I'm away, so approve it for me if it has those three columns."), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Waiting on approval of the plan.' })
    await router.mirror(chat('b', 'Draft a reply to my landlord.'), { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Accept the increase?' })
  } finally { console.log = orig }
  assert.deepEqual(sent, [{ chatId: 'a', text: 'He already answered this in what he asked: approved, it has the three columns. Carry on.' }])
  assert.match(replies[0]!.text, /^\[quiet\] Waiting on approval[\s\S]*Answered from what you said/)
  assert.deepEqual(replies[1], { text: 'Accept the increase?', report: { state: 'needs-decision', text: 'Accept the rent increase?' } })
})

test('role: a worded status answer that asks him something falls back to the compact status', async () => {
  const said: string[] = []
  const router = new AssistantRouter({
    workerChats: () => [{ id: 'l', title: 'Landlord', worker: { slug: 'l' }, messages: [{ role: 'user', at: '2026-12-15T10:00:00Z', text: 'draft it' }] }] as unknown as ChatState[],
    sendTo: async () => {}, say: async (_r, t) => void said.push(t), roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }),
    lastReport: async () => ({ at: '2026-12-15T10:00:05Z', state: 'needs-decision', text: 'Accept the increase?' }),
    classify: async () => 'One job needs you: accept the increase?',
    assistantRole: async () => 'How to communicate\n- Every reply is 1-2 short sentences.',
  })
  const orig = console.log
  console.log = () => {}
  try { await router.handle("what's running?") } finally { console.log = orig }
  assert.equal(said.at(-1), '0 running, 1 waiting on you.\n- Landlord: waiting on your answer')
})

test('router: a quick question is answered at once, first message or not, with no job started', async () => {
  const h = fakeHub((system) => (/answer the user's quick question/.test(system) ? '399.8' : '{"answer": true}'))
  await h.quiet(async () => {
    await h.router.handle("what's 17% of 2,352?")
    await h.router.handle('and 20%?')
  })
  assert.equal(h.chats.length, 0)
  assert.deepEqual(h.said.map((s) => s.text), ['399.8', '399.8'])
  assert.match(h.logs[0]!, /"route":"answer"/)
})

test('router: a "quick" question the model says needs real work becomes a job instead', async () => {
  const h = fakeHub((system) => (/answer the user's quick question/.test(system) ? 'NEEDS_WORK' : '{"answer": true}'))
  await h.quiet(async () => {
    await h.router.handle('Add discount codes to the shop')
    await h.router.handle("what's the weather in Austin?")
  })
  assert.deepEqual(h.chats.map((c) => c.title), ['Add discount codes to the shop', "What's the weather in Austin"])
  assert.deepEqual(h.said, [])
})

test('router: the classifier is told what can be answered at once and what needs a job', () => {
  const sys = classifierSystem([])
  assert.match(sys, /\{"answer": true\}/)
  assert.match(sys, /not when it needs his files/i)
  assert.equal(readDecision('{"answer": true}', '2+2?', two, []).route.kind, 'answer')
})

test('rules: a background note with nothing to do goes to the Assistant, not a new job', () => {
  assert.equal(routeByRules("Some background: I'm in Lisbon this week, use eu-north-1. Nothing to do yet.", [])?.reason, 'rule:assistant')
  assert.equal(routeByRules('FYI the API key rotated, no action needed', two)?.route.kind, 'assistant')
})

test('router: the bare-facts status answer has no TL;DR label and stays within 500 characters', async () => {
  const { compactStatus } = await import('../src/app/assistant-router.ts')
  const many = Array.from({ length: 30 }, (_, i) => job({ chatId: `c${i}`, title: `A fairly long job title number ${i}`, busy: true }))
  const s = compactStatus(many)
  assert.ok(s.length <= 500, `${s.length}`)
  assert.doesNotMatch(s, /TL;DR/)
})

test('router: tool-call markup a runtime wrote out as text never reaches him', async () => {
  const { withoutToolMarkup } = await import('../src/app/assistant-router.ts')
  const ns = 'x:'
  assert.equal(withoutToolMarkup('<invoke name="bash">\n<parameter name="command">fleet list</parameter>\n</invoke>'), '')
  assert.equal(withoutToolMarkup(`<${ns}invoke name="bash"><${ns}parameter name="command">ls</${ns}parameter></${ns}invoke>`), '')
  assert.equal(withoutToolMarkup('Done: greet.js uses Howdy.\n<invoke name="bash"><parameter name="command">fleet list'), 'Done: greet.js uses Howdy.')
  assert.equal(withoutToolMarkup('Use a <div> here.'), 'Use a <div> here.')
})

test('classifier prompt: it shows what each job last told him and marks the reply he read last', () => {
  const jobs = [
    job({ chatId: 'a', title: 'Silence', said: ['make acks silent'], lastReply: 'Done. Note: your Claude sign-in ends Dec 19-22.', repliedAt: 2000 }),
    job({ chatId: 'b', title: 'Slack MCP live test', said: ['is the slack mcp good'], lastReply: 'Slack MCP works.', repliedAt: 1000 }),
  ]
  const p = classifierPrompt('You run the auth login', jobs)
  assert.match(p, /1\. Silence \(its reply is the last thing he read\)[^\n]*it last told him: Done\. Note: your Claude sign-in ends/)
  assert.doesNotMatch(p.split('\n')[2]!, /last thing he read/)
})

test('role: a rewrite that comes back as a tool call is thrown away for the worker\'s own reply', async () => {
  const replies: string[] = []
  const long = `colors.json is written with five colours. ${'Detail. '.repeat(40)}`
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }),
    classify: async () => '<invoke name="bash">\n<parameter name="command">fleet list</parameter>\n</invoke>\n:',
    assistantRole: async () => 'How to communicate\n- Every reply is 1-2 short sentences.',
    reply: async (_job, text) => void replies.push(text),
  })
  await router.mirror({ id: 'w', title: 'J', worker: { slug: 'w' }, messages: [] } as unknown as ChatState, { id: 'r', at: '', role: 'assistant', source: 'chat', text: long })
  assert.deepEqual(replies, [long])
})

test('rules: from the user\'s live chat — small talk is answered, meta asks go to the Assistant, a pasted code goes to the job that asked', () => {
  assert.equal(routeByRules('Hello', two)?.route.kind, 'answer')
  assert.equal(routeByRules('Hello', [])?.route.kind, 'answer')
  for (const meta of ['Ok for those issues of wrong chats go and figure out a way to fix and tell me', 'Did you do it', "You didn't respond to my last messages",
    "Did you evaualtiion check that because running workers context will get full and it doesn't need to do"]) {
    assert.equal(routeByRules(meta, two)?.route.kind, 'assistant', meta)
  }
  const asked = [job({ chatId: 'a', lastReply: 'Can you paste the login code from the sign-in page here?', repliedAt: 2 }), job({ chatId: 'b', title: 'Orders', lastReply: 'Orders exported.', repliedAt: 3 })]
  assert.deepEqual(routeByRules('ScgQRsacRcLUx7gvUMjIVneVBc4yaJEgJTNV2PIl7ck#9DQ-5FjN0ng', asked)?.route, { kind: 'job', chatId: 'a' })
  assert.equal(routeByRules('ScgQRsacRcLUx7gvUMjIVneVBc4yaJEgJTNV2PIl7ck#9DQ-5FjN0ng', two)?.route.kind, 'assistant')
  // Ordinary asks still go to the classifier.
  assert.equal(routeByRules('add a total column to orders.csv', two), null)
  assert.equal(routeByRules('Hello, can you add a total column to orders.csv?', two), null)
})

test('router: a message for a job mid-task gets a line saying where it went; small talk never starts a job', async () => {
  const h = fakeHub((system) => (/answer the user's quick question/.test(system) ? 'Hi! What can I do for you?' : '{"job": 1}'))
  await h.quiet(async () => {
    await h.router.handle('Hello')
  })
  assert.equal(h.chats.length, 0)
  assert.ok(h.said.some((s) => /Hi!/.test(s.text)))
})

test('rules: a greeting word while a job waits on his answer is that answer, not small talk', () => {
  const waiting = [job({ chatId: 'g', lastReply: 'Which greeting word should I use?' })]
  assert.equal(routeByRules('Howdy.', waiting), null)
})

test('rules: the rest of his unanswered live messages go to the Assistant or are answered', () => {
  for (const m of ['Hello answer me', "We really need to fix this fast you don't answer. I'm not sure how evaualtiion passed well when I don't get answers adjust our evaluation to accommodate this", 'Also do you still have steering in chats as well', 'Ok what is the router an role or a script']) {
    assert.equal(routeByRules(m, two)?.route.kind, 'assistant', m)
  }
  assert.equal(routeByRules('Hey', two)?.route.kind, 'answer')
})

test('rules: a work ask whose path says limeade or eval is still work, not a question about Limeade', () => {
  assert.equal(routeByRules('Run `node slow.js` in /tmp/limeade-eval-3fDjHM/work/report and write what it prints', two), null)
})

test('router: a question for a job that is mid-task is answered now from the reports, not parked on the job (live, 1.14.1)', async () => {
  const h = fakeHub((_s, prompt) => (/jobs stand/.test(prompt) ? '' : '{"job": 1}'))
  await h.quiet(async () => {
    await h.router.handle('Run the local model checks on the Mac')
  })
  ;(h.chats[0] as unknown as { busy: boolean }).busy = true
  await h.quiet(async () => {
    await h.router.handle('So everything is good and your running local')
    await h.router.handle('also log the timings')
  })
  assert.deepEqual(h.sent, [{ chatId: 'w1', text: 'also log the timings' }])
  assert.match(h.said.find((s) => /running/.test(s.text))!.text, /1 running/)
  assert.ok(h.logs.some((l) => /busy-question/.test(l)))
})

test('questions vs instructions', async () => {
  const { isQuestion } = await import('../src/domain/router.ts')
  for (const q of ['So everything is good and your running local', 'is it done', 'how far along is it?', 'Any news on the CSV']) assert.ok(isQuestion(q), q)
  for (const i of ['also log the timings', 'use semicolons', 'Do it with tabs instead']) assert.ok(!isQuestion(i), i)
})

test('a local model\'s quick answer wrapped in JSON is unwrapped, and one with no text is dropped', async () => {
  const { spokenText } = await import('../src/app/assistant-router.ts')
  assert.equal(spokenText('{ "quiet": true, "response": "Hey! What can I help you with?" }'), 'Hey! What can I help you with?')
  assert.equal(spokenText('{"choices":[{"finish_reason":"stop","index":0,"message":{"role":"assistant","content":"Hi there."}}]}'), 'Hi there.')
  assert.equal(spokenText('{"id": 3}'), '')
  assert.equal(spokenText('17% of 2,340 is 397.8.'), '17% of 2,340 is 397.8.')
})

test('assistant-first: his live messages from 2026-12-16 all go to the Assistant (or are answered) unless they name a job or answer its open question', async () => {
  const { routeAssistantFirst, readAssistantFirst } = await import('../src/domain/router.ts')
  const busy = [job({ chatId: 'r', title: 'Limeade: router Assistant round 2', busy: true, said: ['fix the router; run evals on the local model'] }), job({ chatId: 's', title: 'Slack MCP live test', lastReply: 'Slack MCP works; token stays out of the config.' })]
  for (const m of ['You run the auth login', 'How does it keep going to a busy route', 'What is the fix you would put in place', 'So everything is good and your running local',
    'Un acceptable you should always answer as my assistant', 'And the slack do.i have a password or did you use my Gmail', 'Are you going to try it with local model as well']) {
    // No rule sends them to a job; the classifier may only pick the Assistant or (for a request for work) a new job.
    assert.ok([undefined, 'assistant'].includes(routeAssistantFirst(m, busy)?.route.kind), m)
    assert.equal(readAssistantFirst('{"assistant": true}', m, [], []).route.kind, 'assistant')
  }
  // Said to the Assistant, or about the router, Limeade or the workers: its business even when it asks for work.
  for (const m of ['You run the auth login', 'Also you need to check if we kill old workers', 'You need to fix the router and make it smarter', "We really need to fix this fast you don't answer. I'm not sure how evaualtiion passed"]) {
    assert.equal(routeAssistantFirst(m, busy)?.route.kind, 'assistant', m)
  }
  // A question is never new work, whatever the model says; a real request is.
  assert.equal(readAssistantFirst('{"new": "Fix busy routing"}', 'How does it keep going to a busy route', [], []).route.kind, 'assistant')
  assert.deepEqual(readAssistantFirst('{"new": "Draft landlord reply", "role": "writer"}', 'Draft a reply to my landlord', [], ['writer']), { route: { kind: 'new', title: 'Draft landlord reply' }, reason: 'classifier:new', role: 'writer' })
  assert.equal(readAssistantFirst('garbage', 'x', [], []).route.kind, 'assistant')
  assert.equal(routeAssistantFirst('ScgQRsacRcLUx7gvUMjIVneVBc4yaJEgJTNV2PIl7ck#9DQ-5FjN0ng', busy)?.route.kind, 'assistant')
  assert.equal(routeAssistantFirst('Hello', busy)?.route.kind, 'answer')
  // Naming the job still reaches it, busy or not.
  assert.deepEqual(routeAssistantFirst('tell the slack job to rerun the auth test', busy)?.route, { kind: 'job', chatId: 's' })
  assert.deepEqual(routeAssistantFirst('For the Slack MCP live test: rerun it', busy)?.route, { kind: 'job', chatId: 's' })
  // A job waiting on his answer: the classifier decides (null here).
  assert.equal(routeAssistantFirst('Howdy.', [job({ chatId: 'g', lastReply: 'Which greeting word should I use?' })]), null)
})

test('assistant-first: a plain request for work starts a worker at once (so the Assistant never runs it); a change to a job does not', async () => {
  const { routeAssistantFirst } = await import('../src/domain/router.ts')
  assert.equal(routeAssistantFirst('Run `node check.js` in /tmp/x/work/local and tell me what it prints.', [])?.reason, 'rule:work')
  assert.equal(routeAssistantFirst('Have a worker get the uploader set up', two)?.route.kind, 'new')
  assert.equal(routeAssistantFirst('make them case-insensitive', two), null)
  assert.equal(routeAssistantFirst('Run it again?', two), null)
})

test('assistant-first: a bigger piece of work (an app, a feature, several parts) goes to the Assistant to plan, so it can split it', async () => {
  const { routeAssistantFirst, opensAnswerPrompt } = await import('../src/domain/router.ts')
  for (const m of [
    'In /tmp/x/work, add two features to cli.js in parallel, each by its own worker on its own branch: (1) a --upper flag, (2) a --count flag.',
    'In /tmp/x/work/site, make two separate pages at the same time, one worker each: about.html and contact.html.',
    'Build me a recipe app with search, favourites and a shopping list',
    'Build a unit converter in /tmp/x/work/convert with lengths, weights and temperatures.',
    'Build me a reading-list tool in /tmp/x/books with a store (store.js: add and list), a CSV import (import.js) and a command line (cli.js).',
    'Run this in /tmp/x/work as two stages, a new worker for each, one after the other.',
  ]) assert.deepEqual(routeAssistantFirst(m, []), { route: { kind: 'assistant' }, reason: 'rule:planned' }, m)
  // Clearly small, single-step work still starts one worker at once.
  for (const m of ['Make a file hello.txt that says hi', 'Fix the typo in README.md', 'Have a worker make two quick mock-ups of a settings icon in /tmp/x/mockup']) {
    assert.equal(routeAssistantFirst(m, [])?.reason, 'rule:work', m)
  }
  // While a job waits on his answer, "yes, do them in parallel" answers it: the classifier's call, not a plan.
  assert.equal(routeAssistantFirst('yes, do them in parallel', [job({ chatId: 'g', lastReply: 'Should I do the two pages one after the other?' })]), null)
  // The classifier is told the same.
  assert.match(opensAnswerPrompt('x', []).system, /bigger piece of work[^"]*"assistant": true/)
})

test('assistant-first: "also <work>" on new files starts a job; "what\'s running?" is answered at once from the reports', async () => {
  const { routeAssistantFirst } = await import('../src/domain/router.ts')
  const greet = [job({ chatId: 'g', title: 'Write greet.js', said: ['Write work/greet.js exporting greet(name)'], busy: true })]
  assert.equal(routeAssistantFirst('Also write a haiku about a season into work/haiku.md. Ask me which season first.', greet)?.reason, 'rule:more-work')
  assert.equal(routeAssistantFirst('Also make greet.js trim the name', greet), null)
  assert.equal(routeAssistantFirst("What's running right now?", greet)?.route.kind, 'status')
})

test('assistant-first: "also write X into a new file" while another job waits on his answer is new work, not that answer', async () => {
  const { routeAssistantFirst } = await import('../src/domain/router.ts')
  const waiting = [job({ chatId: 'g', title: 'Write greet.js', said: ['Write work/greet.js; ask me the word'], lastReply: 'Which greeting word should I use?' })]
  assert.equal(routeAssistantFirst('Also write a haiku about a season into work/haiku.md. Ask me which season first.', waiting)?.route.kind, 'new')
  assert.equal(routeAssistantFirst('And make work/colors.json, a JSON array of colour names.', waiting)?.route.kind, 'new')
  assert.equal(routeAssistantFirst('Howdy.', waiting), null)
})

test('relayed replies link each file by its full path, and a folder becomes links to its files (live, 1.14.2)', async () => {
  const { linkPaths, pathsIn } = await import('../src/domain/router.ts')
  const home = '/Users/ann'
  const text = 'Ready for review: ~/shared/mockups/top-icon/ (two options).'
  assert.deepEqual(pathsIn(text, home), ['/Users/ann/shared/mockups/top-icon/'])
  const folders = new Map([['/Users/ann/shared/mockups/top-icon', ['.DS_Store', 'option-a.html', 'option-b.png']]])
  assert.equal(linkPaths(text, home, folders), 'Ready for review: [option-a.html](/Users/ann/shared/mockups/top-icon/option-a.html), [option-b.png](/Users/ann/shared/mockups/top-icon/option-b.png) (two options).')
  assert.equal(linkPaths('Saved `~/notes/plan.md`.', home, new Map()), 'Saved [plan.md](/Users/ann/notes/plan.md).')
  // Links already there stay as they are.
  const linked = 'See [plan](/Users/ann/notes/plan.md).'
  assert.equal(linkPaths(linked, home, new Map()), linked)
})

test('router: a relayed reply that names a folder reaches him as links to its files', async () => {
  const replies: string[] = []
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {}, roles: async () => [], folder: () => '/tmp', logFile: null,
    startWorker: async () => ({ slug: 'x' }), classify: async () => '', home: '/Users/ann',
    listFolder: async (p) => (p === '/Users/ann/mock' ? ['a.html'] : null),
    reply: async (_job, text) => void replies.push(text),
  })
  await router.mirror({ id: 'w', title: 'J', worker: { slug: 'w' }, messages: [] } as unknown as ChatState, { id: 'r', at: '', role: 'assistant', source: 'chat', text: 'Mock-up ready: ~/mock/' })
  assert.deepEqual(replies, ['Mock-up ready: [a.html](/Users/ann/mock/a.html)'])
})

test('relayed replies: /tmp paths are linked too, and URLs are left alone', async () => {
  const { linkPaths } = await import('../src/domain/router.ts')
  assert.equal(linkPaths('Done: /tmp/x/work/out.txt', '/Users/ann', new Map()), 'Done: [out.txt](/tmp/x/work/out.txt)')
  assert.equal(linkPaths('See https://example.com/Users/ann/a.html', '/Users/ann', new Map()), 'See https://example.com/Users/ann/a.html')
})

test('assistant-first: "In <folder>, add …" is new work (qwen, busy-day B)', async () => {
  const { routeAssistantFirst } = await import('../src/domain/router.ts')
  assert.equal(routeAssistantFirst('In /tmp/x/work/inventory, add a low-stock report: a script that lists items under 5.', [])?.route.kind, 'new')
  assert.equal(routeAssistantFirst('In shop, add discount codes', [])?.route.kind, 'new')
})

test('assistant-first: an answer to the Assistant\'s own question stays with it, whatever job titles its words share (2026-12-17)', async () => {
  const { routeAssistantFirst, assistantAskedLast } = await import('../src/domain/router.ts')
  const msg = (role: 'user' | 'assistant' | 'event', source: 'chat' | 'fleet' | 'system', text: string, id = Math.random().toString(36)) => ({ id, at: '2026-12-17T21:22:00Z', role, source, text })
  const asked = msg('assistant', 'fleet', "Marketing made all its calls itself. I started three workers: a developer adding a QR code to Dice & Deck's printable PDFs, a scout and a writer for the next two weeks. One item needs you. Should the team send these from The Printing Pixel's Discord account, or will you send them from yours?")
  const answer = "For the printing, no. For Rule Buddy I thought we said we're not going to message those people unless it was through email and then I would have you do it through the printing pixel. Is that what you mean or what do you mean by new channel?"
  const jobs = [
    job({ chatId: 'qr', title: 'Dice & Deck: QR on printables', busy: true, said: ['Dev request: Dice & Deck printables lead back to the app. Each PDF already ends with "Made by The Printing Pixel". There is no QR code.'] }),
    job({ chatId: 'speed', title: 'Limeade: delegation speed', busy: true, said: ['time each step of a delegation'] }),
  ]
  // Before the fix: "For the printing, …" named the printables job.
  assert.deepEqual(routeAssistantFirst(answer, jobs)?.route, { kind: 'job', chatId: 'qr' })
  const chat = [msg('user', 'chat', 'What was the message from Christie\'s?'), msg('event', 'fleet', 'Marketing make the calls: done'), asked, msg('user', 'chat', answer)]
  assert.equal(assistantAskedLast(chat, answer), true)
  assert.deepEqual(routeAssistantFirst(answer, jobs, true), { route: { kind: 'assistant' }, reason: 'rule:answers-assistant' })
  // A bare "ok" answers it too, rather than getting "I'm here."
  assert.equal(routeAssistantFirst('ok', jobs, true)?.route.kind, 'assistant')
  // Still reaches a job when he says so.
  assert.deepEqual(routeAssistantFirst('tell the printables job to use a bigger code', jobs, true)?.route, { kind: 'job', chatId: 'qr' })
  assert.equal(routeAssistantFirst('that was for the delegation speed job', jobs, true)?.route.kind, 'move')
  // Marked [needs you] (in the bell) without a question mark counts as asking.
  const look = msg('assistant', 'chat', 'The draft is ready for you to read.', 'look1')
  assert.equal(assistantAskedLast([look, msg('user', 'chat', answer)], answer), false)
  assert.equal(assistantAskedLast([look, msg('user', 'chat', answer)], answer, (id) => id === 'look1'), true)
  // A job's question shown after it, or a router line that asks, takes over; a quiet router line doesn't.
  assert.equal(assistantAskedLast([asked, msg('assistant', 'system', '[Dice & Deck: QR on printables] Which corner should the code go in?'), msg('user', 'chat', answer)], answer), false)
  assert.equal(assistantAskedLast([asked, msg('assistant', 'system', '→ **Dice & Deck** has it.'), msg('user', 'chat', answer)], answer), true)
  // Only his next message: once he has replied, it's no longer an answer to that question.
  assert.equal(assistantAskedLast([asked, msg('user', 'chat', 'yours'), msg('user', 'chat', answer)], answer), false)
  // The Assistant's last reply didn't ask: the usual rules.
  assert.equal(assistantAskedLast([msg('assistant', 'chat', 'Done. The rule is in the playbook.'), msg('user', 'chat', answer)], answer), false)
})
