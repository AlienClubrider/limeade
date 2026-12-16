// The router's classifier on any runtime: the pick in force (ROUTER_MODEL, Settings or the default), one
// classify call on it, and what Settings shows (the pick, where it came from, and why the last call failed).
// Claude's own models go through Claude Code's one-shot; local models straight to the model; every other
// runtime (Codex, an added ACP agent) runs one read-only turn with no tools, history or session.

import { mkdirSync } from 'node:fs'
import { comboProblem, engineLabel, modelLabel, unknownCombo, type Catalog } from '../domain/roles.ts'
import { parseModelId, turnEngine, type AgentId, type TurnEngineKey } from '../domain/models.ts'
import { failureLine, readSaved, routerPick, type RouterPick, type RouterSource } from '../domain/router-model.ts'
import type { KeyValue, OneShot, TurnEngine } from '../ports.ts'

export const SAVED_KEY = 'routerModel'

interface Deps {
  /** ROUTER_MODEL, when set. */
  env?: string
  settings: KeyValue
  assistant: () => { agent?: AgentId; model: string }
  catalog: () => Promise<Catalog>
  claude: OneShot
  local: OneShot
  /** The turn engine for a key (built-in or an added agent's). */
  engine: (key: TurnEngineKey) => Promise<TurnEngine | undefined>
  /** An empty folder the turns run in. */
  folder: string
  timeoutMs?: number
  now?: () => number
}

export interface RouterView {
  engine: string | null
  model: string | null
  engineLabel: string | null
  modelLabel: string | null
  source: RouterSource
  /** Why it can't run now (or the last call failed), in one plain line; null when fine. */
  problem: string | null
  /** The last call's time to answer, ms. */
  lastMs: number | null
}

export class RouterModel {
  private d: Deps
  private last: { ok: boolean; ms: number; error?: string; at: number } | null = null
  private cached: { at: number; catalog: Promise<Catalog | null> } | null = null
  constructor(d: Deps) {
    this.d = d
  }

  private catalog(): Promise<Catalog | null> {
    const now = (this.d.now ?? Date.now)()
    if (!this.cached || now - this.cached.at > 60_000) this.cached = { at: now, catalog: this.d.catalog().catch(() => null) }
    return this.cached.catalog
  }

  async pick(): Promise<{ pick: RouterPick | null; source: RouterSource }> {
    const env = this.d.env?.trim()
    const saved = this.d.settings.get()[SAVED_KEY]
    const assistant = this.d.assistant()
    // The default for an added runtime reads its model list; the rest need none.
    const needsCatalog = !env && !readSaved(saved) && !['claude', 'codex'].includes(assistant.agent ?? 'claude') && !assistant.model.startsWith('local:')
    return routerPick({ env, saved, assistant, catalog: needsCatalog ? await this.catalog() : null })
  }

  /** One classify call on the pick in force. Throws when it can't run or fails; Settings shows why. */
  async classify(system: string, prompt: string): Promise<string> {
    const started = (this.d.now ?? Date.now)()
    try {
      const out = await this.run(system, prompt)
      this.last = { ok: true, ms: (this.d.now ?? Date.now)() - started, at: started }
      return out
    } catch (err) {
      this.last = { ok: false, ms: (this.d.now ?? Date.now)() - started, error: failureLine(err), at: started }
      throw err
    }
  }

  private async run(system: string, prompt: string): Promise<string> {
    const { pick, source } = await this.pick()
    if (!pick) throw new Error(source === 'env' ? `ROUTER_MODEL "${this.d.env}" isn't a model` : 'No router model')
    const parsed = parseModelId(pick.model)
    if (!parsed) throw new Error(`There's no model '${pick.model}'`)
    if (parsed.engine === 'local') return this.d.local.complete({ model: parsed.name, effort: 'low', system: `/no_think ${system}`, prompt, json: true })
    if (parsed.engine === 'claude' && pick.engine === 'claude') return this.d.claude.complete({ model: parsed.name, effort: 'low', system, prompt })
    const key = turnEngine(pick.engine, parsed)
    const engine = key ? await this.d.engine(key) : undefined
    if (!key || !engine) throw new Error(`${pick.engine} can't run ${pick.model} here`)
    mkdirSync(this.d.folder, { recursive: true, mode: 0o700 })
    const signal = AbortSignal.timeout(this.d.timeoutMs ?? 90_000)
    const turn = (mode: 'plan' | 'ask') => engine.run({
      prompt, history: [], model: parsed.name, effort: 'low', mode, sessionId: null, cwd: this.d.folder,
      appendSystemPrompt: system, lean: { mcpServers: [] }, signal, onEvent: () => {},
    })
    // Read-only: Plan, or Ask on an added runtime whose definition maps no Plan mode.
    let r = await turn('plan')
    if (r.error && /has no mode set for Plan/.test(r.error)) r = await turn('ask')
    if (r.error) throw new Error(r.error)
    return r.text
  }

  async view(): Promise<RouterView> {
    const { pick, source } = await this.pick()
    const c = await this.catalog()
    const cant = pick && c ? comboProblem(pick, c) : null
    const problem = !pick ? `ROUTER_MODEL "${this.d.env}" isn't a model, so the Assistant answers everything`
      : cant ? `${cant}, so the Assistant answers everything`
      : this.last && !this.last.ok ? `Last routing failed (${this.last.error}), so the Assistant answered`
      : null
    return {
      engine: pick?.engine ?? null,
      model: pick?.model ?? null,
      engineLabel: pick ? (c ? engineLabel(c, pick.engine) : pick.engine) : null,
      modelLabel: pick ? (c ? modelLabel(c, pick.model) : pick.model) : null,
      source,
      problem,
      lastMs: this.last?.ok ? this.last.ms : null,
    }
  }

  /** Saves a pick (null: back to the default). Throws a sentence when the runtime can't run that model. */
  async set(v: unknown): Promise<RouterView> {
    if (v === null) {
      await this.d.settings.set(SAVED_KEY, '')
    } else {
      const x = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
      if (typeof x.engine !== 'string' || typeof x.model !== 'string') throw new Error('router must be {engine, model} or null')
      const pick = { engine: x.engine, model: x.model }
      const c = await this.d.catalog()
      const bad = unknownCombo(pick, c)
      if (bad) throw new Error(bad)
      await this.d.settings.set(SAVED_KEY, JSON.stringify(pick))
    }
    this.last = null
    this.cached = null
    return this.view()
  }
}
