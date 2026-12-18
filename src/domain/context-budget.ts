// How much of a local model's context window a turn's start-up text takes, by kind, before it's sent. Counts
// are estimates from characters (no tokenizer for every model here), on the cautious side: a small model's
// server counts more tokens per character than a big hosted one.

/** What a request is made of, as the person sees it. */
export type ContextPart = 'base' | 'skills' | 'tools' | 'instructions' | 'history'
export const CONTEXT_PARTS: readonly ContextPart[] = ['base', 'skills', 'tools', 'instructions', 'history']

/** Characters per kind (what's measured) or tokens per kind (what's compared). */
export type ContextSizes = Record<ContextPart, number>

/** Three characters a token: English runs nearer four, but code, JSON tool schemas and paths run nearer three. */
export const CHARS_PER_TOKEN = 3

export function tokensOf(chars: ContextSizes): ContextSizes {
  const out = {} as ContextSizes
  for (const p of CONTEXT_PARTS) out[p] = Math.ceil(Math.max(0, chars[p]) / CHARS_PER_TOKEN)
  return out
}

export function totalOf(sizes: ContextSizes): number {
  return CONTEXT_PARTS.reduce((n, p) => n + sizes[p], 0)
}

/** Room left for the reply: a quarter of the window, at most 8k tokens. */
export function replyRoom(window: number): number {
  return Math.min(8192, Math.floor(window / 4))
}

/** Whether a request this size (tokens) leaves the model room to answer. */
export function fits(tokens: ContextSizes, window: number): boolean {
  return totalOf(tokens) <= window - replyRoom(window)
}

const LABEL: Record<ContextPart, string> = { base: 'agent base', skills: 'skills', tools: 'tools', instructions: 'instructions', history: 'history' }

function k(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n)
}

/** "agent base ~5.8k, skills ~3.6k, tools ~2.1k, instructions ~4.4k, history ~10" (only what's there). */
export function breakdown(tokens: ContextSizes): string {
  return CONTEXT_PARTS.filter((p) => tokens[p] > 0).map((p) => `${LABEL[p]} ~${k(tokens[p])}`).join(', ')
}

/** What to do about it, in the app's words. */
const WAYS_OUT = 'Pick "Just chat" under "When to ask you" (no tools, much smaller), or a model with a larger context'

/** Refused before sending: the estimate is over the window even with the extras left out. */
export function tooBigBeforeSending(model: string, window: number, tokens: ContextSizes): string {
  return `${model} can't start this turn as an agent: its context holds ${window.toLocaleString('en-US')} tokens and the agent's start-up text alone is about ${k(totalOf(tokens))} (${breakdown(tokens)}), leaving no room to answer. ${WAYS_OUT}.`
}

/** The model's server refused the request as too long; the estimate says where the size came from. */
export function tooBigOnServer(model: string, over: Overflow, tokens: ContextSizes | null): string {
  const split = tokens ? ` Estimated start-up text: ${breakdown(tokens)}.` : ''
  return `${model} couldn't take this turn: the request was ${over.requested.toLocaleString('en-US')} tokens and its context holds ${over.window.toLocaleString('en-US')}.${split} ${WAYS_OUT}.`
}

export interface Overflow {
  /** Tokens the server counted. */
  requested: number
  /** The context the server has for the model: the real window. */
  window: number
}

/**
 * A server's "too long for the context" answer (Ollama's: "request (63754 tokens) exceeds the
 * available context size (32768 tokens)"), from an error or from text an agent passed on as its reply.
 */
export function overflowOf(text: string | undefined): Overflow | null {
  if (!text || text.length > 2000) return null
  const m = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(text)
  return m ? { requested: Number(m[1]), window: Number(m[2]) } : null
}

/** How full the Assistant's context may get (of its window) before a fresh session takes over (below where Claude Code compacts by itself). */
export const HANDOFF_AT = 0.75

/** What a fresh Assistant session's start is taken to be when it wasn't measured (a session from before the hub counted it). */
export const UNKNOWN_START = 80_000

/**
 * The Assistant's handoff point in tokens: a set `cap` as is, else `headroom` tokens past the size its session
 * started at (instructions and tool lists alone can be 55k+, so a fixed small cap hands off after a message or two).
 */
export function contextCap(o: { start?: number | undefined; headroom?: number | undefined; cap?: number | undefined }): number | undefined {
  if (o.cap) return o.cap
  if (!o.headroom) return undefined
  return (o.start && o.start > 0 ? o.start : UNKNOWN_START) + o.headroom
}

/** Whether context in use (tokens, as the engine reported it) is past HANDOFF_AT of its window, or past `cap` tokens when set. */
export function nearlyFull(used: number, window: number, cap?: number): boolean {
  if (cap && used >= cap) return true
  return window > 0 && used / window >= HANDOFF_AT
}
