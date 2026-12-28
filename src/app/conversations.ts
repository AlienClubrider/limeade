// Every conversation the app shows: plain chats and the Assistant thread. Turns in one conversation run
// strictly one at a time; different conversations run side by side.

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  ASSISTANT_ID, afterCut, openMarkdownFrom, dropDirectives, dropTags, isEffort, isSilent, isMode, notificationText, readQuiet, replySlot, turnParts, summarize, cleanTitle, titleFrom, titleRequest, trimThread,
  type Chat, type ChatSummary, type LiveTurn, type TurnCut, type Message, type QueuedTurn, type Source, type Step, type WorkerInfo,
} from '../domain/chat.ts'
import { eventMarker, eventsToWake, isHandled, noticeKindFor, noticeTitle, parseEventLine, stillRunningNote, stillUnhandled, wakeMessage, type FleetEvent } from '../domain/fleet.ts'
import { CARRY_BUDGET, CARRY_BUDGET_LOCAL, carryOverText, type HandoffNote } from '../domain/carry-over.ts'
import { DEFAULT_ASSISTANT_MODEL, agentLabel, agentOfEngine, historyFor, isAgent, parseModelId, turnEngine, type AgentId, type TurnEngineKey } from '../domain/models.ts'
import { questionLine, readNeeds, reaskPrompt, type InboxItem } from '../domain/inbox.ts'
import { MAX_FILE_BYTES, attachmentIds, type Attachment, type StoredAttachment } from '../domain/attachments.ts'
import { DEFAULT_MACHINE, machines, type Where } from '../domain/places.ts'
import type {
  ApprovalDecision, ApprovalRequest, AttachmentStore, ChatStore, EngineEvent, FleetLog, FleetModeStore, HomeFolders, InboxStore, KeyValue, Notice, NoticeLog, OneShot, Steer, TraceSignal, TurnEngine,
  TurnRequest, TurnResult, ControlCaller, LimeadeServerFor,
} from '../ports.ts'
import { offeredChoices } from '../ports.ts'
import type { TraceCollector, TurnStart, TurnTap } from './trace-collector.ts'
import { threadNote, withoutRunTag, type RunSession } from '../domain/monitors.ts'
import { contextCap, nearlyFull } from '../domain/context-budget.ts'
import type { ActivityStep } from '../domain/router-activity.ts'
import { assistantAskedLast, assistantTalkingLast } from '../domain/router.ts'
import { markSilent, oldSilentMarkers, silentMarkers } from '../domain/silent-events.ts'
import { toldText, untold } from '../domain/told.ts'

/** A turn's trace: its tap, and the key and start it keeps across a hub restart. */
interface TurnTrace {
  tap: TurnTap | null
  key: string
  at: number
}

/** What the Assistant is told about how it's reached, on Claude Code or Codex alike. */
const APP_NOTE = [
  "You are reached through Limeade, the user's app on their phone or computer, not your agent's own app.",
  'Each reply becomes a notification showing its first line, so open with a line that stands alone (in the format your instructions give).',
  "Start a reply with [quiet] when the user needn't be buzzed (for example a routine event you fully handled).",
  "When a reply needs the user (a decision, a question, something to look at), end it with the question; if there is no question but they must look, start the reply with [needs you]. That puts it in the app's bell.",
  "When finished work made something (a file, diagram, page, document or link), lead with it: the first line names it and the next line is where to open it (a link or its full path), then a line or two on what it is and any limitation that matters. Don't retell the workers' progress or the checks they ran; that stays in their history.",
  "If you can't point to it (no link, the file isn't there, the worker didn't say where), say that plainly and what you're doing about it, never just that it's ready.",
  'Link a file by its full path, like [Open the diagram](/full/path/to/diagram.html): Limeade opens it from that link and shows the path. A link to a bare file name opens nothing.',
]

/**
 * How the Assistant reaches its workers. `scripts`: a server's own fleet scripts (named as the Assistant
 * sees them, "~/bin/fleet"); `builtin`: the hub runs workers and bundles a `fleet` command; none: no workers.
 */
export type FleetNotes =
  | { kind: 'scripts'; fleet: string; fleetDir: string; handoff: string | null }
  | { kind: 'builtin'; handoff?: string | null }

/** The command the Assistant acks fleet events with. */
export function ackCommand(f: FleetNotes | null | undefined): string {
  return f?.kind === 'scripts' ? `${f.fleet} ack` : 'fleet ack'
}

function fleetNote(f: FleetNotes): string[] {
  if (f.kind === 'scripts') {
    return [
      `Fleet events arrive as messages starting with "[fleet event]": handle them exactly as you would a fleet-rewake wake-up, then ${f.fleet} ack.`,
      `Do not write your session id to ${f.fleetDir}/assistant-session; the hub delivers fleet events to you.`,
      'When your context gets large, hand off yourself: run the wrap-up skill, tell the user in one line, then after your reply schedule POST /chats/assistant/new-session (see assistant.md); never ask them to start it.',
    ]
  }
  return [
    'Hand bigger jobs to workers: other agent sessions that run beside you, each in its own folder. Write the brief to a file first (goal, where, what done looks like, what not to touch), then run `fleet start <role> "<Title>" <folder> <brief-file>` (`-` as the role runs it without one).',
    "A worker is a role + a runtime + a model, fixed for the job. With no `--runtime`/`--model` it gets its role's first combo (or yours when the role has none); `limeade roles` lists each role's combos and what each is good for, so pick the cheapest that fits the job with `--runtime <id> --model <id>`, and split a job that needs different models into separate workers. When a cheap result fails your check, run `limeade runs set <worker> failed`, then start it again on a bigger combo with `--escalates <worker>`. `limeade runs` shows which combos have worked.",
    "Workers are the only handed-off work the user can see: they show under the workers icon at the top of Limeade's Assistant chat. You have no subagents of your own here, so any job you hand off goes to a worker, even where other instructions say to use your subagents. Tell the user a job is started only after `fleet start` succeeded, naming the worker.",
    '`fleet list` shows your workers, `fleet show <name>` one worker\'s reports and last reply, `fleet send <name> "<text>"` answers or steers it, `fleet restart <name> ["<text>"]` ends a stuck turn and has it carry on in the same session (also after you add an allow rule for a prompt it was stuck on), `fleet stop <name>` stops it. Track jobs with `fleet task add|set|list`; `fleet digest` shows everything.',
    'Worker news arrives as messages starting with "[fleet event]": handle each (answer the worker yourself when the user already decided; otherwise tell the user), then run `fleet ack`.',
    'A message may start with an "Owed:" list: workers waiting on you (a question or block nobody answered, one gone quiet mid-job, one done but not stopped, one paused 4 h+ on a wait that is yours or no one else\'s). Clear each one (answer with `fleet send`, `fleet restart` or `fleet stop`, or ask the user) before you end your turn; `fleet owed` shows the list.',
  ]
}

/** How the Assistant reaches its workers through Limeade's own tools (the `limeade` MCP server). */
const TOOLS_NOTE = [
  'Hand bigger jobs to workers: other agent sessions that run beside you, each in its own folder. Your tools for them are on the `limeade` MCP server: start one with `worker_start` (role, title, folder and the brief: goal, where, what done looks like, what not to touch).',
  "A worker is a role + a runtime + a model, fixed for the job. With no `runtime`/`model` it gets its role's first combo (or yours when the role has none); `roles` lists each role's combos and what each is good for, so pick the cheapest that fits the job, and split a job that needs different models into separate workers. When a cheap result fails your check, `worker_stop` it with outcome failed, then start it again on a bigger combo with `escalates` set to that worker. `limeade runs` shows which combos have worked.",
  "Workers are the only handed-off work the user can see: they show under the workers icon at the top of Limeade's Assistant chat. You have no subagents of your own here, so any job you hand off goes to a worker, even where other instructions say to use your subagents. Tell the user a job is started only after `worker_start` succeeded, naming the worker.",
  '`workers` lists your workers (with a name: that worker\'s reports and last reply), `worker_send` answers or steers one, `worker_restart` ends a stuck turn and has it carry on in the same session (also after you add an allow rule for a prompt it was stuck on), `worker_stop` stops it. Track jobs with `tasks` and `task_set`, and monitors with `monitors` and `monitor_set`. Set a role\'s combos with `role_set`; see and set up runtimes with `runtimes` and `runtime_set`.',
  'Worker news arrives as messages starting with "[fleet event]": handle each (answer the worker yourself when the user already decided; otherwise tell the user), then call `ack` with the last event number. `worker_send`, `worker_restart` and `worker_stop` ack that worker\'s events as well.',
  'A message may start with an "Owed:" list: workers waiting on you (a question or block nobody answered, one gone quiet mid-job, one done but not stopped, one paused 4 h+ on a wait that is yours or no one else\'s). Clear each one (`worker_send`, `worker_restart` or `worker_stop`, or ask the user) before you end your turn; `inbox` shows unhandled events and the Owed list.',
  'A worker\'s done carries proof the hub has checked (its checks, files and what it did not check): the event sums it up and `workers <name>` lists it. Judge it before you tell the user it is done; "[no proof]" means it reported with `fleet status`, so check it yourself or ask for proof. Number a brief\'s "## Done when" items: each done must cover every number in a check or in not_checked.',
  'Only if the limeade tools are missing, the `fleet` command does the same (`fleet start|send|restart|stop|list|show|owed|ack|task`).',
]

/** `tools`: this session has Limeade's own tools (the control plane), so it's told those, not the fleet command. */
export function assistantNote(fleet: FleetNotes | null | undefined, tools = false): string {
  return [...APP_NOTE, ...(fleet ? (tools && fleet.kind === 'builtin' ? TOOLS_NOTE : fleetNote(fleet)) : [])].join(' ')
}

/** Put before the first message of a new Assistant session: pick up where the last one left off. */
export function freshStart(fleet: FleetNotes | null | undefined, tools = false): string {
  if (!fleet) return ''
  if (fleet.kind === 'builtin' && tools) {
    return `(New assistant conversation, reached through Limeade. Before anything else, call \`workers\`, \`inbox\` and \`tasks\`${fleet.handoff ? ` and read ${fleet.handoff}` : ''} to see your workers and jobs so far.)\n\n`
  }
  if (fleet.kind === 'builtin') {
    return `(New assistant conversation, reached through Limeade. Before anything else, run \`fleet digest\`${fleet.handoff ? ` and read ${fleet.handoff}` : ''} to see your workers and jobs so far.)\n\n`
  }
  return `(New assistant conversation, reached through Limeade. Before anything else, run ${fleet.fleet} digest` +
    `${fleet.handoff ? ` and read ${fleet.handoff}` : ''} to pick up where the last assistant left off.)\n\n`
}

/**
 * The Assistant's last turn in a session, on an engine other than Claude Code, when its context is nearly
 * full: save what matters and write the handoff the next session reads.
 */
export function handoffPrompt(fleet: FleetNotes | null | undefined, percent: number): string {
  const where = fleet?.handoff ? ` and write your handoff to ${fleet.handoff}` : ''
  return `(From Limeade: your context is ${percent}% full, so a fresh session takes over after this turn. Don't start new work. ` +
    `Run the wrap-up skill to save what's worth keeping${where}, so the next session can pick up where you left off. ` +
    'Then reply with exactly [silent].)'
}

/** Said in the thread when the hub started a fresh Assistant session because its context was nearly full. */
export const HANDED_OFF = 'Context nearly full: a fresh session took over'

const WORKER_JOB = "You are a worker: the user's Assistant started you for one job and reads your reports, reached through Limeade."
const WORKER_WAITS = [
  'Nothing wakes you once your turn ends: wait for anything you start (a build, a deploy, CI) in the foreground before you end it, never leave it running in the background.',
  "You can't start, steer or stop other workers; if the job needs more hands or a different worker, say so with your report.",
  "A message from the user that isn't about your job isn't yours (it was sent to the wrong worker): don't do it or say you will; hand it back to the Assistant with a question (\"This isn't for me: <his words>\") and carry on with your own work.",
  // Codex on UI work kept dropping earlier edits when a new change came in: each change builds on the last.
  'Each change adds on to the work so far: edit the files as they are now, change only what was asked, and never undo, restore or rewrite away earlier changes (yours or anyone\'s) unless told to.',
]

/** Told to every worker the hub runs with Limeade's own tools (the control plane), on top of its persona. */
export const WORKER_NOTE = [
  WORKER_JOB,
  'Report with your tools on the `limeade` MCP server: `report` working when you start (paused, blocked or failed, with one line why, when you stop for those);',
  '`ask` with the question when you need an answer (then end your turn; the answer comes as your next message); its `for` is "assistant" (the default: tech, git, setup and permission questions, which never reach the user) or "user" only for a decision truly the user\'s (money, posting publicly, deleting, his own hands needed); `done` when the job is finished, with proof:',
  '`summary` (what changed), `checks` (each check you ran: what, command, pass or fail, an output excerpt, `for` the brief\'s "Done when" item numbers it covers, `rerun` true to have the hub run it again),',
  '`proof` (paths of files made during the job: screenshots, logs, test output, kept in your folder, your worktree or /tmp/<your name>), `not_checked` (what you did not check, or "nothing"; a skipped "Done when" item starts with its number),',
  '`left_open` (each unfinished or waiting item and who it waits on; [] for none) and, when the job made something to look at, `links` saying where it is: its link or full path. The hub checks the proof before recording; if it refuses, fix what it says and call done again.',
  'Every turn that ends with you stopping work ends with `done`, `ask` or a `report` that isn\'t working. `brief` shows your brief, the Assistant\'s latest message and your last report again (after a restart or compaction).',
  'Only if you have no limeade tools, report with `fleet status <state> "<one line>"` instead (states: working, paused, needs-decision, blocked, done, failed; a done line ends with `Left open: …` and says where what it made is).',
  ...WORKER_WAITS,
].join(' ')

/** Told to a worker that has no control plane (a hub without one): it reports with the fleet command. */
export const WORKER_CLI_NOTE = [
  WORKER_JOB,
  'Report with `fleet status <state> "<one line>"` (states: working, paused, needs-decision, blocked, done, failed): working when you start,',
  'needs-decision with the question when you need an answer (then end your turn; the answer comes as your next message), blocked when something stops you,',
  'done with the outcome when the job is finished, failed if you give up. Every turn that ends with you stopping work ends with one of these.',
  'When the job made something to look at (a file, diagram, page or link), your done line says where it is: its link or full path.',
  ...WORKER_WAITS,
].join(' ')

/** Said in the thread when a turn was cut off by the hub stopping or restarting (one that couldn't outlive it). */
export const RESTARTED = "That didn't finish: the hub restarted in the middle of it. Ask again if you still need it."

/** A turn's result, with the agent whose session it ran in. */
type AgentResult = TurnResult & { agent?: AgentId }

export interface PendingApproval extends ApprovalRequest {
  id: string
  chatId: string
  chatTitle: string
  at: string
}

export interface ChatState extends Chat {
  busy: boolean
  /** His messages still waiting behind the running turn (sent while it ran): it shows above them. */
  waiting?: string[]
  /** The running turn so far, so a page that (re)loads mid-reply shows all of it. */
  live?: LiveText
  /** The Assistant's chat in router mode: the router's steps on his latest message (while it's busy). */
  activity?: (ActivityStep & { at: string })[]
}

interface LiveText {
  messageId: string
  text: string
  steps: Step[]
  /** Set when he sent a message into the turn: the turn's text and steps already landed above it. */
  cut?: TurnCut
  /** Who the turn answers and its model, for the part of the reply that lands above his message. */
  source: Source
  model: string
  /** The Assistant's handoff turn: streamed to no one, and nothing of it lands in the thread. */
  hush?: true
}

export class HubError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** What chats need from the agent registry. */
export interface RegistryAgents {
  engine(id: string): Promise<TurnEngine | null>
  usable(id: string): Promise<boolean>
  nameOf(id: string): string | null
}

/** The engine for a turn engine key: a built-in one, or a registry agent's. */
export async function engineOf(engines: Partial<Record<string, TurnEngine>>, registry: RegistryAgents | undefined, key: TurnEngineKey): Promise<TurnEngine | undefined> {
  if (key.startsWith('agent:')) return (await registry?.engine(key.slice('agent:'.length))) ?? undefined
  return engines[key]
}

interface Deps {
  store: ChatStore
  notices: NoticeLog
  /** Claude Code on Claude and local models; Codex (when it's set up on this hub) on its own and local models. */
  engines: { claude: TurnEngine; local: TurnEngine; codex?: TurnEngine; codexLocal?: TurnEngine }
  /** Agents added by configuration (agents/<id>.json). */
  registry?: RegistryAgents
  fleet: FleetLog
  fleetMode: FleetModeStore
  /** alias -> latest Claude model id, so the picker can say "Opus 5.5". */
  claudeVersions: KeyValue
  defaultChatModel: string
  /** The bell (Assistant only). */
  inbox?: InboxStore
  /** Files sent with messages (Claude chats only). */
  uploads?: AttachmentStore
  /** Where plain chats may run (folders under home), and the folder a new chat starts in. */
  folders?: HomeFolders
  defaultFolder?: string
  /**
   * Names a plain chat after its first exchange: Claude chats ask Haiku, local chats ask their own model
   * (so a local conversation stays on the user's machines). Without it, chats keep their first-message title.
   */
  titler?: { claude: OneShot; local: OneShot }
  /** This computer's name in "where" (Settings shows it too). */
  machineName?: string
  /** How the Assistant reaches workers (and is told so); none: it has no workers. */
  fleetNotes?: FleetNotes | null
  /** Limeade's own MCP server (the control plane) for the Assistant's and workers' sessions; none: they use the fleet command. */
  limeadeServer?: LimeadeServerFor
  /** A worker's turn limit (longer than a chat's: a worker may work for hours); the engine's when absent. */
  workerTurnTimeoutMs?: number
  /** A fresh Assistant session past this many tokens of context; overrides the headroom. */
  assistantContextCap?: number
  /** A fresh Assistant session this many tokens past its session's starting size (dispatch mode: 60k, a small context answers fast). */
  assistantContextHeadroom?: number
  /** Workers' chats send notifications too; off (the default): their news goes only to the Assistant. */
  workersNotify?: boolean
  /** Insights: the Assistant's and workers' turns as traces. */
  traces?: TraceCollector | null
  /** A monitor thread's opening when its latest run's session can't be carried on: the monitor's job and last runs. */
  monitorPrimer?: (monitorId: string) => string | null
  /** The Assistant's handoff note (none written: null), carried into its fresh sessions with its recent messages. */
  handoffNote?: () => Promise<HandoffNote | null>
  /** The Assistant's open items (jobs not done, live workers), one line each, for its fresh sessions. */
  openItems?: () => Promise<string[]>
  now?: () => Date
}

/**
 * Emits:
 *  'message'  { chatId, message }               a new or finished message
 *  'delta'    { chatId, messageId, text, at }   streamed reply text; `at` is where it goes in the reply so far
 *  'live'     { chatId, messageId, text, steps } a running turn so far (picked up after a hub restart)
 *  'step'     { chatId, messageId, step }       a tool call in a running turn
 *  'busy'     { chatId, busy }
 *  'activity' { chatId, steps }                the router's steps on his latest message (the Assistant's chat)
 *  'approval' PendingApproval
 *  'approval_done' { id, decision }             answered, or 'expired' when its turn ended
 *  'turn_failed' { chatId, model, error }     a turn ended with an error (the sign-in check looks for auth errors)
 *  'events_hidden' { chatId, messageIds }       event lines a [silent] turn handled: the chat drops them
 *  'silent'   { chatId }                        a turn ended with a [silent] reply: handled, nothing shown
 *  'notice'   Notice
 *  'chat'     ChatSummary                       created, renamed or deleted (deleted: true)
 *  'inbox'    { items: InboxItem[] }            the bell changed
 */
export class Conversations extends EventEmitter {
  private d: Deps
  private tails = new Map<string, Promise<unknown>>()
  private running = new Map<string, AbortController>()
  private approvals = new Map<string, { pending: PendingApproval; answer: (d: ApprovalDecision, m?: string) => void }>()
  private now: () => Date
  private closing = false
  /** Chats whose running turn outlives the hub (Claude Code, in its keeper). */
  private kept = new Set<string>()
  private writes = new Set<Promise<unknown>>()
  private live = new Map<string, LiveText>()
  /** Running turns that take his messages as they run (steering), by chat. */
  private steers = new Map<string, Steer>()
  /** His Assistant messages the router handed on: how long routing took, until their turn is traced. */
  private routed = new Map<string, number>()

  constructor(deps: Deps) {
    super()
    this.d = deps
    this.now = deps.now ?? (() => new Date())
    // Approvals are asked again by turns that are picked up; the old bell items point at nothing.
    void this.clearInbox((i) => i.kind === 'approval')
    this.hideOldEvents()
    this.resumeTurns()
  }

  /**
   * The hub is stopping (usually a restart). Claude Code turns keep running and the next hub picks them
   * up; queued turns wait for it. Anything else (a chat-only model's request) stops and saves what it had.
   */
  async close(): Promise<void> {
    this.closing = true
    const others = () => [...this.running].filter(([id]) => !this.kept.has(id))
    for (const [, ctl] of others()) ctl.abort()
    while (others().length) await new Promise((r) => setTimeout(r, 10))
    await Promise.allSettled([...this.writes])
  }

  /**
   * At start: pick up the turns an earlier hub left running, then the turns queued behind them. A turn
   * that can't be picked up (the hub died with a plain chat's request, or the box went down) is said out loud.
   */
  private resumeTurns() {
    for (const chat of this.d.store.list()) {
      const live = chat.liveTurn
      // A registry agent's engine is found asynchronously: it's picked up (or said lost) a moment later.
      if (live?.engine.startsWith('agent:')) {
        void engineOf(this.d.engines, this.d.registry, live.engine).then((engine) => {
          if (engine?.reattach) this.pickUp(chat.id, live, engine)
          else void this.chain(chat.id, async () => {
            await this.addTurnMessage(chat.id, this.newMessage('error', 'system', RESTARTED))
            await this.markTurn(chat.id, false)
          })
        })
        continue
      }
      const engine = live ? this.d.engines[live.engine as keyof Deps['engines']] : undefined
      if (live && engine?.reattach) this.pickUp(chat.id, live, engine)
      else if (chat.turnRunning) {
        void this.chain(chat.id, async () => {
          await this.addTurnMessage(chat.id, this.newMessage('error', 'system', RESTARTED))
          await this.markTurn(chat.id, false)
        })
      }
      for (const q of chat.queuedTurns ?? []) void this.queue(chat.id, q)
    }
  }

  private async markTurn(id: string, on: boolean) {
    if (id !== ASSISTANT_ID && !this.d.store.get(id)) return // deleted mid-turn
    await this.save(id, ({ turnRunning: _, liveTurn: _l, ...c }) => (on ? { ...c, turnRunning: this.now().toISOString() } : c))
  }

  // ---------- reading ----------

  /** His own chats, for the Chat list. Workers' chats open from the Assistant's workers icon and links instead. */
  list(): ChatSummary[] {
    return this.d.store
      .list()
      .filter((c) => c.kind === 'chat' && !c.worker && !c.monitor)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => summarize(this.withWhere(c)))
  }

  /** The chats of the workers the Assistant started. */
  workerChats(): ChatState[] {
    return this.d.store
      .list()
      .filter((c) => c.kind === 'chat' && c.worker)
      .map((c) => this.get(c.id))
  }

  get(id: string): ChatState {
    let chat = id === ASSISTANT_ID ? this.assistant() : this.d.store.get(id)
    if (!chat) throw new HubError(404, 'No such chat')
    const live = this.live.get(id)
    // A monitor's thread: replies kept before tags were dropped show without them too.
    if (chat.monitor) chat = { ...chat, messages: chat.messages.map((m) => (m.role === 'assistant' ? { ...m, text: withoutRunTag(m.text) } : m)) }
    const activity = id === ASSISTANT_ID && this.routerSteps.length ? { activity: [...this.routerSteps] } : {}
    return { ...this.withWhere(chat), busy: this.running.has(id) || this.queuedFor(id) || this.starting.has(id) || (id === ASSISTANT_ID && this.routing > 0), waiting: this.waiting(id), ...(live && !live.hush ? { live: { ...live, steps: [...live.steps] } } : {}), ...activity }
  }

  pendingApprovals(): PendingApproval[] {
    return [...this.approvals.values()].map((a) => a.pending)
  }

  busyChats(): string[] {
    return [...this.running.keys()]
  }

  // ---------- changing ----------

  async create(opts: { model?: unknown; effort?: unknown; where?: unknown; agent?: unknown }): Promise<ChatState> {
    const where = opts.where === undefined ? this.defaultWhere() : await this.validWhere(opts.where)
    const agent = opts.agent === undefined ? 'claude' : await this.validAgent(opts.agent)
    const model = this.validModel(opts.model) ?? this.d.defaultChatModel
    this.checkFits(agent, model)
    const at = this.now().toISOString()
    const chat: Chat = {
      id: randomUUID(),
      kind: 'chat',
      title: 'New chat',
      model,
      effort: isEffort(opts.effort) ? opts.effort : 'medium',
      mode: 'auto',
      claudeSession: null,
      ...(agent !== 'claude' ? { agent } : {}),
      ...(where ? { where } : {}),
      createdAt: at,
      updatedAt: at,
      messages: [],
    }
    await this.d.store.save(chat)
    this.emit('chat', summarize(chat))
    return { ...chat, busy: false }
  }

  /**
   * A worker the Assistant starts: a chat in its folder, named by the Assistant, on the given agent and
   * model (else the Assistant's), in auto mode, told the brief as its first message.
   */
  async createWorker(o: { title: string; worker: WorkerInfo; folder: string; brief: string; agent?: unknown; model?: unknown }): Promise<ChatState> {
    const assistant = this.assistant()
    const where = await this.validWhere({ folder: o.folder })
    const agent = o.agent === undefined ? (assistant.agent ?? 'claude') : await this.validAgent(o.agent)
    const model = o.model === undefined ? assistant.model : this.validModel(o.model)
    if (!model) throw new HubError(400, 'Unknown model')
    this.checkFits(agent, model)
    const at = this.now().toISOString()
    const chat: Chat = {
      id: randomUUID(),
      kind: 'chat',
      title: o.title,
      renamed: true,
      model,
      effort: assistant.effort,
      mode: 'auto',
      claudeSession: null,
      ...(agent !== 'claude' ? { agent } : {}),
      where,
      worker: o.worker,
      createdAt: at,
      updatedAt: at,
      messages: [],
    }
    await this.d.store.save(chat) // not told to the Chat list: it opens from the Assistant's workers icon and links
    await this.send(chat.id, o.brief)
    return this.get(chat.id)
  }

  /**
   * A worker taken over from a Claude Code session started elsewhere (a fleet script's terminal session):
   * its next message resumes that session, so it carries on with everything it knew. No turn starts now.
   */
  async adoptWorker(o: { title: string; worker: WorkerInfo; folder: string; session: string }): Promise<ChatState> {
    const assistant = this.assistant()
    const where = await this.validWhere({ folder: o.folder })
    const model = (assistant.agent ?? 'claude') === 'claude' ? assistant.model : this.d.defaultChatModel.startsWith('claude:') ? this.d.defaultChatModel : 'claude:opus'
    const at = this.now().toISOString()
    const chat: Chat = {
      id: randomUUID(),
      kind: 'chat',
      title: o.title,
      renamed: true,
      model,
      effort: assistant.effort,
      mode: 'auto',
      claudeSession: o.session,
      where,
      worker: o.worker,
      createdAt: at,
      updatedAt: at,
      messages: [this.newMessage('event', 'system', 'Moved here from its terminal session; it keeps that conversation')],
    }
    await this.d.store.save(chat)
    return this.get(chat.id)
  }

  /**
   * A monitor's thread: a chat in its folder, as its agent, holding its runs so far. Replies carry on in
   * the latest run's session (on what it ran on), else in a new one on what the Assistant runs on.
   */
  async createMonitorThread(o: { monitorId: string; name: string; cwd: string; agent: string | null; messages: Message[]; session: RunSession | null }): Promise<string> {
    const assistant = this.assistant()
    const where = await this.validWhere({ folder: o.cwd })
    const at = this.now().toISOString()
    const chat: Chat = {
      id: randomUUID(),
      kind: 'chat',
      title: o.name,
      renamed: true,
      model: assistant.model,
      effort: assistant.effort,
      mode: 'auto',
      claudeSession: null,
      ...(assistant.agent && assistant.agent !== 'claude' ? { agent: assistant.agent } : {}),
      where,
      monitor: { id: o.monitorId, ...(o.agent ? { persona: o.agent } : {}) },
      createdAt: at,
      updatedAt: at,
      messages: o.messages,
    }
    await this.d.store.save(o.session ? withSession(chat, o.session) : chat) // never told to the Chat list
    return chat.id
  }

  /** A finished run into its monitor's thread; false when the thread is gone. */
  async addMonitorRun(id: string, messages: Message[], session: RunSession | null): Promise<boolean> {
    if (!this.d.store.get(id)?.monitor) return false
    await this.save(id, (c) => {
      const have = new Set(c.messages.map((m) => m.id))
      const next = { ...c, messages: trimThread([...c.messages, ...messages.filter((m) => !have.has(m.id))]) }
      return session ? withSession(next, session) : next
    })
    for (const message of messages) this.emit('message', { chatId: id, message })
    return true
  }

  /** A monitor thread's messages; null when there's no such thread. */
  monitorThreadMessages(id: string): readonly Message[] | null {
    const chat = this.d.store.get(id)
    return chat?.monitor ? chat.messages : null
  }

  /** The monitor was renamed, moved or given another agent. A new folder starts a new session. */
  async updateMonitorThread(id: string, o: { name: string; cwd: string; agent: string | null }): Promise<void> {
    const chat = this.d.store.get(id)
    if (!chat?.monitor) return
    const where = await this.validWhere({ folder: o.cwd })
    const moved = where.folder !== chat.where?.folder
    await this.save(id, (c) => ({
      ...c, title: o.name, where, monitor: { id: c.monitor!.id, ...(o.agent ? { persona: o.agent } : {}) }, ...(moved ? { claudeSession: null } : {}),
    }))
  }

  /** Changes a worker's record (e.g. stopped), keeping the chat. */
  async setWorker(id: string, worker: WorkerInfo): Promise<void> {
    await this.save(id, (c) => ({ ...c, worker }))
  }

  /**
   * Model, effort, mode, plain chat, title or where (machine and folder). Claude Code keeps its sessions
   * per folder, so a new folder starts a fresh Claude session.
   */
  async update(id: string, patch: { model?: unknown; effort?: unknown; mode?: unknown; plainChat?: unknown; title?: unknown; where?: unknown; agent?: unknown }): Promise<ChatState> {
    const chat = this.get(id)
    const next: Chat = { ...chat }
    if (patch.where !== undefined) {
      if (chat.kind !== 'chat') throw new HubError(400, 'The Assistant always works from ~/dev')
      const where = await this.validWhere(patch.where)
      if (where.folder !== chat.where?.folder || where.machine !== chat.where?.machine) {
        next.where = where
        next.claudeSession = null
      }
    }
    if (patch.model !== undefined) {
      const model = this.validModel(patch.model)
      if (!model) throw new HubError(400, 'Unknown model')
      next.model = model
    }
    if (patch.agent !== undefined) {
      const agent = await this.validAgent(patch.agent)
      if (agent === 'claude') delete next.agent
      else next.agent = agent
    }
    if (patch.model !== undefined || patch.agent !== undefined) this.checkFits(next.agent ?? 'claude', next.model)
    if (patch.effort !== undefined) {
      if (!isEffort(patch.effort)) throw new HubError(400, 'effort must be low, medium or high')
      next.effort = patch.effort
    }
    if (patch.mode !== undefined) {
      if (!isMode(patch.mode)) throw new HubError(400, 'mode must be ask, acceptEdits, auto or plan')
      next.mode = patch.mode
    }
    if (patch.plainChat !== undefined) {
      if (typeof patch.plainChat !== 'boolean') throw new HubError(400, 'plainChat is true or false')
      if (patch.plainChat) next.plainChat = true
      else delete next.plainChat
    }
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim()) throw new HubError(400, 'Give it a title')
      next.title = titleFrom(patch.title, 80)
      next.renamed = true
    }
    const { busy: _busy, activity: _activity, ...plain } = next as ChatState
    await this.d.store.save(plain)
    this.tellChatList(plain)
    return { ...plain, busy: chat.busy }
  }

  async remove(id: string): Promise<void> {
    if (id === ASSISTANT_ID) throw new HubError(400, "The Assistant thread can't be deleted")
    const chat = this.get(id)
    this.stop(id)
    await this.d.store.remove(id)
    this.emit('chat', { ...summarize(chat), deleted: true })
  }

  /** One file for a coming message, saved on the box. */
  async upload(id: string, name: unknown, body: AsyncIterable<Uint8Array>): Promise<Attachment> {
    this.get(id)
    if (!this.d.uploads) throw new HubError(503, 'Uploads are not set up on this hub')
    const saved = await this.d.uploads.save(id, typeof name === 'string' && name ? name : 'file', body, MAX_FILE_BYTES)
    if (saved === 'too-big') throw new HubError(413, `Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB`)
    return saved
  }

  /** A file sent in this chat, to show or download. */
  async attachment(id: string, fileId: string): Promise<StoredAttachment> {
    this.get(id)
    const file = await this.d.uploads?.get(id, fileId)
    if (!file) throw new HubError(404, 'No such file')
    return file
  }

  /** The user's message. Recorded at once; the reply streams and lands when its turn has run. */
  async send(id: string, text: unknown, attachments?: unknown, replyTo?: string): Promise<Message> {
    let ids: string[]
    try {
      ids = attachmentIds(attachments)
    } catch (err) {
      throw new HubError(400, (err as Error).message)
    }
    if (typeof text !== 'string' || (!text.trim() && !ids.length)) throw new HubError(400, 'Say something')
    const chat = this.get(id)
    const files: StoredAttachment[] = []
    for (const fileId of ids) {
      const f = await this.d.uploads?.get(id, fileId)
      if (!f) throw new HubError(400, 'One of the files is gone; attach it again')
      files.push(f)
    }
    const message: Message = {
      ...this.newMessage('user', 'chat', text.trim()),
      ...(files.length ? { attachments: files.map(({ path: _p, ...a }) => a) } : {}),
      ...(id === ASSISTANT_ID && replyTo && this.get(id).messages.some((m) => m.id === replyTo && m.job) ? { replyTo } : {}),
    }
    const title = chat.kind === 'chat' && !chat.renamed && chat.messages.length === 0 ? titleFrom(text || files[0]!.name) : chat.title
    // A turn is running and nothing of his waits behind it: his message goes into that turn (steering).
    const steer = this.steers.get(id)
    if (id === ASSISTANT_ID && this.router && !files.length) {
      await this.save(id, (c) => ({ ...c, messages: [...c.messages, message] }))
      this.emit('message', { chatId: id, message })
      // Busy while it routes (a role pick or a new worker can take seconds after the ack), so nothing looks idle.
      this.routerSteps = []
      this.routing++
      this.emitBusy(id, true)
      const job = message.replyTo ? chat.messages.find((m) => m.id === message.replyTo)?.job ?? null : null
      void this.router(message.text, job).catch((err) => console.error(`router: ${(err as Error).message}`)).finally(() => {
        this.routing--
        this.emitBusy(id, this.get(id).busy)
      })
    } else if (steer && !this.waiting(id).length) {
      await this.steerIn(id, message, files, steer)
    } else {
      await this.save(id, (c) => ({ ...c, title, messages: [...c.messages, message] }))
      if (title !== chat.title) this.tellChatList(this.d.store.get(id)!)
      // Queued first, so the app knows it waits (when a turn is running) as soon as it shows.
      void this.enqueue(id, 'chat', message.text, [], message.id, files)
      this.emit('message', { chatId: id, message })
    }
    // He answered: open questions and "look at this" items are done.
    if (id === ASSISTANT_ID) await this.clearInbox((i) => i.kind === 'question' || i.kind === 'look')
    return message
  }

  /**
   * His message into the running turn (steering). What the turn has said so far lands above it as a
   * reply of its own, his message goes under it, and the rest of the turn streams below as a new reply,
   * so the thread reads in the order things happened. If the turn ends without taking it in, it runs as
   * a turn of its own after.
   */
  private async steerIn(id: string, message: Message, files: readonly StoredAttachment[], steer: Steer, prompt = message.text) {
    // The Assistant is told first what its chat showed him since its last input (domain/told.ts).
    if (id === ASSISTANT_ID) {
      const told = await this.tellAssistant(message.id)
      if (told) prompt = `${told}\n\n${prompt}`
    }
    const took = steer({ id: message.id, prompt, ...(files.length ? { attachments: files } : {}) })
    const live = this.live.get(id)
    let part: Message | null = null
    let carried = ''
    if (live) {
      // Markdown still open (a link, code block, bold…) goes below with the rest, so both replies read whole.
      const open = openMarkdownFrom(live.text)
      const at = live.steps.some((s) => (s.at ?? 0) > open) ? live.text.length : open
      carried = live.text.slice(at)
      const cut: TurnCut = { text: (live.cut?.text ?? 0) + at, steps: (live.cut?.steps ?? 0) + live.steps.length }
      if (live.text.slice(0, at).trim() || live.steps.length) part = this.partReply(id, { ...live, text: live.text.slice(0, at) })
      // From here the turn's words and steps go to a new reply, below his message.
      this.live.set(id, { ...live, messageId: part ? randomUUID() : live.messageId, text: carried, steps: [], cut })
    }
    const next = this.live.get(id)
    message = { ...message, steered: true, ...(id === ASSISTANT_ID ? { told: true as const } : {}) }
    await this.save(id, (c) => ({
      ...c,
      // (Router mode: his message is in the chat already; it moves below the reply so far.)
      messages: [...c.messages.filter((m) => m.id !== message.id), ...(part ? [part] : []), message],
      ...(c.liveTurn && next ? { liveTurn: { ...c.liveTurn, replyId: next.messageId, ...(next.cut ? { cut: next.cut } : {}) } } : {}),
    }))
    // `before`: wherever his message already is on screen (the app adds it when the send returns).
    if (part) this.emit('message', { chatId: id, message: part, before: message.id })
    this.emit('message', { chatId: id, message })
    if (part && carried) this.emit('live', { chatId: id, messageId: next!.messageId, text: carried, steps: [] })
    void took.then((ok) => {
      if (!ok) void this.enqueue(id, 'chat', prompt, [], message.id, [...files])
    })
  }

  /** Messages sent into a turn that came back after a hub restart and are queued again, so none runs twice. */
  private requeued = new Set<string>()

  /**
   * A message an earlier hub sent into the running turn came back undelivered: it runs as a turn of its
   * own, once (not when it's already waiting in the queue).
   */
  private async requeueSteered(id: string, messageId: string) {
    if (this.requeued.has(messageId) || this.waiting(id).includes(messageId)) return
    const chat = id === ASSISTANT_ID ? this.assistant() : this.d.store.get(id)
    const message = chat?.messages.find((m) => m.id === messageId && m.role === 'user')
    if (!message) return
    this.requeued.add(messageId)
    const files = await this.filesFor(id, (message.attachments ?? []).map((a) => a.id))
    void this.enqueue(id, 'chat', message.text, [], message.id, files)
  }

  /** The running turn's reply so far, as it lands above a message he sent into it: tags off, no notification. */
  private partReply(id: string, live: LiveText): Message {
    const parts = turnParts(live.text, live.steps)
    const notes = parts.notes.map((n) => ({ ...n, text: dropTags(dropDirectives(n.text)).trim() })).filter((n) => n.text)
    const unquiet = readQuiet(dropDirectives(parts.reply))
    const text = dropTags(id === ASSISTANT_ID ? readNeeds(unquiet.text).text : unquiet.text)
    return {
      ...this.newMessage('assistant', live.source, text),
      id: live.messageId,
      steps: [...live.steps],
      ...(notes.length ? { notes } : {}),
      model: live.model,
      ...(unquiet.quiet ? { quiet: true } : {}),
    }
  }

  // ---------- the bell ----------

  inboxItems(): InboxItem[] {
    return [...(this.d.inbox?.all() ?? [])].sort((a, b) => a.at.localeCompare(b.at))
  }

  async dismiss(itemId: string): Promise<void> {
    const item = this.d.inbox?.all().find((i) => i.id === itemId)
    if (!item) return
    if (item.kind === 'approval') throw new HubError(400, 'Answer the approval instead')
    await this.clearInbox((i) => i.id === itemId)
  }

  /** An old item: the assistant asks it again at the bottom of the thread, with context. */
  async reask(itemId: string): Promise<void> {
    const item = this.d.inbox?.all().find((i) => i.id === itemId)
    if (!item) throw new HubError(404, 'That item is already done')
    if (item.kind === 'approval') throw new HubError(400, 'Answer the approval instead')
    await this.clearInbox((i) => i.id === itemId)
    void this.enqueue(ASSISTANT_ID, 'chat', reaskPrompt(item), [])
  }

  /** A harmless bell item with a real notification, to check the bell and push end to end. */
  async testInboxItem(): Promise<InboxItem | null> {
    const item = await this.addInbox({ kind: 'look', title: 'Test from Limeade', body: 'The bell and notifications work. Swipe this away.' })
    await this.notify({ kind: 'needs', title: 'Please look', body: 'Test from Limeade', chatId: ASSISTANT_ID, inboxId: item?.id })
    return item
  }

  /**
   * Claude's sign-in needs the user (or not, with null). One bell item, changed in place as things fail;
   * a notification only when it first appears.
   */
  async signInAlert(a: { title: string; body: string } | null): Promise<void> {
    const open = this.d.inbox?.all().find((i) => i.kind === 'sign-in')
    if (!a) return open ? this.clearInbox((i) => i.kind === 'sign-in') : undefined
    if (open) {
      if (open.title === a.title && open.body === a.body) return
      await this.d.inbox!.put({ ...open, ...a })
      this.emit('inbox', { items: this.inboxItems() })
      return
    }
    const item = await this.addInbox({ kind: 'sign-in', ...a })
    await this.notify({ kind: 'needs', title: a.title, body: a.body, chatId: ASSISTANT_ID, inboxId: item?.id })
  }

  /** A one-off "take a look" from the hub itself (not tied to a message), with a notification. */
  async remind(title: string, body: string): Promise<void> {
    const item = await this.addInbox({ kind: 'look', title, body })
    await this.notify({ kind: 'needs', title, body, chatId: ASSISTANT_ID, inboxId: item?.id })
  }

  /**
   * A monitor run that failed or needs the user: one bell item per monitor (a newer run replaces it) and a
   * notification. It opens the run on the Monitors page; nothing goes into the Assistant's chat. A null
   * run clears the monitor's item (it was deleted).
   */
  async monitorAlert(monitorId: string, a: { runId: string; title: string; body: string } | null): Promise<void> {
    await this.clearInbox((i) => i.kind === 'monitor' && i.monitorId === monitorId)
    if (!a) return
    const item = await this.addInbox({ kind: 'monitor', monitorId, ...a })
    await this.notify({ kind: 'needs', title: a.title, body: a.body, chatId: `monitor:${monitorId}`, inboxId: item?.id })
  }

  /**
   * Insights checks that failed on a job, for checks set to tell the user: one bell item per job (a newer run
   * replaces it, null clears it), and no notification: a failing check is never worth a buzz.
   */
  async checkAlert(traceId: string, a: { title: string; body: string } | null): Promise<void> {
    const open = this.d.inbox?.all().some((i) => i.kind === 'check' && i.traceId === traceId)
    if (open) await this.clearInbox((i) => i.kind === 'check' && i.traceId === traceId)
    if (a) await this.addInbox({ kind: 'check', traceId, ...a })
  }

  private async addInbox(item: Omit<InboxItem, 'id' | 'at'>): Promise<InboxItem | null> {
    if (!this.d.inbox) return null
    const saved: InboxItem = { ...item, id: randomUUID(), at: this.now().toISOString() }
    await this.d.inbox.put(saved)
    this.emit('inbox', { items: this.inboxItems() })
    return saved
  }

  private async clearInbox(match: (i: InboxItem) => boolean): Promise<void> {
    const gone = (this.d.inbox?.all() ?? []).filter(match)
    if (!gone.length) return
    for (const i of gone) await this.d.inbox!.remove(i.id)
    this.emit('inbox', { items: this.inboxItems() })
  }

  /** Stops the running turn (Claude: an interrupt, then a kill). Queued turns still run. */
  stop(id: string): boolean {
    const ctl = this.running.get(id)
    if (!ctl) return false
    ctl.abort()
    return true
  }

  answer(approvalId: string, decision: unknown, message?: unknown): void {
    const a = this.approvals.get(approvalId)
    if (!a) throw new HubError(404, 'That approval has already been answered or has expired')
    if (decision !== 'yes' && decision !== 'always' && decision !== 'no') throw new HubError(400, 'decision must be yes, always or no')
    // Only what the agent offered: a choice it didn't offer is never stretched into a broader one.
    if (a.pending.choices && !a.pending.choices.includes(decision)) throw new HubError(400, `The agent didn't offer "${decision}" for this: pick one of ${a.pending.choices.join(', ')}`)
    this.approvals.delete(approvalId)
    a.answer(decision, typeof message === 'string' ? message.trim() : undefined)
    this.emit('approval_done', { id: approvalId, decision })
    void this.clearInbox((i) => i.approvalId === approvalId)
  }

  /** The next Assistant turn starts a new session (after the current one finishes). */
  async newAssistantSession(): Promise<void> {
    await this.chain(ASSISTANT_ID, async () => {
      await this.save(ASSISTANT_ID, (c) => ({ ...c, claudeSession: null }))
      await this.addMessage(ASSISTANT_ID, this.newMessage('event', 'system', 'New conversation started'))
    })
  }

  private owed: (() => Promise<string>) | null = null

  /** What the Assistant owes its workers, as the header put on each of its turns ('' for nothing). */
  /** The router Assistant (app/assistant-router.ts): his messages to the Assistant go to it instead of an Assistant turn. */
  private router: ((text: string, replyTo?: string | null) => Promise<void>) | null = null
  /** Router mode: messages being routed right now (the Assistant chat shows busy meanwhile). */
  private routing = 0
  /** Router mode: worker news the user already saw (its labelled reply) wakes no Assistant turn. */
  private quietEvent: ((e: FleetEvent) => boolean) | null = null
  /** Router mode: what the router did with his latest message, for the activity line; cleared when the chat goes idle. */
  private routerSteps: (ActivityStep & { at: string })[] = []
  routerStep(s: ActivityStep): void {
    this.routerSteps = [...this.routerSteps, { ...s, at: this.now().toISOString() }].slice(-20)
    this.emit('activity', { chatId: ASSISTANT_ID, steps: this.routerSteps })
  }

  /** Router mode: worker news only for the Assistant (a question to it, a waiting line): no line in his chat, and its turn's reply stays out too. */
  private assistantOnly: ((e: FleetEvent) => boolean) | null = null

  setRouter(route: (text: string, replyTo?: string | null) => Promise<void>, quiet?: (e: FleetEvent) => boolean, assistantOnly?: (e: FleetEvent) => boolean): void {
    this.router = route
    this.quietEvent = quiet ?? null
    this.assistantOnly = assistantOnly ?? null
  }

  /** The Assistant's turn is running and takes his messages as it runs, with nothing of his waiting behind it. */
  assistantSteerable(): boolean {
    return this.steerable(ASSISTANT_ID)
  }

  /** A turn is running in this chat and takes a message as it runs (nothing of his waits behind it). */
  steerable(id: string): boolean {
    return this.steers.has(id) && !this.waiting(id).length
  }

  /**
   * A turn is under way in this chat (it has said or done something, so its session exists) on a runtime that can't
   * take a message as it runs: a message would wait for its end.
   */
  cantSteer(id: string): boolean {
    const live = this.live.get(id)
    return this.running.has(id) && !this.steers.has(id) && !!live && (!!live.text.trim() || live.steps.length > 0)
  }

  /** The Assistant's own latest reply (its turns, not the router's lines or relayed worker replies), '' when none. */
  assistantLastReply(): string {
    return this.assistant().messages.findLast((m) => m.role === 'assistant' && m.source !== 'system' && m.text.trim())?.text ?? ''
  }

  /** Router mode: the Assistant's latest reply asked him something and no job asked since, so his message answers it. */
  assistantAskedLast(text: string): boolean {
    const asked = new Set((this.d.inbox?.all() ?? []).filter((i) => (i.kind === 'question' || i.kind === 'look') && i.messageId).map((i) => i.messageId!))
    return assistantAskedLast(this.assistant().messages, text, (id) => asked.has(id))
  }

  /** Router mode: he is talking with the Assistant (its own reply is the last thing in his chat, minutes ago). */
  assistantTalkingLast(text: string): boolean {
    return assistantTalkingLast(this.assistant().messages, text, this.now().getTime())
  }

  /** Router mode: a worker's note meant for the Assistant ("I've asked the Assistant…"), held from his chat: an Assistant turn. */
  async workerNote(job: string, text: string): Promise<void> {
    void this.enqueue(ASSISTANT_ID, 'chat', `(For you, not from him and not shown to him: the worker "${job}" says this to you. Answer it with your worker tools; reply exactly [silent] unless he must act.)\n\n${text}`, [])
  }

  /** Router mode: his message went to a worker by the router's choice: an Assistant turn now, so a wrong one is pulled back. */
  async sentToWorker(job: string, text: string): Promise<void> {
    void this.enqueue(ASSISTANT_ID, 'chat', `(For you, not from him: the router just sent this message of his to the worker "${job}", not to you. Check it is about that worker's job. If it is, reply exactly [silent]. If it isn't, or it follows up something you said, it was meant for you: tell that worker to ignore it with your worker tools, then do what he asks yourself.)\n\nHis message: ${text}`, [])
  }

  /** Router mode: his message is the Assistant's own business (a monitor, the backlog, a worker to stop): a real Assistant turn. */
  async routerToAssistant(text: string, note = '', routerMs?: number): Promise<void> {
    const message = this.assistant().messages.findLast((m) => m.role === 'user' && m.text === text.trim())
    if (message && routerMs !== undefined) {
      this.routed.set(message.id, routerMs)
      // One steered into a running turn never starts one of its own: keep only the latest few.
      for (const k of this.routed.keys()) if (this.routed.size > 20) this.routed.delete(k)
    }
    const prompt = note ? `${text}\n\n${note}` : text
    // A turn is running and nothing of his waits behind it: his message goes into that turn (steering), as in any chat.
    const steer = this.steers.get(ASSISTANT_ID)
    if (message && steer && this.assistantSteerable()) return this.steerIn(ASSISTANT_ID, message, [], steer, prompt)
    // A runtime that can't steer: it answers only when that turn ends, so he's told it's next (never silence).
    if (this.running.has(ASSISTANT_ID) || this.queuedFor(ASSISTANT_ID) || this.starting.has(ASSISTANT_ID)) await this.routerSay('assistant', "Got it, I'll answer this as soon as I finish what I'm on.")
    // Not awaited: the turn runs on its own, like any message of his.
    // (The note, what the router knows about his jobs right now, is for the Assistant only; his message shows as he wrote it.)
    void this.enqueue(ASSISTANT_ID, 'chat', prompt, [], message?.id)
  }

  /**
   * What the Assistant's chat showed him that its session hasn't seen, as a note for its next input ('' for
   * none), and marks the chat's messages so far (with `current`, the input itself) as seen by it. Ones queued
   * for a turn of their own stay unmarked.
   */
  private async tellAssistant(current?: string): Promise<string> {
    const skip = new Set(this.waiting(ASSISTANT_ID))
    const told = untold(this.assistant().messages, new Set([...skip, ...(current ? [current] : [])]))
    await this.save(ASSISTANT_ID, (c) => ({ ...c, messages: c.messages.map((m) => (m.told || skip.has(m.id) ? m : { ...m, told: true as const })) }))
    return toldText(told)
  }

  /** A line from the router into the Assistant's chat. */
  async routerSay(role: Message['role'], text: string): Promise<void> {
    // The router's own lines (acks, status) never buzz: quiet, as the Assistant's role asks of such replies.
    if (text.trim()) await this.addMessage(ASSISTANT_ID, { ...this.newMessage(role, 'system', text), ...(role === 'assistant' ? { quiet: true } : {}) })
  }

  /**
   * Router mode: a worker's reply in the Assistant's chat, labelled with its job, with the bell item and buzz the
   * Assistant's own reply about it would have had (a question: the bell and "needs you"; else a done or reply).
   */
  async routerReply(job: string, text: string, report: { state: string; text: string } | null, jobChat?: string): Promise<void> {
    if (!text.trim() || isSilent(text)) return
    // The worker wrote it by the Assistant role's talk rules: its [quiet] means no buzz, [needs you] the bell.
    const { text: said, quiet } = readQuiet(text)
    const { text: body, needs } = readNeeds(said)
    const message = { ...this.newMessage('assistant', 'system', `[${job}] ${body}`), ...(quiet ? { quiet: true } : {}), ...(jobChat ? { job: jobChat } : {}) }
    await this.addMessage(ASSISTANT_ID, message)
    text = body
    const asks = report?.state === 'needs-decision' || (!report && needs === 'question')
    if (quiet && !asks) return
    if (needs === 'look' && !asks) {
      const item = await this.addInbox({ kind: 'look', title: `${job}: ${notificationText(text)}`.slice(0, 200), body: notificationText(text), messageId: message.id })
      return this.notify({ kind: 'needs', title: `${job}: please look`, body: item?.title ?? notificationText(text), chatId: ASSISTANT_ID, inboxId: item?.id })
    }
    if (asks) {
      const title = report?.state === 'needs-decision' ? report.text.slice(0, 200) : questionLine(text)
      const item = await this.addInbox({ kind: 'question', title: `${job}: ${title}`, body: notificationText(text), messageId: message.id })
      await this.notify({ kind: 'needs', title: `${job} asks`, body: item?.title ?? title, chatId: ASSISTANT_ID, inboxId: item?.id })
    } else {
      await this.notify({ kind: report?.state === 'done' ? 'done' : 'reply', title: job, body: notificationText(text), chatId: ASSISTANT_ID })
    }
  }

  setOwed(header: () => Promise<string>): void {
    this.owed = header
  }

  /** Events a turn was handed and left unhandled, put once more at the top of the Assistant's next turn. */
  private reshow: FleetEvent[] = []

  /** Of these events, the ones the Assistant still hasn't handled (acked, or acted on their worker). */
  private async unhandled(events: readonly FleetEvent[]): Promise<FleetEvent[]> {
    if (!events.length) return []
    const cursor = await this.d.fleet.cursor()
    const handled = (await this.d.fleet.handled?.()) ?? new Set<number>()
    return events.filter((e) => !isHandled(e.seq, cursor, handled))
  }

  /** Hands unwoken fleet events to the Assistant, only while the fleet mode is "app". */
  async checkFleet(): Promise<boolean> {
    if ((await this.d.fleetMode.get()) !== 'app') return false
    const events = eventsToWake(await this.d.fleet.lines(), await this.d.fleet.cursor(), await this.d.fleet.lastWake())
    if (events.length === 0) return false
    await this.d.fleet.setLastWake(events.at(-1)!.seq)
    for (const e of events) if (!this.assistantOnly?.(e)) await this.addMessage(ASSISTANT_ID, { ...this.newMessage('event', 'fleet', eventMarker(e)), seq: e.seq })
    const wake = this.quietEvent ? events.filter((e) => !this.quietEvent!(e)) : events
    if (!wake.length) return true
    const woke = new Set(wake.map((e) => e.slug))
    const running = this.router ? this.workerChats().filter((c) => c.worker?.byAssistant && !c.worker.stopped && !woke.has(c.worker.slug)).map((c) => c.worker!.slug) : []
    const note = stillRunningNote(running)
    void this.enqueue(ASSISTANT_ID, 'fleet', wakeMessage(wake, ackCommand(this.d.fleetNotes)) + (note ? `\n${note}` : ''), wake)
    return true
  }

  // ---------- turns ----------

  private pending = new Map<string, number>()

  /** Turns past the queue but not running yet (owed work, handoff note…): still busy, so the chat never reads idle. */
  private starting = new Set<string>()

  private queuedFor(id: string): boolean {
    return (this.pending.get(id) ?? 0) > 0
  }

  /** His messages still waiting behind the running turn, by id. */
  private waiting(id: string): string[] {
    const chat = id === ASSISTANT_ID ? this.assistant() : this.d.store.get(id)
    return (chat?.queuedTurns ?? []).flatMap((q) => (q.userMessageId ? [q.userMessageId] : []))
  }

  /** 'busy', with the messages still waiting, so the app shows the running reply above them. */
  private emitBusy(id: string, busy: boolean) {
    if (id === ASSISTANT_ID && !busy) this.routerSteps = []
    this.emit('busy', { chatId: id, busy, waiting: this.waiting(id) })
  }

  private chain<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(id) ?? Promise.resolve()).then(work)
    const tail = run.catch(() => undefined)
    this.tails.set(id, tail)
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
    return run
  }

  /** A new turn: kept in the chat until it starts, so a hub restart doesn't drop it. */
  private enqueue(
    id: string, source: Source, prompt: string, events: readonly FleetEvent[], userMessageId?: string, attachments: readonly StoredAttachment[] = [],
  ): Promise<void> {
    const q: QueuedTurn = {
      id: randomUUID(),
      source,
      prompt,
      ...(userMessageId ? { userMessageId } : {}),
      ...(attachments.length ? { attachmentIds: attachments.map((a) => a.id) } : {}),
      ...(events.length ? { events: [...events] } : {}),
    }
    void this.save(id, (c) => ({ ...c, queuedTurns: [...(c.queuedTurns ?? []), q] })).catch(() => undefined)
    return this.queue(id, q, attachments)
  }

  private queue(id: string, q: QueuedTurn, attachments?: readonly StoredAttachment[]): Promise<void> {
    this.pending.set(id, (this.pending.get(id) ?? 0) + 1)
    this.emitBusy(id, true)
    return this.chain(id, async () => {
      let counted = true
      try {
        // Stopping: leave it queued for the next hub.
        if (this.closing) return
        const files = attachments ?? (await this.filesFor(id, q.attachmentIds ?? []))
        // From here to the turn running it counts as starting, so the chat never looks idle in between.
        this.pending.set(id, (this.pending.get(id) ?? 1) - 1)
        counted = false
        this.starting.add(id)
        void this.save(id, (c) => ({ ...c, queuedTurns: c.queuedTurns?.filter((x) => x.id !== q.id) })).catch(() => undefined)
        if (q.userMessageId) this.emitBusy(id, true) // its message no longer waits
        await this.runTurn(id, q.source, q.prompt, q.events ?? [], q.userMessageId, files)
      } finally {
        this.starting.delete(id)
        if (counted) this.pending.set(id, (this.pending.get(id) ?? 1) - 1)
        if (!this.queuedFor(id) && !this.kept.has(id)) this.emitBusy(id, false)
      }
    })
  }

  private async filesFor(id: string, ids: readonly string[]): Promise<StoredAttachment[]> {
    const files: StoredAttachment[] = []
    for (const fileId of ids) {
      const f = await this.d.uploads?.get(id, fileId)
      if (f) files.push(f)
    }
    return files
  }

  /** Runs one turn; true when it finished without an error. `handingOff`: the Assistant's handoff turn. */
  private async runTurn(
    id: string, source: Source, prompt: string, events: readonly FleetEvent[], userMessageId: string | undefined, attachments: readonly StoredAttachment[],
    handingOff = false,
  ): Promise<boolean> {
    const chat = this.get(id)
    const parsed = parseModelId(chat.model)
    const replyId = randomUUID()
    const isAssistant = chat.kind === 'assistant'
    const said = prompt
    // The hub watches how full the Assistant's context gets, on any runtime, and hands off to a fresh session told
    // the conversation word for word before Claude Code would compact it (a summary that forgets what was said).
    const watchContext = isAssistant
    let context: { used: number; size: number } | null = null
    // A fresh session's first model call: its starting size, which the handoff point counts from.
    let startSize: number | null = null
    let fresh = false
    let finished: AgentResult | null = null
    if (isAssistant) {
      // Owed work rides on every turn, whatever woke it, so an acked event can't hide it.
      const header = this.owed ? await this.owed().catch(() => '') : ''
      // Events the last turn was handed and left unhandled: put to it once more, then the owed list's reminders take over.
      if (this.reshow.length) {
        const again = stillUnhandled(await this.unhandled(this.reshow.splice(0)).catch(() => []))
        if (again) prompt = `${again}\n\n${prompt}`
      }
      if (header) prompt = `${header}\n\n${prompt}`
      // What his chat showed him that this session never saw (router mode: his messages sent elsewhere, the
      // router's lines, workers' replies). A fresh session gets them in the recent messages instead.
      const told = await this.tellAssistant(userMessageId)
      if (told && chat.claudeSession) prompt = `${told}\n\n${prompt}`
      // A bare `fleet ack` acks only what a turn has actually been handed (written long before the agent
      // could run it).
      if (events.length) void this.d.fleet.setDelivered?.(Math.max(...events.map((e) => e.seq))).catch(() => undefined)
    }
    const trace: TurnTrace = { tap: null, key: replyId, at: this.now().getTime() }
    await this.drive(id, chat, { replyId, source, events, model: chat.model, trace, ...(handingOff ? { hush: true as const } : {}) }, async (signal, onEvent) => {
      await this.markTurn(id, true)
      if (!parsed) throw new Error(`Unknown model ${chat.model}`)
      const agent: AgentId = chat.agent ?? 'claude'
      const key = turnEngine(agent, parsed)
      const engine = key ? await engineOf(this.d.engines, this.d.registry, key) : undefined
      const label = this.labelOf(agent)
      if (!key || !engine) {
        throw new Error(!key ? `${label} can't run ${chat.model}`
          : key.startsWith('agent:') ? `${label} can't run now: it's off, removed, not installed or its definition has problems (see Settings)`
          : `${label} isn't set up on this hub`)
      }
      // Everything before this turn's own message (later queued messages aren't history yet).
      const upTo = userMessageId ? chat.messages.findIndex((m) => m.id === userMessageId) : chat.messages.length
      const history = chat.messages.slice(0, upTo < 0 ? chat.messages.length : upTo).filter((m) => m.role === 'user' || m.role === 'assistant')
      // The other agent's session is no use to this one: start a new one that's told what was said.
      const sessionAgent = chat.sessionAgent ?? 'claude'
      const handover = sessionAgent !== agent
      const session = handover ? null : chat.claudeSession
      const fleet = this.d.fleetNotes
      // A monitor's thread that can't carry on its run's session starts one told the job and its last runs.
      const primer = chat.monitor ? this.d.monitorPrimer?.(chat.monitor.id) ?? null : null
      // A session started in a chat that already has a conversation (a swap: context full, a new session asked
      // for, a lost session, another runtime) is told it from the hub's record, word for word, and the
      // Assistant its handoff note and open items. A local model gets it through the engine, which sends a
      // plain chat's history as messages of its own.
      const local = parsed?.engine === 'local'
      // (A monitor's thread has its own: the primer, its job and last runs.)
      const swapped = !primer && history.some((m) => m.role === 'assistant' && m.text.trim())
      const carry = async () => {
        if (!swapped) return { recap: '', note: null }
        const [note, items] = isAssistant
          ? await Promise.all([this.d.handoffNote?.().catch(() => null) ?? null, this.d.openItems?.().catch(() => []) ?? []])
          : [null, []]
        const recap = carryOverText({ history, ...(handover ? { from: this.labelOf(sessionAgent) } : {}), budget: local ? CARRY_BUDGET_LOCAL : CARRY_BUDGET, handoff: note, openItems: items })
        return { recap, note }
      }
      const opening = (p: string) => (primer ? `${primer}\n\n${p}` : p)
      trace.tap = this.traceTurn(chat, { key: replyId, at: trace.at, agent, model: parsed.name, source, events, promptId: userMessageId ?? null, asked: source === 'chat' ? said : null, sessionId: session })
      // Limeade's own tools for this session: the Assistant's, or this worker's or monitor's (none for plain chats).
      // A monitor's thread gets the worker's four, as that monitor.
      const caller: ControlCaller | null = isAssistant ? { kind: 'assistant', slug: 'assistant' } : chat.worker ? { kind: 'worker', slug: chat.worker.slug } : chat.monitor ? { kind: 'monitor', slug: chat.monitor.id, chatId: chat.id } : null
      const controlPlane = caller ? this.d.limeadeServer?.(caller) ?? null : null
      const attempt = async (sessionId: string | null) => {
        fresh = !sessionId
        const { recap, note } = sessionId ? { recap: '', note: null } : await carry()
        const firstPrompt = local ? prompt : recap + prompt
        return engine.run({
          prompt: sessionId ? prompt : isAssistant ? freshStart(note && fleet ? { ...fleet, handoff: null } : fleet, !!controlPlane) + firstPrompt : opening(firstPrompt),
          ...(local && recap ? { recap } : {}),
          ...(attachments.length ? { attachments } : {}),
          history: historyFor(parsed.engine, history),
          model: parsed.name,
          effort: chat.effort,
          mode: chat.mode,
          sessionId,
          ...(!isAssistant && chat.where ? { cwd: chat.where.folder } : {}),
          agent: isAssistant ? 'assistant' : chat.monitor ? chat.monitor.persona : chat.worker?.persona,
          appendSystemPrompt: isAssistant ? assistantNote(fleet, !!controlPlane) : chat.worker ? (controlPlane ? WORKER_NOTE : WORKER_CLI_NOTE) : chat.monitor ? threadNote(chat.title, !!controlPlane) : undefined,
          ...(controlPlane ? { controlPlane } : {}),
          ...(isAssistant ? { noSubagents: true } : {}),
          ...(chat.plainChat && parsed.engine === 'local' ? { plainChat: true } : {}),
          ...(chat.worker ? { env: { FLEET_SLUG: chat.worker.slug } } : {}),
          ...(chat.worker && this.d.workerTurnTimeoutMs ? { timeoutMs: this.d.workerTurnTimeoutMs } : {}),
          signal,
          onEvent,
          ...(watchContext ? { onTrace: (s: TraceSignal) => { if (s.type === 'usage') { context = s; if (fresh && startSize === null) startSize = s.used } trace.tap?.signal(s) } } : trace.tap ? { onTrace: trace.tap.signal } : {}),
          // It runs on without the hub: remember how to pick it up after a restart.
          onStart: (handle) => {
            this.kept.add(id)
            const live: LiveTurn = {
              engine: key, handle, replyId, source, model: chat.model, ...(events.length ? { events: [...events] } : {}),
              ...(trace.tap ? { trace: { key: trace.key, at: trace.at } } : {}),
              ...(handingOff ? { hush: true as const } : {}),
            }
            void this.save(id, (c) => (c.turnRunning ? { ...c, liveTurn: live } : c)).catch(() => undefined)
          },
          // (His message sent during the handoff waits for the fresh session rather than going into it.)
          onSteerable: (steer) => { if (!handingOff) this.steers.set(id, steer) },
          onSteerReturned: (messageId) => void this.requeueSteered(id, messageId),
        })
      }
      const result = await attempt(session)
      const lost = result.sessionLost && !this.closing
      if (lost) this.kept.delete(id)
      finished = { ...(lost ? await attempt(null) : result), agent: agentOfEngine(key) }
      return finished
    })
    // Handed events it neither acked nor acted on (send, restart or stop of their worker): once more next turn.
    if (isAssistant && events.length && !this.closing) this.reshow.push(...(await this.unhandled(events).catch(() => [])))
    const full = context as { used: number; size: number } | null
    const started = startSize as number | null
    if (watchContext && started !== null && !this.closing) await this.save(id, (c) => ({ ...c, contextStart: started })).catch(() => undefined)
    const cap = contextCap({ start: started ?? chat.contextStart, headroom: this.d.assistantContextHeadroom, cap: this.d.assistantContextCap })
    if (watchContext && !handingOff && !this.closing && full && nearlyFull(full.used, full.size, cap)) await this.handOff(Math.round((100 * full.used) / full.size))
    return !!finished && !(finished as AgentResult).error
  }

  /**
   * The Assistant's context is nearly full (after a turn, before anything queued runs): it writes its handoff
   * in one more turn, then the next turn starts a fresh session that reads it. A failed handoff still starts fresh.
   */
  private async handOff(percent: number): Promise<void> {
    const ok = await this.runTurn(ASSISTANT_ID, 'system', handoffPrompt(this.d.fleetNotes, percent), [], undefined, [], true)
    if (this.closing) return
    if (!ok) console.error(`assistant handoff at ${percent}% context didn't finish; starting a fresh session anyway`)
    await this.handedOff()
  }

  /** After the handoff turn: the next turn starts a fresh session, and the thread says so once. */
  private async handedOff(): Promise<void> {
    await this.save(ASSISTANT_ID, (c) => ({ ...c, claudeSession: null }))
    await this.addMessage(ASSISTANT_ID, this.newMessage('event', 'system', HANDED_OFF))
  }

  /** A turn an earlier hub started, still running in its keeper: follow it to the end like any other. */
  private pickUp(id: string, live: LiveTurn, engine: TurnEngine) {
    this.pending.set(id, (this.pending.get(id) ?? 0) + 1)
    this.kept.add(id)
    this.emitBusy(id, true)
    void this.chain(id, async () => {
      this.pending.set(id, (this.pending.get(id) ?? 1) - 1)
      try {
        const chat = this.get(id)
        const parsed = parseModelId(live.model)
        const agent = agentOfEngine(live.engine)
        const sessionId = (chat.sessionAgent ?? 'claude') === agent ? chat.claudeSession : null
        const trace: TurnTrace | undefined = live.trace && {
          key: live.trace.key, at: live.trace.at,
          tap: this.traceTurn(chat, { key: live.trace.key, at: live.trace.at, agent, model: parsed?.name ?? live.model, source: live.source, events: live.events ?? [], promptId: null, asked: null, sessionId, resumed: true }),
        }
        const t = { replyId: live.replyId, source: live.source, events: live.events ?? [], model: live.model, ...(live.cut ? { cut: live.cut } : {}), ...(trace ? { trace } : {}), ...(live.hush ? { hush: live.hush } : {}) }
        await this.drive(id, chat, t, async (signal, onEvent) => {
          const result = await engine.reattach!(live.handle, {
            prompt: '', history: [], model: parsed?.name ?? live.model, effort: chat.effort, mode: chat.mode,
            sessionId, signal, onEvent, ...(trace?.tap ? { onTrace: trace.tap.signal } : {}),
            onSteerable: (steer) => { if (!live.hush) this.steers.set(id, steer) },
            onSteerReturned: (messageId) => void this.requeueSteered(id, messageId),
          })
          return result && { ...result, agent }
        })
        // A handoff an earlier hub started: finish the swap it would have made.
        if (live.hush && !this.closing) await this.handedOff()
      } finally {
        if (!this.queuedFor(id) && !this.kept.has(id)) this.emitBusy(id, false)
      }
    })
  }

  /**
   * Runs one turn to the end and lands what it said. `go` starts (or picks up) the engine's turn; null
   * from it means the turn was lost with an earlier hub.
   */
  private async drive(
    id: string,
    chat: Chat,
    t: { replyId: string; source: Source; events: readonly FleetEvent[]; model: string; cut?: TurnCut; trace?: TurnTrace; hush?: true },
    go: (signal: AbortSignal, onEvent: TurnRequest['onEvent']) => Promise<AgentResult | null>,
  ): Promise<void> {
    const { source } = t
    const ctl = new AbortController()
    this.running.set(id, ctl)
    this.live.set(id, { messageId: t.replyId, text: '', steps: [], source, model: t.model, ...(t.cut ? { cut: t.cut } : {}), ...(t.hush ? { hush: t.hush } : {}) })
    // The reply so far (after his latest message sent into the turn, if any).
    const now = (): LiveText => this.live.get(id) ?? { messageId: t.replyId, text: '', steps: [], source, model: t.model }
    let handedOver = false
    let ended: { error?: string | null; sessionId?: string | null } = {}
    try {
      const result = await go(ctl.signal, (e) => {
        t.trace?.tap?.event(e)
        this.onEngineEvent(id, chat.title, e)
      })
      ended = result ? { error: result.error ?? null, sessionId: result.sessionId } : { error: 'lost with an earlier hub' }
      const { messageId: replyId, steps, text: said } = now()
      // The hub is going down and the turn runs on: the next hub lands it.
      if (this.closing && this.kept.has(id)) {
        handedOver = true
        return
      }
      // The handoff turn: he never sees it, whatever it replied (even with no [silent]) or however it failed.
      if (t.hush) return
      if (!result) {
        await this.addTurnMessage(id, this.newMessage('error', source, RESTARTED))
        return
      }
      if (this.closing) {
        // The hub is going down: keep what it said so far as a normal reply, then say it didn't finish.
        if (result.text.trim()) await this.addTurnMessage(id, { ...this.newMessage('assistant', source, result.text), id: replyId, steps, model: t.model })
        await this.addTurnMessage(id, this.newMessage('error', source, RESTARTED))
        return
      }
      // Once he has sent messages into it, the reply is what came after the latest one.
      const cut = now().cut
      await this.land(id, chat, { ...t, replyId, steps, said, stopped: ctl.signal.aborted, cut: !!cut }, cut ? { ...result, text: said } : result)
    } catch (err) {
      ended = { error: (err as Error).message }
      if (!t.hush) await this.addTurnMessage(id, { ...this.newMessage('error', source, `That didn't work: ${(err as Error).message}`), id: now().messageId })
    } finally {
      this.steers.delete(id)
      if (!handedOver) t.trace?.tap?.end({ ...ended, stopped: ctl.signal.aborted, replyId: now().messageId })
      if (!handedOver) {
        this.running.delete(id)
        this.live.delete(id)
        this.kept.delete(id)
        await this.markTurn(id, false).catch(() => undefined)
        for (const [aid, a] of this.approvals) {
          if (a.pending.chatId === id) {
            this.approvals.delete(aid)
            this.emit('approval_done', { id: aid, decision: 'expired' })
            await this.clearInbox((i) => i.approvalId === aid)
          }
        }
      }
    }
  }

  /** His message's time and the router's on it, for an Assistant turn's timing line (read once). */
  private asked(chat: Chat, promptId: string | null): Pick<TurnStart, 'askedAt' | 'routerMs'> {
    if (!promptId) return {}
    const at = Date.parse(chat.messages.find((m) => m.id === promptId)?.at ?? '')
    const routerMs = this.routed.get(promptId)
    this.routed.delete(promptId)
    return { ...(Number.isFinite(at) ? { askedAt: at } : {}), ...(routerMs !== undefined ? { routerMs } : {}) }
  }

  /** Insights: the Assistant's and workers' turns are traced (plain chats aren't). */
  private traceTurn(chat: Chat, o: Omit<TurnStart, 'chatId' | 'kind' | 'startedBy' | 'role' | 'worker' | 'effort'> & { source: Source }): TurnTap | null {
    const traces = this.d.traces
    if (!traces || (chat.kind !== 'assistant' && !chat.worker)) return null
    const { source, ...rest } = o
    return traces.turn({
      ...rest,
      chatId: chat.id,
      kind: chat.kind === 'assistant' ? 'assistant' : 'worker',
      effort: chat.effort,
      role: chat.kind === 'assistant' ? 'assistant' : chat.worker?.persona ?? null,
      startedBy: source === 'fleet' ? 'worker' : source === 'system' ? 'assistant' : 'user',
      ...(chat.kind === 'assistant' ? this.asked(chat, o.promptId ?? null) : {}),
      first: !!chat.worker && !chat.messages.some((m) => m.role === 'assistant'),
      ...(chat.worker ? { worker: { slug: chat.worker.slug, title: chat.title, folder: chat.where?.folder ?? null, createdAt: Date.parse(chat.createdAt) || o.at } } : {}),
    })
  }

  /** A finished turn: its reply (or failure) into the thread, the bell and a notification. */
  private async land(
    id: string,
    chat: Chat,
    t: { replyId: string; source: Source; events: readonly FleetEvent[]; model: string; steps: Step[]; said: string; stopped: boolean; cut?: boolean },
    result: AgentResult,
  ): Promise<void> {
    const { replyId, source, events, steps, stopped } = t
    const isAssistant = chat.kind === 'assistant'
    // Updates it wrote on the way stay apart from the reply, which is only its last words.
    const parts = turnParts(t.said, steps, result.text)
    const notes = parts.notes.map((n) => ({ ...n, text: dropTags(dropDirectives(n.text)).trim() })).filter((n) => n.text)
    // An agent's own and local models share its session, so switching models keeps the conversation.
    // A chat-only local model has no session and leaves it alone.
    const agent = result.agent ?? 'claude'
    if (result.sessionId && (result.sessionId !== chat.claudeSession || agent !== (chat.sessionAgent ?? 'claude'))) {
      await this.save(id, ({ sessionAgent: _, ...c }) => ({ ...c, claudeSession: result.sessionId, ...(agent !== 'claude' ? { sessionAgent: agent } : {}) }))
    }
    const unquiet = readQuiet(dropDirectives(parts.reply))
    const read = isAssistant ? readNeeds(unquiet.text) : { text: unquiet.text, needs: null }
    const { needs } = read
    // Router mode: a turn woken only by reports from his own jobs (the router started them), which he already read in
    // this chat as their labelled replies, doesn't buzz him again unless it marks [needs you]. News from a job the
    // Assistant started reached him quiet, so its reply on it (the outcome of its split) follows its own rules.
    const byAssistant = new Set(this.workerChats().filter((c) => c.worker?.byAssistant).map((c) => c.worker!.slug))
    const echo = !!this.router && isAssistant && source === 'fleet' && events.length > 0 && events.every((e) => e.kind === 'reported' && !byAssistant.has(e.slug))
    // (Its question would be the worker's, asked already: only an explicit [needs you] buzzes.)
    // Every reply of the Assistant's lands in his chat, whatever woke it. While parts of its split still run it marks
    // its progress line [quiet] itself (the hub can't tell a part of a split from an unrelated job: 12-16, treating
    // them alike dropped the outcome of one job because another was still running).
    // His message answered by starting workers (and asking nothing): it shows at once, but only the outcome buzzes him.
    const started = !!this.router && isAssistant && source !== 'fleet' && !needs && steps.some((st) => /worker_start\b|fleet start\b/.test(`${st.tool} ${st.text}`))
    const quiet = unquiet.quiet || started || (echo && needs !== 'look')
    // A monitor's thread: a last-line SUMMARY:/NEEDS-YOU:/FAILED: is for the hub, not him.
    // The Assistant's reply lands exactly as it streamed (no rewording: that swapped the bubble and lost links).
    const text = chat.monitor ? withoutRunTag(dropTags(read.text)) : dropTags(read.text)
    if (result.error && !text && !stopped) {
      this.emit('turn_failed', { chatId: id, model: t.model, error: result.error })
      await this.addTurnMessage(id, { ...this.newMessage('error', source, `That didn't work: ${result.error}`), id: replyId, steps })
      return
    }
    const silent = isAssistant && isSilent(dropDirectives(parts.reply)) && !result.error && !stopped
    if (silent) await this.hideEvents(events, !!t.cut)
    // Nothing more after his last message sent into the turn: what it said is already in the thread.
    if (t.cut && !text && !steps.length && !stopped) return
    // Router mode: a turn woken only by news for the Assistant (a worker's question to it, a waiting line) is handled
    // without a word to him, unless it needs him after all ([needs you], a question) or failed. This is the only
    // reply that is held: news of a job's result, failure or block always lands (quiet only if it says [quiet]).
    if (isAssistant && source === 'fleet' && this.assistantOnly && events.length && events.every(this.assistantOnly) && !needs && !result.error && !stopped) return
    // A reply of exactly [silent] (routine fleet news): handled, with nothing in the thread, the bell or a buzz.
    if (silent) {
      this.emit('silent', { chatId: id })
      return
    }
    const reply: Message = {
      ...this.newMessage('assistant', source, text || (stopped ? 'Stopped.' : '')),
      id: replyId,
      steps,
      ...(notes.length ? { notes } : {}),
      model: t.model,
      ...(quiet ? { quiet } : {}),
    }
    await this.addTurnMessage(id, reply)
    if (chat.kind === 'chat' && !chat.renamed && text && !stopped && !result.error) void this.autoTitle(id, reply.id)
    if (result.error && !stopped) this.emit('turn_failed', { chatId: id, model: t.model, error: result.error })
    // A failure is always said out loud in the thread, even after partial text.
    if (result.error && !stopped) {
      await this.addTurnMessage(id, this.newMessage('error', source, `That didn't finish: ${result.error}`))
      await this.notify({ kind: 'reply', title: chat.kind === 'assistant' ? 'Assistant' : chat.title, body: `That didn't finish: ${result.error}`, chatId: id })
    } else if (needs && !stopped) {
      // It needs him: into the bell, and buzz as "a worker needs me" whatever the source.
      const item = await this.addInbox({
        kind: needs,
        title: needs === 'question' ? questionLine(text) : notificationText(text),
        body: notificationText(text),
        messageId: reply.id,
      })
      await this.notify({ kind: 'needs', title: needs === 'question' ? 'The assistant asks' : 'Please look', body: item?.title ?? notificationText(text), chatId: id, inboxId: item?.id })
    } else if (!quiet && !stopped) await this.noticeForReply(chat, reply, source, events)
  }

  private onEngineEvent(chatId: string, chatTitle: string, e: EngineEvent): void {
    const live = this.live.get(chatId)
    const messageId = live?.messageId ?? ''
    const steps = live?.steps ?? []
    // The handoff turn: kept for its own bookkeeping, streamed to no one.
    const shown = !live?.hush
    if (e.type === 'text') {
      const at = live?.text.length ?? 0
      if (live) live.text += e.text
      if (shown) this.emit('delta', { chatId, messageId, text: e.text, at })
    } else if (e.type === 'resumed') {
      // What came before his latest message sent into the turn is already in the thread.
      const after = afterCut(e.text, e.steps, live?.cut)
      steps.splice(0, steps.length, ...after.steps)
      if (live) live.text = after.text
      if (shown) this.emit('live', { chatId, messageId, text: after.text, steps: after.steps })
    } else if (e.type === 'step') {
      const step: Step = { ...e.step, at: e.step.at ?? live?.text.length ?? 0, since: e.step.since ?? this.now().toISOString() }
      steps.push(step)
      if (shown) this.emit('step', { chatId, messageId, step })
    } else if (e.type === 'model') {
      if (this.d.claudeVersions.get()[e.alias] !== e.modelId) void this.d.claudeVersions.set(e.alias, e.modelId)
    } else if (e.type === 'approval') {
      const pending: PendingApproval = {
        ...e.request,
        // Every surface (card, bell, notification buttons) offers only these, and an answer outside them is refused.
        choices: offeredChoices(e.request),
        id: randomUUID(),
        chatId,
        chatTitle: chatId === ASSISTANT_ID ? 'Assistant' : chatTitle,
        at: this.now().toISOString(),
      }
      this.approvals.set(pending.id, { pending, answer: e.answer })
      this.emit('approval', pending)
      const title = `${pending.chatTitle} wants to ${pending.tool === 'Bash' ? 'run' : `use ${pending.tool}`}`
      const body = pending.text || pending.description || pending.tool
      void (async () => {
        const item = chatId === ASSISTANT_ID ? await this.addInbox({ kind: 'approval', title, body, approvalId: pending.id }) : null
        // Answered while we were saving it: don't leave it behind.
        if (item && !this.approvals.has(pending.id)) return this.clearInbox((i) => i.id === item.id)
        await this.notify({ kind: 'approval', title, body, chatId, approvalId: pending.id, inboxId: item?.id, choices: pending.choices })
      })()
    }
  }

  private async noticeForReply(chat: Chat, reply: Message, source: Source, events: readonly FleetEvent[]) {
    const body = notificationText(reply.text)
    if (!body) return
    // An owed-work reminder is for the Assistant alone: no buzz.
    if (source === 'fleet' && events.length && events.every((e) => e.kind === 'reminder')) return
    if (source === 'fleet') {
      await this.notify({ kind: noticeKindFor(events), title: noticeTitle(events), body, chatId: chat.id })
    } else {
      await this.notify({ kind: 'reply', title: chat.kind === 'assistant' ? 'Assistant' : chat.title, body, chatId: chat.id })
    }
  }

  /** A chat of his changed. Workers' chats open from the Assistant's workers icon and links, never the Chat list. */
  private tellChatList(chat: Chat) {
    if (chat.kind === 'chat' && !chat.worker && !chat.monitor) this.emit('chat', summarize(chat))
  }

  private async notify(n: Omit<Notice, 'seq' | 'at'>) {
    const chat = this.d.store.get(n.chatId)
    if (!this.d.workersNotify && chat?.worker) return
    // A monitor's thread never buzzes: only its failed and needs-you runs do (monitorAlert).
    if (chat?.monitor) return
    this.emit('notice', await this.d.notices.append(n))
  }

  // ---------- storage ----------

  private assistant(): Chat {
    const existing = this.d.store.get(ASSISTANT_ID)
    if (existing) return existing
    const at = this.now().toISOString()
    return {
      id: ASSISTANT_ID,
      kind: 'assistant',
      title: 'Assistant',
      model: DEFAULT_ASSISTANT_MODEL,
      effort: 'medium',
      mode: 'auto',
      claudeSession: null,
      createdAt: at,
      updatedAt: at,
      messages: [],
    }
  }

  private async save(id: string, change: (c: Chat) => Chat): Promise<Chat> {
    const current = id === ASSISTANT_ID ? this.assistant() : this.d.store.get(id)
    if (!current) throw new HubError(404, 'No such chat')
    const next = change(current)
    next.updatedAt = this.now().toISOString()
    if (next.kind === 'assistant') next.messages = trimThread(next.messages)
    const write = this.d.store.save(next)
    this.writes.add(write)
    void write.finally(() => this.writes.delete(write)).catch(() => undefined)
    await write
    return next
  }

  /** After the first exchange, a short title from one cheap call, unless he has named the chat himself. */
  private async autoTitle(id: string, replyId: string) {
    const chat = this.d.store.get(id)
    const parsed = chat && parseModelId(chat.model)
    const replies = chat?.messages.filter((m) => m.role === 'assistant') ?? []
    // Codex's models have no cheap one-shot here: those chats keep their first-message title.
    if (!this.d.titler || !chat || !parsed || parsed.engine === 'codex' || parsed.engine === 'agent' || replies.length !== 1 || replies[0]!.id !== replyId) return
    const question = chat.messages.find((m) => m.role === 'user')
    const { system, prompt } = titleRequest(question?.text || question?.attachments?.[0]?.name || '', replies[0]!.text)
    let title: string | null = null
    try {
      const raw = await this.d.titler[parsed.engine as 'claude' | 'local'].complete({
        model: parsed.engine === 'claude' ? 'haiku' : parsed.name, effort: 'low', system, prompt,
      })
      title = cleanTitle(raw)
    } catch (err) {
      console.log(`chat title: ${(err as Error).message}`)
    }
    const now = this.d.store.get(id)
    if (!title || !now || now.renamed || now.title === title) return
    await this.save(id, (c) => ({ ...c, title }))
    this.tellChatList(this.d.store.get(id)!)
  }

  /** A turn ended [silent]: its events' lines leave the chat (they stay in the record). */
  private async hideEvents(events: readonly FleetEvent[], cut: boolean) {
    const messageIds = silentMarkers(this.assistant().messages, events.map((e) => e.seq), cut)
    if (!messageIds.length) return
    await this.save(ASSISTANT_ID, (c) => ({ ...c, messages: markSilent(c.messages, messageIds) }))
    this.emit('events_hidden', { chatId: ASSISTANT_ID, messageIds })
  }

  /** At start: the same for lines from before a [silent] turn marked them, unless a turn may still answer one. */
  private hideOldEvents() {
    const chat = this.d.store.get(ASSISTANT_ID)
    if (!chat || chat.turnRunning || chat.liveTurn || chat.queuedTurns?.length) return
    const ids = oldSilentMarkers(chat.messages)
    if (ids.length) void this.save(ASSISTANT_ID, (c) => ({ ...c, messages: markSilent(c.messages, ids) })).catch(() => undefined)
  }

  private async addMessage(id: string, message: Message) {
    if (id !== ASSISTANT_ID && !this.d.store.get(id)) return // deleted mid-turn
    await this.save(id, (c) => ({ ...c, messages: [...c.messages, message] }))
    this.emit('message', { chatId: id, message })
  }

  /**
   * What a running turn says (its reply, or why it failed): where it was on screen, above his messages
   * still waiting their turn, not under them. `before` tells the app where it goes.
   */
  private async addTurnMessage(id: string, message: Message) {
    if (id !== ASSISTANT_ID && !this.d.store.get(id)) return // deleted mid-turn
    let before: string | undefined
    await this.save(id, (c) => {
      const at = replySlot(c.messages, this.waiting(id))
      before = c.messages[at]?.id
      return { ...c, messages: [...c.messages.slice(0, at), message, ...c.messages.slice(at)] }
    })
    this.emit('message', { chatId: id, message, ...(before ? { before } : {}) })
  }

  private newMessage(role: Message['role'], source: Source, text: string): Message {
    return { id: randomUUID(), at: this.now().toISOString(), role, source, text }
  }

  /** Plain chats made before "where" existed run where chats always ran: ~/dev on this box. */
  private withWhere(chat: Chat): Chat {
    if (chat.kind !== 'chat' || chat.where) return chat
    const where = this.defaultWhere()
    return where ? { ...chat, where } : chat
  }

  private defaultWhere(): Where | null {
    const folder = this.d.defaultFolder ?? this.d.folders?.home
    return folder ? { machine: DEFAULT_MACHINE, folder } : null
  }

  /** A machine that can run chats now, and a real folder inside home on it. */
  private async validWhere(v: unknown): Promise<Where> {
    const w = (v && typeof v === 'object' ? v : {}) as { machine?: unknown; folder?: unknown }
    const machine = machines(this.d.machineName).find((m) => m.id === (w.machine ?? DEFAULT_MACHINE))
    if (!machine) throw new HubError(400, 'Unknown machine')
    if (!machine.online) throw new HubError(400, `${machine.label} ${machine.note ? machine.note.toLowerCase() : 'is offline'}`)
    if (!this.d.folders) throw new HubError(503, 'Folders are not set up on this hub')
    const folder = await this.d.folders.resolve(typeof w.folder === 'string' ? w.folder : '')
    if (!folder) throw new HubError(400, 'That folder is not inside your home folder, or does not exist')
    return { machine: machine.id, folder }
  }

  /** Codex only when this hub has it; a registry agent only when it can run now. */
  private async validAgent(v: unknown): Promise<AgentId> {
    if (typeof v === 'string' && !isAgent(v) && this.d.registry) {
      if (await this.d.registry.usable(v)) return v
      const name = this.d.registry.nameOf(v)
      throw new HubError(400, name ? `${name} can't run now: it's off, not installed or its definition has problems (see Settings)` : `There's no agent '${v}'`)
    }
    if (!isAgent(v)) throw new HubError(400, 'agent must be claude, codex or an agent added in Settings')
    if (v === 'codex' && !this.d.engines.codex) throw new HubError(400, "Codex isn't set up on this hub")
    return v
  }

  private labelOf(agent: AgentId): string {
    return agentLabel(agent, (id) => this.d.registry?.nameOf(id) ?? null)
  }

  /** Claude's models run in Claude Code, Codex's in Codex; local models in either; a registry agent's only in it. */
  private checkFits(agent: AgentId, model: string) {
    const parsed = parseModelId(model)
    if (parsed && !turnEngine(agent, parsed)) {
      throw new HubError(400, isAgent(agent) || parsed.engine === 'agent' ? `${this.labelOf(agent)} can't run that model: pick one of its own${isAgent(agent) ? ' or a local one' : ''}` : `${this.labelOf(agent)} runs only its own models`)
    }
  }

  private validModel(v: unknown): string | null {
    return typeof v === 'string' && parseModelId(v) ? v : null
  }
}

/** A chat carrying on in a monitor run's session, on the agent, model and effort the run had. */
function withSession(chat: Chat, s: RunSession): Chat {
  const { agent: _a, sessionAgent: _s, ...rest } = chat
  return {
    ...rest,
    model: s.model,
    effort: isEffort(s.effort) ? s.effort : chat.effort,
    claudeSession: s.id,
    ...(s.agent !== 'claude' ? { agent: s.agent, sessionAgent: s.agent } : {}),
  }
}

