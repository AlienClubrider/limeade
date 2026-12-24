// Built-in workers: the Assistant's helpers when there are no fleet scripts on the computer. Each worker is
// a chat the hub runs (in its own folder, as a persona, in auto mode), so it outlives hub restarts and can be
// read and answered on the Chat page. Workers report with the bundled `fleet status`; the hub turns what
// needs the Assistant into fleet events, the same lines fleet-watch writes on a server with the scripts.

import { CLAUDE_MODELS, CODEX_MODELS, claudeModels, agentLabel, localLabel, parseModelId } from '../domain/models.ts'
import { agentOf, jobFor, latestOf, sortWorkers, type StatusLine, type WorkerDetail, type WorkerState, type WorkerSummary } from '../domain/workers.ts'
import { STUCK_MS, endReason, noReportText, progressStep, reportsToAssistant, withOrigin, workerSlug, type Progress } from '../domain/fleet.ts'
import { NUDGE, REPORT_NUDGE, nudgeDue, owedFor, owedItems, owedLine, reminderDue, type OwedItem, type OwedWorker } from '../domain/owed.ts'
import type { Chat } from '../domain/chat.ts'
import { NO_REPORT_EVENT, type AdoptWorker, type ControlRecords, type FleetRecords, type StartWorker, type WorkerReport, type WorkerReports, type WorkerSource } from '../ports.ts'
import { askLine, doneLine } from '../domain/control-tools.ts'
import { NO_PROOF, proofFor, proofLine, proofPassed, type ProofRecord } from '../domain/proof.ts'
import type { ProofContext } from './proof.ts'
import { HubError, type ChatState, type Conversations, type PendingApproval } from './conversations.ts'
import { pickedByFrom } from '../domain/roles.ts'
import type { Roles } from './roles.ts'
import type { TraceCollector } from './trace-collector.ts'

/** What a restarted worker is told when the Assistant gives no words of its own. */
export const CARRY_ON = 'Your last turn was stopped and restarted. Carry on where you left off.'

interface Deps {
  conversations: Conversations
  /** appendStatus: reports through the control plane's tools (without it they're refused). */
  records: FleetRecords & Partial<Pick<ControlRecords, 'appendStatus'>>
  /** Router mode: no Assistant turn stops a worker that gave up, so the hub closes it (a follow-up reopens it). */
  closeFailed?: boolean
  /** This computer's name, shown in a worker's details. */
  machine: string
  /** Whether a persona exists in the agent the worker runs on. */
  hasPersona: (persona: string, agent: string) => Promise<boolean>
  /** Roles' engine+model menus and the run log; without it workers start as before and nothing is logged. */
  roles?: Roles | null
  /** An added agent's name ("Gemini CLI"). */
  engineName?: (id: string) => string | null
  /** A busy worker with no new step or text for this long gets one "stuck" event (default 30 min). */
  stuckMs?: number
  /** Insights: spawns, status reports and stops as spans. */
  traces?: TraceCollector | null
  /**
   * Every worker runs on the Assistant's own engine and model, whatever its role's combos or the start asked
   * (a local-model eval run: the machine never loads a second model, and the run measures one model).
   */
  onAssistantModel?: boolean
  now?: () => number
}

export interface WorkerView extends Omit<WorkerDetail, 'lines'> {
  /** Its last few reports; a done line carries its proof (null: none). */
  lines: (StatusLine & { proof?: ProofRecord | null })[]
  chatId: string
  /** Its engine's session id (Claude Code's transcript), for moving it back to fleet scripts. */
  session: string | null
  /** Its last reply, for the Assistant (`fleet show`). */
  reply: string
  /** A start with orNoRole: the role asked for that doesn't exist, so it runs with none. */
  droppedRole?: string
  /** The model the start asked for, when this hub runs every worker on the Assistant's model instead. */
  pinnedFrom?: string
}

/** Said with a done whose proof passed: the hub closes the worker itself (HubWorkers.closing). */
export const CLOSES = '(the hub closes this worker when its turn ends; no worker_stop needed)'

export class HubWorkers implements WorkerSource, WorkerReports {
  private d: Deps
  /** Status lines a worker had when its current turn started. */
  private atTurnStart = new Map<string, Promise<number>>()
  /** Busy workers' progress, for the stuck check. */
  private progress = new Map<string, Progress>()
  /** Per worker, the status lines being looked at now. */
  private taking = new Map<string, Promise<unknown>>()
  /** Workers whose running turn is the hub's one REPORT_NUDGE for this job-turn. */
  private nudged = new Set<string>()
  /** Workers whose done passed its proof: the hub closes each when its turn ends (unless it's sent more first). */
  private closing = new Set<string>()

  constructor(d: Deps) {
    this.d = d
    const c = d.conversations
    c.on('busy', ({ chatId, busy }: { chatId: string; busy: boolean }) => {
      const chat = this.chat(chatId)
      if (!chat?.worker || chat.worker.stopped) return
      const slug = chat.worker.slug
      if (busy) {
        if (!this.atTurnStart.has(slug)) this.atTurnStart.set(slug, d.records.statusLines(slug).then((l) => l.length, () => 0))
      } else if (this.closing.delete(slug)) {
        // Finished with passing proof: closed by the hub, so a small model that never calls worker_stop can't leave it open.
        this.atTurnStart.delete(slug)
        void this.stop(slug).catch(() => undefined)
      } else {
        void this.turnEnded(chatId, slug).catch(() => undefined)
      }
    })
    c.on('approval', (a: PendingApproval) => {
      const w = this.chat(a.chatId)?.worker
      if (w && !w.stopped) void d.records.addEvent(w.slug, 'prompt', withOrigin(`waiting on an approval: ${a.text || a.tool}`.slice(0, 240), w.persona))
    })
  }

  private chat(id: string): ChatState | null {
    try {
      return this.d.conversations.get(id)
    } catch {
      return null
    }
  }

  private workers(): ChatState[] {
    return this.d.conversations.workerChats()
  }

  private bySlug(slug: string): ChatState | null {
    return this.workers().find((c) => c.worker!.slug === slug) ?? null
  }

  /** A worker's news, naming its role, to the Assistant as a fleet event (only the Assistant starts workers). */
  private async tell(chat: ChatState, kind: string, text: string): Promise<void> {
    const w = chat.worker!
    return this.d.records.addEvent(w.slug, kind, withOrigin(text, w.persona))
  }

  /**
   * A turn ended with no report in it (or only "working"). Ended normally: the hub asks once for a report
   * (REPORT_NUDGE). It ended on an error, its runtime exited or it timed out, or the nudge got nothing: the
   * Assistant hears it stopped without reporting, why, and the end of its last reply.
   */
  private async turnEnded(chatId: string, slug: string) {
    const counted = this.atTurnStart.get(slug)
    this.atTurnStart.delete(slug)
    if (!counted) return
    const before = await counted
    const chat = this.chat(chatId)
    const nudged = this.nudged.delete(slug)
    if (!chat || chat.busy || chat.worker?.stopped) return
    const lines = await this.d.records.statusLines(slug)
    // It reported, and not just "working": that report is the news. A turn ending on "working" stopped
    // mid-job (often left waiting on something in the background, which never wakes it): it went quiet.
    if (lines.length > before && lines.at(-1)!.state !== 'working') return
    const last = chat.messages.at(-1)
    const error = last?.role === 'error' ? last.text : null
    if (error !== null) this.d.roles?.reported(slug, 'failed')
    // A worker the user drives himself going quiet is no news.
    else if ((await this.d.records.quiet()).has(slug)) return
    // Never after an error (a usage limit would only fail again), and once per job-turn.
    if (error === null && !nudged) {
      this.nudged.add(slug)
      this.d.traces?.workerTold(chat.id)
      await this.d.conversations.send(chat.id, REPORT_NUDGE)
      return
    }
    const reason = endReason(error)
    const said = lines.length > before && error === null ? `${reason} with its last report still saying working` : reason
    await this.tell(chat, NO_REPORT_EVENT, noReportText(said, lastReply(chat)))
  }

  private iso(): string {
    return new Date(this.d.now?.() ?? Date.now()).toISOString()
  }

  /** Changes a worker's record, read fresh so nothing set meanwhile is lost. */
  private async mark(chatId: string, patch: Partial<NonNullable<Chat['worker']>>): Promise<void> {
    const w = this.chat(chatId)?.worker
    if (w) await this.d.conversations.setWorker(chatId, { ...w, ...patch })
  }

  /** One open worker as the owed list sees it. */
  private async owedWorker(chat: ChatState): Promise<OwedWorker> {
    const w = chat.worker!
    const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || null : null)
    const last = (await this.d.records.statusLines(w.slug)).at(-1)
    return {
      slug: w.slug,
      busy: chat.busy,
      last: last ? { state: last.state, at: Date.parse(last.at) || 0, text: last.text } : null,
      toldAt: ms(w.toldAt),
      idleSince: ms(chat.messages.at(-1)?.at),
      nudgedAt: ms(w.nudgedAt),
    }
  }

  /** Open workers the Assistant drives (not the ones the user drives himself). */
  private async driven(): Promise<ChatState[]> {
    const quiet = await this.d.records.quiet()
    return this.workers().filter((c) => !c.worker!.stopped && !quiet.has(c.worker!.slug))
  }

  /** What the Assistant owes its workers, oldest first (`fleet owed`, and the header on its messages). */
  async owed(): Promise<OwedItem[]> {
    const now = this.d.now?.() ?? Date.now()
    return owedItems(await Promise.all((await this.driven()).map((c) => this.owedWorker(c))), now)
  }

  /**
   * The owed list's timers, each fleet tick: a worker quiet for an hour mid-job is restarted with NUDGE
   * (once per 6 h), and anything owed over 2 h is put to the Assistant again as one reminder event (again
   * every 2 h while it stays owed).
   */
  private async owedTimers(now: number): Promise<void> {
    const due: { chatId: string; item: OwedItem }[] = []
    for (const chat of await this.driven()) {
      const w = await this.owedWorker(chat)
      if (nudgeDue(w, now)) {
        await this.mark(chat.id, { nudgedAt: this.iso() })
        // This job-turn's nudge: ending it without a report goes straight to the Assistant.
        this.nudged.add(chat.worker!.slug)
        await this.carryOn(chat, NUDGE)
        continue
      }
      const item = owedFor(w, now)
      if (item && reminderDue(item, chat.worker!.remindedAt ? Date.parse(chat.worker!.remindedAt) || null : null, now)) due.push({ chatId: chat.id, item })
    }
    if (!due.length) return
    due.sort((a, b) => a.item.since - b.item.since)
    for (const { chatId } of due) await this.mark(chatId, { remindedAt: this.iso() })
    await this.d.records.addEvent('owed', 'reminder', `still owed after 2h+: ${due.map((d) => owedLine(d.item, now)).join(' | ')}`.slice(0, 1000))
  }

  /** New status lines that need the Assistant become events (the hub's fleet tick), and so does a stuck worker. */
  async watch(): Promise<void> {
    const now = this.d.now?.() ?? Date.now()
    for (const chat of this.workers()) {
      const slug = chat.worker!.slug
      if (chat.busy && !chat.worker!.stopped) {
        const live = chat.live
        const mark = `${live?.messageId ?? ''}|${live?.steps.length ?? 0}|${live?.steps.at(-1)?.label ?? ''}|${live?.text.length ?? 0}`
        const { next, stuck } = progressStep(this.progress.get(slug), mark, now, this.d.stuckMs ?? STUCK_MS)
        this.progress.set(slug, next)
        if (stuck) await this.tell(chat, 'stuck', `busy for ${Math.round((now - next.since) / 60_000)}m with nothing new in its turn`)
      } else this.progress.delete(slug)
      await this.takeReports(chat)
    }
    await this.owedTimers(now)
  }

  /** A worker's status lines not looked at yet: traced, the ones that need the Assistant told. */
  private takeReports(chat: ChatState): Promise<void> {
    const slug = chat.worker!.slug
    // One at a time per worker, so a report tool and the fleet tick never tell the same line twice.
    const run = (this.taking.get(slug) ?? Promise.resolve()).then(async () => {
      const lines = await this.d.records.statusLines(slug)
      const seen = await this.d.records.seen(slug)
      if (lines.length === seen) return
      const fresh = lines.slice(Math.min(seen, lines.length))
      const proofs = fresh.some((l) => l.state === 'done') ? await this.proofsOf(slug) : []
      for (const [i, l] of fresh.entries()) {
        if (!chat.worker!.stopped) this.d.traces?.workerReported({ chatId: chat.id, slug, index: Math.min(seen, lines.length) + i, busy: chat.busy, createdAt: Date.parse(chat.createdAt) || undefined }, l)
        // A done says what proof it carried (or that it carried none), so the Assistant can judge it.
        const proof = l.state === 'done' && this.d.records.proofs ? proofFor(l, proofs) : undefined
        const closes = l.state === 'done' && this.closing.has(slug) ? ` ${CLOSES}` : ''
        const said = (proof ? ` | ${proofLine(proof)} (details: workers ${slug})` : proof === null ? ` ${NO_PROOF}` : '') + closes
        if (reportsToAssistant(l.state, l.text) && !chat.worker!.stopped) await this.tell(chat, 'reported', `${l.state}: ${l.text}${said}`)
        this.d.roles?.reported(slug, l.state)
      }
      await this.d.records.setSeen(slug, lines.length)
    })
    this.taking.set(slug, run.catch(() => undefined))
    return run
  }

  /**
   * A report through the worker's MCP tools (report, ask, done): written as a status line and, when it needs
   * the Assistant, told now rather than at the next fleet tick (so a worker stopped right after can't lose it).
   */
  async report(slug: string, r: WorkerReport): Promise<StatusLine> {
    const chat = this.bySlug(slug)
    if (!chat || chat.worker!.stopped) throw new HubError(404, 'This worker has been stopped')
    if (!this.d.records.appendStatus) throw new HubError(501, "This hub can't record reports")
    const text = r.state === 'done' ? doneLine(r.outcome, r.leftOpen, r.links) : r.state === 'needs-decision' ? askLine(r.question, r.options, r.forUser) : r.text.replace(/\s+/g, ' ').trim()
    if (!text) throw new HubError(400, 'Say something')
    const kept = text.slice(0, 2000).replace(/\s+/g, ' ').trim()
    // The proof first, so the line's event finds it.
    if (r.state === 'done' && r.proof && this.d.records.addProof) await this.d.records.addProof(slug, { ...r.proof, line: kept })
    // A worker the user drives himself stays open.
    const finished = (r.state === 'done' && r.proof && proofPassed(r.proof)) || (r.state === 'failed' && this.d.closeFailed)
    if (finished && chat.busy && !(await this.d.records.quiet()).has(slug)) this.closing.add(slug)
    else this.closing.delete(slug)
    const line = await this.d.records.appendStatus(slug, r.state, kept)
    await this.takeReports(chat)
    return line
  }

  async start(o: StartWorker): Promise<WorkerView> {
    const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    if (!title) throw new HubError(400, 'Give the worker a title')
    if (typeof o.brief !== 'string' || !o.brief.trim()) throw new HubError(400, 'The brief is empty')
    const asked = typeof o.role === 'string' && o.role.trim() ? o.role : o.persona
    let persona = typeof asked === 'string' && asked.trim() !== '-' ? asked.trim() : ''
    const askEngine = o.engine ?? o.agent
    const text = (v: unknown, what: string) => {
      if (v === undefined || v === null || v === '') return undefined
      if (typeof v !== 'string') throw new HubError(400, `${what} must be text`)
      return v.trim()
    }
    const escalates = text(o.escalates, 'escalates')
    const old = escalates ? this.bySlug(escalates) : null
    if (escalates && !old) throw new HubError(404, `There's no worker '${escalates}' to escalate`)
    const assistant = this.d.conversations.get('assistant')
    // The role's menu decides the combo when there are roles: its first by default, never a quiet switch.
    const pinned = !!this.d.onAssistantModel
    const choice = this.d.roles && !pinned
      ? await this.d.roles.choose(persona || null, { engine: text(askEngine, 'engine'), model: text(o.model, 'model') }, { engine: assistant.agent ?? 'claude', model: assistant.model })
      : null
    const engineAsk = pinned ? (assistant.agent ?? 'claude') : choice ? (choice.engine ?? undefined) : askEngine
    const modelAsk = pinned ? assistant.model : choice ? (choice.model ?? undefined) : o.model
    const askedModel = text(o.model, 'model')
    const pinnedFrom = pinned && askedModel && askedModel !== assistant.model ? askedModel : undefined
    const agent = typeof engineAsk === 'string' && engineAsk ? engineAsk : (assistant.agent ?? 'claude')
    let droppedRole: string | undefined
    // The Assistant's own role is never a worker's: a worker on it would orchestrate instead of doing the job.
    if (persona && (persona === 'assistant' || !(await this.d.hasPersona(persona, agent)))) {
      if (!o.orNoRole) throw new HubError(400, persona === 'assistant' ? "The Assistant's role isn't for workers; use another from the Agents page, or - for none" : `There's no agent named ${persona}; use one from the Agents page, or - for none`)
      droppedRole = persona
      persona = ''
    }
    const taken = new Set(this.workers().map((c) => c.worker!.slug))
    const slug = workerSlug(title, taken)
    const mark = this.d.traces?.spawnMark()
    const chat = await this.d.conversations.createWorker({
      title,
      worker: { slug, ...(persona ? { persona } : {}), ...(o.pickedBy !== 'router' ? { byAssistant: true } : {}) },
      folder: o.folder,
      brief: o.brief,
      ...(engineAsk !== undefined ? { agent: engineAsk } : {}),
      ...(modelAsk !== undefined ? { model: modelAsk } : {}),
    })
    if (mark) {
      this.d.traces!.workerStarted(mark, {
        chatId: chat.id, slug, title, role: persona || null, agent: chat.agent ?? 'claude', model: parseModelId(chat.model)?.name ?? chat.model,
        folder: chat.where?.folder ?? null, briefId: chat.messages.find((m) => m.role === 'user')?.id ?? null, escalates: old?.worker!.slug ?? null,
      })
    }
    // Its reports start counting from now.
    await this.d.records.setSeen(slug, (await this.d.records.statusLines(slug)).length)
    if (this.d.roles) {
      await this.d.roles.started({
        id: slug, title, role: persona || null, engine: chat.agent ?? 'claude', model: chat.model,
        pickedBy: pickedByFrom(o.pickedBy, !choice?.defaulted ? null : choice.engine ? 'role default' : 'assistant default'), escalatedFrom: old?.worker!.slug ?? null,
      })
    }
    if (old) {
      this.d.roles?.escalated(old.worker!.slug, slug)
      if (!old.worker!.stopped) {
        this.d.traces?.workerStopped(old.id)
        this.d.conversations.stop(old.id)
        await this.d.conversations.setWorker(old.id, { ...old.worker!, stopped: true })
      }
    }
    const view = await this.view(chat)
    return { ...view, ...(droppedRole ? { droppedRole } : {}), ...(pinnedFrom ? { pinnedFrom } : {}) }
  }

  /** The Assistant answers or steers a worker: a new message in its chat. */
  async send(slug: string, text: unknown): Promise<void> {
    const chat = this.bySlug(slug)
    if (!chat || chat.worker!.stopped) throw new HubError(404, 'No such worker')
    if (typeof text !== 'string' || !text.trim()) throw new HubError(400, 'Say something')
    // More for it to do: it stays open.
    this.closing.delete(slug)
    this.d.traces?.workerTold(chat.id)
    // Before it's sent, so a question it asks in reply comes after and is owed again.
    await this.mark(chat.id, { toldAt: this.iso() })
    // Answering it handles its news (the implicit ack), and starts a new job-turn with a nudge of its own.
    await this.handled(chat)
    await this.d.conversations.send(chat.id, text)
  }

  /**
   * Ends its running turn (stuck, or waiting on a prompt the Assistant cleared with a new allow rule) and
   * carries on in the same session with `text`, or a plain "carry on". The worker stays on the list.
   */
  async restart(slug: string, text: unknown): Promise<void> {
    const chat = this.bySlug(slug)
    if (!chat || chat.worker!.stopped) throw new HubError(404, 'No such worker')
    const say = typeof text === 'string' && text.trim() ? text : CARRY_ON
    await this.mark(chat.id, { toldAt: this.iso() })
    await this.handled(chat)
    await this.carryOn(chat, say)
  }

  /** The Assistant acted on this worker: its news it was handed counts as handled. */
  private async handled(chat: ChatState): Promise<void> {
    this.nudged.delete(chat.worker!.slug)
    await this.d.records.ackWorker(chat.worker!.slug).catch(() => undefined)
  }

  private async carryOn(chat: ChatState, say: string): Promise<void> {
    const slug = chat.worker!.slug
    this.closing.delete(slug)
    // The stopped turn is no news: the Assistant asked for it.
    this.atTurnStart.delete(slug)
    this.progress.delete(slug)
    if (this.d.conversations.stop(chat.id)) {
      for (let i = 0; i < 300 && this.d.conversations.get(chat.id).busy; i++) await new Promise((r) => setTimeout(r, 50))
    }
    this.d.traces?.workerTold(chat.id)
    await this.d.conversations.send(chat.id, say)
  }

  /**
   * Takes over a Claude Code session started elsewhere (moving from fleet scripts): a worker with the same
   * name, title, role and folder whose next message resumes that session. Its old reports count as seen.
   */
  async adopt(o: AdoptWorker): Promise<WorkerView> {
    const str = (v: unknown, what: string) => {
      if (typeof v !== 'string' || !v.trim()) throw new HubError(400, `Give the worker's ${what}`)
      return v.trim()
    }
    const slug = str(o.slug, 'name')
    if (!/^[a-z0-9-]{1,64}$/.test(slug)) throw new HubError(400, 'A worker name is lowercase letters, digits and dashes')
    const title = str(o.title, 'title').replace(/\s+/g, ' ').slice(0, 80)
    const session = str(o.session, 'session')
    if (!/^[0-9a-f-]{36}$/i.test(session)) throw new HubError(400, "That isn't a Claude Code session id")
    const role = typeof o.role === 'string' && o.role.trim() && o.role.trim() !== '-' ? o.role.trim() : ''
    if (this.bySlug(slug) && !this.bySlug(slug)!.worker!.stopped) throw new HubError(409, `There's already a worker '${slug}'`)
    if (role && !(await this.d.hasPersona(role, 'claude'))) throw new HubError(400, `There's no agent named ${role}`)
    const chat = await this.d.conversations.adoptWorker({ title, worker: { slug, ...(role ? { persona: role } : {}) }, folder: str(o.folder, 'folder'), session })
    // Lines the fleet scripts' watcher already looked at stay seen; anything after (often the report it made
    // just before going idle) is news. Never watched: its old reports aren't.
    if ((await this.d.records.seen(slug)) === 0) await this.d.records.setSeen(slug, (await this.d.records.statusLines(slug)).length)
    return this.view(chat)
  }

  private async summary(chat: ChatState, backlog: string): Promise<WorkerSummary & { lines: StatusLine[] }> {
    const lines = await this.d.records.statusLines(chat.worker!.slug)
    const last = lines.at(-1)
    const waiting = this.d.conversations.pendingApprovals().some((a) => a.chatId === chat.id)
    const state: WorkerState = waiting ? 'needs'
      : chat.busy ? 'working'
      : last && (last.state === 'needs-decision' || last.state === 'blocked') ? 'needs'
      : last && (last.state === 'done' || last.state === 'failed') ? 'done'
      : 'idle'
    return {
      id: chat.worker!.slug,
      title: chat.title,
      state,
      now: last?.text ?? 'Starting',
      at: last?.at ?? null,
      job: jobFor(backlog, chat.title) ?? jobFor(backlog, chat.worker!.slug),
      activity: state === 'working' ? chat.live?.steps.at(-1)?.label ?? 'Working' : null,
      activeAt: latestOf(chat.updatedAt, last?.at),
      agent: agentOf(chat.worker!.persona),
      role: agentOf(chat.worker!.persona),
      engine: chat.agent ?? 'claude',
      engineLabel: agentLabel(chat.agent ?? 'claude', (id) => this.d.engineName?.(id) ?? null),
      modelId: chat.model,
      modelLabel: modelName(chat),
      chatId: chat.id,
      lines,
    }
  }

  private async view(chat: ChatState): Promise<WorkerView> {
    const { lines, ...s } = await this.summary(chat, await this.d.records.backlog())
    const reply = [...chat.messages].reverse().find((m) => m.role === 'assistant')?.text ?? ''
    const last = lines.slice(-6)
    const proofs = this.d.records.proofs && last.some((l) => l.state === 'done') ? await this.proofsOf(chat.worker!.slug) : []
    return {
      ...s,
      // A done line carries its proof, or null when it had none (`fleet status done`).
      lines: this.d.records.proofs ? last.map((l) => (l.state === 'done' ? { ...l, proof: proofFor(l, proofs) } : l)) : last,
      startedAt: chat.createdAt,
      machine: this.d.machine,
      model: modelName(chat),
      agent: chat.worker!.persona ?? '',
      dir: chat.where?.folder ?? '',
      chatId: chat.id,
      session: (chat.sessionAgent ?? 'claude') === (chat.agent ?? 'claude') ? chat.claudeSession : null,
      reply,
    }
  }

  /** What a worker's `brief` tool shows: its brief, the Assistant's latest message to it, its last report. */
  async briefOf(slug: string): Promise<{ title: string; brief: string; lastMessage: string | null; lastReport: StatusLine | null; chatId: string } | null> {
    const chat = this.bySlug(slug)
    if (!chat) return null
    // The hub's own nudges aren't the Assistant's words.
    const said = chat.messages.filter((m) => m.role === 'user' && m.text !== REPORT_NUDGE && m.text !== NUDGE)
    return {
      title: chat.title,
      brief: said[0]?.text ?? '',
      lastMessage: said.length > 1 ? said.at(-1)!.text : null,
      lastReport: (await this.d.records.statusLines(slug)).at(-1) ?? null,
      chatId: chat.id,
    }
  }

  private async proofsOf(slug: string): Promise<ProofRecord[]> {
    return (await this.d.records.proofs?.(slug).catch(() => [])) ?? []
  }

  /** What the proof check on its done needs: its folder, when it started and its brief. */
  async proofContext(slug: string): Promise<ProofContext | null> {
    const chat = this.bySlug(slug)
    if (!chat || chat.worker!.stopped) return null
    const b = await this.briefOf(slug)
    return { slug, folder: chat.where?.folder ?? '', startedAt: Date.parse(chat.createdAt) || 0, brief: b?.brief ?? '' }
  }

  /** Is this the worker's chat, and still open? (A control-plane token names both.) */
  isOpen(slug: string, chatId: string): boolean {
    const chat = this.bySlug(slug)
    return !!chat && chat.id === chatId && !chat.worker!.stopped
  }

  chatOf(slug: string): string | null {
    const chat = this.bySlug(slug)
    return chat && !chat.worker!.stopped ? chat.id : null
  }

  /** Workers that haven't been stopped. */
  async list(): Promise<WorkerSummary[]> {
    const backlog = await this.d.records.backlog()
    const all = await Promise.all(this.workers().filter((c) => !c.worker!.stopped).map((c) => this.summary(c, backlog)))
    return sortWorkers(all.map(({ lines: _l, ...s }) => s))
  }

  async get(id: string): Promise<WorkerView | null> {
    const chat = this.bySlug(id)
    return chat ? this.view(chat) : null
  }

  /** Stops its turn and takes it off the list; the chat stays. */
  async stop(id: string): Promise<void> {
    const chat = this.bySlug(id)
    if (!chat) throw new Error('No such worker')
    // What it reported just before is still news (a stopped worker's lines are never told).
    if (!chat.worker!.stopped) await this.takeReports(chat).catch(() => undefined)
    this.d.traces?.workerStopped(chat.id)
    this.d.conversations.stop(chat.id)
    await this.d.conversations.setWorker(chat.id, { ...chat.worker!, stopped: true })
    this.d.roles?.stopped(id)
    await this.handled(chat)
  }
}

/** What it said in this job-turn (since the last message it was sent that wasn't the hub's own nudge). */
function lastReply(chat: Chat): string {
  const said: string[] = []
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i]!
    if (m.role === 'user' && m.text !== REPORT_NUDGE && m.text !== NUDGE) break
    if (m.role === 'assistant' && m.text.trim()) said.unshift(m.text)
  }
  return said.join(' ')
}

/** "Opus 5.5", "GPT-6.2 Sol", "Gemma 4 26B": the worker's model as people say it. */
function modelName(chat: Chat): string {
  const p = parseModelId(chat.model)
  if (!p) return chat.model
  if (p.engine === 'claude') return (claudeModels().find((m) => m.alias === p.name) ?? CLAUDE_MODELS.find((m) => m.alias === p.name))?.label ?? p.name
  if (p.engine === 'codex') return CODEX_MODELS.find((m) => m.id === p.name)?.label ?? p.name
  return localLabel(p.name)
}
