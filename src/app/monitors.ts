// Monitors: recurring, unattended agent jobs the Assistant sets up. Each firing runs one agent turn (no
// chat, nobody to approve anything) and keeps its outcome, a one-line summary, the brief it got and the full
// log, which the Monitors page shows as a conversation. Runs that fail or need the user put one item in the
// bell (with a notification) that opens the run there; runs that went fine stay quiet. A run's failures are
// the monitor's own: the Assistant hears only what the run asks or hands it, and a monitor failing
// FAILING_AFTER runs in a row (once). A run cut short by the computer sleeping, going offline or the hub
// restarting is interrupted, not failed, and runs again once. The schedule lives in the monitor's file, so a
// restarted hub carries on from it.

import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  AFTER_REPORT_MS, ASLEEP_AFTER_MS, FAILING_AFTER, RETRY_AFTER_MS, addRun, failStreak, lastRun, monitorProblems, networkLoss, statusReport, latestSession, monitorId, monitorNote, nextDue, recentReplies, repliesNote, runConversation, runMarkId, runOutcome, runThreadMessages, threadPrimer, triggerFrom,
  type Monitor, type MonitorRun, type Trigger,
} from '../domain/monitors.ts'
import { type CheckRunner, type EngineEvent, type MonitorStore, type MonitorThreads, type MonitorTurn, type MonitorTurnResult, type MonitorTurns, type WorkerReport } from '../ports.ts'
import type { AcpMcpServer } from '../domain/agent-mcp.ts'
import { askLine, doneLine } from '../domain/control-tools.ts'
import { proofLine } from '../domain/proof.ts'
import type { ProofContext } from './proof.ts'
import { reportsToAssistant } from '../domain/fleet.ts'
import { HubError } from './conversations.ts'
import { isAuthFailure } from '../domain/claude-health.ts'
import type { Message } from '../domain/chat.ts'
import { parseModelId } from '../domain/models.ts'
import type { TraceCollector } from './trace-collector.ts'

interface Deps {
  store: MonitorStore
  turns: MonitorTurns
  /** Each monitor's thread of runs and replies; none: runs are only on their own pages. */
  threads?: MonitorThreads
  checks: CheckRunner
  /** The bell: a failed or needs-you run of a monitor (null clears its item, when it is deleted). */
  alert: (monitorId: string, a: { runId: string; title: string; body: string } | null) => Promise<void>
  /** The real path of a folder under home, or null. */
  resolveFolder: (path: string) => Promise<string | null>
  defaultFolder: string
  /** Whether an agent ("apologist") exists to run as. */
  hasAgent?: (name: string) => Promise<boolean>
  /** A run failed because Claude's credential didn't work (the sign-in check takes it from here). */
  authFailed?: (m: { id: string; name: string }) => void
  /** Insights: each run as a trace, and what it runs on (the Assistant's agent and model). */
  traces?: TraceCollector | null
  runsOn?: () => { agent?: string; model: string; effort: string }
  /** The `limeade` server (worker toolset) for one of its sessions: a run ("run:<id>") or its thread's chat. */
  controlServer?: (id: string, chatId: string) => AcpMcpServer | null
  /** One event for the Assistant (events.log). */
  tell?: (slug: string, kind: string, text: string) => Promise<void>
  /** A fleet slug's `fleet status` lines (status/<slug>.status). */
  statusLines?: (slug: string) => Promise<{ at: string; state: string; text: string }[]>
  now?: () => number
  log?: (line: string) => void
}

/** A run going now: how to stop it and what it has said so far. */
interface Live {
  runId: string
  ctl: AbortController
  /** The log so far: the reply's text with each step on its own line. */
  log: string
  askedApproval: boolean
  /** Its last report through the tools that wasn't "working": the run's outcome. */
  reported: WorkerReport | null
  /** Why it was cut short when it was interrupted (the computer slept): it runs again, it didn't fail. */
  interrupted: string | null
  /** Stopped because it had already asked or given up and didn't end by itself: its report is its outcome. */
  settled: boolean
  afterReport: ReturnType<typeof setTimeout> | null
}

export type RunView = Omit<MonitorRun, 'handle'>

export interface MonitorSummary {
  id: string
  name: string
  /** One plain line on what it does; '' when none was given. */
  description: string
  agent: string | null
  trigger: Trigger
  enabled: boolean
  nextRunAt: string | null
  lastRun: RunView | null
}

export interface MonitorDetail extends MonitorSummary {
  instructions: string
  cwd: string
  createdAt: string
  runs: RunView[]
}

const DECLINED = 'This is an unattended monitor run: nobody can approve this. Do without it, or end with a NEEDS-YOU: line saying what you needed.'

/**
 * Events: 'monitors' {id} whenever a monitor or one of its runs changes.
 */
export class Monitors extends EventEmitter {
  private d: Deps
  private all = new Map<string, Monitor>()
  private live = new Map<string, Live>()
  private checking = new Set<string>()
  private ticking = false
  private nudge: ReturnType<typeof setTimeout> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  /** When the clock was last looked at (heartbeat), to see a computer that slept. */
  private lastBeat: number | null = null
  /** Threads being made, so two callers never make two. */
  private making = new Map<string, Promise<string>>()

  constructor(d: Deps) {
    super()
    this.d = d
  }

  private now() {
    return this.d.now?.() ?? Date.now()
  }

  private iso(ms = this.now()) {
    return new Date(ms).toISOString()
  }

  /** Reads the monitors; runs an earlier hub left going are picked up again, or marked as cut off. */
  async load(): Promise<void> {
    for (const m of await this.d.store.list()) {
      this.all.set(m.id, m)
      if (m.enabled && !m.nextRunAt) m.nextRunAt = this.iso(nextDue(m.trigger, new Date(this.now())).getTime())
      for (const run of m.runs.filter((r) => r.status === 'running')) {
        if (run.handle && !this.live.has(m.id)) this.execute(m, run, '', run.handle)
        else await this.finish(m, run, this.interruption(m, run, 'the hub restarted during this run'), '')
      }
    }
  }

  /** Looks for due monitors every `everyMs` (default 15 s). */
  start(everyMs = 15_000): void {
    this.timer ??= setInterval(() => void this.heartbeat().catch((err) => this.say(`monitors: ${(err as Error).message}`)), everyMs)
  }

  /**
   * The regular look: a gap since the last one far longer than the interval means the computer slept (a
   * laptop's lid closed) or the hub was frozen. Runs going across it have lost their connections: they are
   * stopped as interrupted and run again, rather than hanging until their time limit and counting as failed.
   */
  async heartbeat(): Promise<void> {
    const now = this.now()
    const slept = this.lastBeat !== null && now - this.lastBeat > ASLEEP_AFTER_MS
    this.lastBeat = now
    if (slept) {
      for (const live of this.live.values()) {
        live.interrupted ??= 'the computer was asleep'
        live.ctl.abort()
      }
    }
    await this.tick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private say(line: string) {
    ;(this.d.log ?? console.log)(line)
  }

  /** Fires every monitor that is due: a schedule whose time came, a check whose output changed. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const now = this.now()
      const checks: Promise<void>[] = []
      for (const m of this.all.values()) {
        // An interrupted run's one retry (dropped when paused); its schedule carries on as before.
        if (m.retryAt && Date.parse(m.retryAt) <= now) {
          m.retryAt = null
          if (m.enabled && !this.live.has(m.id)) await this.fire(m, 'retry')
          await this.save(m)
        }
        if (!m.enabled || !m.nextRunAt || Date.parse(m.nextRunAt) > now) continue
        // A run missed while the hub was off happens once, now; the next one counts from now.
        m.nextRunAt = this.iso(nextDue(m.trigger, new Date(now)).getTime())
        if (m.trigger.kind === 'check') checks.push(this.check(m))
        else await this.fire(m, 'schedule')
        await this.save(m)
      }
      await Promise.all(checks)
    } finally {
      this.ticking = false
    }
  }

  /** Runs the check; the job runs when its output differs from last time (the first look only records it). */
  private async check(m: Monitor): Promise<void> {
    if (m.trigger.kind !== 'check' || this.checking.has(m.id)) return
    this.checking.add(m.id)
    try {
      const { command } = m.trigger.spec
      const r = await this.d.checks.run(command, m.cwd)
      if (r.error) return this.say(`monitor ${m.id}: check didn't run: ${r.error}`)
      const hash = createHash('sha256').update(r.output).digest('hex')
      const before = m.lastCheck
      if (before === hash || !this.all.has(m.id)) return
      m.lastCheck = hash
      if (before) await this.fire(m, 'check', `The check \`${command}\` now prints:\n${r.output.slice(0, 4000) || '(nothing)'}`)
      await this.save(m)
    } finally {
      this.checking.delete(m.id)
    }
  }

  /** Starts a run, or notes a skipped one when the last is still going. */
  private async fire(m: Monitor, reason: NonNullable<MonitorRun['reason']>, context = ''): Promise<MonitorRun> {
    const going = this.live.get(m.id)
    if (going) {
      const since = m.runs.find((r) => r.id === going.runId)?.startedAt
      const skipped: MonitorRun = { id: randomUUID().slice(0, 8), status: 'skipped', startedAt: this.iso(), endedAt: this.iso(), summary: `Skipped: the last run was still going${since ? ` (since ${since})` : ''}`, reason }
      await this.keep(m, skipped)
      await this.toThread(m, skipped, '').catch(() => undefined)
      return skipped
    }
    const run: MonitorRun = { id: randomUUID().slice(0, 8), status: 'running', startedAt: this.iso(), endedAt: null, summary: 'Running', reason }
    await this.keep(m, run)
    const prompt = context ? `${m.instructions}\n\n${context}` : m.instructions
    // The brief opens the run's conversation on the Monitors page.
    await this.d.store.writePrompt(m.id, run.id, prompt).catch((err) => this.say(`monitor ${m.id}: couldn't keep the brief: ${(err as Error).message}`))
    this.execute(m, run, prompt)
    return run
  }

  /** Adds a run to the monitor's history (dropping the oldest past 50, with their logs). */
  private async keep(m: Monitor, run: MonitorRun) {
    for (const old of addRun(m, run)) await this.d.store.removeLog(m.id, old.id).catch(() => undefined)
    await this.save(m)
  }

  /** Runs the turn (or follows one an earlier hub started) to its end, then records how it went. */
  private execute(m: Monitor, run: MonitorRun, prompt: string, handle?: string): void {
    const live: Live = { runId: run.id, ctl: new AbortController(), log: '', askedApproval: false, reported: null, interrupted: null, settled: false, afterReport: null }
    this.live.set(m.id, live)
    const on = this.d.runsOn?.()
    const tap = this.d.traces?.turn({
      chatId: `monitor:${m.id}`, kind: 'monitor', key: run.id, at: Date.parse(run.startedAt) || Date.now(), agent: on?.agent ?? 'claude',
      model: (on && parseModelId(on.model)?.name) ?? null, effort: on?.effort ?? null, role: m.agent, startedBy: 'monitor', sessionId: null,
      monitor: { id: m.id, name: m.name, runId: run.id }, ...(handle ? { resumed: true } : {}),
    }) ?? null
    const controlPlane = this.d.controlServer?.(m.id, runChat(run.id)) ?? null
    const t: MonitorTurn = {
      prompt,
      cwd: m.cwd,
      agent: m.agent,
      note: [monitorNote(m.name, !!controlPlane), repliesNote(this.replies(m))].filter(Boolean).join('\n\n'),
      ...(controlPlane ? { controlPlane } : {}),
      // `fleet status` from the run lands in status/monitor-<id>.status; the run's end reads it (fromFleetStatus).
      env: { FLEET_SLUG: monitorEventSlug(m.id) },
      signal: live.ctl.signal,
      onEvent: (e) => {
        tap?.event(e)
        this.onEvent(live, e)
      },
      ...(tap ? { onTrace: tap.signal } : {}),
      onStart: (h) => {
        run.handle = h
        void this.save(m).catch(() => undefined)
      },
    }
    void (async () => {
      let result: MonitorTurnResult | null
      try {
        result = handle ? await this.d.turns.reattach(handle, t) : await this.d.turns.run(t)
      } catch (err) {
        result = { text: '', sessionId: null, error: (err as Error).message }
      }
      if (!result) result = { text: '', sessionId: null, error: 'The hub restarted during this run and it could not be picked up' }
      if (live.afterReport) clearTimeout(live.afterReport)
      tap?.end({ error: result.error ?? null, stopped: live.ctl.signal.aborted, sessionId: result.sessionId })
      if (live.settled) delete result.error
      // Cut short by sleep, the network or a restart: not a failure of its job.
      const lost = live.interrupted ?? (result.error && !live.reported && !live.ctl.signal.aborted && !isAuthFailure(result.error) ? networkLoss(result.error) : null)
      if (live.ctl.signal.aborted && !result.error && !live.settled) result.error = 'Stopped'
      // Engines that don't stream (or not all of it) still hand back the reply: the log ends with it.
      const reply = result.text.trim()
      if (reply && !live.log.trimEnd().endsWith(reply)) live.log = live.log.trim() ? `${live.log.trimEnd()}\n\n${reply}` : reply
      if (!live.reported) await this.fromFleetStatus(m, run).catch((err) => this.say(`monitor ${m.id}: couldn't read its fleet status: ${(err as Error).message}`))
      const outcome = lost ? this.interruption(m, run, lost)
        : live.reported && !result.error ? reportedOutcome(live.reported) : runOutcome(result.text || live.log, result.error, live.askedApproval)
      const log = lost ? `${live.log}\n\nInterrupted: ${lost}`.trim() : result.error ? `${live.log}\n\n${result.error}`.trim() : live.log
      if (this.live.get(m.id) === live) this.live.delete(m.id)
      // Only the turn's error, never what the run itself wrote (a monitor may well talk about sign-ins).
      if (result.error && isAuthFailure(result.error)) this.d.authFailed?.({ id: m.id, name: m.name })
      if (result.sessionId && result.ranOn) run.session = { id: result.sessionId, ...result.ranOn }
      // A run that errored stays the monitor's own news (its runs, its thread, the bell): see finish.
      await this.finish(m, run, outcome, log)
    })().catch((err) => this.say(`monitor ${m.id}: ${(err as Error).message}`))
  }

  private onEvent(live: Live, e: EngineEvent) {
    if (e.type === 'text') live.log += e.text
    else if (e.type === 'step') live.log += `\n› ${e.step.label ?? `${e.step.tool} ${e.step.text}`.trim()}\n`
    else if (e.type === 'resumed') live.log = e.text + e.steps.map((s) => `\n› ${s.label ?? s.tool}`).join('')
    else if (e.type === 'approval') {
      live.askedApproval = true
      live.log += `\n› Wanted approval for ${e.request.text || e.request.tool} (declined: nobody to ask)\n`
      e.answer('no', DECLINED)
    } else return
    // The detail page reads the log as it grows; tell it now and then, not on every step.
    if (e.type !== 'text' && !this.nudge) {
      this.nudge = setTimeout(() => {
        this.nudge = null
        this.emit('monitors', { id: null })
      }, 2000)
      this.nudge.unref?.()
    }
  }

  private async finish(m: Monitor, run: MonitorRun, outcome: { status: MonitorRun['status']; summary: string }, log: string) {
    run.status = outcome.status
    run.summary = outcome.summary
    run.endedAt = this.iso()
    delete run.handle
    if (!this.all.has(m.id)) return // deleted while it ran
    await this.d.store.writeLog(m.id, run.id, log)
    await this.save(m)
    // Into its thread before the bell, so the bell's item finds it there.
    await this.toThread(m, run, log).catch((err) => this.say(`monitor ${m.id}: couldn't add the run to its thread: ${(err as Error).message}`))
    if (run.status === 'failed' || run.status === 'needs-you') {
      const title = `${m.name}: ${run.status === 'failed' ? 'failed' : 'needs you'}`
      await this.d.alert(m.id, { runId: run.id, title, body: run.summary }).catch((err) => this.say(`monitor ${m.id}: couldn't alert: ${(err as Error).message}`))
    }
    // Failing again and again is the Assistant's news, once per streak (sign-in failures are the sign-in check's).
    if (run.status === 'failed' && failStreak(m.runs) === FAILING_AFTER && !isAuthFailure(run.summary)) {
      await this.tellAssistant(m, 'failing', `failed ${FAILING_AFTER} runs in a row, latest: ${run.summary}. It keeps its schedule; each run is on the Monitors page. Look into it or tell the user once; you won't hear again until it has run fine.`, run.id)
    }
  }

  /** An interrupted run's outcome; it runs again in a minute, unless it was that retry already. */
  private interruption(m: Monitor, run: MonitorRun, why: string): { status: MonitorRun['status']; summary: string } {
    const again = run.reason !== 'retry' && m.enabled
    if (again) m.retryAt = this.iso(this.now() + RETRY_AFTER_MS)
    return { status: 'interrupted', summary: `Interrupted: ${why}. ${again ? 'It runs again in a minute.' : 'It runs again at its next time.'}` }
  }

  /** Open monitor problems for a fresh Assistant session (see monitorProblems). */
  problems(bellOpen: (id: string) => boolean): string[] {
    return monitorProblems([...this.all.values()], bellOpen)
  }

  // ---------- reports through the worker tools ----------

  /** Whether a session of this monitor may still call its tools: the run going now, or its thread's chat. */
  isOpen(id: string, chatId: string): boolean {
    const m = this.all.get(id)
    if (!m) return false
    if (chatId.startsWith('run:')) return this.live.get(id)?.runId === chatId.slice(4)
    return !!m.threadId && m.threadId === chatId
  }

  /** What the proof check on a done needs: its folder and when this run (or the user's last word in its thread) started. */
  proofContext(id: string, chatId: string): ProofContext | null {
    if (!this.isOpen(id, chatId)) return null
    const m = this.find(id)
    const runId = chatId.startsWith('run:') ? chatId.slice(4) : null
    const since = runId
      ? m.runs.find((r) => r.id === runId)?.startedAt
      : [...(this.d.threads?.messages(chatId) ?? [])].reverse().find((x) => x.role === 'user')?.at
    return { slug: id, folder: m.cwd, startedAt: since ? Date.parse(since) || 0 : 0, brief: '' }
  }

  /** A report from one of its sessions: a run keeps it as its outcome; one that needs him goes to the Assistant now. */
  async report(id: string, chatId: string, r: WorkerReport): Promise<void> {
    if (!this.isOpen(id, chatId)) throw new HubError(404, 'This monitor run has ended')
    const m = this.find(id)
    const text = (r.state === 'done' ? doneLine(r.outcome, r.leftOpen, r.links) : r.state === 'needs-decision' ? askLine(r.question, r.options) : r.text.replace(/\s+/g, ' ').trim()).slice(0, 2000)
    if (!text) throw new HubError(400, 'Say something')
    const live = chatId.startsWith('run:') ? this.live.get(id) : undefined
    if (live && r.state !== 'working') live.reported = r
    // Asked or gave up: nobody answers during a run, so one that doesn't end by itself is stopped soon after.
    if (live && (r.state === 'needs-decision' || r.state === 'failed' || r.state === 'blocked') && !live.afterReport) {
      live.afterReport = setTimeout(() => {
        live.settled = true
        live.ctl.abort()
      }, AFTER_REPORT_MS)
      live.afterReport.unref?.()
    }
    const proof = r.state === 'done' && r.proof ? ` | ${proofLine({ ...r.proof, line: text })}` : ''
    // From a run, only what the user must act on or what it hands over (ask, done); its failures are its own.
    const runNews = !chatId.startsWith('run:') || r.state === 'needs-decision' || r.state === 'done'
    if (runNews && reportsToAssistant(r.state, text)) await this.tellAssistant(m, 'reported', `${r.state}: ${text}${proof}`, live?.runId)
  }

  /** The run's last `fleet status` line that isn't working (the tools' fallback), reported as if through them. */
  private async fromFleetStatus(m: Monitor, run: MonitorRun): Promise<void> {
    if (!this.d.statusLines) return
    const since = Math.floor(Date.parse(run.startedAt) / 1000) * 1000
    const line = (await this.d.statusLines(monitorEventSlug(m.id))).filter((l) => Date.parse(l.at) >= since && l.state !== 'working').at(-1)
    if (line) await this.report(m.id, runChat(run.id), statusReport(line))
  }

  private async tellAssistant(m: Monitor, kind: string, text: string, runId?: string) {
    if (!this.d.tell) return
    await this.d.tell(monitorEventSlug(m.id), kind, `${text} [monitor "${m.name}"${runId ? `, run ${runId}` : ', its thread'}]`)
      .catch((err) => this.say(`monitor ${m.id}: couldn't tell the Assistant: ${(err as Error).message}`))
  }

  // ---------- its thread ----------

  /** What the user said in its thread lately ('' with no thread or no replies). */
  private replies(m: Monitor): string {
    const msgs = m.threadId ? this.d.threads?.messages(m.threadId) : null
    return msgs ? recentReplies(msgs) : ''
  }

  /** A finished run into the thread; a monitor without one gets it now, with all its runs. */
  private async toThread(m: Monitor, run: MonitorRun, log: string) {
    const threads = this.d.threads
    if (!threads || !this.all.has(m.id)) return
    const id = m.threadId && threads.messages(m.threadId) ? m.threadId : await this.making.get(m.id)
    // None yet: made now, with every run kept (this one too).
    if (!id) return void (await this.thread(m.id))
    if (threads.messages(id)?.some((x) => x.id === runMarkId(run.id))) return
    const prompt = run.status === 'skipped' ? null : await this.d.store.readPrompt(m.id, run.id)
    if (await threads.addRun(id, runThreadMessages(run, log, prompt), run.session ?? null)) return
    delete m.threadId // deleted from under it: a new one, with every run
    await this.thread(m.id)
  }

  /** The monitor's thread id, made the first time (with every run it has kept, oldest first). */
  async thread(id: string): Promise<string> {
    const m = this.find(id)
    const threads = this.d.threads
    if (!threads) throw new HubError(404, 'Monitors have no threads here')
    if (m.threadId && threads.messages(m.threadId)) return m.threadId
    const going = this.making.get(id)
    if (going) return going
    const make = (async () => {
      const messages = []
      for (const run of [...m.runs].reverse()) {
        if (run.status === 'running') continue
        const log = (await this.d.store.readLog(m.id, run.id)) ?? ''
        const prompt = run.status === 'skipped' ? null : (await this.d.store.readPrompt(m.id, run.id)) ?? m.instructions
        messages.push(...runThreadMessages(run, log, prompt))
      }
      m.threadId = await threads.create({ monitorId: m.id, name: m.name, cwd: m.cwd, agent: m.agent, messages, session: latestSession(m) })
      await this.save(m)
      return m.threadId
    })()
    this.making.set(id, make)
    try {
      return await make
    } finally {
      this.making.delete(id)
    }
  }

  /** Opens a fresh session for the thread when the latest run's can't be carried on: its job and last runs. */
  primer(id: string): string | null {
    const m = this.all.get(id)
    return m ? threadPrimer(m, this.replies(m)) : null
  }

  private async save(m: Monitor) {
    if (!this.all.has(m.id)) return
    await this.d.store.save(m)
    this.emit('monitors', { id: m.id })
  }

  // ---------- what the API and CLI see ----------

  private find(id: string): Monitor {
    const m = this.all.get(id)
    if (!m) throw new HubError(404, 'No such monitor')
    return m
  }

  private summary(m: Monitor): MonitorSummary {
    const last = lastRun(m)
    return { id: m.id, name: m.name, description: m.description ?? '', agent: m.agent, trigger: m.trigger, enabled: m.enabled, nextRunAt: m.enabled ? m.nextRunAt : null, lastRun: last && view(last) }
  }

  list(): MonitorSummary[] {
    return [...this.all.values()].sort((a, b) => a.name.localeCompare(b.name)).map((m) => this.summary(m))
  }

  get(id: string): MonitorDetail {
    const m = this.find(id)
    return { ...this.summary(m), instructions: m.instructions, cwd: m.cwd, createdAt: m.createdAt, runs: m.runs.map(view) }
  }

  /** A run with its log, and the same as a conversation (runs from before briefs were kept open with today's instructions). */
  async runLog(id: string, runId: string): Promise<RunView & { log: string; messages: Message[] }> {
    const m = this.find(id)
    const run = m.runs.find((r) => r.id === runId)
    if (!run) throw new HubError(404, 'No such run')
    const live = this.live.get(id)
    const log = live?.runId === runId ? live.log : (await this.d.store.readLog(id, runId)) ?? ''
    const prompt = run.status === 'skipped' ? null : (await this.d.store.readPrompt(id, runId)) ?? m.instructions
    return { ...view(run), log, messages: runConversation(run, log, prompt) }
  }

  async create(b: Record<string, unknown>): Promise<MonitorDetail> {
    const name = this.name(b.name)
    const at = this.iso()
    const trigger = this.trigger(b.trigger)
    const enabled = b.enabled === undefined ? true : this.bool(b.enabled)
    const m: Monitor = {
      id: monitorId(name, new Set(this.all.keys())),
      name,
      description: this.description(b.description),
      instructions: this.instructions(b.instructions),
      agent: await this.agent(b.agent),
      cwd: await this.folder(b.cwd ?? this.d.defaultFolder),
      trigger,
      enabled,
      createdAt: at,
      nextRunAt: enabled ? this.iso(nextDue(trigger, new Date(this.now())).getTime()) : null,
      lastCheck: null,
      runs: [],
    }
    this.all.set(m.id, m)
    await this.save(m)
    return this.get(m.id)
  }

  /** Changes any of name, description, instructions, agent, cwd, trigger, enabled. */
  async update(id: string, b: Record<string, unknown>): Promise<MonitorDetail> {
    const m = this.find(id)
    const next: Monitor = { ...m }
    if (b.name !== undefined) next.name = this.name(b.name)
    if (b.description !== undefined) next.description = this.description(b.description)
    if (b.instructions !== undefined) next.instructions = this.instructions(b.instructions)
    if (b.agent !== undefined) next.agent = await this.agent(b.agent)
    if (b.cwd !== undefined) next.cwd = await this.folder(b.cwd)
    if (b.trigger !== undefined) {
      next.trigger = this.trigger(b.trigger)
      if (next.trigger.kind !== 'check' || m.trigger.kind !== 'check' || next.trigger.spec.command !== m.trigger.spec.command) next.lastCheck = null
    }
    if (b.enabled !== undefined) next.enabled = this.bool(b.enabled)
    if (!next.enabled) next.nextRunAt = null
    else if (b.trigger !== undefined || !m.enabled || !m.nextRunAt) next.nextRunAt = this.iso(nextDue(next.trigger, new Date(this.now())).getTime())
    const moved = next.name !== m.name || next.cwd !== m.cwd || next.agent !== m.agent
    Object.assign(m, next)
    await this.save(m)
    if (moved && m.threadId) await this.d.threads?.update(m.threadId, { name: m.name, cwd: m.cwd, agent: m.agent }).catch((err) => this.say(`monitor ${id}: couldn't update its thread: ${(err as Error).message}`))
    return this.get(id)
  }

  /** Deletes it with its history; a run going now is stopped. */
  async remove(id: string): Promise<void> {
    const m = this.find(id)
    this.all.delete(id)
    this.live.get(id)?.ctl.abort()
    this.live.delete(id)
    await this.d.store.remove(id)
    await this.d.alert(id, null).catch(() => undefined)
    if (m.threadId) await this.d.threads?.remove(m.threadId).catch(() => undefined)
    this.emit('monitors', { id, deleted: true })
  }

  /** Runs it now, paused or not; 409 while a run is going. */
  async runNow(id: string): Promise<RunView> {
    const m = this.find(id)
    if (this.live.has(id)) throw new HubError(409, 'It is running already')
    return view(await this.fire(m, 'manual'))
  }

  /** Runs it once more because Claude's sign-in is back (its last run failed on it); nothing if it's running or gone. */
  async retry(id: string): Promise<void> {
    const m = this.all.get(id)
    if (!m || this.live.has(id)) return
    await this.fire(m, 'sign-in')
  }

  // ---------- checking what was sent ----------

  private name(v: unknown): string {
    const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
    if (!s) throw new HubError(400, 'Give the monitor a name')
    if (s.length > 80) throw new HubError(400, 'Keep the name under 80 characters')
    return s
  }

  /** Optional: one line, spaces tidied; empty or missing means none. */
  private description(v: unknown): string {
    if (v === undefined || v === null) return ''
    if (typeof v !== 'string') throw new HubError(400, 'The description must be text')
    const s = v.replace(/\s+/g, ' ').trim()
    if (s.length > 200) throw new HubError(400, 'Keep the description to one short line (under 200 characters)')
    return s
  }

  private instructions(v: unknown): string {
    const s = typeof v === 'string' ? v.trim() : ''
    if (!s) throw new HubError(400, 'The instructions are empty')
    if (s.length > 20_000) throw new HubError(400, 'The instructions are too long')
    return s
  }

  private trigger(v: unknown): Trigger {
    try {
      return triggerFrom(v)
    } catch (err) {
      throw new HubError(400, (err as Error).message)
    }
  }

  private bool(v: unknown): boolean {
    if (typeof v !== 'boolean') throw new HubError(400, 'enabled must be true or false')
    return v
  }

  private async agent(v: unknown): Promise<string | null> {
    if (v === null) return null
    const s = typeof v === 'string' ? v.trim() : ''
    if (!s || s === '-') return null
    if (!/^[\w.-]{1,64}$/.test(s)) throw new HubError(400, 'Not an agent name')
    if (this.d.hasAgent && !(await this.d.hasAgent(s))) throw new HubError(400, `There's no agent named ${s}; use one from the Agents page, or none`)
    return s
  }

  private async folder(v: unknown): Promise<string> {
    const path = typeof v === 'string' ? v.trim() : ''
    const real = path ? await this.d.resolveFolder(path) : null
    if (!real) throw new HubError(400, 'That folder doesn’t exist in your home folder')
    return real
  }
}

/** The chat id a run's tools are minted for. */
export function runChat(runId: string): string {
  return `run:${runId}`
}

/** Who a monitor's events come from in events.log (one word): "monitor-<id>". */
export function monitorEventSlug(id: string): string {
  return `monitor-${id}`
}

/** A run's outcome from its last report through the tools. */
export function reportedOutcome(r: WorkerReport): { status: MonitorRun['status']; summary: string } {
  const one = (s: string, max = 200) => {
    const t = s.replace(/\s+/g, ' ').trim()
    return t.length > max ? `${t.slice(0, max - 1)}…` : t
  }
  if (r.state === 'done') return { status: 'ok', summary: one(doneLine(r.outcome, r.leftOpen, r.links)) || 'Done' }
  if (r.state === 'needs-decision') return { status: 'needs-you', summary: one(askLine(r.question, r.options)) || 'Needs you' }
  if (r.state === 'failed' || r.state === 'blocked') return { status: 'failed', summary: one(r.text) || 'Failed' }
  return { status: 'ok', summary: one(`Paused: ${r.text}`) }
}

function view(r: MonitorRun): RunView {
  const { handle: _h, ...rest } = r
  return rest
}
