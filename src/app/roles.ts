// Roles and their engine+model menus, and the run log of which combo did which job.
//
// Menus live in Limeade's own state (roles.json, keyed by role id), not in the role's files: one role is a
// Claude Code markdown file and a Codex toml (and added agents read either), so one engine-neutral list keeps
// them from drifting apart, and the agents never see a key they don't know. Runs stay in runs.json on this
// computer; nothing is sent anywhere.

import { EventEmitter } from 'node:events'
import {
  catalogFrom, chooseCombo, comboProblem, engineLabel, engineViews, matchesRun, modelLabel, outcomeOf, parseCombos, runStats, RUNS_KEPT, VERDICTS,
  type Catalog, type Choice, type Combo, type ComboStats, type EngineView, type Outcome, type Run, type RunFilter,
} from '../domain/roles.ts'
import type { ModelGroup } from '../domain/models.ts'
import { HubError } from './conversations.ts'

interface Doc<T> {
  read(): T | null
  write(v: T): void
}

export interface RoleInfo {
  id: string
  name: string
  description: string
  has: 'claude' | 'codex' | 'both'
}

export interface ComboView extends Combo {
  engineLabel: string
  modelLabel: string
  available: boolean
  problem: string | null
}

export interface RoleView extends RoleInfo {
  combos: ComboView[]
}

interface Deps {
  /** The model list (/models): its groups and engines. */
  models: () => Promise<{ groups: ModelGroup[]; agents: Record<string, { installed: boolean; signedIn: boolean; name?: string }> }>
  /** The roles there are (the Agents page's list). */
  roles: () => Promise<RoleInfo[]>
  menus: Doc<{ roles: Record<string, { combos: Combo[] }> }>
  runs: Doc<{ runs: Run[] }>
  now?: () => Date
}

/** Emits 'roles' when a menu changes (from the app or the Assistant's tools). */
export class Roles extends EventEmitter {
  private d: Deps
  constructor(d: Deps) {
    super()
    this.d = d
  }

  async catalog(): Promise<Catalog> {
    const m = await this.d.models()
    return catalogFrom(m.groups, m.agents)
  }

  async engines(): Promise<EngineView[]> {
    return engineViews(await this.catalog())
  }

  /** A role's menu, as saved (empty when it has none). */
  menu(id: string): Combo[] {
    return this.d.menus.read()?.roles[id]?.combos ?? []
  }

  private view(r: RoleInfo, c: Catalog): RoleView {
    return {
      ...r,
      combos: this.menu(r.id).map((x) => {
        const problem = comboProblem(x, c)
        return { ...x, engineLabel: engineLabel(c, x.engine), modelLabel: modelLabel(c, x.model), available: !problem, problem }
      }),
    }
  }

  async list(): Promise<RoleView[]> {
    const [roles, c] = await Promise.all([this.d.roles(), this.catalog()])
    return roles.map((r) => this.view(r, c))
  }

  async get(id: string): Promise<RoleView> {
    const r = (await this.d.roles()).find((x) => x.id === id)
    if (!r) throw new HubError(404, `There's no role '${id}' (see the Agents page)`)
    return this.view(r, await this.catalog())
  }

  async setCombos(id: string, combos: unknown): Promise<RoleView> {
    await this.get(id)
    let parsed: Combo[]
    try {
      parsed = parseCombos(combos, await this.catalog())
    } catch (err) {
      throw new HubError(400, (err as Error).message)
    }
    const all = { ...(this.d.menus.read()?.roles ?? {}) }
    if (parsed.length) all[id] = { combos: parsed }
    else delete all[id]
    this.d.menus.write({ roles: all })
    this.emit('roles', {})
    return this.get(id)
  }

  /** The combo a new worker of this role starts on (see chooseCombo); a 400 with the reason when it can't. */
  async choose(role: string | null, ask: { engine?: string; model?: string }, assistant: { engine: string; model: string }): Promise<Choice> {
    try {
      return chooseCombo(role ? this.menu(role) : [], ask, await this.catalog(), assistant)
    } catch (err) {
      throw new HubError(400, (err as Error).message)
    }
  }

  /**
   * A shipped role's starting menu, only when it has none yet (one the user set or cleared is theirs). The
   * combos this computer can run now go first, so the default works on an install with only one runtime.
   */
  async seedCombos(id: string, combos: readonly Combo[]): Promise<boolean> {
    if (!combos.length || this.d.menus.read()?.roles[id]) return false
    const c = await this.catalog().catch(() => null)
    const ok = (x: Combo) => !c || !comboProblem(x, c)
    const menu = [...combos.filter(ok), ...combos.filter((x) => !ok(x))].map((x) => ({ ...x }))
    this.d.menus.write({ roles: { ...(this.d.menus.read()?.roles ?? {}), [id]: { combos: menu } } })
    this.emit('roles', {})
    return true
  }

  // ---------- the run log ----------

  private allRuns(): Run[] {
    return this.d.runs.read()?.runs ?? []
  }

  private saveRuns(runs: Run[]) {
    this.d.runs.write({ runs: runs.slice(-RUNS_KEPT) })
  }

  private change(id: string, f: (r: Run) => Run): Run | null {
    const runs = this.allRuns()
    const i = runs.findIndex((r) => r.id === id)
    if (i < 0) return null
    runs[i] = f(runs[i]!)
    this.saveRuns(runs)
    return runs[i]!
  }

  private now() {
    return (this.d.now?.() ?? new Date()).toISOString()
  }

  /** A worker started on a combo. */
  async started(o: { id: string; title: string; role: string | null; engine: string; model: string; pickedBy: string; escalatedFrom?: string | null }): Promise<Run> {
    const c = await this.catalog().catch((): Catalog => ({ engines: [], models: [] }))
    const run: Run = {
      id: o.id, title: o.title, role: o.role, engine: o.engine, engineLabel: engineLabel(c, o.engine), model: o.model, modelLabel: modelLabel(c, o.model),
      startedAt: this.now(), endedAt: null, outcome: 'running', pickedBy: o.pickedBy, escalatedFrom: o.escalatedFrom ?? null, escalatedTo: null,
    }
    this.saveRuns([...this.allRuns().filter((r) => r.id !== o.id), run])
    return run
  }

  /** A worker reported (fleet status): done or failed ends its run; the latest report wins. */
  reported(id: string, state: string): void {
    const outcome = outcomeOf(state)
    if (!outcome) return
    const r = this.allRuns().find((x) => x.id === id)
    if (!r || r.outcome === 'escalated' || r.outcome === outcome) return
    this.change(id, (x) => ({ ...x, outcome, endedAt: this.now() }))
  }

  /** A worker was stopped: a run still going ends as stopped. */
  stopped(id: string): void {
    this.change(id, (x) => (x.outcome === 'running' ? { ...x, outcome: 'stopped', endedAt: this.now() } : x))
  }

  /** Re-run on a bigger combo: the old run is escalated, pointing at the new one. */
  escalated(id: string, to: string): void {
    this.change(id, (x) => ({ ...x, outcome: 'escalated', endedAt: x.endedAt ?? this.now(), escalatedTo: to }))
  }

  /** The Assistant's verdict on a run (e.g. its result failed the check). */
  verdict(id: string, outcome: unknown): Run {
    if (!VERDICTS.includes(outcome as Outcome)) throw new HubError(400, `outcome must be one of: ${VERDICTS.join(', ')}`)
    const r = this.change(id, (x) => ({ ...x, outcome: outcome as Outcome, endedAt: x.endedAt ?? this.now() }))
    if (!r) throw new HubError(404, `There's no run '${id}'`)
    return r
  }

  run(id: string): Run | null {
    return this.allRuns().find((r) => r.id === id) ?? null
  }

  runs(f: RunFilter & { limit?: number } = {}): { runs: Run[]; stats: ComboStats[] } {
    const these = this.allRuns().filter((r) => matchesRun(r, f))
    const limit = Math.min(500, Math.max(1, Math.floor(Number(f.limit) || 50)))
    return { runs: these.slice(-limit).reverse(), stats: runStats(these) }
  }
}
