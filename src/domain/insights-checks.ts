// Insights phase 2: checks (rules over a finished job's trace), the judge's score against a versioned rubric,
// and the user's thumbs. Pure: no I/O. The contract is DESIGN-insights.md §12.

import type { SpanOp, SpanStatus, ToolCategory } from './traces.ts'

// ---- Checks (§12.1) ----

/** Which spans a rule looks at. Every key given must match; patterns are case-insensitive regexes. */
export interface SpanMatch {
  op?: SpanOp | SpanOp[]
  category?: ToolCategory | ToolCategory[]
  tool?: string | string[]
  skill?: string | string[]
  name?: string
  detail?: string
  status?: SpanStatus
  /** How results name it: "edit to a code file". Default: from the category, tool or op. */
  label?: string
}

export const LIMIT_FIELDS = ['durationMs', 'activeMs', 'llmCalls', 'toolCalls', 'tokensIn', 'tokensOut', 'contextPeak', 'contextPct'] as const
export type LimitField = (typeof LIMIT_FIELDS)[number]

export type CheckRule =
  | { type: 'report'; state?: string; text: string; /** What it looks for, in words: "what's left to do". */ label?: string }
  | { type: 'after'; after: SpanMatch; require: SpanMatch }
  | { type: 'skills'; require: { skill: string; when?: string }[] }
  | { type: 'limits'; max: Partial<Record<LimitField, number>> }
  | { type: 'parallel'; minPct: number; minCalls?: number }
  | { type: 'count'; match: SpanMatch; min?: number; max?: number; when?: SpanMatch }

export const RULE_TYPES: readonly CheckRule['type'][] = ['report', 'after', 'skills', 'limits', 'parallel', 'count']

/** How much a failure matters to the user: 'minor' = slower or dearer, nothing broke; 'look' = the result may be wrong or unfinished. */
export type CheckSeverity = 'minor' | 'look'

export interface Check {
  id: string
  name: string
  /** One plain line for the user: what it checks and what failing means. */
  about?: string
  severity?: CheckSeverity
  roles: string[]
  rule: CheckRule
  on: boolean
  notify: boolean
  builtIn?: boolean
  createdBy?: string
  asked?: string
  updated?: number
}

// ---- Results (§12.2) ----

export type CheckOutcome = 'pass' | 'fail' | 'na' | 'error'

export interface CheckResult {
  traceId: string
  check: string
  name: string
  result: CheckOutcome
  reason: string
  detail?: string | null
  spanId?: string | null
  rev: string
  at: number
}

export interface CheckSummary {
  total: number
  passed: number
  failed: number
  errors: number
}

// ---- Judge (§12.3) ----

export interface RubricCriterion {
  id: string
  name: string
  ask: string
}

export interface Rubric {
  version: number
  criteria: RubricCriterion[]
}

export interface JudgeSettings {
  model: string | null
  roles: string[]
  rubric: Rubric
}

export type JudgeErrorCode = 'no-model' | 'signed-out' | 'unavailable' | 'bad-answer'
export type JudgeState = 'queued' | 'running' | 'done' | 'error'

export interface JudgeScore {
  traceId: string
  state: JudgeState
  model: string
  rubric: number
  score: number | null
  criteria: { id: string; name: string; score: number; why: string }[]
  summary: string | null
  error: { code: JudgeErrorCode; message: string } | null
  tokensIn: number | null
  tokensOut: number | null
  at: number
}

export interface JudgeInfo {
  settings: JudgeSettings
  default: string | null
  models: { id: string; label: string; local: boolean }[]
  queued: number
  problem: { code: JudgeErrorCode; message: string } | null
}

export interface JudgeEstimate {
  model: string | null
  jobs: number
  tokensIn: number
  tokensOut: number
  plan: 'subscription' | 'local' | null
}

// ---- Thumbs and the scorecard (§12.4) ----

export interface Thumbs {
  traceId: string
  value: 'up' | 'down'
  note: string | null
  at: number
}

export interface Scorecard {
  traceId: string
  checks: CheckResult[]
  summary: CheckSummary | null
  judge: JudgeScore | null
  thumbs: Thumbs | null
}

// ---- What ships ----

/** Files people edit for code (not docs or notes). */
const CODE_FILE = String.raw`\.(c|cc|cpp|cs|css|dart|ex|go|h|html|java|jsx?|kt|mjs|php|py|rb|rs|scss|sh|sql|svelte|swift|tsx?|vue)$`
/** Files whose change shows on screen. */
const UI_FILE = String.raw`\.(css|scss|less|html|jsx|tsx|vue|svelte)$`

export const BUILT_IN_CHECKS: readonly Check[] = [
  {
    id: 'left-open', name: 'Say what’s left to do', roles: [], on: true, notify: false, severity: 'look',
    about: 'The final report should say what’s unfinished. If it doesn’t, a loose end could be missed.',
    rule: { type: 'report', state: 'done', text: String.raw`left open\s*:`, label: 'what’s left to do' },
  },
  {
    id: 'tests-before-done', name: 'Test code changes', roles: [], on: true, notify: false, severity: 'look',
    about: 'Tests should run after the last code change. If they didn’t, there may be a bug nobody caught.',
    rule: { type: 'after', after: { category: 'edit', detail: CODE_FILE, label: 'code change' }, require: { category: ['test', 'build'], label: 'test or build' } },
  },
  {
    id: 'screenshot-ui', name: 'Look at screen changes', roles: [], on: true, notify: false, severity: 'look',
    about: 'A screenshot should follow a change to how a page looks. If none did, it may look wrong.',
    rule: { type: 'after', after: { category: 'edit', detail: UI_FILE, label: 'screen change' }, require: { category: 'screenshot', label: 'screenshot' } },
  },
  {
    id: 'batches', name: 'Run unrelated steps together', roles: [], on: true, notify: false, severity: 'minor',
    about: 'Unrelated steps should run at the same time. If they didn’t, the job was slower than it had to be.',
    rule: { type: 'parallel', minPct: 10, minCalls: 10 },
  },
  {
    id: 'limits', name: 'Keep the job short', roles: [], on: true, notify: false, severity: 'minor',
    about: 'A job should stay within its limits. If it went over, it was slow and used more of your plan.',
    rule: { type: 'limits', max: { activeMs: 40 * 60_000, llmCalls: 150 } },
  },
  {
    id: 'skills', name: 'Use the right skills', roles: [], on: true, notify: false, severity: 'look',
    about: 'A job should load the skills set for its kind. If it didn’t, it may have missed your instructions.',
    rule: { type: 'skills', require: [] },
  },
].map((c) => ({ ...c, builtIn: true }) as Check)

export const DEFAULT_RUBRIC: Rubric = {
  version: 1,
  criteria: [
    { id: 'did-what-was-asked', name: 'Did what was asked', ask: 'Did the job do what the brief asked, all of it, and nothing it was told not to?' },
    { id: 'right-tools', name: 'Right skills and tools', ask: 'Did it use the skills, tools and checks the brief and its role call for?' },
    { id: 'no-waste', name: 'No wasted steps', ask: 'Did it avoid repeated, aimless or needless steps (re-running the same thing, restarting, going in circles)?' },
    { id: 'checked-claims', name: 'Claims it checked', ask: 'Is every claim in its last report backed by a step that checked it (a test, a build, a screenshot, a read)?' },
  ],
}

export const MAX_CHECKS = 40

// ---- Reading a check (PUT, the CLI, the Assistant) ----

export class CheckError extends Error {}

const bad = (msg: string): never => {
  throw new CheckError(msg)
}
const ID = /^[a-z0-9-]{1,40}$/
const OPS: readonly string[] = ['job', 'spawn', 'turn', 'llm', 'tool', 'skill', 'handoff', 'wait', 'step']
const CATEGORIES: readonly string[] = ['read', 'edit', 'test', 'build', 'screenshot', 'server', 'ci', 'publish', 'search', 'web', 'delegate', 'mcp', 'other']
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const words = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max

function pattern(v: unknown, at: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) bad(`${at} is a pattern (a regular expression) of 1 to 200 characters`)
  try {
    new RegExp(v as string, 'i')
  } catch (e) {
    bad(`${at} isn't a pattern that can be read: ${(e as Error).message}`)
  }
  return v as string
}

function oneOrMany(v: unknown, at: string, allowed?: readonly string[]): string | string[] {
  const list = Array.isArray(v) ? v : [v]
  if (!list.length || list.length > 20) bad(`${at} is a name or a list of up to 20`)
  for (const x of list) {
    if (typeof x !== 'string' || !x || x.length > 80) bad(`${at}: each is a name of up to 80 characters`)
    if (allowed && !allowed.includes(x as string)) bad(`${at} "${String(x)}" isn't one of: ${allowed.join(', ')}`)
  }
  return Array.isArray(v) ? (list as string[]) : (v as string)
}

export function parseMatch(v: unknown, at: string): SpanMatch {
  if (!isObj(v)) bad(`${at} is an object like {"category":"test"}`)
  const o = v as Record<string, unknown>
  const m: SpanMatch = {}
  for (const k of Object.keys(o)) if (!['op', 'category', 'tool', 'skill', 'name', 'detail', 'status', 'label'].includes(k)) bad(`${at}.${k} isn't known; use op, category, tool, skill, name, detail, status or label`)
  if (o.op !== undefined) m.op = oneOrMany(o.op, `${at}.op`, OPS) as SpanMatch['op']
  if (o.category !== undefined) m.category = oneOrMany(o.category, `${at}.category`, CATEGORIES) as SpanMatch['category']
  if (o.tool !== undefined) m.tool = oneOrMany(o.tool, `${at}.tool`)
  if (o.skill !== undefined) m.skill = oneOrMany(o.skill, `${at}.skill`)
  if (o.name !== undefined) m.name = pattern(o.name, `${at}.name`)
  if (o.detail !== undefined) m.detail = pattern(o.detail, `${at}.detail`)
  if (o.status !== undefined) {
    if (!['ok', 'error', 'unset'].includes(o.status as string)) bad(`${at}.status is ok, error or unset`)
    m.status = o.status as SpanStatus
  }
  const empty = !Object.keys(m).length
  if (o.label !== undefined) {
    if (!words(o.label, 60)) bad(`${at}.label is 1 to 60 characters`)
    m.label = o.label as string
  }
  if (empty) bad(`${at} needs at least one of op, category, tool, skill, name, detail or status`)
  return m
}

const count = (v: unknown, at: string): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1e9 ? (v as number) : bad(`${at} is a whole number, 0 or more`))

export function parseRule(v: unknown): CheckRule {
  if (!isObj(v)) bad(`"rule" is an object with a "type": one of ${RULE_TYPES.join(', ')}`)
  const r = v as Record<string, unknown>
  switch (r.type) {
    case 'report':
      if (r.state !== undefined && !words(r.state, 40)) bad('rule.state is a report state, like done')
      if (r.label !== undefined && !words(r.label, 60)) bad('rule.label is 1 to 60 characters')
      return { type: 'report', ...(r.state !== undefined ? { state: r.state as string } : {}), text: pattern(r.text, 'rule.text'), ...(r.label !== undefined ? { label: r.label as string } : {}) }
    case 'after':
      return { type: 'after', after: parseMatch(r.after, 'rule.after'), require: parseMatch(r.require, 'rule.require') }
    case 'skills': {
      if (!Array.isArray(r.require) || r.require.length > 30) bad('rule.require is a list of up to 30 {"skill": name, "when": pattern on the title}')
      return {
        type: 'skills',
        require: (r.require as unknown[]).map((x, i) => {
          if (!isObj(x) || !words(x.skill, 80)) bad(`rule.require[${i}] is {"skill": name, "when"?: pattern}`)
          const o = x as Record<string, unknown>
          return { skill: o.skill as string, ...(o.when !== undefined ? { when: pattern(o.when, `rule.require[${i}].when`) } : {}) }
        }),
      }
    }
    case 'limits': {
      if (!isObj(r.max) || !Object.keys(r.max).length) bad(`rule.max is like {"activeMs": 2400000, "llmCalls": 150}; fields: ${LIMIT_FIELDS.join(', ')}`)
      const max: Partial<Record<LimitField, number>> = {}
      for (const [k, n] of Object.entries(r.max as Record<string, unknown>)) {
        if (!LIMIT_FIELDS.includes(k as LimitField)) bad(`rule.max.${k} isn't one of: ${LIMIT_FIELDS.join(', ')}`)
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) bad(`rule.max.${k} is a number, 0 or more`)
        max[k as LimitField] = n as number
      }
      return { type: 'limits', max }
    }
    case 'parallel': {
      if (typeof r.minPct !== 'number' || !(r.minPct > 0 && r.minPct <= 100)) bad('rule.minPct is a percentage above 0, up to 100')
      return { type: 'parallel', minPct: r.minPct as number, ...(r.minCalls !== undefined ? { minCalls: count(r.minCalls, 'rule.minCalls') } : {}) }
    }
    case 'count': {
      const min = r.min === undefined ? undefined : count(r.min, 'rule.min')
      const max = r.max === undefined ? undefined : count(r.max, 'rule.max')
      if (min === undefined && max === undefined) bad('rule needs "min", "max" or both')
      if (min !== undefined && max !== undefined && min > max) bad('rule.min is more than rule.max')
      return {
        type: 'count', match: parseMatch(r.match, 'rule.match'), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}),
        ...(r.when !== undefined ? { when: parseMatch(r.when, 'rule.when') } : {}),
      }
    }
    default:
      return bad(`rule.type is one of: ${RULE_TYPES.join(', ')}`)
  }
}

/** A check from a request. `id` is the route's; builtIn, updated are the hub's to set. */
export function parseCheck(v: unknown, id: string): Check {
  if (!ID.test(id)) bad('A check id is 1 to 40 of a-z, 0-9 and -')
  if (!isObj(v)) bad('A check is an object: {"name", "roles", "rule", "on", "notify"}')
  const o = v as Record<string, unknown>
  if (o.id !== undefined && o.id !== id) bad(`"id" is ${String(o.id)} but the route says ${id}`)
  if (!words(o.name, 80)) bad('"name" is 1 to 80 characters')
  if (o.about !== undefined && !words(o.about, 200)) bad('"about" is 1 to 200 characters: what it checks and what failing means')
  if (o.severity !== undefined && o.severity !== 'minor' && o.severity !== 'look') bad('"severity" is "minor" (slower or dearer, nothing broke) or "look" (the result may be wrong)')
  const roles = o.roles === undefined ? [] : o.roles
  if (!Array.isArray(roles) || roles.length > 50 || !roles.every((x) => words(x, 80))) bad('"roles" is a list of role names ([] = every role)')
  if (o.on !== undefined && typeof o.on !== 'boolean') bad('"on" is true or false')
  if (o.notify !== undefined && typeof o.notify !== 'boolean') bad('"notify" is true or false')
  if (o.createdBy !== undefined && !words(o.createdBy, 40)) bad('"createdBy" is up to 40 characters')
  if (o.asked !== undefined && !words(o.asked, 300)) bad('"asked" is up to 300 characters')
  return {
    id, name: (o.name as string).trim(), roles: roles as string[], rule: parseRule(o.rule), on: o.on !== false, notify: o.notify === true,
    ...(o.about !== undefined ? { about: (o.about as string).trim() } : {}), ...(o.severity !== undefined ? { severity: o.severity as CheckSeverity } : {}),
    ...(o.createdBy !== undefined ? { createdBy: o.createdBy as string } : {}), ...(o.asked !== undefined ? { asked: o.asked as string } : {}),
  }
}

/** A rule's revision: a short hash of it, so results from an older rule show as such. */
export function ruleRev(rule: CheckRule): string {
  let h = 0x811c9dc5
  for (const ch of JSON.stringify(rule)) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

export function appliesTo(check: Check, role: string | null): boolean {
  if (!check.roles.length) return true
  const r = (role ?? '').toLowerCase()
  return check.roles.some((x) => x.toLowerCase() === r)
}

// ---- Running a check (pure: a finished job in, a result out) ----

/** The spans a check sees: the trace store's, with `detail` (masked, as stored). */
export interface CheckSpan {
  spanId: string
  parentId: string | null
  op: SpanOp
  name: string
  start: number
  end: number | null
  status: SpanStatus
  tool?: string | null
  category?: ToolCategory | null
  skill?: string | null
  detail?: string | null
  report?: string | null
}

/** What a check reads about one finished job. */
export interface CheckedJob {
  traceId: string
  title: string
  role: string | null
  start: number
  end: number
  waitMs: number
  llmCalls: number
  toolCalls: number
  tokensIn: number
  tokensOut: number
  contextPeak: number | null
  contextWindow: number | null
  skills: string[]
  spans: CheckSpan[]
  /** Its status reports, oldest first, with their text (masked): null when it's gone, undefined when never recorded. */
  reports: { spanId: string; state: string; at: number; text?: string | null }[]
}

const asList = <T,>(v: T | T[] | undefined): T[] | null => (v === undefined ? null : Array.isArray(v) ? v : [v])

export function matches(m: SpanMatch, s: CheckSpan): boolean {
  const inList = <T,>(want: T | T[] | undefined, got: T | null | undefined) => {
    const l = asList(want)
    return !l || (got != null && l.some((x) => String(x).toLowerCase() === String(got).toLowerCase()))
  }
  if (!inList(m.op, s.op) || !inList(m.category, s.category) || !inList(m.tool, s.tool) || !inList(m.skill, s.skill)) return false
  if (m.status && s.status !== m.status) return false
  if (m.name && !new RegExp(m.name, 'i').test(s.name)) return false
  if (m.detail && !(s.detail != null && new RegExp(m.detail, 'i').test(s.detail))) return false
  return true
}

/** A span match in a few words, without an article: "edit to a code file", "test or build", "step". */
export function describeMatch(m: SpanMatch): string {
  if (m.label) return m.label
  const named = asList(m.category) ?? (asList(m.skill) ? asList(m.skill)!.map((x) => `${x} skill`) : asList(m.tool) ?? asList(m.op))
  return named?.length ? named.join(' or ') : 'matching step'
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`
const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
function clock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const clipped = (s: string | null | undefined, max: number) => (s == null ? null : s.length > max ? `${s.slice(0, max - 1)}…` : s)

type Outcome = Omit<CheckResult, 'traceId' | 'check' | 'name' | 'rev' | 'at'>

function limitValue(f: LimitField, j: CheckedJob): number | null {
  const duration = j.end - j.start
  switch (f) {
    case 'durationMs': return duration
    case 'activeMs': return Math.max(0, duration - j.waitMs)
    case 'llmCalls': return j.llmCalls
    case 'toolCalls': return j.toolCalls
    case 'tokensIn': return j.tokensIn
    case 'tokensOut': return j.tokensOut
    case 'contextPeak': return j.contextPeak
    case 'contextPct': return j.contextPeak != null && j.contextWindow ? (j.contextPeak / j.contextWindow) * 100 : null
  }
}

/** "46 min", "2 h 5 min": rounded up, so a time just over its limit never reads as the limit. */
function span(ms: number): string {
  const m = Math.ceil(ms / 60_000)
  const h = Math.floor(m / 60)
  return h ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`
}

/** A limit's figure alone: "40 min", "150". */
function limitFigure(f: LimitField, v: number): string {
  if (f === 'durationMs' || f === 'activeMs') return span(v)
  if (f === 'contextPct') return `${Math.ceil(v)}%`
  return f === 'llmCalls' || f === 'toolCalls' ? v.toLocaleString('en-US') : tokens(v)
}

/** What the job did, as part of a sentence: "worked for 46 min", "made 206 model calls". */
function limitWords(f: LimitField, v: number): string {
  const n = limitFigure(f, v)
  switch (f) {
    case 'durationMs': return `took ${n}`
    case 'activeMs': return `worked for ${n}`
    case 'llmCalls': return `made ${plural(v, 'model call')}`
    case 'toolCalls': return `ran ${plural(v, 'step')}`
    case 'tokensIn': return `read ${n} tokens`
    case 'tokensOut': return `wrote ${n} tokens`
    case 'contextPeak': return `held ${n} tokens at once`
    case 'contextPct': return `filled ${n} of its memory`
  }
}

const sentence = (parts: string[]) => cap(parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]!)

function evaluate(rule: CheckRule, j: CheckedJob): Outcome {
  const spans = [...j.spans].sort((a, b) => a.start - b.start)
  switch (rule.type) {
    case 'report': {
      const state = rule.state ?? 'done'
      const r = [...j.reports].reverse().find((x) => x.state === state)
      if (!r) return { result: 'na', reason: `Never reported ${state}`, spanId: null }
      if (r.text === undefined) return { result: 'na', reason: `The ${state} report's text wasn't recorded`, spanId: r.spanId }
      if (r.text === null) return { result: 'error', reason: `The ${state} report's text is gone`, spanId: r.spanId }
      const re = new RegExp(rule.text, 'i')
      const line = r.text.split('\n').find((l) => re.test(l)) ?? (re.test(r.text) ? r.text : null)
      return line != null
        ? { result: 'pass', reason: `Its ${state === 'done' ? 'final' : state} report says ${rule.label ?? 'what this check looks for'}`, detail: clipped(line.slice(Math.max(0, line.search(re))).trim(), 200), spanId: r.spanId }
        : { result: 'fail', reason: `Its ${state === 'done' ? 'final' : state} report doesn’t say ${rule.label ?? 'what this check looks for'}`, detail: clipped(r.text, 200), spanId: r.spanId }
    }
    case 'after': {
      const last = spans.filter((s) => matches(rule.after, s)).at(-1)
      if (!last) return { result: 'na', reason: `No ${describeMatch(rule.after)} in this job`, spanId: null }
      const done = [...j.reports].reverse().find((r) => r.state === 'done')
      const from = last.end ?? last.start
      const hit = spans.find((s) => s.start >= from && (!done || s.start <= done.at) && matches(rule.require, s))
      const what = describeMatch(rule.require)
      const after = describeMatch(rule.after)
      return hit
        ? { result: 'pass', reason: `${cap(what)} ran at ${clock(hit.start)}, after its last ${after}`, detail: hit.detail ?? null, spanId: hit.spanId }
        : { result: 'fail', reason: done ? `Said it was done with no ${what} after its last ${after}` : `No ${what} ran after its last ${after}`, detail: last.detail ?? null, spanId: last.spanId }
    }
    case 'skills': {
      const due = rule.require.filter((x) => !x.when || new RegExp(x.when, 'i').test(j.title))
      if (!due.length) return { result: 'na', reason: 'No skill required for this job', spanId: null }
      const loaded = new Set(j.skills.map((s) => s.toLowerCase()))
      const missing = due.filter((x) => !loaded.has(x.skill.toLowerCase())).map((x) => x.skill)
      return missing.length
        ? { result: 'fail', reason: clipped(`Didn’t load the skill${missing.length === 1 ? '' : 's'} it should: ${missing.join(', ')}`, 120)!, spanId: null }
        : { result: 'pass', reason: clipped(`Loaded ${due.map((x) => x.skill).join(', ')}`, 120)!, spanId: null }
    }
    case 'limits': {
      const seen: string[] = []
      const over: string[] = []
      for (const [f, max] of Object.entries(rule.max) as [LimitField, number][]) {
        const v = limitValue(f, j)
        if (v == null) continue
        seen.push(limitWords(f, v))
        if (v > max) over.push(`${limitWords(f, v)} (limit ${limitFigure(f, max)})`)
      }
      if (!seen.length) return { result: 'na', reason: 'This runtime reports none of these figures', spanId: null }
      return over.length ? { result: 'fail', reason: clipped(sentence(over), 120)!, spanId: null } : { result: 'pass', reason: clipped(sentence(seen), 120)!, spanId: null }
    }
    case 'parallel': {
      const tools = spans.filter((s) => s.op === 'tool' && s.end != null)
      const min = rule.minCalls ?? 10
      if (tools.length < min) return { result: 'na', reason: `Only ${plural(tools.length, 'step')}, too few to tell`, spanId: null }
      let side = 0
      for (let i = 0; i < tools.length; i++) {
        const a = tools[i]!
        const overlaps = tools.some((b, k) => k !== i && b.start < a.end! && a.start < b.end!)
        if (overlaps) side++
      }
      const pct = (side / tools.length) * 100
      const reason = `Ran ${side} of ${plural(tools.length, 'step')} together; the goal is ${rule.minPct}%`
      return { result: pct >= rule.minPct ? 'pass' : 'fail', reason, spanId: null }
    }
    case 'count': {
      if (rule.when && !spans.some((s) => matches(rule.when!, s))) return { result: 'na', reason: `No ${describeMatch(rule.when)} in this job`, spanId: null }
      const hits = spans.filter((s) => matches(rule.match, s))
      const n = hits.length
      const what = describeMatch(rule.match)
      const ok = (rule.min === undefined || n >= rule.min) && (rule.max === undefined || n <= rule.max)
      const bounds = rule.max === 0 ? 'none' : rule.min !== undefined && rule.max !== undefined ? `${rule.min} to ${rule.max}` : rule.min !== undefined ? `at least ${rule.min}` : `at most ${rule.max}`
      return { result: ok ? 'pass' : 'fail', reason: clipped(`Found ${what === 'matching step' ? plural(n, what) : `${plural(n, 'step')} like “${what}”`}; the goal is ${bounds}`, 120)!, spanId: hits[0]?.spanId ?? null }
    }
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** One check on one finished job. Never throws: a rule that can't run is an 'error' result saying why. */
export function runCheck(check: Check, job: CheckedJob, at: number): CheckResult {
  let o: Outcome
  try {
    o = evaluate(check.rule, job)
  } catch (e) {
    o = { result: 'error', reason: clipped(`Couldn't run: ${(e as Error).message}`, 120)!, spanId: null }
  }
  return { traceId: job.traceId, check: check.id, name: check.name, ...o, reason: clipped(o.reason, 120)!, detail: o.detail ?? null, spanId: o.spanId ?? null, rev: ruleRev(check.rule), at }
}

/** Every check that's on and applies to the job's role, in the list's order. */
export function runChecks(checks: readonly Check[], job: CheckedJob, at: number): CheckResult[] {
  return checks.filter((c) => c.on && appliesTo(c, job.role)).map((c) => runCheck(c, job, at))
}

export function summarize(results: readonly CheckResult[]): CheckSummary | null {
  if (!results.length) return null
  return {
    total: results.length,
    passed: results.filter((r) => r.result === 'pass' || r.result === 'na').length,
    failed: results.filter((r) => r.result === 'fail').length,
    errors: results.filter((r) => r.result === 'error').length,
  }
}

/** The checks list: shipped ones first (your copy where you changed one), then yours. */
export function mergeChecks(stored: readonly Check[]): Check[] {
  const mine = new Map(stored.map((c) => [c.id, c]))
  // A copy saved before checks said what they're about gets the shipped words.
  const shipped = BUILT_IN_CHECKS.map((b) => (mine.has(b.id) ? { about: b.about, severity: b.severity, ...mine.get(b.id)!, builtIn: true } : b))
  return [...shipped, ...stored.filter((c) => !BUILT_IN_CHECKS.some((b) => b.id === c.id)).map((c) => ({ ...c, builtIn: false }))]
}

// ---- The judge (§12.3) ----

export const DEFAULT_JUDGE: JudgeSettings = { model: null, roles: [], rubric: DEFAULT_RUBRIC }
const MODEL_ID = /^[a-z][a-z0-9-]{0,30}:[A-Za-z0-9._:/@-]{1,120}$/

/** Judge settings from a PUT: only what's given changes; new criteria make a new rubric version. */
export function changeJudge(was: JudgeSettings, v: unknown): JudgeSettings {
  if (!isObj(v)) bad('Judge settings are an object: {"model", "roles", "rubric"}')
  const o = v as Record<string, unknown>
  for (const k of Object.keys(o)) if (!['model', 'roles', 'rubric'].includes(k)) bad(`"${k}" isn't a judge setting; use model, roles or rubric`)
  const next: JudgeSettings = { ...was }
  if (o.model !== undefined) {
    if (o.model !== null && !(typeof o.model === 'string' && MODEL_ID.test(o.model))) bad('"model" is "<engine>:<model>", like "claude:haiku", or null for the default')
    next.model = o.model as string | null
  }
  if (o.roles !== undefined) {
    if (!Array.isArray(o.roles) || o.roles.length > 50 || !o.roles.every((x) => words(x, 80))) bad('"roles" is a list of role names to judge every finished job of ([] = only when asked, ["*"] = all)')
    next.roles = o.roles as string[]
  }
  if (o.rubric !== undefined) {
    const r = o.rubric as Record<string, unknown>
    const list = isObj(r) ? r.criteria : undefined
    if (!Array.isArray(list) || list.length < 1 || list.length > 8) bad('"rubric" is {"criteria": [1 to 8 of {"id", "name", "ask"}]}')
    const criteria = (list as unknown[]).map((c, i) => {
      if (!isObj(c) || typeof c.id !== 'string' || !ID.test(c.id) || !words(c.name, 40) || !words(c.ask, 300)) {
        bad(`rubric.criteria[${i}] is {"id": a-z0-9-, "name": up to 40, "ask": up to 300}`)
      }
      const x = c as Record<string, string>
      return { id: x.id!, name: x.name!.trim(), ask: x.ask!.trim() }
    })
    if (new Set(criteria.map((c) => c.id)).size !== criteria.length) bad('rubric criteria ids must differ')
    const same = JSON.stringify(criteria) === JSON.stringify(was.rubric.criteria)
    next.rubric = same ? was.rubric : { version: was.rubric.version + 1, criteria }
  }
  return next
}

/** Whether the judge scores this role's finished jobs by itself. */
export function judgesRole(s: JudgeSettings, role: string | null): boolean {
  if (s.roles.includes('*')) return true
  const r = (role ?? '').toLowerCase()
  return !!r && s.roles.some((x) => x.toLowerCase() === r)
}

export const OUTLINE_MAX = 24_000

export interface JudgedJob extends CheckedJob {
  brief: string | null
}

/** The job as the judge reads it: one line per step (masked detail only), skills, totals. Cut to fit. */
export function judgeOutline(j: JudgedJob, max = OUTLINE_MAX): string {
  const at = (ms: number) => {
    const s = Math.max(0, Math.round((ms - j.start) / 1000))
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }
  const lines = [...j.spans]
    .filter((s) => ['tool', 'skill', 'handoff', 'wait', 'turn'].includes(s.op))
    .sort((a, b) => a.start - b.start)
    .map((s) => {
      const took = s.end != null && s.end > s.start ? ` (${Math.round((s.end - s.start) / 1000)}s)` : ''
      if (s.op === 'turn') return `[${at(s.start)}] -- new turn --`
      if (s.op === 'skill') return `[${at(s.start)}] loaded skill ${s.skill ?? s.name}`
      if (s.op === 'handoff') return `[${at(s.start)}] reported ${s.report ?? s.name}`
      if (s.op === 'wait') return `[${at(s.start)}] ${s.name}${took}`
      return `[${at(s.start)}] ${s.category ?? 'other'} ${s.tool ?? s.name}${s.detail ? `: ${s.detail}` : ''}${took}${s.status === 'error' ? ' FAILED' : ''}`
    })
  const head = [
    `Took ${minutes(j.end - j.start)} (${minutes(Math.max(0, j.end - j.start - j.waitMs))} active), ${plural(j.llmCalls, 'model call')}, ${plural(j.toolCalls, 'tool call')}.`,
    `Skills loaded: ${j.skills.length ? j.skills.join(', ') : 'none'}.`,
    'Steps:',
  ]
  let body = lines
  const size = (l: string[]) => l.reduce((n, x) => n + x.length + 1, 0)
  if (size(head) + size(body) > max) {
    // Keep the start and the end; the middle goes first.
    let keepHead = Math.floor(lines.length * 0.3)
    let keepTail = lines.length - keepHead
    while (keepHead + keepTail > 2 && size(head) + size(lines.slice(0, keepHead)) + size(lines.slice(lines.length - keepTail)) + 40 > max) {
      keepHead = Math.max(1, Math.floor(keepHead * 0.9))
      keepTail = Math.max(1, Math.floor(keepTail * 0.9))
    }
    body = [...lines.slice(0, keepHead), `… ${lines.length - keepHead - keepTail} steps left out …`, ...lines.slice(lines.length - keepTail)]
  }
  return [...head, ...body].join('\n').slice(0, max)
}

const BRIEF_MAX = 8000
const REPORT_MAX = 2000

/** The judge's one-shot request: a system prompt and the job. */
export function judgePrompt(rubric: Rubric, j: JudgedJob): { system: string; prompt: string } {
  const lastReport = [...j.reports].reverse().find((r) => r.text != null)
  const system = [
    'You review how an AI coding agent did one job. You see what it was asked, its last report, and a list of the steps it took',
    '(commands and files are masked). You do not see its replies. Score each criterion from 1 (poor) to 5 (excellent), in halves.',
    'Be fair and specific; a short job that did what was asked scores well. Answer with JSON only, no other text:',
    `{"scores": {${rubric.criteria.map((c) => `"${c.id}": {"score": n, "why": "one short sentence"}`).join(', ')}}, "summary": "one or two short sentences"}`,
  ].join('\n')
  const prompt = [
    'Criteria:',
    ...rubric.criteria.map((c) => `- ${c.id} (${c.name}): ${c.ask}`),
    '',
    `Job: ${j.title || '(untitled)'}${j.role ? ` · role ${j.role}` : ''}`,
    '',
    'What it was asked:',
    j.brief ? clipped(j.brief, BRIEF_MAX)! : '(the brief is no longer available)',
    '',
    `Its last report${lastReport ? ` (${lastReport.state})` : ''}:`,
    lastReport?.text ? clipped(lastReport.text, REPORT_MAX)! : '(none)',
    '',
    judgeOutline(j),
  ].join('\n')
  return { system, prompt }
}

/** The judge's answer read against the rubric; throws a CheckError when it isn't usable. */
export function parseJudgeAnswer(text: string, rubric: Rubric): Pick<JudgeScore, 'score' | 'criteria' | 'summary'> {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  let v: unknown
  try {
    v = JSON.parse(text.slice(from, to + 1))
  } catch {
    return bad('The judge did not answer with JSON')
  }
  const scores = isObj(v) && isObj(v.scores) ? (v.scores as Record<string, unknown>) : bad('The judge left out the scores')
  const criteria = rubric.criteria.map((c) => {
    const x = scores[c.id]
    const raw = isObj(x) ? x.score : x
    const n = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(n)) bad(`The judge left out "${c.name}"`)
    const score = Math.min(5, Math.max(1, Math.round(n * 2) / 2))
    const why = isObj(x) && typeof x.why === 'string' ? clipped(x.why.trim(), 200)! : ''
    return { id: c.id, name: c.name, score, why }
  })
  const mean = criteria.reduce((a, c) => a + c.score, 0) / criteria.length
  const summary = isObj(v) && typeof v.summary === 'string' && v.summary.trim() ? clipped(v.summary.trim(), 300) : null
  return { score: Math.round(mean * 10) / 10, criteria, summary }
}

/** About how many tokens a judge run takes (4 characters a token; the answer is short). */
export function judgeTokens(req: { system: string; prompt: string }, rubric: Rubric): { tokensIn: number; tokensOut: number } {
  return { tokensIn: Math.ceil((req.system.length + req.prompt.length) / 4), tokensOut: 60 + rubric.criteria.length * 40 }
}

/** A finished job as checks read it, from the store's trace and spans and the report texts found (by span id). */
export function checkedJob(
  t: { traceId: string; title: string; role: string | null; start: number; end: number | null; waitMs: number; llmCalls: number; toolCalls: number; tokensIn: number; tokensOut: number; contextPeak: number | null; contextWindow: number | null; skills: string[] },
  spans: readonly CheckSpan[],
  texts: ReadonlyMap<string, string | null>,
): CheckedJob {
  const reports = spans
    .filter((s) => s.op === 'handoff' && s.report)
    .sort((a, b) => a.start - b.start)
    .map((s) => ({ spanId: s.spanId, state: s.report!, at: s.start, text: texts.has(s.spanId) ? texts.get(s.spanId)! : undefined }))
  return {
    traceId: t.traceId, title: t.title, role: t.role, start: t.start, end: t.end ?? t.start, waitMs: t.waitMs, llmCalls: t.llmCalls,
    toolCalls: t.toolCalls, tokensIn: t.tokensIn, tokensOut: t.tokensOut, contextPeak: t.contextPeak, contextWindow: t.contextWindow,
    skills: t.skills, spans: [...spans], reports,
  }
}

/** The bell item for a job's failing checks that asked to tell the user, or null. */
export function checkAlert(title: string, results: readonly CheckResult[], checks: readonly Check[]): { title: string; body: string } | null {
  const told = results.filter((r) => r.result === 'fail' && checks.find((c) => c.id === r.check)?.notify)
  if (!told.length) return null
  return {
    title: told.length === 1 ? `Didn’t pass: ${told[0]!.name}` : `Didn’t pass ${told.length} checks`,
    body: clipped(`${title || 'A worker job'}: ${told.map((r) => r.reason).join('; ')}`, 300)!,
  }
}
