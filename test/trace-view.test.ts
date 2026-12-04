import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const tv = createRequire(import.meta.url)('../public/trace-view.js')

const span = (spanId: string, parentId: string | null, o: Record<string, unknown>) =>
  ({ traceId: 't', spanId, parentId, kind: 'CHAIN', op: 'step', name: spanId, start: 0, end: 1000, status: 'ok', ...o })

test('durations and tokens read short', () => {
  assert.deepEqual([500, 8000, 40_000, 96_000, 1_302_000, 4_320_000].map(tv.short), ['0.5s', '8.0s', '40s', '1.6m', '21.7m', '1h 12m'])
  assert.deepEqual([48_000, 1_302_000, 4_320_000].map(tv.long), ['48 s', '21.7 min', '1 h 12 m'])
  assert.deepEqual([950, 1400, 82_000, 1_000_000, 1_200_000].map(tv.tokens), ['950', '1.4k', '82k', '1M', '1.2M'])
})

test('a trace splits into model, tools, waiting on you and other waiting, never more than the whole', () => {
  const parts = tv.split({ start: 0, end: 100, modelMs: 50, toolMs: 30, waitMs: 40, waitYouMs: 30 }, 0)
  assert.deepEqual(parts.map((p: any) => p.part), ['model', 'tool', 'you'])
  assert.ok(Math.abs(parts.reduce((s: number, p: any) => s + p.f, 0) - 1) < 1e-9)
  // Still running: measured to now.
  assert.equal(tv.split({ start: 0, end: null, modelMs: 10, toolMs: 0, waitMs: 0, waitYouMs: 0 }, 40)[0].f, 0.25)
})

test('a worker job: its root is the page, children are top rows, runs of the same kind are grouped', () => {
  const spans = [
    span('job', null, { kind: 'AGENT', op: 'job', end: 60_000 }),
    span('spawn', 'job', { kind: 'AGENT', op: 'spawn', start: 0, end: 4000 }),
    span('brief', 'spawn', { kind: 'LLM', op: 'llm', start: 0, end: 3000 }),
    span('turn', 'job', { kind: 'CHAIN', op: 'turn', name: 'Worker turn 1', start: 5000, end: 50_000 }),
    span('c1', 'turn', { kind: 'TOOL', op: 'tool', tool: 'Bash', category: 'test', name: 'npm check', start: 6000, end: 7000 }),
    span('c2', 'turn', { kind: 'TOOL', op: 'tool', tool: 'Bash', category: 'test', name: 'npm check', start: 8000, end: 10_000 }),
    span('r1', 'turn', { kind: 'TOOL', op: 'tool', tool: 'Read', category: 'read', name: 'a.ts', start: 11_000, end: 11_500 }),
    span('r2', 'turn', { kind: 'TOOL', op: 'tool', tool: 'Read', category: 'read', name: 'b.ts', start: 12_000, end: 12_500 }),
    span('r3', 'turn', { kind: 'TOOL', op: 'tool', tool: 'Read', category: 'read', name: 'c.ts', start: 12_500, end: 12_600 }),
    span('l1', 'turn', { kind: 'LLM', op: 'llm', name: 'Think', start: 12_600, end: 12_700 }),
    span('l2', 'turn', { kind: 'LLM', op: 'llm', name: 'Write', start: 12_700, end: 12_800 }),
    span('bad', 'turn', { kind: 'TOOL', op: 'tool', category: 'test', name: 'npm test', start: 13_000, end: 14_000, status: 'error' }),
    span('hand', 'job', { kind: 'AGENT', op: 'handoff', name: 'Handoff: done', start: 55_000, end: 56_000 }),
  ]
  const r = tv.rows({ kind: 'job' }, spans)
  assert.deepEqual(r.map((x: any) => [x.depth, x.name]), [
    [0, 'spawn'], [1, 'brief'], [0, 'Worker turn 1'], [1, 'npm check ×2'], [1, 'reads ×3'], [1, 'Think'], [1, 'Write'], [1, 'npm test'], [0, 'Handoff: done'],
  ])
  const run = r[3]
  assert.equal(run.ms(0), 3000) // the calls' own time, not first start to last end
  assert.equal(run.start, 6000)
  assert.equal(run.end, 10_000)
  assert.ok(r[7].failed)
  assert.equal(r[0].children.length, 1) // the spawn opens to its own steps
})

test('an Assistant turn: the turn itself is the top row', () => {
  const spans = [
    span('turn', null, { kind: 'CHAIN', op: 'turn', name: 'Assistant turn' }),
    span('llm', 'turn', { kind: 'LLM', op: 'llm', name: 'Think' }),
    span('orphan', 'gone', { kind: 'TOOL', op: 'tool', name: 'late', start: 500 }),
  ]
  assert.deepEqual(tv.rows({ kind: 'turn' }, spans).map((x: any) => [x.depth, x.name]), [[0, 'Assistant turn'], [1, 'Think'], [0, 'late']])
})

test('axis ticks land on round steps', () => {
  assert.deepEqual(tv.ticks(40_000).map(tv.tickLabel), ['0', '10s', '20s', '30s'])
  assert.deepEqual(tv.ticks(22 * 60_000).map(tv.tickLabel), ['0', '10m', '20m'])
  assert.deepEqual(tv.ticks(0), [0])
})

test('where a spawn went: model calls together, the rest by name', () => {
  const w = tv.wentWhere([
    span('a', 's', { kind: 'LLM', op: 'llm', name: 'Read message', start: 0, end: 6500 }),
    span('b', 's', { kind: 'LLM', op: 'llm', name: 'Write brief', start: 7000, end: 38_000 }),
    span('c', 's', { kind: 'TOOL', op: 'tool', name: 'fleet start', start: 38_000, end: 38_500 }),
    span('d', 's', { kind: 'CHAIN', op: 'step', name: 'Engine up', start: 38_500, end: 39_300 }),
  ], 0)
  assert.deepEqual(w.map((x: any) => [x.label, x.ms]), [['model', 37_500], ['fleet start', 500], ['Engine up', 800]])
})

test('the list query carries the server-side filters; the rest are applied in the app', () => {
  const q = new URLSearchParams(tv.listQuery({ show: 'job', role: 'developer', failed: true, when: '30d', q: ' context ', limit: 50 }, 0))
  assert.deepEqual(Object.fromEntries(q), { kind: 'job', role: 'developer', status: 'error', since: '30d', q: 'context', limit: '50' })
  assert.equal(new URLSearchParams(tv.listQuery({ show: 'monitor' }, 0)).get('kind'), 'turn')
  const dates = new URLSearchParams(tv.listQuery({ when: 'dates', from: '2026-12-01', to: '2026-12-02' }, 0))
  assert.ok(new Date(dates.get('until')!).getTime() - new Date(dates.get('since')!).getTime() >= 47 * 3_600_000)
  const monitorRun = { startedBy: 'monitor', start: 0, end: 10 }
  assert.equal(tv.keep(monitorRun, { show: 'monitor' }, 0, null), true)
  assert.equal(tv.keep(monitorRun, { show: 'turn' }, 0, null), false)
  assert.equal(tv.keep({ start: 0, end: 5 }, { slow: true }, 0, 9), false)
  assert.equal(tv.slowCut([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ start: 0, end: n })), 0), 10)
})

test('context moves from the first model call to the last', () => {
  assert.equal(tv.contextMove([span('a', 't', { kind: 'LLM', contextUsed: 189_000, start: 1 }), span('b', 't', { kind: 'LLM', contextUsed: 197_000, start: 2 })]), '189k → 197k')
  assert.equal(tv.contextMove([span('a', 't', { kind: 'TOOL' })]), null)
})
