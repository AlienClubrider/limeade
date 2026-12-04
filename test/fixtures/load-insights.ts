// Loads the made-up Insights traces into a throwaway state folder, for building the UI against
// (DESIGN-insights.md §9). Refuses a folder whose traces.db holds real traces.
//   node test/fixtures/load-insights.ts /tmp/limeade-ui-state
//   STATE_DIR=/tmp/limeade-ui-state CONFIG_DIR=/tmp/limeade-ui-config PORT=8899 node src/main.ts

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { TraceStore } from '../../src/adapters/trace-store.ts'
import { insightsFixture } from './insights.ts'

/** Writes the fixture through the store's own sink, as collectors would, and marks the file as fixture. */
export function loadInsightsFixture(store: TraceStore, now: number) {
  const f = insightsFixture(now)
  for (const t of f.traces) store.trace(t)
  for (const s of f.spans) store.span(s)
  for (const l of f.links) store.link(l)
  store.flush()
  store.setMeta('fixture', '1')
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
