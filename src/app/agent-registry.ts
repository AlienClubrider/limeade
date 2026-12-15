// The agent registry (issue #20): the built-in agents (Claude Code, Codex) and every agent the user added by
// configuration, with what each can do, checks with errors that say how to fix them, a connection test, and
// the engine each one's turns run on. Settings and `limeade agents` (the Assistant's way in) both use this.

import {
  APP_MODES, acpCapabilities, builtInCapabilities, checkDefinition, configProblem, definedModels, modeConfig, modeFor, envRef, hasErrors, pluginCapabilities, registryModelId,
  invalidSteering, steeringStatus, type AgentDefinition, type Capabilities, type ConfigOption, type Discovered, type Problem,
} from '../domain/agent-registry.ts'
import type { TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { HubError } from './conversations.ts'
import type { AgentMcp, AgentMcpView } from './agent-mcp.ts'
import type { AcpMcpServer } from '../domain/agent-mcp.ts'
import { agentSandboxProblem, type AgentSandboxSpec } from '../domain/acp-sandbox.ts'
import { steeringFor, type SteeringProtocol } from '../domain/steering.ts'
import type { SteeringStatus } from '../domain/agent-registry.ts'

export interface AgentEntry {
  id: string
  name: string
  builtIn: boolean
  enabled: boolean
  transport: 'builtin' | 'acp' | 'adapter'
  definition: AgentDefinition | null
  file: string | null
  problems: Problem[]
  usable: boolean
  capabilities: Capabilities
  discoveredAt: string | null
  modes: string[] | null
  models: { id: string; label: string }[] | null
  /** The session settings it offers (approval, access…) and their values, when discovered. */
  configOptions: ConfigOption[] | null
  /** Why its last connection test failed, until a test passes (kept while Limeade runs). */
  testFailed: string | null
  /** Messages mid-turn (issue #26): off, configured, negotiated, unsupported or failed, and why. Null for built-ins. */
  steering: SteeringStatus | null
}

export interface PluginEntry {
  name: string
  file: string
  ok: boolean
  error?: string
  usedBy: string[]
}

export interface TestResult {
  ok: boolean
  steps: { step: 'config' | 'start' | 'initialize' | 'session' | 'steering' | 'prompt'; ok: boolean; detail: string; ms: number }[]
  entry: AgentEntry
}

/** Definitions on disk. */
export interface DefinitionStore {
  list(): { stem: string; file: string; raw: unknown; parseError?: string; mtimeMs: number }[]
  has(id: string): boolean
  write(def: AgentDefinition): void
  remove(id: string): Promise<void>
}

export interface DiscoveryStore {
  get(id: string): Discovered | null
  set(id: string, d: Discovered): void
}

export interface PluginHost {
  names(): string[]
  load(name: string): Promise<{ name: string; file: string; plugin?: Plugin; error?: string }>
}

export interface Plugin {
  name?: string
  capabilities?: Record<string, boolean>
  create(def: AgentDefinition, ctx: PluginContext): TurnEngine | Promise<TurnEngine>
  test?(def: AgentDefinition, ctx: PluginContext): Promise<{ ok: boolean; detail?: string }>
}

export interface PluginContext {
  env: Record<string, string>
  dir: string
  turnTimeoutMs: number
  log(line: string): void
}

export interface RegistryDeps {
  files: DefinitionStore
  discovery: DiscoveryStore
  plugins: PluginHost
  /** A command's absolute path, or null when it isn't installed. */
  which(command: string): string | null
  /** A ${NAME} reference's value: Limeade's keys, limeade.env or the hub's environment. */
  envValue(name: string): string | undefined
  /** A fixed cwd from a definition, expanded; null when it's outside home or missing. */
  folder(path: string): string | null
  /** A plugin's turns with the tool-call guard around them (they get the role's tools as req.toolSet). */
  guardPlugin?: (engine: TurnEngine) => TurnEngine
  /** Turns for an ACP definition. */
  acp(o: {
    def: AgentDefinition; bin: string; env: () => Record<string, string>; fixedCwd?: string; discovered: () => Discovered | null; remember: (d: Discovered) => void
    mcp: () => Promise<{ servers: AcpMcpServer[]; env: Record<string, string> } | { error: string }>
    /** An experiment run: started inside the OS sandbox with only this environment, no MCP servers or keys. */
    sandboxed?: { bin: string; args: string[]; env: Record<string, string> }
  }): TurnEngine
  /** The connection test for an ACP definition. */
  probe(o: { bin: string; args: readonly string[]; env: Record<string, string>; prompt: boolean; sessionMeta?: unknown; steering?: SteeringProtocol | null }): Promise<{ ok: boolean; steps: TestResult['steps']; discovered: Discovered | null }>
  /** A private folder for a plugin agent. */
  pluginDir(id: string): string
  turnTimeoutMs: number
  /** The built-in agents as the hub knows them now. */
  builtIns(): Promise<{ id: string; name: string; installed: boolean }[]>
  /** MCP servers from Limeade's list for added agents (issue #23). Absent: agents get none. */
  mcp?: AgentMcp
  log?(line: string): void
}

/** Marks a chat as on a plugin agent that keeps no sessions (so the next turn isn't taken for a handover). */
export const PLUGIN_NO_SESSION = 'limeade-plugin-nosession'

/**
 * A plugin's engine as the chat sees it: a turn without a session still counts as this agent's, so the next
 * turn gets the conversation as history (req.history), not as a handover from another agent.
 */
function keepsItsTurn(engine: TurnEngine): TurnEngine {
  const inward = (req: TurnRequest): TurnRequest => (req.sessionId === PLUGIN_NO_SESSION ? { ...req, sessionId: null } : req)
  const outward = (r: TurnResult): TurnResult => (r.sessionId ? r : { ...r, sessionId: PLUGIN_NO_SESSION })
  return {
    run: async (req) => outward(await engine.run(inward(req))),
    ...(engine.reattach ? { reattach: async (handle: string, req: TurnRequest) => { const r = await engine.reattach!(handle, inward(req)); return r && outward(r) } } : {}),
  }
}

interface Loaded {
  stem: string
  file: string
  def: AgentDefinition | null
  problems: Problem[]
  mtimeMs: number
}

export class AgentRegistry {
  private d: RegistryDeps
  private engines = new Map<string, { key: string; engine: Promise<TurnEngine> }>()
  /** Each added agent's last failed test, by id: what failed. A passing test clears it. */
  private failedTests = new Map<string, string>()
  constructor(d: RegistryDeps) {
    this.d = d
  }

  /** Checks a definition without writing it. */
  validate(raw: unknown, file?: string): Problem[] {
    const problems = checkDefinition(raw, {
      ...(file !== undefined ? { file } : {}),
      commandFound: (c) => this.d.which(c) !== null,
      envHas: (n) => this.d.envValue(n) !== undefined,
    })
    const r = raw as Partial<AgentDefinition> | null
    if (r && r.transport === 'adapter' && typeof r.adapter === 'string' && !this.d.plugins.names().includes(r.adapter)) {
      problems.push({ path: 'adapter', level: 'warning', message: `there's no plugin '${r.adapter}' yet: put it in agent-adapters/${r.adapter}/index.mjs` })
    }
    if (r && typeof r.cwd === 'string' && r.cwd !== 'chat' && (r.cwd.startsWith('/') || r.cwd.startsWith('~/')) && !this.d.folder(r.cwd)) {
      problems.push({ path: 'cwd', level: 'error', message: `'${r.cwd}' isn't a folder inside your home folder` })
    }
    return problems
  }

  private loaded(): Loaded[] {
    return this.d.files.list().map((f) => {
      if (f.parseError) return { stem: f.stem, file: f.file, def: null, problems: [{ path: '', message: f.parseError, level: 'error' as const }], mtimeMs: f.mtimeMs }
      const problems = this.validate(f.raw, f.stem)
      return { stem: f.stem, file: f.file, def: hasErrors(problems) ? null : (f.raw as AgentDefinition), problems, mtimeMs: f.mtimeMs, raw: f.raw }
    })
  }

  private async entryOf(l: Loaded & { raw?: unknown }): Promise<AgentEntry> {
    const def = l.def
    const raw = (def ?? (l as { raw?: unknown }).raw ?? null) as Partial<AgentDefinition> | null
    const id = typeof raw?.id === 'string' ? raw.id : l.stem
    const enabled = raw?.enabled !== false
    const d = def ? this.d.discovery.get(def.id) : null
    let capabilities: Capabilities
    let ready = !!def && enabled
    const problems = [...l.problems]
    if (def?.transport === 'adapter') {
      const p = await this.d.plugins.load(def.adapter!)
      if (p.error) {
        problems.push({ path: 'adapter', level: 'error', message: `plugin '${def.adapter}': ${p.error}` })
        ready = false
      }
      capabilities = pluginCapabilities(p.plugin?.capabilities, def)
    } else if (def) {
      capabilities = acpCapabilities(def, d)
      if (d && !hasErrors(l.problems)) problems.push(...againstAgent(def, d))
      if (this.d.mcp) problems.push(...(await this.d.mcp.warnings(def, d)))
      if (!this.d.which(def.command!)) ready = false
    } else {
      capabilities = acpCapabilities({ id, name: id, transport: 'acp' }, null)
      const bad = invalidSteering(raw, l.problems)
      if (bad) capabilities = { ...capabilities, steering: { supported: false, source: 'config', note: `Set up, but the block can't be used: ${bad.detail}. Messages sent mid-turn wait for the next turn` } }
    }
    return {
      id,
      name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
      builtIn: false,
      enabled,
      transport: raw?.transport === 'adapter' ? 'adapter' : 'acp',
      definition: (raw as AgentDefinition) ?? null,
      file: l.file,
      problems,
      usable: ready && !hasErrors(problems),
      capabilities,
      discoveredAt: d?.at ?? null,
      modes: d?.modes ?? null,
      models: d?.models ?? null,
      configOptions: d?.configOptions ?? null,
      testFailed: this.failedTests.get(id) ?? null,
      steering: def ? steeringStatus(def, d) : invalidSteering(raw, l.problems),
    }
  }

  async list(): Promise<AgentEntry[]> {
    const builtIns = (await this.d.builtIns()).map((b): AgentEntry => ({
      id: b.id, name: b.name, builtIn: true, enabled: true, transport: 'builtin', definition: null, file: null, problems: [],
      usable: b.installed, capabilities: builtInCapabilities(), discoveredAt: null, modes: null, models: null, configOptions: null, testFailed: null, steering: null,
    }))
    return [...builtIns, ...(await Promise.all(this.loaded().map((l) => this.entryOf(l))))]
  }

  async get(id: string): Promise<AgentEntry> {
    const e = (await this.list()).find((a) => a.id === id)
    if (!e) throw new HubError(404, `There's no agent '${id}'`)
    return e
  }

  async plugins(): Promise<PluginEntry[]> {
    const defs = this.loaded()
    return Promise.all(this.d.plugins.names().map(async (name) => {
      const p = await this.d.plugins.load(name)
      return {
        name, file: p.file, ok: !p.error, ...(p.error ? { error: p.error } : {}),
        usedBy: defs.filter((l) => (l.def ?? ({} as any)).adapter === name).map((l) => l.stem),
      }
    }))
  }

  private builtInIds = async () => (await this.d.builtIns()).map((b) => b.id)

  private async refuseBuiltIn(id: string, what: string) {
    if ((await this.builtInIds()).includes(id)) throw new HubError(403, `${id} is built into Limeade: it can't be ${what} here (set it up under Settings › Agents)`)
  }

  private checked(raw: unknown, id?: string): AgentDefinition {
    const problems = this.validate(raw, id)
    if (hasErrors(problems)) throw Object.assign(new HubError(400, `The definition has problems: ${problems.filter((p) => p.level === 'error').map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)).join('; ')}`), { problems })
    return raw as AgentDefinition
  }

  async create(raw: unknown): Promise<AgentEntry> {
    const id = (raw as { id?: unknown } | null)?.id
    if (typeof id === 'string') await this.refuseBuiltIn(id, 'added again')
    const def = this.checked(raw)
    if (this.d.files.has(def.id)) throw new HubError(409, `There's already an agent '${def.id}': change that one, or pick another id`)
    this.d.files.write(def)
    return this.get(def.id)
  }

  async replace(id: string, raw: unknown): Promise<AgentEntry> {
    await this.refuseBuiltIn(id, 'changed')
    if (!this.d.files.has(id)) throw new HubError(404, `There's no agent '${id}'`)
    const def = this.checked(raw, id)
    this.d.files.write(def)
    this.engines.delete(id)
    this.failedTests.delete(id) // a changed definition hasn't been tested yet
    return this.get(id)
  }

  async setEnabled(id: string, enabled: unknown): Promise<AgentEntry> {
    await this.refuseBuiltIn(id, 'turned off')
    if (typeof enabled !== 'boolean') throw new HubError(400, 'enabled is true or false')
    const l = this.loaded().find((x) => x.stem === id)
    if (!l) throw new HubError(404, `There's no agent '${id}'`)
    if (!l.def) throw new HubError(400, `Fix ${id}'s definition first: ${l.problems.filter((p) => p.level === 'error').map((p) => p.message).join('; ')}`)
    const { enabled: _, ...rest } = l.def
    this.d.files.write(enabled ? rest : { ...rest, enabled: false })
    return this.get(id)
  }

  async remove(id: string): Promise<void> {
    await this.refuseBuiltIn(id, 'removed')
    if (!this.d.files.has(id)) throw new HubError(404, `There's no agent '${id}'`)
    await this.d.files.remove(id)
    this.engines.delete(id)
    this.failedTests.delete(id)
  }

  /** The env a definition's agent starts with: its own entries, references filled in. Missing ones are left out. */
  private agentEnv(def: AgentDefinition): { env: Record<string, string>; missing: string[] } {
    const env: Record<string, string> = {}
    const missing: string[] = []
    for (const [k, v] of Object.entries(def.env ?? {})) {
      const ref = envRef(v)
      if (!ref) env[k] = v
      else {
        const val = this.d.envValue(ref)
        if (val === undefined) missing.push(ref)
        else env[k] = val
      }
    }
    return { env, missing }
  }

  async test(id: string, o: { prompt?: unknown } = {}): Promise<TestResult> {
    const r = await this.runTest(id, o)
    if (r.entry.builtIn) return r
    const failed = r.steps.find((s) => !s.ok)
    if (r.ok) this.failedTests.delete(id)
    else this.failedTests.set(id, failed?.detail || 'the test failed')
    return { ...r, entry: await this.get(id) }
  }

  private async runTest(id: string, o: { prompt?: unknown }): Promise<TestResult> {
    const builtIns = await this.d.builtIns()
    const b = builtIns.find((x) => x.id === id)
    if (b) {
      return {
        ok: b.installed,
        steps: [{ step: 'config', ok: b.installed, detail: b.installed ? `${b.name} is built in; its sign-in is checked under Settings › Agents` : `${b.name} isn't installed: set it up under Settings › Agents`, ms: 0 }],
        entry: await this.get(id),
      }
    }
    const l = this.loaded().find((x) => x.stem === id)
    if (!l) throw new HubError(404, `There's no agent '${id}'`)
    const fail = async (detail: string): Promise<TestResult> => ({ ok: false, steps: [{ step: 'config', ok: false, detail, ms: 0 }], entry: await this.get(id) })
    if (!l.def) return fail(`The definition has problems: ${l.problems.filter((p) => p.level === 'error').map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)).join('; ')}`)
    const def = l.def
    const { env, missing } = this.agentEnv(def)
    if (missing.length) return fail(`${missing.map((m) => `\${${m}}`).join(', ')} isn't set: save it in Limeade's keys (Settings) or limeade.env, then test again`)
    if (def.transport === 'adapter') {
      const p = await this.d.plugins.load(def.adapter!)
      if (!p.plugin) return fail(`plugin '${def.adapter}': ${p.error}`)
      const started = Date.now()
      let r: { ok: boolean; detail?: string }
      try {
        r = p.plugin.test ? await p.plugin.test(def, this.ctx(def, env)) : { ok: true, detail: 'loaded; the plugin has no test of its own' }
      } catch (err) {
        r = { ok: false, detail: (err as Error).message }
      }
      return { ok: r.ok, steps: [{ step: 'start', ok: r.ok, detail: r.detail ?? (r.ok ? 'ok' : 'failed'), ms: Date.now() - started }], entry: await this.get(id) }
    }
    const bin = this.d.which(def.command!)
    if (!bin) return fail(`'${def.command}' isn't installed or isn't on Limeade's PATH: install it, or give its full path in command`)
    const r = await this.d.probe({ bin, args: def.args ?? [], env, prompt: o.prompt === true, ...(def.sessionMeta ? { sessionMeta: def.sessionMeta } : {}), steering: steeringFor(def) })
    if (r.discovered) {
      // Messages its agent held stay listed until a turn's connection checks them: a test can't.
      const held = this.d.discovery.get(def.id)?.steeringHeld
      this.d.discovery.set(def.id, { ...r.discovered, ...(held?.length ? { steeringHeld: held } : {}) })
    }
    return { ok: r.ok, steps: [{ step: 'config', ok: true, detail: 'the definition checks out', ms: 0 }, ...r.steps], entry: await this.get(id) }
  }

  private ctx(def: AgentDefinition, env: Record<string, string>): PluginContext {
    return { env: { ...(process.env as Record<string, string>), ...env }, dir: this.d.pluginDir(def.id), turnTimeoutMs: this.d.turnTimeoutMs, log: (line) => this.d.log?.(`agent ${def.id}: ${line}`) }
  }

  /** A usable registry agent's definition, or null. */
  private usableDef(id: string): Loaded | null {
    const l = this.loaded().find((x) => x.stem === id)
    if (!l?.def || l.def.enabled === false) return null
    if (l.def.transport === 'acp' && !this.d.which(l.def.command!)) return null
    return l
  }

  /** Whether chats can run on it now (enabled, no errors, installed). */
  async usable(id: string): Promise<boolean> {
    const l = this.usableDef(id)
    if (!l) return false
    if (l.def!.transport === 'adapter') return !(await this.d.plugins.load(l.def!.adapter!)).error
    return true
  }

  /** The engine an agent's turns run on; rebuilt when its definition changes. Null when it can't run. */
  async engine(id: string): Promise<TurnEngine | null> {
    const l = this.usableDef(id)
    if (!l) return null
    const def = l.def!
    const key = `${l.mtimeMs}:${JSON.stringify(def)}`
    const had = this.engines.get(id)
    if (had?.key === key) return had.engine.catch(() => null)
    const make = async (): Promise<TurnEngine> => {
      const env = () => this.agentEnv(def).env
      if (def.transport === 'adapter') {
        const p = await this.d.plugins.load(def.adapter!)
        if (!p.plugin) throw new Error(p.error)
        const made = await p.plugin.create(def, this.ctx(def, env()))
        return keepsItsTurn(this.d.guardPlugin ? this.d.guardPlugin(made) : made)
      }
      const fixedCwd = def.cwd && def.cwd !== 'chat' ? this.d.folder(def.cwd) ?? undefined : undefined
      return this.d.acp({
        def, bin: this.d.which(def.command!)!, env, ...(fixedCwd ? { fixedCwd } : {}),
        discovered: () => this.d.discovery.get(def.id),
        remember: (d) => this.d.discovery.set(def.id, d),
        mcp: async () => (this.d.mcp ? this.d.mcp.forTurn(def, this.d.discovery.get(def.id)) : { servers: [], env: {} }),
      })
    }
    const engine = make()
    this.engines.set(id, { key, engine })
    return engine.catch((err) => {
      this.d.log?.(`agent ${id}: ${(err as Error).message}`)
      return null
    })
  }

  /** Model groups for the picker: one per enabled agent (offline when it can't run now). */
  async groups(): Promise<{ title: string; engine: 'agent'; agent: string; online: boolean; models: { id: string; label: string; hint: string; efforts: boolean; window?: number }[] }[]> {
    const out = []
    for (const l of this.loaded()) {
      if (!l.def || l.def.enabled === false) continue
      const online = await this.usable(l.def.id)
      out.push({
        title: online ? l.def.name : `${l.def.name} · not installed`,
        engine: 'agent' as const,
        agent: l.def.id,
        online,
        models: definedModels(l.def).map((m) => ({ id: registryModelId(l.def!.id, m.id), label: m.label, hint: m.hint, efforts: !!l.def!.effortConfig, ...(m.window ? { window: m.window } : {}) })),
      })
    }
    return out
  }

  /** The picker's agent list entries for registry agents. */
  async pickerAgents(): Promise<Record<string, { installed: boolean; signedIn: boolean; name: string; custom: true }>> {
    const out: Record<string, { installed: boolean; signedIn: boolean; name: string; custom: true }> = {}
    for (const l of this.loaded()) {
      if (!l.def || l.def.enabled === false) continue
      out[l.def.id] = { installed: await this.usable(l.def.id), signedIn: true, name: l.def.name, custom: true }
    }
    return out
  }

  // ---------- MCP servers (issue #23) ----------

  /** An added ACP agent's definition, for its MCP servers; built-ins, plugin agents and broken files can't take them. */
  private async mcpDef(id: string): Promise<AgentDefinition> {
    if (!this.d.mcp) throw new HubError(503, 'MCP servers for added agents are not on this hub')
    if ((await this.builtInIds()).includes(id)) throw new HubError(403, `${id} is built into Limeade: its MCP servers are set up on the MCP page`)
    const l = this.loaded().find((x) => x.stem === id)
    if (!l) throw new HubError(404, `There's no agent '${id}'`)
    if (!l.def) throw new HubError(400, `Fix ${id}'s definition first: ${l.problems.filter((p) => p.level === 'error').map((p) => p.message).join('; ')}`)
    if (l.def.transport === 'adapter') throw new HubError(400, `${l.def.name} runs through a plugin: plugin agents don't take MCP servers from Limeade`)
    return l.def
  }

  /** Its MCP servers and every server it could have, each in its state for this agent. */
  async mcp(id: string): Promise<AgentMcpView> {
    const def = await this.mcpDef(id)
    return this.d.mcp!.view(def, this.d.discovery.get(def.id))
  }

  /** Picks exactly these servers (by id from the MCP list); none takes the field out. */
  async setMcp(id: string, servers: unknown): Promise<AgentMcpView> {
    const def = await this.mcpDef(id)
    if (!Array.isArray(servers) || servers.some((s) => typeof s !== 'string')) throw new HubError(400, 'servers is a list of MCP server ids, like ["github"]')
    const known = new Set((await this.d.mcp!.list()).map((s) => s.id))
    const unknown = (servers as string[]).filter((s) => !known.has(s))
    if (unknown.length) {
      throw Object.assign(new HubError(400, `${unknown.join(', ')} ${unknown.length > 1 ? "aren't" : "isn't"} on Limeade's MCP list: add ${unknown.length > 1 ? 'them' : 'it'} on the MCP page first`), {
        problems: unknown.map((s) => ({ path: `mcpServers.${(servers as string[]).indexOf(s)}`, message: `there's no MCP server '${s}'`, level: 'error' })),
      })
    }
    const { mcpServers: _, ...rest } = def
    const next = (servers as string[]).length ? { ...rest, mcpServers: [...new Set(servers as string[])] } : rest
    this.checked(next, id)
    this.d.files.write(next)
    this.engines.delete(id)
    return this.mcp(id)
  }

  /** Connects to each of its servers and says how it went. */
  async checkMcp(id: string): Promise<AgentMcpView> {
    const def = await this.mcpDef(id)
    return this.d.mcp!.check(def, this.d.discovery.get(def.id))
  }

  // ---------- experiment runs (DESIGN-experiments.md §2.2) ----------

  /** Why this added agent can't run an experiment (no "sandbox" in its definition, off, a plugin…), or null. */
  experimentProblem(id: string): string | null {
    const l = this.loaded().find((x) => x.stem === id)
    const def = l?.def ?? null
    return agentSandboxProblem(def?.name ?? id, def, !!def && def.transport === 'acp' && !!this.d.which(def.command!))
  }

  /**
   * A fresh engine for one experiment run: the agent's process started by `open` (which wraps it in the OS
   * sandbox), no MCP servers, no keys but its own definition's, no fixed folder. Mode: Auto when the
   * definition maps it (everything it does is fenced in by the OS), else Accept edits.
   */
  async experimentEngine(
    id: string,
    open: (o: { bin: string; args: string[]; spec: AgentSandboxSpec; agentEnv: Record<string, string> }) => Promise<{ bin: string; args: string[]; env: Record<string, string>; close(): Promise<void> }>,
  ): Promise<{ engine: TurnEngine; mode: 'auto' | 'acceptEdits'; close(): Promise<void> }> {
    const why = this.experimentProblem(id)
    if (why) throw new Error(why)
    const def = this.usableDef(id)!.def!
    const { env, missing } = this.agentEnv(def)
    if (missing.length) throw new Error(`${def.name} needs ${missing.join(', ')}: save it in Limeade's keys first`)
    const box = await open({ bin: this.d.which(def.command!)!, args: def.args ?? [], spec: def.sandbox!, agentEnv: env })
    const engine = this.d.acp({
      def: { ...def, mcpServers: [] }, bin: box.bin, env: () => ({}),
      discovered: () => this.d.discovery.get(def.id),
      // What it says about itself inside the sandbox isn't kept: it may differ from a normal session.
      remember: () => {},
      mcp: async () => ({ servers: [], env: {} }),
      sandboxed: { bin: box.bin, args: box.args, env: box.env },
    })
    return { engine, mode: def.modes?.auto !== undefined ? 'auto' : 'acceptEdits', close: () => box.close() }
  }

  /** Whether a registry agent takes a role's instructions (its definition doesn't say "none"). */
  takesInstructions(id: string): boolean {
    return this.loaded().find((x) => x.stem === id)?.def?.instructions !== 'none'
  }

  /** A registry agent's name, for messages. */
  nameOf(id: string): string | null {
    return this.loaded().find((x) => x.stem === id)?.def?.name ?? null
  }
}

/** Mode settings the agent said it doesn't have, as warnings (a turn in that mode fails until fixed). */
function againstAgent(def: AgentDefinition, d: Discovered): Problem[] {
  const out: Problem[] = []
  for (const mode of APP_MODES) {
    if (def.modes?.[mode] === undefined) continue
    const id = modeFor(def, mode)
    if (id && d.modes?.length && !d.modes.includes(id)) {
      out.push({ path: `modes.${mode}`, level: 'warning', message: `the agent has no mode '${id}': its modes are ${d.modes.join(', ')}` })
    }
    const c = modeConfig(def, mode)
    const why = 'config' in c && c.config.length && d.configOptions ? configProblem(def.name, mode, c.config, d.configOptions) : null
    if (why) out.push({ path: `modes.${mode}`, level: 'warning', message: why })
  }
  return out
}
