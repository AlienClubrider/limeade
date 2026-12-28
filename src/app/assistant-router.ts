// The router Assistant's hub side (the default, rules in domain/router.ts). The user's message to the
// Assistant's chat runs no Assistant turn: it goes to the worker on that job, a new worker, or the router's
// own status answer, with no "on it" line (he only wants the work). Workers' replies show in the chat labelled by job.
// Everything else the Assistant does (fleet events, monitors, Owed, backlog) still runs as Assistant turns.

import { appendFile, readFile } from 'node:fs/promises'
import type { ChatState } from './conversations.ts'
import type { Message } from '../domain/chat.ts'
import type { StartWorker } from '../ports.ts'
import { readable, withNotes } from '../domain/router-role.ts'
import { followUpToAssistant, showsToHim, linkPaths, pathsIn, isQuestion, opensAnswerPrompt, readAssistantFirst, routeAssistantFirst, movedLine, NEEDS_WORK, quickAnswerSystem, alreadyAnsweredPrompt, answerPrompt, readAlreadyAnswered, BRIEF_SPLIT, shortAnswer, talkRules, waitingJobs, classifierPrompt, classifierSystem, readDecision, routeByRules, titleOf, type RouteDecision, type RouterJob } from '../domain/router.ts'
import { labelled, statusText } from '../domain/eval-router.ts'
import { routedStep, type ActivityStep } from '../domain/router-activity.ts'
import { clearlyForJob, dispatchPrompt, dispatchSystem, quoteIn, quotedChat, readDispatch, splitNote } from '../domain/dispatcher.ts'

/** In dispatch mode, the rules that still answer without a model call ("for the X job: …" may have other parts: the model's). */
const DISPATCH_RULES = /^rule:(?:move|answers-assistant|save-for-later|about-chat|small-talk|pasted|status)\b/

interface Deps {
  workerChats: () => ChatState[]
  /** His message into a worker's chat at once: steers a running turn (interrupts one that can't be steered), else starts one. 'assistant': it had just closed, so the Assistant got it. */
  sendTo: (chatId: string, text: string) => Promise<unknown>
  /** A worker's latest report (report, ask, done), from the hub's records. */
  lastReport?: (chatId: string) => Promise<{ at: string; state: string; text: string } | null>
  startWorker: (o: StartWorker) => Promise<{ chatId?: string; slug: string }>
  /** The Assistant role's text: its rules on talking to him govern routed replies and the status answer. */
  assistantRole?: () => Promise<string | null>
  /** His message as a real Assistant turn (what only the Assistant's tools can do). */
  /** A real Assistant turn on his message; the note (his jobs right now) is for it only. */
  /** `routerMs`: how long routing it took (from his message to here), for the turn's timing line. */
  toAssistant?: (text: string, note?: string, routerMs?: number) => Promise<void>
  /** His message answers the Assistant's own latest question (no job asked him since): it goes to the Assistant. */
  assistantAsked?: (text: string) => boolean
  /** He is talking with the Assistant: its own reply is the last thing in his chat, from the last few minutes. */
  assistantTalking?: (text: string) => boolean
  /** A worker's note meant for the Assistant (not shown to him), as an Assistant turn. */
  workerNote?: (job: string, text: string) => Promise<void>
  /** A message of his just went to a worker without him picking it: the Assistant is told now, in his exact words, so it can pull it back. */
  sentToWorker?: (job: string, text: string) => Promise<void>
  /** The Assistant's turn is running and takes messages as it runs: what isn't clearly a job's goes into it at once. */
  assistantSteerable?: () => boolean
  /** The files in a folder (null: not a folder), so a relayed reply can link each file. */
  listFolder?: (path: string) => Promise<string[] | null>
  home?: string
  /** A line from the router into the Assistant's chat. */
  say: (role: Message['role'], text: string) => Promise<void>
  /** A worker's reply into the Assistant's chat, labelled with its job, with the bell and buzz it calls for. */
  reply?: (job: string, text: string, report: { state: string; text: string } | null, chatId?: string) => Promise<void>
  /** The Assistant's own latest reply in his chat (not a router line or a relayed worker reply), for the dispatcher. */
  assistantLast?: () => string
  /** Dispatch mode (ROUTER_ASSISTANT=dispatch): one call splits his message and Limeade runs each part. */
  dispatch?: () => boolean
  /** The fast classifier: one reply, JSON. */
  classify: (system: string, prompt: string) => Promise<string>
  /** His own routing notes (the router role on the Roles page), added to the routing instructions; '' for none. */
  routingNotes?: () => string
  roles: () => Promise<string[]>
  folder: () => string
  /** The routing log (JSONL), one line per decision with its reason. */
  logFile: string | null
  /** A step for the Assistant chat's activity line (reading his message, where it went and why). */
  activity?: (s: ActivityStep) => void
  now?: () => number
}

const BRIEF_NOTE = '(From the user,'

/** Under a message the router sent to a worker (BRIEF_SPLIT keeps it out of his words): one that isn't about its job goes back. */
export const HAND_BACK = "(A follow-up from the user, passed on by Limeade's router, which can pick the wrong worker. If it isn't about your job, it isn't yours: don't do it and don't say you will. Hand it back with `ask`: \"This isn't for me: <his words>\", then carry on with your own work without waiting for an answer.)"

/** He picked the worker himself (replied to it or quoted it): not the router's guess. */
const HE_PICKED = /^rule:(?:reply-to|quote)\b/

/** One of his earlier messages, and the job it went to (null: none, e.g. it was moved or failed). */
export interface Earlier {
  text: string
  job: string | null
}

/** The user's words as the worker's brief: the job happens where he said, as he said. */
export function briefFor(text: string, earlier: readonly Earlier[] = [], talk = '', assistantSaid = ''): string {
  // Each earlier message is another job's work: background only, or the new worker redoes it (busy-day round 1).
  const line = (e: Earlier) => `- ${e.text.slice(0, 600)}${e.job ? ` (given to the job "${e.job}"; not yours to do)` : ''}`
  const bg = earlier.length ? `\n\nEarlier in his chat he said (background only: other jobs handle those requests, so don't do their work; use only facts or preferences that matter to this job):\n${earlier.map(line).join('\n')}` : ''
  // Its last reply, so a worker can tell a question about what it said from a request for new work (2026-12-24).
  const said = assistantSaid.replace(/\s+/g, ' ').trim()
  const last = said ? `\n\nHis Assistant last told him (background only, so you can tell whether he is asking about that rather than asking for new work):\n> ${said.length > 400 ? `${said.slice(0, 400)}…` : said}` : ''
  return `${text}${bg}${last}\n\n${BRIEF_NOTE} sent straight to you. You are the worker on this job: where he says "have a worker" or "check its work yourself", that's you, so do all of it yourself, not through subagents. Work in the folder he names, on its current branch, not a new worktree or branch, unless he asks. Your reply shows to him as is, in his Assistant's chat, which is the only chat he reads: never point him to another chat or page to see your work. Link each file you made as [name](/full/path/to/file), one link per file, never a bare folder or a ~ path.)${talk ? `\n\nWrite every reply to him by his Assistant's rules for talking to him below. They override any reporting or reply style in your own role (which still governs the work). Their length limits are hard limits: check your reply against them before you send it${/\[quiet\]/i.test(talk) ? ', and start any reply that only acknowledges or reports progress with [quiet]' : ''}:\n${talk}` : ''}`
}

/** What a model said, when a local model wraps it in JSON ({"response": …}, an API body): the text, or '' if none. */
export function spokenText(out: string): string {
  const t = out.trim()
  if (!t.startsWith('{')) return t
  try {
    const j = JSON.parse(t) as Record<string, unknown> & { choices?: { message?: { content?: unknown } }[] }
    const v = j.choices?.[0]?.message?.content ?? j.response ?? j.answer ?? j.text ?? j.content ?? j.message
    return typeof v === 'string' ? v.trim() : ''
  } catch {
    return ''
  }
}

/** A reply with any tool-call markup a runtime wrote out as text taken out. */
export function withoutToolMarkup(text: string): string {
  if (!/<\/?(?:[\w-]+:)?(?:function_calls|invoke|parameter)\b/.test(text)) return text
  return text
    .replace(/<((?:[\w-]+:)?(?:function_calls|invoke))\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g, '')
    .replace(/<\/?(?:[\w-]+:)?(?:function_calls|invoke|parameter)\b[^>]*>/g, '')
    .trim()
}

/** A worker reply longer than this (characters) is reworded by the Assistant role's talk rules. */
const LONG_REPLY = 280

/** The status answer when the router model can't word it: one line per job, no detail. */
export function compactStatus(jobs: readonly RouterJob[]): string {
  const facts = statusText(jobs).split('\n')
  const lines = [facts[0]!, ...facts.slice(1).map((l) => l.replace(/^- \*\*(.+?)\*\*: (\w+(?: on (?:your answer|the Assistant))?):?.*$/, '- $1: $2'))]
  // Never past a phone-sized reply (roles cap it at 500 characters): the head line already counts every job.
  while (lines.length > 1 && lines.join('\n').length > 500) lines.pop()
  return lines.join('\n')
}

export class AssistantRouter {
  /** The last routed message, so "that was for X" can move it. */
  private last: { text: string; chatId: string | null } | null = null
  /** Chat ids in the order he last talked to them (most recent last). */
  private recent: string[] = []
  /** His last few messages, handed to a new job as background (what the old Assistant remembered). */
  private earlier: { text: string; chatId: string | null }[] = []

  private d: Deps
  constructor(d: Deps) {
    this.d = d
  }

  /** After a hub restart: which jobs he talked to and his last messages, from the routing log. */
  async restore(): Promise<void> {
    if (!this.d.logFile) return
    const lines = (await readFile(this.d.logFile, 'utf8').catch(() => '')).split('\n').slice(-200)
    for (const l of lines) {
      let r: { text?: string; route?: string; to?: string | null }
      try { r = JSON.parse(l) } catch { continue }
      if (typeof r.text !== 'string' || r.route === 'status' || r.route === 'answered' || r.route === 'held') continue
      if (r.to) this.recent = [...this.recent.filter((x) => x !== r.to), r.to]
      if (r.route !== 'move') this.earlier = [...this.earlier, { text: r.text, chatId: r.to ?? null }].slice(-6)
    }
  }

  /** His own job: the router started it on his words (not one the Assistant started and drives). */
  ownJob(chat: ChatState | undefined): boolean {
    return !chat?.worker?.byAssistant
  }

  async jobs(): Promise<RouterJob[]> {
    // Finished jobs he talked to stay listed for the status answer; plan() routes his text only to running ones.
    // His own jobs first (ones he talked to), then the newest others, at most 10.
    const all = this.d.workerChats()
    const live = [...all.filter((c) => this.recent.includes(c.id)), ...all.filter((c) => !this.recent.includes(c.id) && !c.worker?.stopped)].slice(-10)
    const rank = (id: string) => this.recent.indexOf(id)
    return Promise.all(live
      .sort((a, b) => rank(a.id) - rank(b.id))
      .map(async (c) => {
        // Its report counts only when it came after his last message to it (an answer reopens the question).
        const users = c.messages.filter((m) => m.role === 'user')
        const r = (await this.d.lastReport?.(c.id).catch(() => null)) ?? null
        const fresh = r && !(Date.parse(r.at) + 1000 < Date.parse(users.at(-1)?.at ?? '')) // reports carry whole seconds
        return {
          chatId: c.id,
          title: c.title,
          said: users.map((m) => m.text.split(BRIEF_SPLIT)[0]!.trim()).slice(-4),
          busy: !!c.busy,
          lastReply: c.messages.filter((m) => m.role === 'assistant' && m.text.trim()).at(-1)?.text ?? '',
          repliedAt: Date.parse(c.messages.filter((m) => m.role === 'assistant' && m.text.trim()).at(-1)?.at ?? '') || 0,
          ...(fresh ? { report: { state: r.state, text: r.text } } : {}),
          ...(c.worker?.stopped ? { finished: true } : {}),
          ...(this.ownJob(c) ? {} : { assistantJob: true }),
        }
      }))
  }

  /** The Assistant role's rules on talking to him ('' when it has none or can't be read). */
  private async talk(): Promise<string> {
    return talkRules((await this.d.assistantRole?.().catch(() => null)) ?? '')
  }

  /** The status answer: facts from the records, worded by the Assistant role's talk rules (the facts as is if that fails). */
  private async status(jobs: RouterJob[]): Promise<string> {
    const facts = statusText(jobs)
    const talk = await this.talk()
    if (!talk || !jobs.length) return facts
    const system = `You write one chat reply for the user's Assistant. Follow these rules for how it talks to him:\n${talk}\n\nSay only what the facts below say: no new jobs, states or details. Ask him nothing: a job waiting on him is stated as waiting, with what it waits on, never as a question. Reply with the message text only.`
    const worded = await this.worded(system, `He asked how his jobs stand. The facts:\n${facts}`, 10_000)
    // A status answer never asks: the job that asked already did (a question here would ask him twice).
    return worded && !worded.includes('?') ? worded : compactStatus(jobs)
  }

  /** One reply from the router model, '' on failure, after `ms`, or when it wrote a tool call instead of text. */
  private worded(system: string, prompt: string, ms: number): Promise<string> {
    return Promise.race([
      this.d.classify(system, prompt).then((t) => (withoutToolMarkup(t) === t ? t.trim() : '')).catch(() => ''),
      new Promise<string>((r) => setTimeout(() => r(''), ms)),
    ])
  }

  /**
   * A worker's reply longer than a short chat message, under a role with talk rules: reworded by them (every
   * fact, path, number, error and question kept); the reply as is if that fails.
   */
  async inRoleVoice(text: string): Promise<string> {
    const talk = await this.talk()
    const sentences = text.replace(/`[^`]*`/g, 'x').split(/[.!?](?:\s|$)/).filter((t) => t.trim()).length
    // Long, or more sentences than a role that counts them ("1-2 short sentences") allows.
    const cap = /\b1-2 (?:short )?sentences\b/i.test(talk) ? 2 : Infinity
    if (!talk || (text.length <= LONG_REPLY && sentences <= cap)) return text
    const tag = /^\s*\[(?:quiet|needs you)\]\s*/i.exec(text)?.[0] ?? ''
    const body = text.slice(tag.length)
    const system = `You rewrite a worker's reply for the user's chat, as his Assistant. Follow these rules for how it talks to him:\n${talk}\n\nKeep every fact he needs: what was made and where (every [name](/path) link exactly as written), numbers, errors, and any question to him word for word. Add nothing. Reply with the message text only.`
    // Only the worker's own tag counts, and a rewrite that adds a question (an offer, a new ask) is thrown away.
    const out = (await this.worded(system, body, 10_000)).replace(/\[(?:quiet|needs you)\]\s*/gi, '').trim()
    const questions = (t: string) => (t.match(/\?/g) ?? []).length
    return out && questions(out) <= questions(body) ? `${tag}${out}` : text
  }

  /** A quick question answered at once by the router model; false when it needs real work (a job takes it). */
  private async quickAnswer(text: string): Promise<boolean> {
    const out = await this.worded(quickAnswerSystem(await this.talk()), text, 20_000)
    if (!out || out.includes(NEEDS_WORK)) return false
    const said = spokenText(out)
    if (!said) return false
    // The router's own lines are always quiet: a tag the model added would show as text.
    await this.d.say('assistant', said.replace(/^\s*\[(?:quiet|needs you)\]\s*/i, ''))
    return true
  }

  /** File and folder paths in a relayed reply as Limeade links: [name](/full/path) per file, never a bare folder. */
  async linked(text: string): Promise<string> {
    const home = this.d.home
    if (!home || !this.d.listFolder) return text
    const folders = new Map<string, string[]>()
    for (const p of pathsIn(text, home)) {
      const files = await this.d.listFolder(p.replace(/\/+$/, '')).catch(() => null)
      if (files) folders.set(p.replace(/\/+$/, ''), files)
    }
    return linkPaths(text, home, folders)
  }


  /** The routing call, with his notes when he has some; an answer they spoil is asked again without them. `notes`: others to try instead (a replay). */
  private async route(system: string, prompt: string, notesInstead?: string): Promise<string> {
    const notes = notesInstead ?? this.d.routingNotes?.() ?? ''
    if (!notes) return this.d.classify(system, prompt)
    // (A failed call isn't the notes' doing: it throws as it would without them, rather than wait twice.)
    const answer = await this.d.classify(withNotes(system, notes), prompt)
    return readable(answer) ? answer : this.d.classify(system, prompt)
  }

  /** Where a message goes: rules, then the classifier (a failure starts a new job, never a wrong one). */
  /**
   * `replay` (a routing case, docs/designs/routing-misses.md): whether the Assistant had just asked him, as it stood
   * then, and routing notes to try in place of his saved ones.
   */
  async decide(text: string, jobs: RouterJob[], replay?: { assistantAsked: boolean; notes?: string }, lastRead?: number): Promise<RouteDecision> {
    // No Assistant to hand to (a bare router in tests): the old job-first routing.
    if (!this.d.toAssistant) return this.decideJobFirst(text, jobs, lastRead)
    const ruled = routeAssistantFirst(text, jobs, replay ? replay.assistantAsked : this.d.assistantAsked?.(text) ?? false)
    if (ruled) return ruled
    // Mid-turn, the classifier's seconds could let the turn end first and his message wait for a turn of its own:
    // it steers the running turn now, as before the router (the Assistant hands it on to a job if it's that job's).
    if (!replay && this.d.assistantSteerable?.()) return { route: { kind: 'assistant' }, reason: 'rule:steer' }
    const waiting = waitingJobs(jobs)
    const roles = await this.d.roles().catch(() => [])
    const a = opensAnswerPrompt(text, waiting, roles)
    return readAssistantFirst(await this.route(a.system, a.prompt, replay?.notes).catch(() => ''), text, waiting, roles)
  }

  /** Job-first routing (rules, then the classifier), kept for a router with no Assistant behind it. */
  private async decideJobFirst(text: string, jobs: RouterJob[], lastRead?: number): Promise<RouteDecision> {
    const ruled = routeByRules(text, jobs)
    if (ruled) return ruled
    const roles = await this.d.roles().catch(() => [])
    try {
      const answer = await this.route(classifierSystem(roles), classifierPrompt(text, jobs, lastRead))
      const d = readDecision(answer, text, jobs, roles)
      if (d.route.kind === 'job' && isQuestion(text) && jobs.find((j) => j.chatId === (d.route as { chatId: string }).chatId)?.busy) {
        return { route: { kind: 'status' }, reason: 'classifier:busy-question' }
      }
      const waiting = waitingJobs(jobs)
      if (d.route.kind !== 'job' && waiting.length && shortAnswer(text)) {
        const a = answerPrompt(text, waiting)
        const n = Number(/"job"\s*:\s*(\d+)/.exec(await this.d.classify(a.system, a.prompt).catch(() => ''))?.[1])
        if (n >= 1 && n <= waiting.length) return { route: { kind: 'job', chatId: waiting[n - 1]!.chatId }, reason: 'classifier:answer' }
      }
      return d
    } catch (err) {
      return { route: { kind: 'new', title: titleOf(text) }, reason: `classifier:failed ${(err as Error).message.slice(0, 80)}` }
    }
  }

  /**
   * Where his message goes, as parts: one in router mode; in dispatch mode the cheap rules, else one dispatch call
   * that splits it (each part his own words). `replyTo`: the job whose message he replied to or quoted (no model).
   */
  async plan(text: string, jobs: RouterJob[], replyTo?: string | null, replay?: { assistantAsked: boolean; assistantTalking?: boolean; assistantLast?: string; notes?: string }): Promise<{ d: RouteDecision; text: string }[]> {
    // A quick question right after the Assistant spoke follows up that talk: the Assistant takes it, with the thread.
    const talking = replay ? replay.assistantTalking ?? false : this.d.assistantTalking?.(text) ?? false
    return (await this.parts(text, jobs, replyTo, replay, talking)).map((p) => ({ ...p, d: followUpToAssistant(p.d, talking) }))
  }

  private async parts(text: string, jobs: RouterJob[], replyTo?: string | null, replay?: { assistantAsked: boolean; assistantLast?: string; notes?: string }, talking = false): Promise<{ d: RouteDecision; text: string }[]> {
    // A finished or stopped worker takes nothing of his, not even a reply to its message: only open ones are targets.
    // (Which reply he read last still counts across all of them: a finished one's means no open job was "last read".)
    const lastRead = Math.max(0, ...jobs.map((j) => j.repliedAt ?? 0))
    jobs = jobs.filter((j) => !j.finished)
    const to = replyTo ?? this.quoted(text)
    if (to && jobs.some((j) => j.chatId === to)) return [{ d: { route: { kind: 'job', chatId: to }, reason: replyTo ? 'rule:reply-to' : 'rule:quote' }, text }]
    if (!this.d.dispatch?.() || !this.d.toAssistant) return [{ d: await this.decide(text, jobs, replay, lastRead), text }]
    const ruled = routeAssistantFirst(text, jobs, replay ? replay.assistantAsked : this.d.assistantAsked?.(text) ?? false)
    if (ruled && DISPATCH_RULES.test(ruled.reason)) return [{ d: ruled, text }]
    if (!jobs.length && !text.trim()) return [{ d: { route: { kind: 'assistant' }, reason: 'dispatch:empty' }, text }]
    const roles = await this.d.roles().catch(() => [])
    const parts = readDispatch(await this.route(dispatchSystem(roles, text), dispatchPrompt(text, jobs, replay ? replay.assistantLast ?? '' : this.d.assistantLast?.() ?? '', lastRead), replay?.notes).catch(() => ''), text, jobs, roles)
    if (!parts) return [{ d: { route: { kind: 'assistant' }, reason: 'dispatch:unreadable' }, text }]
    const reason = parts.length > 1 ? `dispatch:split ${parts.length}` : 'dispatch'
    const waiting = waitingJobs(jobs)
    // Not clearly the job's own (and no answer to its question): the Assistant's, never a guess at an open job.
    const stray = (p: { chatId: string; text: string }) => {
      const j = jobs.find((x) => x.chatId === p.chatId)!
      return !waiting.includes(j) && !clearlyForJob(p.text, j, { spokeLast: lastRead > 0 && j.repliedAt === lastRead, talking })
    }
    return parts.map((p) => ({
      text: p.text,
      d: p.to === 'job' && stray(p) ? { route: { kind: 'assistant' }, reason: `${reason}:not-its-job` }
        : p.to === 'job' ? { route: { kind: 'job', chatId: p.chatId }, reason }
        : p.to === 'new' ? { route: { kind: 'new', title: p.title }, reason, ...(p.role ? { role: p.role } : {}) }
        : { route: { kind: p.to }, reason },
    }))
  }

  /** The job whose reply his message quotes ("> …" at its top), or null. */
  private quoted(text: string): string | null {
    const q = quoteIn(text)
    if (!q) return null
    return quotedChat(q, this.d.workerChats().map((c) => ({ id: c.id, replies: c.messages.filter((m) => m.role === 'assistant').map((m) => m.text).slice(-20) })))
  }

  async handle(text: string, o: { replyTo?: string | null } = {}): Promise<void> {
    const t0 = (this.d.now ?? Date.now)()
    this.d.activity?.({ who: 'Router', text: 'Reading your message' })
    const jobs = await this.jobs()
    const parts = await this.plan(text, jobs, o.replyTo)
    // The Assistant's parts are one turn; the rest run at once, side by side.
    const mine = parts.filter((p) => p.d.route.kind === 'assistant')
    const rest = parts.filter((p) => p.d.route.kind !== 'assistant')
    if (mine.length) rest.push({ d: mine[0]!.d, text: mine.length === parts.length ? text : mine.map((p) => p.text).join('\n\n') })
    await Promise.all(rest.map((p) => this.run(p.d, p.text, jobs, t0, parts.length > 1 ? text : null)))
  }

  /** One part of his message, where it was decided to go. `whole`: his whole message when it had other parts. */
  private async run(d: RouteDecision, text: string, jobs: RouterJob[], t0: number, whole: string | null): Promise<void> {
    this.d.activity?.(routedStep(d, jobs))
    let to: string | null = null
    try {
      switch (d.route.kind) {
        case 'status':
          await this.d.say('assistant', await this.status(jobs))
          break
        case 'answer':
          if (await this.quickAnswer(text)) break
          // Small talk never starts a job: a short reply of its own if the model didn't give one.
          if (d.reason === 'rule:small-talk') {
            await this.d.say('assistant', "I'm here.")
            break
          }
          d.route = { kind: 'new', title: titleOf(text) }
          d.reason += ':needs-work'
          this.d.activity?.(routedStep(d, jobs))
          to = await this.startJob(text, d)
          break
        case 'assistant':
          if (this.d.toAssistant) await this.d.toAssistant(text, await this.assistantNote(jobs), (this.d.now ?? Date.now)() - t0)
          else await this.d.say('assistant', "That's for the Assistant itself, which isn't reachable here.")
          break
        case 'job': {
          to = d.route.chatId
          const target = jobs.find((j) => j.chatId === to)
          // A job mid-task takes his message now (sendTo steers or interrupts its turn), and he sees where it went.
          const picked = HE_PICKED.test(d.reason)
          if (await this.d.sendTo(to, picked ? text : `${text}\n\n${HAND_BACK}`) === 'assistant') {
            to = null
            break
          }
          if (!picked) await this.d.sentToWorker?.(target?.title ?? 'a worker', text)
          if (target?.busy) await this.d.say('assistant', `→ sent to **${target.title.replace(/[`*]/g, '')}** now.`)
          break
        }
        case 'move': {
          to = d.route.chatId
          await this.d.say('assistant', movedLine(to, jobs))
          const moved = this.last?.text
          if (this.last?.chatId && this.last.chatId !== to) await this.d.sendTo(this.last.chatId, 'Ignore my last message: it was meant for another job.')
          if (moved) await this.d.sendTo(to, moved)
          break
        }
        case 'new': {
          // The rules started it without the classifier: ask it for the role.
          if (d.reason === 'rule:first') {
            const roles = await this.d.roles().catch(() => [])
            const picked = await this.route(classifierSystem(roles), classifierPrompt(text, [])).then((a) => readDecision(a, text, [], roles)).catch(() => null)
            // A quick question as his first message: answered at once when it can be.
            if (picked?.route.kind === 'answer' && await this.quickAnswer(text)) {
              d.route = { kind: 'answer' }
              d.reason = 'rule:first+classifier'
              break
            }
            // Only the role: the job keeps the rules' title.
            if (picked?.route.kind === 'new' && picked.role) d.role = picked.role
          }
          to = await this.startJob(text, d, whole ? splitNote(whole, text, 2) : '')
          // Never silent: a job's first reply can take minutes, so he sees it started (quiet, no buzz).
          if (to && this.d.toAssistant) await this.d.say('assistant', `Started a job on that: **${d.route.title.replace(/[`*]/g, '')}**.`)
          break
        }
      }
    } catch (err) {
      await this.d.say('error', `Couldn't route that: ${(err as Error).message}`)
    }
    if (to) this.recent = [...this.recent.filter((x) => x !== to), to]
    if (d.route.kind !== 'status') this.earlier = [...this.earlier, { text, chatId: to }].slice(-6)
    if (d.route.kind === 'job' || d.route.kind === 'new') this.last = { text, chatId: to }
    // (The jobs it chose from, so a miss found later has the exact list: docs/designs/routing-misses.md.)
    await this.log({ at: new Date(t0).toISOString(), text: text.slice(0, 600), route: d.route.kind, to, role: d.role ?? null, reason: d.reason, ...(whole ? { part: true } : {}), ms: (this.d.now ?? Date.now)() - t0, jobs: jobs.map((j) => j.chatId) })
  }

  /**
   * What the Assistant's turn is told besides his words: his jobs from their reports, and in dispatch mode the roles
   * it can start, so it acts without looking those up first (each lookup is another call over its whole context).
   */
  private async assistantNote(jobs: RouterJob[]): Promise<string> {
    const lines = jobs.length ? [`His jobs right now, from their reports. Use them to answer him directly; never wait for a job to finish before replying.\n${statusText(jobs)}`] : []
    if (this.d.dispatch?.()) {
      const roles = await this.d.roles().catch(() => [])
      if (roles.length) lines.push(`Roles you can start a worker as: ${roles.join(', ')}. These facts are current: act on them without looking them up again.`)
    }
    return lines.length ? `(For you, not from him: ${lines.join('\n\n')})` : ''
  }

  /** A new worker on his message, with his last few asks as background; its chat id. */
  private async startJob(text: string, d: RouteDecision, note = ''): Promise<string | null> {
    if (d.route.kind !== 'new') return null
    const title = (id: string | null) => this.d.workerChats().find((c) => c.id === id)?.title ?? null
    const earlier = this.earlier.map((e) => ({ text: e.text, job: title(e.chatId) }))
    const w = await this.d.startWorker({ persona: d.role ?? '-', title: d.route.title, folder: this.d.folder(), brief: briefFor(text + note, earlier, await this.talk(), this.d.assistantLast?.() ?? ''), orNoRole: true, pickedBy: 'router' } as StartWorker)
    return w.chatId ?? this.d.workerChats().find((c) => c.worker?.slug === w.slug)?.id ?? null
  }

  /** A worker's reply, into the Assistant's chat labelled with its job (with its bell item and buzz when the hub gives `reply`). */
  async mirror(chat: ChatState, message: Message): Promise<void> {
    if (!chat.worker || message.role !== 'assistant') return
    // A runtime that wrote a tool call out as text (namespaced or not): never shown to him.
    message = { ...message, text: withoutToolMarkup(message.text) }
    if (!message.text.trim()) return
    if (!this.d.reply) return this.d.say('assistant', labelled(chat.title, message.text))
    // Its report (ask, done) is written before its turn's reply ends; one made during this turn says what the reply is.
    const r = (await this.d.lastReport?.(chat.id).catch(() => null)) ?? null
    const fresh = r && !(Date.parse(r.at) + 1000 < Date.parse(chat.messages.filter((m) => m.role === 'user').at(-1)?.at ?? ''))
    // A job the Assistant started talks to the Assistant: only its result, a failure or block, or an ask marked
    // for him reaches his chat. Its questions to the Assistant and progress lines wake the Assistant instead.
    if (!showsToHim(this.ownJob(chat), fresh ? r : null, message.text)) {
      await this.log({ at: new Date().toISOString(), text: message.text.slice(0, 200), route: 'held', to: chat.id, role: null, reason: `router:for-assistant${fresh ? ` (${r.state})` : ''}`, ms: 0 })
      // His own job's news never wakes the Assistant (he sees it): one held as a note for the Assistant goes to it here.
      if (this.ownJob(chat)) await this.d.workerNote?.(chat.title, message.text)
      return
    }
    // A question his own words to this job already answer ("I'm away, approve it for me if…"): answered for him, as
    // the Assistant would, and shown quiet; he isn't asked.
    if (fresh && r.state === 'needs-decision') {
      const said = chat.messages.filter((m) => m.role === 'user').map((m) => m.text.split(BRIEF_SPLIT)[0]!.trim())
      const a = alreadyAnsweredPrompt(r.text, said)
      const answer = readAlreadyAnswered(await this.worded(a.system, a.prompt, 15_000))
      if (answer) {
        await this.d.sendTo(chat.id, `He already answered this in what he asked: ${answer}. Carry on.`)
        await this.d.reply(chat.title, `[quiet] ${message.text.trim()}\n\n(Answered from what you said: ${answer})`, { state: 'answered', text: answer }, chat.id)
        await this.log({ at: new Date().toISOString(), text: r.text.slice(0, 200), route: 'answered', to: chat.id, role: null, reason: 'router:already-answered', ms: 0 })
        return
      }
    }
    // A role with a quiet rule ([quiet]): only a finished, failed or blocked job, or a question, may buzz him.
    const final = fresh && ['done', 'failed', 'blocked', 'needs-decision'].includes(r.state)
    const text = !final && /\[quiet\]/i.test(await this.talk()) && !/^\s*\[(?:quiet|needs you)\]/i.test(message.text) ? `[quiet] ${message.text}` : message.text
    await this.d.reply(chat.title, await this.linked(await this.inRoleVoice(text)), fresh ? { state: r.state, text: r.text } : null, chat.id)
  }

  private async log(line: object) {
    console.log(`router: ${JSON.stringify(line)}`)
    if (this.d.logFile) await appendFile(this.d.logFile, JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {})
  }
}
