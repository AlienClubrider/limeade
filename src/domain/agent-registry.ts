// Agents the user adds by configuration (issue #20): one JSON definition per agent, run through ACP or an
// adapter plugin. This is what a definition may say, how it's checked (with errors that say how to fix
// them) and what an agent can do once it's known. Pure: no I/O.

import type { Mode } from './chat.ts'
import { mcpSelectionProblems } from './agent-mcp.ts'
import { sandboxSpecProblems, type AgentSandboxSpec } from './acp-sandbox.ts'
import { leanHookProblems, type LeanToolsHook } from './lean-runtimes.ts'
import { advertisedSteering, blockHash, steeringFor, steeringProblems, type HeldSteer, type SteeringProtocol, type SteeringResult, type SteeringState } from './steering.ts'

export const DEFINITION_KEYS = [
  'id', 'name', 'enabled', 'transport', 'command', 'args', 'adapter', 'options', 'cwd', 'env', 'models', 'modes',
  'instructions', 'sessionMeta', 'config', 'effortConfig', 'capabilities', 'mcpServers', 'sandbox', 'steering', 'leanTools',
] as const

/** Ids a definition can't take: the built-in agents and words the app already uses. */
export const RESERVED_IDS: readonly string[] = ['claude', 'codex', 'local', 'assistant', 'agent']

export const APP_MODES: readonly Mode[] = ['ask', 'acceptEdits', 'auto', 'plan']

export interface DefinedModel {
  id: string
  label?: string
  hint?: string
  /** Its context window in tokens, when the agent doesn't report one (the Playground's context bar). */
  window?: number
}

export interface AgentDefinition {
  id: string
  name: string
  enabled?: boolean
  transport: 'acp' | 'adapter'
  command?: string
  args?: string[]
  adapter?: string
  options?: Record<string, unknown>
  /** "chat" (the chat's folder) or a fixed folder. */
  cwd?: string
  /** Values are "${NAME}" references or harmless literals. */
  env?: Record<string, string>
  models?: DefinedModel[]
  /** Per app mode: the agent's mode id, or its mode plus session config options (approval, access…). */
  modes?: Partial<Record<Mode, string | ModeSettings>>
  instructions?: 'prompt' | 'session' | 'none'
  sessionMeta?: Record<string, unknown>
  config?: { configId: string; value: string }[]
  effortConfig?: string
  capabilities?: { images?: boolean; steering?: boolean }
  /** Ids of servers on Limeade's MCP list handed to the agent each turn (issue #23). Never their settings or keys. */
  mcpServers?: string[]
  /** What it needs inside an experiment run's OS sandbox (domain/acp-sandbox.ts); without it, no experiments. */
  sandbox?: AgentSandboxSpec
  /** How it takes messages mid-turn (issue #26, domain/steering.ts); on only once negotiated with the running agent. */
  steering?: SteeringProtocol
  /**
   * How it switches off the built-ins (and its own MCP servers) a role doesn't use (domain/lean-runtimes.ts).
   * Gemini CLI and OpenCode get Limeade's presets without it; with none, calls outside the role are refused.
   */
  leanTools?: LeanToolsHook
}

/** One app mode's complete settings on the agent: its ACP mode and the config options set with it. */
export interface ModeSettings {
  mode?: string
  /** configId -> value, set every turn in this mode. */
  config?: Record<string, string>
}

export interface Problem {
  /** Where in the definition: "env.GEMINI_API_KEY", "" for the whole file. */
  path: string
  message: string
  level: 'error' | 'warning'
}

export const CAPABILITY_NAMES = ['streaming', 'cancel', 'sessions', 'images', 'steering', 'modes', 'modelChoice', 'restartSafe'] as const
export type CapabilityName = (typeof CAPABILITY_NAMES)[number]

export interface Capability {
  /** null: not known yet (run the connection test). */
  supported: boolean | null
  source: 'discovered' | 'config' | 'plugin' | 'built-in' | 'unknown'
  note?: string
}
export type Capabilities = Record<CapabilityName, Capability>

/** What the hub learnt from the agent itself (ACP initialize and session/new). */
export interface Discovered {
  at: string
  /** ACP agentCapabilities, as the agent sent them. */
  agentCapabilities?: any
  agentInfo?: { name?: string; version?: string }
  /** The agent's own session modes. */
  modes?: string[]
  /** Models the agent reports, if any. */
  models?: { id: string; label: string }[]
  /** Whether a model can be picked, and how. */
  modelChoice?: 'config' | 'setModel' | null
  /** The model config option's id, when modelChoice is 'config'. */
  modelConfigId?: string
  /** The session config options it offers (approval, access…), with the values each takes. */
  configOptions?: ConfigOption[]
  /** The last steering negotiation (a turn's or the connection test's). */
  steering?: SteeringResult
  /** Messages its agent held when it stopped unexpectedly, until a later connection says whose they are. */
  steeringHeld?: HeldSteer[]
}

/** A session config option the agent offers (ACP configOptions). `values` null: it doesn't list them. */
export interface ConfigOption {
  id: string
  name: string
  category?: string
  values: string[] | null
}

const ID = /^[a-z][a-z0-9-]{0,31}$/
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/
const REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i

/** "${NAME}" -> "NAME"; null for a literal. */
export function envRef(value: string): string | null {
  return REF.exec(value)?.[1] ?? null
}

/** A literal that looks like a key or token. */
export function looksSecret(value: string): boolean {
  if (/^(sk-|sk_|ghp_|gho_|github_pat_|xox[abp]-|AIza|glpat-|hf_)/.test(value)) return true
  return value.length >= 24 && /[A-Za-z]/.test(value) && /\d/.test(value) && !/[\s/]/.test(value)
}

/** The closest known key, for "did you mean". */
function closest(word: string, words: readonly string[]): string | null {
  let best: string | null = null
  let bestD = Infinity
  for (const w of words) {
    const d = distance(word.toLowerCase(), w.toLowerCase())
    if (d < bestD) [best, bestD] = [w, d]
  }
  return bestD <= Math.max(2, Math.floor(word.length / 3)) ? best : null
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return row[b.length]!
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Checks a definition. `file` is its file name stem (the id must match it), when there's a file. Errors stop
 * it being used; warnings don't (a command not installed yet, a key not saved yet).
 */
export function checkDefinition(raw: unknown, o: { file?: string; commandFound?: (cmd: string) => boolean; envHas?: (name: string) => boolean } = {}): Problem[] {
  const out: Problem[] = []
  const err = (path: string, message: string) => out.push({ path, message, level: 'error' })
  const warn = (path: string, message: string) => out.push({ path, message, level: 'warning' })
  if (!isObj(raw)) {
    err('', 'a definition is a JSON object, like {"id": "gemini", "name": "Gemini CLI", "transport": "acp", "command": "gemini", "args": ["--acp"]}')
    return out
  }
  for (const k of Object.keys(raw)) {
    if ((DEFINITION_KEYS as readonly string[]).includes(k)) continue
    const near = closest(k, DEFINITION_KEYS)
    err(k, `unknown field '${k}'${near ? `: did you mean '${near}'?` : `. Known fields: ${DEFINITION_KEYS.join(', ')}`}`)
  }
  const { id, name, transport } = raw
  if (typeof id !== 'string' || !id) err('id', 'id is required: a short name like "gemini" (lowercase letters, digits and dashes)')
  else if (!ID.test(id)) err('id', `id '${id}' must be lowercase letters, digits and dashes, start with a letter, at most 32 characters`)
  else if (RESERVED_IDS.includes(id)) err('id', `id '${id}' is taken by Limeade itself: pick another, like "${id}-2"`)
  else if (o.file !== undefined && o.file !== id) err('id', `id '${id}' doesn't match the file name '${o.file}.json': rename one so they're the same`)
  if (typeof name !== 'string' || !name.trim()) err('name', 'name is required: what the picker shows, like "Gemini CLI"')
  else if (name.trim().length > 40) err('name', 'name is too long: at most 40 characters')
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') err('enabled', 'enabled is true or false')
  if (transport !== 'acp' && transport !== 'adapter') {
    err('transport', `transport must be "acp" (the agent speaks ACP on stdio) or "adapter" (through a plugin in agent-adapters/)${typeof transport === 'string' ? `, not "${transport}"` : ''}`)
  }
  if (transport === 'acp') {
    if (typeof raw.command !== 'string' || !raw.command.trim()) err('command', 'command is required for an ACP agent: the program to start, like "gemini" or "/usr/local/bin/gemini"')
    else if (o.commandFound && !o.commandFound(raw.command)) warn('command', `'${raw.command}' isn't installed or isn't on Limeade's PATH: install it, or give its full path`)
    if (raw.adapter !== undefined) err('adapter', 'adapter is only for transport "adapter": take it out, or set transport to "adapter"')
    if (raw.options !== undefined) err('options', 'options are only for transport "adapter" (they go to the plugin)')
  }
  if (transport === 'adapter') {
    if (typeof raw.adapter !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(raw.adapter)) {
      err('adapter', 'adapter is required for transport "adapter": the plugin\'s folder name under agent-adapters/, like "my-adapter"')
    }
    if (raw.command !== undefined) err('command', 'command is only for ACP agents: an adapter plugin starts its agent itself (put what it needs in options)')
    if (raw.args !== undefined) err('args', 'args are only for ACP agents (put what the plugin needs in options)')
    if (raw.options !== undefined && !isObj(raw.options)) err('options', 'options is an object, handed to the plugin as it is')
    if (isObj(raw.options)) secretsIn(raw.options, 'options', err)
  }
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string'))) err('args', 'args is a list of strings, like ["--acp"]')
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || (raw.cwd !== 'chat' && !raw.cwd.startsWith('/') && !raw.cwd.startsWith('~/'))) {
      err('cwd', 'cwd is "chat" (work in the chat\'s folder) or a folder starting with / or ~/')
    }
  }
  if (raw.env !== undefined) {
    if (!isObj(raw.env)) err('env', 'env is an object of NAME: value, like {"GEMINI_API_KEY": "${GEMINI_API_KEY}"}')
    else {
      for (const [k, v] of Object.entries(raw.env)) {
        const path = `env.${k}`
        if (!ENV_NAME.test(k)) err(path, `'${k}' isn't a variable name: capital letters, digits and _`)
        if (typeof v !== 'string') {
          err(path, 'the value is a string: "${NAME}" to take it from your keys or environment, or plain text')
          continue
        }
        const ref = envRef(v)
        if (ref) {
          if (o.envHas && !o.envHas(ref)) warn(path, `\${${ref}} isn't set: save it in Limeade's keys (Settings) or limeade.env, then test again`)
        } else if (v.includes('${')) {
          err(path, `write a reference as the whole value, "\${NAME}", not mixed with other text`)
        } else if (SECRET_NAME.test(k) || looksSecret(v)) {
          err(path, `don't put the key in the file. Save it in Limeade's keys (Settings) or limeade.env and write "\${${ENV_NAME.test(k) ? k : 'NAME'}}"`)
        }
      }
    }
  }
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) err('models', 'models is a list, like [{"id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro"}]')
    else {
      const seen = new Set<string>()
      raw.models.forEach((m, i) => {
        const path = `models.${i}`
        if (!isObj(m) || typeof m.id !== 'string' || !m.id || /\s/.test(m.id)) return err(path, 'each model needs an id without spaces, like {"id": "gemini-2.5-pro"}')
        if (seen.has(m.id)) err(`${path}.id`, `model '${m.id}' is listed twice`)
        seen.add(m.id)
        for (const k of Object.keys(m)) if (!['id', 'label', 'hint', 'window'].includes(k)) err(`${path}.${k}`, `unknown field '${k}': a model has id, label, hint and window`)
        if (m.window !== undefined && (!Number.isInteger(m.window) || (m.window as number) < 1024)) err(`${path}.window`, 'window is the context window in tokens, a whole number like 1048576')
        if (m.label !== undefined && typeof m.label !== 'string') err(`${path}.label`, 'label is text')
        if (m.hint !== undefined && typeof m.hint !== 'string') err(`${path}.hint`, 'hint is text')
      })
    }
  }
  if (raw.modes !== undefined) {
    if (!isObj(raw.modes)) err('modes', 'modes maps the app\'s modes to the agent\'s, like {"ask": "default", "acceptEdits": "autoEdit"}')
    else {
      for (const [k, v] of Object.entries(raw.modes)) {
        const path = `modes.${k}`
        if (!(APP_MODES as readonly string[]).includes(k)) err(path, `'${k}' isn't one of the app's modes: ${APP_MODES.join(', ')}`)
        else if (typeof v === 'string') {
          if (!v.trim()) err(path, 'the agent\'s mode id, as text')
        } else if (!isObj(v)) err(path, 'the agent\'s mode id as text, or {"mode": "…", "config": {"option": "value"}}')
        else {
          for (const key of Object.keys(v)) if (key !== 'mode' && key !== 'config') err(`${path}.${key}`, `unknown field '${key}': a mode has "mode" (the agent's mode id) and "config" (its session options)`)
          if (v.mode !== undefined && (typeof v.mode !== 'string' || !v.mode.trim())) err(`${path}.mode`, 'the agent\'s mode id, as text')
          if (v.config !== undefined) {
            if (!isObj(v.config)) err(`${path}.config`, 'config is an object of option: value, like {"approval": "manual"}')
            else for (const [c, val] of Object.entries(v.config)) {
              if (!c) err(`${path}.config`, 'an option id is empty')
              else if (typeof val !== 'string' || !val) err(`${path}.config.${c}`, 'the option\'s value, as text')
              else if (looksSecret(val) && SECRET_NAME.test(c)) err(`${path}.config.${c}`, 'don\'t put a key in the file')
            }
          }
          if (v.mode === undefined && v.config === undefined) err(path, 'give "mode", "config" or both, or leave this mode out')
        }
      }
      for (const p of modeConfigGaps(raw.modes as AgentDefinition['modes'], raw.config, raw.effortConfig)) err(p.path, p.message)
    }
  }
  if (raw.instructions !== undefined && !['prompt', 'session', 'none'].includes(raw.instructions as string)) {
    err('instructions', 'instructions is "prompt" (added to the first message), "session" (ACP systemPrompt) or "none"')
  }
  if (raw.sessionMeta !== undefined) {
    if (!isObj(raw.sessionMeta)) err('sessionMeta', 'sessionMeta is an object (sent as _meta when a session opens)')
    else secretsIn(raw.sessionMeta, 'sessionMeta', err)
  }
  if (raw.config !== undefined) {
    if (!Array.isArray(raw.config) || raw.config.some((c) => !isObj(c) || typeof c.configId !== 'string' || !c.configId || typeof c.value !== 'string')) {
      err('config', 'config is a list of {"configId": "…", "value": "…"}')
    }
  }
  if (raw.effortConfig !== undefined && (typeof raw.effortConfig !== 'string' || !raw.effortConfig)) err('effortConfig', 'effortConfig is the id of the agent\'s config option that takes low, medium or high')
  if (raw.capabilities !== undefined) {
    if (!isObj(raw.capabilities)) err('capabilities', 'capabilities is an object, like {"images": false}')
    else {
      for (const [k, v] of Object.entries(raw.capabilities)) {
        if (k !== 'images' && k !== 'steering') err(`capabilities.${k}`, `only "images" (turn off) and "steering" (turn on) can be set here; the rest is found from the agent`)
        else if (typeof v !== 'boolean') err(`capabilities.${k}`, 'true or false')
      }
    }
  }
  if (raw.steering !== undefined) {
    if (transport === 'adapter') err('steering', 'steering is only for ACP agents: a plugin handles messages mid-turn itself (through onSteerable)')
    else for (const p of steeringProblems(raw.steering, (obj, path) => secretsIn(obj, path, err))) err(p.path, p.message)
    if (isObj(raw.capabilities) && raw.capabilities.steering !== undefined) warn('capabilities.steering', 'the steering block decides: take capabilities.steering out')
  }
  if (raw.mcpServers !== undefined) for (const [path, message] of mcpSelectionProblems(raw.mcpServers, transport)) err(path, message)
  if (raw.sandbox !== undefined) {
    if (transport === 'adapter') err('sandbox', 'sandbox is only for ACP agents: a plugin runs inside Limeade, which the OS sandbox can\'t fence in')
    else for (const [path, message] of sandboxSpecProblems(raw.sandbox)) err(path, message)
  }
  if (raw.leanTools !== undefined) {
    if (transport === 'adapter') err('leanTools', 'leanTools is only for ACP agents: a plugin gets the role\'s tools as req.toolSet and trims itself')
    else for (const p of leanHookProblems(raw.leanTools)) err(p.path, p.message)
  }
  return out
}

/** Secret-looking strings anywhere in a free-form object (plugin options, session _meta). */
function secretsIn(obj: unknown, path: string, err: (path: string, message: string) => void): void {
  if (typeof obj === 'string') {
    if (looksSecret(obj)) err(path, `this looks like a key: don't put it in the file. Save it in Limeade's keys and pass it through env as "\${NAME}"`)
  } else if (Array.isArray(obj)) obj.forEach((v, i) => secretsIn(v, `${path}.${i}`, err))
  else if (isObj(obj)) for (const [k, v] of Object.entries(obj)) {
    if (SECRET_NAME.test(k) && typeof v === 'string' && v && !envRef(v)) err(`${path}.${k}`, `don't put a key in the file: pass it through env as "\${NAME}" instead`)
    else secretsIn(v, `${path}.${k}`, err)
  }
}

export const hasErrors = (problems: readonly Problem[]) => problems.some((p) => p.level === 'error')

/** The models a definition offers: its own list, or the agent's default. */
export function definedModels(def: Pick<AgentDefinition, 'models'>): { id: string; label: string; hint: string; window?: number }[] {
  if (!def.models?.length) return [{ id: 'default', label: 'Default model', hint: "The agent's own choice" }]
  return def.models.map((m) => ({ id: m.id, label: m.label || m.id, hint: m.hint ?? '', ...(m.window ? { window: m.window } : {}) }))
}

/** "agent:gemini:pro" -> { agent: "gemini", model: "pro" }. */
export function registryModel(id: string): { agent: string; model: string } | null {
  const m = /^agent:([a-z][a-z0-9-]{0,31}):(\S+)$/.exec(id)
  return m ? { agent: m[1]!, model: m[2]! } : null
}

export const registryModelId = (agent: string, model: string) => `agent:${agent}:${model}`

/** A mode entry as settings: a plain string is the mode id alone (the original form). */
export function modeEntry(def: Pick<AgentDefinition, 'modes'>, mode: Mode): ModeSettings | null {
  const v = def.modes?.[mode]
  if (v === undefined || v === null) return null
  return typeof v === 'string' ? { mode: v } : v
}

/** Which agent mode a chat's mode runs in; null when the definition doesn't say. */
export function modeFor(def: Pick<AgentDefinition, 'modes'>, mode: Mode): string | null {
  return modeEntry(def, mode)?.mode ?? null
}

/** Every option any mode sets: each mode must set them all, so one mode's value never carries into another. */
export function modeConfigIds(modes: AgentDefinition['modes']): string[] {
  const ids = new Set<string>()
  for (const v of Object.values(modes ?? {})) if (isObj(v) && isObj(v.config)) for (const k of Object.keys(v.config)) ids.add(k)
  return [...ids]
}

/**
 * Where per-mode options leave a gap another mode could leak through: a mode that leaves out an option
 * another mode sets, or an option also set for every mode (top-level config) or by the effort chip.
 */
function modeConfigGaps(modes: AgentDefinition['modes'], config: unknown, effortConfig: unknown): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = []
  const ids = modeConfigIds(modes)
  if (!ids.length) return out
  for (const [k, v] of Object.entries(modes ?? {})) {
    if (!(APP_MODES as readonly string[]).includes(k)) continue
    const has = isObj(v) && isObj(v.config) ? Object.keys(v.config) : []
    const missing = ids.filter((id) => !has.includes(id))
    if (missing.length) {
      const by = ids.filter((id) => missing.includes(id)).map((id) => `'${id}'`).join(', ')
      out.push({ path: `modes.${k}`, message: `${MODE_WORDS[k as Mode]} doesn't set ${by}, which another mode sets: give it its own value (${typeof v === 'string' ? `{"mode": "${v}", "config": {…}}` : '"config": {…}'}) so a broader one can't carry over from another mode` })
    }
  }
  const global = Array.isArray(config) ? config.filter(isObj).map((c) => c.configId) : []
  for (const id of ids) {
    if (global.includes(id)) out.push({ path: 'config', message: `'${id}' is set per mode and in config: keep it in the modes only` })
    if (effortConfig === id) out.push({ path: 'effortConfig', message: `'${id}' is set per mode and by the effort chip: pick one` })
  }
  return out
}

const MODE_WORDS: Record<Mode, string> = { ask: 'Ask', acceptEdits: 'Accept edits', auto: 'Auto', plan: 'Plan' }

/**
 * The mode to ask the agent for, or why the turn can't run. With no modes of its own the agent runs on its own
 * approval rules; with modes, only the one the definition maps (never a broader one picked for it).
 */
export function pickMode(def: Pick<AgentDefinition, 'modes' | 'name'>, mode: Mode, agentModes: readonly string[] | undefined): { modeId: string | null } | { error: string } {
  const mapped = modeFor(def, mode)
  if (!agentModes?.length) return { modeId: mapped }
  if (mapped && agentModes.includes(mapped)) return { modeId: mapped }
  const theirs = agentModes.join(', ')
  if (mapped) return { error: `${def.name} has no mode '${mapped}' (set for ${MODE_WORDS[mode]}): its modes are ${theirs}. Fix modes.${mode} in its definition` }
  return { error: `${def.name} has no mode set for ${MODE_WORDS[mode]}: add modes.${mode} to its definition (its modes: ${theirs}), or pick another mode` }
}

/**
 * The session options a chat's mode sets (all of them: every option any mode sets), or why it can't run in
 * that mode. Checked again against what the agent offers when the session opens (configProblem).
 */
export function modeConfig(def: Pick<AgentDefinition, 'modes' | 'name'>, mode: Mode): { config: { configId: string; value: string }[] } | { error: string } {
  const ids = modeConfigIds(def.modes)
  const set = modeEntry(def, mode)?.config ?? {}
  const missing = ids.filter((id) => !(id in set))
  if (missing.length) {
    return { error: `${def.name} has no ${missing.map((m) => `'${m}'`).join(', ')} set for ${MODE_WORDS[mode]}, which another mode sets: add it to modes.${mode}.config in its definition, or pick another mode` }
  }
  return { config: Object.entries(set).map(([configId, value]) => ({ configId, value })) }
}

/**
 * Why the agent can't take a mode's options (an option it doesn't offer, a value it doesn't list), in words
 * that say how to fix it; null when it can. Options it doesn't list values for are left to the agent to refuse.
 */
export function configProblem(name: string, mode: string, wanted: readonly { configId: string; value: string }[], offered: readonly ConfigOption[]): string | null {
  const words = MODE_WORDS[mode as Mode] ?? mode
  for (const w of wanted) {
    const o = offered.find((x) => x.id === w.configId)
    if (!o) return `${name} has no setting '${w.configId}' (set for ${words}): its settings are ${offered.map((x) => x.id).join(', ') || 'none'}. Fix modes.${mode}.config in its definition`
    if (o.values && !o.values.includes(w.value)) return `${name}'s '${w.configId}' can't be '${w.value}' (set for ${words}): it takes ${o.values.join(', ')}. Fix modes.${mode}.config in its definition`
  }
  return null
}

/** What an ACP agent can do: found from the agent, turned off (or steering on) by its definition. */
export function acpCapabilities(def: AgentDefinition, d: Discovered | null): Capabilities {
  const found = (supported: boolean, note?: string): Capability => ({ supported, source: 'discovered', ...(note ? { note } : {}) })
  const unknown: Capability = { supported: null, source: 'unknown', note: 'Run the connection test to find out' }
  const caps = d?.agentCapabilities ?? null
  const sessions = !d ? unknown
    : caps?.sessionCapabilities?.resume ? found(true, 'Resumes its sessions')
    : caps?.loadSession ? found(true, 'Loads its sessions')
    : found(false, "Doesn't keep sessions: each turn is told the recent conversation instead")
  const imageFound = !!caps?.promptCapabilities?.image
  const images: Capability = def.capabilities?.images === false ? { supported: false, source: 'config', note: 'Turned off in its definition: photos go by file path' }
    : !d ? unknown : found(imageFound, imageFound ? undefined : 'Photos go by file path')
  const modes: Capability = !d ? unknown
    : d.modes?.length ? found(true, `Its modes: ${d.modes.join(', ')}`)
    : found(false, 'No modes: it follows its own approval rules whatever the mode chip says')
  const modelChoice: Capability = !def.models?.length ? { supported: false, source: 'config', note: 'Runs on its default model' }
    : !d ? unknown : found(!!d.modelChoice, d.modelChoice ? undefined : "It doesn't say how to pick a model: only its default works")
  return {
    streaming: { supported: true, source: 'built-in' },
    cancel: { supported: true, source: 'built-in' },
    restartSafe: { supported: true, source: 'built-in', note: 'A turn keeps running through a Limeade restart' },
    sessions,
    images,
    steering: steeringCapability(def, d),
    modes,
    modelChoice,
  }
}

export interface SteeringStatus {
  state: SteeringState
  method?: string
  detail?: string
  at?: string
  /** How many messages its agent held when it stopped unexpectedly, not yet checked. */
  held?: number
}

/**
 * Steering as diagnostics show it: off (none set up; `detail` names an extension the agent advertises),
 * invalid (a block that fails its checks), configured (not negotiated yet), negotiated, unsupported or failed.
 */
export function steeringStatus(def: AgentDefinition, d: Discovered | null): SteeringStatus {
  const p = def.transport === 'acp' ? steeringFor(def) : null
  const held = d?.steeringHeld?.length ? { held: d.steeringHeld.length } : {}
  if (!p) {
    const seen = def.transport === 'acp' ? advertisedSteering(d?.agentCapabilities) : null
    return { state: 'off', ...(seen ? { detail: `it advertises '${seen}': describe it in a steering block` } : {}), ...held }
  }
  const r = d?.steering
  if (!r || r.hash !== blockHash(p)) return { state: 'configured', method: p.request.method, ...held }
  return { state: r.state, method: p.request.method, ...(r.detail ? { detail: r.detail } : {}), at: r.at, ...held }
}

/** Steering for a definition with errors: invalid when its steering block is what fails (null otherwise). */
export function invalidSteering(raw: unknown, problems: readonly Problem[]): SteeringStatus | null {
  if (!isObj(raw) || raw.steering === undefined) return null
  const p = problems.find((x) => x.level === 'error' && (x.path === 'steering' || x.path.startsWith('steering.')))
  return p ? { state: 'invalid', detail: `${p.path}: ${p.message}` } : null
}

function steeringCapability(def: AgentDefinition, d: Discovered | null): Capability {
  const s = steeringStatus(def, d)
  const later = 'Messages sent mid-turn wait for the next turn'
  const held = s.held ? ` · ${s.held} message${s.held > 1 ? 's' : ''} held by the agent when it stopped unexpectedly: checked on that chat's next turn` : ''
  const c = ((): Capability => {
    switch (s.state) {
      case 'off': return { supported: false, source: 'config', note: s.detail ? `${later}; ${s.detail}` : later }
      case 'invalid': return { supported: false, source: 'config', note: `Set up, but the block can't be used: ${s.detail ?? 'see its problems'}. ${later}` }
      case 'configured': return { supported: null, source: 'config', note: `Set up (${s.method}); not negotiated yet: run the connection test` }
      case 'negotiated': return { supported: true, source: 'discovered', note: `Negotiated (${s.method})` }
      case 'unsupported': return { supported: false, source: 'discovered', note: `Set up, but the agent doesn't offer it: ${s.detail ?? 'no reason given'}. ${later}` }
      case 'failed': return { supported: false, source: 'discovered', note: `Set up, but negotiation failed: ${s.detail ?? 'no reason given'}. ${later}` }
    }
  })()
  return held ? { ...c, note: `${c.note}${held}` } : c
}

/** What a plugin says it can do; left out is unknown. */
export function pluginCapabilities(declared: Partial<Record<CapabilityName, boolean>> | undefined, def: AgentDefinition): Capabilities {
  const out = {} as Capabilities
  for (const n of CAPABILITY_NAMES) {
    const v = n === 'sessions' ? (declared?.sessions ?? null) : (declared?.[n] ?? null)
    out[n] = v === null ? { supported: null, source: 'unknown', note: "The plugin doesn't say" } : { supported: v, source: 'plugin' }
  }
  if (!def.models?.length) out.modelChoice = { supported: false, source: 'config', note: 'Runs on its default model' }
  return out
}

/** A built-in agent's capabilities (Claude Code, Codex). */
export function builtInCapabilities(): Capabilities {
  const yes: Capability = { supported: true, source: 'built-in' }
  return { streaming: yes, cancel: yes, sessions: yes, images: yes, steering: yes, modes: yes, modelChoice: yes, restartSafe: yes }
}

/** The recent conversation, for an agent that doesn't keep sessions. */
export function withHistory(history: readonly { role: string; text: string }[], prompt: string, name: string, max = 20, each = 2000): string {
  const said = history.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim()).slice(-max)
    .map((m) => `${m.role === 'user' ? 'User' : name}: ${m.text.length > each ? `${m.text.slice(0, each)}…` : m.text}`)
  if (!said.length) return prompt
  return ['(The conversation so far:)', ...said, '(The new message:)', prompt].join('\n\n')
}
