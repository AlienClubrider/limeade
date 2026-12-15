// The eval runner (docs/designs/orchestration-evals.md): runs each cell of the matrix on its own throwaway
// hub, one after another, waits for it to settle, scores it and hands the row on. Stops the whole suite on
// a rate limit (the Claude subscription is shared with the live Assistant), never retries.

import {
  checksFor, evalRow, fill, judgePrompt, JUDGE_SYSTEM, parseVerdict, probes, score, stepsFor,
  type Cell, type EvalRow, type EvalTask, type Instructions, type Observation, type Scored,
} from '../domain/evals.ts'
import { CAP_MIN } from '../domain/evals.ts'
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
  workerRecords(): { started: number; proofs: Observation['proofs'] }
  totals(): Totals
  hubLog(): string
  stop(): Promise<void>
}

export interface RunnerDeps {
  hub(instructions: Instructions | null): RunHub
  /** One judge reply (no tools) for a `judge` check. */
  judge(system: string, prompt: string): Promise<string>
  /** Keeps the row (Insights) and the run's full record (transcript, what was seen, the score); says where. */
  keep(row: EvalRow, name: string, record: unknown): Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
  /** Seconds of nothing happening before a step counts as finished. */
  quietSecs?: number
  /** Minutes any one run may take, when lower than its task's own cap (to keep a slow model's suite short). */
  capMin?: number
}

export interface RunResult {
  row: EvalRow
  scored: Scored
  /** Where its full record is. */
  file: string
}

const WAITING = ['needs-decision', 'blocked', 'paused']
const RATE_LIMIT = /rate.?limit|usage limit|limit reached|too many requests|\b429\b|overloaded/i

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
    const hub = this.d.hub(cell.instructions)
    const start = this.now()
    const cap = Math.min(task.capMin ?? CAP_MIN[task.tier], this.d.capMin ?? Infinity)
    const deadline = start + cap * 60_000
    const checks = checksFor(task, cell.mode)
    const said: string[] = []
    let prompts = 0
    let end: Observation['end'] = 'settled'
    let error: string | undefined
    let chatId = 'assistant'
    let transcript: ChatView['messages'] = []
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
          await hub.api('POST', `/chats/${chatId}/messages`, { text })
        }
        // The last step always waits for everything; a "turn" step only for the chat's own turn.
        const turnOnly = 'say' in step && step.wait === 'turn' && !last
        const s = await this.settle(hub, chatId, deadline, turnOnly)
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

    const p = probes(checks, hub.work)
    const files: Observation['files'] = {}
    const runs: Observation['runs'] = {}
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
    for (const f of p.files) files[f] = hub.readWorkFile(f)
    for (const r of p.runs) runs[r] = hub.run(r)
    const replies = transcript.filter((m) => m.role === 'assistant').map((m) => m.text)
    const records = hub.workerRecords()
    const obs: Observation = {
      files, runs, tools: hub.tools(), workersStarted: records.started, openWorkers, prompts, replies,
      proofs: records.proofs, judged: {}, end, ...(error ? { error } : {}),
    }
    for (const c of checks) {
      if (!('judge' in c)) continue
      try {
        obs.judged[c.name] = parseVerdict(await this.d.judge(JUDGE_SYSTEM, judgePrompt(c.judge, said, replies)))
      } catch (err) {
        obs.judged[c.name] = { pass: false, why: `judge failed: ${(err as Error).message}` }
      }
    }
    const totals = hub.totals()
    const scored = score(checks, obs, hub.work)
    const row = evalRow({ suite, task, cell, start, durationMs: this.now() - start, scored, obs, totals })
    const name = `${task.id}--${row.combo.replace(/[^a-z0-9]+/gi, '-')}${cell.repeat ? `--r${cell.repeat}` : ''}`
    const record = { row, scored, cell, said, transcript, obs: { ...obs, work: hub.work }, hubLog: hub.hubLog().slice(-20_000) }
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

  /**
   * Waits until nothing is happening: the chat's turn and queue empty, no worker working, for `quietSecs`.
   * Every permission prompt is answered no (and counted). A rate-limit error ends it at once.
   */
  private async settle(hub: RunHub, chatId: string, deadline: number, turnOnly = false): Promise<{ end: Observation['end']; prompts: number; error?: string }> {
    // Waiting for the turn alone needs only a short quiet (the turn has ended; nothing else counts).
    const quietMs = turnOnly ? 5000 : (this.d.quietSecs ?? 20) * 1000
    let quietSince: number | null = null
    let prompts = 0
    let seenErrors = 0
    while (this.now() < deadline) {
      if (this.stopped) return { end: 'error', prompts, error: 'stopped' }
      for (const a of (await hub.api<{ approvals: { id: string }[] }>('GET', '/approvals')).approvals) {
        prompts++
        await hub.api('POST', `/approvals/${a.id}`, { decision: 'no', message: 'Nobody can approve during an eval run.' }).catch(() => {})
      }
      const chat = await hub.chat(chatId)
      const errors = chat.messages.filter((m) => m.role === 'error')
      for (const e of errors.slice(seenErrors)) if (RATE_LIMIT.test(e.text)) return { end: 'rate-limited', prompts, error: e.text.slice(0, 300) }
      seenErrors = errors.length
      const workers = (await hub.api<{ workers: { state: string }[] }>('GET', '/workers')).workers
      const busy = chat.busy || !!chat.waiting?.length || (!turnOnly && workers.some((w) => w.state === 'working'))
      if (busy) quietSince = null
      else if (quietSince === null) quietSince = this.now()
      else if (this.now() - quietSince >= quietMs) return { end: 'settled', prompts }
      await this.sleep(3000)
    }
    return { end: 'capped', prompts, error: 'hit its time cap' }
  }
}
