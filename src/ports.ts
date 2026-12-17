// What the core needs from the outside world. Adapters in src/adapters implement these.

import type { Attachment, StoredAttachment } from './domain/attachments.ts'
import type { Chat, Effort, Message, Mode, Step } from './domain/chat.ts'
import type { FleetMode } from './domain/fleet.ts'
import type { ModelGroup } from './domain/models.ts'
import type { Found, McpServer, Persona, Side } from './domain/shared-config.ts'

/** A tool call waiting for the user (Claude Code's permission prompt). */
export interface ApprovalRequest {
  tool: string
  /** One plain line: the command, file or URL. */
  text: string
  /** Claude Code's own wording, e.g. "Run the matching tests". */
  description: string
  /** What "Yes, and don't ask again" would allow, e.g. "npm run test:*". Empty when it can't be remembered. */
  alwaysLabel: string
  /** The choices this request offers (registry agents: only what the agent offered). Absent: see offeredChoices. */
  choices?: ApprovalDecision[]
}

/** What a request lets him answer: what the agent offered, else yes and no, and always when it can be remembered. */
export function offeredChoices(r: Pick<ApprovalRequest, 'choices' | 'alwaysLabel'>): ApprovalDecision[] {
  return r.choices ?? ['yes', ...(r.alwaysLabel ? ['always' as const] : []), 'no']
}

export type ApprovalDecision = 'yes' | 'always' | 'no'

export type EngineEvent =
  | { type: 'text'; text: string }
  | { type: 'step'; step: Step }
  | { type: 'model'; alias: string; modelId: string }
  | { type: 'approval'; request: ApprovalRequest; answer: (decision: ApprovalDecision, message?: string) => void }
  /** A turn picked up after a hub restart: everything it had said and done so far. */
  | { type: 'resumed'; text: string; steps: Step[] }

/**
 * What a turn's engine saw, as it happened, for Insights traces (app/trace-collector.ts). `at` is when it
 * came (ms). No text: only that output came, which tool ran on what, and how much it cost.
 */
export type TraceSignal =
  /** The engine's session is open: the agent is up. */
  | { type: 'ready'; at: number }
  /** The model's words (or thinking) came; `call` is its message id when the engine says it. */
  | { type: 'output'; at: number; thought?: boolean; call?: string }
  /** `inputAt`: when its input was last filled in, when that came after `at` (the model was still writing it). */
  | { type: 'tool'; at: number; id: string; name: string; input: Record<string, unknown>; inputAt?: number }
  | { type: 'tool_end'; at: number; id: string; ok: boolean; exitCode?: number | null }
  /** Context in use after a model call, of the window. */
  | { type: 'usage'; at: number; used: number; size: number; model?: string }
  /** Tokens of one model call (`call`), or of the whole turn when that's all the engine says. */
  | { type: 'tokens'; at: number; scope: 'call' | 'turn'; call?: string; model?: string; usage: CallTokens }

export interface CallTokens {
  /** Prompt tokens including cached ones. */
  in: number
  out: number
  cached?: number
  cacheWrite?: number
  thinking?: number
}

/**
 * An engine's own record of its sessions (Claude Code's transcripts, Codex's rollouts), read for Insights:
 * each model call's tokens, and what a new session started with. Engines without one are left out.
 */
export interface SessionRecords {
  /** How far a session's record goes now (bytes), so a turn later reads only its own part; 0 when there's none yet. */
  mark(engine: string, sessionId: string): Promise<number>
  /** What was recorded from `from` on; null when this engine keeps no record here (or it can't be read). */
  read(engine: string, sessionId: string, from: number): Promise<SessionRecord | null>
}

export interface SessionRecord {
  calls: import('./domain/trace-turn.ts').CallUsage[]
  /** Read from the record's start: what the session's first call was given, by kind. */
  startup: StartupContext | null
}

/** A session's start-up context: measured in all (its first call's prompt), estimated by kind from sizes. */
export interface StartupContext {
  tokens: number | null
  parts: Partial<import('./domain/context-budget.ts').ContextSizes> & { other?: number }
}

/** Fits an agent turn on a local model into the model's context window (app/local-context.ts). */
export interface ContextFit {
  /** The request to send (lean when only that fits), or why it can't be sent at all. */
  plan(req: TurnRequest): Promise<{ send: TurnRequest; estimate: import('./domain/context-budget.ts').ContextSizes | null } | { error: string }>
  /** The turn's result, with a server's "too long for the context" answer made plain. */
  explain(model: string, r: TurnResult, estimate: import('./domain/context-budget.ts').ContextSizes | null): TurnResult
}

export interface TurnRequest {
  prompt: string
  /** Files sent with this message (Claude only). */
  attachments?: readonly StoredAttachment[]
  /** Earlier messages, for engines that don't keep their own history. */
  history: readonly Message[]
  /** Model name inside the engine ("opus", "llama3.1-8b"). */
  model: string
  effort: Effort
  mode: Mode
  sessionId: string | null
  /** Working folder for Claude Code (plain chats); the engine's default when absent. */
  cwd?: string
  /** Claude Code agent to run as (the Assistant). */
  agent?: string
  appendSystemPrompt?: string
  /** No subagents of the agent's own (the Assistant: everything it hands off goes to a worker the user can see). */
  noSubagents?: boolean
  /** Local models: a plain chat (no agent, tools or folder), even with a model that can call tools. */
  plainChat?: boolean
  /**
   * Local models starting a session in a chat that already has a conversation: the recent messages, as text
   * to put before the prompt when the turn runs as an agent (a plain chat sends `history` as messages instead).
   */
  recap?: string
  /**
   * Local models on Codex, for a small context window: start with only what a conversation needs (no skill
   * catalog, MCP servers, web search, subagents, goals, or the sandbox and collaboration notes).
   */
  lean?: { mcpServers: readonly string[] }
  /** Extra environment for this turn's agent (a worker's FLEET_SLUG). */
  env?: Record<string, string>
  /**
   * Limeade's own `limeade` MCP server for this session (the Assistant's tools or a worker's), from
   * LimeadeServerFor. Every runtime adapter adds it to the session's MCP servers; never set on a sandboxed run.
   */
  controlPlane?: import('./domain/agent-mcp.ts').AcpMcpServer
  /**
   * What the turn's role may use (domain/role-tools.ts), set by the tool-call guard for runtimes that don't
   * take the role themselves: each trims to it with its own switch, or refuses calls outside it.
   */
  toolSet?: import('./domain/role-tools.ts').RoleToolSet
  /**
   * An experiment run: the engine's settings that turn its OS sandbox on (no network, writes only in cwd,
   * refuses to start without it): Claude Code's --settings, or Codex's whole config. And the whole environment
   * the engine gets (nothing else is inherited), and the skills it leaves out. No user or project settings,
   * hooks or MCP servers load. Engines that can't enforce this must not be given it.
   */
  sandbox?: {
    settings: Record<string, unknown>
    env: Record<string, string>
    skillsOff?: readonly string[]
    /** Claude Code: which settings sources load ('' none, the default; 'project' a Playground test's own .claude). */
    settingSources?: string
    /** MCP servers this run may use (Claude's JSON shape, keys filled in through `env`); none when absent. */
    mcpServers?: Record<string, unknown>
    /**
     * Claude Code: the key for the user's own model provider (domain/claude-provider.ts). It reaches Claude Code
     * through a key helper reading a file in the turn's folder, never its environment, which its tools inherit.
     */
    apiKey?: string
  }
  /** Context in use (tokens) at each top-level model call, as the engine reports it; engines that can't tell never call it. */
  onContext?: (used: number) => void
  /** This turn's own time limit (a worker's); the engine's own limit when absent. */
  timeoutMs?: number
  signal: AbortSignal
  onEvent: (e: EngineEvent) => void
  /** Each model call's output tokens so far (`call` is its message id), as they stream; engines that can't tell never call it. */
  onUsage?: (u: { call: string; out: number }) => void
  /** What happened when, for Insights traces; engines that can't tell never call it. */
  onTrace?: (s: TraceSignal) => void
  /** The turn is running somewhere that outlives the hub; `handle` picks it up again (reattach). */
  onStart?: (handle: string) => void
  /**
   * The running turn takes messages from him now (steering): `steer` hands one in. Its promise says
   * whether the agent took it in (true) or the turn ended without it (false, so the hub runs it as a
   * turn of its own). Engines that can't steer never call this.
   */
  onSteerable?: (steer: Steer) => void
  /**
   * A message an earlier hub handed into this turn came back (not delivered), so the hub runs it as a
   * turn of its own; `id` is its message id. Engines with a steering protocol only (domain/steering.ts).
   */
  onSteerReturned?: (id: string) => void
}

/** A message from him for the turn that's running, with any files sent with it. */
export interface SteerMessage {
  id: string
  prompt: string
  attachments?: readonly StoredAttachment[]
}

/** Hands a message to the running turn; false when it can't (the turn is ending). */
export type Steer = (m: SteerMessage) => Promise<boolean>

export interface TurnResult {
  text: string
  /** The Claude Code session the turn ran in (new or resumed). */
  sessionId: string | null
  /** Set when the turn failed; `text` may still hold partial output. */
  error?: string
  /** True when the session to resume no longer exists. */
  sessionLost?: boolean
  /** What the engine says the turn cost in dollars at API prices (Claude Code's total_cost_usd). */
  costUsd?: number
}

/** What a turn starts with, without the turn itself: to ask an engine about its context (Claude Code's /context). */
export type ContextRequest = Pick<TurnRequest, 'model' | 'effort' | 'mode' | 'sessionId' | 'agent' | 'appendSystemPrompt' | 'sandbox' | 'cwd' | 'env'>

export interface TurnEngine {
  run(req: TurnRequest): Promise<TurnResult>
  /**
   * Picks up a turn an earlier hub started (the handle from onStart) and finishes it like run(). Null when
   * there's nothing to pick up. Engines whose turns die with the hub leave this out.
   */
  reattach?(handle: string, req: TurnRequest): Promise<TurnResult | null>
}

export interface ChatStore {
  list(): Chat[]
  get(id: string): Chat | null
  save(chat: Chat): Promise<void>
  remove(id: string): Promise<void>
}

export interface FleetLog {
  lines(): Promise<string[]>
  /** The assistant's ack cursor (~/bin/fleet ack). */
  cursor(): Promise<number>
  /** The last event seq that already woke an assistant (shared with fleet-rewake). */
  lastWake(): Promise<number>
  setLastWake(seq: number): Promise<void>
  /** The last event seq actually handed to the Assistant in a turn: a bare `fleet ack` stops there. */
  setDelivered?(seq: number): Promise<void>
  /** Events handled out of order (past the cursor) by a worker action on their worker. */
  handled?(): Promise<Set<number>>
}

export interface FleetModeStore {
  get(): Promise<FleetMode>
  set(mode: FleetMode): Promise<void>
  /** True when there's no choice to make (built-in workers). */
  readonly fixed?: boolean
}

/** Built-in workers' records: what each reported (fleet status), the job list, and the events the hub writes. */
export interface FleetRecords {
  statusLines(slug: string): Promise<import('./domain/workers.ts').StatusLine[]>
  backlog(): Promise<string>
  addEvent(slug: string, kind: string, text: string): Promise<void>
  /** How many of a worker's status lines have been looked at (survives restarts). */
  seen(slug: string): Promise<number>
  setSeen(slug: string, lines: number): Promise<void>
  /** Workers the user drives himself: no "went idle" events for them. */
  quiet(): Promise<Set<string>>
  /** The implicit ack: the Assistant answered, restarted or stopped this worker, so its handed events are handled. */
  ackWorker(slug: string): Promise<void>
  /** Proof on done: each proof a worker's done carried, with the status line it wrote (oldest first). */
  addProof?(slug: string, r: import('./domain/proof.ts').ProofRecord): Promise<void>
  proofs?(slug: string): Promise<import('./domain/proof.ts').ProofRecord[]>
}

export interface LocalModels {
  groups(): Promise<ModelGroup[]>
}

/** Small key-value state the hub keeps between restarts (e.g. which Claude version each alias is). */
export interface KeyValue {
  get(): Record<string, string>
  set(key: string, value: string): Promise<void>
}

/** Things the phone should buzz for, kept so a reconnecting phone can catch up. */
export interface Notice {
  seq: number
  at: string
  kind: 'done' | 'needs' | 'approval' | 'reply'
  title: string
  body: string
  chatId: string
  approvalId?: string
  /** An approval's choices, so a notification shows only those buttons. */
  choices?: ApprovalDecision[]
  /** The bell item this notice is about; tapping the notification opens it. */
  inboxId?: string
  /** Settings' "Send a test": shown even while its chat is on screen, so it really tests delivery. */
  test?: boolean
}

export interface NoticeLog {
  since(seq: number): Notice[]
  append(n: Omit<Notice, 'seq' | 'at'>): Promise<Notice>
}

/** The assistant's workers (agent sessions) and a way to stop one. */
/** What starting a worker takes: a role, a job and, optionally, the engine+model combo. */
export interface StartWorker {
  /** The role (persona) to run as; '-' or empty for none. `role` is the newer name for `persona`. */
  persona: string
  role?: unknown
  title: string
  folder: string
  brief: string
  /** The engine; `engine` is the newer name for `agent`. */
  agent?: unknown
  engine?: unknown
  model?: unknown
  /** Who picked the combo ("assistant", "user"…), for the run log. */
  pickedBy?: unknown
  /** A worker this one re-runs on a bigger combo: its run becomes escalated and it stops. */
  escalates?: unknown
  /** A role that doesn't exist starts it with none (said in droppedRole) instead of refusing. */
  orNoRole?: boolean
}

export interface WorkerSource {
  list(): Promise<import('./domain/workers.ts').WorkerSummary[]>
  get(id: string): Promise<import('./domain/workers.ts').WorkerDetail | null>
  stop(id: string): Promise<void>
  /** Built-in workers: the Assistant starts one (persona, title, folder, brief; agent and model optional)… */
  start?(o: StartWorker): Promise<import('./domain/workers.ts').WorkerDetail>
  /** …and answers or steers it. */
  send?(id: string, text: unknown): Promise<void>
  /** Ends its running turn and carries on in the same session (a stuck worker, or after a new allow rule). */
  restart?(id: string, text: unknown): Promise<void>
  /** Takes over a Claude Code session started elsewhere (moving from fleet scripts) as a worker. */
  adopt?(o: AdoptWorker): Promise<import('./domain/workers.ts').WorkerDetail>
  /** Built-in workers: what the Assistant owes them, oldest first (`fleet owed`). */
  owed?(): Promise<import('./domain/owed.ts').OwedItem[]>
}

/** A Claude Code session to take over as a worker: same name in the fleet records, same session. */
export interface AdoptWorker {
  slug: unknown
  title: unknown
  role?: unknown
  folder: unknown
  /** Claude Code's session id (its transcript's file name). */
  session: unknown
}

/** One-shot text from a model, no tools (Toolbox drafts). model is the engine's own name ("opus", "qwen2.5-7b"). */
export interface OneShot {
  complete(req: { model: string; effort: import('./domain/chat.ts').Effort; system: string; prompt: string; json?: boolean }): Promise<string>
}

/** The bell's items, kept so a restart doesn't lose open questions. */
export interface InboxStore {
  all(): import('./domain/inbox.ts').InboxItem[]
  put(item: import('./domain/inbox.ts').InboxItem): Promise<void>
  remove(id: string): Promise<void>
}

/** Files the user uploads, kept on the box per chat so the Assistant can use them later. */
export interface AttachmentStore {
  /** Saves one upload; 'too-big' (and nothing kept) when it passes maxBytes. */
  save(chatId: string, name: string, body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Attachment | 'too-big'>
  get(chatId: string, id: string): Promise<StoredAttachment | null>
}

/** Folders under the home folder of this box, for a chat's working folder. Never anything outside it. */
export interface HomeFolders {
  readonly home: string
  /** The real path of an existing folder inside home (symlinks followed), or null. */
  resolve(path: string): Promise<string | null>
  /** The folders directly inside one (absolute paths, sorted), skipping hidden and clutter unless asked. */
  list(path: string, opts?: { hidden?: boolean }): Promise<string[]>
  /** Folders below home whose path matches the words, shallow ones first. */
  search(query: string, limit?: number): Promise<string[]>
}

/** Files inside home, for opening what an agent made (a diagram, a page) from a link in its reply. */
export interface HomeFiles {
  /** The real path of an existing file inside home (symlinks followed), or null. */
  resolveFile(path: string): Promise<string | null>
}

/** Ollama on one of the user's machines. */
export interface OllamaApi {
  /** Installed models, or null when the machine doesn't answer. */
  installed(m: import('./domain/local-models.ts').OllamaMachine): Promise<import('./domain/local-models.ts').InstalledModel[] | null>
  /** Pulls a model; each progress line goes to onLine. Throws on Ollama's error or when aborted. */
  pull(m: import('./domain/local-models.ts').OllamaMachine, tag: string, signal: AbortSignal, onLine: (line: Record<string, unknown>) => void): Promise<void>
  remove(m: import('./domain/local-models.ts').OllamaMachine, tag: string): Promise<void>
}

/** A model in the Ollama library. `sizes` are its size tags ("8b"). */
export interface LibraryModel {
  name: string
  description: string
  /** "tools", "vision", "thinking"… */
  capabilities: string[]
  sizes: string[]
  pulls: string
}

/** One pullable tag ("qwen3:8b") with its download size when known. */
export interface LibraryTag {
  tag: string
  bytes: number | null
  context: string
}

export interface LibrarySource {
  models(): Promise<{ models: LibraryModel[]; fetchedAt: number | null; fallback: boolean }>
  tags(name: string): Promise<LibraryTag[]>
}

/** The generated local-model part of LiteLLM's config, and a way to make LiteLLM load it. */
export interface LiteLlmModelsFile {
  /** What's there now (empty when nothing has been generated yet). */
  read(): Promise<import('./domain/local-models.ts').LiteLlmEntry[] | null>
  write(entries: readonly import('./domain/local-models.ts').LiteLlmEntry[]): Promise<void>
  /** Restarts LiteLLM and waits until it answers again. */
  restart(): Promise<void>
}

/** Whether an agent is installed on this box and signed in; asked often, so cheap. */
export interface AgentSetup {
  status(): Promise<import('./domain/models.ts').AgentStatus>
  /** Ask the CLI again next time (after an install or a sign-in). */
  forget?(): void
}

/** Installing an agent's pinned package into the user's own folder, one run per agent at a time. */
export interface AgentInstaller {
  /** Starts (or returns the running) install; `done` runs when it ends either way. */
  start(agent: import('./domain/models.ts').Agent, done: () => void): InstallRun
  run(agent: import('./domain/models.ts').Agent): InstallRun | null
}

export interface InstallRun {
  version: string
  running: boolean
  error: string | null
  /** The end of the installer's output, for when it fails. */
  log: string
}

/** The agent's own sign-in, run through its CLI: a link to open, maybe a code to paste back. */
export interface AgentSignIn {
  start(agent: import('./domain/models.ts').Agent, how: 'subscription' | 'console' | 'chatgpt' | 'token', bin: string, done: () => void): Promise<SignInRun>
  sendCode(agent: import('./domain/models.ts').Agent, code: string): Promise<SignInRun>
  run(agent: import('./domain/models.ts').Agent): SignInRun | null
  cancel(agent: import('./domain/models.ts').Agent): void
}

export interface SignInRun {
  state: 'starting' | 'waiting' | 'checking' | 'done' | 'failed'
  link: import('./domain/agent-setup.ts').SignInLink | null
  error: string | null
  /** Which sign-in: Claude's long-lived token ('token') or the agent's own. */
  how?: 'subscription' | 'console' | 'chatgpt' | 'token'
}

/** Secrets Limeade keeps itself (an agent's API key): the macOS Keychain, or a 0600 file elsewhere. */
export interface SecretStore {
  get(name: string): Promise<string | null>
  set(name: string, value: string): Promise<void>
  remove(name: string): Promise<void>
}

/** Keys MCP servers need, kept outside every config file (macOS Keychain, or a private file). */
export interface KeyStore {
  /** Every key by name (loaded at start, so cheap). */
  values(): Record<string, string>
  set(name: string, value: string): Promise<void>
  remove(name: string): Promise<void>
}

/** A skill as one agent has it: `realPath` is the folder it really lives in, `hash` its contents. */
export interface FoundSkill extends Found {
  realPath: string
  hash: string
  /** From a Claude plugin: shown, never changed or copied. */
  plugin?: string
}

export interface FoundAgent extends Found {
  persona: Persona
  /** Claude: the agent file as it is (its own settings, e.g. tools and model, ride along). */
  markdown?: string
  plugin?: string
}

/**
 * One agent's own config on this computer (Claude Code: ~/.claude and ~/.claude.json; Codex: ~/.codex and
 * the shared ~/.agents/skills). Removing puts things in Limeade's bin, never deletes.
 */
export interface AgentShelf {
  readonly side: Side
  /** Whether the agent is installed here (nothing is read or written for one that isn't). */
  installed(): boolean
  skills(): Promise<FoundSkill[]>
  readSkill(id: string): Promise<string>
  /** Writes SKILL.md (through a link, into the shared folder). A new one goes in a new folder. */
  writeSkill(id: string, content: string): Promise<void>
  /** Points this agent's skill at a folder that lives elsewhere; what was there goes to the bin. */
  linkSkill(id: string, realPath: string): Promise<void>
  removeSkill(id: string): Promise<void>
  agents(): Promise<FoundAgent[]>
  writeAgent(id: string, persona: Persona, markdown?: string): Promise<void>
  removeAgent(id: string): Promise<void>
  mcps(): Promise<Record<string, McpServer>>
  writeMcp(id: string, server: McpServer): Promise<void>
  removeMcp(id: string): Promise<void>
}

/** Monitors and their run logs, kept between restarts. */
export interface MonitorStore {
  list(): Promise<import('./domain/monitors.ts').Monitor[]>
  save(m: import('./domain/monitors.ts').Monitor): Promise<void>
  remove(id: string): Promise<void>
  writeLog(id: string, runId: string, text: string): Promise<void>
  readLog(id: string, runId: string): Promise<string | null>
  /** The brief a run was given (its instructions, plus what a check saw). */
  writePrompt(id: string, runId: string, text: string): Promise<void>
  readPrompt(id: string, runId: string): Promise<string | null>
  /** Drops a run's log and brief. */
  removeLog(id: string, runId: string): Promise<void>
}

/** Runs a monitor's check: a shell command in its folder, with a time limit. */
export interface CheckRunner {
  run(command: string, cwd: string): Promise<{ output: string; code: number | null; error?: string }>
}

/** One unattended agent turn for a monitor run: no chat, nobody to approve anything. */
export interface MonitorTurn {
  prompt: string
  cwd: string
  /** The agent to run as ("apologist"), or null for none. */
  agent: string | null
  /** Told on top of the agent's own instructions (how to end the run). */
  note: string
  signal: AbortSignal
  onEvent: (e: EngineEvent) => void
  onTrace?: (s: TraceSignal) => void
  /** The turn runs in a process that outlives the hub; `handle` picks it up again. */
  onStart?: (handle: string) => void
  /** This run's `limeade` server (the worker toolset, as the monitor), when the hub has a control plane. */
  controlPlane?: import('./domain/agent-mcp.ts').AcpMcpServer
  /** Extra environment for the run's agent: its FLEET_SLUG, so `fleet status` works as the tools' fallback. */
  env?: Record<string, string>
}

/** A monitor's turn's result, with what it ran on (so its thread can carry on in its session). */
export type MonitorTurnResult = TurnResult & { ranOn?: Omit<import('./domain/monitors.ts').RunSession, 'id'> }

export interface MonitorTurns {
  run(t: MonitorTurn): Promise<MonitorTurnResult>
  /** Follows a turn an earlier hub started to its end; null when there's nothing to pick up. */
  reattach(handle: string, t: MonitorTurn): Promise<MonitorTurnResult | null>
}

/**
 * Each monitor's thread: a chat of its own holding its runs in order and the user's replies, apart from the
 * Assistant's. A reply carries on in the latest run's agent session.
 */
export interface MonitorThreads {
  /** Makes the thread, with the runs so far (oldest first); its id. */
  create(o: { monitorId: string; name: string; cwd: string; agent: string | null; messages: Message[]; session: import('./domain/monitors.ts').RunSession | null }): Promise<string>
  /** A finished run's messages into the thread; its session (when it left one) is where replies carry on. False when the thread is gone. */
  addRun(threadId: string, messages: Message[], session: import('./domain/monitors.ts').RunSession | null): Promise<boolean>
  /** The monitor was renamed, moved or given another agent. */
  update(threadId: string, o: { name: string; cwd: string; agent: string | null }): Promise<void>
  remove(threadId: string): Promise<void>
  /** The thread's messages, or null when it is gone. */
  messages(threadId: string): readonly Message[] | null
}

/** Where collectors write Insights traces (DESIGN-insights.md §4). Calls queue and never throw. */
export interface TraceSink {
  /** A span started or changed: upsert by (traceId, spanId); fields not given keep their value, null clears one. */
  span(s: import('./domain/traces.ts').SpanInput): void
  /** A trace started or changed: upsert; the store keeps the totals itself. */
  trace(t: import('./domain/traces.ts').TraceInput): void
  link(l: import('./domain/traces.ts').TraceLink): void
}

// ---------- Insights experiments ----------

/** Throwaway copies of a job's folder for experiment runs. */
export interface RunWorkspace {
  /** The commit the folder was at when the job started (worked out from its time); null: not a git folder. */
  startCommit(folder: string, at: number): Promise<string | null>
  /** A copy at `<dest>/work`: a clone at `commit` with no remotes, or a plain copy when commit is null. */
  prepare(folder: string, commit: string | null, dest: string): Promise<void>
  /** What the run changed since `base` ("2 files changed, 9 insertions(+)"), before the copy goes. */
  diffStat(dest: string, base: string | null): Promise<string | null>
  remove(dest: string): Promise<void>
}

/** Whether runs can be fenced in by an OS sandbox here: null when they can, else why not. */
export interface SandboxCheck {
  problem(): Promise<string | null>
}

/**
 * Added ACP agents for experiment runs, each run's agent process wrapped whole in Limeade's own OS sandbox
 * (adapters/acp-sandbox.ts). DESIGN-experiments.md §2.2.
 */
export interface SandboxedAgents {
  /** Null when this agent's runs can be fenced in here; else why not, in words for the screen. */
  problem(agent: string): Promise<string | null>
  /** An engine for one run, its agent inside the sandbox set up in runDir (the copy is runDir/work); close() after. */
  engine(agent: string, runDir: string): Promise<{ engine: TurnEngine; mode: 'auto' | 'acceptEdits'; close(): Promise<void> }>
  /** Ends a run's turn an earlier hub started. */
  kill?(handle: string): Promise<void>
  /** False when its definition says it takes no instructions ("instructions": "none"); absent: it takes them. */
  takesInstructions?(agent: string): boolean
}

/** The checks worker's Scorecards (DESIGN-insights.md §12.5), as experiments use it. */
export interface RunScores {
  runChecks(traceId: string): Promise<unknown>
  judge(traceId: string, o?: { model?: string | null }): Promise<unknown>
  scorecard(traceId: string): Promise<import('./domain/insights-checks.ts').Scorecard | null> | import('./domain/insights-checks.ts').Scorecard | null
  estimate(traceIds: string[], model?: string | null): Promise<import('./domain/insights-checks.ts').JudgeEstimate> | import('./domain/insights-checks.ts').JudgeEstimate
}

// ---------- The control-plane MCP ----------
// One `limeade` MCP server for every turn the hub starts: the Assistant gets its toolset, a worker its own.
// Who calls is known from the token the hub put in that session's server entry, never from an argument.

/**
 * Who is calling the control-plane MCP. The Assistant's slug is always "assistant". A monitor (slug = its id)
 * gets the worker toolset; chatId says which of its sessions: one run ("run:<run id>") or its thread's chat.
 */
export interface ControlCaller {
  kind: 'assistant' | 'worker' | 'monitor'
  slug: string
  chatId?: string
}

/** A worker's report through its MCP tools (report, ask, done): written as a status line and told at once. */
export type WorkerReport =
  | { state: 'working' | 'paused' | 'blocked' | 'failed'; text: string }
  | { state: 'needs-decision'; question: string; options?: string[]; forUser?: boolean }
  | { state: 'done'; outcome: string; leftOpen: string[]; links?: string[]; proof?: Omit<import('./domain/proof.ts').ProofRecord, 'line'> }

/** HubWorkers.report: what a worker's report tool calls. Returns the status line written. */
export interface WorkerReports {
  report(slug: string, r: WorkerReport): Promise<import('./domain/workers.ts').StatusLine>
}

/**
 * The `limeade` server entry for one session, in ACP's shape (stdio: every ACP agent takes it). Each runtime
 * adapter adds it to session.mcpServers; Claude Code's CLI fallback writes it to its --mcp-config file. Null
 * when the hub has no control plane (tests, sandboxed experiment runs).
 */
export type LimeadeServerFor = (caller: ControlCaller) => import('./domain/agent-mcp.ts').AcpMcpServer | null

/** The text of the hub's own event for a worker whose turn ended with no report: "stopped without reporting: …". */
export const NO_REPORT_EVENT = 'stopped without reporting'

/** What the control plane needs from the fleet folder beyond FleetRecords. */
export interface ControlRecords {
  /** Appends one status line for a worker ("<UTC time> <state>: <text>") and returns it. */
  appendStatus(slug: string, state: string, text: string): Promise<import('./domain/workers.ts').StatusLine>
  /** events.log's lines, and the Assistant's ack cursor. */
  lines(): Promise<string[]>
  cursor(): Promise<number>
  setCursor(seq: number): Promise<void>
  /** backlog.tsv, written whole. */
  setBacklog(text: string): Promise<void>
}

/** A voice on this computer that reads text aloud as audio (MP3), sent as it's made. */
export interface Voice {
  /** Whether it's installed (else the page falls back to the browser's own voice). */
  ready(): boolean
  /** MP3 bytes for the lines, in order, starting on the first line straight away. Aborting stops it. */
  speak(lines: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array>
}

/** Slack, as the Slack bridge uses it (adapters/slack-web.ts: Slack's Web API and Socket Mode). */
export interface SlackApi {
  /**
   * Waits for events after `cursor` (null: from now) and returns as soon as some are there, else after `timeoutS`
   * with none. The cursor it returns is where to go on from, also after a restart (missed messages are caught up).
   */
  events(cursor: string | null, timeoutS: number, signal: AbortSignal): Promise<{ cursor: string | null; events: import('./domain/slack.ts').SlackEvent[] }>
  /** Posts a message; its ts. `as`: under this name and picture instead of the bot's (needs chat:write.customize). */
  post(channel: string, text: string, blocks?: unknown[], as?: import('./domain/slack.ts').Persona): Promise<string>
  /** Posts as this Slack user with his own signed-in session, so it's his own message (Slack doesn't notify him
   * of it); its ts, or null when there's no session for him or Slack refuses it. */
  postAsUser(channel: string, text: string, userId: string): Promise<string | null>
  /** Whether the bot token may post under another name and picture (it has chat:write.customize). */
  canPostAs(): Promise<boolean>
  /** A Slack user's display name and picture (users:read). */
  person(userId: string): Promise<{ name: string; image: string }>
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>
  react(channel: string, ts: string, emoji: string): Promise<void>
  unreact(channel: string, ts: string, emoji: string): Promise<void>
  upload(channel: string, filename: string, content: Buffer): Promise<void>
  file(fileId: string): Promise<{ name: string; mimetype: string; content: Buffer }>
  /** Lets go of the connection. */
  close(): void
}
