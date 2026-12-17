import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OVERVIEW, parseBoard, panelWidth, BoardError } from '../src/domain/insights-boards.ts'
import { InsightsBoards } from '../src/app/insights-boards.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const panel = (over: Record<string, unknown> = {}) => ({ id: 'p', title: 'Jobs', chart: 'bar', query: { from: 'jobs', measures: ['count'], by: 'role' }, ...over })

test('boards: a good board passes; the path id wins and whitespace is tidied', () => {
  const b = parseBoard({ title: '  PR   reviews ', panels: [panel()] }, 'pr-reviews')
  assert.equal(b.id, 'pr-reviews')
  assert.equal(b.title, 'PR reviews')
  assert.deepEqual(b.panels[0]!.query, { from: 'jobs', measures: ['count'], by: 'role' })
})

test('boards: bad boards are refused with a reason that names the place', () => {
  const bad = (b: unknown, id = 'x') => assert.throws(() => parseBoard(b, id), BoardError)
  bad({ title: 'A', panels: [] }, 'Bad Id')
  bad({ id: 'other', title: 'A', panels: [] })
  bad({ title: '', panels: [] })
  bad({ title: 'A'.repeat(61), panels: [] })
  bad({ title: 'A', panels: Array.from({ length: 25 }, (_, i) => panel({ id: `p${i}` })) })
  bad({ title: 'A', panels: [panel(), panel()] }) // same id twice
  bad({ title: 'A', panels: [panel({ chart: 'pie' })] })
  bad({ title: 'A', panels: [panel({ query: { from: 'logs' } })] })
  bad({ title: 'A', panels: [panel({ query: { from: 'jobs', measures: ['median:durationMs'] } })] })
  bad({ title: 'A', panels: [panel({ query: { from: 'jobs', by: 'repo' } })] })
  bad({ title: 'A', panels: [panel({ query: { from: 'jobs', since: 'last week' } })] })
  bad({ title: 'A', panels: [panel({ query: { from: 'jobs', limit: 900 } })] })
  assert.throws(() => parseBoard({ title: 'A', panels: [panel({ chart: 'pie' })] }, 'x'), /panels\[0\]\.chart/)
})

test('boards: field names are left for the trace store to check when the panel runs', () => {
  // So a board written for newer traces still saves; the panel shows the store's refusal.
  const b = parseBoard({ title: 'A', panels: [panel({ query: { from: 'jobs', measures: ['p50:repoSize'] } })] }, 'x')
  assert.deepEqual(b.panels[0]!.query.measures, ['p50:repoSize'])
})

test('boards: the built-in Overview is itself a valid board', () => {
  assert.deepEqual(parseBoard(OVERVIEW, 'overview'), OVERVIEW)
  assert.equal(panelWidth(OVERVIEW.panels[0]!), 'half')
  assert.equal(panelWidth(OVERVIEW.panels.find((p) => p.chart === 'jobs')!), 'full')
})

function store() {
  let data: { boards: any[] } | null = null
  return new InsightsBoards({ doc: { read: () => data, write: (v) => { data = JSON.parse(JSON.stringify(v)) } }, now: () => 1000 })
}

test('boards store: Overview first; saving it keeps a copy, removing the copy brings the built-in back', () => {
  const s = store()
  assert.deepEqual(s.list().map((b) => b.id), ['overview', 'failing-checks', 'evals', 'routing'])
  assert.equal(s.list()[0]!.updated, undefined)
  s.put('speed', { title: 'Speed', panels: [panel()] })
  const mine = s.put('overview', { title: 'Overview', panels: [panel()] })
  assert.equal(mine.updated, 1000)
  assert.deepEqual(s.list().map((b) => b.id), ['overview', 'failing-checks', 'evals', 'routing', 'speed'])
  assert.equal(s.get('overview').panels.length, 1)
  s.remove('overview')
  assert.equal(s.get('overview').panels.length, OVERVIEW.panels.length)
  s.remove('overview') // nothing to drop: still fine
  s.remove('speed')
  assert.throws(() => s.get('speed'), (e: any) => e.status === 404)
  assert.throws(() => s.remove('speed'), (e: any) => e.status === 404)
  assert.throws(() => s.put('bad', { title: 'A', panels: 'no' }), (e: any) => e.status === 400)
})

test('boards: every Overview panel runs on the fixture and draws without gaps', async () => {
  const { rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { createRequire } = await import('node:module')
  const { TraceStore } = await import('../src/adapters/trace-store.ts')
  const { loadInsightsFixture } = await import('./fixtures/load-insights.ts')
  const bv = createRequire(import.meta.url)('../public/board-view.js')
  const NOW = new Date(2026, 11, 4, 18, 0, 0).getTime()
  const dir = tempDir('boards-')
  const store = new TraceStore({ file: join(dir, 'traces.db'), now: () => NOW, log: () => {} })
  try {
    loadInsightsFixture(store, NOW)
    for (const p of OVERVIEW.panels) {
      const r = store.query(p.query as any)
      assert.ok(r.rows.length, `${p.id} has rows`)
      if (p.chart === 'number') {
        const m = bv.numberModel(p, r)
        assert.notEqual(m.figure, '–', `${p.id} has a figure`)
        assert.ok(m.spark.length > 1, `${p.id} has a sparkline`)
      }
      if (p.id === 'time') assert.ok(bv.stackModel(p, r).parts.some((x: any) => x.label === 'Model'))
      if (p.id === 'checks') assert.deepEqual(bv.stackModel(p, r).parts.map((x: any) => x.label).sort(), ['Failed a check'])
      if (p.chart === 'bar' || p.chart === 'line') assert.ok(bv.seriesModel(p, r).points.every((x: any) => typeof x.value === 'number'))
      if (p.chart === 'table') assert.ok(bv.tableModel(p, r).every((x: any) => x.label && x.count && x.right))
      if (p.chart === 'jobs') assert.ok(bv.jobCards(r).every((j: any) => j.traceId && j.title && j.chips.length))
    }
    // What Add panel builds runs too, for every measure and grouping.
    for (const m of bv.MEASURES) for (const g of bv.GROUPS) for (const c of bv.CHARTS) {
      const p = bv.buildPanel({ id: 'x', title: 'X', measure: m.id, by: g.id, since: '7d', chart: c.id })
      assert.doesNotThrow(() => store.query(p.query), `${m.id} by ${g.id} as ${c.id}`)
      assert.deepEqual(bv.picksOf(p)?.measure, m.id)
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board view: numbers and groups in words', async () => {
  const { createRequire } = await import('node:module')
  const bv = createRequire(import.meta.url)('../public/board-view.js')
  assert.deepEqual([850, 4200, 21000, 588000, 5_040_000].map(bv.duration), ['850 ms', '4.2 s', '21 s', '9.8 min', '1.4 h'])
  assert.deepEqual([940, 4500, 197000, 1_200_000].map(bv.compact), ['940', '4.5k', '197k', '1.2M'])
  assert.equal(bv.phrase('p90:durationMs', 59000, 'turns'), 'p90 59 s')
  assert.equal(bv.phrase('count', 11, 'jobs'), '11 jobs')
  assert.equal(bv.phrase('count', 1, 'jobs'), '1 job')
  assert.equal(bv.phrase('sum:waitYouMs', 1_800_000, 'jobs'), '+30 min on you')
  assert.equal(bv.phrase('avg:llmCalls', 33.5, 'jobs'), 'avg 34 model calls')
  assert.equal(bv.groupLabel('category', null), 'Model')
  assert.equal(bv.groupLabel('category', 'server'), 'Scratch servers')
  assert.equal(bv.groupLabel('role', 'developer'), 'Developer')
  assert.equal(bv.groupLabel('day', '2026-12-03'), 'Th')
  assert.equal(bv.groupLabel('day', '2026-12-03', false), 'Dec 3')
  assert.equal(bv.freshId('Failed checks', ['failed-checks'], 'panel'), 'failed-checks-2')
  assert.equal(bv.freshId('→', [], 'panel'), 'panel')
  assert.equal(bv.describe(OVERVIEW.panels.find((p) => p.id === 'skills')), 'Bar · jobs · by skill · 7 days')
  const ctx = bv.numberModel({ title: 'C', chart: 'number', query: { from: 'turns', fields: ['contextUsed', 'contextWindow'] } },
    { columns: [{ name: 'contextUsed' }, { name: 'contextWindow' }], rows: [[197000, 1000000], [150000, 1000000]] })
  assert.deepEqual(ctx, { figure: '197k', sub: 'of 1M · 20%', spark: [150000, 197000] })
  assert.equal(bv.boardSub({ panels: [1, 2, 3] }, 1), '3 panels · 1 needs fixing')
})

test('boards: the page scripts are served', async () => {
  const { isWebFile } = await import('../src/adapters/web-files.ts')
  for (const f of ['/board-view.js', '/insights.js', '/board-view.0123456789.js', '/insights.abcdef0123.js']) assert.ok(isWebFile(f), f)
  assert.ok(!isWebFile('/insights/boards'))
})

test('boards: who made a board and what was asked stay until a change says otherwise', () => {
  assert.throws(() => parseBoard({ title: 'A', panels: [], asked: 'x'.repeat(301) }, 'a'), BoardError)
  assert.throws(() => parseBoard({ title: 'A', panels: [], createdBy: 5 }, 'a'), BoardError)
  const s = store()
  const made = s.put('speed', { title: 'Speed', panels: [panel()], createdBy: 'assistant', asked: '  show me   job time by role ' })
  assert.deepEqual([made.createdBy, made.asked], ['assistant', 'show me job time by role'])
  const edited = s.put('speed', { title: 'Speed', panels: [] }) // a hand edit in the app
  assert.deepEqual([edited.createdBy, edited.asked], ['assistant', 'show me job time by role'])
  const asked = s.put('speed', { title: 'Speed', panels: [], asked: 'add tool time too' })
  assert.deepEqual([asked.createdBy, asked.asked], ['assistant', 'add tool time too'])
  assert.equal(s.put('mine', { title: 'Mine', panels: [], createdBy: 'you' }).asked, undefined)
})

test('boards: the header says who made a board, but not for the user\'s own', async () => {
  const { createRequire } = await import('node:module')
  const bv = createRequire(import.meta.url)('../public/board-view.js')
  assert.equal(bv.madeBy({ createdBy: 'assistant' }), 'made by the Assistant')
  assert.equal(bv.madeBy({ createdBy: 'reviewer' }), 'made by reviewer')
  assert.equal(bv.madeBy({ createdBy: 'you' }), '')
  assert.equal(bv.madeBy({}), '')
})
