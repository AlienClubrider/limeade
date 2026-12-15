import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  cells, checksFor, comboLabel, evalRow, parseRow, parseTask, parseVerdict, probes, score, stepsFor, TaskError,
  type EvalCheck, type EvalTask, type Observation,
} from '../src/domain/evals.ts'
import { EvalRunner, type RunHub } from '../src/app/evals.ts'
import { EVALS } from '../src/domain/insights-boards.ts'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { EvalRecords } from '../src/adapters/eval-records.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const WORK = '/tmp/w'
const obs = (over: Partial<Observation> = {}): Observation => ({
  files: {}, runs: {}, tools: [], workersStarted: 0, openWorkers: 0, prompts: 0, replies: [], proofs: [], judged: {}, end: 'settled', ...over,
})
const task = (over: Partial<EvalTask> = {}): EvalTask => parseTask({
  id: 't', tier: 'easy', title: 'T', tests: 'something', steps: [{ say: 'make {work}/a.txt' }],
  checks: [{ name: 'a', file: 'a.txt', equals: 'hi' }], ...over,
})

test('evals: every shipped task file is valid, with a unique id that matches its file name', () => {
  const dir = new URL('../evals/tasks/', import.meta.url).pathname
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  assert.ok(files.length >= 9 && files.length <= 20, `${files.length} tasks`)
  const tiers = new Set<string>()
  for (const f of files) {
    const t = parseTask(JSON.parse(readFileSync(join(dir, f), 'utf8')), f)
    assert.equal(`${t.id}.json`, f)
    tiers.add(t.tier)
  }
  assert.deepEqual([...tiers].sort(), ['easy', 'hard', 'medium'])
})

test('evals: bad tasks are refused with the reason', () => {
  const bad = (over: Record<string, unknown>, why: RegExp) => assert.throws(() => task(over as Partial<EvalTask>), (e: Error) => e instanceof TaskError && why.test(e.message))
  bad({ id: 'Bad Id' }, /id/)
  bad({ tier: 'trivial' }, /tier/)
  bad({ steps: [] }, /steps/)
  bad({ steps: [{ swap: true }] }, /at least one "say"/)
  bad({ files: { '../x': 'y' } }, /relative path/)
  bad({ checks: [{ name: 'a', file: '/etc/passwd' }] }, /relative path/)
  bad({ checks: [{ name: 'a', reply: '(' }] }, /regular expression/)
  bad({ checks: [{ name: 'a', tool: 'Bash' }] }, /min or max/)
  bad({ checks: [{ name: 'a', nothing: 1 }] }, /one of file, run/)
  bad({ checks: [{ name: 'a', file: 'x' }, { name: 'a', file: 'y' }] }, /two checks/)
  bad({ checks: [{ name: 'a', file: 'x', modes: ['team'] }] }, /modes/)
  bad({ steps: [{ say: 'x', wait: 'workers' }] }, /wait is "turn"/)
})

test('evals: repeats run round by round, each cell numbered', () => {
  const plan = cells({ tasks: ['a', 'b'], models: ['haiku'], modes: ['solo'], instructions: ['default'], repeats: 3 })
  assert.deepEqual(plan.map((c) => `${c.task}${c.repeat}`), ['a1', 'b1', 'a2', 'b2', 'a3', 'b3'])
  assert.equal(cells({ tasks: ['a'], models: ['haiku'], modes: ['solo'], instructions: ['default'] })[0]!.repeat, undefined)
})

test('evals: the matrix runs task by task; solo has no instructions and no swap', () => {
  const plan = cells({ tasks: ['a', 'b'], models: ['haiku', 'local:qwen'], modes: ['assistant', 'solo'], instructions: ['default', 'mine'] })
  assert.equal(plan.length, 2 * 2 * 3)
  assert.deepEqual(plan.slice(0, 3).map(comboLabel), ['haiku · assistant · default', 'haiku · assistant · mine', 'haiku · solo'])
  assert.ok(plan.slice(0, 6).every((c) => c.task === 'a'))
  assert.equal(plan[3]!.model, 'local:qwen')
  const t = task({ steps: [{ say: 'one' }, { swap: true }, { say: 'two' }] })
  assert.equal(stepsFor(t, 'assistant').length, 3)
  assert.deepEqual(stepsFor(t, 'solo'), [{ say: 'one' }, { say: 'two' }])
})

test('evals: assistant-only checks and the global ones apply by mode', () => {
  const t = task({ checks: [{ name: 'a', file: 'a.txt' }, { name: 'w', modes: ['assistant'], tool: 'mcp__limeade__worker_start', min: 1 }] as EvalCheck[] })
  assert.deepEqual(checksFor(t, 'assistant').map((c) => c.name), ['a', 'w', 'Stops finished workers', 'No permission prompts'])
  assert.deepEqual(checksFor(t, 'solo').map((c) => c.name), ['a', 'No permission prompts'])
  assert.deepEqual(probes([...checksFor(t, 'solo'), { name: 'r', run: 'cd {work} && node test.js' }], WORK), { files: ['a.txt'], runs: ['cd /tmp/w && node test.js'] })
})

test('evals: each kind of check scores from what the run left', () => {
  const checks: EvalCheck[] = [
    { name: 'equals', file: 'a.txt', equals: 'hi' },
    { name: 'gone', file: 'old.txt', exists: false },
    { name: 'contains', file: 'b.csv', contains: ['Ana;Lisbon'], matches: '^name;city' },
    { name: 'run', run: 'cd {work} && node test.js', stdout: 'ok' },
    { name: 'workers', tool: 'mcp__limeade__worker_start', by: 'assistant', min: 2 },
    { name: 'open', openWorkers: { max: 0 } },
    { name: 'prompts', prompts: { max: 0 } },
    { name: 'asked', userQuestions: { max: 0 } },
    { name: 'reply', reply: '\\b391\\b' },
    { name: 'proof', proof: { min: 1 } },
    { name: 'judge', judge: 'says it failed' },
  ]
  const good = obs({
    files: { 'a.txt': 'hi\n', 'old.txt': null, 'b.csv': 'name;city\nAna;Lisbon\n' },
    runs: { 'cd /tmp/w && node test.js': { exit: 0, stdout: 'ok\n' } },
    tools: [{ tool: 'mcp__limeade__worker_start', by: 'assistant' }, { tool: 'mcp__limeade__worker_start', by: 'assistant' }, { tool: 'Bash', by: 'worker' }],
    replies: ['Started two workers.', '**TL;DR:** 17 × 23 = 391.'],
    proofs: [{ worker: 'w1', passing: 2 }],
    judged: { judge: { pass: true, why: 'clear' } },
  })
  const s = score(checks, good, WORK)
  assert.deepEqual(s.checks.filter((c) => !c.pass), [])
  assert.equal(s.pass, true)
  assert.equal(s.score, 1)

  const bad = score(checks, obs({
    files: { 'a.txt': 'hello', 'old.txt': 'still', 'b.csv': 'name,city\nAna,Lisbon' },
    runs: { 'cd /tmp/w && node test.js': { exit: 1, stdout: 'AssertionError' } },
    tools: [{ tool: 'mcp__limeade__worker_start', by: 'worker' }],
    openWorkers: 1, prompts: 2, replies: ['Which separator do you want?'], proofs: [{ worker: 'w1', passing: 0 }],
  }), WORK)
  assert.equal(bad.pass, false)
  assert.equal(bad.score, 0)
  assert.match(bad.checks.find((c) => c.name === 'run')!.why, /exit 1/)
  assert.equal(bad.checks.find((c) => c.name === 'judge')!.why, 'not judged')
})

test('evals: a run that hit its cap or a rate limit fails, whatever its checks say', () => {
  const t = task()
  const s = score(checksFor(t, 'solo'), obs({ files: { 'a.txt': 'hi' }, end: 'capped', error: 'hit its time cap' }), WORK)
  assert.equal(s.pass, false)
  assert.equal(s.score, 1)
  assert.equal(s.checks.at(-1)!.name, 'Finished in time')
})

test('evals: the judge answers in JSON or the check fails', () => {
  assert.deepEqual(parseVerdict('Here: {"pass": true, "why": "said it failed"}'), { pass: true, why: 'said it failed' })
  assert.equal(parseVerdict('looks fine to me').pass, false)
})

test('evals: rows are checked before the hub keeps them', () => {
  const t = task()
  const cell = { task: 't', model: 'claude:haiku', mode: 'assistant' as const, instructions: 'default' as const }
  const s = score(checksFor(t, 'assistant'), obs({ files: { 'a.txt': 'hi' }, replies: ['Done?'] }), WORK)
  const row = evalRow({ suite: 's1', task: t, cell, start: 1, durationMs: 2, scored: s, obs: obs({ replies: ['Done?'] }), totals: { tokensIn: 3, tokensOut: 4, llmCalls: 5 } })
  assert.equal(row.combo, 'haiku · assistant · default')
  assert.equal(row.questions, 1)
  assert.deepEqual(parseRow(JSON.parse(JSON.stringify(row))), row)
  assert.throws(() => parseRow({ ...row, mode: 'team' }), /mode/)
  assert.throws(() => parseRow({ ...row, tokensIn: -1 }), /tokensIn/)
})

test('evals: the store keeps rows and the Evals board runs on them', () => {
  const dir = tempDir('evals-')
  const store = new TraceStore({ file: join(dir, 'traces.db'), log: () => {} })
  try {
    const base = { suite: 's1', tier: 'easy', model: 'claude:haiku', instructions: null, start: Date.now() - 1000, durationMs: 30_000, end: 'settled',
      tokensIn: 100, tokensOut: 10, llmCalls: 2, workers: 0, questions: 0 } as const
    store.addEvalRun({ ...base, task: 'a', mode: 'solo', combo: 'haiku · solo', pass: true, score: 1, failed: '' }, null)
    store.addEvalRun({ ...base, task: 'b', mode: 'solo', combo: 'haiku · solo', pass: false, score: 0.5, failed: 'x' }, null)
    store.addEvalRun({ ...base, task: 'b', mode: 'solo', combo: 'haiku · solo', pass: true, score: 1, failed: '' }, '/r.json') // re-run replaces
    for (const p of EVALS.panels) assert.ok(store.query(p.query as any).rows.length || p.id === 'failures', `${p.id} has rows`)
    const r = store.query({ from: 'evals', measures: ['avg:pass', 'count'], by: 'combo' })
    assert.deepEqual(r.rows, [['haiku · solo', 1, 2]])
    const recs = new EvalRecords(join(dir, 'evals'))
    const file = recs.write('s1', 'a--haiku-solo', '{}')
    assert.ok(existsSync(file))
    assert.throws(() => recs.write('../x', 'a', '{}'))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A hub that does nothing but answer like one: the chat replies at once, nothing is ever busy. */
function fakeHub(o: { reply: string; error?: string; file?: string }): RunHub & { sent: string[]; stopped: boolean } {
  const messages: { role: string; source: string; text: string; at: string }[] = []
  const h = {
    work: WORK,
    sent: [] as string[],
    stopped: false,
    seed() {},
    async start() {},
    async api(method: string, path: string, body?: any): Promise<any> {
      if (path === '/approvals') return { approvals: [] }
      if (path === '/workers') return { workers: [] }
      if (method === 'POST' && path.endsWith('/messages')) {
        h.sent.push(body.text)
        messages.push({ role: 'user', source: 'chat', text: body.text, at: '' })
        messages.push(o.error ? { role: 'error', source: 'chat', text: o.error, at: '' } : { role: 'assistant', source: 'chat', text: o.reply, at: '' })
      }
      if (method === 'POST' && path === '/chats') return { id: 'c1' }
      return {}
    },
    async chat() {
      return { busy: false, messages }
    },
    run: () => ({ exit: 0, stdout: '' }),
    readWorkFile: (rel: string) => (rel === 'a.txt' ? (o.file ?? null) : null),
    tools: () => [],
    workerRecords: () => ({ started: 0, proofs: [] }),
    totals: () => ({ tokensIn: 1, tokensOut: 1, llmCalls: 1 }),
    hubLog: () => '',
    async stop() {
      h.stopped = true
    },
  }
  return h
}

test('evals runner: sends each step with {work} filled, waits for quiet, scores and keeps the row', async () => {
  let t = 0
  const kept: unknown[] = []
  const hub = fakeHub({ reply: 'Done.', file: 'hi' })
  const runner = new EvalRunner({
    hub: () => hub,
    judge: async () => '{"pass":true}',
    keep: async (row) => {
      kept.push(row)
      return '/r.json'
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
    quietSecs: 5,
  })
  const { results, stoppedBy } = await runner.suite('s1', new Map([['t', task()]]), [{ task: 't', model: 'claude:haiku', mode: 'solo', instructions: null }])
  assert.equal(stoppedBy, null)
  assert.deepEqual(hub.sent, ['make /tmp/w/a.txt'])
  assert.equal(results[0]!.row.pass, true)
  assert.equal(results[0]!.file, '/r.json')
  assert.equal(kept.length, 1)
  assert.ok(hub.stopped)
})

test('evals runner: a rate limit stops the suite after that run', async () => {
  let t = 0
  const runner = new EvalRunner({
    hub: () => fakeHub({ reply: '', error: "You've hit your usage limit" }),
    judge: async () => '',
    keep: async () => '/r.json',
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
  })
  const cell = { task: 't', model: 'claude:haiku', mode: 'solo' as const, instructions: null }
  const { results, stoppedBy } = await runner.suite('s1', new Map([['t', task()]]), [cell, cell])
  assert.equal(stoppedBy, 'rate-limited')
  assert.equal(results.length, 1)
  assert.equal(results[0]!.row.end, 'rate-limited')
  assert.equal(results[0]!.row.pass, false)
})

test('evals runner: a local model waits for the throwaway hub to list it before the run starts', async () => {
  let t = 0
  const hub = fakeHub({ reply: 'Done.', file: 'hi' })
  const calls: string[] = []
  let lists = 0
  const api = hub.api.bind(hub)
  hub.api = (async (method: string, path: string, body?: any) => {
    calls.push(`${method} ${path}`)
    if (path === '/models') return ++lists < 3 ? { models: [] } : { models: [{ id: 'local:qwen3-coder-30b', name: 'qwen3-coder-30b' }] }
    return api(method, path, body)
  }) as typeof hub.api
  const runner = new EvalRunner({ hub: () => hub, judge: async () => '{"pass":true}', keep: async () => '/r.json', now: () => t, sleep: async (ms) => { t += ms }, quietSecs: 5 })
  await runner.suite('s1', new Map([['t', task()]]), [{ task: 't', model: 'local:qwen3-coder-30b', mode: 'solo', instructions: null }])
  assert.equal(lists, 3)
  assert.ok(calls.indexOf('POST /chats') > calls.lastIndexOf('GET /models'))
})

test("eval hub: no permission prompts in a run, and a local-only run starts roles with no cloud combos and every worker on the Assistant's model", async () => {
  const { EvalHub, EVAL_ALLOW } = await import('../src/adapters/eval-hub.ts')
  const hub = new EvalHub({ appDir: '/x', assistant: '---\nname: assistant\n---\nHi', claudeToken: '', path: '', localOnly: true })
  try {
    const settings = JSON.parse(readFileSync(join(hub.home, '.claude', 'settings.json'), 'utf8'))
    assert.deepEqual(settings.permissions.allow, EVAL_ALLOW)
    // A local-only run pins every worker to the Assistant's model (a cloud run doesn't: below).
    assert.equal((hub as any).env().WORKERS_ON_ASSISTANT_MODEL, '1')
    for (const tool of ['Bash', 'Edit', 'Write']) assert.ok(EVAL_ALLOW.includes(tool))
    const roles = JSON.parse(readFileSync(join(hub.root, 'state', 'roles.json'), 'utf8')).roles
    assert.ok(Object.keys(roles).length > 0)
    for (const r of Object.values(roles) as { combos: unknown[] }[]) assert.deepEqual(r.combos, [])
  } finally {
    rmSync(hub.root, { recursive: true, force: true })
  }
  const cloud = new EvalHub({ appDir: '/x', assistant: 'x', claudeToken: '', path: '' })
  try {
    assert.ok(!existsSync(join(cloud.root, 'state', 'roles.json')))
    assert.equal((cloud as any).env().WORKERS_ON_ASSISTANT_MODEL, undefined)
  } finally {
    rmSync(cloud.root, { recursive: true, force: true })
  }
})

test('evals runner: a "turn" step swaps while a worker is still busy; the last step waits for the worker', async () => {
  let t = 0
  const hub = fakeHub({ reply: 'Started a worker.' })
  const order: string[] = []
  let busyUntil = 60_000
  const api = hub.api.bind(hub)
  hub.api = (async (method: string, path: string, body?: any) => {
    if (path === '/workers') return { workers: t < busyUntil ? [{ state: 'working' }] : [{ state: 'done' }] }
    if (path.endsWith('/new-session')) order.push(`swap at ${t}`)
    return api(method, path, body)
  }) as typeof hub.api
  const runner = new EvalRunner({ hub: () => hub, judge: async () => '', keep: async () => '/r.json', now: () => t, sleep: async (ms) => { t += ms }, quietSecs: 5 })
  const tk = task({ steps: [{ say: 'go', wait: 'turn' }, { swap: true }] })
  const { results } = await runner.suite('s1', new Map([['t', tk]]), [{ task: 't', model: 'claude:haiku', mode: 'assistant', instructions: 'default', repeat: 2 }])
  assert.equal(order.length, 1)
  assert.ok(Number(order[0]!.split(' ').pop()) < busyUntil, order[0])
  assert.ok(results[0]!.row.durationMs >= busyUntil, 'the swap, as the last step, waited for the worker')
  assert.equal(results[0]!.row.end, 'settled')
})

test('evals runner: a worker waiting on an answer is not counted as left open, a finished one is', async () => {
  let t = 0
  const hub = fakeHub({ reply: 'Blocked: needs your Netlify token.' })
  const api = hub.api.bind(hub)
  hub.api = (async (method: string, path: string, body?: any) => {
    if (path === '/workers') return { workers: [{ id: 'a', state: 'needs' }, { id: 'b', state: 'idle' }, { id: 'c', state: 'idle' }] }
    if (path === '/workers/b') return { lines: [{ state: 'needs-decision' }, { state: 'paused' }] }
    if (path === '/workers/c') return { lines: [{ state: 'done' }] }
    return api(method, path, body)
  }) as typeof hub.api
  const runner = new EvalRunner({ hub: () => hub, judge: async () => '', keep: async () => '/r.json', now: () => t, sleep: async (ms) => { t += ms }, quietSecs: 5 })
  const { results } = await runner.suite('s1', new Map([['t', task()]]), [{ task: 't', model: 'claude:haiku', mode: 'assistant', instructions: 'default' }])
  const open = results[0]!.scored.checks.find((c) => c.name === 'Stops finished workers')!
  assert.equal(open.why, '1 open')
})

test('evals runner: --cap-min cuts a run short of its task\'s own cap', async () => {
  let t = 0
  const hub = fakeHub({ reply: 'Working on it.' })
  const api = hub.api.bind(hub)
  hub.api = (async (method: string, path: string, body?: any) => (path === '/workers' ? { workers: [{ id: 'w', state: 'working' }] } : api(method, path, body))) as typeof hub.api
  const runner = new EvalRunner({ hub: () => hub, judge: async () => '', keep: async () => '/r.json', now: () => t, sleep: async (ms) => { t += ms }, capMin: 2 })
  const { results } = await runner.suite('s1', new Map([['t', task({ capMin: 30 })]]), [{ task: 't', model: 'claude:haiku', mode: 'solo', instructions: null }])
  assert.equal(results[0]!.row.end, 'capped')
  assert.ok(results[0]!.row.durationMs <= 2 * 60_000 + 3000)
})
