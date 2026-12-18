// What a fresh agent session is told of the conversation it takes over, built from the hub's own record of
// the chat (no model writes it): the latest messages word for word, newest last, sized to a budget, plus the
// handoff note the last session wrote, if any, and the open items. A swap mid-conversation (context full, a
// new session asked for, a lost session, another runtime) must never leave the new session asking the user
// what it just told them.

import type { Task } from './backlog.ts'
import type { Message } from './chat.ts'
import type { WorkerSummary } from './workers.ts'
import { shownBy, shownByOthers } from './told.ts'

/** Characters of conversation a fresh session gets (the latest exchange is always whole, each message up to this). */
export const CARRY_BUDGET = 24_000
/** For a local model, whose window is small. */
export const CARRY_BUDGET_LOCAL = 8_000
/** Of the handoff note. */
const NOTE_MAX = 6_000
/** An older message cut to fit keeps its start only when at least this much room is left. */
const MIN_PIECE = 200

export interface HandoffNote {
  /** Where it is, as the agent sees it. */
  path: string
  text: string
  /** When it was written (ISO). */
  at: string
}

export interface CarryOver {
  /** The chat's messages before this turn, oldest first (events and errors are left out here). */
  history: readonly Message[]
  /**
   * Who wrote the replies: absent when it was this agent itself (a new session of the same agent), or the
   * other runtime's name when the chat moved to this one.
   */
  from?: string
  budget?: number
  handoff?: HandoffNote | null
  /** Open jobs, workers and the like, one line each. */
  openItems?: readonly string[]
}

const said = (m: Message) => (m.role === 'user' || m.role === 'assistant') && !!m.text.trim()

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [${(text.length - max).toLocaleString('en-US')} more characters cut]` : text
}

function when(at: string): string {
  const t = Date.parse(at)
  return Number.isFinite(t) ? ` · ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''
}

/**
 * A message of the conversation itself: the user's, or a reply to him. Replies to the hub's events (a worker's
 * report, a monitor's run, a handoff) are background: they come last for room, so a night of them can never
 * push what was talked about out of the budget.
 */
function talk(m: Message): boolean {
  return m.role === 'user' || m.source === 'chat' || shownByOthers(m)
}

function speaker(m: Message, replier: string): string {
  if (m.role === 'user') return 'User'
  if (shownByOthers(m)) return `Said in this chat by ${shownBy(m)}, not ${replier === 'You' ? 'you' : replier}`
  return talk(m) ? replier : `${replier}, to a hub event`
}

/**
 * The messages that fit, oldest first. The conversation first: its latest exchange (the user's last message
 * and the replies to him after it) whole, then older messages whole while the budget lasts, the first that
 * doesn't fit cut to the room left. Then, in what room is left, the newest replies to the hub's events.
 */
export function recentMessages(history: readonly Message[], budget = CARRY_BUDGET): { kept: { m: Message; text: string }[]; left: number } {
  const all = history.filter(said)
  const chosen = new Map<Message, string>()
  let room = budget
  /** Takes messages newest first while they fit; the first that doesn't is cut to the room left. */
  const fill = (msgs: readonly Message[]) => {
    for (let i = msgs.length - 1; i >= 0 && room > 0; i--) {
      const m = msgs[i]!
      if (m.text.length <= room) {
        chosen.set(m, m.text)
        room -= m.text.length
      } else {
        if (room >= MIN_PIECE) chosen.set(m, cut(m.text, room))
        room = 0
      }
    }
  }
  const conversation = all.filter(talk)
  const lastUser = conversation.findLastIndex((m) => m.role === 'user')
  const whole = lastUser < 0 ? Math.max(0, conversation.length - 1) : lastUser
  for (const m of conversation.slice(whole)) {
    const text = cut(m.text, budget)
    chosen.set(m, text)
    room -= text.length
  }
  fill(conversation.slice(0, whole))
  fill(all.filter((m) => !talk(m)))
  const kept = all.filter((m) => chosen.has(m)).map((m) => ({ m, text: chosen.get(m)! }))
  return { kept, left: all.length - kept.length }
}

/** The text put before a fresh session's first message ('' when there's nothing to carry over). */
export function carryOverText(o: CarryOver): string {
  const { kept, left } = recentMessages(o.history, o.budget)
  const note = o.handoff?.text.trim() ? o.handoff : null
  const items = o.openItems?.filter((l) => l.trim()) ?? []
  if (!kept.length && !note) return ''
  const mine = !o.from
  const replier = mine ? 'You' : o.from!
  const out: string[] = []
  if (kept.length) {
    out.push(mine
      ? '(From Limeade: this is a new session of the same conversation. So nothing is lost, here are the most recent messages of it, copied word for word from Limeade\'s record of this chat, oldest first. "You" are your own replies, exactly as you sent them; "User" is the user; "Said in this chat by" the router or a worker are replies he was shown here that you didn\'t write, and count as what this chat told him. Carry on from them as if you had just said them: when the user refers to what you told them, it is here.)'
      : `(From Limeade: this conversation was with ${o.from} until now; you're taking over. Here are its most recent messages, copied word for word from Limeade's record of this chat, oldest first.)`)
    if (left > 0) out.push(`(${left} earlier message${left === 1 ? '' : 's'} not shown; the whole thread is in Limeade.)`)
    for (const { m, text } of kept) out.push(`--- ${speaker(m, replier)}${when(m.at)} ---\n${text}`)
    out.push('(End of the recent messages.)')
  }
  if (note) {
    const written = when(note.at) ? `, written ${when(note.at).slice(3)}` : ''
    out.push(`(The handoff note ${mine ? 'you' : 'the last session'} wrote (${note.path}${written})${kept.length ? '; where it and the messages above disagree, the messages are newer' : ''}:)\n${cut(note.text.trim(), NOTE_MAX)}\n(End of the handoff note.)`)
  }
  if (items.length) out.push(`(Open items, from Limeade's records:)\n${items.map((l) => `- ${l}`).join('\n')}`)
  out.push('(The new message:)')
  return `${out.join('\n\n')}\n\n`
}

/** Open items for a fresh session: jobs not done and workers not stopped, one line each, at most `max`. */
export function openItemLines(tasks: readonly Task[], workers: readonly Pick<WorkerSummary, 'id' | 'title' | 'state' | 'now'>[], max = 30): string[] {
  const jobs = tasks.filter((t) => t.state !== 'done').map((t) => `job #${t.id} ${t.state}: ${t.title}${t.session !== '-' ? ` (worker ${t.session})` : ''}${t.note !== '-' ? `, ${t.note}` : ''}`)
  const live = workers.map((w) => `worker ${w.title} (${w.id}, ${w.state})${w.now ? `: ${w.now}` : ''}`)
  return [...jobs, ...live].slice(0, max)
}
