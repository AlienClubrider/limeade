// Loads the made-up Insights traces into a throwaway state folder, for building the UI against
// (DESIGN-insights.md §9). Refuses a folder whose traces.db holds real traces.
//   node test/fixtures/load-insights.ts /tmp/limeade-ui-state
//   HOME=/tmp/limeade-ui-home STATE_DIR=/tmp/limeade-ui-state CONFIG_DIR=/tmp/limeade-ui-config PORT=8899 node src/main.ts

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { TraceStore } from '../../src/adapters/trace-store.ts'
import { insightsFixture } from './insights.ts'
import { BUILT_IN_CHECKS, DEFAULT_RUBRIC, checkedJob, runChecks } from '../../src/domain/insights-checks.ts'

/** Made-up done lines: most say what's left open, one doesn't (so "left-open" has a failure to show). */
const REPORTS: Record<string, string> = {
  'job:w2': 'Dark theme added and checked in light and dark. Left open: none',
  'job:w3': 'Import works for the sample sheet.',
}

/**
 * Scorecards for the fixture's finished jobs (DESIGN-insights.md §12): the shipped checks run on them, three
 * get a made-up judge score, one waits on the judge (signed out), and one has your thumbs up.
 */
export function loadInsightsScores(store: TraceStore, now: number) {
  for (const id of store.endedJobs(0, now + 86_400_000, 500)) {
    const d = store.traceDetail(id, { text: true })!
    const texts = new Map(d.spans.filter((s) => s.op === 'handoff').map((s) => [s.spanId, REPORTS[id] ?? (s.report === 'done' ? `Finished ${d.trace.title}. Left open: none` : `Stopped: ${d.trace.title}`)]))
    store.setChecks(id, runChecks(BUILT_IN_CHECKS, checkedJob(d.trace, d.spans, texts), now))
  }
  const crit = (s: number[], why: string[]) => DEFAULT_RUBRIC.criteria.map((c, i) => ({ id: c.id, name: c.name, score: s[i]!, why: why[i]! }))
  const judged = (traceId: string, s: number[], summary: string) => store.setJudge({
    traceId, state: 'done', model: 'claude:haiku', rubric: DEFAULT_RUBRIC.version, score: Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 10) / 10,
    criteria: crit(s, ['Did all of it.', 'Used the design skill and ran the checks.', 'Restarted the scratch server more than needed.', 'Each claim has a check behind it.']),
    summary, error: null, tokensIn: 9200, tokensOut: 310, at: now,
  })
  judged('job:w1', [5, 5, 3.5, 5], 'Fixed and verified; lost time restarting a scratch server 4 times.')
  judged('job:w2', [4.5, 4, 3.5, 3.5], 'Theme works; said it looked right on phones without a phone-width screenshot.')
  judged('job:w11', [5, 5, 4.5, 5], 'Found the cause, fixed it and showed the fix at phone width.')
  store.setJudge({
    traceId: 'job:w3', state: 'queued', model: 'claude:haiku', rubric: DEFAULT_RUBRIC.version, score: null, criteria: [], summary: null,
    error: { code: 'signed-out', message: 'Claude needs you to sign in again' }, tokensIn: null, tokensOut: null, at: now,
  })
  store.setThumbs('job:w1', { traceId: 'job:w1', value: 'up', note: null, at: now })
}

/** Writes the fixture through the store's own sink, as collectors would, and marks the file as fixture. */
export function loadInsightsFixture(store: TraceStore, now: number) {
  const f = insightsFixture(now)
  for (const t of f.traces) store.trace(t)
  for (const s of f.spans) store.span(s)
  for (const l of f.links) store.link(l)
  store.flush()
  store.setMeta('fixture', '1')
  loadInsightsScores(store, now)
  return f
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('usage: node test/fixtures/load-insights.ts <throwaway state folder>')
    process.exit(2)
  }
  const at = resolve(dir)
  if (at === resolve(homedir(), '.local/state/limeade') || (process.env.STATE_DIR && at === resolve(process.env.STATE_DIR))) {
    console.error(`refusing: ${at} looks like a live Limeade's state folder`)
    process.exit(1)
  }
  const file = join(at, 'traces.db')
  const existed = existsSync(file)
  const store = new TraceStore({ file, log: () => {} })
  if (existed && store.status().traces > 0 && !store.status().fixture) {
    console.error(`refusing: ${file} already holds real traces`)
    store.close()
    process.exit(1)
  }
  const f = loadInsightsFixture(store, Date.now())
  const s = store.status()
  store.close()
  console.log(`loaded ${f.traces.length} traces, ${s.spans} spans into ${file}`)
}
