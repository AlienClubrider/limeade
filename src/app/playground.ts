// The Playground (docs/designs/playground-api.md): test chats with one agent on one engine and model, its
// skills and MCP servers switched per test, each in its own scratch folder inside the engine's OS sandbox;
// and the Assistant panel, a side chat that makes and changes skills. Switches never touch the agent's real
// setup; skills the panel writes are saved to the normal skills folder, and a test uses one only when it's on.

import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { ASSISTANT_ID, handoverPrompt, isEffort, titleFrom, turnParts, type Effort, type Step } from '../domain/chat.ts'
import { CODEX_RUN_HOME, codexRunConfig, runEnv } from '../domain/experiments.ts'
import { parseModelId, turnEngine } from '../domain/models.ts'
import {
  BASE_TOKENS, HELPER_NOTE, MCP_GUESS_TOKENS, OTHER_BASE_TOKENS, TEST_NOTE,
  agentOption, claudeMcpConfig, credentialPaths, claudeTestSettings, codexMcpConfig, contextOf, folderLabel, helperSkillNote, isOn, isTestId, mcpName,
  mergeOverrides, modelWindow, setupItems, setupKey, skillOption, skillProblem, skillsUsed, stepContext, stepKind, testAgentFile,
  type AgentOption, type Context, type McpOption, type PlaygroundMessage, type PlaygroundState, type PlaygroundStep, type SavedSkill,
  type SetupItem, type SkillOption, type StoredHelper, type StoredTest,
} from '../domain/playground.ts'
import type { McpServer } from '../domain/shared-config.ts'
import type { EngineView } from '../domain/roles.ts'
import type { SandboxCheck, SandboxedAgents, TurnEngine, TurnRequest } from '../ports.ts'

export class PlaygroundError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface Doc<T> {
  read(): T | null
  write(v: T): void
}

/** A skill as found on this computer. */
export interface FoundSkillFile {
  id: string
  content: string
  /** Its folder (SKILL.md and anything beside it), copied whole into a test that has it on. */
  folder: string
  /** False for a plugin's skill. */
  editable: boolean
}

/** The scratch folders: a test's copy, the files that set it up, the Assistant panel's skills. */
export interface PlaygroundFolders {
  /** `<dest>/work`: a copy of `source` with its remotes removed, or an empty git folder. */
  prepare(source: string | null, dest: string): Promise<void>
  /** Writes the agent file and the skills a turn has on into `<work>/.claude`, and takes away the ones off. */
  setUp(work: string, agent: { id: string; text: string } | null, skills: readonly { id: string; folder: string }[]): Promise<void>
  /** `<work>/skills/<id>/SKILL.md` for each skill there (the Assistant panel's folder). */
  readSkills(work: string): Promise<{ id: string; content: string }[]>
  writeSkill(work: string, id: string, content: string): Promise<void>
  exists(dest: string): Promise<boolean>
  remove(dest: string): Promise<void>
  /** The folders right inside `root` (not hidden), and whether each is a git repo. */
  list(root: string): Promise<{ path: string; git: boolean }[]>
}

export type TestEngineKey = 'claude' | 'local' | 'codex' | 'codexLocal'

export interface PlaygroundDeps {
  doc: Doc<PlaygroundState>
  /** A private folder of this hub's own for scratch folders, outside its state. */
  dir: string
  home: string
  env: Readonly<Record<string, string | undefined>>
  /** Folders a test never reads besides the usual secrets: the hub's state and config. */
  denyRead: string[]
  engines(): Promise<EngineView[]>
  /** The Markdown agents (roles): id and the file as it is. */
  agents(): Promise<{ id: string; markdown: string }[]>
  skills(): Promise<FoundSkillFile[]>
  mcps(): Promise<{ id: string; server: McpServer; description: string }[]>
  keyValue(name: string): string | undefined
  /** An MCP server's tool list size in tokens (it's started or called once); null when it can't be read. */
  measureMcp?(id: string, server: McpServer): Promise<number | null>
  /** Saves a skill where skills live (both agents). */
  saveSkill(id: string, content: string, isNew: boolean): Promise<void>
  /** A folder under home, resolved; null when it isn't one. */
  folder(path: string): string | null
  /** Where the folders a test can get a copy of live (absolute): their folders are the picker's choices. */
  folderRoots: readonly string[]
  /** Shows a path the way the app does ("~/dev/agent-hub"). */
  display(path: string): string
  folders: PlaygroundFolders
  sandbox: SandboxCheck
  turnEngines: Partial<Record<TestEngineKey, TurnEngine>>
  /** Added ACP agents, each turn's process inside Limeade's own sandbox; absent: those engines can't run tests. */
  acp?: SandboxedAgents | null
  /** The Assistant panel's model (Claude Code). */
  helperModel?: string
  now?: () => number
  log?: (line: string) => void
  turnTimeoutMs?: number
}

const ENGINE_MAKERS: Record<string, string> = { claude: 'Anthropic', codex: 'OpenAI', gemini: 'Google', opencode: 'any model, incl. local' }
const KEEP_DAYS = 7
const DEFAULT_TIMEOUT_MS = 30 * 60_000

interface Running {
  ctl: AbortController
  replyId: string
}

export class Playground extends EventEmitter {
  private d: PlaygroundDeps
  private state: PlaygroundState
  private running = new Map<string, Running>() // test id or "helper:<id>"
  private queue = new Map<string, { id: string; text: string; skill?: string }[]>()
  private measuring = new Set<string>()

  constructor(d: PlaygroundDeps) {
    super()
    this.d = d
    const s = d.doc.read()
    this.state = { tests: s?.tests ?? [], helpers: s?.helpers ?? [], mcpSizes: s?.mcpSizes ?? {} }
  }

  /** What a turn never reads besides the usual secrets: the hub's state and config, and every sign-in. */
  private denied(): string[] {
    return [...this.d.denyRead, ...credentialPaths(this.d.home, this.d.env)]
  }

  private now() {
    return (this.d.now ?? Date.now)()
  }
  private iso() {
    return new Date(this.now()).toISOString()
  }
  private save() {
    this.d.doc.write(this.state)
  }
  private emitEvent(data: Record<string, unknown>) {
    this.emit('playground', data)
  }

  /** Drops tests unused for a week, and their folders. */
  async sweep(): Promise<void> {
    const cutoff = this.now() - KEEP_DAYS * 86_400_000
    const old = this.state.tests.filter((t) => Date.parse(t.updatedAt) < cutoff && !this.running.has(t.id))
    for (const t of old) await this.delete(t.id).catch(() => undefined)
  }

  // ---------- what can be picked ----------

  private async catalog() {
    const [agentFiles, skillFiles, mcpList, engines] = await Promise.all([
      this.d.agents(),
      this.d.skills(),
      this.d.mcps().catch(() => []),
      this.d.engines().catch(() => [] as EngineView[]),
    ])
    // Your own agents: not a plugin's ("egm:…"), and not the Assistant, which runs everything else.
    const agents = agentFiles.filter((a) => !a.id.includes(':') && a.id !== ASSISTANT_ID).map((a) => agentOption(a.id, a.markdown)).sort((a, b) => a.name.localeCompare(b.name))
    const skills = skillFiles.map((s) => skillOption(s.id, s.content, { editable: s.editable }))
    const mcps = mcpList.map((m): McpOption => {
      const known = this.state.mcpSizes[m.id]
      const fresh = known && known.key === serverKey(m.server)
      return { id: m.id, name: mcpName(m.id), description: m.description, tokens: fresh ? known.tokens : MCP_GUESS_TOKENS, measured: !!fresh, editable: true }
    })
    // Only servers on the MCP list count as an agent's (claude.ai connectors aren't Limeade's to hand over).
    const mcpIds = new Set(mcps.map((m) => m.id))
    const skillIds = new Set(skills.map((s) => s.id))
    for (const a of agents) {
      a.mcps = a.mcps.filter((id) => mcpIds.has(id))
      a.skills = a.skills.filter((id) => skillIds.has(id))
    }
    return { agents, agentFiles, skills, skillFiles, mcps, mcpList, engines }
  }

  /** GET /playground/options. */
  async options() {
    const c = await this.catalog()
    this.measureMcps(c.mcpList)
    const problem = await this.d.sandbox.problem()
    const engines = c.engines.map((e) => {
      const supported = this.engineSupported(e.id)
      const why = problem ?? (!e.installed ? 'Not installed' : !e.ready ? 'Not signed in' : supported ? null : "Can't run tests on this hub")
      return {
        id: e.id, label: e.label, maker: ENGINE_MAKERS[e.id] ?? '', ready: !why, problem: why,
        // Switches for skills and MCPs apply on Claude Code and Codex; an added agent runs with its own.
        switches: e.id === 'claude' || e.id === 'codex',
        models: e.models.filter((m) => !m.chatOnly).map((m) => ({ id: m.id, label: m.label, window: modelWindow(m.id) })),
      }
    })
    const first = engines.find((e) => e.ready && e.models.length)
    const dev = c.agents.find((a) => a.id === 'developer') ?? c.agents[0]
    return {
      agents: c.agents,
      engines,
      efforts: ['low', 'medium', 'high'],
      skills: c.skills,
      mcps: c.mcps,
      baseTokens: BASE_TOKENS,
      defaults: {
        agent: dev?.id ?? null,
        engine: first?.id ?? 'claude',
        model: first?.models.find((m) => m.id === 'claude:opus')?.id ?? first?.models[0]?.id ?? null,
        effort: 'high',
      },
    }
  }

  private engineSupported(engine: string): boolean {
    if (engine === 'claude') return !!this.d.turnEngines.claude
    if (engine === 'codex') return !!this.d.turnEngines.codex
    return !!this.d.acp
  }

  /** Reads tool lists of servers not measured yet, in the background; the app hears `skills` when sizes change. */
  private measureMcps(list: { id: string; server: McpServer }[]) {
    if (!this.d.measureMcp) return
    for (const m of list) {
      const key = serverKey(m.server)
      if (this.state.mcpSizes[m.id]?.key === key || this.measuring.has(m.id)) continue
      this.measuring.add(m.id)
      void this.d.measureMcp(m.id, m.server)
        .then((tokens) => {
          if (tokens === null) return
          this.state.mcpSizes[m.id] = { tokens, key }
          this.save()
          this.emitEvent({ kind: 'skills' })
        })
        .catch(() => undefined)
        .finally(() => this.measuring.delete(m.id))
    }
  }

  // ---------- tests ----------

  private test(id: string): StoredTest {
    const t = this.state.tests.find((x) => x.id === id)
    if (!t) throw new PlaygroundError(404, 'No such test')
    return t
  }

  list() {
    return {
      tests: [...this.state.tests].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((t) => this.summary(t)),
    }
  }

  private summary(t: StoredTest) {
    const last = [...t.messages].reverse().find((m) => m.role === 'user' || m.role === 'assistant')
    return { id: t.id, title: t.title, agent: t.agent, engine: t.engine, model: t.model, updatedAt: t.updatedAt, preview: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 120) }
  }

  /** A test as the page shows it: its switches, how full its context is, its messages. */
  async get(id: string) {
    const t = this.test(id)
    const c = await this.catalog()
    return this.view(t, c)
  }

  private view(t: StoredTest, c: Awaited<ReturnType<Playground['catalog']>>) {
    const { skills, mcps, context } = this.setup(t, c)
    return {
      id: t.id, title: t.title, agent: t.agent, engine: t.engine, model: t.model, effort: t.effort,
      folder: { source: t.folder ? this.d.display(t.folder) : null, label: folderLabel(t.folder) },
      skills, mcps, context,
      running: this.running.has(t.id),
      messages: t.messages,
      createdAt: t.createdAt, updatedAt: t.updatedAt,
    }
  }

  private setup(t: StoredTest, c: Awaited<ReturnType<Playground['catalog']>>): { skills: SetupItem[]; mcps: SetupItem[]; context: Context; agent: AgentOption | null } {
    const agent = c.agents.find((a) => a.id === t.agent) ?? null
    const used = [...new Set(t.messages.flatMap((m) => skillsUsed((m.steps ?? []) as Step[])))]
    const skills = setupItems(c.skills, agent?.skills ?? [], t.skills, { fresh: t.fresh, used })
    const mcps = setupItems(c.mcps, agent?.mcps ?? [], t.mcps)
    const byId = new Map(c.skills.map((s) => [s.id, s]))
    const engineModel = c.engines.find((e) => e.id === t.engine)?.models.find((m) => m.id === t.model)
    const context = contextOf({
      window: modelWindow(t.model, (engineModel as { window?: number } | undefined)?.window),
      base: BASE_TOKENS[t.engine] ?? OTHER_BASE_TOKENS,
      instructions: agent?.instructionsTokens ?? 0,
      mcps: mcps.filter((m) => m.on),
      skills: skills.filter((s) => s.on).map((s) => ({ tokens: s.tokens, listTokens: byId.get(s.id)?.listTokens ?? 0, used: !!s.usedInChat })),
      measured: t.measured,
      chatText: Math.ceil(t.messages.reduce((n, m) => n + m.text.length, 0) / 3),
    })
    return { skills, mcps, context, agent }
  }

  private async pushContext(t: StoredTest) {
    const v = this.setup(t, await this.catalog())
    this.emitEvent({ test: t.id, kind: 'context', context: v.context, skills: v.skills, mcps: v.mcps })
  }

  private async checkPick(agent: unknown, engine: string, model: string) {
    const c = await this.catalog()
    if (typeof agent !== 'string' || !c.agents.some((a) => a.id === agent)) throw new PlaygroundError(400, 'Pick an agent')
    const e = c.engines.find((x) => x.id === engine)
    if (!e) throw new PlaygroundError(400, `Unknown engine ${engine}`)
    if (!e.models.some((m) => m.id === model)) throw new PlaygroundError(400, `${e.label} can't run ${model}`)
    return c
  }

  private folderOf(v: unknown): string | null {
    if (v === undefined || v === null || v === '') return null
    if (typeof v !== 'string') throw new PlaygroundError(400, 'folder must be a path')
    const p = this.d.folder(v)
    if (!p) throw new PlaygroundError(400, 'That folder is not inside your home folder, or does not exist')
    if (!this.d.folderRoots.some((r) => p.startsWith(r.replace(/\/+$/, '') + '/'))) {
      throw new PlaygroundError(400, `A test can get a copy of a folder in ${this.d.folderRoots.map((r) => this.d.display(r)).join(' or ')}`)
    }
    return p
  }

  /** GET /playground/folders: what a test can get a scratch copy of, by root (git repos marked). */
  async folders() {
    const roots = await Promise.all(this.d.folderRoots.map(async (root) => ({
      root: this.d.display(root),
      folders: (await this.d.folders.list(root).catch(() => [])).map((f) => ({ path: this.d.display(f.path), name: f.path.split('/').at(-1)!, git: f.git })),
    })))
    return { roots: roots.filter((r) => r.folders.length) }
  }

  /** POST /playground/tests. */
  async create(b: any) {
    const opts = await this.options()
    const engine = typeof b?.engine === 'string' ? b.engine : opts.defaults.engine
    const model = typeof b?.model === 'string' ? b.model : (opts.engines.find((e) => e.id === engine)?.models[0]?.id ?? '')
    await this.checkPick(b?.agent, engine, model)
    const at = this.iso()
    const t: StoredTest = {
      id: `pg_${randomUUID()}`,
      title: 'New chat',
      agent: b.agent,
      engine,
      model,
      effort: isEffort(b?.effort) ? b.effort : 'high',
      folder: this.folderOf(b?.folder),
      skills: mergeOverrides({}, b?.skills),
      mcps: mergeOverrides({}, b?.mcps),
      fresh: [],
      messages: [],
      sessionId: null,
      sessionSetup: null,
      measured: null,
      createdAt: at,
      updatedAt: at,
    }
    this.state.tests.push(t)
    this.save()
    return this.get(t.id)
  }

  /**
   * PATCH /playground/tests/:id. A new agent, engine or folder on a test that has messages makes a new test
   * (`created: true`), carrying over the switches.
   */
  async update(id: string, b: any): Promise<{ created: boolean; test: Awaited<ReturnType<Playground['get']>> }> {
    const t = this.test(id)
    const agent = typeof b?.agent === 'string' ? b.agent : t.agent
    const engine = typeof b?.engine === 'string' ? b.engine : t.engine
    let model = typeof b?.model === 'string' ? b.model : t.model
    const folder = 'folder' in (b ?? {}) ? this.folderOf(b.folder) : t.folder
    if (engine !== t.engine && typeof b?.model !== 'string') {
      const e = (await this.options()).engines.find((x) => x.id === engine)
      model = e?.models[0]?.id ?? model
    }
    await this.checkPick(agent, engine, model)
    const fresh = agent !== t.agent || engine !== t.engine || folder !== t.folder
    if (fresh && t.messages.length) {
      const made = await this.create({
        agent, engine, model, effort: isEffort(b?.effort) ? b.effort : t.effort,
        folder: folder ?? undefined,
        // The agent's own defaults start over when the agent changes; switches made by hand carry on.
        skills: mergeOverrides(agent === t.agent ? t.skills : {}, b?.skills),
        mcps: mergeOverrides(agent === t.agent ? t.mcps : {}, b?.mcps),
      })
      return { created: true, test: made }
    }
    if (this.running.has(id) && fresh) throw new PlaygroundError(409, 'Wait for the reply, or stop it, before changing the agent or engine')
    if (agent !== t.agent) {
      t.skills = {}
      t.mcps = {}
    }
    Object.assign(t, { agent, engine, model, folder })
    if (isEffort(b?.effort)) t.effort = b.effort
    if (typeof b?.title === 'string' && b.title.trim()) Object.assign(t, { title: b.title.trim().slice(0, 80), renamed: true })
    t.skills = mergeOverrides(t.skills, b?.skills)
    t.mcps = mergeOverrides(t.mcps, b?.mcps)
    if (fresh) await this.d.folders.remove(join(this.d.dir, t.id)).catch(() => undefined)
    t.updatedAt = this.iso()
    this.save()
    const view = await this.get(id)
    this.emitEvent({ test: id, kind: 'context', context: view.context, skills: view.skills, mcps: view.mcps })
    this.emitEvent({ test: id, kind: 'test', summary: this.summary(t) })
    return { created: false, test: view }
  }

  async delete(id: string): Promise<void> {
    this.test(id)
    this.stop(id)
    this.queue.delete(id)
    this.state.tests = this.state.tests.filter((t) => t.id !== id)
    this.state.helpers = this.state.helpers.filter((h) => h.test !== id)
    this.save()
    await this.d.folders.remove(join(this.d.dir, id)).catch(() => undefined)
  }

  stop(id: string): boolean {
    const r = this.running.get(id)
    this.queue.delete(id)
    if (!r) return false
    r.ctl.abort()
    return true
  }

  /** POST /playground/tests/:id/messages. The reply streams as `playground` events. */
  send(id: string, text: unknown): { messageId: string; replyId: string } {
    const t = this.test(id)
    if (typeof text !== 'string' || !text.trim()) throw new PlaygroundError(400, 'Say something')
    const msg: PlaygroundMessage = { id: randomUUID(), at: this.iso(), role: 'user', source: 'chat', text: text.trim().slice(0, 100_000) }
    const replyId = randomUUID()
    t.messages.push(msg)
    if (t.title === 'New chat' && !t.renamed) t.title = titleFrom(msg.text)
    t.updatedAt = msg.at
    this.save()
    this.emitEvent({ test: id, kind: 'message', message: msg })
    this.emitEvent({ test: id, kind: 'test', summary: this.summary(t) })
    const q = this.queue.get(id) ?? []
    q.push({ id: replyId, text: msg.text })
    this.queue.set(id, q)
    void this.pump(id)
    return { messageId: msg.id, replyId }
  }

  private async pump(id: string) {
    if (this.running.has(id)) return
    const next = this.queue.get(id)?.shift()
    if (!next) return
    try {
      await this.turn(id, next.id, next.text)
    } catch (err) {
      this.d.log?.(`playground: ${(err as Error).message}`)
    }
    void this.pump(id)
  }

  private engineFor(t: StoredTest): { key: TestEngineKey; engine: TurnEngine; name: string } | { acp: string; name: string } {
    const p = parseModelId(t.model)
    if (!p) throw new PlaygroundError(400, `Unknown model ${t.model}`)
    if (t.engine !== 'claude' && t.engine !== 'codex') {
      if (!this.d.acp) throw new PlaygroundError(409, "Added engines can't run tests on this hub")
      return { acp: t.engine, name: p.name }
    }
    const key = turnEngine(t.engine, p) as TestEngineKey | null
    const engine = key ? this.d.turnEngines[key] : undefined
    if (!key || !engine) throw new PlaygroundError(409, `${t.engine === 'claude' ? 'Claude Code' : 'Codex'} can't run ${t.model} here`)
    return { key, engine, name: p.name }
  }

  private async turn(id: string, replyId: string, prompt: string) {
    const t = this.test(id)
    const ctl = new AbortController()
    this.running.set(id, { ctl, replyId })
    this.emitEvent({ test: id, kind: 'busy', running: true })
    const started = this.now()
    let text = ''
    const steps: PlaygroundStep[] = []
    const order: ({ call: number } | { step: number })[] = []
    const before = t.measured
    let setupTokens = 0
    if (before === null) {
      const p = (await this.get(id).catch(() => null))?.context.parts
      setupTokens = p ? p.always + p.mcps + p.skills : 0
    }
    let lastCall: number | null = null
    let model: string | undefined
    let box: { close(): Promise<void> } | null = null
    let error: string | null = null
    let final = ''
    try {
      const problem = await this.d.sandbox.problem()
      if (problem) throw new Error(problem)
      const c = await this.catalog()
      const eng = this.engineFor(t)
      const dest = join(this.d.dir, t.id, 'run')
      const work = join(dest, 'work')
      if (!(await this.d.folders.exists(work))) {
        this.emitEvent({ test: id, kind: 'step', replyId, step: { tool: 'setup', text: '', label: t.folder ? 'Copying the folder' : 'Making a scratch folder', kind: 'other' } })
        await this.d.folders.prepare(t.folder, dest)
      }
      const agentInfo = c.agents.find((a) => a.id === t.agent)
      const agentFile = c.agentFiles.find((a) => a.id === t.agent)
      const skillsOn = c.skillFiles.filter((s) => isOn(s.id, agentInfo?.skills ?? [], t.skills))
      const mcpsOn = c.mcpList.filter((m) => isOn(m.id, agentInfo?.mcps ?? [], t.mcps))
      const setupNow = setupKey({ agent: t.agent, engine: t.engine, skillsOn: skillsOn.map((s) => s.id), mcpsOn: mcpsOn.map((m) => m.id) })
      // A changed setup (or an engine without sessions here) starts again with the chat so far handed over.
      const resume = 'key' in eng && (eng.key === 'claude' || eng.key === 'local') && t.sessionId && t.sessionSetup === setupNow ? t.sessionId : null
      const history = t.messages.slice(0, -1)
      const fullPrompt = resume ? prompt : handoverPrompt(history, prompt, agentInfo?.name ?? t.agent)
      const onEvent: TurnRequest['onEvent'] = (ev) => {
        if (ev.type === 'text') {
          text += ev.text
          this.emitEvent({ test: id, kind: 'delta', replyId, text })
        } else if (ev.type === 'step') {
          const step: PlaygroundStep = { ...ev.step, at: text.length, kind: stepKind(ev.step.tool) }
          order.push({ step: steps.length })
          steps.push(step)
          this.emitEvent({ test: id, kind: 'step', replyId, step })
        } else if (ev.type === 'model') model = ev.modelId
        else if (ev.type === 'approval') ev.answer('no', 'Nobody approves prompts in the Playground; carry on without this.')
      }
      const onContext = (used: number) => {
        order.push({ call: used })
        lastCall = used
      }
      const base = { history: [], effort: t.effort, signal: ctl.signal, onEvent, onContext, timeoutMs: this.d.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS }
      let result
      if ('acp' in eng) {
        const opened = await this.d.acp!.engine(eng.acp, dest)
        box = opened
        result = await opened.engine.run({
          ...base, prompt: `${TEST_NOTE}\n\n${fullPrompt}`, model: eng.name, mode: opened.mode, sessionId: null, cwd: work,
          onTrace: (s) => (s.type === 'usage' ? onContext(s.used) : undefined),
        })
      } else if (eng.key === 'codex' || eng.key === 'codexLocal') {
        const mcp = codexMcpConfig(mcpsOn, this.d.keyValue)
        const settings = { ...codexRunConfig(this.d.home, { copy: work, runHome: join(dest, CODEX_RUN_HOME) }, this.denied()), mcp_servers: mcp.config }
        result = await eng.engine.run({
          ...base, prompt: fullPrompt, model: eng.name, mode: 'acceptEdits', sessionId: null, cwd: work, agent: t.agent, appendSystemPrompt: TEST_NOTE,
          sandbox: { settings, env: { ...runEnv(this.d.env), ...mcp.env }, skillsOff: c.skillFiles.filter((s) => !skillsOn.includes(s)).map((s) => s.id) },
          onTrace: (s) => (s.type === 'usage' ? onContext(s.used) : undefined),
        })
      } else {
        await this.d.folders.setUp(work, agentFile ? { id: t.agent, text: testAgentFile(agentFile.markdown) } : null, skillsOn.map((s) => ({ id: s.id, folder: s.folder })))
        const mcp = claudeMcpConfig(mcpsOn, this.d.keyValue)
        if (mcp.missing.length) throw new Error(`An MCP server is missing a key: ${mcp.missing.join('; ')}. Add it on the MCP page, or switch that server off.`)
        result = await eng.engine.run({
          ...base, prompt: fullPrompt, model: eng.name, mode: 'acceptEdits', sessionId: resume, cwd: work,
          ...(agentFile ? { agent: t.agent } : {}),
          appendSystemPrompt: TEST_NOTE,
          sandbox: {
            settings: claudeTestSettings(this.d.home, this.denied()),
            env: { ...runEnv(this.d.env), ...mcp.env },
            settingSources: 'project',
            ...(mcpsOn.length ? { mcpServers: mcp.servers } : {}),
          },
        })
      }
      final = result.text
      if (result.error) error = ctl.signal.aborted ? null : result.error
      t.sessionId = result.sessionLost ? null : result.sessionId
      t.sessionSetup = setupNow
    } catch (err) {
      error = (err as Error).message
    } finally {
      await box?.close().catch(() => undefined)
      this.running.delete(id)
    }
    const added = stepContext(order, before)
    for (const [i, n] of added) steps[i]!.contextAdded = n
    if (lastCall !== null) t.measured = lastCall
    const { notes, reply } = turnParts(text, steps, final || text)
    const durationMs = this.now() - started
    if (reply || steps.length) {
      t.messages.push({
        id: replyId, at: this.iso(), role: 'assistant', source: 'chat', text: reply || (ctl.signal.aborted ? '(stopped)' : ''),
        ...(steps.length ? { steps } : {}), ...(notes.length ? { notes } : {}), ...(model ? { model } : {}),
        // The first turn grows from the setup alone (estimated): what's always there, MCPs and skills on.
        ...(lastCall !== null ? { contextAdded: Math.max(0, lastCall - (before ?? setupTokens)) } : {}),
        durationMs,
      })
      this.emitEvent({ test: id, kind: 'message', message: t.messages.at(-1) })
    }
    if (error) {
      const m: PlaygroundMessage = { id: randomUUID(), at: this.iso(), role: 'error', source: 'system', text: error.slice(0, 600) }
      t.messages.push(m)
      this.emitEvent({ test: id, kind: 'message', message: m })
    }
    t.updatedAt = this.iso()
    if (this.state.tests.includes(t)) this.save()
    this.emitEvent({ test: id, kind: 'busy', running: false })
    if (this.state.tests.includes(t)) await this.pushContext(t).catch(() => undefined)
  }

  // ---------- skills ----------

  async skill(id: string) {
    const c = await this.catalog()
    const s = c.skillFiles.find((x) => x.id === id)
    if (!s) throw new PlaygroundError(404, 'No such skill')
    const usedBy = c.agents.filter((a) => a.skills.includes(id)).map((a) => a.id)
    return { id, content: s.content, tokens: c.skills.find((x) => x.id === id)!.tokens, editable: s.editable, usedBy }
  }

  async mcp(id: string) {
    const m = (await this.d.mcps()).find((x) => x.id === id)
    if (!m) throw new PlaygroundError(404, 'No such MCP server')
    return { id, content: JSON.stringify(m.server, null, 2) }
  }

  /** Saves a skill (new or changed); with a test, it's marked new there, and a new one is turned on in it. */
  async saveSkill(id: string, content: unknown, o: { isNew: boolean; test?: unknown }): Promise<{ skill: SkillOption; test?: unknown }> {
    if (typeof content !== 'string') throw new PlaygroundError(400, 'Need the skill file')
    const problem = skillProblem(id, content)
    if (problem) throw new PlaygroundError(400, problem)
    const existing = (await this.d.skills()).find((s) => s.id === id)
    if (o.isNew && existing) throw new PlaygroundError(409, `There's already a skill called ${id}`)
    if (!o.isNew && !existing) throw new PlaygroundError(404, 'No such skill')
    if (existing && !existing.editable) throw new PlaygroundError(400, "This comes from a plugin, so it can't be changed here")
    const t = o.test !== undefined && o.test !== null ? (isTestId(o.test) ? this.test(o.test) : (() => { throw new PlaygroundError(400, 'Bad test') })()) : null
    await this.d.saveSkill(id, content, o.isNew)
    if (t) this.markFresh(t, id, o.isNew)
    this.emitEvent({ kind: 'skills' })
    const skill = skillOption(id, content, { editable: true })
    if (!t) return { skill }
    await this.pushContext(t).catch(() => undefined)
    return { skill, test: await this.get(t.id) }
  }

  private markFresh(t: StoredTest, id: string, created: boolean) {
    if (!t.fresh.includes(id)) t.fresh.push(id)
    if (created && t.skills[id] === undefined) t.skills[id] = true
    t.updatedAt = this.iso()
    this.save()
  }

  // ---------- the Assistant panel ----------

  private helperFor(test: string | null, make: boolean): StoredHelper | null {
    let h = this.state.helpers.find((x) => x.test === test) ?? null
    if (!h && make) {
      h = { id: `pgh_${randomUUID()}`, test, messages: [], sessionId: null, updatedAt: this.iso() }
      this.state.helpers.push(h)
      this.save()
    }
    return h
  }

  private helperTest(v: unknown): string | null {
    if (v === undefined || v === null || v === '') return null
    if (!isTestId(v)) throw new PlaygroundError(400, 'Bad test')
    this.test(v)
    return v
  }

  helper(test: unknown) {
    const t = this.helperTest(test)
    const h = this.helperFor(t, false)
    return { id: h?.id ?? null, test: t, messages: h?.messages ?? [], running: h ? this.running.has(`helper:${h.id}`) : false }
  }

  sendHelper(b: any): { messageId: string; replyId: string } {
    const test = this.helperTest(b?.test)
    if (typeof b?.text !== 'string' || !b.text.trim()) throw new PlaygroundError(400, 'Say what skill you want')
    const skill = typeof b?.skill === 'string' && b.skill ? b.skill : undefined
    const h = this.helperFor(test, true)!
    const msg: PlaygroundMessage = { id: randomUUID(), at: this.iso(), role: 'user', source: 'chat', text: b.text.trim().slice(0, 20_000) }
    h.messages.push(msg)
    h.updatedAt = msg.at
    this.save()
    this.emitEvent({ helper: h.id, test, kind: 'message', message: msg })
    const replyId = randomUUID()
    const key = `helper:${h.id}`
    const q = this.queue.get(key) ?? []
    q.push({ id: replyId, text: msg.text, ...(skill ? { skill } : {}) })
    this.queue.set(key, q)
    void this.pumpHelper(h)
    return { messageId: msg.id, replyId }
  }

  stopHelper(b: any): boolean {
    const h = this.helperFor(this.helperTest(b?.test), false)
    return h ? this.stop(`helper:${h.id}`) : false
  }

  private async pumpHelper(h: StoredHelper) {
    const key = `helper:${h.id}`
    if (this.running.has(key)) return
    const next = this.queue.get(key)?.shift()
    if (!next) return
    try {
      await this.helperTurn(h, next.id, next.text, next.skill)
    } catch (err) {
      this.d.log?.(`playground helper: ${(err as Error).message}`)
    }
    void this.pumpHelper(h)
  }

  private async helperTurn(h: StoredHelper, replyId: string, prompt: string, skill?: string) {
    const key = `helper:${h.id}`
    const ctl = new AbortController()
    this.running.set(key, { ctl, replyId })
    const ev = (data: Record<string, unknown>) => this.emitEvent({ helper: h.id, test: h.test, ...data })
    ev({ kind: 'busy', running: true })
    const started = this.now()
    let text = ''
    const steps: PlaygroundStep[] = []
    let error: string | null = null
    let final = ''
    const saved: SavedSkill[] = []
    try {
      const problem = await this.d.sandbox.problem()
      if (problem) throw new Error(problem)
      const engine = this.d.turnEngines.claude
      if (!engine) throw new Error("The Assistant panel runs on Claude Code, which isn't set up on this hub")
      const dest = join(this.d.dir, h.id, 'run')
      const work = join(dest, 'work')
      if (!(await this.d.folders.exists(work))) await this.d.folders.prepare(null, dest)
      const all = await this.d.skills()
      if (skill) {
        const s = all.find((x) => x.id === skill)
        if (s) await this.d.folders.writeSkill(work, s.id, s.content)
      }
      const beforeFiles = new Map((await this.d.folders.readSkills(work)).map((s) => [s.id, hash(s.content)]))
      const result = await engine.run({
        prompt: skill ? `${helperSkillNote(skill)}\n\n${prompt}` : prompt,
        history: [],
        model: parseModelId(this.d.helperModel ?? 'claude:opus')?.name ?? 'opus',
        effort: 'medium',
        mode: 'acceptEdits',
        sessionId: h.sessionId,
        cwd: work,
        appendSystemPrompt: HELPER_NOTE,
        sandbox: { settings: claudeTestSettings(this.d.home, this.denied()), env: runEnv(this.d.env), settingSources: '' },
        timeoutMs: this.d.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: ctl.signal,
        onEvent: (e) => {
          if (e.type === 'text') {
            text += e.text
            ev({ kind: 'delta', replyId, text })
          } else if (e.type === 'step') {
            const step: PlaygroundStep = { ...e.step, at: text.length, kind: stepKind(e.step.tool) }
            steps.push(step)
            ev({ kind: 'step', replyId, step })
          } else if (e.type === 'approval') e.answer('no', 'Write only under skills/ in your folder.')
        },
      })
      final = result.text
      if (result.error && !ctl.signal.aborted) error = result.error
      h.sessionId = result.sessionLost ? null : result.sessionId
      // Each SKILL.md it wrote or changed goes to the real skills folder.
      const known = new Set(all.map((s) => s.id))
      for (const s of await this.d.folders.readSkills(work)) {
        if (beforeFiles.get(s.id) === hash(s.content)) continue
        const created = !known.has(s.id)
        const bad = skillProblem(s.id, s.content) ?? (!created && !all.find((x) => x.id === s.id)!.editable ? "it comes from a plugin, so it can't be changed" : null)
        if (bad) {
          error = [error, `Didn't save ${s.id}: ${bad}`].filter(Boolean).join('\n')
          continue
        }
        await this.d.saveSkill(s.id, s.content, created)
        const t = h.test ? this.state.tests.find((x) => x.id === h.test) : null
        if (t) this.markFresh(t, s.id, created)
        saved.push({ id: s.id, tokens: skillOption(s.id, s.content, { editable: true }).tokens, created, onInTest: !!t && t.skills[s.id] !== false })
      }
    } catch (err) {
      error = (err as Error).message
    } finally {
      this.running.delete(key)
    }
    const { notes, reply } = turnParts(text, steps, final || text)
    if (reply || steps.length || saved.length) {
      h.messages.push({
        id: replyId, at: this.iso(), role: 'assistant', source: 'chat', text: reply,
        ...(steps.length ? { steps } : {}), ...(notes.length ? { notes } : {}), ...(saved.length ? { skills: saved } : {}),
        durationMs: this.now() - started,
      })
      ev({ kind: 'message', message: h.messages.at(-1) })
    }
    if (error) {
      const m: PlaygroundMessage = { id: randomUUID(), at: this.iso(), role: 'error', source: 'system', text: error.slice(0, 600) }
      h.messages.push(m)
      ev({ kind: 'message', message: m })
    }
    h.updatedAt = this.iso()
    this.save()
    ev({ kind: 'busy', running: false })
    if (saved.length) {
      this.emitEvent({ kind: 'skills' })
      const t = h.test ? this.state.tests.find((x) => x.id === h.test) : null
      if (t) await this.pushContext(t).catch(() => undefined)
    }
  }
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const serverKey = (s: McpServer) => hash(JSON.stringify(s)).slice(0, 16)
