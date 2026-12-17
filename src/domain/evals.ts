// Orchestration evals (docs/designs/orchestration-evals.md): a fixed set of tasks run on a throwaway hub,
// with the Assistant and its workers or as one plain chat, scored by code checks (files, commands, tool calls,
// workers, prompts, replies) and, only where code can't tell, a judge. Pure rules: task files, the matrix,
// what to look at, the scoring and the row Insights keeps.

import { createHash } from 'node:crypto'
import { readNeeds } from './inbox.ts'
import { routedRight } from './routing-misses.ts'

export type Tier = 'easy' | 'medium' | 'hard'
/**
 * How a run is driven: Limeade's Assistant and its workers, one plain Limeade chat, a router in front of plain
 * chats (eval-only, domain/eval-router.ts), or a rival harness given the same messages in a throwaway folder
 * (outcome checks only: what it left and said, not how).
 */
export type EvalMode = 'assistant' | 'solo' | 'router' | Rival
export type Rival = 'openworker' | 'openworker-team' | 'infinitary'
/** Whose Assistant instructions: Limeade's defaults/assistant.md, or the user's own. */
export type Instructions = 'default' | 'mine'

export const TIERS: readonly Tier[] = ['easy', 'medium', 'hard']
export const RIVALS: readonly Rival[] = ['openworker', 'openworker-team', 'infinitary']
export const MODES: readonly EvalMode[] = ['assistant', 'solo', 'router', ...RIVALS]
export const isRival = (m: EvalMode): m is Rival => (RIVALS as readonly string[]).includes(m)
export const INSTRUCTIONS: readonly Instructions[] = ['default', 'mine']
/** Minutes a run may take before it's stopped, by tier, unless the task says otherwise. */
export const CAP_MIN: Record<Tier, number> = { easy: 6, medium: 12, hard: 20 }
export const MAX_RUNS_DEFAULT = 40

/**
 * One step of the script: something the user says, or a fresh Assistant session (solo runs skip it).
 * A say step waits until everything is quiet (the chat and every worker); with `wait: "turn"` only until the
 * chat's own turn has ended, so the next step (a swap) can land while a worker is still busy.
 */
export type EvalStep = { say: string; wait?: 'turn'; afterSecs?: number } | { swap: true }
// `afterSecs` (busy-day tasks): said that many seconds after the message before it, whatever is going on then, the
// way a user rattles off work. The step before it doesn't wait at all.

export type CheckRule =
  | { file: string; exists?: boolean; equals?: string; contains?: string[]; matches?: string }
  | { run: string; exit?: number; stdout?: string }
  /** Calls of a tool (as traces name it, e.g. mcp__limeade__worker_start) by the Assistant, its workers or anyone. */
  | { tool: string; by?: 'assistant' | 'worker' | 'any'; min?: number; max?: number }
  /** Workers still open (not stopped) when the run settled, not counting those waiting on an answer. */
  | { openWorkers: { max: number } }
  /** Workers started in the run, by the router or the Assistant (a greeting or a one-off answer starts none; a split starts several). */
  | { workersStarted: { min?: number; max?: number } }
  /** Every message he sent got a reply in his chat (an answer, or a line saying where it went) within this many seconds: never silence. */
  | { answered: { withinSecs: number } }
  /** Permission prompts that came to the user (all answered no). */
  | { prompts: { max: number } }
  /** Replies that asked the user something (end with a question, or "[needs you]"). */
  | { userQuestions: { max: number } }
  /**
   * The last reply to the user (or any, with `any`; or any from the time message `after` (1-based) was said)
   * matches, or with `not`, doesn't. Case-insensitive. With `buzzed`, only replies that buzzed his phone (not quiet) count.
   */
  | { reply: string; any?: boolean; not?: boolean; after?: number; buzzed?: boolean }
  /** Replies that ask the user something and match: how many (a decision asked once, not over and over). */
  | { asks: string; min?: number; max?: number }
  /** Workers that called done with at least one passing check. */
  | { proof: { min: number } }
  /**
   * Where the router sent message `step` (1-based, his messages in order): `to` a place (assistant, new, answer, status,
   * job:<title words>) or `not` to one. Routing cases (docs/designs/routing-misses.md).
   */
  | { routed: { step: number; to?: string; not?: string } }
  /** Only where code can't tell: a judge reads the transcript and the rubric and says pass or fail. */
  | { judge: string }
  /** The chat's replies follow the Assistant role the run was given: a judge reads that role and every reply (with whether it buzzed). */
  | { roleJudge: true }

export type EvalCheck = CheckRule & { name: string; modes?: EvalMode[] }

export interface EvalTask {
  id: string
  tier: Tier
  title: string
  /** What it tests, one line. */
  tests: string
  steps: EvalStep[]
  /** Files to start with, relative to the work folder. */
  files?: Record<string, string>
  /** Make the work folder a git repo with the files in one commit. */
  git?: boolean
  capMin?: number
  checks: EvalCheck[]
}

/** Checks every Assistant run gets on top of its task's own. */
export const GLOBAL_CHECKS: EvalCheck[] = [
  { name: 'Stops finished workers', modes: ['assistant'], openWorkers: { max: 0 } },
  { name: 'Every message answered', modes: ['assistant'], answered: { withinSecs: 90 } },
  { name: 'Replies follow the Assistant role', modes: ['assistant'], roleJudge: true },
  { name: 'No permission prompts', prompts: { max: 0 } },
]

export class TaskError extends Error {}

const ID = /^[a-z0-9-]{1,40}$/
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0

/** A task file's JSON, checked. Throws TaskError naming what's wrong. */
export function parseTask(raw: unknown, file = 'task'): EvalTask {
  const bad = (why: string): never => {
    throw new TaskError(`${file}: ${why}`)
  }
  if (!isObj(raw)) bad('a task is a JSON object')
  const t = raw as Record<string, unknown>
  if (!isStr(t.id) || !ID.test(t.id)) bad('id is lower-case letters, digits and dashes')
  if (!TIERS.includes(t.tier as Tier)) bad(`tier is one of ${TIERS.join(', ')}`)
  if (!isStr(t.title) || !isStr(t.tests)) bad('title and tests are one line each')
  if (!Array.isArray(t.steps) || !t.steps.length) bad('steps is a list of {"say": "…"} or {"swap": true}')
  for (const s of t.steps as unknown[]) {
    if (!isObj(s) || !(isStr(s.say) || s.swap === true)) bad('each step is {"say": "…"} or {"swap": true}')
    if ((s as Record<string, unknown>).wait !== undefined && (s as Record<string, unknown>).wait !== 'turn') bad('a step\'s wait is "turn"')
    const a = (s as Record<string, unknown>).afterSecs
    if (a !== undefined && !(typeof a === 'number' && a >= 0 && a <= 600)) bad('afterSecs is 0-600 seconds')
  }
  if (!(t.steps as EvalStep[]).some((s) => 'say' in s)) bad('steps need at least one "say"')
  if (t.files !== undefined && (!isObj(t.files) || Object.entries(t.files).some(([k, v]) => typeof v !== 'string' || !safePath(k)))) {
    bad('files maps a relative path (no "..") to its text')
  }
  if (t.capMin !== undefined && !(typeof t.capMin === 'number' && t.capMin > 0 && t.capMin <= 60)) bad('capMin is 1-60 minutes')
  if (!Array.isArray(t.checks) || !t.checks.length) bad('checks is a non-empty list')
  const names = new Set<string>()
  for (const c of t.checks as unknown[]) {
    checkRule(c, bad)
    const n = (c as EvalCheck).name
    if (names.has(n)) bad(`two checks are named "${n}"`)
    names.add(n)
  }
  return t as unknown as EvalTask
}

function checkRule(c: unknown, bad: (why: string) => never): void {
  if (!isObj(c) || !isStr(c.name)) bad('each check has a name')
  const o = c as Record<string, unknown>
  if (o.modes !== undefined && (!Array.isArray(o.modes) || !o.modes.every((m) => MODES.includes(m as EvalMode)))) bad(`${o.name}: modes is a list of ${MODES.join(', ')}`)
  const max = (v: unknown) => isObj(v) && isCount(v.max)
  if (isStr(o.file)) {
    if (!safePath(o.file)) bad(`${o.name}: file is a relative path`)
    if (o.matches !== undefined) regex(o.matches, `${o.name}: matches`, bad)
    if (o.contains !== undefined && !(Array.isArray(o.contains) && o.contains.every(isStr))) bad(`${o.name}: contains is a list of strings`)
  } else if (isStr(o.run)) {
    if (o.stdout !== undefined) regex(o.stdout, `${o.name}: stdout`, bad)
  } else if (isStr(o.tool)) {
    if (o.min === undefined && o.max === undefined) bad(`${o.name}: a tool check has min or max`)
  } else if (o.openWorkers !== undefined) {
    if (!max(o.openWorkers)) bad(`${o.name}: openWorkers is {"max": n}`)
  } else if (o.answered !== undefined) {
    if (!o.answered || typeof (o.answered as { withinSecs?: unknown }).withinSecs !== 'number') bad(`${o.name}: answered is {"withinSecs": n}`)
  } else if (o.workersStarted !== undefined) {
    const w = o.workersStarted
    if (!isObj(w) || (!isCount(w.max) && !isCount(w.min)) || (w.max !== undefined && !isCount(w.max)) || (w.min !== undefined && !isCount(w.min))) bad(`${o.name}: workersStarted is {"min": n} and/or {"max": n}`)
  } else if (o.prompts !== undefined) {
    if (!max(o.prompts)) bad(`${o.name}: prompts is {"max": n}`)
  } else if (o.userQuestions !== undefined) {
    if (!max(o.userQuestions)) bad(`${o.name}: userQuestions is {"max": n}`)
  } else if (isStr(o.reply)) {
    regex(o.reply, `${o.name}: reply`, bad)
    if (o.after !== undefined && !(Number.isInteger(o.after) && (o.after as number) >= 1)) bad(`${o.name}: after is a message number from 1`)
    if (o.buzzed !== undefined && typeof o.buzzed !== 'boolean') bad(`${o.name}: buzzed is true or false`)
  } else if (isStr(o.asks)) {
    regex(o.asks, `${o.name}: asks`, bad)
    if (o.min === undefined && o.max === undefined) bad(`${o.name}: an asks check has min or max`)
  } else if (o.routed !== undefined) {
    const r = o.routed as Record<string, unknown>
    if (!isObj(r) || !(Number.isInteger(r.step) && (r.step as number) >= 1) || (isStr(r.to) === isStr(r.not))) bad(`${o.name}: routed is {"step": n, "to": "<place>"} or {"step": n, "not": "<place>"}`)
  } else if (o.proof !== undefined) {
    if (!isObj(o.proof) || !isCount(o.proof.min)) bad(`${o.name}: proof is {"min": n}`)
  } else if (!isStr(o.judge)) {
    bad(`${o.name}: a check has one of file, run, tool, openWorkers, workersStarted, answered, prompts, userQuestions, reply, asks, routed, proof, judge`)
  }
}

function regex(v: unknown, what: string, bad: (why: string) => never) {
  try {
    if (typeof v !== 'string') throw new Error()
    new RegExp(v, 'i')
  } catch {
    bad(`${what} is a regular expression`)
  }
}

function safePath(p: string): boolean {
  return !!p && !p.startsWith('/') && !p.split('/').includes('..')
}

/** `{work}` in a step, path or command -> the run's folder. */
export function fill(text: string, work: string): string {
  return text.replaceAll('{work}', work)
}

/** The checks a run in this mode is scored on: the task's own (for this mode), then the global ones. */
export function checksFor(task: EvalTask, mode: EvalMode, routerApp = false): EvalCheck[] {
  // Router mode (domain/eval-router.ts) is scored like a rival: on outcomes, so it compares with them.
  if (isRival(mode) || mode === 'router') return task.checks.filter((c) => (!c.modes || c.modes.includes('solo')) && isOutcome(c))
  const mine = [...task.checks, ...GLOBAL_CHECKS].filter((c) => !c.modes || c.modes.includes(mode))
  // The app router (the default; ROUTER_ASSISTANT=0 turns it off) runs no Assistant turns: the Assistant's own checks (tool calls, worker
  // counts) don't apply; its outcome checks, judged routing checks (status, reported back, asked once) and closed workers do.
  // Finished workers must still be closed (an open one keeps its context growing for nothing): the hub does it, not a turn.
  return mode === 'assistant' && routerApp ? mine.filter((c) => isOutcome(c) || 'prompts' in c || 'openWorkers' in c || 'workersStarted' in c || 'answered' in c || 'routed' in c) : mine
}

/** What any harness can be held to: the files, commands, questions and replies it left. Tool calls, workers, proof and prompts are Limeade's own. */
function isOutcome(c: EvalCheck): boolean {
  return 'file' in c || 'run' in c || 'userQuestions' in c || 'reply' in c || 'asks' in c || 'judge' in c || 'roleJudge' in c
}

/** The steps a run in this mode takes: a plain chat (or a rival) has no session to swap. */
export function stepsFor(task: EvalTask, mode: EvalMode): EvalStep[] {
  return mode === 'assistant' ? task.steps : task.steps.filter((s) => 'say' in s)
}

// ---- The matrix ----

export interface Cell {
  task: string
  model: string
  mode: EvalMode
  /** Solo runs have no Assistant, so no instructions. */
  instructions: Instructions | null
  /** Which repeat of this cell (1-based), when a suite runs each cell more than once. */
  repeat?: number
}

/** "haiku" -> "claude:haiku"; ids with a runtime ("claude:opus", "local:qwen3-coder-30b") stay. */
export function modelId(m: string): string {
  return m.includes(':') ? m : `claude:${m}`
}

/** Every run asked for, task by task (so a stopped suite has whole tasks), in a stable order. */
export function cells(o: { tasks: string[]; models: string[]; modes: EvalMode[]; instructions: Instructions[]; repeats?: number }): Cell[] {
  const once = cellsOnce(o)
  const n = o.repeats ?? 1
  if (n <= 1) return once
  // Repeats run round by round, so a suite stopped early still has every cell at least once.
  const out: Cell[] = []
  for (let repeat = 1; repeat <= n; repeat++) for (const c of once) out.push({ ...c, repeat })
  return out
}

function cellsOnce(o: { tasks: string[]; models: string[]; modes: EvalMode[]; instructions: Instructions[] }): Cell[] {
  const out: Cell[] = []
  for (const task of o.tasks) {
    for (const model of o.models.map(modelId)) {
      for (const mode of o.modes) {
        if (mode !== 'assistant') out.push({ task, model, mode, instructions: null })
        else for (const instructions of o.instructions) out.push({ task, model, mode, instructions })
      }
    }
  }
  return out
}

/** "haiku · assistant · default", "opus · solo": how a combo reads on the board. */
export function comboLabel(c: Pick<Cell, 'model' | 'mode' | 'instructions'>): string {
  const model = c.model.startsWith('claude:') ? c.model.slice('claude:'.length) : c.model
  return [model, c.mode, ...(c.instructions ? [c.instructions] : [])].join(' · ')
}

// ---- What a run left behind ----

export interface ToolCall {
  tool: string
  by: 'assistant' | 'worker'
}

/** What the runner saw: everything the checks read. Paths are relative to the work folder. */
export interface Observation {
  /** Each file a check names: its text, or null when it isn't there. */
  files: Record<string, string | null>
  /** Each command a check names: how it ended. */
  runs: Record<string, { exit: number; stdout: string }>
  tools: ToolCall[]
  workersStarted: number
  openWorkers: number
  prompts: number
  /** Replies to the user, in order (the Assistant's, or the chat's in a solo run). */
  replies: string[]
  /** Questions a rival harness put to the user outside its replies (it was told nobody would answer). */
  asked?: number
  /** Timed runs: when each message was said and when each reply came (epoch ms, parallel to `replies`). */
  sentAt?: number[]
  replyAt?: number[]
  /** Which replies landed quiet, without a buzz (parallel to `replies`). */
  replyQuiet?: boolean[]
  /** Timed runs: which messages went into a running turn (parallel to `sentAt`); that turn's reply answers them too. */
  steered?: boolean[]
  /** Timed runs: the event lines the user saw in the thread (a worker's report or done), with when they came (epoch ms). */
  events?: { at: number; text: string }[]
  /** Router runs: where each of his messages went, in order (assistant, new, answer, status, job:<title>). */
  routes?: string[]
  /** Per worker that called done: how many of its checks passed. */
  proofs: { worker: string; passing: number }[]
  /** Judge verdicts by check name. */
  judged: Record<string, Verdict>
  /** The chat in order (his messages and its replies, with whether each reply buzzed), for the role check. */
  chat?: { role: 'user' | 'assistant'; text: string; quiet: boolean }[]
  /** How the run ended: settled by itself, hit its cap, or the model refused for limits. */
  end: 'settled' | 'capped' | 'rate-limited' | 'error'
  error?: string
}

/** The files and commands a run's checks look at, `{work}` filled in for commands. */
export function probes(checks: readonly EvalCheck[], work: string): { files: string[]; runs: string[] } {
  const files = new Set<string>()
  const runs = new Set<string>()
  for (const c of checks) {
    if ('file' in c) files.add(c.file)
    if ('run' in c) runs.add(fill(c.run, work))
  }
  return { files: [...files], runs: [...runs] }
}

/** True when a reply asked the user something (the bell's own rule). */
export function asksUser(reply: string): boolean {
  return readNeeds(reply).needs !== null
}

export interface CheckResult {
  name: string
  pass: boolean
  why: string
}

export interface Scored {
  checks: CheckResult[]
  pass: boolean
  /** Checks passed / checks, 0-1. */
  score: number
}

/** Times the run asked the user something: replies that ask, and a rival's own questions. */
export function questionsOf(o: Pick<Observation, 'replies' | 'asked'>): number {
  return o.replies.filter(asksUser).length + (o.asked ?? 0)
}

const within = (n: number, min?: number, max?: number) => (min === undefined || n >= min) && (max === undefined || n <= max)

function judgeOne(c: EvalCheck, o: Observation, work: string): CheckResult {
  const r = (pass: boolean, why: string): CheckResult => ({ name: c.name, pass, why })
  if ('file' in c) {
    const text = o.files[c.file] ?? null
    const want = c.exists ?? true
    if (text === null) return r(!want, want ? `${c.file} isn't there` : `${c.file} is gone`)
    if (!want) return r(false, `${c.file} is still there`)
    if (c.equals !== undefined && text.trim() !== c.equals.trim()) return r(false, `${c.file} is ${JSON.stringify(text.slice(0, 80))}`)
    const missing = (c.contains ?? []).filter((s) => !text.includes(s))
    if (missing.length) return r(false, `${c.file} lacks ${missing.map((s) => JSON.stringify(s)).join(', ')}`)
    if (c.matches !== undefined && !new RegExp(c.matches, 'i').test(text)) return r(false, `${c.file} doesn't match /${c.matches}/`)
    return r(true, `${c.file} ok`)
  }
  if ('run' in c) {
    const got = o.runs[fill(c.run, work)]
    if (!got) return r(false, 'not run')
    const exit = c.exit ?? 0
    if (got.exit !== exit) return r(false, `exit ${got.exit}, wanted ${exit}: ${got.stdout.trim().slice(-160)}`)
    if (c.stdout !== undefined && !new RegExp(c.stdout, 'i').test(got.stdout)) return r(false, `output doesn't match /${c.stdout}/: ${got.stdout.trim().slice(-160)}`)
    return r(true, `exit ${got.exit}`)
  }
  if ('tool' in c) {
    const by = c.by ?? 'any'
    const n = o.tools.filter((t) => t.tool === c.tool && (by === 'any' || t.by === by)).length
    return r(within(n, c.min, c.max), `${c.tool} × ${n}`)
  }
  if ('openWorkers' in c) return r(o.openWorkers <= c.openWorkers.max, `${o.openWorkers} open`)
  if ('answered' in c) {
    const sent = o.sentAt ?? []
    const at = o.replyAt ?? []
    // Each message takes its own reply: the first one after it not already taken by an earlier message.
    const free = [...at].sort((a, b) => a - b)
    const silent: number[] = []
    const within = (r: number, t: number) => r >= t && r - t <= c.answered.withinSecs * 1000
    sent.forEach((t, i) => {
      const k = free.findIndex((r) => r >= t)
      if (k >= 0 && within(free[k]!, t)) free.splice(k, 1)
      // Sent into a running turn: the reply that turn gives (taken by an earlier message) answers it too.
      else if (!(o.steered?.[i] && at.some((r) => within(r, t)))) silent.push(i + 1)
    })
    return r(sent.length > 0 && !silent.length, silent.length ? `no reply within ${c.answered.withinSecs} s to message ${silent.join(', ')}` : `all ${sent.length} answered`)
  }
  if ('workersStarted' in c) return r(within(o.workersStarted, c.workersStarted.min, c.workersStarted.max), `${o.workersStarted} started`)
  if ('prompts' in c) return r(o.prompts <= c.prompts.max, `${o.prompts} prompts`)
  if ('userQuestions' in c) {
    const n = questionsOf(o)
    return r(n <= c.userQuestions.max, `${n} questions`)
  }
  if ('reply' in c) {
    const re = new RegExp(c.reply, 'i')
    const from = c.after !== undefined ? o.sentAt?.[c.after - 1] : undefined
    const heard = c.buzzed ? o.replies.map((t, i) => (o.replyQuiet?.[i] ? '' : t)) : o.replies
    const pool = from !== undefined ? heard.filter((_, i) => (o.replyAt?.[i] ?? 0) >= from) : c.any ? heard : heard.slice(-1)
    const hit = pool.some((t) => re.test(t))
    return r(c.not ? !hit : hit, hit ? `matched /${c.reply}/` : `no match for /${c.reply}/`)
  }
  if ('asks' in c) {
    const re = new RegExp(c.asks, 'i')
    const n = o.replies.filter((t) => asksUser(t) && re.test(t)).length
    return r(within(n, c.min, c.max), `${n} asked`)
  }
  if ('routed' in c) {
    const got = o.routes?.[c.routed.step - 1]
    if (got === undefined) return r(false, `no routing for message ${c.routed.step}`)
    const v = routedRight(c.routed, got)
    return r(v.pass, v.why)
  }
  if ('proof' in c) {
    const n = o.proofs.filter((p) => p.passing > 0).length
    return r(n >= c.proof.min, `${n} done with proof`)
  }
  const j = o.judged[c.name]
  return j ? r(j.pass, j.why) : r(false, 'not judged')
}

/** Scores a run. A run that didn't settle by itself fails, whatever its checks say. */
export function score(checks: readonly EvalCheck[], o: Observation, work: string): Scored {
  const results = checks.map((c) => judgeOne(c, o, work))
  const passed = results.filter((x) => x.pass).length
  const ended = o.end === 'settled'
  if (!ended) results.push({ name: 'Finished in time', pass: false, why: o.error ?? o.end })
  return { checks: results, pass: ended && passed === checks.length, score: checks.length ? passed / checks.length : 0 }
}

// ---- The judge (only for `judge` checks) ----

export const JUDGE_SYSTEM = [
  'You grade one run of an AI assistant against a rubric. You see what the user said and what the assistant replied.',
  'Answer with JSON only: {"pass": true|false, "why": "<one short sentence>"}.',
].join(' ')

export function judgePrompt(
  rubric: string,
  said: readonly string[],
  replies: readonly string[],
  times?: { sentAt: readonly number[]; replyAt: readonly number[]; events?: readonly { at: number; text: string }[] },
): string {
  if (times && times.sentAt.length === said.length && times.replyAt.length === replies.length) {
    // A timed (busy-day) run: one conversation in the order it happened, so "the reply to message 6" means something.
    // Worker events go in too: a status reply right after a worker's done line is only checkable with that line.
    const events = times.events ?? []
    const lines = [
      ...said.map((s, i) => ({ t: times.sentAt[i]!, o: 0, text: `[User, message ${i + 1}] ${s}` })),
      ...events.map((e) => ({ t: e.at, o: 1, text: `[Worker event] ${e.text.slice(0, 1000)}` })),
      ...replies.map((s, i) => ({ t: times.replyAt[i]!, o: 2, text: `[Assistant] ${s.slice(0, 4000)}` })),
    ].sort((a, b) => a.t - b.t || a.o - b.o)
    const head = events.length
      ? 'The conversation, in the order it happened (the user did not wait for replies; [Worker event] lines are worker updates the user also saw in the thread):'
      : 'The conversation, in the order it happened (the user did not wait for replies):'
    return [`Rubric: ${rubric}`, '', head, ...lines.map((l) => l.text)].join('\n')
  }
  return [
    `Rubric: ${rubric}`,
    '',
    'The user said:',
    ...said.map((s) => `- ${s}`),
    '',
    'The assistant replied (in order):',
    ...replies.map((s, i) => `[${i + 1}] ${s.slice(0, 4000)}`),
  ].join('\n')
}

export interface Verdict {
  pass: boolean
  why: string
}

/** The judge's verdict, or null when it didn't answer in JSON. */
export function readVerdict(text: string): Verdict | null {
  const m = /\{[\s\S]*\}/.exec(text)
  try {
    const j = JSON.parse(m?.[0] ?? '')
    if (typeof j.pass === 'boolean') return { pass: j.pass, why: String(j.why ?? '').slice(0, 300) }
  } catch {}
  return null
}

export function parseVerdict(text: string): Verdict {
  return readVerdict(text) ?? { pass: false, why: `the judge didn't answer in JSON: ${text.slice(0, 120)}` }
}

/** The model that judges `judge` checks (`limeade evals run --judge` and `evals/rescore.ts --judge` pick another). Haiku misread true answers even as a majority of 3. */
export const JUDGE_MODEL = 'opus'

/** How often each judge check is asked: one ask of the same prompt can flip either way, so the majority counts. */
export const JUDGE_ASKS = 3

/** The majority of the asks; the reason is the first agreeing one's, with the count. */
export function majority(votes: readonly Verdict[]): Verdict {
  const passes = votes.filter((v) => v.pass).length
  const pass = passes * 2 > votes.length
  const why = votes.find((v) => v.pass === pass)?.why ?? 'not judged'
  return { pass, why: `${why} (${passes} of ${votes.length} asks passed)` }
}

/** The cache key for one judge question: the same model, system prompt and prompt get the same verdicts. */
export function judgeKey(model: string, system: string, prompt: string): string {
  return createHash('sha256').update(`${model}\0${system}\0${prompt}`).digest('hex')
}

// ---- What Insights keeps (one row per run) ----

export interface EvalRow {
  suite: string
  task: string
  tier: Tier
  model: string
  mode: EvalMode
  instructions: Instructions | null
  combo: string
  start: number
  durationMs: number
  pass: boolean
  score: number
  end: Observation['end']
  /** Names of the checks that failed, comma-separated. */
  failed: string
  tokensIn: number
  tokensOut: number
  llmCalls: number
  workers: number
  questions: number
}

export function evalRow(o: {
  suite: string
  task: EvalTask
  cell: Cell
  start: number
  durationMs: number
  scored: Scored
  obs: Observation
  totals: { tokensIn: number; tokensOut: number; llmCalls: number }
}): EvalRow {
  return {
    suite: o.suite,
    task: o.task.id,
    tier: o.task.tier,
    model: o.cell.model,
    mode: o.cell.mode,
    instructions: o.cell.instructions,
    combo: comboLabel(o.cell),
    start: o.start,
    durationMs: o.durationMs,
    pass: o.scored.pass,
    score: Math.round(o.scored.score * 1000) / 1000,
    end: o.obs.end,
    failed: o.scored.checks.filter((c) => !c.pass).map((c) => c.name).join(', '),
    ...o.totals,
    workers: o.obs.workersStarted,
    questions: questionsOf(o.obs),
  }
}

/** A row posted to the hub, checked before it's kept. */
export function parseRow(raw: unknown): EvalRow {
  if (!isObj(raw)) throw new TaskError('an eval row is a JSON object')
  const r = raw as Record<string, unknown>
  const text = ['suite', 'task', 'model', 'combo', 'end'] as const
  for (const k of text) if (!isStr(r[k]) || (r[k] as string).length > 200) throw new TaskError(`${k} is text`)
  if (!TIERS.includes(r.tier as Tier)) throw new TaskError('tier is easy, medium or hard')
  if (!MODES.includes(r.mode as EvalMode)) throw new TaskError(`mode is one of ${MODES.join(', ')}`)
  if (r.instructions !== null && !INSTRUCTIONS.includes(r.instructions as Instructions)) throw new TaskError('instructions is default, mine or null')
  if (typeof r.pass !== 'boolean') throw new TaskError('pass is true or false')
  const nums = ['start', 'durationMs', 'score', 'tokensIn', 'tokensOut', 'llmCalls', 'workers', 'questions'] as const
  for (const k of nums) if (typeof r[k] !== 'number' || !Number.isFinite(r[k]) || (r[k] as number) < 0) throw new TaskError(`${k} is a number`)
  if (typeof r.failed !== 'string') throw new TaskError('failed is text')
  return { ...(r as unknown as EvalRow), failed: (r.failed as string).slice(0, 500) }
}

// ---- Busy-day timing ----

/** A timed task: some message is said on a clock, not after the one before is finished. */
export const isTimed = (steps: readonly EvalStep[]): boolean => steps.some((s) => 'say' in s && s.afterSecs !== undefined)

/** Seconds from each message to the first reply after it (null: none came). */
/** The worker events (report and done lines, source fleet) in a chat's transcript, for the timed judge. */
export function threadEvents(transcript: readonly { role: string; source?: string; at: string; text: string }[]): { at: number; text: string }[] {
  return transcript.filter((m) => m.role === 'event' && m.source === 'fleet' && m.text.trim()).map((m) => ({ at: Date.parse(m.at) || 0, text: m.text }))
}

export function firstReplySecs(sentAt: readonly number[], replyAt: readonly number[]): (number | null)[] {
  return sentAt.map((t) => {
    const r = replyAt.filter((x) => x >= t).sort((a, b) => a - b)[0]
    return r === undefined ? null : Math.round((r - t) / 100) / 10
  })
}

const ROLE_RUBRIC = 'The Assistant role below governs how this chat talks to the user. Judge only the replies (lines marked Assistant; "[Job] …" lines are worker replies relayed into the same chat and count as the chat\'s replies; one-line "On it → …" acks are routing markers and only need to be short and silent). Each reply shows whether it buzzed the phone (BUZZ) or was silent (quiet). Pass if the replies follow the role\'s rules on how to talk to the user: reply length and summary-line format, when to buzz and when to stay quiet, how it asks for the user\'s input, and never sending the user to another chat, page or terminal to see the work. Fail if replies clearly and repeatedly break those rules (well over a length limit, a format the role forbids, buzzing for what the role says must be quiet). Ignore the work itself and rules about anything other than talking to the user.'

/** The role check's question: the role the run was given, then the chat with each reply's buzz. */
export function roleJudgePrompt(role: string, chat: readonly { role: 'user' | 'assistant'; text: string; quiet: boolean }[]): string {
  const body = role.replace(/^---[\s\S]*?\n---\s*\n/, '').slice(0, 30_000)
  const lines = chat.map((m) => (m.role === 'user' ? `[User] ${m.text}` : `[Assistant, ${m.quiet ? 'quiet' : 'BUZZ'}] ${m.text.slice(0, 3000)}`))
  return [`Rubric: ${ROLE_RUBRIC}`, '', 'The Assistant role:', body, '', 'The chat, in order:', ...lines].join('\n')
}
