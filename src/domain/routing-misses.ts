// Routing misses (docs/designs/routing-misses.md): a message of his that went to the wrong place, spotted from
// the router log and the chats with no model, kept in Insights (`routing` view, no message text) and turned into
// a routing case (the eval task format, kept private in the hub's state). Pure rules: the signals, the record,
// the case, and how a replayed decision is scored.

import { BRIEF_SPLIT, assistantAskedLast, assistantTalkingLast } from './router.ts'
import type { Message } from './chat.ts'
import type { EvalTask } from './evals.ts'

/** One line of the router log (STATE_DIR/router-log.jsonl). `jobs`: the job chat ids listed then (newer lines). */
export interface LogLine {
  at: string
  text: string
  route: string
  to: string | null
  reason: string
  jobs?: string[]
}

export interface ChatMsg {
  id?: string
  at: string
  role: string
  source?: string
  text: string
}

/** A chat as the hub stores it (only what the signals read). */
export interface ChatFile {
  id: string
  title: string
  createdAt: string
  worker?: { byAssistant?: boolean; stopped?: boolean }
  messages: ChatMsg[]
}

export type Signal = 'moved' | 'not-for-you' | 'worker-asks' | 'resent' | 'wrong-chat' | 'corrected'
export const SIGNALS: readonly Signal[] = ['moved', 'not-for-you', 'worker-asks', 'resent', 'wrong-chat', 'corrected']

/**
 * Where a message went or should go: the Assistant, a new job, the router's own answer or status line, a job by
 * its title, or (a worker's reply relayed into his chat) `user`. `unknown`: the right place isn't clear yet.
 */
export type Place = string

/** A job as it stood when the missed message came: what a router saw. */
export interface JobThen {
  id: string
  title: string
  said: string[]
  lastReply: string
  repliedAt: number
  /** Its turn was running (older cases: not kept). */
  busy?: boolean
  finished?: boolean
  assistantJob?: boolean
}

export interface Miss {
  /** The missed message's time (ms): one miss per message, whatever signals saw it. */
  at: number
  signal: Signal
  /** route: a routing decision on his message; relay: a worker's reply shown in his chat. */
  kind: 'route' | 'relay'
  message: string
  wentTo: Place
  shouldGo: Place
  /** The router's reason for the decision (rule:named "printing", classifier, …), or the relay's. */
  rule: string
  /** What gave it away (his words, the worker's question), short. */
  evidence: string
  seenAt: number
  jobs: JobThen[]
  /** The Assistant had just asked him something (its answer goes to it). */
  assistantAsked: boolean
  /** He was talking with the Assistant (its own reply was the last thing in his chat, minutes before). */
  assistantTalking?: boolean
  /** The Assistant's own latest reply then, as the dispatcher is told it. */
  assistantLast?: string
  /** Relays: whose job it was and the report it came with. */
  relay?: { job: string; ownJob: boolean; report: { state: string; text: string } | null }
}

export const TAG = 'routing-miss'

/** His "that was for X" (the router's move rule). */
const MOVED = /^\s*that (?:last )?(?:one |message )?was (?:meant )?for (?:the )?(.+?)[.!]?\s*$/i
/** His "that wasn't for you / that job", at the start of his message. */
const NOT_FOR = /^\s*(?:no[,.!]?\s+)?(?:that|this)(?: last)?(?: one| message)? (?:wasn'?t|was not|isn'?t|is not) (?:meant )?for (?:you|that job|this job|that one|it|the \S+ (?:job|one))\b|^\s*wrong (?:chat|job|worker)\b/i
/** A worker asking whether his message was meant for it. */
const MEANT_FOR = /\b(?:(?:looks|seems|was|is|were) (?:it |this |that )?(?:meant|intended) for|was (?:that|this)(?: message)? (?:meant )?for (?:me|this job)|(?:isn'?t|not) (?:meant |intended )?for (?:me|this job)|meant for (?:another|a different|the assistant))\b/i
const NAMES_ASSISTANT = /(?:meant|intended) for (?:the |your )?assistant|for the assistant\b/i
/** He wonders whether a line in his chat was for him at all. */
const NOT_MINE = /\b(?:(?:is|was) (?:that|this)(?: \w+)? (?:meant )?for me\b|(?:don'?t|do not) know (?:if|whether) (?:that'?s|that is|this is|it'?s|it is) (?:meant )?for me|why (?:is |am i )?(?:that|this)(?: \w+)? (?:being )?(?:told|shown|sent) to me)/i
/** The Assistant saying the router's quick answer before it was wrong ("The earlier answer was wrong: it took…"). */
const CORRECTED = /\b(?:the|that|my) (?:earlier|previous|last|first|quick) answer (?:was|is) (?:wrong|off|mistaken|about something else)\b|\bignore (?:the|that|my) (?:earlier|previous|last|quick) answer\b/i
/** The Assistant telling him a line he saw wasn't his. */
const NOT_YOURS = /\b(?:that|this) (?:message|text|line|one) (?:wasn'?t|was not|isn'?t|is not) (?:meant )?for you\b/i

const WINDOW = 30 * 60_000
const RESEND_WINDOW = 15 * 60_000
const DECISIONS = ['job', 'new', 'assistant', 'answer', 'status']
const ms = (iso: string) => Date.parse(iso) || 0
const short = (s: string, n = 300) => s.replace(/\s+/g, ' ').trim().slice(0, n)

/** The Monday (local) that starts the week of a moment, YYYY-MM-DD: the Routing board's week. */
export function weekOf(t: number): string {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** A title with its punctuation gone: an event names "Limeade router" where the relay says "Limeade: router". */
const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])

/** How alike two messages are (shared words / all words), 0-1. */
export function likeness(a: string, b: string): number {
  const x = words(a), y = words(b)
  if (!x.size || !y.size) return 0
  const both = [...x].filter((w) => y.has(w)).length
  return both / (x.size + y.size - both)
}

/** The jobs a router would have listed at `t`: the log's own list when it has one, else workers busy around then. */
export function jobsAt(t: number, chats: readonly ChatFile[], listed?: readonly string[]): JobThen[] {
  const workers = chats.filter((c) => c.worker && ms(c.createdAt) < t)
  const pick = listed
    ? listed.map((id) => workers.find((c) => c.id === id)).filter((c): c is ChatFile => !!c)
    // (Older log lines have no list: the workers with a message in the 6 hours before, at most 10.)
    : workers.filter((c) => c.messages.some((m) => ms(m.at) <= t && ms(m.at) >= t - 6 * 3_600_000))
  return pick.slice(-10).map((c) => {
    const before = c.messages.filter((m) => ms(m.at) < t)
    const replies = before.filter((m) => m.role === 'assistant' && m.text.trim())
    return {
      id: c.id,
      title: c.title,
      said: before.filter((m) => m.role === 'user').map((m) => m.text.split(BRIEF_SPLIT)[0]!.trim().slice(0, 1500)).slice(-4),
      lastReply: (replies.at(-1)?.text ?? '').slice(0, 1500),
      repliedAt: ms(replies.at(-1)?.at ?? ''),
      ...(before.at(-1)?.role === 'user' ? { busy: true } : {}),
      ...(c.worker?.byAssistant ? { assistantJob: true } : {}),
    }
  }).sort((a, b) => a.repliedAt - b.repliedAt)
}

/** Where a decision line sent his message, as a place. */
export function placeOf(line: LogLine, chats: readonly ChatFile[]): Place {
  if (line.route === 'job' || line.route === 'move') return `job:${chats.find((c) => c.id === line.to)?.title ?? line.to ?? '?'}`
  return line.route
}

/** Every routing miss the log and chats show, oldest first, one per missed message. */
export function findMisses(log: readonly LogLine[], chats: readonly ChatFile[], now: number): Miss[] {
  const assistant = chats.find((c) => c.id === 'assistant')
  const decisions = log.filter((l) => DECISIONS.includes(l.route) || l.route === 'move')
  const out = new Map<number, Miss>()
  const asked = (t: number, text: string) => {
    if (!assistant) return false
    const msgs = assistant.messages.filter((m) => ms(m.at) <= t + 2000) as unknown as Message[]
    return assistantAskedLast(msgs, text)
  }
  const talking = (t: number, text: string) => {
    if (!assistant) return false
    const msgs = assistant.messages.filter((m) => ms(m.at) <= t + 2000) as unknown as Message[]
    return assistantTalkingLast(msgs, text, t)
  }
  const lastSaid = (t: number) => assistant?.messages.filter((m) => m.role === 'assistant' && m.source !== 'system' && m.text.trim() && ms(m.at) < t).at(-1)?.text.slice(0, 1500) ?? ''
  /** His whole message from his chat (the log keeps 600 characters). */
  const fullText = (l: LogLine) => assistant?.messages.find((m) => m.role === 'user' && Math.abs(ms(m.at) - ms(l.at)) < 60_000 && m.text.startsWith(l.text.slice(0, 200)))?.text ?? l.text
  const add = (l: LogLine, signal: Signal, shouldGo: Place, evidence: string, seenAt: number) => {
    const at = ms(l.at)
    if (out.has(at)) return
    out.set(at, {
      at, signal, kind: 'route', message: fullText(l), wentTo: placeOf(l, chats), shouldGo, rule: l.reason, evidence: short(evidence), seenAt,
      jobs: jobsAt(at, chats, l.jobs), assistantAsked: asked(at, l.text), ...(talking(at, fullText(l)) ? { assistantTalking: true } : {}), ...(lastSaid(at) ? { assistantLast: lastSaid(at) } : {}),
    })
  }
  /** The decision on his message just before line i (not a move or status). */
  const before = (i: number, kinds = ['job', 'new', 'assistant', 'answer']) => {
    for (let k = i - 1; k >= 0; k--) {
      const p = decisions[k]!
      if (ms(decisions[i]!.at) - ms(p.at) > WINDOW) return null
      if (kinds.includes(p.route)) return p
    }
    return null
  }

  decisions.forEach((l, i) => {
    // "That was for X": the last message he sent to a job or a new one belonged to X.
    // (When no job matched X, the router didn't move it: the right place is left for the weekly review.)
    if (l.route === 'move' || MOVED.test(l.text)) {
      const prev = before(i, ['job', 'new'])
      if (prev) add(prev, 'moved', l.route === 'move' ? placeOf(l, chats) : 'unknown', l.text, ms(l.at))
      return
    }
    if (NOT_FOR.test(l.text)) {
      const prev = before(i)
      if (prev) add(prev, 'not-for-you', 'unknown', l.text, ms(l.at))
      return
    }
    // The same request again within 15 minutes, sent somewhere else: the first time missed.
    for (let k = i - 1; k >= 0; k--) {
      const p = decisions[k]!
      if (ms(l.at) - ms(p.at) > RESEND_WINDOW) break
      if (p.route === 'move' || words(l.text).size < 4) continue
      if (likeness(p.text, l.text) >= 0.8 && placeOf(p, chats) !== placeOf(l, chats)) {
        add(p, 'resent', l.route === 'new' ? 'new' : placeOf(l, chats), l.text, ms(l.at))
        break
      }
    }
  })

  // A worker asking whether his message was meant for it.
  for (const c of chats) {
    if (!c.worker) continue
    c.messages.forEach((m, i) => {
      if (m.role !== 'assistant' || !MEANT_FOR.test(m.text)) return
      const his = c.messages.slice(0, i).reverse().find((u) => u.role === 'user')
      if (!his || ms(m.at) - ms(his.at) > WINDOW) return
      const line = decisions.find((l) => l.to === c.id && l.route === 'job' && Math.abs(ms(l.at) - ms(his.at)) < 5000 && his.text.startsWith(l.text.slice(0, 100)))
      if (line) add(line, 'worker-asks', NAMES_ASSISTANT.test(m.text) ? 'assistant' : 'unknown', m.text, ms(m.at))
    })
  }

  // The Assistant correcting the router's quick answer: that question was the Assistant's (it needed the thread).
  for (const m of assistant?.messages ?? []) {
    if (m.role !== 'assistant' || m.source === 'system' || !CORRECTED.test(m.text)) continue
    const line = [...decisions].reverse().find((l) => l.route === 'answer' && ms(l.at) <= ms(m.at) && ms(m.at) - ms(l.at) <= WINDOW)
    if (line) add(line, 'corrected', 'assistant', m.text, ms(m.at))
  }

  // A worker's reply shown in his chat that wasn't for him.
  if (assistant) {
    const msgs = assistant.messages
    msgs.forEach((m, i) => {
      const his = m.role === 'user' && NOT_MINE.test(m.text)
      const told = m.role === 'assistant' && m.source !== 'system' && NOT_YOURS.test(m.text)
      if (!his && !told) return
      // His words name the job ("it says the Limeade router thing"), else the one relay a job meant for the
      // Assistant (a question to it); never a guess between several.
      const said = his ? m.text : msgs.slice(0, i).reverse().find((x) => x.role === 'user')?.text ?? ''
      const relays = msgs.slice(0, i).map((x, k) => ({ x, k })).reverse()
        .filter(({ x }) => x.role === 'assistant' && x.source === 'system' && /^\[[^\]]+\]/.test(x.text) && ms(m.at) - ms(x.at) <= WINDOW)
      const eventOf = (k: number, job: string) => msgs.slice(0, k).reverse().find((e) => e.role === 'event' && bare(e.text.split(' · ')[0]!) === bare(job))
      const titleOfRelay = (t: string) => /^\[([^\]]+)\]/.exec(t)![1]!
      const named = relays.filter(({ x }) => likeness(titleOfRelay(x.text), said) > 0 && [...words(titleOfRelay(x.text))].filter((w) => words(said).has(w)).length >= 2)
      const toAssistant = relays.filter(({ x, k }) => /started by the Assistant: needs decision/i.test(eventOf(k, titleOfRelay(x.text))?.text ?? ''))
      const relayAt = named.length === 1 ? named[0] : toAssistant.length === 1 ? toAssistant[0] : null
      if (!relayAt) return
      const r = relayAt.x
      const at = ms(r.at)
      if (out.has(at)) return
      const job = /^\[([^\]]+)\]/.exec(r.text)![1]!
      const event = eventOf(relayAt.k, job)
      const state = /:\s*(needs decision|done|failed|blocked|paused)\s*$/i.exec(event?.text ?? '')?.[1]?.toLowerCase().replace(' ', '-') ?? null
      out.set(at, {
        at, signal: 'wrong-chat', kind: 'relay', message: r.text.replace(/^\[[^\]]+\]\s*/, ''), wentTo: 'user', shouldGo: 'assistant',
        rule: 'router:relay', evidence: short(m.text), seenAt: ms(m.at), jobs: [], assistantAsked: false,
        relay: { job, ownJob: !/started by the Assistant/i.test(event?.text ?? ''), report: state ? { state, text: r.text.replace(/^\[[^\]]+\]\s*/, '') } : null },
      })
    })
  }
  return [...out.values()].filter((m) => m.at <= now).sort((a, b) => a.at - b.at)
}

/** The Insights row for a miss (no message text: Insights keeps none). */
export interface MissRow {
  key: string
  start: number
  tag: string
  signal: Signal
  wentTo: string
  shouldGo: string
  rule: string
  week: string
  caseId: string
  record: string | null
}

/** Where a place reads on the board: a job's title stays out (it can carry his words); the kind is enough. */
const kindOf = (p: Place) => (p.startsWith('job:') ? 'job' : p)

/** The rule part of a router reason: 'rule:named "printing"' → 'rule:named'. */
const ruleOf = (r: string) => r.replace(/\s.*$/, '')

export function missRow(m: Miss, record: string | null): MissRow {
  return { key: String(m.at), start: m.at, tag: TAG, signal: m.signal, wentTo: kindOf(m.wentTo), shouldGo: kindOf(m.shouldGo), rule: ruleOf(m.rule), week: weekOf(m.at), caseId: caseId(m), record }
}

const pad = (n: number) => String(n).padStart(2, '0')
/** routing-20261217-2123-worker-asks: one per miss, from its UTC time and signal. */
export function caseId(m: Pick<Miss, 'at' | 'signal'>): string {
  const d = new Date(m.at)
  return `routing-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${m.signal}`
}

/**
 * What a routing case replays: his message, the jobs as they stood, and where it must (or, when the right place
 * isn't known yet, must not) go. Any router can be held to it: `route(message, jobs, assistantAsked)`.
 */
export interface RoutingReplay {
  kind: 'route' | 'relay'
  at: string
  signal: Signal
  message: string
  jobs: JobThen[]
  assistantAsked: boolean
  /** He was talking with the Assistant then (older cases: false). */
  assistantTalking?: boolean
  assistantLast?: string
  wentTo: Place
  /** Where it must go; null: only "not where it went". */
  shouldGo: Place | null
  relay?: Miss['relay']
}

/** A routing case: the eval task format (steps rebuild the jobs, then his message) plus what the fast replay reads. */
export type RoutingCase = EvalTask & { routing: RoutingReplay }

export function caseFor(m: Miss): RoutingCase {
  const shouldGo = m.shouldGo === 'unknown' ? null : m.shouldGo
  const steps = [...m.jobs.filter((j) => j.said[0]).map((j) => ({ say: j.said[0]!.slice(0, 1500) })), { say: m.message.slice(0, 1500) }]
  const step = steps.length
  const routed = shouldGo ? { step, to: shouldGo } : { step, not: m.wentTo }
  const when = new Date(m.at).toISOString().slice(0, 16).replace('T', ' ')
  return {
    id: caseId(m),
    tier: 'medium',
    title: `Routing miss ${when}Z (${m.signal})`,
    tests: `His message ${shouldGo ? `goes to ${shouldGo}` : `doesn't go to ${m.wentTo} again`} (it went to ${m.wentTo}, by ${ruleOf(m.rule)})`,
    steps,
    capMin: 15,
    checks: [{ name: 'Routed right', modes: ['assistant'], routed }],
    routing: { kind: m.kind, at: new Date(m.at).toISOString(), signal: m.signal, message: m.message, jobs: m.jobs, assistantAsked: m.assistantAsked, ...(m.assistantTalking ? { assistantTalking: true } : {}), ...(m.assistantLast ? { assistantLast: m.assistantLast } : {}), wentTo: m.wentTo, shouldGo, ...(m.relay ? { relay: m.relay } : {}) },
  } as RoutingCase
}

/** Does a place someone got to match the one wanted? Jobs by title: equal, or sharing at least half its words. */
export function samePlace(want: Place, got: Place): boolean {
  if (want === got) return true
  if (!want.startsWith('job:') || !got.startsWith('job:')) return false
  const w = words(want.slice(4)), g = words(got.slice(4))
  const both = [...w].filter((x) => g.has(x)).length
  return w.size > 0 && both * 2 >= w.size
}

/** A replayed (or run) decision against the case's want: `to` must match, `not` must not. */
export function routedRight(want: { to?: Place; not?: Place }, got: Place): { pass: boolean; why: string } {
  if (want.to !== undefined) return samePlace(want.to, got) ? { pass: true, why: `went to ${got}` } : { pass: false, why: `went to ${got}, wanted ${want.to}` }
  if (want.not !== undefined) return samePlace(want.not, got) ? { pass: false, why: `went to ${got} again` } : { pass: true, why: `went to ${got}, not ${want.not}` }
  return { pass: false, why: 'the check names no place' }
}

/** One case's replay result. */
export interface ReplayResult {
  id: string
  pass: boolean
  got: Place
  why: string
}

/** Every case that passed before still passes, and no fewer pass: the weekly change may ship. */
export function noWorse(before: readonly ReplayResult[], after: readonly ReplayResult[]): { ok: boolean; broke: string[]; before: number; after: number } {
  const now = new Map(after.map((r) => [r.id, r.pass]))
  const broke = before.filter((r) => r.pass && now.get(r.id) !== true).map((r) => r.id)
  const b = before.filter((r) => r.pass).length
  const a = after.filter((r) => r.pass).length
  return { ok: !broke.length && a >= b, broke, before: b, after: a }
}

/** Is it a routing case's JSON (the replay part checked)? */
export function isRoutingCase(v: unknown): v is RoutingCase {
  const r = (v as { routing?: Partial<RoutingReplay> } | null)?.routing
  return !!r && typeof r.message === 'string' && Array.isArray(r.jobs) && typeof r.wentTo === 'string' && (r.kind === 'route' || r.kind === 'relay')
}
