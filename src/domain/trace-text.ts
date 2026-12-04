// Insights: a trace keeps a pointer (TextRef) to where its text lives, never a copy. These are the pure
// parts of looking one up: reading the pointer from a query string and cutting what comes back.

/** Where text lives (DESIGN-insights.md §3). */
export type TextRef =
  | { kind: 'message'; chat: string; id: string }
  | { kind: 'file'; path: string }
  | { kind: 'step'; chat: string; id: string; index: number }
  | { kind: 'report'; worker: string; index: number }

/** The most text /insights/text answers with. */
export const TEXT_MAX = 20_000

const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200

/** A TextRef from its JSON, or null when it isn't one. */
export function parseTextRef(json: string | null): TextRef | null {
  if (!json || json.length > 2000) return null
  let v: unknown
  try { v = JSON.parse(json) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const r = v as Record<string, unknown>
  if (r.kind === 'message' && id(r.chat) && id(r.id)) return { kind: 'message', chat: r.chat, id: r.id }
  if (r.kind === 'step' && id(r.chat) && id(r.id) && Number.isInteger(r.index) && (r.index as number) >= 0) {
    return { kind: 'step', chat: r.chat, id: r.id, index: r.index as number }
  }
  if (r.kind === 'report' && id(r.worker) && Number.isInteger(r.index) && (r.index as number) >= 0) {
    return { kind: 'report', worker: r.worker, index: r.index as number }
  }
  if (r.kind === 'file' && typeof r.path === 'string' && r.path.length > 0 && r.path.length <= 1000 && !r.path.includes('\0')) {
    return { kind: 'file', path: r.path }
  }
  return null
}

/** At most `max` characters, and whether any were cut. */
export function cutText(text: string, max = TEXT_MAX): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false }
}
