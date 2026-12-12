// Insights experiments: re-run a finished worker job from its brief under changed setups and compare.
// Every run works in a throwaway copy (RunWorkspace) inside the engine's OS sandbox (no network, writes only
// in the copy, no MCP servers, hooks or keys), answers every permission prompt "no", is capped in time and
// output tokens, can be stopped, and its copy is deleted when it ends. Applying a winning instruction line
// changes a role only after the user confirmed the exact diff, and is recorded with an undo.
// DESIGN-experiments.md.

import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  CODEX_RUN_HOME, ExperimentError, RUN_ENDED, capsFor, claudeRunSettings, codexRunConfig, estimateTokens, skillsOff, lineDiff, marks, parseRunsPer, parseSetups, parseVerdict, plannedRuns,
  runEnv, runPrompt, setupLabel, setupNumbers, textHash, verdictPrompt, withLine, withoutLine,
  type Experiment, type Original, type Run, type RunFix, type Setup, type SetupId, type SetupNumbers,
} from '../domain/experiments.ts'
import { agentOfEngine, parseModelId, turnEngine, type TurnEngineKey } from '../domain/models.ts'
import type { Span, TextRef, Trace } from '../domain/traces.ts'
import type { Scorecard } from '../domain/insights-checks.ts'
import type { OneShot, RunScores, RunWorkspace, SandboxCheck, SandboxedAgents, TurnEngine } from '../ports.ts'
import type { TraceCollector } from './trace-collector.ts'

interface Doc<T> {
  read(): T | null
  write(v: T): void
}

/** The worker chat a job came from, as far as a re-run needs it. */
export interface JobChat {
  folder: string
  agent: string
  model: string
  effort: 'low' | 'medium' | 'high'
}

export interface ExperimentsDeps {
  doc: Doc<{ experiments: Experiment[] }>
  /** Where run copies go: a folder of this hub's own under the system temp folder, outside its state. */
  dir: string
  /** Folders a run never reads besides the usual secrets: the hub's state and config. */
  denyRead: string[]
  home: string
  env: Readonly<Record<string, string | undefined>>
  trace: (id: string) => { trace: Trace; spans: Span[] } | null
  /** Recent finished worker jobs (newest first). */
  jobs: (q: string | undefined) => Trace[]
  chat: (chatId: string) => JobChat | null
  text: (ref: TextRef | null) => Promise<string | null>
  /**
   * The engines whose OS sandbox the hub turns on: Claude Code's CLI (on Claude or local models) and Codex's
   * CLI started directly (on its own or local models). Never an ACP route.
   */
  engines: Partial<Record<RunEngineKey, TurnEngine>>
  /** Added ACP agents, each run's whole agent process inside Limeade's own OS sandbox; absent: refused. */
  agents?: SandboxedAgents | null
  hasRole: (role: string) => Promise<boolean>
  roleFile: { read(role: string): Promise<string>; write(role: string, text: string): Promise<void> }
  workspace: RunWorkspace
  sandbox: SandboxCheck
  collector?: TraceCollector | null
  /** The checks worker's scorecards; null until it's on this hub. */
  scores?: RunScores | null
  /** The judge's one-shot call for the comparison (Claude models). */
  oneShot?: OneShot | null
  /** The judge model the checks use ("claude:haiku"), or null when there's none. */
  judgeModel?: () => Promise<string | null>
  models: () => Promise<{ id: string; label: string; available: boolean }[]>
  roles: () => Promise<{ id: string; name: string }[]>
  skills: () => Promise<string[]>
  notify?: (title: string, body: string) => void
  now?: () => number
  concurrency?: number
  /** How long the trace store takes to save the runs' last spans (its flush). */
  flushWaitMs?: number
  /** How long to wait for judge scores before comparing without them. */
  judgeWaitMs?: number
  log?: (line: string) => void
}

/** The engines a run can go to. */
export const RUN_ENGINES = ['claude', 'local', 'codex', 'codexLocal'] as const
export type RunEngineKey = (typeof RUN_ENGINES)[number]
const isRunEngine = (k: TurnEngineKey | null): k is RunEngineKey => (RUN_ENGINES as readonly string[]).includes(k ?? '')

interface Live {
  ctl: AbortController
  capped: boolean
  /** Output tokens so far, per model call. */
  calls: Map<string, number>
  tokensOut: number
  step: string | null
}

/** "Sonnet" for "claude:sonnet"; a model the list doesn't have (offline) by its own name. */
const modelLabelOf = (models: { id: string; label: string }[], id: string) => models.find((m) => m.id === id)?.label ?? id.replace(/^[a-z]+:/, '')

const withoutSkills = ({ skills: _s, ...o }: Original & { skills: string[] }): Original => o

const RESTARTED = 'Stopped: the hub restarted while it ran.'

/** "Codex isn't signed in…" and what the card offers, from an engine's error. */
export function runFailure(message: string): { error: string; fix: RunFix } {
  if (/sign(ed)? ?in|log ?in|auth|401|credential|expired|token/i.test(message)) return { error: `The engine isn't signed in on this computer, so the run stopped before it began (${message.slice(0, 120)}).`, fix: 'sign-in' }
  if (/sandbox/i.test(message)) return { error: `The sandbox couldn't start, so the run didn't (${message.slice(0, 160)}).`, fix: 'settings' }
  return { error: message.slice(0, 240), fix: 'retry' }
}

export class Experiments extends EventEmitter {
  private d: ExperimentsDeps
  private live = new Map<string, Live>() // "<experiment>/<run>"
  private running = 0
  private emitTimer: NodeJS.Timeout | null = null
  private changed = new Set<string>()

  constructor(d: ExperimentsDeps) {
    super()
    this.d = d
  }

  private now() {
    return this.d.now?.() ?? Date.now()
  }

  private all(): Experiment[] {
    const x = this.d.doc.read()?.experiments
    return Array.isArray(x) ? x : []
  }

  private save(e: Experiment) {
    const all = this.all()
    const i = all.findIndex((x) => x.id === e.id)
    if (i < 0) all.unshift(e)
    else all[i] = e
    this.d.doc.write({ experiments: all.slice(0, 200) })
    this.changedOne(e.id)
  }

  /** Live news for the app, at most every 2 s. */
  private changedOne(id: string) {
    this.changed.add(id)
    this.emitTimer ??= setTimeout(() => {
      this.emitTimer = null
      this.emit('experiment', { ids: [...this.changed] })
      this.changed.clear()
    }, 2000)
    this.emitTimer.unref?.()
  }

  get(id: string): Experiment {
    const e = this.all().find((x) => x.id === id)
    if (!e) throw new ExperimentError(404, 'No such experiment')
    return this.withLive(e)
  }

  private withLive(e: Experiment): Experiment {
    return {
      ...e,
      runs: e.runs.map((r) => {
        const l = this.live.get(`${e.id}/${r.id}`)
        return l ? { ...r, step: l.step, calls: l.calls.size, tokensOut: l.tokensOut } : r
      }),
    }
  }

  /** Null when runs can be fenced in here; else why not (the list shows it). */
  sandboxProblem(): Promise<string | null> {
    return this.d.sandbox.problem()
  }

  list(): Experiment[] {
    return this.all().map((e) => this.withLive(e))
  }

  // ---------- at hub start ----------

  /** Runs a stopped hub left: marked stopped, their turns killed, every leftover copy deleted. */
  async start(): Promise<void> {
    for (const e of this.all()) {
      if (e.runs.every((r) => RUN_ENDED.includes(r.status))) continue
      const at = this.now()
      for (const r of e.runs) {
        if (RUN_ENDED.includes(r.status)) continue
        const handle = (r as Run & { handle?: string }).handle
        if (handle) this.kill(handle)
        Object.assign(r, { status: 'stopped', endedAt: at, error: RESTARTED, fix: 'retry' })
      }
      e.status = 'stopped'
      e.ended = at
      this.save(e)
    }
    await fs.rm(this.d.dir, { recursive: true, force: true }).catch(() => undefined)
  }

  /** Ends a turn an earlier hub started (it outlives the hub): pick it up with its signal already aborted. */
  private kill(handle: string) {
    const ctl = new AbortController()
    ctl.abort()
    for (const engine of Object.values(this.d.engines)) {
      void engine?.reattach?.(handle, { prompt: '', history: [], model: '', effort: 'low', mode: 'acceptEdits', sessionId: null, signal: ctl.signal, onEvent: () => {} }).catch(() => null)
    }
    void this.d.agents?.kill?.(handle).catch(() => null)
  }

  // ---------- picking a job and setups ----------

  /** Finished worker jobs that can be re-run: they have a brief and their chat (folder) still exists. */
  async jobs(q?: string): Promise<{ traceId: string; title: string; durationMs: number; llmCalls: number; tokensOut: number; judge: number | null; checks: string | null }[]> {
    const out = []
    for (const t of this.d.jobs(q)) {
      if (t.end == null || !t.ref || !t.chat || !this.d.chat(t.chat)) continue
      const card = await this.scorecard(t.traceId)
      out.push({
        traceId: t.traceId, title: t.title, durationMs: t.end - t.start, llmCalls: t.llmCalls, tokensOut: t.tokensOut,
        judge: card?.judge?.state === 'done' ? card.judge.score : null,
        checks: card?.summary ? `${card.summary.passed}/${card.summary.total}` : null,
      })
      if (out.length >= 30) break
    }
    return out
  }

  private original(traceId: string): Original & { skills: string[] } {
    if (typeof traceId !== 'string' || traceId.startsWith('exp:')) throw new ExperimentError(400, 'Pick a worker job to re-run')
    const got = this.d.trace(traceId)
    const t = got?.trace
    if (!t || t.kind !== 'job') throw new ExperimentError(404, 'That job is no longer in Insights')
    if (t.end == null) throw new ExperimentError(409, 'That job is still running; pick it once it ends')
    if (!t.ref) throw new ExperimentError(409, "That job has no brief recorded, so it can't be re-run")
    const chat = t.chat ? this.d.chat(t.chat) : null
    if (!chat) throw new ExperimentError(409, "That job's chat was deleted, so its folder isn't known")
    const recorded = got!.spans.find((s) => s.op === 'job')?.attrs?.startCommit
    return {
      traceId, title: t.title || 'Worker job', chatId: t.chat!, folder: chat.folder, role: t.role, engine: chat.agent, model: chat.model,
      start: t.start, durationMs: t.end - t.start, llmCalls: t.llmCalls, tokensOut: t.tokensOut,
      startCommit: typeof recorded === 'string' ? recorded : null, commitGuess: typeof recorded !== 'string',
      ref: t.ref, effort: chat.effort, skills: t.skills,
    }
  }

  /** What the setup screen offers, the caps and the estimate for a job. */
  async options(traceId: string): Promise<unknown> {
    const o = this.original(traceId)
    const [models, roles, skills, problem, judge] = await Promise.all([this.d.models(), this.d.roles(), this.d.skills(), this.d.sandbox.problem(), this.d.judgeModel?.() ?? null])
    // Each model with the engines that can run it sandboxed (a local model: Claude Code and Codex); an added
    // agent's on that agent, with why not when it can't be fenced in.
    const usable = []
    for (const m of models) {
      const agent = this.engineFor(m.id).agent
      if (agent) {
        const refused = await this.d.agents!.problem(agent)
        usable.push({ ...m, engines: [agent], ...(refused ? { available: false, refused } : {}) })
      } else {
        const engines = this.enginesFor(m.id)
        if (engines.length) usable.push({ ...m, engines })
      }
    }
    const originalRefused = await this.refusal(o.model, o.engine)
    return {
      original: { traceId, title: o.title, role: o.role, model: o.model, modelLabel: models.find((m) => m.id === o.model)?.label ?? o.model, durationMs: o.durationMs, llmCalls: o.llmCalls, tokensOut: o.tokensOut, skills: o.skills },
      // Each model with the engines that can run it sandboxed (a local model: Claude Code and Codex).
      models: usable,
      engine: o.engine,
      roles,
      skills: [...new Set([...o.skills, ...skills])],
      caps: capsFor(o),
      sandbox: problem,
      originalRunnable: !originalRefused,
      originalRefused,
      judgeModel: judge,
      judgeLabel: judge ? modelLabelOf(models, judge) : null,
      checks: !!this.d.scores,
    }
  }

  async estimate(traceId: string, runs: number, judge: boolean): Promise<unknown> {
    const o = this.original(traceId)
    let judgeTokens: { tokensIn: number; tokensOut: number; model: string | null; plan: string | null } | null = null
    if (judge && this.d.scores) {
      try {
        const e = await this.d.scores.estimate([traceId], (await this.d.judgeModel?.()) ?? null)
        judgeTokens = { tokensIn: e.tokensIn * (runs + 1), tokensOut: e.tokensOut * (runs + 1), model: e.model, plan: e.plan }
      } catch {}
    }
    return { runs, original: o.tokensOut, tokensOut: estimateTokens(o, runs), judge: judgeTokens, caps: capsFor(o) }
  }

  /**
   * Which engine runs a model sandboxed for an agent ("claude", "codex"): Claude Code's or Codex's CLI. A
   * local model runs on the agent asked for; Claude's and Codex's own models on their own agent.
   */
  private engineFor(modelId: string, agent?: string): { engine?: TurnEngine; key?: RunEngineKey; name?: string; agent?: string; error?: string } {
    const p = parseModelId(modelId)
    if (!p) return { error: `Unknown model ${modelId}` }
    // An added ACP agent: its whole process goes into Limeade's own OS sandbox (SandboxedAgents).
    if (p.engine === 'agent') return this.d.agents ? { agent: p.agent!, name: p.name } : { error: "Added agents can't run experiments on this hub" }
    const who = p.engine === 'local' ? (agent === 'codex' ? 'codex' : 'claude') : p.engine
    const key = turnEngine(who, p)
    if (!isRunEngine(key)) return { error: "Experiments run on Claude Code, Codex and added ACP agents: the runtimes Limeade can fence in with an OS sandbox" }
    const engine = this.d.engines[key]
    const what = { claude: 'Claude Code', local: 'Local models on Claude Code', codex: 'Codex', codexLocal: 'Local models on Codex' }[key]
    return engine ? { engine, key, name: p.name } : { error: `${what} ${key.startsWith('local') ? "aren't" : "isn't"} set up on this hub` }
  }

  /** Why a model can't run an experiment here (on that agent), or null. */
  private async refusal(modelId: string, agent?: string): Promise<string | null> {
    const e = this.engineFor(modelId, agent)
    if (e.error) return e.error
    return e.agent ? this.d.agents!.problem(e.agent) : null
  }

  /** The agents that can run a model sandboxed here. */
  private enginesFor(modelId: string): string[] {
    return ['claude', 'codex'].filter((a) => this.engineFor(modelId, a).engine && (parseModelId(modelId)?.engine === 'local' || parseModelId(modelId)?.engine === a))
  }

  /** The agent a setup runs on: the one asked for, else the original's (when it can run the model), else the model's own. */
  private agentOf(s: Setup, from: Original): string {
    if (s.engine) return s.engine
    if (s.kind !== 'model') return from.engine
    return parseModelId(s.model!)?.engine === 'local' && from.engine === 'codex' ? 'codex' : 'claude'
  }

  // ---------- running ----------

  async create(body: any): Promise<Experiment> {
    const o = this.original(body?.traceId)
    const setups = parseSetups(body?.setups, o)
    const runsPer = parseRunsPer(body?.runsPer)
    const problem = await this.d.sandbox.problem()
    if (problem) throw new ExperimentError(409, problem)
    for (const s of setups) {
      if (s.kind === 'original') continue
      const refused = await this.refusal(s.model ?? o.model, this.agentOf(s, o))
      if (refused) throw new ExperimentError(409, `Setup ${s.id}: ${refused}`)
      if (s.kind === 'skill' && !s.skill!.on && this.engineFor(o.model, o.engine).agent) throw new ExperimentError(409, `Setup ${s.id}: turning a skill off doesn't work on an added agent`)
      if (s.kind === 'role' && !(await this.d.hasRole(s.role!))) throw new ExperimentError(400, `Setup ${s.id}: there's no role ${s.role}`)
    }
    const commit = o.startCommit ?? (await this.d.workspace.startCommit(o.folder, o.start))
    const models = await this.d.models().catch(() => [])
    const label = (s: Setup) => setupLabel(s, (id) => modelLabelOf(models, id), (r) => r)
    const asked = typeof body?.asked === 'string' && body.asked.trim() ? body.asked.trim().slice(0, 300) : null
    const e: Experiment = {
      id: randomUUID().slice(0, 8),
      // What differs first, so it survives the list's one-line cut.
      title: `${setups.slice(1).map(label).join(' vs ')} · ${o.title}`.slice(0, 120),
      asked,
      from: { ...withoutSkills(o), startCommit: commit, commitGuess: !o.startCommit },
      setups,
      runsPer,
      judge: body?.judge === true,
      judgeModel: (await this.d.judgeModel?.()) ?? null,
      runs: plannedRuns(setups, runsPer),
      created: this.now(),
      ended: null,
      status: 'running',
      verdict: null,
      verdictError: null,
      applied: [],
    }
    this.save(e)
    this.pump()
    return this.get(e.id)
  }

  /** Starts queued runs while there's room (two at once by default). */
  private pump() {
    const max = this.d.concurrency ?? 2
    for (const e of this.all()) {
      if (e.status !== 'running') continue
      for (const r of e.runs) {
        if (this.running >= max) return
        if (r.status !== 'queued') continue
        r.status = 'preparing'
        r.startedAt = this.now()
        this.save(e)
        this.running++
        void this.runOne(e.id, r.id).finally(() => {
          this.running--
          this.pump()
        })
      }
    }
  }

  private update(id: string, runId: string, change: (r: Run, e: Experiment) => void): Experiment {
    const e = this.all().find((x) => x.id === id)!
    const r = e.runs.find((x) => x.id === runId)!
    change(r, e)
    this.save(e)
    return e
  }

  private async runOne(id: string, runId: string): Promise<void> {
    const key = `${id}/${runId}`
    const live: Live = { ctl: new AbortController(), capped: false, calls: new Map(), tokensOut: 0, step: 'Copying the folder' }
    this.live.set(key, live)
    const e0 = this.all().find((x) => x.id === id)!
    const from = e0.from
    const setup = e0.setups.find((s) => s.id === e0.runs.find((r) => r.id === runId)!.setup)!
    const dest = join(this.d.dir, id, runId)
    const caps = capsFor(from)
    let ending: Partial<Run> = {}
    let box: { close(): Promise<void> } | null = null
    try {
      const problem = await this.d.sandbox.problem()
      if (problem) throw Object.assign(new Error(problem), { fix: 'settings' as RunFix })
      const eng = this.engineFor(setup.model ?? from.model, this.agentOf(setup, from))
      const refused = await this.refusal(setup.model ?? from.model, this.agentOf(setup, from))
      if (refused) throw Object.assign(new Error(refused), { fix: 'settings' as RunFix })
      const brief = await this.d.text(from.ref ?? null)
      if (!brief) throw Object.assign(new Error("The job's brief can't be read any more"), { fix: 'retry' as RunFix })
      await this.d.workspace.prepare(from.folder, from.startCommit, dest)
      if (live.ctl.signal.aborted) throw Object.assign(new Error('Stopped'), { stopped: true })
      // An added agent: its whole process goes into Limeade's OS sandbox, set up in the run's folder.
      let engine = eng.engine
      let mode: 'auto' | 'acceptEdits' = 'acceptEdits'
      if (eng.agent) {
        const opened = await this.d.agents!.engine(eng.agent, dest).catch((err: Error) => {
          throw Object.assign(new Error(`The sandbox couldn't be set up, so the run didn't start: ${err.message}`), { fix: 'settings' as RunFix })
        })
        box = opened
        engine = opened.engine
        mode = opened.mode
      }
      if (live.ctl.signal.aborted) throw Object.assign(new Error('Stopped'), { stopped: true })
      const traceId = `exp:${id}:${runId}`
      const role = setup.kind === 'role' ? setup.role! : from.role
      const at = this.now()
      this.update(id, runId, (r) => Object.assign(r, { status: 'running', traceId }))
      live.step = 'Starting'
      const tap = this.d.collector?.turn({
        chatId: traceId, kind: 'experiment', key: runId, at, agent: eng.agent ?? agentOfEngine(eng.key!), model: eng.name!, effort: from.effort ?? 'medium', role, startedBy: 'experiment', sessionId: null,
        experiment: { traceId, title: `${from.title} · ${runId}`, folder: from.folder, ref: from.ref ?? null },
      }) ?? null
      const result = await engine!.run({
        prompt: brief,
        history: [],
        model: eng.name!,
        effort: from.effort ?? 'medium',
        mode,
        sessionId: null,
        cwd: join(dest, 'work'),
        ...(role ? { agent: role } : {}),
        appendSystemPrompt: runPrompt(setup),
        // The engine's own sandbox; an added agent is already inside Limeade's.
        ...(eng.agent ? {} : { sandbox: {
          settings: eng.key === 'codex' || eng.key === 'codexLocal'
            ? codexRunConfig(this.d.home, { copy: join(dest, 'work'), runHome: join(dest, CODEX_RUN_HOME) }, this.d.denyRead)
            : claudeRunSettings(this.d.home, setup, this.d.denyRead),
          env: runEnv(this.d.env),
          skillsOff: skillsOff(setup),
        } }),
        timeoutMs: caps.timeMs,
        signal: live.ctl.signal,
        onEvent: (ev) => {
          tap?.event(ev)
          // Nobody answers a run's prompts: whatever needs a yes doesn't happen.
          if (ev.type === 'approval') ev.answer('no', 'Experiment runs work without asking; carry on without this.')
          if (ev.type === 'step') live.step = ev.step.label ?? null
        },
        ...(tap ? { onTrace: tap.signal } : {}),
        onUsage: (u) => {
          live.tokensOut += u.out - (live.calls.get(u.call) ?? 0)
          live.calls.set(u.call, Math.max(u.out, live.calls.get(u.call) ?? 0))
          if (live.tokensOut > caps.tokens && !live.capped) {
            live.capped = true
            live.ctl.abort()
          }
          this.changedOne(id)
        },
        onStart: (handle) => this.update(id, runId, (r) => Object.assign(r, { handle })),
      })
      tap?.end({ error: result.error ?? null, stopped: live.ctl.signal.aborted, sessionId: result.sessionId })
      const timedOut = !!result.error && /time ?limit|timed out/i.test(result.error)
      if (live.capped || timedOut) ending = { status: 'capped', error: live.capped ? `Stopped at its cap of ${caps.tokens >= 10_000 ? `${Math.round(caps.tokens / 1000)}k` : caps.tokens.toLocaleString('en-US')} output tokens.` : `Stopped at its time cap of ${Math.round(caps.timeMs / 60_000)} min.`, fix: null }
      else if (live.ctl.signal.aborted) ending = { status: 'stopped', error: null, fix: 'retry' }
      else if (result.error) ending = { status: 'failed', ...runFailure(result.error) }
      else ending = { status: 'done', error: null, fix: null }
      ending.diffStat = await this.d.workspace.diffStat(dest, from.startCommit)
    } catch (err) {
      const x = err as Error & { fix?: RunFix; stopped?: boolean }
      ending = x.stopped || live.ctl.signal.aborted ? { status: 'stopped', error: null, fix: 'retry' } : { status: 'failed', error: x.message.slice(0, 240), fix: x.fix ?? runFailure(x.message).fix }
    } finally {
      await box?.close().catch(() => undefined)
      await this.d.workspace.remove(dest).catch((err) => this.d.log?.(`experiments: couldn't delete ${dest}: ${(err as Error).message}`))
      this.live.delete(key)
      const e = this.update(id, runId, (r) => Object.assign(r, ending, { endedAt: this.now(), step: null, calls: live.calls.size, tokensOut: live.tokensOut }))
      if (e.runs.every((r) => RUN_ENDED.includes(r.status))) {
        await fs.rm(join(this.d.dir, id), { recursive: true, force: true }).catch(() => undefined)
        void this.finish(id).catch((err) => this.d.log?.(`experiments: ${(err as Error).message}`))
      }
    }
  }

  /** Stops every running run and drops the queue. */
  stop(id: string): Experiment {
    const e = this.all().find((x) => x.id === id)
    if (!e) throw new ExperimentError(404, 'No such experiment')
    for (const r of e.runs) {
      if (r.status === 'queued') Object.assign(r, { status: 'stopped', endedAt: this.now(), fix: 'retry' })
      this.live.get(`${id}/${r.id}`)?.ctl.abort()
    }
    e.status = 'stopped'
    if (e.runs.every((r) => RUN_ENDED.includes(r.status))) e.ended = this.now()
    this.save(e)
    return this.get(id)
  }

  /** Runs a failed, stopped or capped run again. */
  retry(id: string, runId: string): Experiment {
    const e = this.all().find((x) => x.id === id)
    const r = e?.runs.find((x) => x.id === runId)
    if (!e || !r) throw new ExperimentError(404, 'No such run')
    if (!['failed', 'stopped', 'capped'].includes(r.status)) throw new ExperimentError(409, 'Only a run that failed or was stopped can be retried')
    Object.assign(r, { status: 'queued', traceId: null, startedAt: null, endedAt: null, error: null, fix: null, step: null, calls: 0, tokensOut: 0, diffStat: null })
    Object.assign(e, { status: 'running', ended: null, verdict: null, verdictError: null })
    this.save(e)
    this.pump()
    return this.get(id)
  }

  /** All runs ended: score them, ask the judge for the comparison, ring the bell. */
  private async finish(id: string) {
    // The runs' last spans reach the trace store at its next flush (every second).
    await new Promise((r) => setTimeout(r, this.d.flushWaitMs ?? 2500))
    let e = this.all().find((x) => x.id === id)!
    e.ended = this.now()
    if (e.status === 'running') e.status = 'done'
    this.save(e)
    const traces = e.runs.filter((r) => r.traceId && r.status !== 'failed').map((r) => r.traceId!)
    const scores = this.d.scores
    if (scores) {
      for (const t of traces) await Promise.resolve(scores.runChecks(t)).catch(() => undefined)
      // The original may have ended before checks existed: check it too, so A compares.
      if (!(await this.scorecard(e.from.traceId))?.summary) await Promise.resolve(scores.runChecks(e.from.traceId)).catch(() => undefined)
      if (e.judge) {
        const original = await this.scorecard(e.from.traceId)
        const toJudge = [...traces, ...(original?.judge ? [] : [e.from.traceId])]
        for (const t of toJudge) await Promise.resolve(scores.judge(t, { model: e.judgeModel })).catch(() => undefined)
        await this.settle([...traces, e.from.traceId])
      }
    }
    if (e.judge) await this.askVerdict(id)
    e = this.all().find((x) => x.id === id)!
    const done = e.runs.filter((r) => r.status === 'done').length
    this.d.notify?.('Experiment finished', `${e.title}: ${done} of ${e.runs.length} runs done${e.verdict?.winner ? ` · winner ${e.verdict.winner}` : ''}`)
  }

  /** Waits (a while) for the judge's queued scores to finish. */
  private async settle(traceIds: string[]) {
    const until = this.now() + (this.d.judgeWaitMs ?? 10 * 60_000)
    while (this.now() < until) {
      const cards = await Promise.all(traceIds.map((t) => this.scorecard(t)))
      if (cards.every((c) => !c?.judge || c.judge.state === 'done' || c.judge.state === 'error' || (c.judge.state === 'queued' && c.judge.error))) return
      await new Promise((r) => setTimeout(r, 5000))
    }
  }

  private async scorecard(traceId: string): Promise<Scorecard | null> {
    try {
      return (await this.d.scores?.scorecard(traceId)) ?? null
    } catch {
      return null
    }
  }

  private async askVerdict(id: string) {
    const e = this.all().find((x) => x.id === id)!
    const model = e.judgeModel ?? (await this.d.judgeModel?.()) ?? null
    const p = model ? parseModelId(model) : null
    let verdict = null
    let error: string | null = null
    if (!this.d.oneShot || !p || p.engine !== 'claude') error = 'No Claude judge model here, so there is no summary; the numbers still compare.'
    else {
      try {
        const { columns, failed } = await this.compare(e)
        const text = await this.d.oneShot.complete({ model: p.name, effort: 'low', system: 'You compare runs of the same job and answer only JSON.', prompt: verdictPrompt(e, columns, failed), json: true })
        verdict = parseVerdict(text, e, model!, this.now())
        if (!verdict) error = "The judge's answer couldn't be read; the numbers still compare."
      } catch (err) {
        error = `The judge couldn't run (${(err as Error).message.slice(0, 160)}); the numbers still compare.`
      }
    }
    const fresh = this.all().find((x) => x.id === id)!
    fresh.verdict = verdict
    fresh.verdictError = error
    this.save(fresh)
  }

  // ---------- comparing ----------

  /** The compare table (32) and the judge detail (33). */
  async compare(e: Experiment): Promise<{ columns: SetupNumbers[]; marks: ReturnType<typeof marks>; failed: Record<string, string[]>; rubric: Record<string, Record<string, number>>; scored: boolean }> {
    const failed: Record<string, string[]> = {}
    const rubric: Record<string, Record<string, number>> = {}
    const columns: SetupNumbers[] = []
    for (const s of e.setups) {
      const ids = s.kind === 'original' ? [e.from.traceId] : e.runs.filter((r) => r.setup === s.id && r.status === 'done' && r.traceId).map((r) => r.traceId!)
      const rows = []
      const crit: Record<string, number[]> = {}
      for (const t of ids) {
        const tr = this.d.trace(t)?.trace
        if (!tr) continue
        const card = await this.scorecard(t)
        for (const c of card?.checks ?? []) if (c.result === 'fail') (failed[s.id] ??= []).push(`${c.name}: ${c.reason}`)
        for (const c of card?.judge?.state === 'done' ? card.judge.criteria : []) (crit[c.name] ??= []).push(c.score)
        rows.push({
          timeMs: tr.end != null ? tr.end - tr.start : null, calls: tr.llmCalls, tokensOut: tr.tokensOut,
          checks: card?.summary ? { passed: card.summary.passed, total: card.summary.total } : null,
          judge: card?.judge?.state === 'done' ? card.judge.score : null,
        })
      }
      columns.push(setupNumbers(s.id, rows))
      rubric[s.id] = Object.fromEntries(Object.entries(crit).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]))
    }
    return { columns, marks: marks(columns), failed, rubric, scored: !!this.d.scores }
  }

  async detail(id: string): Promise<unknown> {
    const e = this.get(id)
    const models = await this.d.models().catch(() => [])
    const labels = Object.fromEntries(e.setups.map((s) => [s.id, s.kind === 'original' ? `Original · ${modelLabelOf(models, e.from.model)}` : setupLabel(s, (m) => modelLabelOf(models, m), (r) => r)]))
    const judgeLabel = e.judgeModel ? modelLabelOf(models, e.judgeModel) : null
    return { experiment: e, labels, modelLabel: modelLabelOf(models, e.from.model), judgeLabel, caps: capsFor(e.from), ...(await this.compare(e)) }
  }

  // ---------- applying a line to a role ----------

  private applicable(e: Experiment, setupId: unknown): { setup: Setup; role: string } {
    const setup = e.setups.find((s) => s.id === setupId)
    if (!setup || setup.kind !== 'instruction' || !setup.line) throw new ExperimentError(400, 'Only an instruction-line setup can be added to a role')
    const role = e.verdict?.suggestion?.setup === setup.id ? e.verdict.suggestion.role : e.from.role
    if (!role) throw new ExperimentError(409, 'The job ran without a role, so there is no role to add the line to')
    return { setup, role }
  }

  /** The confirm step (34): exactly what changes, and the hash to send back. */
  async preview(id: string, setupId: unknown): Promise<{ role: string; line: string; hash: string; diff: { text: string; added: boolean }[] }> {
    const { setup, role } = this.applicable(this.get(id), setupId)
    const before = await this.d.roleFile.read(role)
    return { role, line: setup.line!, hash: textHash(before), diff: lineDiff(before, withLine(before, setup.line!)) }
  }

  async apply(id: string, setupId: unknown, hash: unknown): Promise<Experiment> {
    const e = this.get(id)
    const { setup, role } = this.applicable(e, setupId)
    const before = await this.d.roleFile.read(role)
    if (hash !== textHash(before)) throw new ExperimentError(409, 'The role changed since you looked; look again')
    if (e.applied.some((a) => a.setup === setup.id && a.undoneAt === null)) throw new ExperimentError(409, 'That line is already in the role')
    await this.d.roleFile.write(role, withLine(before, setup.line!))
    const fresh = this.all().find((x) => x.id === id)!
    fresh.applied.push({ setup: setup.id as SetupId, role, line: setup.line!, at: this.now(), by: 'you', undoneAt: null })
    this.save(fresh)
    this.d.log?.(`experiments: added a line to role ${role} from experiment ${id}`)
    return this.get(id)
  }

  async undo(id: string): Promise<Experiment> {
    const fresh = this.all().find((x) => x.id === id)
    const a = fresh?.applied.findLast((x) => x.undoneAt === null)
    if (!fresh || !a) throw new ExperimentError(409, 'Nothing to undo')
    const after = withoutLine(await this.d.roleFile.read(a.role), a.line)
    if (after === null) throw new ExperimentError(409, `That line isn't in ${a.role} any more`)
    await this.d.roleFile.write(a.role, after)
    a.undoneAt = this.now()
    this.save(fresh)
    return this.get(id)
  }
}
