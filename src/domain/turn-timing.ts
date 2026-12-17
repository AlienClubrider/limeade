// An Assistant turn's timing line: each hop from his message to the workers it started, with how long it
// took and what each model call read, so Trace shows at a glance whether the time is the model (and the
// gateway in front of it) or Limeade's own steps. Pure: worked out from a trace's spans, the spans of the
// jobs it spawned, and the turn span's attrs (routerMs, beforeMs, upMs; a tool's writeMs).

import type { Span, TraceLink } from './traces.ts'

/** Who a hop's time belongs to: a model (and its gateway), Limeade's own steps, or a tool the agent ran. */
export type HopWho = 'model' | 'ours' | 'tool'

export interface Hop {
  name: string
  ms: number
  who: HopWho
  /** Model calls: tokens read (cached included), of them cached, and written. */
  tokensIn?: number
  tokensCached?: number
  tokensOut?: number
}

export interface WorkerHops {
  /** Its job trace. */
  traceId: string
  /** From his message to the hub making the worker, to its runtime being up, to its first words, to its first report. */
  createdAt: number | null
  upMs: number | null
  firstWordsMs: number | null
  firstReportAt: number | null
}

export interface TurnTiming {
  /** From his message (or the turn's start when there's none) to the turn's end. */
  totalMs: number
  modelMs: number
  oursMs: number
  toolMs: number
  hops: Hop[]
  workers: WorkerHops[]
  line: string
}

type S = Pick<Span, 'spanId' | 'parentId' | 'op' | 'name' | 'start' | 'end' | 'tokensIn' | 'tokensCached' | 'tokensOut' | 'tool' | 'category' | 'attrs'>

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const len = (s: Pick<S, 'start' | 'end'>) => (s.end == null ? 0 : Math.max(0, s.end - s.start))

/** "0.4s", "12s", "1.6m". */
export function secs(ms: number): string {
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)}s`
  if (s < 90) return `${Math.round(s)}s`
  return `${(s / 60).toFixed(1)}m`
}

/** "950", "12k", "1.2M". */
export function toks(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** One spawned job's hops, from its spawn spans and first report. */
export function workerHops(traceId: string, spans: readonly S[]): WorkerHops {
  const by = (id: string) => spans.find((s) => s.spanId === id)
  const start = by('spawn/start')
  const engine = by('spawn/engine')
  const words = by('spawn/words')
  const report = spans.filter((s) => s.op === 'handoff').sort((a, b) => a.start - b.start)[0]
  return {
    traceId,
    createdAt: start?.end ?? null,
    upMs: engine ? len(engine) : null,
    firstWordsMs: words ? len(words) : null,
    firstReportAt: report?.start ?? null,
  }
}

/**
 * The turn's hops in order: router and queue before it, the runtime coming up, then each model call and
 * tool (a tool the model was still writing split into "writing" and the run). Workers it started follow.
 */
export function turnTiming(spans: readonly S[], workers: readonly WorkerHops[] = []): TurnTiming | null {
  const turn = spans.find((s) => s.op === 'turn')
  if (!turn) return null
  const a = turn.attrs ?? {}
  const routerMs = num(a.routerMs)
  const beforeMs = num(a.beforeMs)
  const upMs = num(a.upMs)
  const hops: Hop[] = []
  if (routerMs != null) hops.push({ name: 'router', ms: routerMs, who: 'model' })
  if (beforeMs != null) hops.push({ name: 'queue', ms: Math.max(0, beforeMs - (routerMs ?? 0)), who: 'ours' })
  if (upMs != null) hops.push({ name: 'runtime up', ms: upMs, who: 'ours' })
  const children = spans.filter((s) => s.parentId === turn.spanId && (s.op === 'llm' || s.op === 'tool' || s.op === 'skill')).sort((x, y) => x.start - y.start)
  let calls = 0
  let upLeft = upMs ?? 0
  for (const s of children) {
    if (s.op === 'llm') {
      // The first call is timed from the turn's start: the runtime coming up is in it, and shown on its own.
      const ms = Math.max(0, len(s) - upLeft)
      upLeft = 0
      hops.push({
        name: `model ${++calls}`, ms, who: 'model',
        ...(s.tokensIn != null ? { tokensIn: s.tokensIn } : {}), ...(s.tokensCached != null ? { tokensCached: s.tokensCached } : {}), ...(s.tokensOut != null ? { tokensOut: s.tokensOut } : {}),
      })
      continue
    }
    const total = len(s)
    const write = Math.min(total, num(s.attrs?.writeMs) ?? 0)
    if (write) hops.push({ name: `writing ${s.name}`, ms: write, who: 'model' })
    hops.push({ name: s.name, ms: total - write, who: 'tool' })
  }
  const sum = (w: HopWho) => hops.filter((h) => h.who === w).reduce((n, h) => n + h.ms, 0)
  const totalMs = len(turn) + (beforeMs ?? 0)
  const t: Omit<TurnTiming, 'line'> = { totalMs, modelMs: sum('model'), oursMs: sum('ours'), toolMs: sum('tool'), hops, workers: [...workers] }
  return { ...t, line: timingLine(t, turn.start - (beforeMs ?? 0)) }
}

/**
 * The line: totals first (model, our steps, tools), then each hop. Model calls say what they read
 * ("model 1 12s 204k in 99% cached"); a worker says when it was made, up and talking, from his message.
 */
export function timingLine(t: Omit<TurnTiming, 'line'>, from: number): string {
  const pct = (ms: number) => (t.totalMs ? ` (${Math.round((ms / t.totalMs) * 100)}%)` : '')
  const head = `${secs(t.totalMs)}: model ${secs(t.modelMs)}${pct(t.modelMs)}, our steps ${secs(t.oursMs)}${pct(t.oursMs)}, tools ${secs(t.toolMs)}${pct(t.toolMs)}`
  const hop = (h: Hop) => {
    const reads = h.tokensIn != null ? ` ${toks(h.tokensIn)} in${h.tokensCached != null && h.tokensIn ? ` ${Math.round((h.tokensCached / h.tokensIn) * 100)}% cached` : ''}` : ''
    return `${h.name} ${secs(h.ms)}${reads}`
  }
  const worker = (w: WorkerHops) => {
    const bits = [
      w.createdAt != null ? `made +${secs(w.createdAt - from)}` : null,
      w.upMs != null ? `up ${secs(w.upMs)}` : null,
      w.firstWordsMs != null ? `first words ${secs(w.firstWordsMs)}` : null,
      w.firstReportAt != null ? `first report +${secs(w.firstReportAt - from)}` : null,
    ].filter(Boolean)
    return bits.length ? `worker ${bits.join(', ')}` : null
  }
  return [head, ...t.hops.map(hop), ...t.workers.map(worker).filter((x): x is string => !!x)].join(' · ')
}

/** The workers a turn started (its "spawned" links), each with its hops so far. */
export function spawnedHops(links: readonly TraceLink[], traceId: string, spansOf: (traceId: string) => readonly S[] | null): WorkerHops[] {
  const out: WorkerHops[] = []
  for (const l of links) {
    if (l.kind !== 'spawned' || l.from.traceId !== traceId) continue
    const spans = spansOf(l.to.traceId)
    if (spans) out.push(workerHops(l.to.traceId, spans))
  }
  return out
}
