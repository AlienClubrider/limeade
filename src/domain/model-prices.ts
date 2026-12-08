// What a turn would cost at list API prices. Claude and Codex here run on subscriptions, not billed per token,
// so this is an "API-price equivalent". One table: $ per 1M tokens, each row with where it came from and when
// it was checked. Long-context tiers (OpenAI over 272K, Haiku 5.5 over 100K prompt tokens) are left out: the
// hub sees a turn's tokens summed over many calls, not each call's prompt, so short-context rates are used.

import type { CallTokens } from '../ports.ts'

export interface ModelPrice {
  /** Model ids this row covers (the engine's id, or the CLI's alias). */
  ids: readonly string[]
  input: number
  cachedInput: number
  /** 5-minute cache write; OpenAI has none (it bills writes as input). */
  cacheWrite: number
  output: number
  source: string
  checked: string
}

const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing'
const OPENAI = 'https://developers.openai.com/api/docs/pricing'
const CHECKED = '2026-12-07'

const claude = (ids: string[], input: number, cachedInput: number, cacheWrite: number, output: number): ModelPrice =>
  ({ ids, input, cachedInput, cacheWrite, output, source: ANTHROPIC, checked: CHECKED })
const openai = (ids: string[], input: number, cachedInput: number, output: number): ModelPrice =>
  ({ ids, input, cachedInput, cacheWrite: input, output, source: OPENAI, checked: CHECKED })

export const MODEL_PRICES: readonly ModelPrice[] = [
  claude(['claude-fable-5-2', 'claude-mythos-5-2'], 8, 0.2, 10, 40),
  claude(['claude-fable-5-1', 'claude-mythos-5-1', 'fable'], 10, 0.25, 12.5, 50),
  claude(['claude-fable-5', 'claude-mythos-5'], 10, 1, 12.5, 50),
  claude(['claude-opus-5-5', 'opus'], 4, 0.2, 5, 20),
  claude(['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5'], 5, 0.5, 6.25, 25),
  claude(['claude-sonnet-5-5', 'sonnet'], 2, 0.1, 2.5, 10),
  claude(['claude-sonnet-5'], 2, 0.2, 2.5, 10),
  claude(['claude-sonnet-4-6', 'claude-sonnet-4-5'], 3, 0.3, 3.75, 15),
  claude(['claude-haiku-5-5', 'haiku'], 0.1, 0.01, 0.125, 0.5),
  claude(['claude-haiku-4-5'], 1, 0.1, 1.25, 5),
  openai(['gpt-6.2-astra'], 8, 0.4, 40),
  openai(['gpt-6.2-sol'], 2, 0.1, 10),
  openai(['gpt-6-astra'], 10, 1, 50),
  openai(['gpt-6.1-sol'], 2, 0.1, 10),
  openai(['gpt-6.1-terra'], 1, 0.05, 5),
  openai(['gpt-6-luna'], 0.1, 0.01, 0.5),
  openai(['gpt-6-sol'], 2, 0.2, 10),
  openai(['gpt-5.6-sol'], 5, 0.5, 30),
  openai(['gpt-5.6-terra'], 2, 0.2, 12),
  openai(['gpt-5.6-luna'], 0.2, 0.02, 1.2),
  openai(['gpt-5.5'], 5, 0.5, 30),
  openai(['gpt-5.4'], 2.5, 0.25, 15),
  openai(['gpt-5.4-mini'], 0.75, 0.075, 4.5),
  openai(['gpt-5.3-codex'], 1.75, 0.175, 14),
]

/**
 * The row for an engine's model id: exact, or with a provider prefix ("openai/", "anthropic.", "codex:",
 * "claude:"), a date suffix ("-20260401") or a 1M-context tag ("[1m]") taken off. Null when unknown.
 */
export function priceFor(modelId: string | null | undefined): ModelPrice | null {
  if (!modelId) return null
  const id = modelId.trim().toLowerCase()
    .replace(/^(?:openai\/|anthropic[./]|codex:|claude:)/, '')
    .replace(/\[1m\]$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/@\d{8}$/, '')
  return MODEL_PRICES.find((p) => p.ids.includes(id)) ?? null
}

/**
 * Dollars for a turn's tokens. `in` counts cached reads and cache writes too (CallTokens); reasoning
 * ("thinking") tokens are already inside `out` for both Claude and OpenAI, so they aren't added again.
 */
export function costOf(price: ModelPrice, t: CallTokens): number {
  const cached = Math.max(0, t.cached ?? 0)
  const written = Math.max(0, t.cacheWrite ?? 0)
  const fresh = Math.max(0, (t.in ?? 0) - cached - written)
  return (fresh * price.input + cached * price.cachedInput + written * price.cacheWrite + Math.max(0, t.out ?? 0) * price.output) / 1e6
}

/** Adds one call's or turn's tokens to a running sum. */
export function addTokens(a: CallTokens | null, b: CallTokens): CallTokens {
  if (!a) return { ...b }
  return {
    in: a.in + b.in, out: a.out + b.out,
    cached: (a.cached ?? 0) + (b.cached ?? 0), cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0), thinking: (a.thinking ?? 0) + (b.thinking ?? 0),
  }
}

/**
 * A turn's cost: what the engine reported (Claude Code's total_cost_usd), else tokens × the model's price.
 * Local models cost 0. Null when it can't be known (no tokens, or a model not in the table).
 */
export function turnCost(o: { local: boolean; reported?: number | null; tokens?: CallTokens | null; model?: string | null }): number | null {
  if (o.local) return 0
  if (typeof o.reported === 'number' && Number.isFinite(o.reported) && o.reported >= 0) return o.reported
  const price = priceFor(o.model)
  if (!price || !o.tokens) return null
  return costOf(price, o.tokens)
}
