// Insights trace core: totals, queries, the SQLite store, retention, the Record traces switch and the read API.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { Insights } from '../src/app/insights.ts'
import { Conversations } from '../src/app/conversations.ts'
import { createHub } from '../src/adapters/http.ts'
import { QueryError, percentile, planQuery, traceSettings, traceTotals, type TotalsSpan } from '../src/domain/traces.ts'
import { loadInsightsFixture } from './fixtures/load-insights.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const NOW = new Date(2026, 11, 4, 18, 0, 0).getTime()
const MIN = 60_000

function tempStore(o: { now?: number; onFlush?: (ids: string[]) => void } = {}) {
  const dir = tempDir('traces-')
  const store = new TraceStore({ file: join(dir, 'traces.db'), now: () => o.now ?? NOW, log: () => {}, onFlush: o.onFlush })
  return { store, dir, done: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function memSettings(init: Record<string, string> = {}) {
  let data = { ...init }
  return { get: () => data, set: async (k: string, v: string) => { data = { ...data, [k]: v } } }
}

// ---- domain ----

test("a trace's totals leave out the brief inside its spawn and count waits on you apart", () => {
  const s = (o: Partial<TotalsSpan> & Pick<TotalsSpan, 'spanId' | 'op' | 'start'>): TotalsSpan => ({ parentId: null, end: null, ...o })
  const t = traceTotals([
    s({ spanId: 'job', op: 'job', start: 0, end: 100_000 }),
    s({ spanId: 'spawn', parentId: 'job', op: 'spawn', start: 0, end: 30_000 }),
    s({ spanId: 'brief', parentId: 'spawn', op: 'llm', start: 0, end: 25_000, tokensOut: 4000 }),
    s({ spanId: 'turn', parentId: 'job', op: 'turn', start: 30_000, end: 100_000 }),
    s({ spanId: 'l1', parentId: 'turn', op: 'llm', start: 30_000, end: 40_000, tokensIn: 50_000, tokensOut: 300, tokensCached: 45_000, contextUsed: 50_000, contextWindow: 200_000 }),
    s({ spanId: 'sk', parentId: 'turn', op: 'skill', start: 40_000, end: 40_100, skill: 'run' }),
    s({ spanId: 't1', parentId: 'turn', op: 'tool', start: 40_100, end: 60_000 }),
    s({ spanId: 'w', parentId: 'job', op: 'wait', start: 60_000, end: 80_000, waitingOn: 'you' }),
    s({ spanId: 'w2', parentId: 'job', op: 'wait', start: 80_000, end: 85_000, waitingOn: 'ci' }),
    s({ spanId: 'l2', parentId: 'turn', op: 'llm', start: 90_000, end: null, contextUsed: 52_000 }),
    s({ spanId: 'sk2', parentId: 'turn', op: 'skill', start: 95_000, end: 95_100, skill: 'run' }),
  ])
  assert.equal(t.spawnMs, 30_000)
  assert.equal(t.llmCalls, 2) // the brief is the Assistant's, not the worker's
  assert.equal(t.modelMs, 10_000) // a running call counts nothing yet
  assert.equal(t.tokensOut, 300)
  assert.equal(t.toolCalls, 1)
  assert.equal(t.toolMs, 19_900)
  assert.equal(t.waitMs, 25_000)
  assert.equal(t.waitYouMs, 20_000)
  assert.equal(t.contextPeak, 52_000)
  assert.equal(t.contextWindow, 200_000)
  assert.deepEqual(t.skills, ['run'])
})

test('queries are checked against the views and say what is allowed', () => {
  const bad = (q: unknown, re: RegExp) => assert.throws(() => planQuery(q, NOW), (e: Error) => e instanceof QueryError && re.test(e.message))
  bad({ from: 'secrets' }, /"from" must be one of: jobs, turns/)
  bad({ from: 'jobs', measures: ['p50:title'] }, /measure field "title" isn't in jobs/)
  bad({ from: 'jobs', measures: ['median:durationMs'] }, /count or <sum/)
  bad({ from: 'jobs', by: 'role' }, /"by" needs "measures"/)
  bad({ from: 'jobs', measures: ['count'], by: 'tool' }, /"by" "tool" isn't in jobs/)
  bad({ from: 'spans', fields: ['detail'] }, /field "detail" isn't in spans/) // masked commands aren't queryable
  bad({ from: 'jobs', where: { 'role; DROP TABLE traces': 'x' } }, /where field/)
  bad({ from: 'jobs', limit: 501 }, /"limit" is 1 to 500/)
  bad({ from: 'jobs', since: 'last week' }, /"since"/)
  bad({ from: 'jobs', measures: ['count'], order: { field: 'role', dir: 'desc' } }, /order field/)
  const p = planQuery({ from: 'jobs', measures: ['count', 'p90:durationMs'], by: 'day', since: '30d' }, NOW)
  assert.deepEqual(p.order, { field: 'day', dir: 'asc' })
  assert.equal(p.since, NOW - 30 * 86_400_000)
  assert.equal(planQuery({ from: 'jobs', since: '2000d' }, NOW).since, NOW - 400 * 86_400_000)
})

test('percentiles are nearest-rank and settings fall back to defaults', () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9)
  assert.equal(percentile([], 50), null)
  assert.deepEqual(traceSettings({}), { recording: true, keepDays: 30, dailyDays: 365 })
  assert.deepEqual(traceSettings({ traces: 'off', tracesKeepDays: '7', tracesDailyDays: '9999' }), { recording: false, keepDays: 7, dailyDays: 365 })
})

// ---- store ----

test('spans may land before their trace, and later writes change only what they name', () => {
  const flushed: string[][] = []
  const { store, done } = tempStore({ onFlush: (ids) => flushed.push(ids) })
  try {
    store.span({ traceId: 'job:a', spanId: 'job', parentId: null, kind: 'AGENT', op: 'job', name: 'Fix it', start: NOW - 10 * MIN })
    store.span({ traceId: 'job:a', spanId: 'l1', parentId: 'job', kind: 'LLM', op: 'llm', name: 'Model call', start: NOW - 9 * MIN })
    store.span({ traceId: 'job:a', spanId: 'nope', kind: 'LLM' }) // first write without op/name/start: dropped
    store.flush()
    let t = store.traceDetail('job:a')!
    assert.equal(t.trace.kind, 'job') // a bare trace from its spans
    assert.equal(t.spans.length, 2)
    store.span({ traceId: 'job:a', spanId: 'l1', end: NOW - 8 * MIN, tokensOut: 500, status: 'ok' })
    store.trace({ traceId: 'job:a', kind: 'job', title: 'Fix it', role: 'developer', engine: 'claude', model: 'opus', start: NOW - 10 * MIN, end: NOW - 7 * MIN })
    store.span({ traceId: 'job:a', spanId: 't1', parentId: 'job', kind: 'TOOL', op: 'tool', name: 'npm check', start: NOW - 8 * MIN, end: NOW - 7 * MIN, detail: 'x'.repeat(500) })
    store.flush()
    t = store.traceDetail('job:a')!
    const l1 = t.spans.find((s) => s.spanId === 'l1')!
    assert.equal(l1.name, 'Model call') // kept
    assert.equal(l1.tokensOut, 500)
    assert.equal(l1.role, 'developer') // copied down from the trace
    assert.equal(t.trace.llmCalls, 1)
    assert.equal(t.trace.modelMs, MIN)
    assert.equal(t.trace.toolCalls, 1)
    assert.equal(t.spans.find((s) => s.spanId === 't1')!.detail, undefined) // text only when asked
    assert.equal(store.traceDetail('job:a', { text: true })!.spans.find((s) => s.spanId === 't1')!.detail!.length, 200)
    assert.deepEqual(flushed, [['job:a'], ['job:a']])
    const daily = store.query({ from: 'daily', since: '2d' })
    assert.equal(daily.rows.length, 1)
    assert.equal(daily.rows[0]![daily.columns.findIndex((c) => c.name === 'traces')], 1)
  } finally {
    done()
  }
})

test('the fixture answers the Overview questions', () => {
  const { store, done } = tempStore()
  try {
    const f = loadInsightsFixture(store, NOW)
    assert.equal(store.status().traces, f.traces.length)
    assert.ok(store.status().fixture)
    // Jobs by role
    const byRole = store.query({ from: 'jobs', measures: ['count'], by: 'role' })
    assert.deepEqual(byRole.columns.map((c) => c.name), ['role', 'count'])
    assert.equal(byRole.rows.reduce((n, r) => n + Number(r[1]), 0), 12)
    assert.equal(byRole.rows[0]![0], 'developer') // most first
    // Message -> worker working
    const spawn = store.query({ from: 'jobs', measures: ['p50:spawnMs', 'count'] })
    assert.ok(Number(spawn.rows[0]![0]) > 10_000 && Number(spawn.rows[0]![0]) < 60_000)
    // Assistant reply time and context
    const reply = store.query({ from: 'turns', measures: ['p50:durationMs', 'p90:durationMs', 'max:contextUsed'], where: { chat: 'assistant' } })
    assert.ok(Number(reply.rows[0]![1]) >= Number(reply.rows[0]![0]))
    assert.ok(Number(reply.rows[0]![2]) > 150_000)
    // Where worker time goes
    const where = store.query({ from: 'spans', measures: ['sum:durationMs'], by: 'category', where: { op: 'tool' } })
    assert.ok(where.rows.some((r) => r[0] === 'test'))
    // Skills: jobs by skill, and the skills view
    const skills = store.query({ from: 'jobs', measures: ['count'], by: 'skill' })
    assert.equal(skills.rows.find((r) => r[0] === 'frontend-design')![1], 3)
    assert.ok(store.query({ from: 'skills', measures: ['count'], by: 'skill' }).rows.some((r) => r[0] === 'limeade-monitors'))
    assert.equal(store.query({ from: 'jobs', where: { skill: 'humanizer' }, fields: ['title'] }).rows[0]![0], 'Newsletter · March issue')
    // Recent jobs, newest first, with lists parsed
    const recent = store.query({ from: 'jobs', fields: ['title', 'start', 'skills', 'waitYouMs'], limit: 3 })
    assert.equal(recent.rows.length, 3)
    assert.ok(Number(recent.rows[0]![1]) >= Number(recent.rows[1]![1]))
    assert.ok(Array.isArray(recent.rows[0]![2]))
    assert.ok(recent.truncated)
    const waited = store.query({ from: 'jobs', fields: ['title', 'waitYouMs'], where: { waitYouMs: { gte: 1 } } })
    assert.deepEqual(waited.rows.map((r) => r[0]).sort(), ['Backup check', 'Bakery app · dark theme'])
    // Trends by day
    const days = store.query({ from: 'jobs', measures: ['count'], by: 'day' })
    assert.ok(days.rows.length >= 5)
    assert.ok(String(days.rows[0]![0]) < String(days.rows.at(-1)![0]))
    assert.ok(store.query({ from: 'daily', measures: ['sum:traces'], by: 'kind' }).rows.length === 2)
    // A failed job, a running one, and an engine with no per-call tokens
    assert.equal(store.traces({ status: 'error' }).traces[0]!.title, 'Garden notes · flaky test')
    const running = store.traces({ kind: 'job' }).traces.find((t) => t.end == null)!
    assert.equal(running.title, 'Garden notes · photo upload')
    const gem = store.traces({ engine: 'acp:gemini' }).traces[0]!
    assert.equal(gem.llmCalls, 0)
    assert.ok(gem.contextPeak! > 0)
    // Spawns link the Assistant's turn to the worker's trace
    const job = store.traceDetail('job:w1')!
    assert.equal(job.links.find((l) => l.kind === 'spawned')!.to.traceId, 'job:w1')
    assert.ok(job.links.some((l) => l.kind === 'caused'))
  } finally {
    done()
  }
})

test('the trace list pages by a cursor and filters by skill and title words', () => {
  const { store, done } = tempStore()
  try {
    loadInsightsFixture(store, NOW)
    const all = new Set<string>()
    let next: string | null | undefined
    do {
      const page = store.traces({ limit: 20, before: next ?? undefined })
      for (const t of page.traces) all.add(t.traceId)
      next = page.next
    } while (next)
    assert.equal(all.size, store.status().traces)
    assert.deepEqual(store.traces({ skill: 'deep-research' }).traces.map((t) => t.title), ['Compare map libraries'])
    assert.deepEqual(store.traces({ q: 'dark theme' }).traces.map((t) => t.title), ['Bakery app · dark theme'])
    assert.equal(store.traces({ q: '100%' }).traces.length, 0)
  } finally {
    done()
  }
})

test('retention drops old traces with their spans and links, and old daily totals', () => {
  let now = NOW
  const dir = tempDir('traces-')
  const store = new TraceStore({ file: join(dir, 'traces.db'), now: () => now, log: () => {} })
  try {
    loadInsightsFixture(store, NOW)
    const before = store.status()
    now = NOW + 4 * 86_400_000 // the oldest traces are now over 7 days old
    const { traces } = store.prune({ keepDays: 7, dailyDays: 365 })
    assert.ok(traces > 0)
    const after = store.status()
    assert.equal(after.traces, before.traces - traces)
    assert.ok(after.spans < before.spans)
    assert.ok(after.oldest! >= now - 7 * 86_400_000)
    assert.equal(store.query({ from: 'daily', since: '30d' }).rows.length > 0, true) // daily kept longer
    now = NOW + 400 * 86_400_000
    store.prune({ keepDays: 7, dailyDays: 7 })
    assert.equal(store.query({ from: 'daily', since: '400d' }).rows.length, 0)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the switch and live updates ----

test('with Record traces off nothing is written; settings are checked', async () => {
  const { store, done } = tempStore()
  const settings = memSettings({ traces: 'off' })
  const ins = new Insights({ store, settings, log: () => {} })
  try {
    ins.sink.span({ traceId: 't', spanId: 's', kind: 'CHAIN', op: 'turn', name: 'x', start: NOW })
    store.flush()
    assert.equal(store.status().spans, 0)
    await ins.change({ traces: true, tracesKeepDays: 14 })
    ins.sink.span({ traceId: 't', spanId: 's', kind: 'CHAIN', op: 'turn', name: 'x', start: NOW })
    store.flush()
    assert.equal(store.status().spans, 1)
    assert.equal(ins.status().keepDays, 14)
    await assert.rejects(ins.change({ tracesKeepDays: 0 }), /from 1 to 365/)
    await assert.rejects(ins.change({ traces: 'yes' }), /true or false/)
  } finally {
    done()
  }
})

test('live updates are grouped, at most one per interval', async () => {
  let ins!: Insights
  const { store, done } = tempStore({ onFlush: (ids) => ins.flushed(ids) })
  ins = new Insights({ store, settings: memSettings(), liveEveryMs: 30, log: () => {} })
  const got: { traces: string[] }[] = []
  ins.on('insights', (d) => got.push(d))
  try {
    ins.sink.span({ traceId: 'a', spanId: 's', kind: 'CHAIN', op: 'turn', name: 'x', start: NOW })
    store.flush()
    ins.sink.span({ traceId: 'b', spanId: 's', kind: 'CHAIN', op: 'turn', name: 'x', start: NOW })
    store.flush()
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(got.map((g) => g.traces), [['a', 'b']])
  } finally {
    done()
  }
})

// ---- HTTP ----

test('the read API: status, traces, one trace with text on request, queries, settings', async () => {
  const KEY = 'k'.repeat(40)
  const { store, done } = tempStore()
  loadInsightsFixture(store, Date.now())
  const settings = memSettings()
  const insights = new Insights({ store, settings, log: () => {} })
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} },
    notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
  })
  const hub = createHub({
    key: KEY, conversations, notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    fleetMode: { get: async () => 'app' as const, set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    settings, insights, version: 'test', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  const call = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } })
  try {
    const status = await (await call('/insights/status')).json()
    assert.equal(status.recording, true)
    assert.equal(status.fixture, true)
    assert.ok(status.spans > 500)
    const list = await (await call('/insights/traces?kind=job&limit=5')).json()
    assert.equal(list.traces.length, 5)
    assert.ok(list.next)
    assert.equal((await call('/insights/traces?since=yesterday')).status, 400)
    const one = await (await call('/insights/traces/job%3Aw1')).json()
    assert.ok(one.spans.every((s: any) => s.detail === undefined))
    const withText = await (await call('/insights/traces/job%3Aw1?text=1')).json()
    assert.ok(withText.spans.some((s: any) => typeof s.detail === 'string'))
    assert.equal((await call('/insights/traces/nope')).status, 404)
    const q = await (await call('/insights/query', { method: 'POST', body: JSON.stringify({ from: 'jobs', measures: ['count'], by: 'engine' }) })).json()
    assert.deepEqual(q.columns.map((c: any) => c.name), ['engine', 'count'])
    const badQ = await call('/insights/query', { method: 'POST', body: JSON.stringify({ from: 'nope' }) })
    assert.equal(badQ.status, 400)
    assert.match((await badQ.json()).error, /must be one of/)
    // An eval run from `limeade evals run`: checked, kept, and on the evals view.
    const row = { suite: 's1', task: 'one-file', tier: 'easy', model: 'claude:haiku', mode: 'solo', instructions: null, combo: 'haiku · solo',
      start: NOW - 60_000, durationMs: 1000, pass: true, score: 1, end: 'settled', failed: '', tokensIn: 1, tokensOut: 1, llmCalls: 1, workers: 0, questions: 0 }
    assert.equal((await call('/insights/evals', { method: 'POST', body: JSON.stringify({ row: { ...row, tier: 'trivial' } }) })).status, 400)
    assert.equal((await call('/insights/evals', { method: 'POST', body: JSON.stringify({ row, name: 'one-file--haiku-solo' }) })).status, 201)
    const evals = await (await call('/insights/query', { method: 'POST', body: JSON.stringify({ from: 'evals', measures: ['avg:pass', 'count'], by: 'combo', since: '400d' }) })).json()
    assert.deepEqual(evals.rows, [['haiku · solo', 1, 1]])
    const fields = await (await call('/insights/fields')).json()
    assert.ok(fields.views.jobs.groupBy.includes('skill'))
    assert.equal((await (await call('/settings')).json()).traces, true)
    const put = await call('/settings', { method: 'PUT', body: JSON.stringify({ traces: false, tracesKeepDays: 10 }) })
    assert.deepEqual([(await put.json()).traces, settings.get().tracesKeepDays], [false, '10'])
    assert.equal((await call('/settings', { method: 'PUT', body: JSON.stringify({ tracesDailyDays: 3 }) })).status, 400)
  } finally {
    hub.close()
    hub.closeAllConnections()
    done()
  }
})

test('without a usable store the read API answers 503 and the sink stays quiet', async () => {
  const ins = new Insights({ store: null, problem: 'disk full', settings: memSettings(), log: () => {} })
  ins.sink.span({ traceId: 't', spanId: 's' })
  assert.throws(() => ins.status(), /Traces can't be read: disk full/)
})

test('a field given as null is cleared, so a reopened job that finishes again gets its real end', () => {
  const { store, done } = tempStore()
  try {
    const job = { traceId: 'job:r', spanId: 'job' }
    store.trace({ traceId: 'job:r', kind: 'job', title: 'Reopened', start: NOW - 30 * MIN })
    store.span({ ...job, parentId: null, kind: 'AGENT', op: 'job', name: 'Reopened', start: NOW - 30 * MIN })
    store.flush()
    store.span({ ...job, end: NOW - 20 * MIN, status: 'ok' })
    store.trace({ traceId: 'job:r', end: NOW - 20 * MIN, status: 'ok' })
    store.flush()
    // He writes again: running; then it finishes, all before the next flush.
    store.span({ ...job, end: null, status: 'unset' })
    store.trace({ traceId: 'job:r', end: null, status: 'unset' })
    store.flush()
    assert.equal(store.traceDetail('job:r')!.trace.end, null)
    store.span({ ...job, end: null })
    store.span({ ...job, end: NOW - 5 * MIN, status: 'ok' })
    store.trace({ traceId: 'job:r', end: NOW - 5 * MIN, status: 'ok', title: null as unknown as string })
    store.flush()
    const t = store.traceDetail('job:r')!
    assert.equal(t.trace.end, NOW - 5 * MIN)
    assert.equal(t.trace.title, 'Reopened') // a required field given as null is left alone
    assert.equal(t.spans[0]!.end, NOW - 5 * MIN)
    assert.equal(store.traces({ kind: 'job' }).traces[0]!.end, NOW - 5 * MIN)
  } finally {
    done()
  }
})

test('the scores API: checks, a job scorecard with the trace, thumbs, the judge and its estimate (§12)', async () => {
  const KEY = 'k'.repeat(40)
  // The store's clock and the fixture's on the same day (a fixed store clock fell out of the 7-day window).
  const { store, done } = tempStore({ now: Date.now() })
  loadInsightsFixture(store, Date.now())
  const settings = memSettings()
  const insights = new Insights({ store, settings, log: () => {} })
  const { Scorecards } = await import('../src/app/insights-scores.ts')
  let doc: any = null
  const scores = new Scorecards({
    store: () => insights.store(), doc: { read: () => doc, write: (v) => { doc = v } }, text: { find: async () => 'Done. Left open: none' },
    oneShot: { claude: { complete: async () => '{"scores":{"did-what-was-asked":5,"right-tools":5,"no-waste":5,"checked-claims":5}}' }, local: { complete: async () => '' } },
    judgeModels: async () => [{ id: 'claude:haiku', label: 'Haiku', local: false }], bell: async () => {}, changed: () => {}, log: () => {},
  })
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} },
    notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
  })
  const hub = createHub({
    key: KEY, conversations, notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    fleetMode: { get: async () => 'app' as const, set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    settings, insights, scores, version: 'test', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  const call = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } })
  const body = (b: unknown) => JSON.stringify(b)
  try {
    const checks = (await (await call('/insights/checks')).json()).checks
    assert.equal(checks[0].id, 'left-open')
    assert.ok(checks.every((c: any) => c.builtIn))
    const one = await (await call('/insights/traces/job%3Aw1')).json()
    assert.equal(one.scorecard.summary.total, 6)
    assert.equal(one.scorecard.thumbs.value, 'up')
    assert.equal(one.scorecard.judge.score, 4.6)
    assert.ok(one.scorecard.checks.every((c: any) => c.detail === null))
    assert.ok((await (await call('/insights/traces/job%3Aw1?text=1')).json()).scorecard.checks.some((c: any) => c.detail))
    assert.equal((await (await call('/insights/traces/turn%3Aassistant%3Am1')).json()).scorecard, null)
    const put = await call('/insights/checks/no-push', { method: 'PUT', body: body({ name: 'Never pushes', rule: { type: 'count', match: { category: 'publish' }, max: 0 }, createdBy: 'assistant', asked: 'make sure writers never push' }) })
    assert.equal(put.status, 200)
    assert.equal((await put.json()).createdBy, 'assistant')
    const bad = await call('/insights/checks/no-push', { method: 'PUT', body: body({ name: 'x', rule: { type: 'count', match: {}, max: 0 } }) })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /rule.match/)
    const ran = await (await call('/insights/checks/run', { method: 'POST', body: body({ traceId: 'job:w1' }) })).json()
    assert.equal(ran.jobs, 1)
    assert.ok(ran.results.some((r: any) => r.check === 'no-push'))
    const week = await (await call('/insights/checks/run', { method: 'POST', body: body({ since: '7d', check: { id: 'any', name: 'Any', rule: { type: 'parallel', minPct: 1 } } }) })).json()
    assert.ok(week.jobs >= 10)
    assert.equal((await call('/insights/checks/run', { method: 'POST', body: body({ since: '90d' }) })).status, 400)
    assert.equal((await call('/insights/checks/run', { method: 'POST', body: body({ traceId: 'job:w12' }) })).status, 400, 'still running')
    const failing = await (await call('/insights/query', { method: 'POST', body: body({ from: 'checks', measures: ['count'], by: 'check', where: { result: 'fail' } }) })).json()
    assert.ok(failing.rows.length)
    assert.equal((await call('/insights/checks/no-push', { method: 'DELETE' })).status, 200)
    assert.equal((await call('/insights/checks/no-push')).status, 404)
    const thumbs = await (await call('/insights/traces/job%3Aw2/thumbs', { method: 'PUT', body: body({ value: 'down', note: 'Missed the phone width' }) })).json()
    assert.equal(thumbs.thumbs.note, 'Missed the phone width')
    const info = await (await call('/insights/judge')).json()
    assert.equal(info.default, 'claude:haiku')
    assert.equal((await call('/insights/judge', { method: 'PUT', body: body({ roles: 'all' }) })).status, 400)
    const est = await (await call('/insights/judge/estimate', { method: 'POST', body: body({ traceIds: ['job:w1', 'job:w2'] }) })).json()
    assert.equal(est.jobs, 2)
    const q = await call('/insights/traces/job%3Aw5/judge', { method: 'POST', body: body({}) })
    assert.equal(q.status, 202)
    assert.equal((await q.json()).judge.state, 'queued')
  } finally {
    hub.close()
    hub.closeAllConnections()
    done()
  }
})
