// Routing misses (docs/designs/routing-misses.md): reads the router log and the chats, tags each miss in Insights
// (`routing` view), keeps its full record and writes its routing case, all under the hub's state (private: they
// hold his messages). Every 10 minutes for the last 2 days, and on demand (`limeade insights routing-misses`).
// It also replays the cases through the live routing (`limeade evals routing`).

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { caseFor, findMisses, isRoutingCase, missRow, routedRight, type ChatFile, type LogLine, type MissRow, type Place, type ReplayResult, type RoutingCase } from '../domain/routing-misses.ts'

/** Where a router sends his message, given the jobs as they stood: the one port any router is held to. */
export type RouteReplay = (c: RoutingCase['routing'], notes?: string) => Promise<Place>

interface Deps {
  logFile: string
  chatsDir: string
  /** STATE_DIR/routing-misses: one record per miss (his message, the jobs, where it went). */
  recordsDir: string
  /** STATE_DIR/evals/routing-cases: one case per miss, the eval task format. */
  casesDir: string
  /** The Insights row (null when Insights can't be written). */
  keep: ((r: MissRow) => void) | null
  /** The live routing, for the replay; null when the router is off. */
  replay: RouteReplay | null
  now?: () => number
  log?: (line: string) => void
}

const DAY = 86_400_000

export class RoutingMisses {
  private d: Deps
  private timer: ReturnType<typeof setInterval> | null = null
  constructor(d: Deps) {
    this.d = d
  }

  /** Tags the misses since `sinceMs`; safe to run again (a miss is keyed by its message's time). */
  async scan(sinceMs: number): Promise<{ misses: { caseId: string; signal: string; wentTo: string; shouldGo: string }[]; new: number }> {
    const now = (this.d.now ?? Date.now)()
    const log = await this.readLog(sinceMs - DAY)
    const chats = await this.readChats(sinceMs - 7 * DAY)
    const misses = findMisses(log, chats, now).filter((m) => m.at >= sinceMs)
    await mkdir(this.d.recordsDir, { recursive: true, mode: 0o700 })
    await mkdir(this.d.casesDir, { recursive: true, mode: 0o700 })
    let fresh = 0
    const out = []
    for (const m of misses) {
      const c = caseFor(m)
      const record = join(this.d.recordsDir, `${c.id}.json`)
      const caseFile = join(this.d.casesDir, `${c.id}.json`)
      // A case the weekly review already filled in (where it should go) is kept as reviewed.
      const had = await readFile(caseFile, 'utf8').then((t) => JSON.parse(t) as RoutingCase).catch(() => null)
      if (!had) fresh++
      const kept = had && isRoutingCase(had) && had.routing.shouldGo && !c.routing.shouldGo ? had : c
      await writeFile(record, JSON.stringify({ ...m, at: new Date(m.at).toISOString(), seenAt: new Date(m.seenAt).toISOString(), caseId: c.id }, null, 1), { mode: 0o600 })
      if (kept === c) await writeFile(caseFile, JSON.stringify(c, null, 1), { mode: 0o600 })
      const row = missRow(m, record)
      if (kept.routing.shouldGo && row.shouldGo === 'unknown') row.shouldGo = kept.routing.shouldGo.startsWith('job:') ? 'job' : kept.routing.shouldGo
      this.d.keep?.(row)
      out.push({ caseId: c.id, signal: m.signal, wentTo: m.wentTo, shouldGo: kept.routing.shouldGo ?? 'unknown' })
    }
    if (fresh) (this.d.log ?? console.log)(`routing: ${fresh} new routing miss${fresh === 1 ? '' : 'es'} tagged`)
    return { misses: out, new: fresh }
  }

  /** Every routing case. */
  async cases(): Promise<RoutingCase[]> {
    const names = (await readdir(this.d.casesDir).catch(() => [])).filter((f) => f.endsWith('.json')).sort()
    const out: RoutingCase[] = []
    for (const f of names) {
      const c = await readFile(join(this.d.casesDir, f), 'utf8').then((t) => JSON.parse(t)).catch(() => null)
      if (isRoutingCase(c)) out.push(c)
    }
    return out
  }

  /** Each case's message through the live routing, scored against where it must (or must not) go. */
  async replay(only?: readonly string[], notes?: string): Promise<ReplayResult[]> {
    if (!this.d.replay) throw new Error('The router is off (ROUTER_ASSISTANT=0), so there is nothing to replay')
    const out: ReplayResult[] = []
    for (const c of await this.cases()) {
      if (only?.length && !only.includes(c.id)) continue
      const want = (c.checks.find((k) => 'routed' in k) as { routed?: { to?: Place; not?: Place } } | undefined)?.routed ?? (c.routing.shouldGo ? { to: c.routing.shouldGo } : { not: c.routing.wentTo })
      try {
        const got = await this.d.replay(c.routing, notes)
        out.push({ id: c.id, got, ...routedRight(want, got) })
      } catch (err) {
        out.push({ id: c.id, got: 'error', pass: false, why: (err as Error).message.slice(0, 160) })
      }
    }
    return out
  }

  /** Scans the last 2 days now and every 10 minutes. */
  start() {
    const tick = () => void this.scan((this.d.now ?? Date.now)() - 2 * DAY).catch((err) => (this.d.log ?? console.log)(`routing: scan failed: ${(err as Error).message}`))
    tick()
    this.timer = setInterval(tick, 10 * 60_000)
    this.timer.unref()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
  }

  private async readLog(since: number): Promise<LogLine[]> {
    const text = await readFile(this.d.logFile, 'utf8').catch(() => '')
    const out: LogLine[] = []
    for (const l of text.split('\n')) {
      if (!l.trim()) continue
      try {
        const r = JSON.parse(l) as LogLine
        if (typeof r.text === 'string' && typeof r.at === 'string' && (Date.parse(r.at) || 0) >= since) out.push(r)
      } catch {}
    }
    return out
  }

  /** The Assistant's chat and every worker chat touched since `since`. */
  private async readChats(since: number): Promise<ChatFile[]> {
    const out: ChatFile[] = []
    for (const f of await readdir(this.d.chatsDir).catch(() => [])) {
      if (!f.endsWith('.json')) continue
      const c = await readFile(join(this.d.chatsDir, f), 'utf8').then((t) => JSON.parse(t) as ChatFile & { updatedAt?: string }).catch(() => null)
      if (!c || !Array.isArray(c.messages)) continue
      if (c.id !== 'assistant' && !c.worker) continue
      if (c.id !== 'assistant' && (Date.parse(c.updatedAt ?? c.createdAt) || 0) < since) continue
      out.push(c)
    }
    return out
  }
}
