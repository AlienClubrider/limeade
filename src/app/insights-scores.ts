// Insights scorecards (DESIGN-insights.md §12): the checks list on disk, checks run when a job ends and on
// demand, the judge queue (one at a time, on the user's own engine), thumbs, and the bell for checks that ask
// for it. Experiments call runChecks / judge / scorecard / estimate here, in process.

import { HubError } from './conversations.ts'
import type { OneShot } from '../ports.ts'
import type { TraceStore } from '../adapters/trace-store.ts'
import type { InsightsText } from './insights-text.ts'
import { maskSecrets } from '../domain/secret-mask.ts'
import { parseSince } from '../domain/traces.ts'
import {
  BUILT_IN_CHECKS, CheckError, DEFAULT_JUDGE, MAX_CHECKS, changeJudge, checkAlert, checkedJob, judgePrompt, judgeTokens, judgesRole, mergeChecks,
  parseCheck, parseJudgeAnswer, runChecks, summarize, type Check, type CheckedJob, type CheckResult, type JudgeErrorCode, type JudgeEstimate,
  type JudgeInfo, type JudgeScore, type JudgeSettings, type JudgedJob, type Scorecard,
} from '../domain/insights-checks.ts'

interface Doc<T> {
  read(): T | null
  write(v: T): void
}

export interface ScorecardsDeps {
  /** The trace store; throws (InsightsUnavailable) when it can't be used. */
  store(): TraceStore
  doc: Doc<{ checks?: Check[]; judge?: JudgeSettings }>
  text: Pick<InsightsText, 'find'>
  oneShot: { claude: OneShot; local: OneShot }
  /** What can judge here: Claude's models when it's set up, and local models that are online. */
  judgeModels(): Promise<{ id: string; label: string; local: boolean }[]>
  /** A bell item for a job's failing checks (null clears it). Never a push. */
  bell(traceId: string, a: { title: string; body: string } | null): Promise<void>
  /** Claude said its sign-in failed (the sign-in health takes it from there). */
  authFailed?(): void
  /** Says a trace's scorecard changed (the `insights` live update). */
  changed(traceId: string): void
  now?: () => number
  log?: (line: string) => void
  retryEveryMs?: number
}

const RETRY_MAX = 6
const SINCE_MAX_MS = 30 * 86_400_000
const RUN_MAX_JOBS = 500

export class Scorecards {
  private d: ScorecardsDeps
  private now: () => number
  private running = false
  private retryTimer: ReturnType<typeof setInterval> | null = null
  private problem: { code: JudgeErrorCode; message: string } | null = null

  constructor(d: ScorecardsDeps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  // ---- The checks list ----

  private saved(): { checks: Check[]; judge: JudgeSettings } {
    const doc = this.d.doc.read()
    return { checks: Array.isArray(doc?.checks) ? doc!.checks : [], judge: doc?.judge ?? DEFAULT_JUDGE }
  }

  list(): Check[] {
    return mergeChecks(this.saved().checks)
  }

  get(id: string): Check {
    const c = this.list().find((x) => x.id === id)
    if (!c) throw new HubError(404, `No check "${id}"`)
    return c
  }

  /** Saves a check (a built-in one: your copy). A changed rule is tried on the last 7 days of jobs first. */
  async put(id: string, body: unknown): Promise<Check> {
    let check: Check
    try {
      check = parseCheck(body, id)
    } catch (e) {
      if (e instanceof CheckError) throw new HubError(400, e.message)
      throw e
    }
    const s = this.saved()
    const was = this.list().find((c) => c.id === id)
    if (!was && s.checks.filter((c) => !BUILT_IN_CHECKS.some((b) => b.id === c.id)).length >= MAX_CHECKS) {
      throw new HubError(400, `There are already ${MAX_CHECKS} checks; remove one first`)
    }
    if (!was || JSON.stringify(was.rule) !== JSON.stringify(check.rule)) await this.tryOn(check)
    const kept = { ...(was?.about ? { about: was.about } : {}), ...(was?.severity ? { severity: was.severity } : {}), ...(was?.createdBy ? { createdBy: was.createdBy } : {}), ...(was?.asked ? { asked: was.asked } : {}) }
    const saved: Check = { ...kept, ...check, updated: this.now() }
    delete saved.builtIn
    const rest = s.checks.filter((c) => c.id !== id)
    this.d.doc.write({ ...s, checks: [...rest, saved] })
    return this.get(id)
  }

  /** Removes a check; a built-in one goes back to as shipped. */
  remove(id: string): void {
    const s = this.saved()
    const rest = s.checks.filter((c) => c.id !== id)
    if (rest.length === s.checks.length && !BUILT_IN_CHECKS.some((b) => b.id === id)) throw new HubError(404, `No check "${id}"`)
    this.d.doc.write({ ...s, checks: rest })
  }

  /** A rule that throws on real jobs isn't saved. */
  private async tryOn(check: Check) {
    const ids = this.d.store().endedJobs(this.now() - 7 * 86_400_000, this.now() + 1, 50)
    for (const id of ids) {
      const job = await this.job(id)
      if (!job) continue
      const [r] = runChecks([{ ...check, on: true, roles: [] }], job, this.now())
      if (r?.result === 'error') throw new HubError(400, `That rule can't run: ${r.reason}`)
    }
  }

  // ---- Running checks ----

  /** A finished job as checks read it, or null when it isn't a finished job. */
  private async job(traceId: string): Promise<CheckedJob | null> {
    const detail = this.d.store().traceDetail(traceId, { text: true })
    if (!detail || detail.trace.kind !== 'job' || detail.trace.end == null) return null
    const texts = new Map<string, string | null>()
    for (const s of detail.spans) {
      if (s.op !== 'handoff' || !s.ref) continue
      const t = await this.d.text.find(s.ref)
      texts.set(s.spanId, t == null ? null : maskSecrets(t))
    }
    return checkedJob(detail.trace, detail.spans, texts)
  }

  /**
   * Runs the checks on one finished job. Without `check`: every check that's on, results saved (replacing the
   * last run) and the bell told. With `check` (a draft): only it, nothing saved.
   */
  async runChecks(traceId: string, o: { check?: Check } = {}): Promise<CheckResult[]> {
    const job = await this.job(traceId)
    if (!job) return []
    const checks = o.check ? [{ ...o.check, on: true }] : this.list()
    const results = runChecks(checks, job, this.now())
    if (o.check) return results
    this.d.store().setChecks(traceId, results)
    await this.d.bell(traceId, checkAlert(job.title, results, checks)).catch(() => undefined)
    this.d.changed(traceId)
    return results
  }

  /** POST /insights/checks/run: one job, or the finished jobs since (default 24 h, at most 30 days / 500 jobs). */
  async run(body: unknown): Promise<{ jobs: number; results: CheckResult[] }> {
    const o = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
    let check: Check | undefined
    if (o.check !== undefined) {
      try {
        const c = o.check as Record<string, unknown>
        check = parseCheck(c, typeof c?.id === 'string' ? c.id : 'draft')
      } catch (e) {
        if (e instanceof CheckError) throw new HubError(400, e.message)
        throw e
      }
    }
    if (o.traceId !== undefined) {
      if (typeof o.traceId !== 'string') throw new HubError(400, '"traceId" is a trace id')
      const detail = this.d.store().traceDetail(o.traceId)
      if (!detail) throw new HubError(404, `No trace "${o.traceId}"`)
      if (detail.trace.kind !== 'job') throw new HubError(400, 'Checks run on worker jobs, not Assistant turns')
      if (detail.trace.end == null) throw new HubError(400, 'That job is still running; checks run when it ends')
      return { jobs: 1, results: await this.runChecks(o.traceId, { check }) }
    }
    const since = o.since === undefined ? this.now() - 86_400_000 : typeof o.since === 'string' ? parseSince(o.since, this.now()) : null
    if (since == null) throw new HubError(400, '"since" is like "24h", "7d" or an ISO time')
    if (this.now() - since > SINCE_MAX_MS) throw new HubError(400, '"since" goes back at most 30 days')
    const ids = this.d.store().endedJobs(since, this.now() + 1, RUN_MAX_JOBS)
    const results: CheckResult[] = []
    for (const id of ids) results.push(...(await this.runChecks(id, { check })))
    return { jobs: ids.length, results }
  }

  /** The store's flush saw these jobs end: check them, and queue the judge where the user asked for it. */
  jobsEnded(traceIds: readonly string[]): void {
    void (async () => {
      for (const id of traceIds) {
        try {
          await this.runChecks(id)
          const t = this.d.store().traceDetail(id)?.trace
          if (t && judgesRole(this.saved().judge, t.role)) await this.judge(id)
        } catch (err) {
          ;(this.d.log ?? console.log)(`insights: checks on ${id} failed: ${(err as Error).message}`)
        }
      }
    })()
  }

  // ---- The scorecard and thumbs ----

  scorecard(traceId: string, o: { text?: boolean } = {}): Scorecard {
    const a = this.d.store().annotations(traceId, o)
    const list = this.list()
    const order = new Map(list.map((c, i) => [c.id, i]))
    // A check goes by its name now, not the one it had when it ran.
    const checks = a.checks.map((r) => ({ ...r, name: list.find((c) => c.id === r.check)?.name ?? r.name })).sort((x, y) => (order.get(x.check) ?? 999) - (order.get(y.check) ?? 999))
    const judge = a.judge ? withoutTries(a.judge) : null
    return { traceId, checks, summary: summarize(checks), judge, thumbs: a.thumbs }
  }

  thumbs(traceId: string, body: unknown): Scorecard {
    const o = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
    if (o.value !== null && o.value !== 'up' && o.value !== 'down') throw new HubError(400, '"value" is "up", "down" or null')
    if (o.note !== undefined && o.note !== null && (typeof o.note !== 'string' || o.note.length > 200)) throw new HubError(400, '"note" is up to 200 characters')
    const t = this.d.store().traceDetail(traceId)?.trace
    if (!t) throw new HubError(404, `No trace "${traceId}"`)
    if (t.kind !== 'job') throw new HubError(400, 'Thumbs are for worker jobs')
    this.d.store().setThumbs(traceId, o.value ? { traceId, value: o.value, note: (o.note as string | undefined)?.trim() || null, at: this.now() } : null)
    this.d.changed(traceId)
    return this.scorecard(traceId)
  }

  // ---- The judge ----

  async judgeInfo(): Promise<JudgeInfo> {
    const models = await this.d.judgeModels().catch(() => [])
    const settings = this.saved().judge
    const queued = this.d.store().pendingJudges().length
    return { settings, default: defaultModel(models), models, queued, problem: this.problem }
  }

  async changeJudge(body: unknown): Promise<JudgeInfo> {
    const s = this.saved()
    let next: JudgeSettings
    try {
      next = changeJudge(s.judge, body)
    } catch (e) {
      if (e instanceof CheckError) throw new HubError(400, e.message)
      throw e
    }
    this.d.doc.write({ ...s, judge: next })
    if ((body as Record<string, unknown>).model !== undefined) {
      this.problem = null
      this.retry()
    }
    return this.judgeInfo()
  }

  private async modelFor(asked?: string | null): Promise<string | null> {
    if (asked) return asked
    return this.saved().judge.model ?? defaultModel(await this.d.judgeModels().catch(() => []))
  }

  /** Queues a judge run for a finished job; the queue runs it soon. */
  async judge(traceId: string, o: { model?: unknown } = {}): Promise<JudgeScore> {
    if (o.model !== undefined && (typeof o.model !== 'string' || !/^[a-z][a-z0-9-]{0,30}:\S{1,120}$/.test(o.model))) throw new HubError(400, '"model" is "<engine>:<model>", like "claude:haiku"')
    const t = this.d.store().traceDetail(traceId)?.trace
    if (!t) throw new HubError(404, `No trace "${traceId}"`)
    if (t.kind !== 'job') throw new HubError(400, 'The judge scores worker jobs, not Assistant turns')
    if (t.end == null) throw new HubError(400, 'That job is still running; it can be judged when it ends')
    const model = await this.modelFor(o.model as string | undefined)
    const score: JudgeScore & { tries: number } = {
      traceId, state: 'queued', model: model ?? '', rubric: this.saved().judge.rubric.version, score: null, criteria: [], summary: null,
      error: model ? null : { code: 'no-model', message: 'No model here can judge: set up Claude or a local model, or pick one in Judge settings' },
      tokensIn: null, tokensOut: null, at: this.now(), tries: 0,
    }
    this.d.store().setJudge(score)
    this.d.changed(traceId)
    void this.drain()
    return withoutTries(score)
  }

  /** About what judging these jobs takes, before anything runs. */
  async estimate(traceIds: readonly string[], model?: string | null): Promise<JudgeEstimate> {
    if (!Array.isArray(traceIds) || !traceIds.length || traceIds.length > 50 || !traceIds.every((x) => typeof x === 'string')) {
      throw new HubError(400, '"traceIds" is a list of 1 to 50 trace ids')
    }
    const m = await this.modelFor(model)
    const rubric = this.saved().judge.rubric
    let tokensIn = 0
    let tokensOut = 0
    let jobs = 0
    for (const id of traceIds) {
      const j = await this.judgedJob(id)
      if (!j) continue
      const t = judgeTokens(judgePrompt(rubric, j), rubric)
      tokensIn += t.tokensIn
      tokensOut += t.tokensOut
      jobs++
    }
    return { model: m, jobs, tokensIn, tokensOut, plan: m ? (m.startsWith('local:') ? 'local' : 'subscription') : null }
  }

  private async judgedJob(traceId: string): Promise<JudgedJob | null> {
    const job = await this.job(traceId)
    if (!job) return null
    const ref = this.d.store().traceDetail(traceId)?.trace.ref
    const brief = await this.d.text.find(ref)
    return { ...job, brief: brief == null ? null : maskSecrets(brief) }
  }

  /** Runs queued scores one at a time. */
  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (;;) {
        const next = this.d.store().pendingJudges().find((j) => j.state === 'running' || !j.error)
        if (!next) return
        await this.runOne(next)
      }
    } catch (err) {
      ;(this.d.log ?? console.log)(`insights: judge queue stopped: ${(err as Error).message}`)
    } finally {
      this.running = false
    }
  }

  private async runOne(q: JudgeScore & { tries: number }) {
    const store = this.d.store()
    const settings = this.saved().judge
    const job = await this.judgedJob(q.traceId)
    const put = (s: Partial<JudgeScore> & { tries?: number }) => {
      store.setJudge({ ...q, ...s, at: this.now() })
      this.d.changed(q.traceId)
    }
    if (!job) return put({ state: 'error', error: { code: 'bad-answer', message: 'That job is gone' } })
    const model = q.model || (await this.modelFor(null))
    if (!model) return put({ state: 'queued', error: { code: 'no-model', message: 'No model here can judge: set up Claude or a local model, or pick one in Judge settings' } })
    const [engine, ...rest] = model.split(':')
    const name = rest.join(':')
    const oneShot = engine === 'claude' ? this.d.oneShot.claude : engine === 'local' ? this.d.oneShot.local : null
    if (!oneShot) return put({ state: 'error', model, error: { code: 'unavailable', message: `Judging on ${engine} isn't possible yet; pick a Claude or local model` } })
    const req = judgePrompt(settings.rubric, job)
    const est = judgeTokens(req, settings.rubric)
    put({ state: 'running', model, rubric: settings.rubric.version, error: null })
    let answer: string
    try {
      answer = await oneShot.complete({ model: name, effort: 'low', system: req.system, prompt: req.prompt, json: true })
    } catch (err) {
      const msg = String((err as Error).message || err)
      const signedOut = engine === 'claude' && /auth|log ?in|sign ?in|token|401|403|credential|expired/i.test(msg)
      if (signedOut) this.d.authFailed?.()
      const error = { code: (signedOut ? 'signed-out' : 'unavailable') as JudgeErrorCode, message: signedOut ? 'Claude needs you to sign in again' : clip(msg, 200) }
      this.problem = error
      const tries = q.tries + 1
      return put({ state: tries >= RETRY_MAX ? 'error' : 'queued', model, error, tries })
    }
    try {
      const r = parseJudgeAnswer(answer, settings.rubric)
      this.problem = null
      put({ state: 'done', model, rubric: settings.rubric.version, ...r, error: null, tokensIn: est.tokensIn, tokensOut: Math.ceil(answer.length / 4), tries: 0 })
    } catch (e) {
      const tries = q.tries + 1
      put({ state: tries >= 2 ? 'error' : 'queued', model, error: { code: 'bad-answer', message: (e as Error).message }, tries })
      if (tries < 2) await this.runOne({ ...q, model, tries })
    }
  }

  /** Waiting scores whose trouble may be over (the sign-in is back, a new model): clear their error and run. */
  retry(): void {
    let store: TraceStore
    try {
      store = this.d.store()
    } catch {
      return
    }
    for (const j of store.pendingJudges()) if (j.error) store.setJudge({ ...j, error: null, model: this.saved().judge.model ?? j.model })
    void this.drain()
  }

  /** Picks up scores left waiting by a restart, and retries waiting ones every 10 minutes. */
  start(): void {
    this.retry()
    this.retryTimer = setInterval(() => this.retry(), this.d.retryEveryMs ?? 600_000)
    this.retryTimer.unref?.()
  }

  stop(): void {
    if (this.retryTimer) clearInterval(this.retryTimer)
  }
}

function withoutTries(j: JudgeScore & { tries?: number }): JudgeScore {
  const { tries: _, ...rest } = j
  return rest
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** The cheapest capable judge: Claude's Haiku when Claude is set up, else the first local model. */
export function defaultModel(models: readonly { id: string; local: boolean }[]): string | null {
  return models.find((m) => !m.local && /haiku/i.test(m.id))?.id ?? models.find((m) => m.local)?.id ?? null
}
