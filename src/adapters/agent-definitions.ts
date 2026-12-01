// Registry agents on disk: one definition per file in <config>/agents/<id>.json, what each agent said about
// itself in <state>/agent-registry/<id>.json, and adapter plugins in <config>/agent-adapters/<name>/.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentDefinition, Discovered } from '../domain/agent-registry.ts'
import type { TurnEngine } from '../ports.ts'

export interface DefinitionFile {
  /** The file name without .json. */
  stem: string
  file: string
  /** The parsed JSON, or null when it isn't JSON. */
  raw: unknown
  parseError?: string
  mtimeMs: number
}

export class AgentDefinitionFiles {
  readonly dir: string
  private trash: { put(path: string, label: string): Promise<void> }
  constructor(o: { dir: string; trash: { put(path: string, label: string): Promise<void> } }) {
    this.dir = o.dir
    this.trash = o.trash
  }

  list(): DefinitionFile[] {
    let names: string[] = []
    try {
      names = readdirSync(this.dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort()
    } catch {
      return []
    }
    const out: DefinitionFile[] = []
    for (const n of names) {
      const file = join(this.dir, n)
      let text: string
      let mtimeMs = 0
      try {
        mtimeMs = statSync(file).mtimeMs
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      try {
        out.push({ stem: n.slice(0, -5), file, raw: JSON.parse(text), mtimeMs })
      } catch (err) {
        out.push({ stem: n.slice(0, -5), file, raw: null, parseError: `not valid JSON: ${(err as Error).message}`, mtimeMs })
      }
    }
    return out
  }

  has(id: string): boolean {
    return existsSync(join(this.dir, `${id}.json`))
  }

  /** Writes a definition whole (never half a file for a hub reading it at the same moment). */
  write(def: AgentDefinition): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = join(this.dir, `${def.id}.json`)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(def, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, file)
  }

  /** Into Limeade's bin, so a removal can be undone by hand. */
  async remove(id: string): Promise<void> {
    await this.trash.put(join(this.dir, `${id}.json`), `agent-${id}.json`)
  }
}

/** What each registry agent said about itself, kept between restarts. */
export class DiscoveryFiles {
  private dir: string
  private cache = new Map<string, Discovered | null>()
  constructor(dir: string) {
    this.dir = dir
  }

  get(id: string): Discovered | null {
    if (!this.cache.has(id)) {
      let d: Discovered | null = null
      try {
        d = JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8'))
      } catch {}
      this.cache.set(id, d)
    }
    return this.cache.get(id) ?? null
  }

  set(id: string, d: Discovered): void {
    this.cache.set(id, d)
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(this.dir, `${id}.json`), JSON.stringify(d, null, 2), { mode: 0o600 })
    } catch {}
  }
}

/** The plugin contract (schema.md §4). */
export interface AgentAdapterPlugin {
  apiVersion: 1
  name?: string
  capabilities?: Record<string, boolean>
  models?(def: AgentDefinition): Promise<{ id: string; label?: string; hint?: string }[]>
  create(def: AgentDefinition, ctx: AdapterContext): TurnEngine | Promise<TurnEngine>
  test?(def: AgentDefinition, ctx: AdapterContext): Promise<{ ok: boolean; detail?: string }>
}

export interface AdapterContext {
  env: Record<string, string>
  dir: string
  turnTimeoutMs: number
  log(line: string): void
}

export interface LoadedPlugin {
  name: string
  file: string
  plugin?: AgentAdapterPlugin
  error?: string
}

/** Adapter plugins: <config>/agent-adapters/<name>/index.mjs (or index.js), loaded when an agent names one. */
export class AgentPlugins {
  readonly dir: string
  private loaded = new Map<string, { mtimeMs: number; p: Promise<LoadedPlugin> }>()
  constructor(dir: string) {
    this.dir = dir
  }

  /** The plugin folders there are. */
  names(): string[] {
    try {
      return readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort()
    } catch {
      return []
    }
  }

  fileOf(name: string): string | null {
    for (const f of ['index.mjs', 'index.js']) {
      const p = join(this.dir, name, f)
      if (existsSync(p)) return p
    }
    return null
  }

  /** Loads a plugin (again when its file changed). Never throws: a broken plugin comes back with its error. */
  load(name: string): Promise<LoadedPlugin> {
    const file = this.fileOf(name)
    if (!file) {
      return Promise.resolve({ name, file: join(this.dir, name, 'index.mjs'), error: `there's no plugin '${name}': put its index.mjs in ${join(this.dir, name)}` })
    }
    let mtimeMs = 0
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {}
    const had = this.loaded.get(name)
    if (had && had.mtimeMs === mtimeMs) return had.p
    const p = (async (): Promise<LoadedPlugin> => {
      try {
        const mod = await import(`${pathToFileURL(file).href}?v=${mtimeMs}`)
        const plugin = mod.default as AgentAdapterPlugin
        if (!plugin || typeof plugin !== 'object') return { name, file, error: 'it has no default export: export default { apiVersion: 1, create(def, ctx) { … } }' }
        if (plugin.apiVersion !== 1) return { name, file, error: `it's for plugin API ${String(plugin.apiVersion)}; this Limeade runs apiVersion 1` }
        if (typeof plugin.create !== 'function') return { name, file, error: 'it has no create(def, ctx) function' }
        return { name, file, plugin }
      } catch (err) {
        return { name, file, error: `it didn't load: ${(err as Error).message}` }
      }
    })()
    this.loaded.set(name, { mtimeMs, p })
    return p
  }
}
