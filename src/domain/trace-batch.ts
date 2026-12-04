// Spans written from outside the hub (a server's own fleet scripts): POST /insights/spans. The same shapes
// collectors write in process (DESIGN-insights.md §4), checked here: known fields only, of the right type,
// commands masked, at most 1000 items. Pure.

import { maskSecrets } from './secret-mask.ts'
import { LINK_KINDS, SPAN_KINDS, SPAN_OPS, type SpanInput, type TraceInput, type TraceLink } from './traces.ts'

export const BATCH_MAX = 1000
const ID_MAX = 200
const TEXT_MAX = 400

type Check = (v: unknown) => unknown

const text: Check = (v) => (v === null ? null : typeof v === 'string' ? v.slice(0, TEXT_MAX) : undefined)
const int: Check = (v) => (v === null ? null : typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined)
const oneOf = (allowed: readonly string[]): Check => (v) => (v === null ? null : typeof v === 'string' && allowed.includes(v) ? v : undefined)
const ref: Check = (v) => {
  if (v === null) return null
  const r = v as Record<string, unknown>
  if (!r || typeof r !== 'object') return undefined
  if (r.kind === 'message' && typeof r.chat === 'string' && typeof r.id === 'string') return { kind: 'message', chat: r.chat, id: r.id }
  if (r.kind === 'file' && typeof r.path === 'string') return { kind: 'file', path: r.path }
  if (r.kind === 'step' && typeof r.chat === 'string' && typeof r.id === 'string' && Number.isInteger(r.index)) return { kind: 'step', chat: r.chat, id: r.id, index: r.index }
  return undefined
}
const attrs: Check = (v) => {
  if (v === null) return null
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const [k, x] of Object.entries(v)) if (typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) out[k.slice(0, 60)] = x
  return out
}

const SPAN_FIELDS: Record<string, Check> = {
  parentId: text, kind: oneOf(SPAN_KINDS), op: oneOf(SPAN_OPS), name: text, start: int, end: int, status: oneOf(['ok', 'error', 'unset']),
  role: text, engine: text, model: text, effort: text, tokensIn: int, tokensOut: int, tokensCached: int, tokensCacheWrite: int, tokensThinking: int,
  ttftMs: int, contextUsed: int, contextWindow: int, tool: text,
  category: oneOf(['read', 'edit', 'test', 'build', 'screenshot', 'server', 'ci', 'publish', 'search', 'web', 'delegate', 'mcp', 'other']),
  detail: (v) => (typeof v === 'string' ? maskSecrets(v).slice(0, 200) : v === null ? null : undefined),
  exitCode: int, skill: text, waitingOn: oneOf(['you', 'ci', 'worker', 'other']), report: text, ref, attrs,
}

const TRACE_FIELDS: Record<string, Check> = {
  kind: oneOf(['job', 'turn']), title: (v) => (typeof v === 'string' ? maskSecrets(v).slice(0, 120) : v === null ? null : undefined),
  role: text, engine: text, model: text, project: text, chat: text, worker: text, startedBy: oneOf(['user', 'worker', 'monitor', 'assistant']),
  start: int, end: int, status: oneOf(['ok', 'error', 'unset']), outcome: text, ref,
}

const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ID_MAX

function pick(o: Record<string, unknown>, fields: Record<string, Check>, what: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (k === 'traceId' || k === 'spanId' || v === undefined) continue
    const check = fields[k]
    if (!check) throw new Error(`${what}: unknown field ${k}`)
    const ok = check(v)
    if (ok === undefined) throw new Error(`${what}: ${k} isn't valid`)
    out[k] = ok
  }
  return out
}

/** The body of POST /insights/spans, checked; throws a plain message when something in it is wrong. */
export function traceBatch(body: unknown): { spans: SpanInput[]; traces: TraceInput[]; links: TraceLink[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Send { spans?, traces?, links? }')
  const b = body as Record<string, unknown>
  const list = (k: string) => {
    const v = b[k]
    if (v === undefined) return []
    if (!Array.isArray(v)) throw new Error(`${k} must be a list`)
    return v as Record<string, unknown>[]
  }
  const spans = list('spans')
  const traces = list('traces')
  const links = list('links')
  if (spans.length + traces.length + links.length > BATCH_MAX) throw new Error(`At most ${BATCH_MAX} items at once`)
  return {
    spans: spans.map((s, i) => {
      if (!s || typeof s !== 'object' || !id(s.traceId) || !id(s.spanId)) throw new Error(`spans[${i}]: traceId and spanId are needed`)
      return { traceId: s.traceId, spanId: s.spanId, ...pick(s, SPAN_FIELDS, `spans[${i}]`) } as SpanInput
    }),
    traces: traces.map((t, i) => {
      if (!t || typeof t !== 'object' || !id(t.traceId)) throw new Error(`traces[${i}]: traceId is needed`)
      return { traceId: t.traceId, ...pick(t, TRACE_FIELDS, `traces[${i}]`) } as TraceInput
    }),
    links: links.map((l, i) => {
      const from = l?.from as Record<string, unknown> | undefined
      const to = l?.to as Record<string, unknown> | undefined
      if (!from || !to || !id(from.traceId) || !id(from.spanId) || !id(to.traceId) || (to.spanId != null && !id(to.spanId)) || !LINK_KINDS.includes(l.kind as TraceLink['kind'])) {
        throw new Error(`links[${i}]: from {traceId, spanId}, to {traceId, spanId?} and kind (${LINK_KINDS.join(', ')}) are needed`)
      }
      return { from: { traceId: from.traceId, spanId: from.spanId }, to: { traceId: to.traceId, spanId: (to.spanId as string | null | undefined) ?? null }, kind: l.kind } as TraceLink
    }),
  }
}
