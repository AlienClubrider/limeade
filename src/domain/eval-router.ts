// Router mode, as an eval mode only (`limeade evals run --modes router`): the user's messages go to a router
// instead of the Assistant. Each message goes straight to the one-agent chat already doing that job, to a new
// chat when it's a new request, or is answered by the router itself when it asks what's running (from the
// hub's records, no model). Pure rules: the deterministic routes, the classifier's prompt and answer, the
// status answer and how a job's reply is labelled. Not part of Limeade's product.

import { FOR_USER } from './control-tools.ts'

/** A job the router has started: one plain chat, its conversation kept. */
export interface RouterJob {
  /** The chat's id on the throwaway hub. */
  chatId: string
  title: string
  /** What the user has sent to it, in order. */
  said: string[]
  busy: boolean
  /** Its latest reply (empty: none yet). */
  lastReply: string
  /** When that reply came (ms; app router): the newest across jobs is what he read last. */
  repliedAt?: number
  /** Its latest report (app router: the hub's record of report/ask/done), newer than his last message to it. */
  report?: { state: string; text: string }
  /** The hub closed it (its done passed): a message to it opens it again. */
  finished?: boolean
  /** The Assistant started and drives it (not his own job): its questions are the Assistant's unless an ask is marked for him. */
  assistantJob?: boolean
}

/** A worker handing back a message that wasn't about its job ("This isn't for me: …"): the Assistant's to sort out, never a question to him. */
export const handsBack = (ask: string): boolean => /^\s*this (?:isn['’]?t|is not) for me\b/i.test(ask)

/** Is this job's open question his to answer? His own jobs' always are; an Assistant job's only when its ask is marked for him. */
export function asksHim(j: RouterJob): boolean {
  if (j.report?.state === 'needs-decision' && handsBack(j.report.text)) return false
  if (!j.assistantJob) return true
  return j.report?.state === 'needs-decision' && j.report.text.startsWith(FOR_USER)
}

export type Route =
  | { kind: 'status' }
  | { kind: 'new'; title: string }
  | { kind: 'job'; chatId: string }
  /** "that was for X": the last routed message goes to X instead. */
  | { kind: 'move'; chatId: string }

/** "What's running?", "status?", "where are we": answered from the records, no model. */
const STATUS = /^\s*(?:(?:so|and|ok(?:ay)?),?\s+)?(?:what(?:'|’)?s|what is|what are)\s+(?:(?:still\s+)?running|going on|in progress|you (?:working on|doing))\b|^\s*(?:status|where are (?:we|things)|how are (?:we|things)(?: doing| going)?|any(?:thing)? (?:news|updates?))(?:\s+(?:on|with)\s+(?:all|everything|it all|that|all that|the jobs?))?\s*\??\s*$/i
const MOVE = /^\s*that (?:last )?(?:one |message )?was (?:meant )?for (?:the )?(.+?)[.!]?\s*$/i

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])

/** The job whose title shares most words with `name` (null: none shares any). */
export function jobNamed(name: string, jobs: readonly RouterJob[]): RouterJob | null {
  const want = words(name)
  let best: RouterJob | null = null
  let hits = 0
  for (const j of jobs) {
    const n = [...words(`${j.title} ${j.said[0] ?? ''}`)].filter((w) => want.has(w)).length
    if (n > hits) {
      best = j
      hits = n
    }
  }
  return best
}

/** The routes that need no model: a status question, a move, the first message of all. Null: ask the classifier. */
export function ruleRoute(text: string, jobs: readonly RouterJob[]): Route | null {
  if (STATUS.test(text)) return { kind: 'status' }
  const move = MOVE.exec(text)
  if (move) {
    const to = jobNamed(move[1]!, jobs)
    if (to) return { kind: 'move', chatId: to.chatId }
  }
  if (!jobs.length) return { kind: 'new', title: titleOf(text) }
  return null
}

/** A short title from the message itself, when the classifier gives none. */
export function titleOf(text: string): string {
  const t = text.replace(/\S*\/(\S+)/g, '$1').replace(/^(?:(?:also|and|quick one[^:,]*|please|can you|could you)[:,]?\s+)+/i, '').replace(/\s+/g, ' ').trim()
  const short = t.split(/[.:;!?](?:\s|$)/)[0]!.split(' ').slice(0, 6).join(' ')
  return (short.charAt(0).toUpperCase() + short.slice(1)).slice(0, 60) || 'New job'
}

export const CLASSIFIER_SYSTEM =
  'You route a user\'s chat message to one of their running jobs, or to a new job. Reply with JSON only, no prose: ' +
  '{"job": <the job number it continues, answers or changes>}, {"new": "<a 2-5 word title for the new job>"}, ' +
  'or {"status": true} when it only asks how the jobs stand. ' +
  'A message that refers to a job (by topic, file or "that one"), answers a job\'s question or changes its work belongs to that job. ' +
  'Anything else, including an unrelated quick question, is new.'

export function classifierPrompt(text: string, jobs: readonly RouterJob[]): string {
  const list = jobs.map((j, i) => {
    const q = questionIn(j.lastReply)
    const asking = q ? ` — it asked the user: ${q}` : ''
    return `${i + 1}. ${j.title}: ${j.said.map((s) => s.slice(0, 300)).join(' / ')}${asking}`
  })
  return ['Jobs:', ...list, '', `Message: ${text}`].join('\n')
}

const lastLine = (s: string) => s.trim().split('\n').filter((l) => l.trim()).at(-1)!.slice(0, 200)

/** The question a reply puts to the user (its last sentence ending in "?", wherever it is in the reply), or null. */
export function questionIn(reply: string): string | null {
  const q = reply.replace(/[*_`#>]/g, '').match(/[^.!?\n]*\?/g)?.at(-1)?.trim()
  return q ? q.slice(0, 200) : null
}

/** The classifier's answer as a route; anything unreadable is a new job (never a wrong one). */
export function readRoute(answer: string, text: string, jobs: readonly RouterJob[]): Route {
  const m = /\{[\s\S]*\}/.exec(answer)
  try {
    const j = JSON.parse(m?.[0] ?? '') as { job?: unknown; new?: unknown }
    const n = Number(j.job)
    if ((j as { status?: unknown }).status === true) return { kind: 'status' }
    if (Number.isInteger(n) && n >= 1 && n <= jobs.length) return { kind: 'job', chatId: jobs[n - 1]!.chatId }
    if (typeof j.new === 'string' && j.new.trim()) return { kind: 'new', title: j.new.trim().slice(0, 60) }
  } catch {}
  return { kind: 'new', title: titleOf(text) }
}

/** The router's own answer to "what's running?", from each job's state and latest reply. */
export function statusText(jobs: readonly RouterJob[]): string {
  if (!jobs.length) return 'Nothing is running.'
  const state = (j: RouterJob) => {
    const last = j.lastReply.trim() ? lastLine(j.lastReply.replace(/\*\*TL;DR:\*\*\s*/g, '')) : ''
    if (j.busy) return `working${last ? ` (last said: ${last})` : ''}`
    // What it reported beats a guess from its reply text.
    const r = j.report
    if (r) {
      const said = r.text.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (r.state === 'needs-decision') return asksHim(j) ? `waiting on your answer: ${said}` : `waiting on the Assistant: ${said}`
      if (r.state === 'done') return `finished: ${said}`
      if (r.state === 'blocked' || r.state === 'failed' || r.state === 'paused') return `${r.state}: ${said}`
    }
    if (!last) return 'not started'
    const q = questionIn(j.lastReply)
    return q ? (asksHim(j) ? `waiting on your answer: ${q}` : `waiting on the Assistant: ${q}`) : `finished: ${firstLine(j.lastReply)}`
  }
  const lines = jobs.map((j) => ({ j, s: state(j) }))
  const n = (p: string) => lines.filter((l) => l.s.startsWith(p)).length
  const waiting = n('waiting on your'), assistant = n('waiting on the Assistant'), done = n('finished'), busy = n('working')
  const other = jobs.length - waiting - assistant - done - busy
  const tldr = [`${busy} running`, waiting ? `${waiting} waiting on you` : '', assistant ? `${assistant} waiting on the Assistant` : '', done ? `${done} finished` : '', other ? `${other} stopped or not started` : ''].filter(Boolean).join(', ')
  return [`${tldr}.`, ...lines.map(({ j, s }) => `- **${j.title}**: ${s}`)].join('\n')
}

const firstLine = (s: string) => s.replace(/\*\*TL;DR:\*\*\s*/g, '').trim().split('\n').find((l) => l.trim())!.slice(0, 200)

/** A job's reply as it shows in the one stream, labelled with its job. */
export function labelled(title: string, text: string): string {
  return `[${title}] ${text}`
}

/** What the stream shows when a message is routed, so a misroute is visible at once. */
export function routeNote(route: Route, jobs: readonly RouterJob[]): string {
  const name = (id: string) => jobs.find((j) => j.chatId === id)?.title ?? 'a job'
  switch (route.kind) {
    case 'status': return 'Answered by the router'
    case 'new': return `Sent to a new job: ${route.title}`
    case 'job': return `Sent to ${name(route.chatId)}`
    case 'move': return `Moved to ${name(route.chatId)}`
  }
}
