// Built-in workers: the Assistant's helpers when there are no fleet scripts on the computer. Each worker is
// a chat the hub runs (in its own folder, as a persona, in auto mode), so it outlives hub restarts and can be
// read and answered on the Chat page. Workers report with the bundled `fleet status`; the hub turns what
// needs the Assistant into fleet events, the same lines fleet-watch writes on a server with the scripts.

import { CLAUDE_MODELS, CODEX_MODELS, agentLabel, localLabel, parseModelId } from '../domain/models.ts'
import { agentOf, jobFor, latestOf, sortWorkers, type StatusLine, type WorkerDetail, type WorkerState, type WorkerSummary } from '../domain/workers.ts'
import { STUCK_MS, progressStep, reportsToAssistant, withOrigin, workerSlug, type Progress } from '../domain/fleet.ts'
import { NUDGE, nudgeDue, owedFor, owedItems, owedLine, reminderDue, type OwedItem, type OwedWorker } from '../domain/owed.ts'
import type { Chat } from '../domain/chat.ts'
import type { AdoptWorker, FleetRecords, StartWorker, WorkerSource } from '../ports.ts'
import { HubError, type ChatState, type Conversations, type PendingApproval } from './conversations.ts'
import { pickedByFrom } from '../domain/roles.ts'
import type { Roles } from './roles.ts'
import type { TraceCollector } from './trace-collector.ts'

/** What a restarted worker is told when the Assistant gives no words of its own. */
export const CARRY_ON = 'Your last turn was stopped and restarted. Carry on where you left off.'

interface Deps {
  conversations: Conversations
  records: FleetRecords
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
  now?: () => number
}

export interface WorkerView extends WorkerDetail {
  chatId: string
  /** Its engine's session id (Claude Code's transcript), for moving it back to fleet scripts. */
  session: string | null
  /** Its last reply, for the Assistant (`fleet show`). */
  reply: string
}

export class HubWorkers implements WorkerSource {
  private d: Deps
  /** Status lines a worker had when its current turn started. */
  private atTurnStart = new Map<string, Promise<number>>()
  /** Busy workers' progress, for the stuck check. */
  private progress = new Map<string, Progress>()

  constructor(d: Deps) {
    this.d = d
    const c = d.conversations
    c.on('busy', ({ chatId, busy }: { chatId: string; busy: boolean }) => {
      const chat = this.chat(chatId)
      if (!chat?.worker || chat.worker.stopped) return
      const slug = chat.worker.slug
      if (busy) {
        if (!this.atTurnStart.has(slug)) this.atTurnStart.set(slug, d.records.statusLines(slug).then((l) => l.length, () => 0))
      } else {
        void this.turnEnded(chatId, slug).catch(() => undefined)
        // News from workers it started that came in while it was busy (and not in `fleet wait`).
        void this.wakeParent(chatId).catch(() => undefined)
      }
    })
    c.on('approval', (a: PendingApproval) => {
      const w = this.chat(a.chatId)?.worker
      // Only the user or the Assistant can answer an approval, so it never goes to a parent worker.
      if (w && !w.stopped) void d.records.addEvent(w.slug, 'prompt', withOrigin(`waiting on an approval: ${a.text || a.tool}`.slice(0, 240), w.persona, w.parent))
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

  /** The open worker that started this one, if any (else its news goes to the Assistant). */
  private openParent(chat: ChatState): ChatState | null {
    const p = chat.worker!.parent ? this.bySlug(chat.worker!.parent) : null
    return p && !p.worker!.stopped ? p : null
  }

  /**
   * A worker's news, naming its role and who started it: to the worker that started it while that one is
   * open (woken now if it's idle), else to the Assistant as a fleet event.
   */
  private async tell(chat: ChatState, kind: string, text: string): Promise<void> {
    const w = chat.worker!
    const line = withOrigin(text, w.persona, w.parent)
    const parent = this.openParent(chat)
    if (!parent) return this.d.records.addEvent(w.slug, kind, line)
    await this.d.records.addChildEvent(parent.worker!.slug, w.slug, kind, line)
    await this.wakeParent(parent.id)
  }

  /** An idle worker with news from workers it started gets it as a new turn. */
  private async wakeParent(chatId: string): Promise<void> {
    const chat = this.chat(chatId)
    if (!chat?.worker || chat.worker.stopped || chat.busy) return
    const lines = await this.d.records.takeChildEvents(chat.worker.slug)
    if (lines.length) await this.d.conversations.wakeWorker(chatId, lines)
  }

  /** A turn ended: with no report in it, the Assistant hears it went quiet (or failed). */
  private async turnEnded(chatId: string, slug: string) {
    const counted = this.atTurnStart.get(slug)
    this.atTurnStart.delete(slug)
    if (!counted) return
    const before = await counted
    const chat = this.chat(chatId)
    if (!chat || chat.busy || chat.worker?.stopped) return
    const lines = await this.d.records.statusLines(slug)
    // It reported, and not just "working": that report is the news. A turn ending on "working" stopped
    // mid-job (often left waiting on something in the background, which never wakes it): it went quiet.
    if (lines.length > before && lines.at(-1)!.state !== 'working') return
    const last = chat.messages.at(-1)
    if (last?.role === 'error') {
      this.d.roles?.reported(slug, 'failed')
      await this.tell(chat, 'stopped', `the turn failed: ${last.text}`.slice(0, 240))
    }
    // A worker the user drives himself going quiet is no news.
    else if (!(await this.d.records.quiet()).has(slug)) {
      await this.tell(chat, 'idle', lines.length > before ? 'finished a turn with its last report still saying working' : 'finished a turn without a status line')
    }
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

  /** Open workers the Assistant drives (not the ones the user drives himself, nor ones another worker drives). */
  private async driven(): Promise<ChatState[]> {
    const quiet = await this.d.records.quiet()
    return this.workers().filter((c) => !c.worker!.stopped && !quiet.has(c.worker!.slug) && !this.openParent(c))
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
      const lines = await this.d.records.statusLines(slug)
      const seen = await this.d.records.seen(slug)
      if (lines.length === seen) continue
      for (const [i, l] of lines.slice(Math.min(seen, lines.length)).entries()) {
        if (!chat.worker!.stopped) this.d.traces?.workerReported({ chatId: chat.id, slug, index: Math.min(seen, lines.length) + i, busy: chat.busy, createdAt: Date.parse(chat.createdAt) || undefined }, l)
        if (reportsToAssistant(l.state, l.text) && !chat.worker!.stopped) await this.tell(chat, 'reported', `${l.state}: ${l.text}`)
        this.d.roles?.reported(slug, l.state)
      }
      await this.d.records.setSeen(slug, lines.length)
    }
    await this.owedTimers(now)
  }

  async start(o: StartWorker): Promise<WorkerView> {
    const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    if (!title) throw new HubError(400, 'Give the worker a title')
    if (typeof o.brief !== 'string' || !o.brief.trim()) throw new HubError(400, 'The brief is empty')
    const asked = typeof o.role === 'string' && o.role.trim() ? o.role : o.persona
    const persona = typeof asked === 'string' && asked.trim() !== '-' ? asked.trim() : ''
    const askEngine = o.engine ?? o.agent
    const text = (v: unknown, what: string) => {
      if (v === undefined || v === null || v === '') return undefined
      if (typeof v !== 'string') throw new HubError(400, `${what} must be text`)
      return v.trim()
    }
    // Started from inside a worker (its FLEET_SLUG): that worker hears this one's news. Unknown or stopped: the Assistant does.
    const asParent = text(o.parent, 'parent')
    const parent = asParent ? this.bySlug(asParent) : null
    const parentSlug = parent && !parent.worker!.stopped ? parent.worker!.slug : null
    const escalates = text(o.escalates, 'escalates')
    const old = escalates ? this.bySlug(escalates) : null
    if (escalates && !old) throw new HubError(404, `There's no worker '${escalates}' to escalate`)
    const assistant = this.d.conversations.get('assistant')
    // The role's menu decides the combo when there are roles: its first by default, never a quiet switch.
    const choice = this.d.roles
      ? await this.d.roles.choose(persona || null, { engine: text(askEngine, 'engine'), model: text(o.model, 'model') }, { engine: assistant.agent ?? 'claude', model: assistant.model })
      : null
    const engineAsk = choice ? (choice.engine ?? undefined) : askEngine
    const modelAsk = choice ? (choice.model ?? undefined) : o.model
    const agent = typeof engineAsk === 'string' && engineAsk ? engineAsk : (assistant.agent ?? 'claude')
    if (persona && !(await this.d.hasPersona(persona, agent))) throw new HubError(400, `There's no agent named ${persona}; use one from the Agents page, or - for none`)
    const taken = new Set(this.workers().map((c) => c.worker!.slug))
    const slug = workerSlug(title, taken)
    const mark = this.d.traces?.spawnMark()
    const chat = await this.d.conversations.createWorker({
      title,
      worker: { slug, ...(persona ? { persona } : {}), ...(parentSlug ? { parent: parentSlug } : {}) },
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
    return this.view(chat)
  }

  /** The Assistant answers or steers a worker: a new message in its chat. */
  async send(slug: string, text: unknown): Promise<void> {
    const chat = this.bySlug(slug)
    if (!chat || chat.worker!.stopped) throw new HubError(404, 'No such worker')
    if (typeof text !== 'string' || !text.trim()) throw new HubError(400, 'Say something')
    this.d.traces?.workerTold(chat.id)
    // Before it's sent, so a question it asks in reply comes after and is owed again.
    await this.mark(chat.id, { toldAt: this.iso() })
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
    await this.carryOn(chat, say)
  }

  private async carryOn(chat: ChatState, say: string): Promise<void> {
    const slug = chat.worker!.slug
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
      parent: chat.worker!.parent ?? null,
      lines,
    }
  }

  private async view(chat: ChatState): Promise<WorkerView> {
    const { lines, ...s } = await this.summary(chat, await this.d.records.backlog())
    const reply = [...chat.messages].reverse().find((m) => m.role === 'assistant')?.text ?? ''
    return {
      ...s,
      lines: lines.slice(-6),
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
    this.d.traces?.workerStopped(chat.id)
    this.d.conversations.stop(chat.id)
    await this.d.conversations.setWorker(chat.id, { ...chat.worker!, stopped: true })
    this.d.roles?.stopped(id)
  }
}

/** "Opus 5.5", "GPT-6.2 Sol", "Gemma 4 26B": the worker's model as people say it. */
function modelName(chat: Chat): string {
  const p = parseModelId(chat.model)
  if (!p) return chat.model
  if (p.engine === 'claude') return CLAUDE_MODELS.find((m) => m.alias === p.name)?.label ?? p.name
  if (p.engine === 'codex') return CODEX_MODELS.find((m) => m.id === p.name)?.label ?? p.name
  return localLabel(p.name)
}
