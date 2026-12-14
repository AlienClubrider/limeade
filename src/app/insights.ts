// Insights: the trace store behind the Record traces setting, the hourly prune, and the `insights` live
// update (at most every 5 s). Collectors write through `sink`; the page, CLI and agents read through the rest.
// DESIGN-insights.md.

import { EventEmitter } from 'node:events'
import type { KeyValue, TraceSink } from '../ports.ts'
import { DAILY_DAYS, KEEP_DAYS, daysSetting, traceSettings, type TraceSettings } from '../domain/traces.ts'
import type { TraceStore } from '../adapters/trace-store.ts'
import { parseRow } from '../domain/evals.ts'

export class InsightsUnavailable extends Error {}

export interface InsightsOptions {
  /** Null when traces.db couldn't be opened (`problem` says why). */
  store: TraceStore | null
  problem?: string
  settings: KeyValue
  now?: () => number
  log?: (line: string) => void
  pruneEveryMs?: number
  liveEveryMs?: number
  /** Where eval runs' full records go (adapters/eval-records.ts). */
  evalRecords?: { write(suite: string, name: string, text: string): string }
}

export class Insights extends EventEmitter {
  private o: InsightsOptions
  private now: () => number
  private pruneTimer: ReturnType<typeof setInterval> | null = null
  private liveTimer: ReturnType<typeof setTimeout> | null = null
  private lastLive = 0
  private changed = new Set<string>()

  /** What collectors write to: nothing happens while Record traces is off or the store is missing. */
  readonly sink: TraceSink

  constructor(o: InsightsOptions) {
    super()
    this.o = o
    this.now = o.now ?? Date.now
    const on = () => (this.o.store && this.settings().recording ? this.o.store : null)
    this.sink = {
      span: (s) => on()?.span(s),
      trace: (t) => on()?.trace(t),
      link: (l) => on()?.link(l),
    }
  }

  settings(): TraceSettings {
    return traceSettings(this.o.settings.get())
  }

  /** PUT /settings fields: traces (boolean), tracesKeepDays, tracesDailyDays. Throws a message for a bad value. */
  async change(body: Record<string, unknown>): Promise<TraceSettings> {
    if (body.traces !== undefined) {
      if (typeof body.traces !== 'boolean') throw new Error('traces must be true or false')
      await this.o.settings.set('traces', body.traces ? 'on' : 'off')
    }
    if (body.tracesKeepDays !== undefined) {
      const d = daysSetting(body.tracesKeepDays, KEEP_DAYS)
      if (d == null) throw new Error(`tracesKeepDays must be a whole number from ${KEEP_DAYS.min} to ${KEEP_DAYS.max}`)
      await this.o.settings.set('tracesKeepDays', String(d))
    }
    if (body.tracesDailyDays !== undefined) {
      const d = daysSetting(body.tracesDailyDays, DAILY_DAYS)
      if (d == null) throw new Error(`tracesDailyDays must be a whole number from ${DAILY_DAYS.min} to ${DAILY_DAYS.max}`)
      await this.o.settings.set('tracesDailyDays', String(d))
    }
    return this.settings()
  }

  /**
   * An orchestration eval run (`limeade evals run`): its row into the `evals` view and its full record to a
   * file. Kept whether or not Record traces is on: the user asked for this run. Throws a message for a bad row.
   */
  keepEval(body: { row?: unknown; name?: unknown; record?: unknown }): { file: string | null } {
    const row = parseRow(body.row)
    const name = typeof body.name === 'string' ? body.name : ''
    const file = body.record !== undefined && this.o.evalRecords ? this.o.evalRecords.write(row.suite, name, JSON.stringify(body.record, null, 1)) : null
    this.store().addEvalRun(row, file)
    this.emit('insights', { at: this.now(), traces: [] })
    return { file }
  }

  /** The store, for reads; throws when it can't be used (the API answers 503). */
  store(): TraceStore {
    if (!this.o.store) throw new InsightsUnavailable(`Traces can't be read: ${this.o.problem ?? 'the store is not open'}`)
    return this.o.store
  }

  status() {
    const s = this.settings()
    return { recording: s.recording, keepDays: s.keepDays, dailyDays: s.dailyDays, ...this.store().status() }
  }

  /** The store calls this after each flush that changed something. */
  flushed(traceIds: string[]) {
    for (const id of traceIds) this.changed.add(id)
    if (this.liveTimer) return
    const wait = Math.max(0, this.lastLive + (this.o.liveEveryMs ?? 5000) - this.now())
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null
      this.lastLive = this.now()
      const traces = [...this.changed].slice(0, 50)
      this.changed.clear()
      this.emit('insights', { at: this.lastLive, traces })
    }, wait)
    this.liveTimer.unref?.()
  }

  prune() {
    if (!this.o.store) return
    try {
      const { traces } = this.o.store.prune(this.settings())
      if (traces) (this.o.log ?? console.log)(`traces: removed ${traces} past the ${this.settings().keepDays}-day limit`)
    } catch (err) {
      ;(this.o.log ?? console.log)(`traces: prune failed: ${(err as Error).message}`)
    }
  }

  /** Prunes now and then every hour. */
  start() {
    this.prune()
    this.pruneTimer = setInterval(() => this.prune(), this.o.pruneEveryMs ?? 3_600_000)
    this.pruneTimer.unref()
  }

  stop() {
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    if (this.liveTimer) clearTimeout(this.liveTimer)
    this.o.store?.close()
  }
}
