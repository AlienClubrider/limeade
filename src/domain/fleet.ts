// Fleet events (lines of ~/.claude/fleet/events.log) and which assistant acts on them.

/** claude-app: today's setup, fleet-rewake wakes the Claude app assistant. app: this hub's assistant. */
export type FleetMode = 'claude-app' | 'app'
export const DEFAULT_FLEET_MODE: FleetMode = 'claude-app'

/** Anything other than an exact "app" keeps today's setup. */
export function parseFleetMode(raw: string | null | undefined): FleetMode {
  return raw?.trim() === 'app' ? 'app' : DEFAULT_FLEET_MODE
}

export function isFleetMode(v: unknown): v is FleetMode {
  return v === 'claude-app' || v === 'app'
}

export interface FleetEvent {
  seq: number
  at: string
  slug: string
  kind: string
  text: string
  line: string
}

/** "<seq> <time> <slug> <kind>: <text>" as written by fleet-watch. */
export function parseEventLine(line: string): FleetEvent | null {
  const m = /^(\d+) (\S+) (\S+) ([^:]+?): ?(.*)$/.exec(line.trim())
  if (!m) return null
  return { seq: Number(m[1]), at: m[2]!, slug: m[3]!, kind: m[4]!, text: m[5]!, line: line.trim() }
}

/** Same rule as the fleet-rewake hook: an event wakes an assistant once, after both the ack cursor and the last wake. */
export function eventsToWake(lines: readonly string[], cursor: number, lastWake: number): FleetEvent[] {
  const floor = Math.max(cursor, lastWake)
  return lines.map(parseEventLine).filter((e): e is FleetEvent => e !== null && e.seq > floor)
}

/**
 * Does a worker's status line need the Assistant? Same rule as fleet-watch: a state that asks for it
 * (needs-decision, blocked, paused, done, failed), or a line saying something is ready or waiting.
 */
export function reportsToAssistant(state: string, text: string): boolean {
  return ['needs-decision', 'blocked', 'paused', 'done', 'failed'].includes(state) || /ready|waiting for/.test(`${state}: ${text}`)
}

/** Default: a busy worker with nothing new for this long is said to be stuck (fleet-watch's FLEET_STUCK_SECS). */
export const STUCK_MS = 30 * 60_000

/**
 * A busy worker's progress, looked at every fleet tick: `mark` is what it has shown so far (its steps and
 * text); when that hasn't changed for `stuckMs`, it's stuck, said once until it moves again.
 */
export interface Progress {
  mark: string
  since: number
  told: boolean
}

export function progressStep(prev: Progress | undefined, mark: string, now: number, stuckMs: number): { next: Progress; stuck: boolean } {
  if (!prev || prev.mark !== mark) return { next: { mark, since: now, told: false }, stuck: false }
  const stuck = !prev.told && now - prev.since >= stuckMs
  return { next: stuck ? { ...prev, told: true } : prev, stuck }
}

/** Worded like the Stop hook's wake-up so the assistant handles it the same way. */
export function wakeMessage(events: readonly FleetEvent[], ack: string): string {
  return [`[fleet event] Fleet events (handle each, then ${ack}):`, ...events.map((e) => e.line)].join('\n')
}

/**
 * Put under a wake message while other jobs the Assistant started still run: every reply of its lands in his chat,
 * so it says itself whether this one is a part of a split (a [quiet] progress line) or a job's outcome (buzzes).
 */
export function stillRunningNote(names: readonly string[]): string {
  if (!names.length) return ''
  return `(Still running, started by you: ${names.join(', ')}. If this news is one part of a split with them, reply with one short [quiet] line; if it is a job of its own, give its outcome, not quiet.)`
}

/** The worker's state when it reported one ("done", "needs-decision", …), else the event kind. */
export function eventState(e: FleetEvent): string {
  if (e.kind === 'reported') return /^([a-z-]+):/.exec(e.text)?.[1] ?? 'reported'
  return e.kind
}

/** "shop-pack-sizes" -> "Shop pack sizes"; a "cc-" prefix is dropped. */
export function workerName(slug: string): string {
  const words = slug.replace(/^cc-/, '').split('-').filter(Boolean).join(' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Short marker shown in the thread for each event, naming the worker's role and who started it when the line does. */
export function eventMarker(e: FleetEvent): string {
  const o = eventOrigin(e)
  const state = eventState(e).replace('-', ' ')
  // "Fmt tests · developer started by tiny-tracker-fmt: done"
  if (o) return `${workerName(e.slug)} · ${o.role} started by ${o.parent === 'assistant' ? 'the Assistant' : o.parent}: ${state}`
  return `${workerName(e.slug)} · ${state}`
}

export type NoticeKind = 'done' | 'needs' | 'approval' | 'reply'

/** Does a batch of events need the user, or is it news? Drives which notification toggle applies. */
export function noticeKindFor(events: readonly FleetEvent[]): NoticeKind {
  const needs = events.some((e) => ['needs-decision', 'blocked', 'failed', 'prompt'].includes(eventState(e)))
  return needs ? 'needs' : 'done'
}

/** Notification heading for a fleet-event turn, like "Recipes dark theme needs you". */
export function noticeTitle(events: readonly FleetEvent[]): string {
  if (events.length === 0) return 'Assistant'
  const first = events.find((e) => noticeKindFor([e]) === 'needs') ?? events.at(-1)!
  const verb = noticeKindFor([first]) === 'needs' ? 'needs you' : eventState(first) === 'done' ? 'is done' : 'update'
  const more = events.length > 1 ? ` (+${events.length - 1})` : ''
  return `${workerName(first.slug)} ${verb}${more}`
}

/** A new worker's name in fleet records: its title in lowercase words ("Dark theme" -> "dark-theme"), unique. */
export function workerSlug(title: string, taken: ReadonlySet<string>): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'worker'
  let slug = base
  for (let i = 2; taken.has(slug); i++) slug = `${base}-${i}`
  return slug
}

/** Who an event is about, put at the end of its line: " [developer started by tiny-tracker-fmt]". */
const ORIGIN = /\s\[([a-z0-9-]+) started by ([a-z0-9-]+)\]$/

/**
 * A worker's event text with its role and who started it (always the Assistant now; older lines may name a
 * worker). At the end, so the state stays first ("done: …") for eventState.
 */
export function withOrigin(text: string, role: string | null | undefined): string {
  return `${text} [${role || 'worker'} started by assistant]`
}

/** The role and parent an event line names, if it names them. */
export function eventOrigin(e: Pick<FleetEvent, 'text'>): { role: string; parent: string } | null {
  const m = ORIGIN.exec(e.text)
  return m ? { role: m[1]!, parent: m[2]! } : null
}

/** Handled out of order (a worker action on its worker): kept past the cursor until the cursor reaches it. */
export function isHandled(seq: number, cursor: number, handled: ReadonlySet<number>): boolean {
  return seq <= cursor || handled.has(seq)
}

/** Events the Assistant hasn't handled yet (`fleet events`, the inbox). */
export function unhandledEvents(lines: readonly string[], cursor: number, handled: ReadonlySet<number>): FleetEvent[] {
  return lines.map(parseEventLine).filter((e): e is FleetEvent => e !== null && !isHandled(e.seq, cursor, handled))
}

/**
 * The implicit ack: answering, restarting or stopping a worker handles that worker's events the Assistant
 * has been handed (up to `delivered`). The cursor moves over every handled event in a row; the rest wait in
 * `handled` until it gets there. Events it hasn't been handed yet stay news.
 */
export function ackWorker(
  lines: readonly string[], slug: string, cursor: number, delivered: number, handled: ReadonlySet<number>,
): { cursor: number; handled: number[] } {
  const events = lines.map(parseEventLine).filter((e): e is FleetEvent => e !== null && e.seq > cursor).sort((a, b) => a.seq - b.seq)
  const done = new Set([...handled].filter((s) => s > cursor))
  for (const e of events) if (e.slug === slug && e.seq <= delivered) done.add(e.seq)
  let next = cursor
  for (const e of events) {
    if (!done.has(e.seq)) break
    next = e.seq
  }
  return { cursor: next, handled: [...done].filter((s) => s > next).sort((a, b) => a - b) }
}

/** Put once more at the top of the Assistant's next turn: what it was handed and did nothing about. */
export function stillUnhandled(events: readonly FleetEvent[]): string {
  if (!events.length) return ''
  return ['[fleet] Still unhandled from your last turn (handle each: answer, restart or stop its worker, or ack):', ...events.map((e) => e.line)].join('\n')
}

/** Why a worker's turn ended without a report, from the error it ended on (none: it ended normally). */
export function endReason(error: string | null): string {
  if (error === null) return 'ended normally'
  if (/timed out|took longer than/i.test(error)) return 'timed out'
  if (/hub restarted|exited|exit (?:code )?\d|signal|stopped unexpectedly|lost with an earlier hub|ECONNRESET|EPIPE/i.test(error)) return 'runtime exited'
  return `failed: ${error.replace(/^That didn't (?:work|finish): /, '').slice(0, 240)}`
}

/** "stopped without reporting" event text after the kind: the reason, then the tail of its last reply. */
export function noReportText(reason: string, reply: string): string {
  const flat = reply.replace(/\s+/g, ' ').trim()
  const tail = flat.length > 400 ? `…${flat.slice(-400)}` : flat
  return `${reason}. Last reply: "${tail}"`
}
