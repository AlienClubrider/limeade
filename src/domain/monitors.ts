// Monitors: recurring, unattended agent jobs. Each one has instructions, an optional agent to run as, a
// folder and a trigger: a schedule ("every 30 min", "daily 21:00", "weekdays 07:30") or a check (a cheap
// shell command run every N minutes; the job runs when the check's output changes). Pure rules only.

import { turnParts, type Effort, type Message, type Note, type Step } from './chat.ts'
import type { WorkerReport } from '../ports.ts'

/** Every N minutes, or at a time of day on some days of the week (0 = Sunday), in this computer's time zone. */
export type ScheduleSpec = { every: number } | { at: string; days: number[] }

export interface CheckSpec {
  command: string
  /** How often the command runs, in minutes. */
  every: number
}

export type Trigger =
  | { kind: 'schedule'; text: string; spec: ScheduleSpec }
  | { kind: 'check'; text: string; spec: CheckSpec }

/** `interrupted`: cut short by the computer sleeping or going offline; not a failure, and it runs again. */
export type RunStatus = 'running' | 'ok' | 'failed' | 'needs-you' | 'skipped' | 'interrupted'

export interface MonitorRun {
  id: string
  status: RunStatus
  startedAt: string
  endedAt: string | null
  summary: string
  /** What started it: its schedule, its check, "run now", Claude's sign-in coming back after it failed, or a run before it that was interrupted. */
  reason?: 'schedule' | 'check' | 'manual' | 'sign-in' | 'retry'
  /** A run still going in a process that outlives the hub: how to pick it up after a restart. */
  handle?: string
  /** The agent session it ran in, and on what: a reply in the monitor's thread carries on from it. */
  session?: RunSession
}

/** Where a run's conversation lives on: its agent session, on the agent and model it ran on. */
export interface RunSession {
  id: string
  /** "claude", "codex" or an added agent's id. */
  agent: string
  /** The model id ("claude:opus") and effort it ran on. */
  model: string
  effort: Effort
}

export interface Monitor {
  id: string
  name: string
  /** One plain line on what it does, shown under its name; empty when none was given. */
  description?: string
  instructions: string
  /** The agent it runs as ("apologist"), or null for none. */
  agent: string | null
  cwd: string
  trigger: Trigger
  enabled: boolean
  createdAt: string
  /** When the schedule fires next, or the check runs next; null while paused. */
  nextRunAt: string | null
  /** When an interrupted run runs again (once), if it hasn't yet. */
  retryAt?: string | null
  /** A check's last output (a hash), so a change can be seen across restarts. */
  lastCheck?: string | null
  /** Newest first, at most MAX_RUNS. */
  runs: MonitorRun[]
  /** Its thread (a chat of its own): every run in order and the user's replies. Made when first needed. */
  threadId?: string
}

export const MAX_RUNS = 50
/** Checks can't run more often than this (minutes). */
export const MIN_CHECK_EVERY = 1
const FULL_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAYS = [1, 2, 3, 4, 5]
const WEEKENDS = [0, 6]
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

/** "30 min", "2 hours", "1h", "90m", "hour" -> minutes, or null. */
export function parseMinutes(text: string): number | null {
  const t = text.trim().toLowerCase()
  if (/^(an? )?hour$/.test(t)) return 60
  if (/^(a )?(minute|min)$/.test(t)) return 1
  if (/^(a )?day$/.test(t)) return 1440
  const m = /^(\d+(?:\.\d+)?)\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?)$/.exec(t)
  if (!m) return /^\d+$/.test(t) ? Number(t) || null : null
  const n = Number(m[1])
  const unit = m[2]![0]
  const minutes = Math.round(unit === 'h' ? n * 60 : unit === 'd' ? n * 1440 : n)
  return minutes > 0 ? minutes : null
}

/** "21:00", "9pm", "7:30am", "07.30" -> "HH:MM", or null. */
export function parseTime(text: string): string | null {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/.exec(text.trim().toLowerCase())
  if (!m) return null
  let h = Number(m[1])
  const min = Number(m[2] ?? 0)
  if (!m[2] && !m[3]) return null // a bare "9" is too vague
  if (m[3]) {
    if (h < 1 || h > 12) return null
    h = (h % 12) + (m[3] === 'pm' ? 12 : 0)
  }
  if (h > 23 || min > 59) return null
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

/** "weekdays", "mon,wed,fri", "mondays", "daily" -> days of the week, or null. */
function parseDays(text: string): number[] | null {
  const t = text.trim().toLowerCase().replace(/^on\s+/, '').replace(/^(every|each)\s+/, '')
  if (['', 'daily', 'day', 'every day', 'everyday'].includes(t)) return EVERY_DAY
  if (/^week ?days?$/.test(t)) return WEEKDAYS
  if (/^week ?ends?$/.test(t)) return WEEKENDS
  const days = new Set<number>()
  for (const part of t.split(/\s*(?:,|\band\b|&|\s)\s*/).filter(Boolean)) {
    const range = /^([a-z]+)-([a-z]+)$/.exec(part)
    if (range) {
      const a = dayOf(range[1]!)
      const b = dayOf(range[2]!)
      if (a === null || b === null) return null
      for (let d = a; ; d = (d + 1) % 7) {
        days.add(d)
        if (d === b) break
      }
      continue
    }
    const d = dayOf(part)
    if (d === null) return null
    days.add(d)
  }
  return days.size ? [...days].sort((a, b) => a - b) : null
}

/** "mon", "monday", "mondays", "tues", "thurs" -> 1, 1, 1, 2, 4; null for anything else. */
function dayOf(word: string): number | null {
  if (word.length < 3) return null
  const i = FULL_DAYS.findIndex((d) => d.startsWith(word) || `${d}s` === word || (word === 'weds' && d === 'wednesday'))
  return i >= 0 ? i : null
}

/**
 * A schedule in plain words: "every 30 min", "every 2 hours", "hourly", "daily 21:00", "every day at 9pm",
 * "weekdays 07:30", "weekends at 10am", "mon,wed,fri 08:00", "mondays 9:00". Null when it can't be read.
 */
export function parseSchedule(text: string): ScheduleSpec | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, ' ')
  if (t === 'hourly') return { every: 60 }
  const every = /^every (.+)$/.exec(t)
  if (every) {
    const minutes = parseMinutes(every[1]!)
    if (minutes) return { every: minutes }
  }
  // "<days> [at] <time>" or "<time> <days>"
  const m = /^(.*?)\s*(?:at\s+)?(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?)$/.exec(t)
  if (m) {
    const at = parseTime(m[2]!)
    const days = parseDays(m[1]!.replace(/\s+at$/, ''))
    if (at && days) return { at, days }
  }
  const lead = /^(?:at\s+)?(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?)\s+(.+)$/.exec(t)
  if (lead) {
    const at = parseTime(lead[1]!)
    const days = parseDays(lead[2]!)
    if (at && days) return { at, days }
  }
  return null
}

/** "30 min", "2 hours", "1 h 30 min" for showing. */
export function minutesText(n: number): string {
  if (n % 1440 === 0) return n === 1440 ? 'day' : `${n / 1440} days`
  if (n % 60 === 0) return n === 60 ? 'hour' : `${n / 60} hours`
  if (n > 60) return `${Math.floor(n / 60)} h ${n % 60} min`
  return `${n} min`
}

/** The schedule as people say it: "Every 30 min", "Daily at 21:00", "Weekdays at 07:30", "Mon, Fri at 08:00". */
export function scheduleText(spec: ScheduleSpec): string {
  if ('every' in spec) return `Every ${minutesText(spec.every)}`
  const d = spec.days.join(',')
  const days = d === EVERY_DAY.join(',') ? 'Daily' : d === WEEKDAYS.join(',') ? 'Weekdays' : d === WEEKENDS.join(',') ? 'Weekends' : spec.days.map((x) => LABELS[x]).join(', ')
  return `${days} at ${spec.at}`
}

export function checkText(spec: CheckSpec): string {
  const cmd = spec.command.length > 60 ? `${spec.command.slice(0, 59)}…` : spec.command
  return `When \`${cmd}\` changes (checked every ${minutesText(spec.every)})`
}

/**
 * A trigger from what the Assistant or the app sent: a schedule as text ("daily 21:00"), or
 * { kind: 'schedule', text } / { kind: 'check', command, every } ("every" in minutes or words, default 10 min).
 * Throws a plain sentence when it can't be read.
 */
export function triggerFrom(v: unknown): Trigger {
  const o = (typeof v === 'string' ? { kind: 'schedule', text: v } : v) as Record<string, unknown> | null
  if (!o || typeof o !== 'object') throw new Error('Give a trigger: a schedule like "every 30 min" or "daily 21:00", or a check')
  if (o.kind === 'check') {
    const command = typeof o.command === 'string' ? o.command.trim() : ''
    if (!command) throw new Error('A check needs a command to run')
    if (command.length > 2000) throw new Error('The check command is too long')
    const every = typeof o.every === 'number' ? Math.round(o.every) : typeof o.every === 'string' ? parseMinutes(o.every.replace(/^every\s+/i, '')) : 10
    if (!every || every < MIN_CHECK_EVERY || every > 7 * 1440) throw new Error('Check every 1 minute to 7 days, like "10 min"')
    const spec = { command, every }
    return { kind: 'check', text: checkText(spec), spec }
  }
  const text = typeof o.text === 'string' ? o.text : ''
  const spec = parseSchedule(text)
  if (!spec) throw new Error(`Can't read "${text.slice(0, 80)}" as a schedule; try "every 30 min", "daily 21:00" or "weekdays 07:30"`)
  if ('every' in spec && (spec.every < 1 || spec.every > 30 * 1440)) throw new Error('Run every 1 minute to 30 days')
  return { kind: 'schedule', text: scheduleText(spec), spec }
}

/** When a schedule fires next after `after` (this computer's time zone). */
export function nextScheduled(spec: ScheduleSpec, after: Date): Date {
  if ('every' in spec) return new Date(after.getTime() + spec.every * 60_000)
  const [h, m] = spec.at.split(':').map(Number) as [number, number]
  for (let i = 0; i <= 7; i++) {
    const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, h, m, 0, 0)
    if (d.getTime() > after.getTime() && spec.days.includes(d.getDay())) return d
  }
  return new Date(after.getTime() + 7 * 86_400_000) // unreachable with at least one day
}

/** When the trigger is next due after `after`: the schedule's next time, or the check's next look. */
export function nextDue(trigger: Trigger, after: Date): Date {
  return trigger.kind === 'check' ? new Date(after.getTime() + trigger.spec.every * 60_000) : nextScheduled(trigger.spec, after)
}

/** A short, unique id from the name: "Bible study" -> "bible-study". */
export function monitorId(name: string, taken: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'monitor'
  let id = base
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`
  return id
}

/** Told to the agent on every run, on top of its own instructions; `tools`: it has Limeade's report, ask and done. */
export function monitorNote(name: string, tools = false): string {
  const tail = tools
    ? [
        'To tell the user\'s Assistant, call your limeade tools: `done` (summary, at least one check with its output, not_checked, proof files if any, left_open) when the job found something the Assistant should act on or hear about,',
        '`ask` when the user must decide something (nobody answers during this run: end it after asking), or `report` with failed or blocked when it could not be done.',
        'The call becomes this run\'s outcome. A routine run with nothing to tell calls none of them and ends with `SUMMARY: <one plain line on what happened>`.',
        'Should those tools be missing, `fleet status <done|needs-decision|failed|blocked> "<one line>"` does the same.',
      ]
    : [
        'Do the job, then end your reply with exactly one last line:',
        '`SUMMARY: <one plain line on what happened>` when it went fine,',
        '`NEEDS-YOU: <what the user must decide or do>` when something needs them,',
        'or `FAILED: <why>` when it could not be done.',
      ]
  return [
    `You are running unattended as the monitor "${name}", a recurring job the user set up in Limeade. Nobody is watching this run and nobody can answer questions or approve anything during it.`,
    ...tail,
  ].join(' ')
}

/**
 * A run's `fleet status` line (its fallback when the limeade tools are missing) as the report the tools
 * would have made: a done's "Left open: a; b" becomes its left_open.
 */
export function statusReport(line: { state: string; text: string }): WorkerReport {
  const text = line.text.replace(/\s+/g, ' ').trim()
  if (line.state === 'done') {
    const m = /^(.*?)[.\s]*Left open:\s*(.*)$/i.exec(text)
    const open = m ? m[2]!.split(';').map((x) => x.trim().replace(/\.$/, '')).filter((x) => x && !/^none$/i.test(x)) : []
    return { state: 'done', outcome: m ? m[1]! : text, leftOpen: open }
  }
  if (line.state === 'needs-decision') return { state: 'needs-decision', question: text }
  const state = (['working', 'paused', 'blocked', 'failed'] as const).find((x) => x === line.state) ?? 'failed'
  return { state, text }
}

/** The run's outcome and one-line summary from the agent's reply. */
export function runOutcome(reply: string, error: string | undefined, askedApproval: boolean): { status: 'ok' | 'failed' | 'needs-you'; summary: string } {
  const lines = reply.split('\n').map((l) => l.trim()).filter(Boolean)
  const tagged = (tag: string) => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = new RegExp(`^\\W{0,3}${tag}\\W{0,3}:\\s*(.*)$`, 'i').exec(lines[i]!)
      if (m) return clip(m[1]!.replace(/^[*_`\s]+|[*_`\s]+$/g, ''))
    }
    return null
  }
  if (error) return { status: 'failed', summary: clip(error) }
  const failed = tagged('FAILED')
  if (failed !== null) return { status: 'failed', summary: failed || 'Failed' }
  const needs = tagged('NEEDS-YOU')
  if (needs !== null) return { status: 'needs-you', summary: needs || 'Needs you' }
  const summary = tagged('SUMMARY') ?? clip(lines.at(-1)?.replace(/^[#>*\-\s]+/, '') ?? '')
  if (askedApproval) return { status: 'needs-you', summary: `It wanted an approval nobody could give. ${summary}`.trim() }
  return { status: 'ok', summary: summary || 'Done' }
}

function clip(s: string, max = 200): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** The run the list shows: the one going now, else the newest. */
export function lastRun(m: Monitor): MonitorRun | null {
  return m.runs.find((r) => r.status === 'running') ?? m.runs[0] ?? null
}

/** Adds a run at the front and keeps the newest MAX_RUNS; returns the ones dropped (their logs go too). */
export function addRun(m: Monitor, run: MonitorRun): MonitorRun[] {
  m.runs.unshift(run)
  return m.runs.length > MAX_RUNS ? m.runs.splice(MAX_RUNS) : []
}

/** The log's step lines, as Monitors writes them: "› Running a command". */
const STEP_LINE = /^› (.+)$/

/**
 * A run as a conversation, like a worker's chat: the brief it was given (when known), then the agent's
 * reply with its steps and what it wrote on the way, then the error that cut it short, if one did. Read
 * from the run's log, so runs from before conversations were kept show the same way. While it runs, the
 * text after its latest step stays a note on the way (`text` is empty until it ends).
 */
export function runConversation(run: Pick<MonitorRun, 'id' | 'status' | 'summary' | 'startedAt' | 'endedAt'>, log: string, prompt: string | null): Message[] {
  let said = ''
  const steps: Step[] = []
  for (const line of log.split('\n')) {
    const step = STEP_LINE.exec(line)
    if (step) steps.push({ tool: '', text: '', label: step[1]!.trim(), at: said.length })
    else said += `${line}\n`
  }
  // A turn's own error is added to the log after a blank line; a FAILED: line is the agent's own words.
  let error = ''
  const tail = said.trimEnd()
  if (run.status === 'failed' && run.summary && (tail === run.summary || tail.endsWith(`\n\n${run.summary}`))) {
    error = run.summary
    said = tail.slice(0, tail.length - run.summary.length)
  }
  const running = run.status === 'running'
  const parts = running ? { notes: notesOnTheWay(said, steps), reply: '' } : turnParts(said, steps)
  const notes = parts.notes
  const at = run.endedAt ?? run.startedAt
  const out: Message[] = []
  if (prompt?.trim()) out.push({ id: `${run.id}-brief`, at: run.startedAt, role: 'user', source: 'system', text: prompt.trim() })
  if (running || steps.length || said.trim()) {
    out.push({ id: `${run.id}-reply`, at, role: 'assistant', source: 'system', text: parts.reply, steps, ...(notes.length ? { notes } : {}) })
  }
  if (error) out.push({ id: `${run.id}-error`, at, role: 'error', source: 'system', text: `That didn't finish: ${error}` })
  return out
}

/** A running turn's text, cut at its steps: each piece a note before the step after it (the last before none yet). */
function notesOnTheWay(text: string, steps: readonly Step[]): Note[] {
  const notes: Note[] = []
  let from = 0
  for (const [i, at] of [...steps.map((s) => s.at ?? from), text.length].entries()) {
    const note = text.slice(from, Math.max(from, at)).trim()
    if (note) notes.push({ text: note, before: i })
    from = Math.max(from, at)
  }
  return notes
}

const REASON_WORDS: Record<NonNullable<MonitorRun['reason']>, string> = {
  schedule: 'Scheduled run', check: 'Check run', manual: 'Run now', 'sign-in': 'Run again after sign-in', retry: 'Run again after an interruption',
}
const STATUS_WORDS: Record<RunStatus, string> = { running: 'Running', ok: 'OK', failed: 'Failed', 'needs-you': 'Needs you', skipped: 'Skipped', interrupted: 'Interrupted' }

const RUN_TAG = /^\W{0,3}(?:SUMMARY|NEEDS-YOU|FAILED)\W{0,3}:\s*(.*)$/i

/**
 * A reply without its last-line tag (SUMMARY:, NEEDS-YOU:, FAILED:), which is for the hub, not the user.
 * A reply that is only the tag keeps what the tag says.
 */
export function withoutRunTag(text: string): string {
  const lines = text.trimEnd().split('\n')
  const m = RUN_TAG.exec(lines.at(-1)?.trim() ?? '')
  if (!m) return text
  const rest = lines.slice(0, -1).join('\n').trimEnd()
  return rest || m[1]!.replace(/^[*_`\s]+|[*_`\s]+$/g, '')
}

/** The id of the line that opens a run in its monitor's thread (a bell item scrolls to it). */
export function runMarkId(runId: string): string {
  return `run-${runId}`
}

/**
 * A finished run as it goes into its monitor's thread: one line saying which run it was and how it went,
 * then its conversation (the brief, the reply, the error). A skipped run is just the line.
 */
export function runThreadMessages(run: MonitorRun, log: string, prompt: string | null): Message[] {
  const word = STATUS_WORDS[run.status]
  const summary = run.summary.trim()
  const how = run.status === 'skipped' && summary ? summary : summary && run.status !== 'ok' ? `${word}: ${summary}` : word
  const mark: Message = { id: runMarkId(run.id), at: run.startedAt, role: 'event', source: 'system', text: `${REASON_WORDS[run.reason ?? 'schedule']} · ${how}` }
  if (run.status === 'skipped') return [mark]
  return [mark, ...runConversation(run, log, prompt).map((m) => (m.role === 'assistant' ? { ...m, text: withoutRunTag(m.text) } : m))]
}

/** The newest run that left a session to carry on from. */
export function latestSession(m: Pick<Monitor, 'runs'>): RunSession | null {
  return m.runs.find((r) => r.status !== 'running' && r.session)?.session ?? null
}

/**
 * What the user said in the thread lately (his replies and the answers to them, never the runs), oldest
 * first, each cut short: what a scheduled run is told so it knows. Empty when he hasn't replied.
 */
export function recentReplies(messages: readonly Message[], max = 6, each = 400): string {
  const said = messages.filter((m) => m.source === 'chat' && (m.role === 'user' || m.role === 'assistant') && m.text.trim()).slice(-max)
  return said.map((m) => `${m.role === 'user' ? 'The user' : 'You'} (${m.at.slice(0, 16).replace('T', ' ')}): ${clip(m.text, each)}`).join('\n')
}

/** Told to every run on top of monitorNote, when the user has replied in the thread. */
export function repliesNote(replies: string): string {
  return replies ? `The user talked with you in this monitor's thread lately; take what he said into account:\n${replies}` : ''
}

/** Told to the agent when the user replies in its monitor's thread; `tools`: it has Limeade's report, ask and done. */
export function threadNote(name: string, tools = false): string {
  return [
    `You are the monitor "${name}", a recurring job the user set up in Limeade. The user is now replying to you in this monitor's own thread, and is here to answer.`,
    "Talk with him about this monitor's job and its runs, and do what he asks within that job. Don't start workers.",
    tools
      ? "This thread is apart from his Assistant: only when he asks you to tell the Assistant something, use your limeade tools (done, ask or report)."
      : "This thread is apart from his Assistant: don't report to or message the Assistant.",
    'There is no need for a SUMMARY, NEEDS-YOU or FAILED line here.',
  ].join(' ')
}

/**
 * Opens a fresh session when the latest run's can't be carried on: the monitor's job and its last runs,
 * so the agent knows where things stand before it reads the user's message.
 */
export function threadPrimer(m: Pick<Monitor, 'name' | 'instructions' | 'runs'>, replies: string, max = 5): string {
  const runs = m.runs.filter((r) => r.status !== 'running').slice(0, max).reverse()
  return [
    `(This thread's earlier session couldn't be picked up, so here is where things stand.)`,
    `Your job, the monitor's instructions:\n${m.instructions}`,
    runs.length ? `Its last runs, oldest first:\n${runs.map((r) => `- ${r.startedAt.slice(0, 16).replace('T', ' ')} ${STATUS_WORDS[r.status]}: ${clip(r.summary)}`).join('\n')}` : 'It has not run yet.',
    replies ? `Said in this thread lately:\n${replies}` : '',
    'The user says:',
  ].filter(Boolean).join('\n\n')
}

// ---------- interruptions and failures: whose news they are ----------

/** Failed runs in a row before the Assistant hears about it (once per streak). */
export const FAILING_AFTER = 3
/** The hub's 15 s look for due monitors not happening for this long means the computer slept (or the hub was frozen). */
export const ASLEEP_AFTER_MS = 2 * 60_000
/** An interrupted run runs again this long after (once). */
export const RETRY_AFTER_MS = 60_000
/** A run that has asked or given up (it can't go on without the user) gets this long to end by itself, then it is stopped. */
export const AFTER_REPORT_MS = 2 * 60_000

/**
 * An error that says the run lost the network rather than failed at its job (the computer went offline or
 * to sleep): its words, or null. A run that ends on one is interrupted and runs again, not counted as failed.
 */
export function networkLoss(error: string): string | null {
  return /ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ECONNRESET|socket hang up|fetch failed|getaddrinfo|network (?:is )?(?:unreachable|error)|Connection error|Unable to connect|Could not connect/i.test(error)
    ? 'the computer went offline'
    : null
}

/** Failed runs in a row, newest first; skipped and interrupted runs (and the one going) neither count nor break it. */
export function failStreak(runs: readonly MonitorRun[]): number {
  let n = 0
  for (const r of runs) {
    if (r.status === 'failed') n++
    else if (r.status === 'ok' || r.status === 'needs-you') break
  }
  return n
}

/** The newest run that ended in a way that counts (not skipped, interrupted or still going). */
function lastCounted(runs: readonly MonitorRun[]): MonitorRun | null {
  return runs.find((r) => r.status === 'ok' || r.status === 'failed' || r.status === 'needs-you') ?? null
}

/**
 * Open monitor problems for a fresh Assistant session, one line each, from the hub's records: a monitor
 * whose last run needs the user while its bell item is still open, and one failing FAILING_AFTER+ runs in a
 * row (until a run goes fine). Paused monitors have none.
 */
export function monitorProblems(monitors: readonly Pick<Monitor, 'id' | 'name' | 'enabled' | 'runs'>[], bellOpen: (id: string) => boolean): string[] {
  const out: string[] = []
  for (const m of monitors) {
    if (!m.enabled) continue
    const last = lastCounted(m.runs)
    if (!last) continue
    const at = last.startedAt.slice(0, 16).replace('T', ' ')
    if (last.status === 'needs-you' && bellOpen(m.id)) out.push(`monitor "${m.name}" (${m.id}) needs the user, since ${at} UTC: ${clip(last.summary, 160)}`)
    const streak = failStreak(m.runs)
    if (streak >= FAILING_AFTER) out.push(`monitor "${m.name}" (${m.id}) failed its last ${streak} runs, latest ${at} UTC: ${clip(last.summary, 160)}`)
  }
  return out
}
