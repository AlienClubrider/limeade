// Insights collectors: everything the hub already sees, written as trace spans (DESIGN-insights.md §3).
//  - Assistant turns: one trace each (turn:assistant:<key>), started by him, a worker's news or the hub.
//  - Worker jobs: one trace per worker (job:<chat id>): its spawn (from the message that led to it to its
//    first words), each turn, its status reports (handoffs, linked to the Assistant turn they woke), and
//    the time it waited on him (approvals, needs-decision) or on something else (paused).
//  - Monitor runs: one trace each (turn:monitor:<id>:<run>).
// Each turn's model calls and tools come from TurnTrace (domain/trace-turn.ts); Claude Code's and Codex's
// own session files add per-call tokens and the start-up context once a turn ends. No prompt or reply
// text is copied: spans point at the messages (refs), commands are masked and cut.

import type { StatusLine } from '../domain/workers.ts'
import type { FleetEvent } from '../domain/fleet.ts'
import { maskSecrets } from '../domain/secret-mask.ts'
import { TurnTrace } from '../domain/trace-turn.ts'
import { spawnedHops, turnTiming } from '../domain/turn-timing.ts'
import type { Span, SpanInput, TraceLink, SpanStatus, StartedBy, TextRef, WaitingOn } from '../domain/traces.ts'
import type { EngineEvent, SessionRecords, TraceSignal, TraceSink } from '../ports.ts'

const TITLE_MAX = 120

export interface TraceCollectorDeps {
  sink: TraceSink
  /** Record traces is on; off: nothing is worked out or read at all. */
  recording: () => boolean
  /** Claude Code's and Codex's session files, for per-call tokens and start-up context. */
  records?: SessionRecords
  now?: () => number
  log?: (line: string) => void
  /** A trace as stored, for the timing line logged once an Assistant turn's tokens are in. */
  detail?: (traceId: string) => { spans: Span[]; links: TraceLink[] } | null
}

/** A turn about to run, as the hub knows it. */
export interface TurnStart {
  chatId: string
  kind: 'assistant' | 'worker' | 'monitor' | 'experiment'
  /** Unique per turn and kept with it, so a turn picked up after a restart carries on its own trace. */
  key: string
  at: number
  /** The agent ("claude", "codex", a registry agent's id) and the model it was asked for. */
  agent: string | null
  model: string | null
  effort?: string | null
  role?: string | null
  startedBy: StartedBy
  /** His message (or the brief) the turn answers. */
  promptId?: string | null
  /** The Assistant's turns: what was asked, for the title (masked, first line). */
  asked?: string | null
  /** Worker news that woke the Assistant. */
  events?: readonly FleetEvent[]
  /** The engine session it resumes (null: a new one). */
  sessionId: string | null
  /** Workers: its name, folder and when it was made. */
  worker?: { slug: string; title: string; folder: string | null; createdAt?: number }
  monitor?: { id: string; name: string; runId: string }
  /** An experiment run: its own job-like trace (exp:<experiment>:<run>), kept out of boards. */
  experiment?: { traceId: string; title: string; folder: string | null; ref: TextRef | null }
  /** A worker's first turn (its brief). */
  first?: boolean
  /** The Assistant's turns: when his message came, and how long the router took on it. */
  askedAt?: number | null
  routerMs?: number | null
  /** A turn picked up after a hub restart: its spans are rebuilt from the engine's replay. */
  resumed?: boolean
}

export interface TurnEnd {
  error?: string | null
  stopped?: boolean
  sessionId?: string | null
  /** The reply message, when there is one. */
  replyId?: string | null
}

/** What a running turn hands its events to. */
export interface TurnTap {
  signal(s: TraceSignal): void
  event(e: EngineEvent): void
  end(r: TurnEnd): void
}

/** The moment a worker was asked for, and the Assistant's turn that asked (when one was running). */
export interface SpawnMark {
  at: number
  from: { traceId: string; turnStart: number; tool: { spanId: string; start: number } | null; brief: { start: number; end: number } | null } | null
}

interface Job {
  traceId: string
  chatId: string
  slug: string
  start: number
  spawn: { start: number; created: number; ready: number | null; words: number | null } | null
  /** The handoff span of its latest report, for the Assistant turn it wakes. */
  handoff: string | null
  wait: { spanId: string; waitingOn: WaitingOn } | null
  /** A wait to start once the running turn ends (it reported mid-turn). */
  waitNext: { waitingOn: WaitingOn; at: number } | null
  outcome: string | null
  reports: number
}

interface Live {
  tracer: TurnTrace
  start: TurnStart
  traceId: string
  spanId: string
  job: Job | null
  first: boolean
  /** How far the engine's session file went when the turn started. */
  from: Promise<number> | null
  waits: Map<string, string>
  /** The turn span's attrs so far (they're written whole). */
  attrs: Record<string, string | number | boolean>
}

/** Who and what a registry agent's id is called in traces ("acp:gemini"); built-ins keep theirs. */
export function engineName(agent: string | null): string | null {
  if (!agent) return null
  return agent === 'claude' || agent === 'codex' ? agent : `acp:${agent}`
}

/** The folder's last part ("my-app"), never a whole path. */
function project(folder: string | null | undefined): string | null {
  return folder ? folder.split('/').filter(Boolean).at(-1) ?? null : null
}

function title(s: string): string {
  const line = maskSecrets(s.split('\n').find((l) => l.trim())?.trim() ?? '')
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
}

/** What a report leaves a worker waiting on, if anything. */
function waitFor(line: StatusLine): WaitingOn | null {
  if (line.state === 'needs-decision' || line.state === 'blocked') return 'you'
  if (line.state === 'paused') return /\bci\b|checks?\b|workflow|pipeline|build/i.test(line.text) ? 'ci' : 'other'
  return null
}

export class TraceCollector {
  private d: TraceCollectorDeps
  private jobs = new Map<string, Job>()
  private live = new Map<string, Live>()
  private approvals = new Map<string, { live: Live; spanId: string }>()
  /** Workers the Assistant just sent a message: their next turn is the Assistant's doing. */
  private told = new Set<string>()
  private now: () => number

  constructor(d: TraceCollectorDeps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  private span(s: SpanInput) {
    this.d.sink.span(s)
  }

  // ---------- turns ----------

  /** A turn starts (or is picked up again); null while traces aren't recorded. */
  turn(t: TurnStart): TurnTap | null {
    if (!this.d.recording()) return null
    const engine = engineName(t.agent)
    let traceId: string
    let spanId: string
    let parentId: string | null
    let job: Job | null = null
    if (t.kind === 'worker') {
      job = this.job(t.chatId, t.worker?.slug ?? t.chatId, t.worker?.createdAt ?? t.at, t)
      // Who it is, again: a job first heard of from a report (after a restart) didn't know.
      // Only what's known: a null would clear what an earlier turn recorded.
      const who = Object.fromEntries(Object.entries({ role: t.role, engine, model: t.model }).filter(([, v]) => v != null))
      this.d.sink.trace({ traceId: job.traceId, ...who, ...(t.worker ? { title: title(t.worker.title), project: project(t.worker.folder) } : {}) })
      this.span({ traceId: job.traceId, spanId: 'job', ...who })
      // Its first turn (the brief) and what the Assistant sends it are the Assistant's; the rest are his.
      if (!t.resumed && (this.told.delete(t.chatId) || t.first)) t = { ...t, startedBy: 'assistant' }
      traceId = job.traceId
      spanId = `turn:${t.key}`
      parentId = 'job'
      this.endWait(job, t.at)
      this.d.sink.trace({ traceId, end: null, status: 'unset' })
      this.span({ traceId, spanId: 'job', end: null })
    } else if (t.kind === 'experiment' && t.experiment) {
      const x = t.experiment
      traceId = x.traceId
      spanId = `turn:${t.key}`
      parentId = 'job'
      this.d.sink.trace({
        traceId, kind: 'job', start: t.at, end: null, status: 'unset', title: title(x.title), role: t.role ?? null, engine, model: t.model,
        project: project(x.folder), startedBy: 'experiment', ref: x.ref,
      })
      this.span({ traceId, spanId: 'job', parentId: null, kind: 'AGENT', op: 'job', name: 'Experiment run', start: t.at, end: null, status: 'unset', role: t.role ?? null, engine, model: t.model, ref: x.ref })
    } else {
      traceId = t.kind === 'monitor' ? `turn:monitor:${t.monitor!.id}:${t.monitor!.runId}` : `turn:assistant:${t.key}`
      spanId = 'turn'
      parentId = null
      if (!t.resumed) {
        this.d.sink.trace({
          traceId, kind: 'turn', start: t.at, end: null, status: 'unset', engine, model: t.model, role: t.role ?? null, chat: t.kind === 'assistant' ? t.chatId : null,
          startedBy: t.startedBy, title: t.kind === 'monitor' ? title(t.monitor!.name) : t.asked ? title(t.asked) : this.newsTitle(t.events),
          ref: t.promptId && t.kind === 'assistant' ? { kind: 'message', chat: t.chatId, id: t.promptId } : null,
        })
      }
    }
    const tracer = new TurnTrace({ traceId, spanId, parentId, engine, model: t.model, role: t.role ?? null, effort: t.effort ?? null }, (s) => this.span(s))
    const ref: TextRef | null = t.promptId ? { kind: 'message', chat: t.chatId, id: t.promptId } : null
    const before = t.askedAt != null && t.at >= t.askedAt ? t.at - t.askedAt : null
    const attrs = {
      startedBy: t.startedBy, ...(t.monitor ? { monitor: t.monitor.id, run: t.monitor.runId } : {}),
      ...(before != null ? { beforeMs: before } : {}), ...(t.routerMs != null ? { routerMs: t.routerMs } : {}),
    }
    tracer.begin(t.at, { attrs, ...(ref ? { ref } : {}) })
    const live: Live = {
      tracer, start: t, traceId, spanId, job, first: true, waits: new Map(), attrs,
      from: t.sessionId && this.d.records && t.agent ? this.d.records.mark(t.agent, t.sessionId).catch(() => 0) : null,
    }
    this.live.set(t.chatId, live)
    if (t.kind === 'assistant' && !t.resumed) this.linkNews(t, traceId)
    return {
      signal: (s) => this.onSignal(live, s),
      event: (e) => {
        if (!live.tracer.detailed) this.firstWords(live, e.type === 'text' || e.type === 'step' ? this.now() : null)
        live.tracer.event(e, this.now())
      },
      end: (r) => this.endTurn(live, r),
    }
  }

  private newsTitle(events: readonly FleetEvent[] | undefined): string {
    if (!events?.length) return 'Assistant'
    return title(`News from ${[...new Set(events.map((e) => e.slug))].join(', ')}`)
  }

  /** The Assistant woken by workers' reports: each report caused this turn. */
  private linkNews(t: TurnStart, traceId: string) {
    for (const e of t.events ?? []) {
      if (e.kind !== 'reported') continue
      const job = [...this.jobs.values()].find((j) => j.slug === e.slug)
      if (job?.handoff) this.d.sink.link({ from: { traceId: job.traceId, spanId: job.handoff }, to: { traceId, spanId: 'turn' }, kind: 'caused' })
    }
  }

  private onSignal(live: Live, s: TraceSignal) {
    // The runtime is up (its session open): time before it is ours, not the model's.
    if (s.type === 'ready' && live.attrs.upMs === undefined) {
      live.attrs = { ...live.attrs, upMs: Math.max(0, s.at - live.start.at) }
      this.span({ traceId: live.traceId, spanId: live.spanId, attrs: live.attrs })
    }
    const spawn = live.first ? live.job?.spawn : null
    if (spawn && s.type === 'ready' && spawn.ready === null) {
      spawn.ready = s.at
      this.span({ traceId: live.traceId, spanId: 'spawn/engine', parentId: 'spawn', kind: 'CHAIN', op: 'step', name: 'Engine up', start: spawn.created, end: Math.max(s.at, spawn.created), status: 'ok' })
    }
    if (s.type === 'output' || s.type === 'tool') this.firstWords(live, s.at)
    live.tracer.signal(s)
  }

  /** The worker's first output after its spawn: the spawn is over. */
  private firstWords(live: Live, at: number | null) {
    const job = live.job
    if (at === null || !live.first || !job?.spawn || job.spawn.words !== null) return
    live.first = false
    const sp = job.spawn
    sp.words = at
    const from = sp.ready ?? sp.created
    if (this.d.log) {
      const up = sp.ready != null ? ` · up ${((sp.ready - sp.created) / 1000).toFixed(1)}s` : ''
      this.d.log(`timing: worker ${job.slug} made +${((sp.created - sp.start) / 1000).toFixed(1)}s${up} · first words ${((at - from) / 1000).toFixed(1)}s · ${((at - sp.start) / 1000).toFixed(1)}s from the Assistant turn's start`)
    }
    this.span({ traceId: job.traceId, spanId: 'spawn/words', parentId: 'spawn', kind: 'CHAIN', op: 'step', name: 'First words', start: from, end: Math.max(at, from), status: 'ok' })
    this.span({ traceId: job.traceId, spanId: 'spawn', end: Math.max(at, sp.start), status: 'ok' })
  }

  private endTurn(live: Live, r: TurnEnd) {
    if (this.live.get(live.start.chatId) === live) this.live.delete(live.start.chatId)
    const at = this.now()
    for (const [id, spanId] of live.waits) {
      this.span({ traceId: live.traceId, spanId, end: at })
      this.approvals.delete(id)
    }
    const status: SpanStatus = r.error && !r.stopped ? 'error' : 'ok'
    const reply: TextRef | null = r.replyId ? { kind: 'message', chat: live.start.chatId, id: r.replyId } : null
    if (r.stopped) live.attrs = { ...live.attrs, stopped: true }
    live.tracer.end(at, status, { reply, attrs: live.attrs })
    const job = live.job
    if (job) {
      // A turn that ended before its first words: the spawn ends with it.
      if (live.first && job.spawn && job.spawn.words === null) this.firstWords(live, at)
      this.span({ traceId: job.traceId, spanId: 'job', end: at, status: job.outcome === 'failed' ? 'error' : 'ok' })
      this.d.sink.trace({ traceId: job.traceId, end: at, status: job.outcome === 'failed' ? 'error' : 'ok' })
      if (job.waitNext) {
        this.startWait(job, Math.max(job.waitNext.at, at), job.waitNext.waitingOn)
        job.waitNext = null
      }
    } else {
      if (live.start.kind === 'experiment') this.span({ traceId: live.traceId, spanId: 'job', end: at, status })
      this.d.sink.trace({ traceId: live.traceId, end: at, status, ...(live.tracer.reportedModel ? { model: live.tracer.reportedModel } : {}) })
    }
    void this.extras(live, r.sessionId ?? live.start.sessionId)
  }

  /** Per-call tokens and a new session's start-up context, from the engine's own files. */
  private async extras(live: Live, sessionId: string | null) {
    const agent = live.start.agent
    if (!sessionId || !agent || !this.d.records || !this.d.recording()) {
      live.tracer.finishTokens(null)
      return this.logTiming(live)
    }
    try {
      const from = live.from && live.start.sessionId === sessionId ? await live.from : 0
      const rec = await this.d.records.read(agent, sessionId, from)
      // Only this turn's calls (a record read from its start, when its end wasn't known, holds earlier ones).
      const calls = (rec?.calls ?? []).filter((c) => !c.at || c.at >= live.start.at - 1000)
      live.tracer.finishTokens(calls.length ? calls : null)
      // What the session started with: only for a session this turn started.
      if (rec?.startup && !live.start.sessionId) {
        const attrs = { ...live.attrs }
        if (rec.startup.tokens) attrs.startupTokens = rec.startup.tokens
        for (const [k, v] of Object.entries(rec.startup.parts)) if (v) attrs[`startup.${k}`] = v
        live.attrs = attrs
        this.span({ traceId: live.traceId, spanId: live.spanId, attrs })
      }
    } catch (err) {
      this.d.log?.(`insights: couldn't read ${agent}'s session record: ${(err as Error).message}`)
      live.tracer.finishTokens(null)
    }
    this.logTiming(live)
  }

  /** The Assistant turn's timing line (hub log), once its tokens are in. */
  private logTiming(live: Live) {
    if (live.start.kind !== 'assistant' || !this.d.detail || !this.d.log) return
    try {
      const d = this.d.detail(live.traceId)
      if (!d) return
      const timing = turnTiming(d.spans, spawnedHops(d.links, live.traceId, (id) => this.d.detail!(id)?.spans ?? null))
      if (timing) this.d.log(`timing: ${live.traceId} ${timing.line}`)
    } catch (err) {
      this.d.log(`insights: couldn't work out the timing line: ${(err as Error).message}`)
    }
  }

  // ---------- workers ----------

  /**
   * A worker's job, written the first time this hub hears of it. One the hub knew before a restart is
   * written again from its chat's creation time (so its start moves to then, not to now).
   */
  private job(chatId: string, slug: string, at: number, t?: Pick<TurnStart, 'role' | 'agent' | 'model' | 'worker'>): Job {
    let job = this.jobs.get(chatId)
    if (job) return job
    job = { traceId: `job:${chatId}`, chatId, slug, start: at, spawn: null, handoff: null, wait: null, waitNext: null, outcome: null, reports: 0 }
    this.jobs.set(chatId, job)
    this.d.sink.trace({
      traceId: job.traceId, kind: 'job', start: at, end: null, status: 'unset', title: title(t?.worker?.title ?? slug), role: t?.role ?? null,
      engine: engineName(t?.agent ?? null), model: t?.model ?? null, project: project(t?.worker?.folder), chat: chatId, worker: slug, startedBy: 'assistant',
    })
    this.span({ traceId: job.traceId, spanId: 'job', parentId: null, kind: 'AGENT', op: 'job', name: title(t?.worker?.title ?? slug), start: at, end: null, status: 'unset', role: t?.role ?? null, engine: engineName(t?.agent ?? null), model: t?.model ?? null })
    return job
  }

  /** The Assistant is about to start a worker: when, and the turn (and its fleet start call) asking for it. */
  spawnMark(): SpawnMark {
    const at = this.now()
    const a = this.live.get('assistant')
    if (!a || !this.d.recording()) return { at, from: null }
    const tools = a.tracer.runningTools()
    const tool = tools.find((x) => /\bfleet\s+start\b|\bagent-session\b/.test(x.detail ?? '')) ?? tools.at(-1) ?? null
    const brief = tool ? [...a.tracer.calls()].reverse().find((c) => c.end !== null && c.end <= tool.start + 1) ?? null : null
    return {
      at,
      from: {
        traceId: a.traceId, turnStart: a.start.at,
        tool: tool ? { spanId: tool.spanId, start: tool.start } : null,
        brief: brief ? { start: brief.start, end: brief.end! } : null,
      },
    }
  }

  /** A worker was made: its job trace, its spawn so far, the link from the turn that asked for it. */
  workerStarted(mark: SpawnMark, w: { chatId: string; slug: string; title: string; role: string | null; agent: string | null; model: string | null; folder: string | null; briefId: string | null; escalates?: string | null }) {
    if (!this.d.recording()) return
    const created = this.now()
    const start = mark.from?.turnStart ?? mark.at
    const job = this.job(w.chatId, w.slug, start, { role: w.role, agent: w.agent, model: w.model, worker: { slug: w.slug, title: w.title, folder: w.folder } })
    job.start = Math.min(job.start, start)
    const tid = job.traceId
    this.d.sink.trace({
      traceId: tid, start: job.start, title: title(w.title), role: w.role, engine: engineName(w.agent), model: w.model, project: project(w.folder), worker: w.slug,
      startedBy: 'assistant', ...(w.briefId ? { ref: { kind: 'message', chat: w.chatId, id: w.briefId } } : {}),
    })
    this.span({ traceId: tid, spanId: 'job', start: job.start, ...(w.briefId ? { ref: { kind: 'message', chat: w.chatId, id: w.briefId } } : {}) })
    const sp = job.spawn ?? { start, created, ready: null, words: null }
    job.spawn = sp
    this.span({ traceId: tid, spanId: 'spawn', parentId: 'job', kind: 'AGENT', op: 'spawn', name: 'Spawn', start, end: sp.words, status: sp.words ? 'ok' : 'unset', role: w.role, engine: engineName(w.agent), model: w.model })
    const b = mark.from?.brief
    if (b) this.span({ traceId: tid, spanId: 'spawn/brief', parentId: 'spawn', kind: 'LLM', op: 'llm', name: 'Brief', start: b.start, end: b.end, status: 'ok', role: 'assistant', attrs: { assistant: true } })
    const fs = mark.from?.tool?.start ?? mark.at
    this.span({ traceId: tid, spanId: 'spawn/start', parentId: 'spawn', kind: 'TOOL', op: 'tool', name: 'fleet start', tool: 'fleet start', category: 'delegate', start: Math.min(fs, created), end: created, status: 'ok' })
    if (mark.from?.tool) this.d.sink.link({ from: { traceId: mark.from.traceId, spanId: mark.from.tool.spanId }, to: { traceId: tid, spanId: 'spawn' }, kind: 'spawned' })
    if (w.escalates) {
      const old = [...this.jobs.values()].find((j) => j.slug === w.escalates)
      if (old) this.d.sink.link({ from: { traceId: old.traceId, spanId: 'job' }, to: { traceId: tid, spanId: 'job' }, kind: 'resumed' })
    }
  }

  /** The Assistant sent a worker a message (an answer, a restart): its next turn is started by the Assistant. */
  workerTold(chatId: string) {
    if (this.d.recording()) this.told.add(chatId)
  }

  /** A worker's status report: a handoff span, its outcome, and what it now waits on. */
  workerReported(w: { chatId: string; slug: string; index: number; busy: boolean; createdAt?: number }, line: StatusLine) {
    if (!this.d.recording()) return
    const at = Date.parse(line.at) || this.now()
    const job = this.job(w.chatId, w.slug, w.createdAt ?? at)
    const spanId = `handoff:${w.index}`
    this.span({ traceId: job.traceId, spanId, parentId: 'job', kind: 'AGENT', op: 'handoff', name: line.state, start: at, end: at, status: line.state === 'failed' ? 'error' : 'ok', report: line.state, ref: { kind: 'report', worker: w.slug, index: w.index } })
    job.handoff = spanId
    if (line.state !== 'working') {
      job.outcome = line.state
      this.d.sink.trace({ traceId: job.traceId, outcome: line.state, ...(line.state === 'failed' ? { status: 'error' } : line.state === 'done' ? { status: 'ok' } : {}) })
    }
    const on = waitFor(line)
    if (!on) return
    if (w.busy) job.waitNext = { waitingOn: on, at }
    else this.startWait(job, at, on)
  }

  /** It was stopped: whatever it waited on is over. */
  workerStopped(chatId: string) {
    const job = this.jobs.get(chatId)
    if (!job || !this.d.recording()) return
    const at = this.now()
    this.endWait(job, at)
    job.waitNext = null
    if (!job.outcome || job.outcome === 'working' || job.outcome === 'paused' || job.outcome === 'needs-decision' || job.outcome === 'blocked') job.outcome = 'stopped'
    this.d.sink.trace({ traceId: job.traceId, outcome: job.outcome, ...(this.live.get(chatId) ? {} : { end: at }) })
  }

  private startWait(job: Job, at: number, waitingOn: WaitingOn) {
    this.endWait(job, at)
    const spanId = `wait:${++job.reports}`
    job.wait = { spanId, waitingOn }
    this.span({ traceId: job.traceId, spanId, parentId: 'job', kind: 'CHAIN', op: 'wait', name: waitingOn === 'you' ? 'Waiting on you' : waitingOn === 'ci' ? 'Waiting on CI' : 'Waiting', start: at, end: null, status: 'unset', waitingOn })
  }

  private endWait(job: Job, at: number) {
    if (!job.wait) return
    this.span({ traceId: job.traceId, spanId: job.wait.spanId, end: at, status: 'ok' })
    job.wait = null
  }

  // ---------- approvals ----------

  /** A turn asks him to approve something: it waits on him until he answers (or the turn ends). */
  approval(chatId: string, id: string) {
    const live = this.live.get(chatId)
    if (!live || !this.d.recording()) return
    const spanId = `${live.spanId}/wait:${id}`
    live.waits.set(id, spanId)
    this.approvals.set(id, { live, spanId })
    this.span({ traceId: live.traceId, spanId, parentId: live.spanId, kind: 'CHAIN', op: 'wait', name: 'Approval', start: this.now(), end: null, status: 'unset', waitingOn: 'you' })
  }

  approvalDone(id: string, decision: string) {
    const a = this.approvals.get(id)
    if (!a) return
    this.approvals.delete(id)
    a.live.waits.delete(id)
    this.span({ traceId: a.live.traceId, spanId: a.spanId, end: this.now(), status: 'ok', attrs: { decision } })
  }
}

