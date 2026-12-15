import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifierPrompt, jobNamed, labelled, readRoute, routeNote, ruleRoute, statusText, titleOf, type RouterJob } from '../src/domain/eval-router.ts'
import { checksFor, parseTask, stepsFor, cells } from '../src/domain/evals.ts'
import { EvalRunner, type RunHub } from '../src/app/evals.ts'

const job = (over: Partial<RouterJob> = {}): RouterJob => ({ chatId: 'c1', title: 'Contacts CSV', said: ['turn contacts.json into contacts.csv'], busy: false, lastReply: '', ...over })

test('router rules: status questions are answered by the router, the first message starts a job, the rest go to the classifier', () => {
  for (const s of ["What's running right now?", 'what is going on', 'status?', 'Where are we', 'any updates?', 'Where are we on all that?', 'how are things going?']) assert.deepEqual(ruleRoute(s, [job()]), { kind: 'status' }, s)
  assert.equal(ruleRoute('Add discount codes to the shop', [])?.kind, 'new')
  assert.equal(ruleRoute('For the CSV one, use semicolons', [job()]), null)
  // "What's 17% of 2,340" is not a status question.
  assert.equal(ruleRoute("Quick one: what's 17% of 2,340?", [job()]), null)
})

test('router rules: "that was for X" moves to the job named X', () => {
  const jobs = [job(), job({ chatId: 'c2', title: 'Landlord reply', said: ['draft a reply to my landlord'] })]
  assert.deepEqual(ruleRoute('That was for the landlord reply.', jobs), { kind: 'move', chatId: 'c2' })
  assert.equal(jobNamed('nothing alike', jobs), null)
  assert.equal(routeNote({ kind: 'move', chatId: 'c2' }, jobs), 'Moved to Landlord reply')
})

test('router classifier: its prompt lists the jobs and their open questions; its answer becomes a route, never a wrong job', () => {
  const jobs = [job(), job({ chatId: 'c2', title: 'Landlord reply', lastReply: '**TL;DR:** Drafting.\nShould I accept the increase?' })]
  const p = classifierPrompt('yes, accept it', jobs)
  assert.match(p, /1\. Contacts CSV: turn contacts\.json/)
  assert.match(p, /2\. Landlord reply: .*it asked the user: Should I accept the increase\?/)
  assert.deepEqual(readRoute('{"job": 2}', 'x', jobs), { kind: 'job', chatId: 'c2' })
  assert.deepEqual(readRoute('Sure: {"new": "Percent sum"}', 'x', jobs), { kind: 'new', title: 'Percent sum' })
  assert.equal(readRoute('{"job": 9}', 'Quick one: what is 2+2', jobs).kind, 'new')
  assert.equal(readRoute('no idea', 'x', jobs).kind, 'new')
  // A status question the rules missed (busy-day B said "Where are we on all that?").
  assert.deepEqual(readRoute('{"status": true}', 'x', jobs), { kind: 'status' })
})

test('router status: each job working, waiting on the user or finished, from its last reply', () => {
  const s = statusText([
    job({ busy: true }),
    job({ title: 'Landlord reply', lastReply: 'Accept the increase?' }),
    job({ title: 'Shop discounts', lastReply: '**TL;DR:** Discount codes added and committed.\nDetails…' }),
  ])
  assert.match(s, /1 running, 1 waiting on you, 1 finished\./)
  assert.match(s, /\*\*Contacts CSV\*\*: working/)
  assert.match(s, /\*\*Landlord reply\*\*: waiting on your answer: Accept the increase\?/)
  assert.match(s, /\*\*Shop discounts\*\*: finished: Discount codes added and committed\./)
})

test(`router status: a job's own report beats its reply text (a question without "?" is still waiting)`, () => {
  const s = statusText([
    job({ title: 'Landlord reply', lastReply: 'I need your call on the rent increase before drafting.', report: { state: 'needs-decision', text: 'Accept or push back on the 4% increase' } }),
    job({ title: 'Shop discounts', lastReply: 'Should I also add a README? Done otherwise.', report: { state: 'done', text: 'Codes added, tests pass, committed' } }),
    job({ title: 'Deploy', lastReply: 'x', report: { state: 'blocked', text: 'no access to the server' } }),
  ])
  assert.match(s, /0 running, 1 waiting on you, 1 finished, 1 stopped or not started\./)
  assert.match(s, /\*\*Landlord reply\*\*: waiting on your answer: Accept or push back/)
  assert.match(s, /\*\*Shop discounts\*\*: finished: Codes added/)
  assert.match(s, /\*\*Deploy\*\*: blocked: no access/)
  assert.match(statusText([]), /Nothing is running/)
  // A question mid-reply is a question too (busy-day A, run 1 again).
  assert.match(statusText([job({ lastReply: 'Sam wants an answer by Friday.\n\nDo you want to accept the increase? I haven\'t started.\n\n1. **Accept**' })]), /waiting on your answer: Do you want to accept the increase\?/)
  // A question with options under it is still a question (busy-day A, run 1: called "finished").
  assert.match(statusText([job({ lastReply: 'Rent goes up.\n\nBefore I draft it, which way do you want to go?\n\n1. **Accept**\n2. **Push back**' })]), /waiting on your answer: Before I draft it, which way do you want to go\?/)
})

test('router: titles and labels', () => {
  assert.equal(titleOf('Also, turn {work}/contacts.json into a CSV'), 'Turn contacts.json into a CSV')
  assert.equal(labelled('Contacts CSV', 'Done.'), '[Contacts CSV] Done.')
})

test('router mode: scored on outcome checks, with no session swaps, and has no instructions', () => {
  const t = parseTask({ id: 't', tier: 'easy', title: 'T', tests: 'x', steps: [{ say: 'a' }, { swap: true }, { say: 'b' }], checks: [
    { name: 'file', file: 'a.txt', exists: true },
    { name: 'workers', tool: 'mcp__limeade__worker_start', min: 1 },
  ] })
  assert.deepEqual(checksFor(t, 'router').map((c) => c.name), ['file'])
  assert.equal(stepsFor(t, 'router').length, 2)
  assert.deepEqual(cells({ tasks: ['t'], models: ['sonnet'], modes: ['router'], instructions: ['default'] }), [{ task: 't', model: 'claude:sonnet', mode: 'router', instructions: null }])
})

/** A hub with any number of chats, each replying at once with what `reply` says. */
function chatsHub(reply: (text: string) => string): RunHub & { chats: Map<string, { role: string; source: string; text: string; at: string }[]> } {
  let n = 0
  let clock = 0
  const chats = new Map<string, { role: string; source: string; text: string; at: string }[]>()
  return {
    work: '/tmp/w', chats,
    seed() {}, async start() {},
    async api(method: string, path: string, body?: any): Promise<any> {
      if (path === '/approvals') return { approvals: [] }
      if (path === '/workers') return { workers: [] }
      if (method === 'POST' && path === '/chats') {
        const id = `c${++n}`
        chats.set(id, [])
        return { id }
      }
      const m = /^\/chats\/(c\d+)\/messages$/.exec(path)
      if (method === 'POST' && m) {
        const at = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString()
        chats.get(m[1]!)!.push({ role: 'user', source: 'chat', text: body.text, at: at() }, { role: 'assistant', source: 'chat', text: reply(body.text), at: at() })
      }
      return {}
    },
    async chat(id: string) {
      return { busy: false, messages: chats.get(id) ?? [] }
    },
    run: () => ({ exit: 0, stdout: '' }),
    readWorkFile: () => null,
    tools: () => [],
    workerRecords: () => ({ started: 0, proofs: [] }),
    totals: () => ({ tokensIn: 100, tokensOut: 10, llmCalls: 2 }),
    hubLog: () => '',
    async stop() {},
  }
}

test('router mode run: new jobs, a follow-up to its job, a status answer from the records; one labelled stream', async () => {
  let t = Date.UTC(2026, 0, 1)
  const hub = chatsHub((s) => (s.includes('17%') ? '**TL;DR:** 397.8' : '**TL;DR:** Done.'))
  const kept: any[] = []
  const asked: string[] = []
  const runner = new EvalRunner({
    hub: () => hub,
    judge: async () => '{"pass":true}',
    route: async (_s, p) => {
      asked.push(p)
      return { text: p.includes('semicolons') ? '{"job": 1}' : '{"new": "Percent sum"}', tokensIn: 50, tokensOut: 5 }
    },
    keep: async (_row, _name, rec) => {
      kept.push(rec)
      return '/r.json'
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
    quietSecs: 5,
  })
  const task = parseTask({ id: 'r', tier: 'easy', title: 'R', tests: 'x', steps: [
    { say: 'turn contacts.json into contacts.csv' },
    { say: "Quick one: what's 17% of 2,340?" },
    { say: 'For the CSV one, use semicolons instead.' },
    { say: "What's running right now?" },
  ], checks: [{ name: 'Quick answer', reply: '397\\.8', any: true }] })
  const { results } = await runner.suite('s', new Map([['r', task]]), [{ task: 'r', model: 'claude:sonnet', mode: 'router', instructions: null }])
  const rec = kept[0]
  assert.deepEqual(rec.routes.map((r: any) => [r.kind, r.job, r.by]), [
    ['new', 'Turn contacts.json into contacts.csv', 'rule'],
    ['new', 'Percent sum', 'classifier'],
    ['job', 'Turn contacts.json into contacts.csv', 'classifier'],
    ['status', null, 'rule'],
  ])
  assert.equal(asked.length, 2)
  assert.deepEqual(hub.chats.get('c1')!.filter((m) => m.role === 'user').map((m) => m.text), ['turn contacts.json into contacts.csv', 'For the CSV one, use semicolons instead.'])
  assert.ok(rec.transcript.some((m: any) => m.role === 'assistant' && m.text === '[Percent sum] **TL;DR:** 397.8'))
  assert.ok(rec.transcript.some((m: any) => m.source === 'router' && m.role === 'assistant' && /0 running, 2 finished/.test(m.text)))
  assert.ok(rec.transcript.some((m: any) => m.role === 'event' && m.text === 'Sent to a new job: Percent sum'))
  // The classifier's tokens count with the chats'.
  assert.deepEqual(results[0]!.row.pass, true)
  assert.equal(rec.classifier.tokensIn, 100)
  assert.equal(rec.routedReplySecs.length, 4)
})
