// An agent the user added by configuration (agents/<id>.json) that speaks ACP: its turns run through the
// same keeper and engine as Claude's and Codex's ACP turns (acp-turns.ts), shaped by its definition and by
// what the agent says about itself (acp-discovery.ts). Also the connection test.

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { modeConfig, modeFor, pickMode, withHistory, type AgentDefinition, type Discovered } from '../domain/agent-registry.ts'
import type { Mode } from '../domain/chat.ts'
import type { TurnRequest, TurnResult } from '../ports.ts'
import { withControlPlane, type AcpMcpServer } from '../domain/agent-mcp.ts'
import { discoveredFrom } from './acp-discovery.ts'
import { blockHash, initializeParams, negotiate, steeringFor, type SteeringProtocol } from '../domain/steering.ts'
import { AcpTurns, modeNotice, type AcpAgent, type AcpTool, type AcpTurnsOptions } from './acp-turns.ts'
import { leanHookOf, type LeanToolsHook } from '../domain/lean-runtimes.ts'
import { allowsBuiltin, allowsServer, BUILTIN_STEPS, type RoleToolSet } from '../domain/role-tools.ts'
import { leanStart } from './lean-runtime-env.ts'

/** A registry agent's kept sessions are marked with this when the agent can't reopen them: the hub tells the next turn the conversation instead. */
export const NO_SESSION = 'limeade-nosession-'

/**
 * A registry agent's turn handles (and folders) start with this: short, whatever the id's length, because the
 * keeper's socket lives in the folder and a Unix socket's path can't pass ~104 characters.
 */
export const registryHandlePrefix = (id: string) => `r${createHash('sha256').update(id).digest('hex').slice(0, 6)}-`

export interface RegistryAcpOptions extends Omit<AcpTurnsOptions, 'adapter'> {
  def: AgentDefinition
  /** The command's absolute path. */
  bin: string
  /** The definition's env with references filled in. */
  agentEnv: () => Record<string, string>
  /** Where it should work when the definition gives a fixed folder (already expanded). */
  fixedCwd?: string
  discovered: () => Discovered | null
  remember: (d: Discovered) => void
  /** A persona's instructions (the Assistant's), for a turn that runs as one. */
  persona?: (id: string) => Promise<string | null>
  /** The MCP servers picked for it (keys as references) and the keys they use; an error stops the turn. */
  mcp?: () => Promise<{ servers: AcpMcpServer[]; env: Record<string, string> } | { error: string }>
  /** An experiment run: the agent started inside the OS sandbox with only this environment (acp-sandbox.ts). */
  sandboxed?: { bin: string; args: string[]; env: Record<string, string> }
  /** Folder for the files a lean-tools hook needs (Gemini's policy files, lean-runtime-env.ts). */
  leanDir?: string
}

/** A tool call as the app's step: ACP's kind says what it is, the title says the rest. */
export function genericTool(call: any): AcpTool | null {
  const raw = call?.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}
  const title = typeof call?.title === 'string' ? call.title : ''
  const where = typeof call?.locations?.[0]?.path === 'string' ? call.locations[0].path : undefined
  switch (call?.kind) {
    case 'think':
      return null
    case 'execute':
      return { name: 'Bash', input: { command: typeof raw.command === 'string' ? raw.command : title } }
    case 'read':
      return { name: 'Read', input: { file_path: where ?? title } }
    case 'edit':
    case 'delete':
    case 'move':
      return { name: 'Edit', input: { file_path: where ?? title } }
    case 'search':
      return { name: 'Grep', input: { pattern: typeof raw.query === 'string' ? raw.query : title } }
    case 'fetch':
      return typeof raw.url === 'string' ? { name: 'WebFetch', input: { url: raw.url } } : { name: 'WebSearch', input: { query: title } }
    default:
      return { name: title || 'Tool', input: Object.keys(raw).length ? raw : title ? { description: title } : {} }
  }
}

/** What a turn runs with on its role's tools: the set, the agent's switch for it, and the mode Limeade answers for. */
interface TurnTools {
  set: RoleToolSet
  hook: LeanToolsHook | null
  /** No switch: the agent runs in its asking mode and Limeade answers in-set calls as this mode would. */
  answersFor: Mode | null
}

/** Files and folders: inside the turn's folder (what Accept edits lets through without asking). */
const inside = (path: unknown, cwd: string) => typeof path === 'string' && (path === cwd || path.startsWith(cwd.endsWith('/') ? cwd : `${cwd}/`))

/**
 * A permission request against the role's tools: a built-in outside them refused; in-set calls approved
 * when the agent only asked because Limeade runs it in its asking mode (answersFor) and that mode wouldn't.
 */
export function permitFor(t: TurnTools | undefined, call: any, cwd: string): { verdict: 'allow' | 'refuse'; why?: string } | null {
  if (!t) return null
  const name = genericTool(call)?.name ?? ''
  if (BUILTIN_STEPS.has(name) && !allowsBuiltin(t.set, name)) return { verdict: 'refuse', why: `${name} isn't one of this role's tools` }
  if (t.answersFor === 'auto') return { verdict: 'allow' }
  const edits = ['Edit', 'Write', 'Read', 'Grep', 'Glob'].includes(name)
  if (t.answersFor === 'acceptEdits' && edits && (call?.locations ?? []).every((l: any) => inside(l?.path, cwd))) return { verdict: 'allow' }
  return null
}

const cantKeepSessions = (d: Discovered | null) => !!d && !d.agentCapabilities?.sessionCapabilities?.resume && !d.agentCapabilities?.loadSession

function registryAgent(o: RegistryAcpOptions): AcpAgent {
  const { def } = o
  const steering = steeringFor(def)
  const tools = new WeakMap<TurnRequest, TurnTools>()
  return {
    name: def.name,
    handlePrefix: registryHandlePrefix(def.id),
    steering: steering !== null,
    steerProtocol: steering !== null,
    steeringResult: (r) => {
      // Advisory, latest wins: each turn's own negotiation is what decides for that turn.
      const d = o.discovered()
      if (!steering || !d) return
      o.remember({ ...d, steering: { state: r.state, ...(r.detail ? { detail: String(r.detail) } : {}), hash: blockHash(steering), at: new Date().toISOString() } })
    },
    steerHeld: (h) => {
      const d = o.discovered() ?? { at: new Date().toISOString() }
      const held = (d.steeringHeld ?? []).filter((x) => x.messageId !== h.messageId)
      o.remember({ ...d, steeringHeld: [...held, { ...h, at: new Date().toISOString() }] })
    },
    steerReconciled: (messageId) => {
      const d = o.discovered()
      if (!d?.steeringHeld?.some((x) => x.messageId === messageId)) return
      const held = d.steeringHeld.filter((x) => x.messageId !== messageId)
      const { steeringHeld: _gone, ...rest } = d
      o.remember(held.length ? { ...rest, steeringHeld: held } : rest)
    },
    strictChoices: true,
    turn: async (req) => {
      const instructions = (req as TurnRequest & { instructions?: string }).instructions
      const d = o.discovered()
      // The role's tools (domain/role-tools.ts): trimmed by the agent's own switch (its lean-tools hook), or,
      // with none, enforced by running it in its asking mode and answering for the picked one (permitFor).
      // Not in an experiment's sandbox, which has its own setup.
      const set = o.sandboxed ? undefined : req.toolSet
      const hook = set ? leanHookOf(def, d) : null
      const answersFor = set && !hook && (req.mode === 'auto' || req.mode === 'acceptEdits') && modeFor(def, 'ask') ? req.mode : null
      if (set) tools.set(req, { set, hook, answersFor })
      const mode: Mode = answersFor ? 'ask' : req.mode
      // Every option any mode sets, at this mode's values: nothing from an earlier mode stays in the session.
      const settings = modeConfig(def, mode)
      if ('error' in settings) throw new Error(settings.error)
      // What its agent held in this session when it last stopped unexpectedly: checked on this connection.
      const held = steering && req.sessionId ? (d?.steeringHeld ?? []).filter((h) => h.sessionId === req.sessionId).map((h) => ({ id: h.messageId, agentInput: h.agentInput })) : []
      const mcp = (await o.mcp?.()) ?? { servers: [], env: {} }
      if ('error' in mcp) throw new Error(mcp.error)
      const env = { ...mcp.env, ...o.agentEnv() }
      const lean = set && hook && o.leanDir ? leanStart({ hook, set, id: def.id, env: { ...process.env, ...o.env, ...env }, dir: o.leanDir }) : null
      // Limeade's servers for it (the picked ones) cut to the role's; its own control plane always stays.
      const servers = set ? mcp.servers.filter((s) => allowsServer(set, s.name)) : mcp.servers
      return {
        env: { ...env, ...lean?.env },
        ...(lean?.args.length ? { args: lean.args } : {}),
        spec: {
          session: {
            cwd: o.fixedCwd ?? req.cwd ?? o.cwd,
            mcpServers: withControlPlane(servers, req.controlPlane),
            ...(def.instructions === 'session' && instructions ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: instructions }] } } : {}),
            ...(def.sessionMeta ? { _meta: def.sessionMeta } : {}),
          },
          modeId: modeFor(def, mode) ?? '',
          ...(def.config?.length ? { config: def.config } : {}),
          generic: {
            appMode: mode,
            name: def.name,
            ...(settings.config.length ? { modeConfig: settings.config } : {}),
            ...(req.model && req.model !== 'default' ? { model: req.model } : {}),
            ...(def.effortConfig ? { effort: { configId: def.effortConfig, value: req.effort } } : {}),
            ...(steering ? { steering } : {}),
            ...(held.length ? { held } : {}),
          },
        },
        inlinePhotos: def.capabilities?.images !== false && !!d?.agentCapabilities?.promptCapabilities?.image,
      }
    },
    tool: genericTool,
    permit: (call, req) => permitFor(tools.get(req), call, o.fixedCwd ?? req.cwd ?? o.cwd),
    discovered: (info) => {
      const was = o.discovered()
      o.remember({ ...info, at: new Date().toISOString(), ...(was?.steering ? { steering: was.steering } : {}), ...(was?.steeringHeld ? { steeringHeld: was.steeringHeld } : {}) })
    },
    failure: (e) => {
      if (e.stage === 'mode' && Array.isArray(e.modes)) {
        const r = pickMode(def, (e.mode ?? 'ask') as Mode, e.modes)
        if ('error' in r) return r.error
      }
      if (e.stage === 'mcp') return e.error?.startsWith(def.name) ? e.error : `${def.name} can't start with its MCP servers: ${e.error}`
      const lost = e.stage === 'resume' && (e.code === -32002 || /not found|no conversation/i.test(e.error ?? ''))
      if ((e.stage === 'new' || e.stage === 'resume') && def.mcpServers?.length && !lost) {
        return `${def.name} couldn't open a session with its MCP servers (${def.mcpServers.join(', ')}): ${e.error}. Check them in its MCP servers (Settings › Runtimes)`
      }
      if (e.stage === 'model') return `${def.name} couldn't switch model (${e.error})`
      if (e.stage === 'exit' && /ENOENT/.test(e.error ?? '')) return `${def.name}'s command (${def.command}) isn't installed`
      return undefined
    },
  }
}

/** Turns for one registry ACP agent. */
export class RegistryAcp extends AcpTurns {
  private r: RegistryAcpOptions
  constructor(o: RegistryAcpOptions) {
    super({
      ...o,
      adapter: o.sandboxed ? { bin: o.sandboxed.bin, args: o.sandboxed.args } : { bin: o.bin, args: o.def.args ?? [] },
      ...(o.sandboxed ? { bareEnv: o.sandboxed.env, keys: undefined, addDirs: [] } : {}),
    }, registryAgent(o))
    this.r = o
  }

  override async run(req: TurnRequest): Promise<TurnResult> {
    const { def } = this.r
    // A session it can't reopen: start a new one, told the recent conversation.
    let r = req
    if (req.sessionId && (req.sessionId.startsWith(NO_SESSION) || cantKeepSessions(this.r.discovered()))) {
      r = { ...req, sessionId: null, prompt: withHistory(req.history, req.prompt, def.name) }
    }
    const persona = req.agent ? ((await this.r.persona?.(req.agent)) ?? null) : null
    if (req.agent && !persona) return { text: '', sessionId: req.sessionId, error: `There's no ${req.agent} role on this box for ${def.name}: add it on the Roles page` }
    const instructions = [persona?.trim(), req.appendSystemPrompt?.trim()].filter(Boolean).join('\n\n')
    if (instructions && def.instructions === 'none') {
      return { text: '', sessionId: req.sessionId, error: `${def.name} takes no instructions (its definition says "instructions": "none"), so it can't run as the Assistant or a worker` }
    }
    // Instructions go with the first message of each session, unless the agent takes them as the session's.
    if (instructions && !r.sessionId && (def.instructions ?? 'prompt') === 'prompt') r = { ...r, prompt: `${instructions}\n\n---\n\n${r.prompt}` }
    const result = await super.run({ ...r, ...(instructions ? { instructions } : {}) } as TurnRequest)
    if (result.sessionId && !result.sessionLost && cantKeepSessions(this.r.discovered())) return { ...result, sessionId: NO_SESSION + randomUUID() }
    return result
  }
}

// ---------- connection test ----------

export interface ProbeStep {
  step: 'config' | 'start' | 'initialize' | 'session' | 'steering' | 'prompt'
  ok: boolean
  detail: string
  ms: number
}

/**
 * Starts the agent, asks what it can do (initialize, session/new in a throwaway folder) and stops it. With
 * `prompt`, it also asks for a one-word reply (that spends a little). Permission requests are refused.
 */
export async function probeAcp(o: {
  bin: string; args: readonly string[]; env: NodeJS.ProcessEnv; dir: string; timeoutMs?: number; prompt?: boolean; sessionMeta?: unknown
  /** Its steering protocol: negotiated (initialize conditions, then its opt-in) on the test's session. */
  steering?: SteeringProtocol | null
}): Promise<{ ok: boolean; steps: ProbeStep[]; discovered: Discovered | null; opened?: any }> {
  const steps: ProbeStep[] = []
  let discovered: Discovered | null = null
  // session/new's own answer, for callers that read more of it than `discovered` keeps.
  let session: any = null
  const cwd = join(o.dir, `probe-${randomUUID()}`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  let t = Date.now()
  const step = (s: ProbeStep['step'], ok: boolean, detail: string) => {
    steps.push({ step: s, ok, detail, ms: Date.now() - t })
    t = Date.now()
  }
  const child = spawn(o.bin, [...o.args], { cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  let stderr = ''
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)))
  child.stdin.on('error', () => {})
  const waiting = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>()
  let gone: Error | null = null
  let text = ''
  const fail = (e: Error) => {
    gone ??= e
    for (const w of waiting.values()) w.reject(e)
    waiting.clear()
  }
  child.on('error', (e) => fail(e))
  child.on('exit', (code, signal) => fail(new Error(lastLine(stderr) || `it exited (${code ?? signal})`)))
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (typeof msg?.id === 'number' && !msg.method) {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (msg.error) w?.reject(new Error(String(msg.error.data?.details ?? msg.error.message ?? 'error')))
      else w?.resolve(msg.result)
    } else if (msg?.method === 'session/update') {
      const u = msg.params?.update
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && !modeNotice(u)) text += u.content.text
    } else if (msg?.method && 'id' in msg) {
      // Never grant anything in a test.
      const reply = msg.method === 'session/request_permission' ? { result: { outcome: { outcome: 'cancelled' } } } : { error: { code: -32601, message: 'Not supported' } }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply }) + '\n')
    }
  })
  let nextId = 0
  const request = (method: string, params: unknown, ms: number) => new Promise<any>((resolve, reject) => {
    if (gone) return reject(gone)
    const id = ++nextId
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error(`no answer to ${method} in ${Math.round(ms / 1000)} s`))
    }, ms)
    waiting.set(id, { resolve: (r) => (clearTimeout(timer), resolve(r)), reject: (e) => (clearTimeout(timer), reject(e)) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const limit = o.timeoutMs ?? 30_000
  try {
    await new Promise((r) => setTimeout(r, 50))
    if (gone) throw gone
    step('start', true, `started ${o.bin}`)
    let init: any
    try {
      init = await request('initialize', initializeParams(o.steering, { fs: { readTextFile: false, writeTextFile: false }, terminal: false }), limit)
    } catch (e) {
      step('initialize', false, `it didn't answer ACP's initialize: ${(e as Error).message}. Is this the command that starts its ACP mode (often a flag like --acp)?`)
      throw null
    }
    const who = init?.agentInfo?.name ? `${init.agentInfo.name}${init.agentInfo.version ? ` ${init.agentInfo.version}` : ''}, ` : ''
    step('initialize', true, `${who}ACP version ${init?.protocolVersion ?? '?'}`)
    let opened: any
    try {
      opened = await request('session/new', { cwd, mcpServers: [], ...(o.sessionMeta ? { _meta: o.sessionMeta } : {}) }, limit)
    } catch (e) {
      const m = (e as Error).message
      step('session', false, /auth/i.test(m) ? `it needs signing in first: ${m}` : `couldn't open a session: ${m}`)
      throw null
    }
    session = opened
    discovered = { ...discoveredFrom(init, opened), at: new Date().toISOString() }
    const settings = discovered.configOptions?.length ? `; its settings: ${discovered.configOptions.map((c) => c.id).join(', ')}` : ''
    step('session', true, `opened a session${discovered.modes?.length ? `; its modes: ${discovered.modes.join(', ')}` : '; no modes'}${settings}`)
    if (o.steering) {
      // The same negotiation a turn's keeper runs (domain/steering.ts).
      const { connection: _c, ...r } = await negotiate(o.steering, init, String(opened?.sessionId ?? ''), (m, p) => request(m, p, limit))
      discovered.steering = { ...r, hash: blockHash(o.steering), at: new Date().toISOString() }
      const words = r.state === 'negotiated' ? `negotiated (${o.steering.request.method})`
        : r.state === 'unsupported' ? `the agent doesn't offer it: ${r.detail}. Messages sent mid-turn will wait for the next turn`
        : `negotiation failed: ${r.detail}. Messages sent mid-turn will wait for the next turn`
      step('steering', r.state === 'negotiated', words)
    }
    if (o.prompt) {
      try {
        const r = await request('session/prompt', { sessionId: opened.sessionId, prompt: [{ type: 'text', text: 'Reply with the word ok.' }] }, Math.max(limit, 60_000))
        step('prompt', true, `it replied (${r?.stopReason ?? 'end_turn'}): ${text.trim().slice(0, 200) || '(no text)'}`)
      } catch (e) {
        step('prompt', false, `the test message failed: ${(e as Error).message}`)
        throw null
      }
    }
  } catch (e) {
    if (e) step(steps.length ? 'initialize' : 'start', false, `couldn't start it: ${(e as Error).message}`)
  } finally {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM')
    } catch {}
    setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, 3_000).unref()
    rmSync(cwd, { recursive: true, force: true })
  }
  return { ok: steps.every((s) => s.ok), steps, discovered, ...(session ? { opened: session } : {}) }
}

function lastLine(s: string): string {
  return s.trim().split('\n').at(-1)?.slice(0, 300) ?? ''
}
