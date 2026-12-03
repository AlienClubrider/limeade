// Fitting an agent turn on a local model into the model's context window: start in full when it fits,
// lean when only that fits, and refuse before sending (with what took the room) when neither does. A
// server that refuses a request as too long says the real window and how many tokens it counted, which
// count from then on (the window as it is, the count to scale later estimates for that model).

import { CONTEXT_PARTS, fits, overflowOf, tokensOf, totalOf, tooBigBeforeSending, tooBigOnServer, type ContextSizes } from '../domain/context-budget.ts'
import type { ContextFit, TurnRequest, TurnResult } from '../ports.ts'

export interface LocalContextDeps {
  /** The context the model runs with, in tokens; null when that can't be found out (its machine is off). */
  window(model: string): Promise<number | null>
  /** The agent's start-up text in characters by kind, in full and lean, and the MCP servers a lean start turns off. */
  startup(req: TurnRequest): Promise<{ full: ContextSizes; lean: ContextSizes; mcpServers: readonly string[] }>
}

export class LocalContextFit implements ContextFit {
  private d: LocalContextDeps
  /** What servers have reported for models: the window, and how much more they counted than estimated. */
  private told = new Map<string, { window: number; scale: number }>()
  constructor(d: LocalContextDeps) {
    this.d = d
  }

  async plan(req: TurnRequest): Promise<{ send: TurnRequest; estimate: ContextSizes | null } | { error: string }> {
    const told = this.told.get(req.model)
    const window = told?.window ?? (await this.d.window(req.model).catch(() => null))
    if (!window) return { send: req, estimate: null }
    const s = await this.d.startup(req)
    const full = scaled(tokensOf(s.full), told?.scale ?? 1)
    if (fits(full, window)) return { send: req, estimate: full }
    const lean = scaled(tokensOf(s.lean), told?.scale ?? 1)
    if (fits(lean, window)) return { send: { ...req, lean: { mcpServers: s.mcpServers } }, estimate: lean }
    return { error: tooBigBeforeSending(req.model, window, lean) }
  }

  /** A server's "too long" (as an error, or passed on as the reply) becomes a plain error; its window is kept. */
  explain(model: string, r: TurnResult, estimate: ContextSizes | null): TurnResult {
    // Codex passes the server's JSON on as its reply.
    const over = overflowOf(r.error) ?? (r.text.trimStart().startsWith('{') ? overflowOf(r.text) : null)
    if (!over) return r
    const estimated = estimate ? totalOf(estimate) : 0
    const scale = Math.max(this.told.get(model)?.scale ?? 1, estimated ? over.requested / estimated : 1)
    this.told.set(model, { window: over.window, scale })
    return { ...r, text: '', error: tooBigOnServer(model, over, estimate) }
  }
}

function scaled(tokens: ContextSizes, by: number): ContextSizes {
  if (by <= 1) return tokens
  const out = { ...tokens }
  for (const p of CONTEXT_PARTS) out[p] = Math.ceil(tokens[p] * by)
  return out
}
