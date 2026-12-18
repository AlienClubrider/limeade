// What the Assistant's chat showed the user that the Assistant's session hasn't seen. In router mode his
// messages can go to a job or a quick answer instead of the Assistant, and the router's lines and workers'
// replies land in the chat without an Assistant turn. Each must reach its session before its next turn,
// so it always knows what its chat told him (the owner, 2026-12-18: a throat question answered by the
// dispatcher, then "rest my voice?" that the Assistant couldn't follow).

import type { Message } from './chat.ts'

/** A reply shown in the chat that the Assistant didn't write: the router's own line or a worker's relayed reply. */
export function shownByOthers(m: Message): boolean {
  return m.role === 'assistant' && m.source === 'system' && !m.model
}

/** Who wrote a reply shown by others, for the Assistant. */
export function shownBy(m: Message): string {
  return m.job ? 'a worker' : 'the router'
}

/**
 * The messages its session hasn't seen, oldest first: his messages that went elsewhere and replies others
 * showed him. `skip`: ids that reach it on their own (this turn's message, ones queued for their own turn).
 * A chat from before the `told` marks counts everything up to the Assistant's own latest reply as seen.
 */
export function untold(messages: readonly Message[], skip: ReadonlySet<string> = new Set()): Message[] {
  const marked = messages.some((m) => m.told)
  const floor = marked ? -1 : messages.findLastIndex((m) => m.role === 'assistant' && !shownByOthers(m))
  return messages.filter((m, i) => i > floor && !m.told && !skip.has(m.id) && m.text.trim() && (m.role === 'user' || shownByOthers(m)))
}

/** The note put before the Assistant's next input ('' for none). `max`: the newest that many. */
export function toldText(msgs: readonly Message[], max = 30, each = 2_000): string {
  if (!msgs.length) return ''
  const lines = msgs.slice(-max).map((m) => {
    const text = m.text.replace(/\s+/g, ' ').trim()
    const cut = text.length > each ? `${text.slice(0, each)}…` : text
    return m.role === 'user' ? `- He: ${cut}` : `- Shown to him, by ${shownBy(m)}: ${cut}`
  })
  const older = msgs.length > max ? `(${msgs.length - max} older not listed; the whole thread is in Limeade.)\n` : ''
  return `Shown to the user since your last turn, in your chat (his messages the router sent elsewhere, and replies the router or a worker gave him, not you). They are part of what your chat told him: he has read them, so when he refers to them, this is what he means. For context, nothing to answer by itself: don't repeat or re-ask them; say only what's new, by your rules on when to stay quiet. While parts of your own split are still running, one short [quiet] line; once they come together, the outcome in one or two short sentences (500 characters at most), the thing made first, never the checks or how it went:\n${older}${lines.join('\n')}`
}
