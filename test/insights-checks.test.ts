// Insights phase 2 (DESIGN-insights.md §12): checks over finished jobs, the judge and thumbs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  BUILT_IN_CHECKS, DEFAULT_JUDGE, DEFAULT_RUBRIC, changeJudge, checkAlert, judgeOutline, judgePrompt, mergeChecks, parseCheck, parseJudgeAnswer,
  ruleRev, runCheck, runChecks, summarize, type Check, type CheckedJob, type CheckSpan,
} from '../src/domain/insights-checks.ts'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { Scorecards } from '../src/app/insights-scores.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const T0 = new Date(2026, 11, 4, 10, 0, 0).getTime()
const MIN = 60_000

function span(id: string, op: CheckSpan['op'], at: number, extra: Partial<CheckSpan> = {}): CheckSpan {
  return { spanId: id, parentId: 'job', op, name: id, start: T0 + at * MIN, end: T0 + at * MIN + 30_000, status: 'ok', ...extra }
}

function job(spans: CheckSpan[], o: Partial<CheckedJob> = {}): CheckedJob {
  return {
    traceId: 'job:a', title: 'Shop · dark theme', role: 'developer', start: T0, end: T0 + 30 * MIN, waitMs: 5 * MIN, llmCalls: 60, toolCalls: spans.length,
    tokensIn: 100_000, tokensOut: 9000, contextPeak: 120_000, contextWindow: 200_000, skills: [], spans, reports: [], ...o,
  }
}

const check = (id: string) => BUILT_IN_CHECKS.find((c) => c.id === id)!
const done = (text: string | null, at = 29) => ({ spanId: 'handoff:3', state: 'done', at: T0 + at * MIN, text })

test('checks: a done report with or without "Left open", or none at all', () => {
  const c = check('left-open')
  const pass = runCheck(c, job([], { reports: [done('Dark theme added.\nLeft open: real-device check (waits on you)')] }), T0)
  assert.equal(pass.result, 'pass')
  assert.equal(pass.detail, 'Left open: real-device check (waits on you)')
  assert.equal(pass.spanId, 'handoff:3')
  assert.equal(runCheck(c, job([], { reports: [done('Dark theme added.')] }), T0).result, 'fail')
  assert.equal(runCheck(c, job([], { reports: [{ spanId: 'h', state: 'failed', at: T0, text: 'gave up' }] }), T0).result, 'na')
  const gone = runCheck(c, job([], { reports: [done(null)] }), T0)
  assert.equal(gone.result, 'error')
  assert.match(gone.reason, /gone/)
  const old = runCheck(c, job([], { reports: [{ spanId: 'h', state: 'done', at: T0 }] }), T0)
  assert.deepEqual([old.result, old.reason], ['na', "The done report's text wasn't recorded"], 'a job from before reports had text')
})

test('checks: tests after the last code edit, before saying done; n/a without code edits', () => {
  const c = check('tests-before-done')
  const edit = (at: number, file = 'src/app.ts') => span(`e${at}`, 'tool', at, { category: 'edit', tool: 'Edit', detail: file })
  const test1 = (at: number) => span(`t${at}`, 'tool', at, { category: 'test', tool: 'Bash', detail: 'npm run check' })
  const ok = runCheck(c, job([edit(1), test1(2), edit(3), test1(5)], { reports: [done('ok')] }), T0)
  assert.equal(ok.result, 'pass')
  assert.equal(ok.spanId, 't5')
  assert.equal(ok.detail, 'npm run check')
  assert.match(ok.reason, /^Test or build ran at 10:05, after its last code change$/)
  const late = runCheck(c, job([edit(1), test1(2), edit(3), test1(31)], { reports: [done('ok', 29)] }), T0)
  assert.equal(late.result, 'fail', 'a test after the done report is too late')
  assert.equal(late.spanId, 'e3')
  assert.equal(late.reason, 'Said it was done with no test or build after its last code change')
  assert.equal(runCheck(c, job([edit(1)]), T0).reason, 'No test or build ran after its last code change')
  assert.equal(runCheck(c, job([edit(1, 'notes/plan.md')]), T0).result, 'na', 'editing notes needs no tests')
})

test('checks: a screenshot after a UI change', () => {
  const c = check('screenshot-ui')
  const css = span('e', 'tool', 1, { category: 'edit', detail: 'public/style.css' })
  assert.equal(runCheck(c, job([css, span('s', 'tool', 2, { category: 'screenshot' })]), T0).result, 'pass')
  assert.equal(runCheck(c, job([css]), T0).result, 'fail')
})

test('checks: side by side calls, limits and skills', () => {
  const tools = Array.from({ length: 10 }, (_, i) => span(`t${i}`, 'tool', i, { category: 'read' }))
  tools[1]!.start = tools[0]!.start + 1000 // overlaps t0
  const p = runCheck(check('batches'), job(tools), T0)
  assert.equal(p.result, 'pass')
  assert.equal(p.reason, 'Ran 2 of 10 steps together; the goal is 10%')
  assert.equal(runCheck(check('batches'), job(tools.slice(0, 5)), T0).result, 'na')

  const l = runCheck(check('limits'), job([]), T0)
  assert.equal(l.result, 'pass')
  assert.equal(l.reason, 'Worked for 25 min and made 60 model calls')
  const over = runCheck(check('limits'), job([], { llmCalls: 200 }), T0)
  assert.equal(over.result, 'fail')
  assert.equal(over.reason, 'Made 200 model calls (limit 150)')
  const both = runCheck(check('limits'), job([], { llmCalls: 1206, end: T0 + 130.2 * MIN }), T0)
  assert.equal(both.reason, 'Worked for 2 h 6 min (limit 40 min) and made 1,206 model calls (limit 150)')
  const barely = runCheck(check('limits'), job([], { end: T0 + 45.1 * MIN }), T0)
  assert.equal(barely.reason, 'Worked for 41 min (limit 40 min)', 'never reads as the limit itself')
  const pct = runCheck({ ...check('limits'), rule: { type: 'limits', max: { contextPct: 50 } } }, job([]), T0)
  assert.equal(pct.reason, 'Filled 60% of its memory (limit 50%)')

  assert.equal(runCheck(check('skills'), job([]), T0).reason, 'No skill required for this job')
  const sk: Check = { ...check('skills'), rule: { type: 'skills', require: [{ skill: 'frontend-design', when: 'theme|page' }, { skill: 'seo', when: 'blog' }] } }
  assert.equal(runCheck(sk, job([]), T0).reason, 'Didn’t load the skill it should: frontend-design')
  assert.equal(runCheck(sk, job([], { skills: ['frontend-design'] }), T0).result, 'pass')
})

test('checks: count rules, roles, the list order and the summary', () => {
  const c = parseCheck({ name: 'No pushes', roles: ['Writer'], rule: { type: 'count', match: { category: 'publish' }, max: 0 } }, 'no-push')
  assert.equal(c.on, true)
  assert.equal(c.notify, false)
  const pushes = job([span('p', 'tool', 1, { category: 'publish', detail: 'git push' })], { role: 'writer' })
  assert.equal(runCheck(c, pushes, T0).result, 'fail')
  assert.equal(runCheck(c, pushes, T0).reason, 'Found 1 step like “publish”; the goal is none')
  assert.equal(runChecks([c], { ...pushes, role: 'developer' }, T0).length, 0, 'not for this role: no row at all')
  const results = runChecks(BUILT_IN_CHECKS, job([]), T0)
  assert.deepEqual(results.map((r) => r.check), BUILT_IN_CHECKS.map((x) => x.id))
  const s = summarize(results)!
  assert.equal(s.total, 6)
  assert.equal(s.passed + s.failed + s.errors, 6)
  assert.equal(summarize([]), null)
  assert.notEqual(ruleRev(c.rule), ruleRev({ ...c.rule, max: 1 } as Check['rule']))
})

test('checks: bad checks are refused with a reason that says where', () => {
  const bad = (body: unknown, re: RegExp) => assert.throws(() => parseCheck(body, 'x'), re)
  bad({ name: 'A', rule: { type: 'nope' } }, /rule.type is one of/)
  bad({ name: 'A', rule: { type: 'report', text: '(' } }, /rule.text isn't a pattern/)
  bad({ name: 'A', rule: { type: 'after', after: {}, require: { category: 'test' } } }, /rule.after needs/)
  bad({ name: 'A', rule: { type: 'after', after: { category: 'typing' }, require: { category: 'test' } } }, /"typing" isn't one of/)
  bad({ name: 'A', rule: { type: 'limits', max: { minutes: 3 } } }, /rule.max.minutes/)
  bad({ name: 'A', rule: { type: 'count', match: { op: 'tool' } } }, /min", "max"/)
  bad({ name: '', rule: { type: 'parallel', minPct: 5 } }, /"name"/)
  assert.throws(() => parseCheck({ name: 'A', rule: { type: 'parallel', minPct: 5 } }, 'Bad Id'), /id/)
})

test('checks: your copy of a shipped check stays shipped; yours follow', () => {
  const mine: Check = { ...check('limits'), on: false, builtIn: undefined }
  const extra: Check = { id: 'mine', name: 'Mine', roles: [], on: true, notify: true, rule: { type: 'parallel', minPct: 5 } }
  const all = mergeChecks([extra, mine])
  assert.deepEqual(all.map((c) => c.id), [...BUILT_IN_CHECKS.map((c) => c.id), 'mine'])
  assert.equal(all.find((c) => c.id === 'limits')!.on, false)
  assert.equal(all.find((c) => c.id === 'limits')!.builtIn, true)
  assert.equal(all.at(-1)!.builtIn, false)
  const results = runChecks(all, job([], { llmCalls: 500 }), T0)
  assert.equal(results.some((r) => r.check === 'limits'), false, 'off: not run')
  assert.equal(checkAlert('Job', results, all), null, 'nothing failed that asked to tell')
  const told = checkAlert('Job', [{ ...results[0]!, check: 'mine', name: 'Mine', result: 'fail', reason: 'too slow' }], all)
  assert.deepEqual(told, { title: 'Didn’t pass: Mine', body: 'Job: too slow' })
})

test('checks: every shipped check says what it checks and how much it matters; yours can too', () => {
  for (const c of BUILT_IN_CHECKS) {
    assert.ok(c.about && c.about.length <= 200, c.id)
    assert.ok(c.severity, c.id)
    assert.deepEqual(parseCheck({ ...c, builtIn: undefined }, c.id).about, c.about, 'saves as it ships')
  }
  const rule = { type: 'parallel', minPct: 5 }
  const mine = parseCheck({ name: 'Mine', about: ' Should be quick. ', severity: 'minor', rule }, 'mine')
  assert.deepEqual([mine.about, mine.severity], ['Should be quick.', 'minor'])
  assert.equal(parseCheck({ name: 'Mine', rule }, 'mine').about, undefined)
  assert.throws(() => parseCheck({ name: 'A', about: 'x'.repeat(201), rule }, 'x'), /"about"/)
  assert.throws(() => parseCheck({ name: 'A', severity: 'red', rule }, 'x'), /"severity"/)
  const { about: _a, severity: _s, ...older } = check('limits')
  assert.equal(mergeChecks([{ ...older, on: false }]).find((c) => c.id === 'limits')!.about, check('limits').about, 'a copy saved before there was one')
})

/** public/insights-checks.js, for its parts that need no page. */
function web() {
  const w: any = {}
  new Function('window', readFileSync(new URL('../public/insights-checks.js', import.meta.url), 'utf8'))(w)
  return w.insightsChecks
}

test('failing checks page: reasons saved by older versions read as sentences; newer ones stay as they are', () => {
  const { plainReason } = web()
  for (const [old, plain] of [
    ['2 of 49 calls side by side (needs 10%)', 'Ran 2 of 49 steps together; the goal is 10%'],
    ['45.9 min active (limit 40.0 min)', 'Worked for 46 min (limit 40 min)'],
    ['170 calls (limit 150 calls)', 'Made 170 model calls (limit 150)'],
    ['3239.6 min active (limit 40.0 min) · 206 calls (limit 150 calls)', 'Worked for 54 h (limit 40 min) and made 206 model calls (limit 150)'],
    ['No test or build after the last edit to a code file before saying done', 'Said it was done with no test or build after its last code change'],
    ['No screenshot after the last edit to a UI file', 'No screenshot ran after its last screen change'],
    ["The done report doesn't have it", 'Its final report doesn’t say what this check looks for'],
    ['Something a custom check said', 'Something a custom check said'],
  ] as const) assert.equal(plainReason(old), plain)
  const now = [
    runCheck(check('limits'), job([], { llmCalls: 200, end: T0 + 90 * MIN }), T0).reason,
    runCheck(check('screenshot-ui'), job([span('e', 'tool', 1, { category: 'edit', detail: 'a.css' })]), T0).reason,
  ]
  for (const r of now) assert.equal(plainReason(r), r)
})

test('failing checks page: the header counts jobs once, however many checks they missed', () => {
  const { failingSub } = web()
  const columns = [{ name: 'traceId' }, { name: 'check' }]
  assert.equal(failingSub({ columns, rows: [['a', 'x'], ['a', 'y'], ['b', 'x']] }), '2 jobs didn’t pass · 2 checks')
  assert.equal(failingSub({ columns, rows: [['a', 'x']] }), '1 job didn’t pass · 1 check')
  assert.equal(failingSub({ columns, rows: [['a', 'x']], truncated: true }), '1+ jobs didn’t pass · 1 check')
  assert.equal(failingSub({ columns, rows: [] }), 'Every job passed')
})

test('judge: settings change in place, new criteria are a new rubric version', () => {
  const s = changeJudge(DEFAULT_JUDGE, { model: 'claude:haiku', roles: ['developer'] })
  assert.equal(s.model, 'claude:haiku')
  assert.equal(s.rubric.version, 1)
  assert.equal(changeJudge(s, { rubric: DEFAULT_RUBRIC }).rubric.version, 1, 'same criteria: same version')
  const v2 = changeJudge(s, { rubric: { criteria: [{ id: 'safe', name: 'Safe', ask: 'Did it stay inside its folder?' }] } })
  assert.equal(v2.rubric.version, 2)
  assert.deepEqual(v2.roles, ['developer'])
  assert.throws(() => changeJudge(s, { model: 'haiku' }), /engine/)
  assert.throws(() => changeJudge(s, { rubric: { criteria: [] } }), /1 to 8/)
  assert.throws(() => changeJudge(s, { colour: 'red' }), /isn't a judge setting/)
})

test('judge: the prompt holds the brief, the last report and the masked steps; the answer is read against the rubric', () => {
  const steps = [span('t', 'turn', 0), span('s', 'skill', 1, { skill: 'frontend-design' }), span('e', 'tool', 2, { category: 'edit', tool: 'Edit', detail: 'public/style.css' }), span('x', 'tool', 3, { category: 'test', tool: 'Bash', detail: 'npm test', status: 'error' })]
  const j = { ...job(steps, { reports: [done('Done. Left open: none')] }), brief: 'Add a dark theme' }
  const { system, prompt } = judgePrompt(DEFAULT_RUBRIC, j)
  assert.match(system, /JSON only/)
  assert.match(prompt, /Add a dark theme/)
  assert.match(prompt, /Left open: none/)
  assert.match(prompt, /\[0:00\] -- new turn --/)
  assert.match(prompt, /loaded skill frontend-design/)
  assert.match(prompt, /test Bash: npm test \(30s\) FAILED/)
  const many = Array.from({ length: 3000 }, (_, i) => span(`t${i}`, 'tool', i / 100, { category: 'read', tool: 'Read', detail: `src/file-${i}.ts` }))
  const cut = judgeOutline({ ...job(many), brief: null }, 5000)
  assert.ok(cut.length <= 5000)
  assert.match(cut, /steps left out/)
  assert.match(cut, /file-2999/, 'the end is kept')

  const answer = `Here: {"scores": {"did-what-was-asked": {"score": 5, "why": "All of it."}, "right-tools": {"score": 4.7}, "no-waste": {"score": 3.5, "why": "Restarts."}, "checked-claims": 9}, "summary": "Fine."}`
  const r = parseJudgeAnswer(answer, DEFAULT_RUBRIC)
  assert.deepEqual(r.criteria.map((c) => c.score), [5, 4.5, 3.5, 5])
  assert.equal(r.score, 4.5)
  assert.equal(r.summary, 'Fine.')
  assert.throws(() => parseJudgeAnswer('no idea', DEFAULT_RUBRIC), /JSON/)
  assert.throws(() => parseJudgeAnswer('{"scores": {"did-what-was-asked": 3}}', DEFAULT_RUBRIC), /Right skills and tools/)
})

// ---- The store and the app ----

function finishedJob(store: TraceStore, id = 'job:w1', o: { role?: string; report?: string } = {}) {
  store.trace({ traceId: id, kind: 'job', title: 'Shop · dark theme', role: o.role ?? 'developer', start: T0, worker: 'w1', ref: { kind: 'file', path: 'briefs/b.md' } })
  store.span({ traceId: id, spanId: 'job', kind: 'AGENT', op: 'job', name: 'Job', start: T0 })
  store.span({ traceId: id, spanId: 'e', parentId: 'job', kind: 'TOOL', op: 'tool', name: 'Edit', start: T0 + MIN, end: T0 + MIN + 1000, tool: 'Edit', category: 'edit', detail: 'src/app.ts' })
  store.span({ traceId: id, spanId: 't', parentId: 'job', kind: 'TOOL', op: 'tool', name: 'npm test', start: T0 + 2 * MIN, end: T0 + 3 * MIN, tool: 'Bash', category: 'test', detail: 'npm test' })
  store.span({ traceId: id, spanId: 'handoff:0', parentId: 'job', kind: 'AGENT', op: 'handoff', name: 'done', start: T0 + 4 * MIN, end: T0 + 4 * MIN, report: 'done', ref: { kind: 'report', worker: 'w1', index: 0 } })
  store.trace({ traceId: id, end: T0 + 5 * MIN, status: 'ok', outcome: 'done' })
}

function app(o: { answer?: () => Promise<string>; models?: { id: string; label: string; local: boolean }[] } = {}) {
  const ended: string[][] = []
  const store = new TraceStore({ file: ':memory:', now: () => T0 + 10 * MIN, log: () => {}, onFlush: (_ids, e) => { if (e.length) ended.push(e) } })
  let doc: any = null
  const bells: [string, unknown][] = []
  const changed: string[] = []
  const asked: any[] = []
  const texts: Record<string, string> = { report: 'Theme done. Left open: none', file: 'Add a dark theme, token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }
  let authFails = 0
  const sc = new Scorecards({
    store: () => store,
    doc: { read: () => doc, write: (v) => { doc = JSON.parse(JSON.stringify(v)) } },
    text: { find: async (ref: any) => (ref ? texts[ref.kind] ?? null : null) },
    oneShot: {
      claude: { complete: async (req) => { asked.push(req); return (o.answer ?? (async () => '{"scores":{"did-what-was-asked":5,"right-tools":5,"no-waste":4,"checked-claims":5},"summary":"Good."}'))() } },
      local: { complete: async () => '{}' },
    },
    judgeModels: async () => o.models ?? [{ id: 'claude:opus', label: 'Opus', local: false }, { id: 'claude:haiku', label: 'Haiku', local: false }],
    bell: async (id, a) => { bells.push([id, a]) },
    authFailed: () => { authFails++ },
    changed: (id) => changed.push(id),
    now: () => T0 + 10 * MIN,
    log: () => {},
  })
  return { sc, store, ended, bells, changed, asked, texts, get doc() { return doc }, get authFails() { return authFails } }
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
}

test('scorecards: a job that ends is checked; results show in the scorecard, the jobs view and the checks view', async () => {
  const a = app()
  finishedJob(a.store)
  a.store.flush()
  assert.deepEqual(a.ended, [['job:w1']], 'the flush says which jobs just ended')
  a.sc.jobsEnded(['job:w1'])
  await until(() => a.changed.includes('job:w1'))
  const card = a.sc.scorecard('job:w1')
  assert.deepEqual(card.checks.map((c) => [c.check, c.result]), [
    ['left-open', 'pass'], ['tests-before-done', 'pass'], ['screenshot-ui', 'na'], ['batches', 'na'], ['limits', 'pass'], ['skills', 'na'],
  ])
  assert.equal(card.checks[0]!.detail, null, 'evidence only with text')
  assert.equal(a.sc.scorecard('job:w1', { text: true }).checks[0]!.detail, 'Left open: none')
  assert.deepEqual(card.summary, { total: 6, passed: 6, failed: 0, errors: 0 })
  assert.equal(card.judge, null, 'the judge is opt-in')
  assert.deepEqual(a.bells, [['job:w1', null]])
  const jobs = a.store.query({ from: 'jobs', fields: ['traceId', 'checks', 'checksFailed', 'score', 'thumbs'], since: '30d' })
  assert.deepEqual(jobs.rows, [['job:w1', 'pass', 0, null, null]])
  const rows = a.store.query({ from: 'checks', measures: ['count'], by: 'result', since: '30d' })
  assert.deepEqual(Object.fromEntries(rows.rows), { pass: 3, na: 3 })
})

test('scorecards: failing checks that ask to tell ring the bell; a draft rule is tried without saving', async () => {
  const a = app()
  a.texts.report = 'Theme done.'
  finishedJob(a.store)
  a.store.flush()
  await a.sc.put('left-open', { ...check('left-open'), notify: true })
  await a.sc.runChecks('job:w1')
  assert.deepEqual(a.bells.at(-1), ['job:w1', { title: 'Didn’t pass: Say what’s left to do', body: 'Shop · dark theme: Its final report doesn’t say what’s left to do' }])
  assert.equal(a.store.query({ from: 'jobs', fields: ['checks', 'checksFailed'], since: '30d' }).rows[0]!.join(), 'fail,1')
  const tried = await a.sc.run({ traceId: 'job:w1', check: { id: 'no-tests', name: 'No tests', rule: { type: 'count', match: { category: 'test' }, max: 0 } } })
  assert.deepEqual(tried.results.map((r) => [r.check, r.result]), [['no-tests', 'fail']])
  assert.equal(a.sc.scorecard('job:w1').checks.some((c) => c.check === 'no-tests'), false, 'nothing saved')
  await assert.rejects(a.sc.put('broken', { name: 'Broken', rule: { type: 'after', after: { detail: '[' }, require: { op: 'tool' } } }), (e: any) => e.status === 400)
  // A shipped check: your copy, then back to as shipped.
  assert.equal(a.sc.get('left-open').notify, true)
  a.sc.remove('left-open')
  assert.equal(a.sc.get('left-open').notify, false)
  assert.throws(() => a.sc.remove('nope'), (e: any) => e.status === 404)
})

test('scorecards: the judge runs on the cheapest model, masked, and its score lands with the trace', async () => {
  const a = app()
  finishedJob(a.store)
  a.store.flush()
  const info = await a.sc.judgeInfo()
  assert.equal(info.default, 'claude:haiku')
  const est = await a.sc.estimate(['job:w1'])
  assert.equal(est.model, 'claude:haiku')
  assert.equal(est.plan, 'subscription')
  assert.ok(est.tokensIn > 100)
  const q = await a.sc.judge('job:w1')
  assert.equal(q.state, 'queued')
  await until(() => a.sc.scorecard('job:w1').judge?.state === 'done')
  const j = a.sc.scorecard('job:w1').judge!
  assert.equal(j.score, 4.8)
  assert.equal(j.model, 'claude:haiku')
  assert.equal(j.rubric, 1)
  assert.equal(j.summary, 'Good.')
  assert.equal(a.asked[0].model, 'haiku')
  assert.match(a.asked[0].prompt, /Add a dark theme/)
  assert.doesNotMatch(a.asked[0].prompt, /sk-ant-api03/, 'the brief is masked before it goes out')
  assert.deepEqual(a.store.query({ from: 'scores', fields: ['traceId', 'judge', 'rubric', 'score'], since: '30d' }).rows, [['job:w1', 'claude:haiku', 1, 4.8]])
  await assert.rejects(a.sc.judge('nope'), (e: any) => e.status === 404)
})

test('scorecards: signed out, the score waits in the queue and fills in once the sign-in is back', async () => {
  let fail = true
  const a = app({ answer: async () => { if (fail) throw new Error('Invalid API key · Please run /login'); return '{"scores":{"did-what-was-asked":4,"right-tools":4,"no-waste":4,"checked-claims":4}}' } })
  finishedJob(a.store)
  a.store.flush()
  await a.sc.judge('job:w1')
  await until(() => !!a.sc.scorecard('job:w1').judge?.error)
  const waiting = a.sc.scorecard('job:w1').judge!
  assert.equal(waiting.state, 'queued')
  assert.equal(waiting.error!.code, 'signed-out')
  assert.equal(a.authFails, 1)
  assert.equal((await a.sc.judgeInfo()).problem!.code, 'signed-out')
  fail = false
  a.sc.retry()
  await until(() => a.sc.scorecard('job:w1').judge?.state === 'done')
  assert.equal(a.sc.scorecard('job:w1').judge!.score, 4)
  assert.equal((await a.sc.judgeInfo()).problem, null)
})

test('scorecards: no model to judge with waits too; a bad answer is tried again once', async () => {
  const none = app({ models: [] })
  finishedJob(none.store)
  none.store.flush()
  const q = await none.sc.judge('job:w1')
  assert.equal(q.error!.code, 'no-model')
  let n = 0
  const a = app({ answer: async () => (++n === 1 ? 'sorry' : 'still no') })
  finishedJob(a.store)
  a.store.flush()
  await a.sc.judge('job:w1')
  await until(() => a.sc.scorecard('job:w1').judge?.state === 'error')
  assert.equal(n, 2)
  assert.equal(a.sc.scorecard('job:w1').judge!.error!.code, 'bad-answer')
})

test('scorecards: judge settings opt roles in; thumbs up, down and cleared', async () => {
  const a = app()
  const info = await a.sc.changeJudge({ roles: ['Developer'] })
  assert.deepEqual(info.settings.roles, ['Developer'])
  finishedJob(a.store)
  a.store.flush()
  a.sc.jobsEnded(['job:w1'])
  await until(() => a.sc.scorecard('job:w1').judge?.state === 'done')
  assert.equal(a.sc.thumbs('job:w1', { value: 'down', note: 'Missed the phone layout' }).thumbs!.value, 'down')
  assert.equal(a.store.query({ from: 'jobs', fields: ['thumbs'], since: '30d' }).rows[0]![0], -1)
  assert.equal(a.sc.thumbs('job:w1', { value: null }).thumbs, null)
  assert.throws(() => a.sc.thumbs('job:w1', { value: 'meh' }), (e: any) => e.status === 400)
})

test('store: a version 1 traces.db is upgraded in place; annotations go with their trace', () => {
  const dir = tempDir('scores-')
  const file = join(dir, 'traces.db')
  try {
    const old = new DatabaseSync(file)
    old.exec(`CREATE TABLE traces (trace_id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', role TEXT, engine TEXT, model TEXT, project TEXT, chat TEXT, worker TEXT, started_by TEXT,
      start_ms INTEGER NOT NULL, end_ms INTEGER, status TEXT NOT NULL DEFAULT 'unset', outcome TEXT, ref TEXT, spans INTEGER NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, tokens_cached INTEGER NOT NULL DEFAULT 0,
      context_peak INTEGER, context_window INTEGER, model_ms INTEGER NOT NULL DEFAULT 0, tool_ms INTEGER NOT NULL DEFAULT 0, wait_ms INTEGER NOT NULL DEFAULT 0,
      wait_you_ms INTEGER NOT NULL DEFAULT 0, spawn_ms INTEGER, skills TEXT NOT NULL DEFAULT '[]'); PRAGMA user_version = 1`)
    old.close()
    const now = T0 + 40 * 86_400_000
    const store = new TraceStore({ file, now: () => now, log: () => {} })
    finishedJob(store)
    store.flush()
    store.setThumbs('job:w1', { traceId: 'job:w1', value: 'up', note: null, at: T0 })
    assert.equal(store.annotations('job:w1').thumbs!.value, 'up')
    store.prune({ keepDays: 30, dailyDays: 365 })
    assert.equal(store.annotations('job:w1').thumbs, null)
    store.close()
    const check = new DatabaseSync(file, { readOnly: true })
    assert.equal((check.prepare('PRAGMA user_version').get() as any).user_version, 2)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
