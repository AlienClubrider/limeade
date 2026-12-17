// Runs one agent turn through ACP (the Agent Client Protocol): Claude Code through the Claude ACP adapter,
// Codex through the Codex ACP adapter. The engine is the same for both; an AcpAgent says what differs (the
// adapter's environment, the session's options and modes, how its tool calls read). Each turn runs in a
// keeper (acp-keeper.ts) that outlives the hub.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { errorIsReply, stepFor, type Step } from '../domain/chat.ts'
import { refusalNote } from '../domain/role-tools.ts'
import type { AgentInputId } from '../domain/steering.ts'
import { tokenAside } from '../domain/agent-mcp.ts'
import type { ApprovalDecision, ApprovalRequest, CallTokens, EngineEvent, SteerMessage, TraceSignal, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import type { AcpTurnSpec } from './acp-keeper.ts'
import { userContent } from './claude-cli.ts'
import { KEEPER_FILES, allowSteers, recordSteer, steerIds, turnLimit, writeLimit } from './turn-files.ts'

const KEEPER = fileURLToPath(new URL('./acp-keeper.ts', import.meta.url))
const STARTED = 'started'

/** A tool call as the app's tool name and input (Claude Code's names: Bash, Read, Edit…). */
export interface AcpTool {
  name: string
  input: Record<string, unknown>
  /** A subagent's own call: it stays inside the subagent's step. */
  child?: boolean
}

/** What one agent's adapter needs that another's doesn't. */
export interface AcpAgent {
  /** Said in failures: "Claude", "Codex". */
  name: string
  /** Its turns' handles (and folders) start with this, so a kept turn goes back to the right engine. */
  handlePrefix: string
  /** The adapter's environment and the session for one turn. */
  turn(req: TurnRequest): Promise<{ env: Record<string, string>; spec: Omit<AcpTurnSpec, 'sessionId' | 'prompt'>; inlinePhotos: boolean; args?: string[] }>
  /**
   * A permission request the hub answers itself, before any card: 'refuse' (outside the role's tools) or
   * 'allow' (inside them, in a mode that wouldn't have asked). Null: ask as usual.
   */
  permit?(toolCall: any, req: TurnRequest): { verdict: 'allow' | 'refuse'; why?: string } | null
  /** A tool call (or permission request's toolCall) as the app's tool; null when it isn't a step (thinking). */
  tool(call: any): AcpTool | null
  /** Which Claude version an alias is, from an update; Claude only. */
  modelOf?(update: any): string | undefined
  /** Text the agent sends that isn't part of its reply (Codex's model-metadata warnings). */
  noise?(update: any): boolean
  /** Friendlier words for a failure, when there are any (Codex not signed in). */
  failure?(e: { error?: string; stage?: string; code?: number; modes?: string[]; mode?: string }): string | undefined
  /** False: messages sent mid-turn aren't handed to it (they run as the next turn). Default true. */
  steering?: boolean
  /**
   * Approval choices map only to the option kind they name (yes: allow_once, always: allow_always), and the
   * card offers only those the agent offered: never a broader permission than he picked. Registry agents.
   */
  strictChoices?: boolean
  /** What the agent said about itself when the session opened (registry agents). */
  discovered?(info: any): void
  /**
   * Steering through the engine's own protocol (registry agents with one, domain/steering.ts): messages go
   * in only once the keeper says it negotiated on this turn's connection, and a message comes back to
   * Limeade unless the keeper says it was delivered.
   */
  steerProtocol?: boolean
  /** How the negotiation went on a turn's connection, for diagnostics. */
  steeringResult?(r: { state: 'negotiated' | 'unsupported' | 'failed'; detail?: string }): void
  /** A message its agent held when it stopped unexpectedly: kept until a later connection says whose it is. */
  steerHeld?(h: { messageId: string; agentInput: AgentInputId; sessionId: string }): void
  /** A later connection said whose a held message is (delivered: the agent's; returned: Limeade's). */
  steerReconciled?(messageId: string, outcome: 'delivered' | 'returned'): void
}

export interface AcpTurnsOptions {
  /** How to start the adapter: usually node and its dist/index.js. */
  adapter: { bin: string; args: string[] }
  cwd: string
  turnsDir: string
  turnTimeoutMs: number
  killGraceMs?: number
  env?: NodeJS.ProcessEnv
  /** Keys MCP servers need (from Limeade's key store), read at each start so a new key counts at once. */
  keys?: () => Record<string, string>
  /** Folders outside cwd the agent may read without asking (the uploads folder). */
  addDirs?: readonly string[]
  /** The keeper's (and agent's) whole environment, nothing of the hub's added: an experiment run's sandbox. */
  bareEnv?: Record<string, string>
}

/** An installed package's entry point (dist/index.js). */
export function packageEntry(name: string): string {
  return fileURLToPath(import.meta.resolve(`${name}/package.json`).replace(/package\.json$/, 'dist/index.js'))
}

/** An executable's absolute path: as given when it has a slash, else the first match on PATH. */
export function onPath(bin: string, pathVar = process.env.PATH ?? ''): string {
  if (bin.includes('/')) return bin
  for (const d of pathVar.split(delimiter)) {
    const p = join(d, bin)
    try {
      if (statSync(p).isFile()) return p
    } catch {}
  }
  return bin
}

/** The hub's user content (claude-cli.ts's userContent) as ACP content blocks. */
export function acpPrompt(content: Awaited<ReturnType<typeof userContent>>): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return content.map((b) => (b.type === 'image' ? { type: 'image', mimeType: b.source.media_type, data: b.source.data } : { type: 'text', text: b.text }))
}

export interface PermissionOption {
  optionId: string
  name?: string
  kind?: string
}

/** A permission request as the app's approval card. */
export function approvalFor(params: any, toolOf: AcpAgent['tool'], strict = false): ApprovalRequest {
  const call = params?.toolCall ?? {}
  const t = toolOf(call) ?? { name: String(call.title ?? 'Tool'), input: {} }
  const step = stepFor(t.name, t.input)
  const options = (Array.isArray(params?.options) ? params.options : []) as PermissionOption[]
  const always = options.find((o) => o.kind === 'allow_always')
  const request: ApprovalRequest = {
    tool: step.tool,
    text: step.text || String(call.title ?? ''),
    description: typeof t.input.description === 'string' ? t.input.description : '',
    alwaysLabel: /PlanMode$/.test(t.name) ? '' : alwaysWords(always?.name),
  }
  if (!strict) return request
  // The agent's own words for what "always" allows, when they don't fit the usual phrasing.
  if (always && !request.alwaysLabel) request.alwaysLabel = String(always.name ?? '').trim() || 'this from now on'
  const has = (k: string) => options.some((o) => o.kind === k)
  request.choices = [
    ...(has('allow_once') ? ['yes' as const] : []),
    ...(has('allow_always') ? ['always' as const] : []),
    ...(has('reject_once') || has('reject_always') ? ['no' as const] : []),
  ]
  return request
}

/**
 * What "Yes, and don't ask again for …" would allow, from the adapter's option name ("Yes, and don't ask
 * again for npm test commands", "Yes, and allow access to work/"). Empty (not offered) when the option
 * says something else: the plan-mode exits are mode switches, not remembered rules.
 */
function alwaysWords(name: string | undefined): string {
  const m = /^yes,?\s*and\s+(?:don't|do not)\s+ask\s+again\s+for\s+(.+)$/i.exec(name ?? '') ?? /^yes,?\s*and\s+allow\s+(.+)$/i.exec(name ?? '')
  return m?.[1]?.trim() ?? ''
}

/** Which offered option a decision picks ("always" falls back to once when it can't be remembered). */
export function optionFor(decision: ApprovalDecision, options: readonly PermissionOption[] = [], strict = false): string | null {
  const kind = (k: string) => options.find((o) => o.kind === k)?.optionId
  // Strict (registry agents): only what he picked; a no may still be remembered as the agent offers it.
  if (strict) return decision === 'yes' ? kind('allow_once') ?? null : decision === 'always' ? kind('allow_always') ?? null : kind('reject_once') ?? kind('reject_always') ?? null
  if (decision === 'no') return kind('reject_once') ?? kind('reject_always') ?? null
  if (decision === 'always') return kind('allow_always') ?? kind('allow_once') ?? null
  return kind('allow_once') ?? kind('allow_always') ?? null
}

/**
 * Turns a session's updates into the app's events: the streamed text (a blank line between the agent's
 * messages, like the CLI path), a step per tool call once its input is known, and which Claude version an
 * alias is. Subagents' own tool calls stay inside their step, as on the CLI path.
 */
/**
 * A mode change the agent announces as message text (Gemini CLI sends "[MODE_UPDATE] yolo" after set_mode):
 * a status notice, never part of the reply.
 */
export function modeNotice(update: any): boolean {
  return update?.content?.type === 'text' && /^\s*\[MODE_UPDATE\]\s+\S+\s*$/.test(String(update.content.text ?? ''))
}

export class AcpReplyReader {
  /** Everything streamed. */
  text = ''
  /** The latest message alone: the reply, like the CLI's result. */
  last = ''
  private messageId: string | null = null
  private toolSince = false
  private tools = new Map<string, boolean>()
  private modelSeen = false
  private o: { alias: string; reportModel: boolean; agent: Pick<AcpAgent, 'tool' | 'modelOf' | 'noise'> }
  constructor(o: AcpReplyReader['o']) {
    this.o = o
  }

  read(update: any): EngineEvent[] {
    const out: EngineEvent[] = []
    const kind = update?.sessionUpdate
    const modelId = this.o.agent.modelOf?.(update)
    if (this.o.reportModel && !this.modelSeen && typeof modelId === 'string' && modelId) {
      this.modelSeen = true
      out.push({ type: 'model', alias: this.o.alias, modelId })
    }
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
      if (this.o.agent.noise?.(update) || modeNotice(update)) return out
      const id = typeof update.messageId === 'string' ? update.messageId : null
      const fresh = id ? id !== this.messageId : this.toolSince
      if (id) this.messageId = id
      this.toolSince = false
      const brk = fresh && this.text ? '\n\n' : ''
      if (fresh) this.last = ''
      this.text += brk + update.content.text
      this.last += update.content.text
      out.push({ type: 'text', text: brk + update.content.text })
    } else if ((kind === 'tool_call' || kind === 'tool_call_update') && update.toolCallId) {
      const id = String(update.toolCallId)
      if (this.tools.get(id)) return out
      const tool = this.o.agent.tool(update)
      if (tool?.child) return out
      if (!this.tools.has(id)) this.tools.set(id, false)
      this.toolSince = true
      if (!tool) {
        this.tools.set(id, true)
        return out
      }
      const known = Object.keys(tool.input).length > 0
      const running = update.status === 'in_progress' || update.status === 'completed' || update.status === 'failed'
      if (!known && !running) return out
      this.tools.set(id, true)
      out.push({ type: 'step', step: stepFor(tool.name, tool.input) })
    }
    return out
  }
}

/**
 * Turns the adapter's lines into trace signals: when the session opened and output came, each tool call's
 * start (when the agent first named it) and end, context in use, and the turn's tokens from the prompt's
 * answer. Subagents' own calls stay inside their step, as in the reply.
 */
export class AcpTraceReader {
  private tools = new Map<string, { at: number; started: boolean; ended: boolean; input: string }>()
  private agent: Pick<AcpAgent, 'tool'>
  constructor(agent: Pick<AcpAgent, 'tool'>) {
    this.agent = agent
  }

  read(msg: any, at: number): TraceSignal[] {
    if (msg?.keeper === true) return typeof msg.sessionId === 'string' && msg.sessionId ? [{ type: 'ready', at }] : []
    // The prompt's answer: how the turn stopped and, from most agents, what it cost.
    if (msg?.result && typeof msg.result.stopReason === 'string') {
      const usage = acpTokens(msg.result.usage)
      return usage ? [{ type: 'tokens', at, scope: 'turn', usage }] : []
    }
    if (msg?.method !== 'session/update') return []
    const u = msg.params?.update
    const kind = u?.sessionUpdate
    if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && u.content?.type === 'text' && u.content.text) {
      if (modeNotice(u)) return []
      return [{ type: 'output', at, ...(kind === 'agent_thought_chunk' ? { thought: true } : {}), ...(typeof u.messageId === 'string' ? { call: u.messageId } : {}) }]
    }
    if (kind === 'usage_update' && typeof u.used === 'number' && typeof u.size === 'number') {
      const model = u._meta?.['_claude/model']
      return [{ type: 'usage', at, used: u.used, size: u.size, ...(typeof model === 'string' && model ? { model } : {}) }]
    }
    if ((kind !== 'tool_call' && kind !== 'tool_call_update') || !u.toolCallId) return []
    const id = String(u.toolCallId)
    const tool = this.agent.tool(u)
    if (!tool || tool.child) return []
    let t = this.tools.get(id)
    if (!t) this.tools.set(id, (t = { at, started: false, ended: false, input: '' }))
    const out: TraceSignal[] = []
    const done = u.status === 'completed' || u.status === 'failed'
    const input = JSON.stringify(tool.input)
    // Started once its input is known (or it runs); said again when a later update fills the input in.
    if (!t.ended && (t.started ? input !== t.input && input !== '{}' : input !== '{}' || u.status === 'in_progress' || done)) {
      t.started = true
      t.input = input
      out.push({ type: 'tool', at: t.at, id, name: tool.name, input: tool.input, ...(input !== '{}' && at > t.at ? { inputAt: at } : {}) })
    }
    if (done && t.started && !t.ended) {
      t.ended = true
      const exitCode = exitCodeOf(u)
      // A command that exits non-zero failed, whatever the agent calls the call itself.
      out.push({ type: 'tool_end', at, id, ok: u.status === 'completed' && !exitCode, exitCode })
    }
    return out
  }
}

/** ACP's Usage as tokens; prompt tokens count the cached ones too. */
export function acpTokens(u: any): CallTokens | null {
  if (!u || typeof u !== 'object') return null
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const cached = n(u.cachedReadTokens)
  const cacheWrite = n(u.cachedWriteTokens)
  const t: CallTokens = { in: n(u.inputTokens) + cached + cacheWrite, out: n(u.outputTokens), cached, cacheWrite }
  if (typeof u.thoughtTokens === 'number') t.thinking = n(u.thoughtTokens)
  return t.in || t.out ? t : null
}

/** A finished command's exit code, where the agent gives one (Codex: rawOutput or its terminal's exit; OpenCode: its metadata; Claude: "Exit code N"). */
function exitCodeOf(u: any): number | null {
  const raw = u.rawOutput
  const code = raw && typeof raw === 'object' ? raw.exit_code ?? raw.exitCode ?? raw.metadata?.exit : undefined
  if (typeof code === 'number') return code
  const term = u._meta?.terminal_exit?.exit_code
  if (typeof term === 'number') return term
  const m = typeof raw === 'string' ? /^Exit code (\d+)/.exec(raw) : null
  return m ? Number(m[1]) : null
}

/** One agent's turns through its ACP adapter, each in a keeper that outlives the hub. */
export class AcpTurns implements TurnEngine {
  protected o: AcpTurnsOptions
  protected agent: AcpAgent
  constructor(o: AcpTurnsOptions, agent: AcpAgent) {
    this.o = o
    this.agent = agent
  }

  /** Adapters still winding down after their answer, by session; a resume waits for them (briefly). */
  private closing = new Map<string, Promise<void>>()

  async run(req: TurnRequest): Promise<TurnResult> {
    const prev = req.sessionId ? this.closing.get(req.sessionId) : undefined
    if (prev) await Promise.race([prev, new Promise((r) => setTimeout(r, 15_000))])
    let turn: Awaited<ReturnType<AcpAgent['turn']>>
    try {
      turn = await this.agent.turn(req)
    } catch (err) {
      return { text: '', sessionId: req.sessionId, error: (err as Error).message }
    }
    let prompt: unknown[]
    try {
      prompt = acpPrompt(await userContent(req.prompt, req.attachments, undefined, turn.inlinePhotos))
    } catch (err) {
      return { text: '', sessionId: req.sessionId, error: `couldn't read an attached file (${(err as Error).message})` }
    }
    const handle = this.agent.handlePrefix + randomUUID()
    const dir = join(this.o.turnsDir, handle)
    // The control plane's token goes to the keeper as env, never into the turn file.
    const aside = tokenAside(turn.spec.session.mcpServers ?? [])
    const spec: AcpTurnSpec = { sessionId: req.sessionId, ...turn.spec, session: { ...turn.spec.session, mcpServers: aside.servers }, prompt }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, KEEPER_FILES.first), JSON.stringify(spec), { mode: 0o600 })
      writeFileSync(join(dir, STARTED), String(Date.now()), { mode: 0o600 })
      writeLimit(dir, req.timeoutMs)
      if (this.agent.steering !== false) allowSteers(dir)
    } catch (err) {
      return { text: '', sessionId: req.sessionId, error: `couldn't start the turn (${(err as Error).message})` }
    }
    const keeper = spawn(process.execPath, [KEEPER, dir, String((req.timeoutMs || this.o.turnTimeoutMs) + 120_000), this.o.adapter.bin, ...this.o.adapter.args, ...(turn.args ?? [])], {
      cwd: req.cwd ?? this.o.cwd,
      env: { ...(this.o.bareEnv ?? { ...process.env, ...this.o.keys?.(), ...this.o.env, ...turn.env, ...req.env }), ...aside.env },
      stdio: 'ignore',
      // Its own process, not tied to the hub: a hub restart leaves it (and the adapter) running.
      detached: true,
    })
    keeper.on('error', (err) => {
      try {
        writeFileSync(join(dir, KEEPER_FILES.exit), JSON.stringify({ code: null, signal: null, error: err.message }), { mode: 0o600 })
      } catch {}
    })
    keeper.unref()
    req.onStart?.(handle)
    return (await this.follow(dir, req, false, turn.inlinePhotos)) ?? { text: '', sessionId: req.sessionId, error: 'the turn ended without a word' }
  }

  async reattach(handle: string, req: TurnRequest): Promise<TurnResult | null> {
    if (!handle.startsWith(this.agent.handlePrefix) || !/^[0-9a-f-]{36}$/.test(handle.slice(this.agent.handlePrefix.length))) return null
    const dir = join(this.o.turnsDir, handle)
    if (!existsSync(join(dir, STARTED))) return null
    // Photos steered into a picked-up turn go by path: whether this agent sees them inline isn't kept.
    return this.follow(dir, req, true, false)
  }

  /** Whether the agent's version of a model (Claude's alias → id) should be reported. */
  protected reportsModel(_req: TurnRequest): boolean {
    return false
  }

  /** Reads a kept turn's output from the start and talks to its adapter. Null when the keeper vanished. */
  private follow(dir: string, req: TurnRequest, resumed: boolean, inlinePhotos: boolean): Promise<TurnResult | null> {
    return new Promise((resolve) => {
      const file = (f: string) => join(dir, f)
      const reader = new AcpReplyReader({ alias: req.model, reportModel: this.reportsModel(req), agent: this.agent })
      const tracer = req.onTrace ? new AcpTraceReader(this.agent) : null
      // When the line being read came: the keeper's time marks, else now (a keeper from before them).
      let lineAt = 0
      let session: string | null = req.sessionId
      let end: { stopReason?: string; error?: string; stage?: string; code?: number; modes?: string[]; mode?: string } | null = null
      let killTimer: NodeJS.Timeout | undefined
      let timedOut = false
      let finished = false
      let live = !resumed
      const replaySteps: Step[] = []
      // Requests from the adapter not answered yet, by id (JSON), in order.
      const open = new Map<string, any>()
      const answered = resumed ? answeredIds(file(KEEPER_FILES.answered)) : new Set<string>()
      // His messages sent into this turn (steering), until the keeper says how each went.
      const steerable = steerIds(dir)
      const unanswered = new Set(steerable ?? [])
      const told = new Map<string, (took: boolean) => void>()
      let endSeenAt = 0
      let loading = false
      const protocol = this.agent.steerProtocol === true
      let negotiated = false

      let sock: Socket | null = null
      let sockGone = false
      const outbox: string[] = []
      const write = (obj: unknown) => {
        const line = JSON.stringify(obj) + '\n'
        if (sock && !sock.destroyed) sock.write(line)
        else outbox.push(line)
      }
      const connectBy = Date.now() + (resumed ? 3_000 : 15_000)
      const connect = () => {
        if (finished) return
        const s = createConnection(file(KEEPER_FILES.socket))
        s.on('connect', () => {
          sock = s
          for (const line of outbox.splice(0)) s.write(line)
        })
        s.on('error', () => {})
        s.on('close', () => {
          const wasOpen = sock === s
          if (wasOpen) sock = null
          if (finished) return
          if (!wasOpen && Date.now() < connectBy && !existsSync(file(KEEPER_FILES.exit))) setTimeout(connect, 50)
          else sockGone = true
        })
      }
      connect()

      const stopNow = () => {
        write({ keeper: 'cancel' })
        killTimer = setTimeout(() => write({ keeper: 'kill' }), this.o.killGraceMs ?? 5_000)
      }
      const startedAt = Number(readText(file(STARTED))) || Date.now()
      const limitMs = turnLimit(dir, this.o.turnTimeoutMs)
      const timer = setTimeout(() => {
        timedOut = true
        stopNow()
      }, Math.max(0, startedAt + limitMs - Date.now()))
      req.signal.addEventListener('abort', stopNow, { once: true })

      const ask = (msg: any) => {
        const options = (msg.params?.options ?? []) as PermissionOption[]
        const reply = (result: unknown) => write({ jsonrpc: '2.0', id: msg.id, result })
        // The role's tools decide first (registry agents without a switch of their own: domain/role-tools.ts).
        const own = this.agent.permit?.(msg.params?.toolCall, req)
        if (own) {
          const kinds = own.verdict === 'allow' ? ['allow_once'] : ['reject_once', 'reject_always']
          const pick = options.find((o) => kinds.includes(o.kind ?? ''))
          reply(pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } })
          if (own.verdict === 'refuse') {
            req.onEvent({ type: 'step', step: stepFor('Refused', { description: own.why ?? 'outside the role' }) })
            // A bare reject reads to the agent as "the user said no", with no reason: it's told what and why.
            if (protocol ? negotiated : this.agent.steering !== false) write({ keeper: 'steer', text: refusalNote(own.why) })
          }
          return
        }
        req.onEvent({
          type: 'approval',
          request: approvalFor(msg.params, (c) => this.agent.tool(c), this.agent.strictChoices),
          answer: (decision: ApprovalDecision, message?: string) => {
            const optionId = optionFor(decision, options, this.agent.strictChoices)
            reply(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
            // A plain no stops the turn (as on the CLI path); a no with a reason tells the agent why.
            const canSay = protocol ? negotiated : this.agent.steering !== false
            if (decision === 'no') write(message && canSay ? { keeper: 'steer', text: message } : { keeper: 'cancel' })
          },
        })
      }
      const handleRequest = (msg: any) => {
        if (msg.method === 'session/request_permission') return ask(msg)
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by the hub' } })
      }

      const onLine = (line: string) => {
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          return
        }
        if (msg?.keeper === true && typeof msg.at === 'number' && Object.keys(msg).length === 2) {
          lineAt = msg.at
          return
        }
        if (tracer) for (const sig of tracer.read(msg, lineAt || Date.now())) req.onTrace!(sig)
        if (msg?.keeper === true) {
          if (protocol && msg.steering && typeof msg.steering.state === 'string') {
            this.agent.steeringResult?.(msg.steering)
            if (msg.steering.state === 'negotiated' && !negotiated) {
              negotiated = true
              if (live && steerable && !end) req.onSteerable?.(steer)
            }
            return
          }
          if (typeof msg.steered === 'string' && protocol && 'final' in msg) {
            // The engine's protocol: only a final word settles a message; delivered is the only "taken".
            if (msg.final !== true || !unanswered.has(msg.steered)) return
            unanswered.delete(msg.steered)
            // Held: the agent stopped unexpectedly while it had it. Not run again now (it may still be the
            // agent's); the session's next connection checks it (steerReconciled).
            const isHeld = msg.outcome === 'held'
            if (isHeld) this.agent.steerHeld?.({ messageId: msg.steered, agentInput: typeof msg.agentInput === 'number' || typeof msg.agentInput === 'string' ? msg.agentInput : msg.steered, sessionId: String(msg.sessionId ?? session ?? '') })
            const took = msg.outcome === 'delivered' || isHeld
            const r = told.get(msg.steered)
            told.delete(msg.steered)
            if (r) r(took)
            else if (!took) req.onSteerReturned?.(msg.steered) // handed in by an earlier hub
            return
          }
          if (typeof msg.reconciled === 'string' && protocol) {
            // A message an earlier connection's agent held: the agent still has it, or it's Limeade's again.
            if (msg.outcome === 'delivered' || msg.outcome === 'returned') {
              this.agent.steerReconciled?.(msg.reconciled, msg.outcome)
              if (msg.outcome === 'returned') req.onSteerReturned?.(msg.reconciled)
            }
            return
          }
          if (typeof msg.steered === 'string') {
            unanswered.delete(msg.steered)
            // Taken in after the turn ended is too late to be answered in it.
            told.get(msg.steered)?.(msg.outcome === 'injected' && !end)
            told.delete(msg.steered)
            return
          }
          if (msg.loading === true) loading = true
          if (msg.discovered) this.agent.discovered?.(msg.discovered)
          if (typeof msg.sessionId === 'string' && msg.sessionId) {
            session = msg.sessionId
            loading = false
          }
          if (msg.stopReason || msg.error) end = msg
          return
        }
        if (msg?.method === 'session/update') {
          // A loaded session's replayed conversation isn't this turn's reply.
          if (loading) return
          for (const e of reader.read(msg.params?.update)) {
            if (live) req.onEvent(e)
            else if (e.type === 'step') replaySteps.push({ ...e.step, at: reader.text.length })
          }
        } else if (msg?.method === '$/cancel_request') {
          open.delete(JSON.stringify(msg.params?.requestId ?? msg.params?.id))
        } else if (msg?.method && 'id' in msg && !String(msg.id).startsWith('keeper-')) {
          if (live) handleRequest(msg)
          else if (!answered.has(JSON.stringify(msg.id))) open.set(JSON.stringify(msg.id), msg)
        }
      }

      let fd: number | null = null
      let offset = 0
      const decoder = new StringDecoder('utf8')
      let partial = ''
      const readMore = () => {
        if (fd === null) {
          try {
            fd = openSync(file(KEEPER_FILES.out), 'r')
          } catch {
            return
          }
        }
        const buf = Buffer.alloc(64 * 1024)
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, offset)
          if (n <= 0) break
          offset += n
          partial += decoder.write(buf.subarray(0, n))
          let nl: number
          while ((nl = partial.indexOf('\n')) >= 0) {
            const line = partial.slice(0, nl)
            partial = partial.slice(nl + 1)
            onLine(line)
          }
        }
      }

      let watcher: FSWatcher | null = null
      let goneAt = 0
      let poll: NodeJS.Timeout | undefined
      const tick = () => {
        if (finished) return
        readMore()
        if (!live) {
          // Caught up with what the earlier hub missed: show it, ask what's still open, then stream.
          live = true
          req.onEvent({ type: 'resumed', text: reader.text, steps: replaySteps })
          for (const msg of open.values()) handleRequest(msg)
          open.clear()
          if (steerable && !end && (!protocol || negotiated)) req.onSteerable?.(steer)
        }
        // Steers still out when it ended: wait a moment for the keeper to say how they went (a protocol's
        // keeper has settled every message it had before its end line).
        if (end && unanswered.size && !protocol && Date.now() - (endSeenAt ||= Date.now()) < 3_000) return
        if (end) return finish(null, false)
        const exit = readJson(file(KEEPER_FILES.exit))
        if (exit) {
          readMore()
          return finish(exit, false)
        }
        if (sockGone) {
          goneAt ||= Date.now()
          if (Date.now() - goneAt > 1_000) return finish(null, true)
        }
      }

      const finish = (exit: { code: number | null; signal: string | null; error?: string } | null, vanished: boolean) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        clearTimeout(killTimer)
        clearInterval(poll)
        watcher?.close()
        req.signal.removeEventListener('abort', stopNow)
        if (fd !== null) closeSync(fd)
        this.tidy(dir, session)
        sock?.end()
        for (const r of told.values()) r(false)
        // Recorded but never settled (the keeper never got it, or vanished): back to Limeade.
        if (protocol) for (const id of unanswered) if (!told.has(id)) req.onSteerReturned?.(id)
        told.clear()
        const e = end as typeof end
        if (timedOut) {
          const mins = Math.round(limitMs / 60_000)
          return resolve({ text: reader.text, sessionId: session, error: `it ran for more than ${mins} min, so it was stopped` })
        }
        if (req.signal.aborted || (e && !e.error && e.stopReason === 'cancelled')) return resolve({ text: reader.text, sessionId: session })
        // The reply is the agent's last message, like the CLI's result; everything shows while it streams.
        if (e && !e.error && e.stopReason === 'end_turn') return resolve({ text: reader.last || reader.text, sessionId: session })
        // An "error" that is only its own reply (a local model through Claude Code): the turn answered.
        if (e?.error && errorIsReply(e.error, reader.last || reader.text)) return resolve({ text: reader.last || reader.text, sessionId: session })
        if (vanished && !e) return resolve(null)
        const sessionLost = e?.stage === 'resume' && (e.code === -32002 || /not found|no conversation/i.test(e.error ?? ''))
        const why = (e && this.agent.failure?.(e)) || e?.error || (e?.stopReason ? stopWords(e.stopReason, this.agent.name) : '') || exit?.error ||
          lastLine(readText(file(KEEPER_FILES.err))) || `exit ${exit?.code ?? '?'}`
        resolve({ text: reader.text, sessionId: sessionLost ? null : session, error: why, ...(sessionLost ? { sessionLost } : {}) })
      }

      const steer = async (m: SteerMessage): Promise<boolean> => {
        if (finished || end || sockGone) return false
        let prompt: unknown[]
        try {
          prompt = acpPrompt(await userContent(m.prompt, m.attachments, undefined, inlinePhotos))
        } catch {
          return false
        }
        if (finished || end || sockGone) return false
        try {
          recordSteer(dir, m.id)
        } catch {
          return false
        }
        unanswered.add(m.id)
        const took = new Promise<boolean>((r) => told.set(m.id, r))
        write({ keeper: 'steer', id: m.id, prompt })
        return took
      }

      try {
        watcher = watch(dir, () => tick())
        watcher.on('error', () => {})
      } catch {}
      poll = setInterval(tick, 250)
      if (live && steerable && !protocol) req.onSteerable?.(steer)
      tick()
    })
  }

  /** The answer is in; the folder goes once the adapter has exited, and a resume of its session waits for that. */
  private tidy(dir: string, session: string | null) {
    const exitFile = join(dir, KEEPER_FILES.exit)
    if (existsSync(exitFile)) return rmSync(dir, { recursive: true, force: true })
    try {
      writeFileSync(join(dir, KEEPER_FILES.collected), '', { mode: 0o600 })
    } catch {}
    if (existsSync(exitFile)) return rmSync(dir, { recursive: true, force: true })
    if (!session) return
    const exited = new Promise<void>((r) => {
      const until = Date.now() + 65_000
      const t = setInterval(() => {
        if (!existsSync(dir) || existsSync(exitFile) || Date.now() > until) {
          clearInterval(t)
          r()
        }
      }, 250)
      t.unref()
    })
    this.closing.set(session, exited)
    void exited.then(() => this.closing.get(session) === exited && this.closing.delete(session))
  }
}

function stopWords(reason: string, agent: string): string {
  if (reason === 'max_tokens') return 'the reply hit its length limit'
  if (reason === 'max_turn_requests') return 'it hit its limit of steps'
  if (reason === 'refusal') return `${agent} declined to answer`
  return `it stopped (${reason})`
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function answeredIds(path: string): Set<string> {
  const ids = new Set<string>()
  for (const line of readText(path).split('\n')) {
    try {
      ids.add(JSON.stringify(JSON.parse(line).id))
    } catch {}
  }
  return ids
}

function lastLine(s: string): string {
  return s.trim().split('\n').at(-1)?.slice(0, 300) ?? ''
}
