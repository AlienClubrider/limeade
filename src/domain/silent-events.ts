import type { Message } from './chat.ts'

// The grey line a fleet event leaves in the Assistant's chat, once the Assistant handled the event with a reply
// of exactly [silent]: the line stays in the record, marked `silent`, and the chat doesn't show it.

const isMarker = (m: Message) => m.role === 'event' && m.source === 'fleet'
const said = (m: Message) => !!(m.text.trim() || m.notes?.length)

/**
 * The lines of these events (by number), for a turn that ended [silent]. `cut`: he wrote into the turn, so part
 * of it may have landed above his message; a line with words of the turn under it stays.
 */
export function silentMarkers(messages: readonly Message[], seqs: readonly number[], cut = false): string[] {
  return seqs.flatMap((seq) => {
    const i = messages.findLastIndex((m) => isMarker(m) && m.seq === seq)
    if (i < 0 || (cut && messages.slice(i).some((m) => m.role === 'assistant' && m.source === 'fleet' && said(m)))) return []
    return [messages[i]!.id]
  })
}

/** Lines closer together than this may be one turn's; a worker's own reply lands this soon after its line. */
const TOGETHER_MS = 2 * 60_000

/**
 * Lines from before they carried their event's number, with nothing said under them: no reply or error of a turn
 * they woke, and no worker's reply. When a line may have been answered, it stays.
 */
export function oldSilentMarkers(messages: readonly Message[]): string[] {
  const time = (iso: string | undefined) => Date.parse(iso ?? '')
  const answered = (i: number) => {
    const at = time(messages[i]!.at)
    let next = Infinity // the first later line that woke a turn of its own
    for (const m of messages.slice(i + 1)) {
      if (isMarker(m)) {
        if (next === Infinity && time(m.at) - at > TOGETHER_MS) next = time(m.at)
      } else if (m.job) {
        if (time(m.at) - at <= TOGETHER_MS) return true
      } else if (m.role === 'error' || (m.role === 'assistant' && m.source === 'fleet')) {
        const began = time(m.steps?.[0]?.since ?? m.at)
        return began < next
      }
    }
    return false
  }
  return messages.flatMap((m, i) => (isMarker(m) && m.seq === undefined && !m.silent && !answered(i) ? [m.id] : []))
}

export function markSilent(messages: readonly Message[], ids: readonly string[]): Message[] {
  return messages.map((m) => (ids.includes(m.id) ? { ...m, silent: true as const } : m))
}
