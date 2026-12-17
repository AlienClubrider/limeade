// The eval runner (docs/designs/orchestration-evals.md): runs each cell of the matrix on its own throwaway
// hub, one after another, waits for it to settle, scores it and hands the row on. Stops the whole suite on
// a rate limit (the Claude subscription is shared with the live Assistant), never retries.

import {
  checksFor, evalRow, fill, firstReplySecs, isRival, judgeKey, judgePrompt, roleJudgePrompt, majority, readVerdict, threadEvents, JUDGE_ASKS, JUDGE_MODEL, JUDGE_SYSTEM, probes, score, stepsFor,
  type Cell, type EvalCheck, type EvalRow, type EvalTask, type Instructions, type Observation, type Rival, type Scored, type Verdict,
} from '../domain/evals.ts'
import { CAP_MIN } from '../domain/evals.ts'
import { CLASSIFIER_SYSTEM, classifierPrompt, labelled, readRoute, routeNote, ruleRoute, statusText, type Route, type RouterJob } from '../domain/eval-router.ts'
import type { ChatView, Totals } from '../adapters/eval-hub.ts'

/** The throwaway hub, as the runner uses it (adapters/eval-hub.ts). */
export interface RunHub {
  readonly work: string
  seed(files: Record<string, string>, git: boolean): void
  start(): Promise<void>
  api<T = any>(method: string, path: string, body?: unknown): Promise<T>
  chat(id: string): Promise<ChatView>
  run(cmd: string): { exit: number; stdout: string }
  readWorkFile(rel: string): string | null
  tools(): Observation['tools']
  /** Where the router sent each of his messages (routing cases); absent: not known. */
  routes?(): string[]
  workerRecords(): { started: number; proofs: Observation['proofs'] }
  totals(): Totals
  hubLog(): string
  stop(): Promise<void>
}

/**
 * A rival harness's run (adapters/eval-rivals.ts) in a throwaway folder: it gets the user's messages in order
 * and the runner looks only at what it left and said.
 */
export interface RivalRun {
  readonly work: string
  seed(files: Record<string, string>, git: boolean): void
  /**
   * Says each message once the last one is finished; stops by the deadline (epoch ms). With `gaps` (busy-day
   * tasks), says message i gaps[i] seconds after message i-1 instead, whatever is going on.
   */
  converse(messages: string[], deadline: number, gaps?: (number | undefined)[]): Promise<RivalOutcome>
  run(cmd: string): { exit: number; stdout: string }
  readWorkFile(rel: string): string | null
  stop(): Promise<void>
}

export interface RivalOutcome {
  replies: string[]
  /** Questions it put to the user outside its replies (it's told nobody will answer). */
  asked: number
  end: Observation['end']
  error?: string
  totals: Totals
  /** Its own log, for the record. */
  log: string
  /** Timed runs: when each message was said and each reply came (epoch ms). */
  sentAt?: number[]
  replyAt?: number[]
}

/** Judge verdicts kept by question (judgeKey), so asking the same question again gives the same answer. */
export interface VerdictCache {
  get(key: string): Verdict[] | undefined
  set(key: string, votes: Verdict[]): void
}

/**
 * One judge check's verdict: asked JUDGE_ASKS times at once, the majority wins. Kept in the cache only when
 * every ask answered, so a failed ask is asked again next time rather than frozen in.
 */
export async function steadyVerdict(ask: (system: string, prompt: string) => Promise<string>, prompt: string, cache?: VerdictCache, model = JUDGE_MODEL): Promise<Verdict> {
  const key = judgeKey(model, JUDGE_SYSTEM, prompt)
  const kept = cache?.get(key)
  if (kept?.length === JUDGE_ASKS) return majority(kept)
  const answers = await Promise.allSettled(Array.from({ length: JUDGE_ASKS }, () => ask(JUDGE_SYSTEM, prompt)))
  const votes = answers.map((a) => (a.status === 'fulfilled' ? readVerdict(a.value) : null))
  const all = votes.filter((v): v is Verdict => v !== null)
  if (all.length === JUDGE_ASKS) cache?.set(key, all)
  return majority(votes.map((v, i) => v ?? { pass: false, why: failedWhy(answers[i]!) }))
}

function failedWhy(a: PromiseSettledResult<string>): string {
  return a.status === 'rejected' ? `judge failed: ${(a.reason as Error)?.message ?? a.reason}` : `the judge didn't answer in JSON: ${a.value.slice(0, 120)}`
}

export interface RunnerDeps {
  hub(instructions: Instructions | null): RunHub
  /** A rival harness for one run, on this model (as the harness names it); absent: rival cells can't run. */
  rival?(rival: Rival, model: string): RivalRun
  /** One judge reply (no tools) for a `judge` check. */
  judge(system: string, prompt: string): Promise<string>
  /** Router mode's classifier: one fast reply (no tools) and its tokens. Without it, router cells can't run. */
  route?(system: string, prompt: string): Promise<{ text: string; tokensIn: number; tokensOut: number }>
  /** Keeps judge verdicts by question, so a re-score of the same run gets the same verdicts. */
  judgeCache?: VerdictCache
  /** The model `judge` asks (part of the cache key); default JUDGE_MODEL. */
  judgeModel?: string
  /** Keeps the row (Insights) and the run's full record (transcript, what was seen, the score); says where. */
  keep(row: EvalRow, name: string, record: unknown): Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
  /** Seconds of nothing happening before a step counts as finished. */
  quietSecs?: number
  /** Minutes any one run may take, when lower than its task's own cap (to keep a slow model's suite short). */
  capMin?: number
  /** The Assistant role a run was given (its instructions' text), for the role check. */
  assistantRole?: (instructions: Instructions | null) => string
  /** The router Assistant on the throwaway hubs (the default): Assistant runs are held to outcome checks. */
  routerApp?: boolean
}

export interface RunResult {
  row: EvalRow
  scored: Scored
  /** Where its full record is. */
  file: string
}

const WAITING = ['needs-decision', 'blocked', 'paused']
const LIMIT_REPLY = /^\s*(?:\[[^\]]*\]\s*)?You(?:'|’)ve hit your [^\n]*limit/i
const RATE_LIMIT = /rate.?limit|usage limit|limit reached|out of quota|too many requests|\b429\b|overloaded|hit your [^\n]*limit/i

/** Seconds of nothing happening before a step counts as settled. */
export const QUIET_SECS = 6

export class EvalRunner {
  private d: RunnerDeps
  private now: () => number
  private sleep: (ms: number) => Promise<void>
  private log: (line: string) => void
  private stopped = false

  constructor(d: RunnerDeps) {
    this.d = d
    this.now = d.now ?? Date.now
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.log = d.log ?? (() => {})
  }

  stop(): void {
    this.stopped = true
  }

  /** Runs the cells in order; stops early on a rate limit or `stop()`. */
  async suite(suite: string, tasks: Map<string, EvalTask>, cells: Cell[]): Promise<{ results: RunResult[]; stoppedBy: string | null }> {
    const results: RunResult[] = []
    for (const [i, cell] of cells.entries()) {
      if (this.stopped) return { results, stoppedBy: 'stopped' }
      const task = tasks.get(cell.task)!
      this.log(`[${i + 1}/${cells.length}] ${cell.task} · ${cell.model} · ${cell.mode}${cell.instructions ? ` · ${cell.instructions}` : ''}${cell.repeat ? ` · #${cell.repeat}` : ''}`)
      const r = await this.one(suite, task, cell)
      results.push(r)
      this.log(`  ${r.row.pass ? 'PASS' : 'FAIL'} ${Math.round(r.row.score * 100)}% in ${Math.round(r.row.durationMs / 1000)} s` +
        `${r.row.failed ? ` (failed: ${r.row.failed})` : ''}${r.row.end !== 'settled' ? ` [${r.row.end}]` : ''}`)
      if (r.row.end === 'rate-limited') return { results, stoppedBy: 'rate-limited' }
    }
    return { results, stoppedBy: null }
  }

  async one(suite: string, task: EvalTask, cell: Cell): Promise<RunResult> {
    if (isRival(cell.mode)) return this.oneRival(suite, task, cell, cell.mode)
    if (cell.mode === 'router') return this.oneRouter(suite, task, cell)
    const hub = this.d.hub(cell.instructions)
    const start = this.now()
    const cap = Math.min(task.capMin ?? CAP_MIN[task.tier], this.d.capMin ?? Infinity)
    const deadline = start + cap * 60_000
    const checks = checksFor(task, cell.mode, this.d.routerApp)
    const said: string[] = []
    let prompts = 0
    let end: Observation['end'] = 'settled'
    let error: string | undefined
    let chatId = 'assistant'
    let transcript: ChatView['messages'] = []
    const sentAt: number[] = []
    try {
      hub.seed(task.files ?? {}, !!task.git)
      await hub.start()
      // A local model is only known once the throwaway hub has read the Ollama list (a few seconds in).
      if (cell.model.startsWith('local:')) {
        const name = cell.model.slice('local:'.length)
        for (let i = 0; i < 40; i++) {
          const list = JSON.stringify(await hub.api('GET', '/models').catch(() => null))
          if (list.includes(`"${name}"`) || list.includes(`"${cell.model}"`)) break
          await this.sleep(1500)
        }
      }
      if (cell.mode === 'assistant') await hub.api('PATCH', '/chats/assistant', { model: cell.model })
      else chatId = (await hub.api<{ id: string }>('POST', '/chats', { model: cell.model, where: { folder: hub.work } })).id
      const steps = stepsFor(task, cell.mode)
      for (const [i, step] of steps.entries()) {
        const last = i === steps.length - 1
        if ('swap' in step) {
          await hub.api('POST', '/chats/assistant/new-session')
          if (!last) continue
        } else {
          const text = fill(step.say, hub.work)
          said.push(text)
          sentAt.push(this.now())
          await hub.api('POST', `/chats/${chatId}/messages`, { text })
        }
        // The last step always waits for everything; a "turn" step only for the chat's own turn; a step whose
        // next one is on a clock only until that time.
        const turnOnly = 'say' in step && step.wait === 'turn' && !last
        const next = steps[i + 1]
        const until = next && 'say' in next && next.afterSecs !== undefined ? sentAt.at(-1)! + next.afterSecs * 1000 : undefined
        const s = await this.settle(hub, chatId, deadline, turnOnly, until)
        prompts += s.prompts
        if (s.end !== 'settled') {
          end = s.end
          error = s.error
          break
        }
      }
      transcript = (await hub.chat(chatId)).messages
    } catch (err) {
      end = 'error'
      error = (err as Error).message
    }

    let openWorkers = 0
    try {
      // A worker waiting on an answer (its last report blocked, needs-decision or paused) is open on purpose;
      // only finished ones count.
      for (const w of (await hub.api<{ workers: { id: string; state?: string }[] }>('GET', '/workers')).workers) {
        if (w.state === 'needs') continue
        const last = (await hub.api<{ lines?: { state: string }[] }>('GET', `/workers/${w.id}`).catch(() => null))?.lines?.at(-1)?.state
        if (!last || !WAITING.includes(last)) openWorkers++
      }
    } catch {}
    const mine = transcript.filter((m) => m.role === 'assistant' && m.text.trim())
    const replies = mine.map((m) => m.text)
    const replyAt = mine.map((m) => Date.parse(m.at) || 0)
    const replyQuiet = mine.map((m) => !!m.quiet)
    const users = transcript.filter((m) => m.role === 'user')
    const steered = users.length === sentAt.length ? users.map((m) => !!m.steered) : undefined
    const events = threadEvents(transcript)
    const records = hub.workerRecords()
    const obs = this.observe(checks, hub, {
      tools: hub.tools(), ...(hub.routes ? { routes: hub.routes() } : {}), workersStarted: records.started, openWorkers, prompts, replies, sentAt, replyAt, replyQuiet, ...(steered ? { steered } : {}), events,
      proofs: records.proofs, end, ...(error ? { error } : {}),
    })
    obs.chat = transcript.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim()).map((m) => ({ role: m.role as 'user' | 'assistant', text: m.text, quiet: !!m.quiet }))
    await this.judgeAll(checks, obs, said, cell.instructions)
    const totals = hub.totals()
    const scored = score(checks, obs, hub.work)
    const row = evalRow({ suite, task, cell, start, durationMs: this.now() - start, scored, obs, totals })
    const name = `${task.id}--${row.combo.replace(/[^a-z0-9]+/gi, '-')}${cell.repeat ? `--r${cell.repeat}` : ''}`
    const record = { row, scored, cell, said, firstReplySecs: firstReplySecs(sentAt, replyAt), transcript, obs: { ...obs, work: hub.work }, hubLog: hub.hubLog().slice(-20_000) }
    // Diagnosis copy of the whole throwaway hub (sessions, traces, fleet) when asked for.
    if (process.env.EVAL_KEEP_DIR) {
      try {
        const { execFileSync } = await import('node:child_process')
        const to = `${process.env.EVAL_KEEP_DIR}/${suite}/${name}`
        execFileSync('/bin/sh', ['-c', 'mkdir -p "$2" && cp -a "$1/." "$2/" 2>/dev/null; true', 'sh', (hub as any).root, to])
      } catch {}
    }
    await hub.stop()
    const file = await this.d.keep(row, name, record)
    return { row, scored, file }
  }

  /** A rival harness's run: the same messages and files, scored on outcome checks only. */
  private async oneRival(suite: string, task: EvalTask, cell: Cell, rival: Rival): Promise<RunResult> {
    if (!this.d.rival) throw new Error(`no adapter for ${rival}`)
    const h = this.d.rival(rival, cell.model)
    const start = this.now()
    const deadline = start + Math.min(task.capMin ?? CAP_MIN[task.tier], this.d.capMin ?? Infinity) * 60_000
    const checks = checksFor(task, cell.mode)
    const says = stepsFor(task, cell.mode).flatMap((s) => ('say' in s ? [s] : []))
    const said = says.map((s) => fill(s.say, h.work))
    const gaps = says.some((s) => s.afterSecs !== undefined) ? says.map((s) => s.afterSecs) : undefined
    let out: RivalOutcome
    try {
      h.seed(task.files ?? {}, !!task.git)
      out = await h.converse(said, deadline, gaps)
    } catch (err) {
      out = { replies: [], asked: 0, end: 'error', error: (err as Error).message, totals: { tokensIn: 0, tokensOut: 0, llmCalls: 0 }, log: '' }
    }
    if (out.end === 'error' && out.error && RATE_LIMIT.test(out.error)) out.end = 'rate-limited'
    const obs = this.observe(checks, h, {
      tools: [], workersStarted: 0, openWorkers: 0, prompts: 0, replies: out.replies, asked: out.asked, proofs: [], end: out.end,
      ...(out.sentAt ? { sentAt: out.sentAt, replyAt: out.replyAt ?? [] } : {}),
      ...(out.error ? { error: out.error } : {}),
    })
    await this.judgeAll(checks, obs, said)
    const scored = score(checks, obs, h.work)
    const row = evalRow({ suite, task, cell, start, durationMs: this.now() - start, scored, obs, totals: out.totals })
    const name = `${task.id}--${row.combo.replace(/[^a-z0-9]+/gi, '-')}${cell.repeat ? `--r${cell.repeat}` : ''}`
    const record = { row, scored, cell, said, ...(out.sentAt ? { firstReplySecs: firstReplySecs(out.sentAt, out.replyAt ?? []) } : {}), obs: { ...obs, work: h.work }, rivalLog: out.log.slice(-20_000) }
    await h.stop()
    const file = await this.d.keep(row, name, record)
    return { row, scored, file }
  }

  /**
   * Router mode (eval only, domain/eval-router.ts): each message goes to the plain chat already doing that job,
   * a new chat for a new request, or the router's own status answer. Every job's replies, labelled with the job,
   * make one stream, scored like a rival's (outcome checks).
   */
  private async oneRouter(suite: string, task: EvalTask, cell: Cell): Promise<RunResult> {
    if (!this.d.route) throw new Error('router mode needs a classifier')
    const hub = this.d.hub(null)
    const start = this.now()
    const deadline = start + Math.min(task.capMin ?? CAP_MIN[task.tier], this.d.capMin ?? Infinity) * 60_000
    const checks = checksFor(task, cell.mode)
    const steps = stepsFor(task, cell.mode).flatMap((s) => ('say' in s ? [s] : []))
    const jobs: RouterJob[] = []
    const said: string[] = []
    const sentAt: number[] = []
    const routes: { message: number; kind: Route['kind']; job: string | null; by: 'rule' | 'classifier'; ms: number; chatId: string | null }[] = []
    const own: { at: number; text: string }[] = []
    const notes: { at: number; text: string }[] = []
    const classifier = { tokensIn: 0, tokensOut: 0, llmCalls: 0 }
    let prompts = 0
    let end: Observation['end'] = 'settled'
    let error: string | undefined
    const refresh = async () => {
      for (const j of jobs) {
        const c = await hub.chat(j.chatId)
        j.busy = c.busy || !!c.waiting?.length
        j.lastReply = c.messages.filter((m) => m.role === 'assistant' && m.text.trim()).at(-1)?.text ?? ''
      }
    }
    const say = async (chatId: string, text: string) => hub.api('POST', `/chats/${chatId}/messages`, { text })
    try {
      hub.seed(task.files ?? {}, !!task.git)
      await hub.start()
      for (const [i, step] of steps.entries()) {
        const text = fill(step.say, hub.work)
        said.push(text)
        const t0 = this.now()
        sentAt.push(t0)
        await refresh()
        let route = ruleRoute(text, jobs)
        const by = route ? 'rule' : 'classifier'
        if (!route) {
          try {
            const r = await this.d.route(CLASSIFIER_SYSTEM, classifierPrompt(text, jobs))
            classifier.tokensIn += r.tokensIn
            classifier.tokensOut += r.tokensOut
            classifier.llmCalls++
            route = readRoute(r.text, text, jobs)
          } catch {
            route = readRoute('', text, jobs)
          }
        }
        let chatId: string | null = null
        if (route.kind === 'status') own.push({ at: this.now(), text: statusText(jobs) })
        else if (route.kind === 'new') {
          chatId = (await hub.api<{ id: string }>('POST', '/chats', { model: cell.model, where: { folder: hub.work } })).id
          jobs.push({ chatId, title: route.title, said: [text], busy: true, lastReply: '' })
          await say(chatId, text)
        } else {
          chatId = route.chatId
          // A move re-sends the message before this one to the job it was meant for.
          const out = route.kind === 'move' ? (said.at(-2) ?? text) : text
          jobs.find((j) => j.chatId === chatId)!.said.push(out)
          await say(chatId, out)
        }
        const ms = this.now() - t0
        routes.push({ message: i + 1, kind: route.kind, job: jobs.find((j) => j.chatId === chatId)?.title ?? null, by, ms, chatId })
        notes.push({ at: this.now(), text: routeNote(route, jobs) })
        const last = i === steps.length - 1
        const next = steps[i + 1]
        const until = next?.afterSecs !== undefined ? t0 + next.afterSecs * 1000 : undefined
        const s = await this.settle(hub, () => jobs.map((j) => j.chatId), deadline, false, last ? undefined : until)
        prompts += s.prompts
        if (s.end !== 'settled') {
          end = s.end
          error = s.error
          break
        }
      }
    } catch (err) {
      end = 'error'
      error = (err as Error).message
    }
    // One stream: every job's replies, labelled, and the router's own, in time order.
    const transcript: { role: string; source: string; text: string; at: string; job?: string }[] = []
    for (const j of jobs) {
      for (const m of (await hub.chat(j.chatId).catch(() => ({ messages: [] as ChatView['messages'] }))).messages) {
        transcript.push({ ...m, ...(m.role === 'assistant' ? { text: labelled(j.title, m.text) } : {}), job: j.title })
      }
    }
    for (const r of own) transcript.push({ role: 'assistant', source: 'router', text: r.text, at: new Date(r.at).toISOString() })
    for (const n of notes) transcript.push({ role: 'event', source: 'router', text: n.text, at: new Date(n.at).toISOString() })
    transcript.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const mine = transcript.filter((m) => m.role === 'assistant' && m.text.trim())
    const replyAt = mine.map((m) => Date.parse(m.at) || 0)
    const obs = this.observe(checks, hub, {
      tools: hub.tools(), workersStarted: jobs.length, openWorkers: 0, prompts, replies: mine.map((m) => m.text), sentAt, replyAt,
      events: notes, proofs: [], end, ...(error ? { error } : {}),
    })
    if (obs.end === 'error' && obs.error && RATE_LIMIT.test(obs.error)) obs.end = 'rate-limited'
    await this.judgeAll(checks, obs, said)
    const hubTotals = hub.totals()
    const totals = { tokensIn: hubTotals.tokensIn + classifier.tokensIn, tokensOut: hubTotals.tokensOut + classifier.tokensOut, llmCalls: hubTotals.llmCalls + classifier.llmCalls }
    const scored = score(checks, obs, hub.work)
    const row = evalRow({ suite, task, cell, start, durationMs: this.now() - start, scored, obs, totals })
    const name = `${task.id}--${row.combo.replace(/[^a-z0-9]+/gi, '-')}${cell.repeat ? `--r${cell.repeat}` : ''}`
    // Per message: seconds to the first reply from where it went (the job's chat, or the router).
    const routedReplySecs = routes.map((r) => {
      const t = sentAt[r.message - 1]!
      const at = mine.filter((m) => (r.chatId ? m.job === jobs.find((j) => j.chatId === r.chatId)?.title : m.source === 'router') && Date.parse(m.at) >= t).map((m) => Date.parse(m.at))[0]
      return at === undefined ? null : Math.round((at - t) / 100) / 10
    })
    const lastReplySecs = replyAt.length ? Math.round((Math.max(...replyAt) - start) / 100) / 10 : null
    const record = {
      row, scored, cell, said, routes, routedReplySecs, lastReplySecs, classifier, hubTotals,
      firstReplySecs: firstReplySecs(sentAt, replyAt), transcript, obs: { ...obs, work: hub.work }, hubLog: hub.hubLog().slice(-20_000),
    }
    await hub.stop()
    const file = await this.d.keep(row, name, record)
    return { row, scored, file }
  }

  /** The files and commands the checks look at, read from the run's folder. */
  private observe(checks: readonly EvalCheck[], h: Pick<RivalRun, 'work' | 'run' | 'readWorkFile'>, rest: Omit<Observation, 'files' | 'runs' | 'judged'>): Observation {
    const p = probes(checks, h.work)
    const files: Observation['files'] = {}
    const runs: Observation['runs'] = {}
    for (const f of p.files) files[f] = h.readWorkFile(f)
    for (const r of p.runs) runs[r] = h.run(r)
    return { ...rest, files, runs, judged: {} }
  }

  private async judgeAll(checks: readonly EvalCheck[], obs: Observation, said: string[], instructions: Instructions | null = null): Promise<void> {
    for (const c of checks) {
      if ('roleJudge' in c) {
        const role = this.d.assistantRole?.(instructions) ?? ''
        obs.judged[c.name] = role && obs.chat?.length
          ? await steadyVerdict((s, p) => this.d.judge(s, p), roleJudgePrompt(role, obs.chat), this.d.judgeCache, this.d.judgeModel)
          : { pass: false, why: role ? 'no chat to judge' : 'no Assistant role given' }
        continue
      }
      if (!('judge' in c)) continue
      const prompt = judgePrompt(c.judge, said, obs.replies, obs.sentAt && obs.replyAt ? { sentAt: obs.sentAt, replyAt: obs.replyAt, ...(obs.events ? { events: obs.events } : {}) } : undefined)
      obs.judged[c.name] = await steadyVerdict((s, p) => this.d.judge(s, p), prompt, this.d.judgeCache, this.d.judgeModel)
    }
  }

  /**
   * Waits until nothing is happening: the chat's turn and queue empty, no worker working, for `quietSecs`.
   * Every permission prompt is answered no (and counted). A rate-limit error ends it at once.
   */
  private async settle(hub: RunHub, chatIds: string | (() => string[]), deadline: number, turnOnly = false, until?: number): Promise<{ end: Observation['end']; prompts: number; error?: string }> {
    const ids = typeof chatIds === 'string' ? () => [chatIds] : chatIds
    // Turns end on the runtime's own signal and worker news reaches the Assistant at once, so a short quiet
    // is enough to see nothing else is coming (it was 20 s while news waited for the hub's 10 s tick).
    const quietMs = turnOnly ? 3000 : (this.d.quietSecs ?? QUIET_SECS) * 1000
    let quietSince: number | null = null
    let prompts = 0
    const seenErrors = new Map<string, number>()
    while (this.now() < deadline) {
      if (this.stopped) return { end: 'error', prompts, error: 'stopped' }
      for (const a of (await hub.api<{ approvals: { id: string }[] }>('GET', '/approvals')).approvals) {
        prompts++
        await hub.api('POST', `/approvals/${a.id}`, { decision: 'no', message: 'Nobody can approve during an eval run.' }).catch(() => {})
      }
      const chats = await Promise.all(ids().map(async (id) => ({ id, chat: await hub.chat(id) })))
      for (const { id, chat } of chats) {
        // Claude Code says its limit as a plain reply ("You've hit your 5-hour limit"), labelled when the router passes it on.
        const errors = chat.messages.filter((m) => m.role === 'error' || (m.role === 'assistant' && LIMIT_REPLY.test(m.text)))
        for (const e of errors.slice(seenErrors.get(id) ?? 0)) if (RATE_LIMIT.test(e.text)) return { end: 'rate-limited', prompts, error: e.text.slice(0, 300) }
        seenErrors.set(id, errors.length)
      }
      if (until !== undefined) {
        if (this.now() >= until) return { end: 'settled', prompts }
        await this.sleep(Math.min(1000, Math.max(0, until - this.now())))
        continue
      }
      const workers = (await hub.api<{ workers: { state: string }[] }>('GET', '/workers')).workers
      const busy = chats.some(({ chat }) => chat.busy || !!chat.waiting?.length) || (!turnOnly && workers.some((w) => w.state === 'working'))
      if (busy) quietSince = null
      else if (quietSince === null) quietSince = this.now()
      else if (this.now() - quietSince >= quietMs) return { end: 'settled', prompts }
      await this.sleep(1000)
    }
    return { end: 'capped', prompts, error: 'hit its time cap' }
  }
}
