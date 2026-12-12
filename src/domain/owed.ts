// What the Assistant owes its workers, worked out from their state rather than from events it acked: a
// question or block nobody answered, a worker that went quiet mid-job, a finished worker nobody stopped.
// The hub puts this list on every message it hands the Assistant, so an acked event can't hide it.

/** One worker as the owed list sees it. Times are ms since the epoch. */
export interface OwedWorker {
  slug: string
  busy: boolean
  /** Its latest `fleet status` line. */
  last: { state: string; at: number; text: string } | null
  /** When the Assistant last sent it a message or restarted it. */
  toldAt: number | null
  /** When its last turn ended (its newest message), for a worker that isn't busy. */
  idleSince: number | null
  /** When the hub last nudged it for going quiet while working. */
  nudgedAt: number | null
}

export type OwedKind = 'needs' | 'stalled' | 'done' | 'paused'

export interface OwedItem {
  slug: string
  kind: OwedKind
  /** Since when it's been owed. */
  since: number
  /** Its latest status, for the line. */
  state: string
  text: string
  nudgedAt: number | null
}

/** A worker idle this long with its last report still "working" has stalled. */
export const STALLED_MS = 30 * 60_000
/** A done worker not stopped after this long is owed a stop (or a follow-up). */
export const DONE_OPEN_MS = 30 * 60_000
/** A paused worker whose wait is on the Assistant (or on nobody named) comes back after this long. */
export const PAUSED_MS = 4 * 60 * 60_000
/** Owed this long: the Assistant gets a reminder event, then again every so often. */
export const REMIND_MS = 2 * 60 * 60_000
/** Idle this long while "working": the hub restarts it with NUDGE, at most once per NUDGE_EVERY_MS. */
export const NUDGE_MS = 60 * 60_000
export const NUDGE_EVERY_MS = 6 * 60 * 60_000

/** Once per job-turn, when a worker ends a turn without reporting (design §6). */
export const REPORT_NUDGE = "You ended your turn without calling done, ask or report (or `fleet status` if you don't have those tools). Call one now."

export const NUDGE = "You've been idle 60+ min while working: carry on, and never wait on background monitors; report status."

/**
 * Is a paused worker's wait one the Assistant must pick up? Yes when its line names the Assistant, says it
 * forwards something, or waits for some result; otherwise yes unless it names who it waits on ("waiting on
 * Sam's link", "with Sam", "waiting for Apple"): a wait with no owner is nobody's, so it's the Assistant's.
 */
export function pausedOnAssistant(text: string): boolean {
  if (/\bassistant\b|\bforwards?\b|\bwaiting (?:on|for)\b.*\bresults?\b/i.test(text)) return true
  const named = /\b[Ww](?:aiting|aits|ait) (?:on|for) (?:the user\b|[A-Z][\w&.-]*)|\b[Dd]epends on [A-Z]|\bwith [A-Z][a-z]+\b|\bon [A-Z][a-z]+'s\b/
  return !named.test(text)
}

/** The one item a worker is owed, if any (they exclude each other: each hangs on its latest status). */
export function owedFor(w: OwedWorker, now: number): OwedItem | null {
  const l = w.last
  if (!l || w.busy) return null
  const item = (kind: OwedKind, since: number): OwedItem => ({ slug: w.slug, kind, since, state: l.state, text: l.text, nudgedAt: w.nudgedAt })
  if (l.state === 'needs-decision' || l.state === 'blocked') {
    // Answered (or restarted, or stopped) since it asked: nothing owed.
    return w.toldAt !== null && w.toldAt >= l.at ? null : item('needs', l.at)
  }
  if (l.state === 'working') {
    const since = w.idleSince ?? l.at
    return now - since > STALLED_MS ? item('stalled', since) : null
  }
  if (l.state === 'done') {
    // A follow-up since it said done gives it a fresh half hour.
    const since = Math.max(l.at, w.toldAt ?? 0)
    return now - since > DONE_OPEN_MS ? item('done', since) : null
  }
  if (l.state === 'paused') {
    // Steered since it paused: its wait is in hand.
    if (w.toldAt !== null && w.toldAt >= l.at) return null
    return now - l.at > PAUSED_MS && pausedOnAssistant(l.text) ? item('paused', l.at) : null
  }
  return null
}

/** Everything owed, oldest first. */
export function owedItems(workers: readonly OwedWorker[], now: number): OwedItem[] {
  return workers.flatMap((w) => owedFor(w, now) ?? []).sort((a, b) => a.since - b.since)
}

/** Should the hub restart this worker with NUDGE now? */
export function nudgeDue(w: OwedWorker, now: number): boolean {
  if (w.busy || w.last?.state !== 'working') return false
  const since = w.idleSince ?? w.last.at
  return now - since > NUDGE_MS && (w.nudgedAt === null || now - w.nudgedAt >= NUDGE_EVERY_MS)
}

/** Owed long enough for a reminder, and none sent for it in the last REMIND_MS. */
export function reminderDue(item: OwedItem, remindedAt: number | null, now: number): boolean {
  if (now - item.since <= REMIND_MS) return false
  return remindedAt === null || remindedAt < item.since || now - remindedAt >= REMIND_MS
}

/** "5m", "3h", "2d". */
export function ageOf(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000))
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

const WHAT: Record<OwedKind, string> = { needs: '', stalled: 'stalled', done: 'done, not stopped', paused: 'paused 4h+, wait is on you' }

/** "dark-theme · needs-decision · 4d: blue or green?" */
export function owedLine(i: OwedItem, now: number): string {
  const what = i.kind === 'needs' ? i.state : WHAT[i.kind]
  const nudged = i.nudgedAt !== null && i.nudgedAt >= i.since ? `, nudged ${ageOf(now - i.nudgedAt)} ago` : ''
  const text = i.text.length > 120 ? `${i.text.slice(0, 119)}…` : i.text
  return `${i.slug} · ${what}${nudged} · ${ageOf(now - i.since)}: ${text}`
}

/** The header put on every message to the Assistant; empty when nothing's owed. */
export function owedHeader(items: readonly OwedItem[], now: number): string {
  if (!items.length) return ''
  return [`Owed: ${items.length} worker${items.length > 1 ? 's' : ''} waiting on you (oldest first; answer with fleet send, or fleet restart/stop):`, ...items.map((i) => `- ${owedLine(i, now)}`)].join('\n')
}
