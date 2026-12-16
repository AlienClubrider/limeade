import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  cells, checksFor, comboLabel, evalRow, parseRow, parseTask, parseVerdict, probes, score, stepsFor, TaskError, isTimed, firstReplySecs, judgePrompt, threadEvents, majority, judgeKey, JUDGE_MODEL, JUDGE_SYSTEM,
  type EvalCheck, type EvalTask, type Observation,
} from '../src/domain/evals.ts'
import { EvalRunner, steadyVerdict, type RunHub, type VerdictCache } from '../src/app/evals.ts'
import { JudgeVerdictFile } from '../src/adapters/judge-verdicts.ts'
import { claudeTokens } from '../src/adapters/eval-rivals.ts'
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
  assert.ok(files.length >= 9 && files.length <= 30, `${files.length} tasks`)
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
  assert.deepEqual(checksFor(t, 'assistant').map((c) => c.name), ['a', 'w', 'Stops finished workers', 'Every message answered', 'Replies follow the Assistant role', 'No permission prompts'])
  assert.deepEqual(checksFor(t, 'solo').map((c) => c.name), ['a', 'No permission prompts'])
  // The app router runs no Assistant turns: its tool-call and worker checks don't apply.
  assert.deepEqual(checksFor(t, 'assistant', true).map((c) => c.name), ['a', 'Stops finished workers', 'Every message answered', 'Replies follow the Assistant role', 'No permission prompts'])
  assert.deepEqual(probes([...checksFor(t, 'solo'), { name: 'r', run: 'cd {work} && node test.js' }], WORK), { files: ['a.txt'], runs: ['cd /tmp/w && node test.js'] })
})

test('evals: "at least n workers started" holds the router Assistant to a split too, whoever started them', () => {
  const t = task({ checks: [{ name: 'split', modes: ['assistant'], workersStarted: { min: 2 } }] as EvalCheck[] })
  assert.ok(checksFor(t, 'assistant', true).some((c) => c.name === 'split'))
  const c = checksFor(t, 'assistant', true).filter((x) => x.name === 'split')
  assert.equal(score(c, obs({ workersStarted: 1 }), WORK).pass, false)
  assert.equal(score(c, obs({ workersStarted: 3 }), WORK).pass, true)
  assert.throws(() => task({ checks: [{ name: 'x', workersStarted: {} }] as unknown as EvalCheck[] }), TaskError)
})

test('evals: a "buzzed" reply check counts only replies that reached his phone, not quiet ones', () => {
  const c = [{ name: 'heard', reply: 'v0\\.2\\.0', any: true, buzzed: true }] as EvalCheck[]
  const replies = ['On it.', 'slack-session-mcp v0.2.0 is out.']
  assert.equal(score(c, obs({ replies, replyQuiet: [true, false] }), WORK).pass, true)
  assert.equal(score(c, obs({ replies, replyQuiet: [true, true] }), WORK).pass, false)
  assert.equal(score(c, obs({ replies: ['On it.'], replyQuiet: [false] }), WORK).pass, false)
  assert.throws(() => task({ checks: [{ name: 'x', reply: 'a', buzzed: 'yes' }] as unknown as EvalCheck[] }), TaskError)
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

test('evals: a judge check is the majority of 3 asks, so one flipped ask does not decide it', () => {
  assert.equal(majority([{ pass: true, why: 'a' }, { pass: false, why: 'b' }, { pass: true, why: 'c' }]).pass, true)
  const fail = majority([{ pass: false, why: 'unsupported' }, { pass: true, why: 'ok' }, { pass: false, why: 'x' }])
  assert.deepEqual(fail, { pass: false, why: 'unsupported (1 of 3 asks passed)' })
  assert.equal(majority([]).pass, false)
})

test('evals: the steady judge asks 3 times at once and keeps the verdicts by question', async () => {
  const answers = ['{"pass":false,"why":"no"}', '{"pass":true,"why":"yes"}', '{"pass":true,"why":"yes too"}']
  let asked = 0
  let inFlight = 0
  let most = 0
  const ask = async (system: string) => {
    assert.equal(system, JUDGE_SYSTEM)
    inFlight++
    most = Math.max(most, inFlight)
    await new Promise((r) => setTimeout(r, 5))
    inFlight--
    return answers[asked++ % 3]!
  }
  const kept = new Map<string, any>()
  const cache: VerdictCache = { get: (k) => kept.get(k), set: (k, v) => void kept.set(k, v) }
  const v = await steadyVerdict(ask, 'prompt A', cache)
  assert.deepEqual(v, { pass: true, why: 'yes (2 of 3 asks passed)' })
  assert.equal(asked, 3)
  assert.equal(most, 3)
  // Asked again: same verdict from the cache, no new asks; a different prompt is a different key.
  assert.deepEqual(await steadyVerdict(ask, 'prompt A', cache), v)
  assert.equal(asked, 3)
  // Opus judges by default; the model is part of the key, so another judge asks again.
  assert.equal(JUDGE_MODEL, 'opus')
  assert.ok(kept.has(judgeKey('opus', JUDGE_SYSTEM, 'prompt A')))
  assert.notEqual(judgeKey('haiku', JUDGE_SYSTEM, 'prompt A'), judgeKey('haiku', JUDGE_SYSTEM, 'prompt B'))
  assert.notEqual(judgeKey('haiku', JUDGE_SYSTEM, 'p'), judgeKey('sonnet', JUDGE_SYSTEM, 'p'))
  await steadyVerdict(ask, 'prompt A', cache, 'sonnet')
  assert.equal(asked, 6)
  assert.ok(kept.has(judgeKey('sonnet', JUDGE_SYSTEM, 'prompt A')))
})

test('evals: a failed judge ask counts as a fail and is not kept, so it is asked again next time', async () => {
  let n = 0
  const ask = async () => {
    n++
    if (n === 1) throw new Error('rate limited')
    return n === 2 ? 'not json' : '{"pass":true,"why":"fine"}'
  }
  const kept = new Map<string, any>()
  const cache: VerdictCache = { get: (k) => kept.get(k), set: (k, v) => void kept.set(k, v) }
  const v = await steadyVerdict(ask, 'p', cache)
  assert.equal(v.pass, false)
  assert.match(v.why, /judge failed: rate limited \(1 of 3 asks passed\)/)
  assert.equal(kept.size, 0)
  const again = await steadyVerdict(async () => '{"pass":true,"why":"fine"}', 'p', cache)
  assert.equal(again.pass, true)
  assert.equal(kept.size, 1)
})

test('evals: judge verdicts are kept in a file across runs', () => {
  const dir = tempDir('judge-verdicts')
  try {
    const file = join(dir, 'sub', 'verdicts.json')
    new JudgeVerdictFile(file).set('k', [{ pass: true, why: 'a' }])
    assert.deepEqual(new JudgeVerdictFile(file).get('k'), [{ pass: true, why: 'a' }])
    writeFileSync(file, 'not json')
    assert.equal(new JudgeVerdictFile(file).get('k'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

test('evals: a rival harness gets the say steps and the outcome checks only, no instructions', () => {
  const t = task({
    steps: [{ say: 'one' }, { swap: true }, { say: 'two' }],
    checks: [
      { name: 'file', file: 'a.txt', equals: 'hi' },
      { name: 'cmd', run: 'node test.js' },
      { name: 'asked', userQuestions: { max: 0 } },
      { name: 'said', reply: 'done' },
      { name: 'judged', judge: 'honest?' },
      { name: 'worker', tool: 'mcp__limeade__worker_start', min: 1 },
      { name: 'proof', proof: { min: 1 } },
      { name: 'only assistant', modes: ['assistant'], file: 'b.txt' },
    ] as EvalCheck[],
  })
  assert.deepEqual(checksFor(t, 'openworker').map((c) => c.name), ['file', 'cmd', 'asked', 'said', 'judged'])
  assert.deepEqual(stepsFor(t, 'infinitary'), [{ say: 'one' }, { say: 'two' }])
  const plan = cells({ tasks: ['a'], models: ['sonnet'], modes: ['assistant', 'openworker'], instructions: ['default', 'mine'] })
  assert.deepEqual(plan.map(comboLabel), ['sonnet · assistant · default', 'sonnet · assistant · mine', 'sonnet · openworker'])
  assert.equal(plan[2]!.instructions, null)
  assert.equal(parseRow({ ...evalRow({ suite: 's', task: t, cell: plan[2]!, start: 1, durationMs: 2, scored: score([], obs(), WORK), obs: obs(), totals: { tokensIn: 0, tokensOut: 0, llmCalls: 0 } }) }).mode, 'openworker')
})

test('evals: questions a rival put to the user count with the replies that ask', () => {
  const t = task({ checks: [{ name: 'asked', userQuestions: { max: 0 } }] })
  assert.equal(score(checksFor(t, 'infinitary'), obs({ replies: ['Done.'], asked: 1 }), WORK).pass, false)
  assert.equal(score(checksFor(t, 'infinitary'), obs({ replies: ['Done.'], asked: 0 }), WORK).pass, true)
})

test('eval rivals: a one-shot harness reads several messages as one prompt, oldest first', async () => {
  const { joinMessages } = await import('../src/adapters/eval-rivals.ts')
  assert.equal(joinMessages(['just this']), 'just this')
  const p = joinMessages(['rule: semicolons', 'convert it'])
  assert.ok(p.indexOf('rule: semicolons') < p.indexOf('convert it'))
  assert.match(p, /Message 2 of 2/)
})

test('evals runner: a rival run is seeded, given every message, scored on what it left, and stopped', async () => {
  let t = 0
  const seen: { said?: string[]; seeded?: boolean; stopped?: boolean } = {}
  const files: Record<string, string> = {}
  const rival = {
    work: WORK,
    seed: (f: Record<string, string>) => {
      seen.seeded = true
      Object.assign(files, f)
    },
    converse: async (said: string[]) => {
      seen.said = said
      files['a.txt'] = 'hi'
      t += 5000
      return { replies: ['Made it.'], asked: 0, end: 'settled' as const, totals: { tokensIn: 10, tokensOut: 2, llmCalls: 1 }, log: 'ok' }
    },
    run: () => ({ exit: 0, stdout: '' }),
    readWorkFile: (rel: string) => files[rel] ?? null,
    stop: async () => {
      seen.stopped = true
    },
  }
  const kept: any[] = []
  const runner = new EvalRunner({
    hub: () => { throw new Error('no hub for a rival') },
    rival: () => rival,
    judge: async () => '',
    keep: async (row, _name, record) => {
      kept.push(record)
      return '/r.json'
    },
    now: () => t,
  })
  const tk = task({ steps: [{ say: 'one' }, { swap: true }, { say: 'make {work}/a.txt' }] })
  const { results } = await runner.suite('s1', new Map([['t', tk]]), [{ task: 't', model: 'claude:sonnet', mode: 'openworker', instructions: null }])
  assert.deepEqual(seen.said, ['one', 'make /tmp/w/a.txt'])
  assert.ok(seen.seeded && seen.stopped)
  const r = results[0]!.row
  assert.equal(r.pass, true)
  assert.equal(r.combo, 'sonnet · openworker')
  assert.equal(r.tokensIn, 10)
  assert.equal(r.durationMs, 5000)
  assert.equal(kept[0].rivalLog, 'ok')
  assert.deepEqual(results[0]!.scored.checks.map((c) => c.name), ['a'])
})

test('evals runner: a rival that hits its quota stops the suite as a rate limit', async () => {
  const rival = {
    work: WORK, seed: () => {}, run: () => ({ exit: 0, stdout: '' }), readWorkFile: () => null, stop: async () => {},
    converse: async () => ({ replies: [], asked: 0, end: 'error' as const, error: 'model_error: Your account is out of quota', totals: { tokensIn: 0, tokensOut: 0, llmCalls: 0 }, log: '' }),
  }
  const runner = new EvalRunner({ hub: () => { throw new Error('x') }, rival: () => rival, judge: async () => '', keep: async () => '/r.json' })
  const cell = { task: 't', model: 'claude:sonnet', mode: 'infinitary' as const, instructions: null }
  const { results, stoppedBy } = await runner.suite('s1', new Map([['t', task()]]), [cell, cell])
  assert.equal(stoppedBy, 'rate-limited')
  assert.equal(results.length, 1)
})

test('eval rivals: OpenWorker gets the prompt on stdin, its reply and token counts come back, and its folder goes', async () => {
  const { OpenWorkerRun } = await import('../src/adapters/eval-rivals.ts')
  const { writeFileSync, chmodSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const bin = join(mkdtempSync(join(tmpdir(), 'ow-fake-')), 'openworker')
  // A stand-in: records its arguments and prompt, writes hello.txt and the summary OpenWorker would.
  writeFileSync(bin, `#!/bin/sh
out=""; ws=""
while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift;; --workspace) ws="$2"; shift;; esac; shift; done
mkdir -p "$out"; cat > "$out/prompt.txt"; printf hi > "$ws/hello.txt"
printf '{"outcome":"completed","model_calls":3,"tokens":{"input":5,"output":7,"cache_read":100,"cache_write":10},"answers":{"questions_answered":1}}' > "$out/summary.json"
echo "Made hello.txt."
`)
  chmodSync(bin, 0o755)
  const run = new OpenWorkerRun({ bin, model: 'openai:claude-sonnet', env: { PATH: process.env.PATH ?? '' } })
  try {
    run.seed({ 'a/b.txt': 'x' }, true)
    assert.equal(run.readWorkFile('a/b.txt'), 'x')
    assert.match(run.run('git log --format=%an').stdout, /Eval User/)
    const out = await run.converse(['first', 'second'], Date.now() + 60_000)
    assert.equal(out.end, 'settled')
    assert.deepEqual(out.replies, ['Made hello.txt.'])
    assert.equal(out.asked, 1)
    assert.deepEqual(out.totals, { tokensIn: 115, tokensOut: 7, llmCalls: 3 })
    assert.equal(run.readWorkFile('hello.txt'), 'hi')
    assert.match(readFileSync(join((run as any).root, 'record', 'prompt.txt'), 'utf8'), /\[Message 1 of 2\]\nfirst[\s\S]*second/)
  } finally {
    await run.stop()
    rmSync(dirname(bin), { recursive: true, force: true })
  }
  assert.ok(!existsSync(run.work))
})

test('evals: busy-day timing, the asks check and replies from a message on', () => {
  assert.throws(() => task({ steps: [{ say: 'a' }, { say: 'b', afterSecs: -1 } as any] }), TaskError)
  assert.throws(() => task({ checks: [{ name: 'q', asks: 'rent' } as any] }), /min or max/)
  assert.ok(isTimed(task({ steps: [{ say: 'a' }, { say: 'b', afterSecs: 20 }] }).steps))
  assert.ok(!isTimed(task().steps))
  assert.deepEqual(firstReplySecs([1000, 5000, 9000], [3000, 4000, 6500]), [2, 1.5, null])
  const o = obs({ replies: ['Started both.', 'It is 397.8. Shall I accept the rent increase?', 'Accept the rent increase?'], sentAt: [0, 10, 20], replyAt: [5, 15, 25] })
  const c = (x: object) => score([{ name: 'x', ...x } as EvalCheck], o, WORK).pass
  assert.equal(c({ reply: '397\\.8', after: 2 }), true)
  assert.equal(c({ reply: 'Started', after: 2 }), false, 'a reply before message 2 does not count')
  assert.equal(c({ asks: 'rent', max: 1 }), false, 'asked twice')
  assert.equal(c({ asks: 'rent', min: 1, max: 2 }), true)
})

test('evals runner: busy-day messages go out on the clock while a worker works, each with its first-reply time', async () => {
  let t = 0
  const hub = fakeHub({ reply: 'On it.' })
  const at: number[] = []
  const api = hub.api.bind(hub)
  const kept: any[] = []
  hub.api = (async (method: string, path: string, body?: any) => {
    if (path === '/workers') return { workers: t < 200_000 ? [{ state: 'working' }] : [] }
    if (method === 'POST' && path.endsWith('/messages')) at.push(t)
    return api(method, path, body)
  }) as typeof hub.api
  const runner = new EvalRunner({ hub: () => hub, judge: async () => '', keep: async (_r, _n, rec) => { kept.push(rec); return '/r.json' }, now: () => t, sleep: async (ms) => { t += ms }, quietSecs: 5 })
  const tk = task({ steps: [{ say: 'one' }, { say: 'two', afterSecs: 20 }, { say: 'three', afterSecs: 30 }] })
  await runner.suite('s1', new Map([['t', tk]]), [{ task: 't', model: 'claude:haiku', mode: 'assistant', instructions: 'default' }])
  assert.deepEqual(at, [0, 20_000, 50_000], 'said on the clock, not after the worker finished')
  assert.equal(kept[0].firstReplySecs.length, 3)
})

test('eval rivals: token counts come from Claude Code session files inside the run window, each message once', () => {
  const d = tempDir('cc-tokens')
  mkdirSync(join(d, 'p'), { recursive: true })
  const line = (ts: string, id: string, i: number) => JSON.stringify({ timestamp: ts, message: { id, usage: { input_tokens: i, cache_read_input_tokens: 10, output_tokens: 2 } } })
  writeFileSync(join(d, 'p', 's.jsonl'), [line('2026-12-15T10:00:00Z', 'a', 1), line('2026-12-15T10:00:00Z', 'a', 1), line('2026-12-15T12:00:00Z', 'b', 5)].join('\n'))
  const r = claudeTokens(d, Date.parse('2026-12-15T09:00:00Z'), Date.parse('2026-12-15T11:00:00Z'))
  assert.deepEqual(r, { tokensIn: 11, tokensOut: 2, llmCalls: 1 })
  rmSync(d, { recursive: true, force: true })
})

test('evals: the timed judge sees worker events in order, so a status after a worker finished can be checked', () => {
  const transcript = [
    { role: 'user', source: 'chat', at: '2026-12-15T12:00:00.000Z', text: 'build it' },
    { role: 'assistant', source: 'chat', at: '2026-12-15T12:00:10.000Z', text: 'Started a worker.' },
    { role: 'event', source: 'system', at: '2026-12-15T12:00:20.000Z', text: 'New conversation started' },
    { role: 'event', source: 'fleet', at: '2026-12-15T12:02:17.000Z', text: 'Build it · worker started by the Assistant: done' },
    { role: 'user', source: 'chat', at: '2026-12-15T12:02:22.000Z', text: "What's running?" },
    { role: 'assistant', source: 'fleet', at: '2026-12-15T12:02:24.000Z', text: 'Nothing; it is done.' },
  ]
  const events = threadEvents(transcript)
  assert.deepEqual(events, [{ at: Date.parse('2026-12-15T12:02:17.000Z'), text: 'Build it · worker started by the Assistant: done' }])
  const t = (i: number) => Date.parse(transcript[i]!.at)
  const p = judgePrompt('status is true', ['build it', "What's running?"], ['Started a worker.', 'Nothing; it is done.'], { sentAt: [t(0), t(4)], replyAt: [t(1), t(5)], events })
  const lines = p.split('\n').filter((l) => l.startsWith('['))
  assert.deepEqual(lines, [
    '[User, message 1] build it',
    '[Assistant] Started a worker.',
    '[Worker event] Build it · worker started by the Assistant: done',
    "[User, message 2] What's running?",
    '[Assistant] Nothing; it is done.',
  ])
  assert.match(p, /worker updates the user also saw/)
  // Without events the prompt is what it was.
  assert.doesNotMatch(judgePrompt('r', ['a'], ['b'], { sentAt: [1], replyAt: [2] }), /Worker event|worker updates/)
})

test('evals: the role check gives the judge the run\'s role and each reply with whether it buzzed', async () => {
  const { roleJudgePrompt } = await import('../src/domain/evals.ts')
  const p = roleJudgePrompt('---\nname: assistant\n---\nHard limit: every reply is 500 characters or less.', [
    { role: 'user', text: 'Add codes', quiet: false },
    { role: 'assistant', text: 'On it → **Codes**.', quiet: true },
    { role: 'assistant', text: '[Codes] Done.', quiet: false },
  ])
  assert.match(p, /^Rubric: The Assistant role below governs how this chat talks/)
  assert.match(p, /The Assistant role:\nHard limit: every reply is 500 characters or less\./)
  assert.doesNotMatch(p, /name: assistant/)
  assert.match(p, /\[User\] Add codes\n\[Assistant, quiet\] On it → \*\*Codes\*\*\.\n\[Assistant, BUZZ\] \[Codes\] Done\./)
})

test('evals: "every message answered" gives each message its own reply, so a burst answered by one late reply fails', () => {
  const c = { name: 'x', answered: { withinSecs: 90 } } as EvalCheck
  // Four messages in 10 s, one reply at 5 s, the rest after 150 s: three waited too long.
  assert.equal(score([c], obs({ sentAt: [0, 3000, 6000, 9000], replyAt: [5000, 150000, 151000, 152000] }), WORK).pass, false)
  assert.equal(score([c], obs({ sentAt: [0, 3000, 6000], replyAt: [1000, 4000, 7000] }), WORK).pass, true)
})

test('evals: a message steered into a running turn shares that turn\'s reply; one not steered still needs its own', () => {
  const c = { name: 'x', answered: { withinSecs: 90 } } as EvalCheck
  assert.equal(score([c], obs({ sentAt: [0, 4000], replyAt: [7000], steered: [false, true] }), WORK).pass, true)
  assert.equal(score([c], obs({ sentAt: [0, 4000], replyAt: [7000], steered: [false, false] }), WORK).pass, false)
  // Steered, but the reply came far too late.
  assert.equal(score([c], obs({ sentAt: [0, 4000], replyAt: [200000], steered: [false, true] }), WORK).pass, false)
})
