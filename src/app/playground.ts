// The Playground (docs/designs/playground-api.md): test chats with one agent on one engine and model, its
// skills and MCP servers switched per test, each in its own scratch folder inside the engine's OS sandbox;
// and the Assistant panel, a side chat that makes and changes skills. Switches never touch the agent's real
// setup; skills the panel writes are saved to the normal skills folder, and a test uses one only when it's on.

import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { ASSISTANT_ID, handoverPrompt, isEffort, titleFrom, turnParts, type Effort, type Step } from '../domain/chat.ts'
import { CODEX_RUN_HOME, codexRunConfig, runEnv } from '../domain/experiments.ts'
import { claudeProvider, type ClaudeProvider, type ClaudeUserSettings } from '../domain/claude-provider.ts'
import { parseModelId, turnEngine } from '../domain/models.ts'
import {
  HELPER_NOTE, MCP_GUESS_TOKENS, TEST_NOTE,
  agentOption, claudeMcpConfig, credentialPaths, claudeTestSettings, codexMcpConfig, helperSkillNote, isOn, isTestId, mcpName,
  mergeOverrides, setupItems, setupKey, skillOption, skillProblem, skillsUsed, stepContext, stepKind, testAgentFile, tokensOf,
  type AgentOption, type Context, type McpOption, type Overrides, type PlaygroundMessage, type PlaygroundState, type PlaygroundStep, type SavedSkill,
  type SetupItem, type SkillOption, type StoredHelper, type StoredTest,
} from '../domain/playground.ts'
import {
  PROBE_PROMPT, baseFresh, baseFromProbe, baseKey, contextLedger, estimateTokens, parseClaudeReport, windowFor,
  type ClaudeReport, type StoredBase,
} from '../domain/context-ledger.ts'
import type { McpServer } from '../domain/shared-config.ts'
import type { EngineView } from '../domain/roles.ts'
import type { CallTokens, ContextRequest, SandboxCheck, SandboxedAgents, TraceSignal, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { addTokens, turnCost } from '../domain/model-prices.ts'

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
  /** `<dest>/work`: a new, empty git folder. */
  prepare(dest: string): Promise<void>
  /** Writes the agent file and the skills a turn has on into `<work>/.claude`, and takes away the ones off. */
  setUp(work: string, agent: { id: string; text: string } | null, skills: readonly { id: string; folder: string }[]): Promise<void>
  /** `<work>/skills/<id>/SKILL.md` for each skill there (the Assistant panel's folder). */
  readSkills(work: string): Promise<{ id: string; content: string }[]>
  writeSkill(work: string, id: string, content: string): Promise<void>
  exists(dest: string): Promise<boolean>
  remove(dest: string): Promise<void>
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
  folders: PlaygroundFolders
  sandbox: SandboxCheck
  turnEngines: Partial<Record<TestEngineKey, TurnEngine>>
  /** Added ACP agents, each turn's process inside Limeade's own sandbox; absent: those engines can't run tests. */
  acp?: SandboxedAgents | null
  /**
   * Claude Code's own breakdown of a turn's context (/context's context_usage) for a request as a turn would
   * make it; no model call. Absent: Claude Code tests show estimates against a measured base.
   */
  claudeContext?(req: ContextRequest): Promise<unknown | null>
  /** Context windows engines list for their models (Codex's model list), by model id. */
  engineWindows?(): Promise<Record<string, number>>
  /** The Assistant panel's model (Claude Code). */
  helperModel?: string
  /**
   * Claude Code's user settings (settings.json in its config folder), for the provider set up there; null when
   * there are none. Absent: only the hub's environment says which provider Claude Code uses.
   */
  claudeSettings?(): Promise<ClaudeUserSettings | null>
  now?: () => number
  log?: (line: string) => void
  turnTimeoutMs?: number
}

const ENGINE_MAKERS: Record<string, string> = { claude: 'Anthropic', codex: 'OpenAI', gemini: 'Google', opencode: 'any model, incl. local' }
const KEEP_DAYS = 7
type Catalog = Awaited<ReturnType<Playground['catalog']>>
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
  /** Engine + model pairs being measured, and why the last try failed. */
  private probing = new Set<string>()
  private probeProblems = new Map<string, string>()
  /** Claude Code reports being read, by test id or preview key. */
  private reporting = new Map<string, Promise<ClaudeReport | null>>()
  private previews = new Map<string, { report: ClaudeReport | null; at: number }>()
  private listedWindows: { at: number; byModel: Record<string, number> } | null = null

  constructor(d: PlaygroundDeps) {
    super()
    this.d = d
    const s = d.doc.read()
    this.state = { tests: s?.tests ?? [], helpers: s?.helpers ?? [], mcpSizes: s?.mcpSizes ?? {}, bases: s?.bases ?? {}, windows: s?.windows ?? {} }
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
    await this.loadListedWindows()
    const problem = await this.d.sandbox.problem()
    const engines = c.engines.map((e) => {
      const supported = this.engineSupported(e.id)
      const why = problem ?? (!e.installed ? 'Not installed' : !e.ready ? 'Not signed in' : supported ? null : "Can't run tests on this hub")
      return {
        id: e.id, label: e.label, maker: ENGINE_MAKERS[e.id] ?? '', ready: !why, problem: why,
        // Switches for skills and MCPs apply on Claude Code and Codex; an added agent runs with its own.
        switches: e.id === 'claude' || e.id === 'codex',
        models: e.models.filter((m) => !m.chatOnly).map((m) => {
          const w = this.windowOf(e.id, m.id, c)
          return { id: m.id, label: m.label, window: w.tokens, windowBasis: w.basis }
        }),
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

  private view(t: StoredTest, c: Catalog) {
    const { skills, mcps, context } = this.setup(t, c)
    return {
      id: t.id, title: t.title, agent: t.agent, engine: t.engine, model: t.model, effort: t.effort,
      skills, mcps, context,
      running: this.running.has(t.id),
      messages: t.messages,
      createdAt: t.createdAt, updatedAt: t.updatedAt,
    }
  }

  private setup(t: StoredTest, c: Catalog): { skills: SetupItem[]; mcps: SetupItem[]; context: Context; agent: AgentOption | null } {
    const agent = c.agents.find((a) => a.id === t.agent) ?? null
    const used = [...new Set(t.messages.flatMap((m) => skillsUsed((m.steps ?? []) as Step[])))]
    const skills = setupItems(c.skills, agent?.skills ?? [], t.skills, { fresh: t.fresh, used })
    const mcps = setupItems(c.mcps, agent?.mcps ?? [], t.mcps)
    // Claude Code's own breakdown, when it was read on this setup and chat; else it's read now, in the background.
    const key = this.reportKey(t, skills, mcps, t.messages.length)
    const report = t.report && t.reportKey === key ? t.report : null
    if (!report && this.reportable(t) && !this.running.has(t.id)) this.refreshReport(t, key)
    const context = this.ledger({ engine: t.engine, model: t.model, agent, skills, mcps, messages: t.messages, measured: t.measured, report }, c)
    return { skills, mcps, context, agent }
  }

  /** What a Claude Code report was read on: the setup, the model and how long the chat was. */
  private reportKey(t: Pick<StoredTest, 'agent' | 'engine' | 'model'>, skills: readonly SetupItem[], mcps: readonly SetupItem[], messages: number): string {
    const on = (l: readonly SetupItem[]) => l.filter((x) => x.on).map((x) => x.id)
    return JSON.stringify([setupKey({ agent: t.agent, engine: t.engine, skillsOn: on(skills), mcpsOn: on(mcps) }), t.model, messages])
  }

  /** Whether Claude Code can report on a test: an Anthropic model, and its session would carry on (or there's no chat yet). */
  private reportable(t: StoredTest): boolean {
    if (t.engine !== 'claude' || !this.d.claudeContext || !t.model.startsWith('claude:')) return false
    return !t.messages.length || (!!t.sessionId && t.sessionSetup !== null)
  }

  /** The rows of a test's (or a draft's) context, from whatever is known best. */
  private ledger(x: { engine: string; model: string; agent: AgentOption | null; skills: SetupItem[]; mcps: SetupItem[]; messages: PlaygroundMessage[]; measured: number | null; report: ClaudeReport | null }, c: Catalog): Context {
    const label = c.engines.find((e) => e.id === x.engine)?.label ?? x.engine
    const switchable = x.engine === 'claude' || x.engine === 'codex'
    const takesRole = switchable || this.takesInstructions(x.engine)
    const key = baseKey(x.engine, x.model)
    const stored = this.state.bases![key]
    const base = baseFresh(stored, this.now()) ? stored : null
    if (!base) this.ensureBase(x.engine, x.model, c)
    const listTokens = new Map(c.skills.map((s) => [s.id, s.listTokens]))
    const readMcp = new Map(c.mcps.map((m) => [m.id, m.measured]))
    return contextLedger({
      engineLabel: label,
      window: this.windowOf(x.engine, x.model, c),
      base: base ? { tokens: base.tokens, basis: base.basis, how: base.how } : null,
      baseProblem: this.problemOf(key) ?? (this.canMeasure(x.engine, x.model) ? null : `${label} can't run tests on this hub, so its own share can't be measured`),
      report: x.report,
      gap: x.engine === 'claude' && stored?.gap != null
        ? { tokens: stored.gap, basis: `measured ${String(stored.gapAt ?? '').slice(0, 10)}: Claude Code's real first call on a test was this much more than its own breakdown (/context) before the chat` }
        : null,
      note: { tokens: tokensOf(TEST_NOTE) },
      role: {
        name: x.agent?.name ?? 'Role', tokens: x.agent?.instructionsTokens ?? 0, sent: !!x.agent && takesRole,
        ...(takesRole ? {} : { notSentWhy: `${label} takes no instructions (its definition says "instructions": "none")` }),
      },
      mcps: switchable ? x.mcps.filter((m) => m.on).map((m) => ({ id: m.id, name: m.name, tokens: m.tokens, measured: !!readMcp.get(m.id) })) : null,
      skills: switchable ? x.skills.filter((s) => s.on).map((s) => ({ id: s.id, name: s.name, listTokens: listTokens.get(s.id) ?? 0, tokens: s.tokens, used: !!s.usedInChat })) : null,
      messages: x.messages.map((m) => ({ role: m.role, text: m.text, ...(m.contextAdded != null ? { contextAdded: m.contextAdded } : {}) })),
      measured: x.measured,
      ...(x.engine === 'codex' ? { measuredWhy: "Codex reports tokens per turn, not per model call, so its tool calls and results can't be measured apart" } : {}),
    })
  }

  /** Whether an added engine takes a role's instructions; its definition can say it takes none. */
  private takesInstructions(engine: string): boolean {
    return this.d.acp?.takesInstructions?.(engine) ?? true
  }

  // ---------- windows and measuring ----------

  /** A model's window: what its engine reported, else its engine's model list, else its definition. */
  private windowOf(engine: string, model: string, c: Catalog): { tokens: number | null; basis: string } {
    const label = c.engines.find((e) => e.id === engine)?.label ?? engine
    const listed = this.listedWindows?.byModel[model]
    const defined = c.engines.find((e) => e.id === engine)?.models.find((m) => m.id === model)?.window
    return windowFor({ modelId: model, engineLabel: label, reported: this.state.windows![model] ?? (listed ? { tokens: listed, basis: `from ${label}'s model list` } : null), defined })
  }

  private learnWindow(model: string, tokens: number, basis: string) {
    if (!(tokens > 0) || this.state.windows![model]?.tokens === tokens) return
    this.state.windows![model] = { tokens, basis }
    this.save()
  }

  /** Engines' own lists of their models' windows (Codex's), read at most hourly. */
  private async loadListedWindows() {
    if (!this.d.engineWindows || (this.listedWindows && this.now() - this.listedWindows.at < 3_600_000)) return
    this.listedWindows = { at: this.now(), byModel: this.listedWindows?.byModel ?? {} }
    this.listedWindows.byModel = await this.d.engineWindows().catch(() => this.listedWindows!.byModel)
  }

  private canMeasure(engine: string, model: string): boolean {
    if (engine === 'claude') return model.startsWith('claude:') ? !!this.d.claudeContext : !!this.d.turnEngines.local
    if (engine === 'codex') return !!this.d.turnEngines.codex
    return !!this.d.acp
  }

  private problemOf(key: string): string | null {
    const p = this.probeProblems.get(key)
    if (!p) return null
    // A failed try is said for ten minutes, then tried again.
    if (this.now() - Number(p.split('\n')[0]) > 600_000) {
      this.probeProblems.delete(key)
      return null
    }
    return p.split('\n').slice(1).join('\n')
  }

  /** Measures an engine + model's own share once (kept BASE_KEEP_DAYS), in the background. */
  private ensureBase(engine: string, model: string, c: Catalog) {
    const key = baseKey(engine, model)
    if (this.probing.has(key) || this.problemOf(key) !== null || !this.canMeasure(engine, model)) return
    this.probing.add(key)
    const label = c.engines.find((e) => e.id === engine)?.label ?? engine
    void this.measureBase(engine, model, label, c)
      .then((b) => {
        if (!b) throw new Error(`${label} reported no token use`)
        const old = this.state.bases![key]
        this.state.bases![key] = { ...b, gap: old?.gap ?? null, gapAt: old?.gapAt ?? null }
        this.save()
      })
      .catch((err) => this.probeProblems.set(key, `${this.now()}\nCouldn't measure it: ${String((err as Error).message).slice(0, 200)}`))
      .finally(() => {
        this.probing.delete(key)
        this.emitEvent({ kind: 'measured', engine, model })
        for (const t of this.state.tests) if (t.engine === engine && t.model === model) void this.pushContext(t).catch(() => undefined)
      })
  }

  /**
   * An engine's own share: Claude Code's own count on an empty test (no model call), or for other engines one
   * small turn on an empty test: its first call's reported use minus the note and prompt.
   */
  private async measureBase(engine: string, model: string, label: string, c: Catalog): Promise<StoredBase | null> {
    const at = this.iso()
    const dest = join(this.d.dir, 'measure', createHash('sha1').update(baseKey(engine, model)).digest('hex').slice(0, 12))
    await this.d.folders.remove(dest).catch(() => undefined)
    await this.d.folders.prepare(dest)
    try {
      const eng = this.engineFor({ engine, model })
      if ('key' in eng && eng.key === 'claude' && this.d.claudeContext) {
        const req = await this.claudeRequest({ name: eng.name, agentId: null, skillsOn: [], mcpsOn: [], work: join(dest, 'work'), sessionId: null, effort: 'low' }, c)
        const r = parseClaudeReport(await this.d.claudeContext(req))
        if (!r) throw new Error('Claude Code gave no breakdown')
        this.learnWindow(model, r.window, "Claude Code's own figure")
        const own = Math.max(0, r.total - r.messages - tokensOf(TEST_NOTE))
        return { tokens: own, how: 'engine', at, basis: `Claude Code's own count (/context) on an empty test, ${at.slice(0, 10)}: its system prompt, built-in tools and built-in skills` }
      }
      let first: number | null = null
      let turnIn: number | null = null
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 5 * 60_000)
      try {
        const out = await this.runTurn({
          engine, model, effort: 'low', agentId: null, skills: {}, mcps: {}, dest, prompt: PROBE_PROMPT, sessionId: null, signal: ctl.signal, c,
          onEvent: (ev) => void (ev.type === 'approval' && ev.answer('no', 'Not now.')),
          onContext: (used) => void (first ??= used),
          onTrace: (s) => void (s.type === 'tokens' && s.scope === 'turn' && (turnIn = s.usage.in)),
        })
        if (first === null && turnIn === null && out.result.error) throw new Error(out.result.error)
      } finally {
        clearTimeout(timer)
      }
      return first !== null
        ? baseFromProbe(first, tokensOf(TEST_NOTE), label, at, 'first model call')
        : baseFromProbe(turnIn, tokensOf(TEST_NOTE), label, at, 'input tokens for a one-line turn')
    } finally {
      await this.d.folders.remove(dest).catch(() => undefined)
    }
  }

  /** Reads Claude Code's own breakdown of a test, in the background; the page hears `context` when it's in. */
  private refreshReport(t: StoredTest, key: string) {
    if (this.reporting.has(t.id)) return
    const job = (async () => {
      const c = await this.catalog()
      const eng = this.engineFor(t)
      const dest = join(this.d.dir, t.id, 'run')
      const work = join(dest, 'work')
      if (!(await this.d.folders.exists(work))) await this.d.folders.prepare(dest)
      const agentInfo = c.agents.find((a) => a.id === t.agent)
      const skillsOn = c.skillFiles.filter((s) => isOn(s.id, agentInfo?.skills ?? [], t.skills))
      const mcpsOn = c.mcpList.filter((m) => isOn(m.id, agentInfo?.mcps ?? [], t.mcps))
      const setupNow = setupKey({ agent: t.agent, engine: t.engine, skillsOn: skillsOn.map((s) => s.id), mcpsOn: mcpsOn.map((m) => m.id) })
      const resume = t.sessionId && t.sessionSetup === setupNow ? t.sessionId : null
      if (t.messages.length && !resume) return null
      const req = await this.claudeRequest({ name: eng.name, agentId: t.agent, skillsOn, mcpsOn, work, sessionId: resume, effort: t.effort, local: 'key' in eng && eng.key === 'local' }, c)
      return parseClaudeReport(await this.d.claudeContext!(req))
    })()
      .catch(() => null)
      .then((r) => {
        if (r && this.state.tests.includes(t) && !this.running.has(t.id)) {
          t.report = r
          t.reportKey = key
          this.learnWindow(t.model, r.window, "Claude Code's own figure")
          this.save()
          void this.pushContext(t).catch(() => undefined)
        }
        return r
      })
      .finally(() => this.reporting.delete(t.id))
    this.reporting.set(t.id, job)
  }

  /** POST /playground/preview: what a test not started yet would have on and how full it would be. */
  async preview(b: any) {
    const c = await this.checkPick(b?.agent, String(b?.engine ?? ''), String(b?.model ?? ''))
    await this.loadListedWindows()
    const t = { agent: b.agent as string, engine: String(b.engine), model: String(b.model), skills: mergeOverrides({}, b?.skills), mcps: mergeOverrides({}, b?.mcps) }
    const agent = c.agents.find((a) => a.id === t.agent) ?? null
    const skills = setupItems(c.skills, agent?.skills ?? [], t.skills)
    const mcps = setupItems(c.mcps, agent?.mcps ?? [], t.mcps)
    let report: ClaudeReport | null = null
    if (t.engine === 'claude' && t.model.startsWith('claude:') && this.d.claudeContext) {
      const key = this.reportKey(t, skills, mcps, 0)
      const cached = this.previews.get(key)
      report = cached && this.now() - cached.at < 600_000 ? cached.report : await this.previewReport(key, t, c)
    }
    return { skills, mcps, context: this.ledger({ engine: t.engine, model: t.model, agent, skills, mcps, messages: [], measured: null, report }, c) }
  }

  private previewReport(key: string, t: { agent: string; engine: string; model: string; skills: Overrides; mcps: Overrides }, c: Catalog): Promise<ClaudeReport | null> {
    const running = this.reporting.get(`preview:${key}`)
    if (running) return running
    const job = (async () => {
      const dest = join(this.d.dir, 'preview', createHash('sha1').update(key).digest('hex').slice(0, 12))
      await this.d.folders.prepare(dest)
      try {
        const agentInfo = c.agents.find((a) => a.id === t.agent)
        const req = await this.claudeRequest({
          name: this.engineFor(t).name, agentId: t.agent, work: join(dest, 'work'), sessionId: null, effort: 'high',
          skillsOn: c.skillFiles.filter((s) => isOn(s.id, agentInfo?.skills ?? [], t.skills)),
          mcpsOn: c.mcpList.filter((m) => isOn(m.id, agentInfo?.mcps ?? [], t.mcps)),
        }, c)
        const r = parseClaudeReport(await this.d.claudeContext!(req))
        if (r) this.learnWindow(t.model, r.window, "Claude Code's own figure")
        return r
      } finally {
        await this.d.folders.remove(dest).catch(() => undefined)
      }
    })()
      .catch(() => null)
      .then((report) => {
        this.previews.set(key, { report, at: this.now() })
        return report
      })
      .finally(() => this.reporting.delete(`preview:${key}`))
    this.reporting.set(`preview:${key}`, job)
    return job
  }

  private async pushContext(t: StoredTest) {
    const v = this.setup(t, await this.catalog())
    this.emitEvent({ test: t.id, kind: 'context', context: v.context, skills: v.skills, mcps: v.mcps })
  }

  private async checkPick(agent: unknown, engine: string, model: string) {
    const c = await this.catalog()
    if (typeof agent !== 'string' || !c.agents.some((a) => a.id === agent)) throw new PlaygroundError(400, 'Pick an agent')
    const e = c.engines.find((x) => x.id === engine)
    if (!e) throw new PlaygroundError(400, `Unknown runtime ${engine}`)
    if (!e.models.some((m) => m.id === model)) throw new PlaygroundError(400, `${e.label} can't run ${model}`)
    return c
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
   * PATCH /playground/tests/:id. A new agent or engine on a test that has messages makes a new test
   * (`created: true`), carrying over the switches.
   */
  async update(id: string, b: any): Promise<{ created: boolean; test: Awaited<ReturnType<Playground['get']>> }> {
    const t = this.test(id)
    // A rename alone: no need for the agent and engine to still be there (the list's ⋯ › Rename).
    if (typeof b?.title === 'string' && b.title.trim() && Object.keys(b).length === 1) {
      Object.assign(t, { title: b.title.trim().slice(0, 80), renamed: true, updatedAt: this.iso() })
      this.save()
      this.emitEvent({ test: id, kind: 'test', summary: this.summary(t) })
      return { created: false, test: await this.get(id) }
    }
    const agent = typeof b?.agent === 'string' ? b.agent : t.agent
    const engine = typeof b?.engine === 'string' ? b.engine : t.engine
    let model = typeof b?.model === 'string' ? b.model : t.model
    if (engine !== t.engine && typeof b?.model !== 'string') {
      const e = (await this.options()).engines.find((x) => x.id === engine)
      model = e?.models[0]?.id ?? model
    }
    await this.checkPick(agent, engine, model)
    const fresh = agent !== t.agent || engine !== t.engine
    if (fresh && t.messages.length) {
      const made = await this.create({
        agent, engine, model, effort: isEffort(b?.effort) ? b.effort : t.effort,
        // The agent's own defaults start over when the agent changes; switches made by hand carry on.
        skills: mergeOverrides(agent === t.agent ? t.skills : {}, b?.skills),
        mcps: mergeOverrides(agent === t.agent ? t.mcps : {}, b?.mcps),
      })
      return { created: true, test: made }
    }
    if (this.running.has(id) && fresh) throw new PlaygroundError(409, 'Wait for the reply, or stop it, before changing the agent or runtime')
    if (agent !== t.agent) {
      t.skills = {}
      t.mcps = {}
    }
    Object.assign(t, { agent, engine, model })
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

  private engineFor(t: { engine: string; model: string }): { key: TestEngineKey; engine: TurnEngine; name: string } | { acp: string; name: string } {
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

  /**
   * The model provider the user set up for Claude Code (domain/claude-provider.ts), for a sandboxed run, whose
   * environment is filtered and whose user settings don't load. Throws, naming it, when it can't be passed on.
   */
  private async provider(): Promise<ClaudeProvider> {
    const p = claudeProvider(this.d.env, (await this.d.claudeSettings?.().catch(() => null)) ?? null)
    if (!p.ok) throw new PlaygroundError(409, p.problem)
    return p.provider
  }

  /** A sandboxed Claude Code run's settings and key: the test sandbox, the provider's own helpers and files fenced off. */
  private claudeSandbox(provider: ClaudeProvider | null): { settings: Record<string, unknown>; apiKey?: string } {
    const settings = { ...claudeTestSettings(this.d.home, [...this.denied(), ...(provider?.denyRead ?? [])]), ...provider?.settings }
    return { settings, ...(provider?.key ? { apiKey: provider.key } : {}) }
  }

  /**
   * Claude Code's request for a test turn (or its /context): the agent file and skills on written into the
   * scratch folder, the MCP servers on, the sandbox.
   */
  private async claudeRequest(o: { name: string; agentId: string | null; skillsOn: readonly FoundSkillFile[]; mcpsOn: readonly { id: string; server: McpServer }[]; work: string; sessionId: string | null; effort: Effort; local?: boolean }, c: Catalog) {
    const agentFile = o.agentId ? c.agentFiles.find((a) => a.id === o.agentId) : undefined
    await this.d.folders.setUp(o.work, agentFile ? { id: agentFile.id, text: testAgentFile(agentFile.markdown) } : null, o.skillsOn.map((s) => ({ id: s.id, folder: s.folder })))
    const mcp = claudeMcpConfig(o.mcpsOn, this.d.keyValue)
    if (mcp.missing.length) throw new Error(`An MCP server is missing a key: ${mcp.missing.join('; ')}. Add it on the MCP page, or switch that server off.`)
    // A local model keeps its own endpoint; Claude itself goes wherever the user's Claude Code goes.
    const provider = o.local ? null : await this.provider()
    return {
      model: o.name, effort: o.effort, mode: 'acceptEdits' as const, sessionId: o.sessionId, cwd: o.work,
      ...(agentFile ? { agent: agentFile.id } : {}),
      appendSystemPrompt: TEST_NOTE,
      sandbox: {
        ...this.claudeSandbox(provider),
        env: { ...runEnv(this.d.env), ...provider?.env, ...mcp.env },
        settingSources: 'project',
        ...(o.mcpsOn.length ? { mcpServers: mcp.servers } : {}),
      },
    }
  }

  /** One turn on an engine in `dest` (its scratch folder is dest/work), with the agent, skills and MCPs given. */
  private async runTurn(o: {
    engine: string; model: string; effort: Effort; agentId: string | null; skills: Overrides; mcps: Overrides
    dest: string; prompt: string; sessionId: string | null; signal: AbortSignal; c: Catalog
    onEvent: TurnRequest['onEvent']; onContext(used: number): void; onTrace(s: TraceSignal): void
  }): Promise<{ result: TurnResult; setupNow: string; local: boolean; name: string }> {
    const { c } = o
    const eng = this.engineFor(o)
    const work = join(o.dest, 'work')
    const agentInfo = o.agentId ? c.agents.find((a) => a.id === o.agentId) : undefined
    const skillsOn = c.skillFiles.filter((s) => isOn(s.id, agentInfo?.skills ?? [], o.skills))
    const mcpsOn = c.mcpList.filter((m) => isOn(m.id, agentInfo?.mcps ?? [], o.mcps))
    const setupNow = setupKey({ agent: o.agentId ?? '', engine: o.engine, skillsOn: skillsOn.map((s) => s.id), mcpsOn: mcpsOn.map((m) => m.id) })
    const label = c.engines.find((e) => e.id === o.engine)?.label ?? o.engine
    const onTrace = (s: TraceSignal) => {
      if (s.type === 'usage') {
        o.onContext(s.used)
        if (s.size > 0) this.learnWindow(o.model, s.size, `${label} reported it`)
      }
      o.onTrace(s)
    }
    const local = 'key' in eng && (eng.key === 'local' || eng.key === 'codexLocal')
    const base = { history: [], effort: o.effort, signal: o.signal, onEvent: o.onEvent, onContext: o.onContext, timeoutMs: this.d.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS }
    if ('acp' in eng) {
      const opened = await this.d.acp!.engine(eng.acp, o.dest)
      try {
        // The role and the note go the way a worker's do on this engine (RegistryAcp: with the first message, or as
        // the session's instructions); one that takes none gets the note in the message, as before.
        const told = this.takesInstructions(eng.acp)
          ? { prompt: o.prompt, appendSystemPrompt: TEST_NOTE, ...(o.agentId ? { agent: o.agentId } : {}) }
          : { prompt: `${TEST_NOTE}\n\n${o.prompt}` }
        const result = await opened.engine.run({ ...base, ...told, model: eng.name, mode: opened.mode, sessionId: null, cwd: work, onTrace })
        return { result, setupNow, local, name: eng.name }
      } finally {
        await opened.close().catch(() => undefined)
      }
    }
    if (eng.key === 'codex' || eng.key === 'codexLocal') {
      const mcp = codexMcpConfig(mcpsOn, this.d.keyValue)
      const settings = { ...codexRunConfig(this.d.home, { copy: work, runHome: join(o.dest, CODEX_RUN_HOME) }, this.denied()), mcp_servers: mcp.config }
      const result = await eng.engine.run({
        ...base, prompt: o.prompt, model: eng.name, mode: 'acceptEdits', sessionId: null, cwd: work, ...(o.agentId ? { agent: o.agentId } : {}), appendSystemPrompt: TEST_NOTE,
        sandbox: { settings, env: { ...runEnv(this.d.env), ...mcp.env }, skillsOff: c.skillFiles.filter((s) => !skillsOn.includes(s)).map((s) => s.id) },
        onTrace,
      })
      return { result, setupNow, local, name: eng.name }
    }
    const req = await this.claudeRequest({ name: eng.name, agentId: o.agentId, skillsOn, mcpsOn, work, sessionId: o.sessionId, effort: o.effort, local: eng.key === 'local' }, c)
    const result = await eng.engine.run({ ...base, ...req, prompt: o.prompt, onTrace })
    return { result, setupNow, local, name: eng.name }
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
    // A first turn on a test Claude Code reported on: what its real first call adds to its own breakdown.
    let firstReport: ClaudeReport | null = null
    if (before === null) {
      const v = await this.get(id).catch(() => null)
      const p = v?.context.parts
      setupTokens = p ? p.always + p.mcps + p.skills : 0
      if (t.messages.length === 1 && t.report && v) firstReport = t.reportKey === this.reportKey(t, v.skills, v.mcps, 0) ? t.report : null
    }
    let firstCall: number | null = null
    let lastCall: number | null = null
    let model: string | undefined
    let tokens: CallTokens | null = null
    let tokensModel: string | undefined
    let reported: number | undefined
    let local = false
    let error: string | null = null
    let final = ''
    let sentPrompt = prompt
    try {
      const problem = await this.d.sandbox.problem()
      if (problem) throw new Error(problem)
      const c = await this.catalog()
      const eng = this.engineFor(t)
      const dest = join(this.d.dir, t.id, 'run')
      const work = join(dest, 'work')
      if (!(await this.d.folders.exists(work))) {
        this.emitEvent({ test: id, kind: 'step', replyId, step: { tool: 'setup', text: '', label: 'Making a scratch folder', kind: 'other' } })
        await this.d.folders.prepare(dest)
      }
      const agentInfo = c.agents.find((a) => a.id === t.agent)
      const skillsOn = c.skillFiles.filter((s) => isOn(s.id, agentInfo?.skills ?? [], t.skills))
      const mcpsOn = c.mcpList.filter((m) => isOn(m.id, agentInfo?.mcps ?? [], t.mcps))
      const setupNow = setupKey({ agent: t.agent, engine: t.engine, skillsOn: skillsOn.map((s) => s.id), mcpsOn: mcpsOn.map((m) => m.id) })
      // A changed setup (or an engine without sessions here) starts again with the chat so far handed over.
      const resume = 'key' in eng && (eng.key === 'claude' || eng.key === 'local') && t.sessionId && t.sessionSetup === setupNow ? t.sessionId : null
      const history = t.messages.slice(0, -1)
      sentPrompt = resume ? prompt : handoverPrompt(history, prompt, agentInfo?.name ?? t.agent)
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
        firstCall ??= used
        lastCall = used
      }
      const onTrace = (s: TraceSignal) => {
        if (s.type === 'tokens') {
          tokens = addTokens(tokens, s.usage)
          if (s.model) tokensModel = s.model
        }
      }
      const out = await this.runTurn({
        engine: t.engine, model: t.model, effort: t.effort, agentId: t.agent, skills: t.skills, mcps: t.mcps,
        dest, prompt: sentPrompt, sessionId: resume, signal: ctl.signal, c, onEvent, onContext, onTrace,
      })
      const result = out.result
      local = out.local
      final = result.text
      reported = result.costUsd
      tokensModel ??= out.name
      if (result.error) error = ctl.signal.aborted ? null : result.error
      t.sessionId = result.sessionLost ? null : result.sessionId
      t.sessionSetup = setupNow
    } catch (err) {
      error = (err as Error).message
    } finally {
      this.running.delete(id)
    }
    if (firstReport && firstCall !== null) this.learnGap(t, firstCall - (firstReport.total - firstReport.messages + estimateTokens(sentPrompt.length)))
    // A first turn grows from what was there before the message: the real first call less the message.
    if (before === null && firstCall !== null) setupTokens = Math.max(0, firstCall - estimateTokens(sentPrompt.length))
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
        // At API prices: Claude Code's own figure, else tokens × the price table; null when unknown.
        costUsd: turnCost({ local, reported, tokens, model: model ?? tokensModel }),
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

  /** Keeps what Claude Code's real first call had beyond its own breakdown, for this model's later reports. */
  private learnGap(t: StoredTest, gap: number) {
    const b = this.state.bases![baseKey(t.engine, t.model)]
    if (!b) return
    b.gap = gap
    b.gapAt = this.iso()
    this.save()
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
      const provider = await this.provider()
      const dest = join(this.d.dir, h.id, 'run')
      const work = join(dest, 'work')
      if (!(await this.d.folders.exists(work))) await this.d.folders.prepare(dest)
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
        sandbox: { ...this.claudeSandbox(provider), env: { ...runEnv(this.d.env), ...provider.env }, settingSources: '' },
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
