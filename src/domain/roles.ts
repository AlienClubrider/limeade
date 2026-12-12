// Roles, Engines and Models. A worker = Role (a markdown agent: who it is, its instructions) + Engine (the
// program that runs it: Claude Code, Codex, an added agent) + Model (the brain inside the engine), fixed for
// the whole job. A role may list the engine+model combos it may use (a menu, the first is the default).
// Pure rules: what's available, which combo a worker gets, and the run log's outcomes and totals.

import { parseModelId, turnEngine, type ModelGroup } from './models.ts'

/** One engine+model a role may run on, with an optional "good for" note. */
export interface Combo {
  engine: string
  model: string
  note?: string
}

export interface CatalogModel {
  id: string
  label: string
  hint: string
  /** The model list group it's in ("Claude · your subscription", a machine's name). */
  group: string
  online: boolean
  local: boolean
  chatOnly: boolean
  /** Its context window in tokens, when its definition says. */
  window?: number
}

export interface CatalogEngine {
  id: string
  label: string
  installed: boolean
  /** Installed, and signed in or turned on: its own models can run. */
  ready: boolean
}

export interface EngineView extends CatalogEngine {
  models: CatalogModel[]
}

/** What this computer can run now: the engines and every model the app lists. */
export interface Catalog {
  engines: CatalogEngine[]
  models: CatalogModel[]
}

export const MAX_COMBOS = 12
const NOTE_MAX = 120

/** The catalog from the model list (/models): its groups and its agents (engines) with their status. */
export function catalogFrom(
  groups: readonly ModelGroup[],
  agents: Readonly<Record<string, { installed: boolean; signedIn: boolean; name?: string }>>,
): Catalog {
  const label = (id: string, name?: string) => name ?? (id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : id)
  const engines = Object.entries(agents).map(([id, a]) => ({ id, label: label(id, a.name), installed: a.installed, ready: a.installed && a.signedIn }))
  // Built-in engines first, as the model picker shows them.
  engines.sort((a, b) => rank(a.id) - rank(b.id))
  const models = groups.flatMap((g) =>
    g.models.map((m) => ({ id: m.id, label: m.label, hint: m.hint, group: g.title, online: g.online, local: g.engine === 'local', chatOnly: !!m.chatOnly, ...(m.window ? { window: m.window } : {}) })),
  )
  return { engines, models }
}

const rank = (id: string) => (id === 'claude' ? 0 : id === 'codex' ? 1 : 2)

/** The models an engine can run: its own, and local models for Claude Code and Codex. */
export function engineModels(c: Catalog, engine: string): CatalogModel[] {
  return c.models.filter((m) => {
    const p = parseModelId(m.id)
    return !!p && turnEngine(engine, p) !== null
  })
}

export function engineViews(c: Catalog): EngineView[] {
  return c.engines.map((e) => ({ ...e, models: engineModels(c, e.id) }))
}

export const engineLabel = (c: Catalog, id: string): string => c.engines.find((e) => e.id === id)?.label ?? id
export const modelLabel = (c: Catalog, id: string): string => c.models.find((m) => m.id === id)?.label ?? id

/**
 * Why a combo can't be saved at all (unknown engine or model, or the engine can't run that model), or null.
 * Saving doesn't need it online: a machine with the model can be asleep.
 */
export function unknownCombo(combo: Combo, c: Catalog): string | null {
  const engine = c.engines.find((e) => e.id === combo.engine)
  if (!engine) return `There's no runtime '${combo.engine}' (runtimes: ${c.engines.map((e) => e.id).join(', ') || 'none'})`
  const model = c.models.find((m) => m.id === combo.model)
  const parsed = parseModelId(combo.model)
  if (!model || !parsed) return `There's no model '${combo.model}' (see limeade runtimes for each runtime's models)`
  if (!turnEngine(combo.engine, parsed)) return `${engine.label} can't run ${model.label}`
  return null
}

/** Why a combo can't run now, or null when it can. */
export function comboProblem(combo: Combo, c: Catalog): string | null {
  const unknown = unknownCombo(combo, c)
  if (unknown) return unknown
  const engine = c.engines.find((e) => e.id === combo.engine)!
  const model = c.models.find((m) => m.id === combo.model)!
  if (!engine.installed) return `${engine.label} isn't installed or is turned off`
  if (!model.online) return model.local ? `${model.label} is offline (its machine isn't answering)` : `${model.label} can't run now (${model.group})`
  return null
}

/** The engine a model belongs to (Claude's models to Claude Code…); null for local models, which run in either. */
function ownEngine(model: string): string | null {
  const p = parseModelId(model)
  return !p || p.engine === 'local' ? null : p.engine === 'agent' ? p.agent! : p.engine
}

const sameCombo = (a: Combo, b: Combo) => a.engine === b.engine && a.model === b.model
export const comboText = (x: Combo, c?: Catalog) => (c ? `${engineLabel(c, x.engine)} · ${modelLabel(c, x.model)}` : `${x.engine} ${x.model}`)

/** A role's menu from a request: a list of {engine, model, note?}, each known, no repeats. Throws a sentence. */
export function parseCombos(v: unknown, c: Catalog): Combo[] {
  if (!Array.isArray(v)) throw new Error('combos must be a list of {engine, model, note}')
  if (v.length > MAX_COMBOS) throw new Error(`A role can have at most ${MAX_COMBOS} combos`)
  const out: Combo[] = []
  for (const [i, raw] of v.entries()) {
    const x = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (typeof x.engine !== 'string' || !x.engine.trim()) throw new Error(`Combo ${i + 1} needs an engine`)
    if (typeof x.model !== 'string' || !x.model.trim()) throw new Error(`Combo ${i + 1} needs a model`)
    if (x.note !== undefined && x.note !== null && typeof x.note !== 'string') throw new Error(`Combo ${i + 1}'s note must be text`)
    const note = typeof x.note === 'string' ? x.note.replace(/\s+/g, ' ').trim() : ''
    if (note.length > NOTE_MAX) throw new Error(`Combo ${i + 1}'s note is longer than ${NOTE_MAX} characters`)
    const combo: Combo = { engine: x.engine.trim(), model: x.model.trim(), ...(note ? { note } : {}) }
    const unknown = unknownCombo(combo, c)
    if (unknown) throw new Error(`Combo ${i + 1}: ${unknown}`)
    if (out.some((o) => sameCombo(o, combo))) throw new Error(`Combo ${i + 1} is already on the list`)
    out.push(combo)
  }
  return out
}

export interface Choice {
  /** Null: no combo asked for and the role has no menu, so the worker gets the Assistant's engine and model. */
  engine: string | null
  model: string | null
  /** No combo was asked for: the role's default (or the Assistant's). */
  defaulted: boolean
}

/**
 * The combo a worker starts on. Nothing asked for: the role's first combo. Only a model: the engine from the
 * menu's entry for it. With a menu the combo must be on it; whatever is picked must be able to run now.
 * Never a quiet switch to another combo. Throws a sentence.
 */
export function chooseCombo(menu: readonly Combo[], ask: { engine?: string; model?: string }, c: Catalog, assistant: { engine: string; model: string }): Choice {
  let engine = ask.engine ?? null
  let model = ask.model ?? null
  const defaulted = !engine && !model
  if (defaulted) {
    if (!menu.length) return { engine: null, model: null, defaulted: true }
    engine = menu[0]!.engine
    model = menu[0]!.model
  } else if (!engine) {
    engine = menu.find((x) => x.model === model)?.engine ?? (menu.length ? null : ownEngine(model!) ?? assistant.engine)
    if (!engine) throw new Error(`That model isn't on this role's list. Its combos: ${menu.map((x) => comboText(x, c)).join('; ')}`)
  } else if (!model) {
    model = menu.find((x) => x.engine === engine)?.model ?? (menu.length ? null : engine === assistant.engine ? assistant.model : engineModels(c, engine)[0]?.id ?? null)
    if (!model) throw new Error(menu.length ? `That runtime isn't on this role's list. Its combos: ${menu.map((x) => comboText(x, c)).join('; ')}` : `Name a model for ${engineLabel(c, engine)}`)
  }
  const combo = { engine: engine!, model: model! }
  if (menu.length && !menu.some((x) => sameCombo(x, combo))) {
    throw new Error(`${comboText(combo, c)} isn't on this role's list. Its combos: ${menu.map((x) => comboText(x, c)).join('; ')}`)
  }
  const problem = comboProblem(combo, c)
  if (problem) throw new Error(defaulted ? `The role's first combo can't run: ${problem}. Pick another of its combos` : problem)
  return { ...combo, defaulted }
}

// ---------- the run log ----------

export type Outcome = 'running' | 'done' | 'failed' | 'escalated' | 'stopped'
export const VERDICTS: readonly Outcome[] = ['done', 'failed', 'escalated']

/** One worker run: which combo did the job, who picked it and how it went. */
export interface Run {
  /** The worker's id. */
  id: string
  title: string
  role: string | null
  engine: string
  engineLabel: string
  model: string
  modelLabel: string
  startedAt: string
  endedAt: string | null
  outcome: Outcome
  pickedBy: string
  escalatedFrom: string | null
  escalatedTo: string | null
}

export const RUNS_KEPT = 2000

/** The outcome a worker's report sets: done and failed end a run; other states don't change it. */
export function outcomeOf(state: string): Outcome | null {
  return state === 'done' || state === 'failed' ? state : null
}

export interface ComboStats {
  role: string | null
  engine: string
  engineLabel: string
  model: string
  modelLabel: string
  runs: number
  done: number
  failed: number
  escalated: number
  stopped: number
  running: number
}

/** Totals per role and combo, most runs first. */
export function runStats(runs: readonly Run[]): ComboStats[] {
  const by = new Map<string, ComboStats>()
  for (const r of runs) {
    const k = JSON.stringify([r.role, r.engine, r.model])
    let s = by.get(k)
    if (!s) {
      s = { role: r.role, engine: r.engine, engineLabel: r.engineLabel, model: r.model, modelLabel: r.modelLabel, runs: 0, done: 0, failed: 0, escalated: 0, stopped: 0, running: 0 }
      by.set(k, s)
    }
    s.runs++
    s[r.outcome]++
  }
  return [...by.values()].sort((a, b) => b.runs - a.runs)
}

export interface RunFilter {
  role?: string
  engine?: string
  model?: string
  outcome?: string
}

export function matchesRun(r: Run, f: RunFilter): boolean {
  return (!f.role || r.role === f.role) && (!f.engine || r.engine === f.engine) && (!f.model || r.model === f.model) && (!f.outcome || r.outcome === f.outcome)
}

/**
 * Who picked a combo, as given (one short line), or the default. `fallback`: no combo was asked for, so it
 * came from the role's menu ('role default') or, with no menu, the Assistant's own ('assistant default').
 */
export function pickedByFrom(v: unknown, fallback: 'role default' | 'assistant default' | null): string {
  const given = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
  if (fallback) return given ? `${given} (${fallback})` : fallback
  return given || 'assistant'
}
