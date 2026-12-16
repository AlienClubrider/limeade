// The router's classifier model: a runtime + model pick like a role's combo. ROUTER_MODEL (env) wins over the
// one set in Settings; with neither, the Assistant's own runtime on its smallest, fastest model. Pure rules.

import { parseModelId, type AgentId } from './models.ts'
import type { Catalog, Combo } from './roles.ts'

export type RouterPick = Pick<Combo, 'engine' | 'model'>

/** Where the pick came from: ROUTER_MODEL, Settings, or the default. */
export type RouterSource = 'env' | 'set' | 'default'

/** Each built-in runtime's smallest, fastest own model. */
export const SMALL_MODELS: Readonly<Record<string, string>> = { claude: 'claude:haiku', codex: 'codex:gpt-6-luna' }

/** Words that mark a small, fast model in an added runtime's list. */
const SMALL_WORDS = /\b(mini|nano|flash|lite|haiku|small|fast|light|turbo)\b/i

/**
 * ROUTER_MODEL as a pick: a Claude alias ("haiku", the old form), "local:<tag>" (the old form; it runs on the
 * model directly), or any model id ("codex:gpt-6-luna", "agent:gemini:gemini-flash"), on the runtime it
 * belongs to. Null when it isn't one of those.
 */
export function pickFromEnv(value: string): RouterPick | null {
  const v = value.trim()
  if (!v) return null
  if (/^[a-z][a-z0-9-]*$/.test(v) && parseModelId(`claude:${v}`)) return { engine: 'claude', model: `claude:${v}` }
  if (/^local:\S+$/.test(v)) return { engine: 'claude', model: v }
  const p = parseModelId(v)
  if (!p) return null
  return { engine: p.engine === 'agent' ? p.agent! : p.engine === 'local' ? 'claude' : p.engine, model: v }
}

/** A saved pick (Settings), or null when there's none or it's damaged. */
export function readSaved(raw: string | undefined): RouterPick | null {
  if (!raw) return null
  try {
    const x = JSON.parse(raw)
    return typeof x?.engine === 'string' && typeof x?.model === 'string' && x.engine && x.model ? { engine: x.engine, model: x.model } : null
  } catch {
    return null
  }
}

/**
 * The default: the Assistant's runtime on its smallest, fastest model. An Assistant on a local model keeps
 * that model (a runtime with no sign-in has no own models to fall back on). An added runtime: its model whose
 * name says small or fast, else the Assistant's own.
 */
export function defaultPick(assistant: { agent?: AgentId; model: string }, catalog: Catalog | null): RouterPick {
  const engine = assistant.agent ?? 'claude'
  if (assistant.model.startsWith('local:')) return { engine, model: assistant.model }
  const small = SMALL_MODELS[engine]
  if (small) return { engine, model: small }
  const own = (catalog?.models ?? []).filter((m) => parseModelId(m.id)?.agent === engine)
  const fast = own.find((m) => SMALL_WORDS.test(`${m.id.split(':').slice(2).join(':')} ${m.label} ${m.hint}`))
  return { engine, model: fast?.id ?? assistant.model }
}

/** The pick in force, and where it came from. A ROUTER_MODEL that isn't a model is still "env" (with no pick). */
export function routerPick(o: { env?: string; saved?: string; assistant: { agent?: AgentId; model: string }; catalog: Catalog | null }): { pick: RouterPick | null; source: RouterSource } {
  if (o.env?.trim()) return { pick: pickFromEnv(o.env), source: 'env' }
  const saved = readSaved(o.saved)
  if (saved) return { pick: saved, source: 'set' }
  return { pick: defaultPick(o.assistant, o.catalog), source: 'default' }
}

/** One plain line for a failed classify call: the first line of the error, kept short. */
export function failureLine(err: unknown): string {
  const raw = String((err as Error)?.message ?? err ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? 'no answer'
  return raw.length > 140 ? `${raw.slice(0, 137)}…` : raw
}
