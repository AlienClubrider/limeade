// The model list the app shows: Claude models on the user's subscription, Codex's on its OpenAI sign-in,
// then local models by machine. A chat runs on an agent (Claude Code or Codex); local models work in either.

/** 'agent': an agent added by configuration (agents/<id>.json), on its own models. */
export type Engine = 'claude' | 'local' | 'codex' | 'agent'

/** The agent a chat runs on. Chats made before Codex have none: Claude. */
export type Agent = 'claude' | 'codex'
export const AGENTS: readonly Agent[] = ['claude', 'codex']

export function isAgent(v: unknown): v is Agent {
  return typeof v === 'string' && (AGENTS as readonly string[]).includes(v)
}

/** A chat's agent: a built-in one, or the id of one added by configuration. */
export type AgentId = Agent | (string & {})

/** What runs a turn: Claude Code or Codex, on its own models or a local one; or a registry agent ("agent:<id>"). */
export type TurnEngineKey = 'claude' | 'local' | 'codex' | 'codexLocal' | `agent:${string}`

/**
 * Which engine runs a model for an agent; null when the agent can't run that model (Claude models in Codex).
 * A registry agent runs only its own models, and only it runs them.
 */
export function turnEngine(agent: AgentId, model: { engine: Engine; agent?: string }): TurnEngineKey | null {
  if (model.engine === 'agent') return model.agent === agent ? `agent:${agent}` : null
  if (!isAgent(agent)) return null
  if (model.engine === 'local') return agent === 'codex' ? 'codexLocal' : 'local'
  return model.engine === agent ? model.engine : null
}

/** Which agent's session a turn engine keeps. */
export function agentOfEngine(key: TurnEngineKey): AgentId {
  if (key.startsWith('agent:')) return key.slice('agent:'.length)
  return key === 'codex' || key === 'codexLocal' ? 'codex' : 'claude'
}

export interface ModelOption {
  /** "claude:opus", "codex:gpt-6.1-sol" or "local:<LiteLLM model name>". */
  id: string
  label: string
  hint: string
  /** Claude and Codex models take an effort level. */
  efforts: boolean
  /** A local model that can't call tools: it only chats (no files, commands or folder). */
  chatOnly?: boolean
  /** Its context window in tokens, when known from its definition. */
  window?: number
}

export interface ModelGroup {
  /** e.g. "Claude · your subscription", "GPU box". */
  title: string
  engine: Engine
  /** A registry agent's group: its id. */
  agent?: string
  online: boolean
  models: ModelOption[]
}

/** A Claude model the picker offers: `alias` is what the CLI's --model takes (an alias or a full id). */
export interface ClaudeModel {
  alias: string
  label: string
  hint: string
  /** Claude Code listed it itself, so its label is current (not the version an alias pointed at once). */
  listed?: true
}

/**
 * The fallback list, used until Claude Code says which models it has (and when it can't). Labels are the
 * versions the aliases pointed at when checked (2026-12-23). Full ids pin a version: chats and monitors that
 * saved one keep it, so the list keeps it too.
 */
export const CLAUDE_MODELS: readonly ClaudeModel[] = [
  { alias: 'opus', label: 'Opus 5.6', hint: 'Strong all-rounder, the default' },
  { alias: 'claude-fable-5-2', label: 'Fable 5.2', hint: 'Most capable: hardest problems, long multi-step work' },
  { alias: 'claude-fable-5', label: 'Fable 5', hint: 'Previous top model, deep reasoning' },
  { alias: 'sonnet', label: 'Sonnet 5.6', hint: 'Fast everyday work and coding' },
  { alias: 'haiku', label: 'Haiku 5.5', hint: 'Quickest and lightest, simple tasks' },
]

const pinned = (m: ClaudeModel) => /^claude-/.test(m.alias)
const family = (m: ClaudeModel) => m.label.split(' ')[0]

/**
 * The picker's Claude models from the ones Claude Code lists: its own, in its order, except that a model the
 * fallback pins by full id keeps that id (saved chats name it); then the fallback's other pinned models, each
 * after its family. Nothing listed: the fallback.
 */
export function mergeClaudeModels(listed: readonly ClaudeModel[] | null, fallback: readonly ClaudeModel[] = CLAUDE_MODELS): ClaudeModel[] {
  if (!listed?.length) return [...fallback]
  const out: ClaudeModel[] = listed.map((m) => {
    const pin = fallback.find((f) => pinned(f) && f.label === m.label)
    return { ...(pin ? { ...m, alias: pin.alias } : m), listed: true }
  })
  for (const f of fallback.filter(pinned)) {
    if (out.some((m) => m.alias === f.alias)) continue
    let at = -1
    out.forEach((m, i) => { if (family(m) === family(f)) at = i })
    out.splice(at < 0 ? out.length : at + 1, 0, f)
  }
  return out
}

let claudeList: readonly ClaudeModel[] = CLAUDE_MODELS

/** The Claude models the picker offers now: Claude Code's own once read (app/claude-models.ts), else the fallback. */
export function claudeModels(): readonly ClaudeModel[] {
  return claudeList
}

/** Takes the list Claude Code gave (null: it couldn't say, keep what there is). */
export function useClaudeModels(listed: readonly ClaudeModel[] | null): void {
  if (listed?.length) claudeList = mergeClaudeModels(listed)
}

/** A Claude model id the hub runs: on the list now, or on the fallback (so saved chats keep working). */
function knownClaude(name: string): boolean {
  return claudeList.some((c) => c.alias === name) || CLAUDE_MODELS.some((c) => c.alias === name)
}

/** Codex's models (ids as Codex 0.177 lists them), the default first. They need Codex signed in to OpenAI. */
export const CODEX_MODELS: readonly { id: string; label: string; hint: string }[] = [
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', hint: 'Fast, go-to model for coding and everyday work, the default' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', hint: 'Most capable, for complex coding and professional work' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', hint: 'Efficient, good at visual understanding and computer use' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', hint: 'Previous workhorse for coding and everyday work' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', hint: 'Previous frontier model for demanding work' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', hint: 'Fast and light, easier tasks' },
]

export const DEFAULT_ASSISTANT_MODEL = 'claude:opus'
export const DEFAULT_CODEX_MODEL = `codex:${CODEX_MODELS[0]!.id}`

export function parseModelId(id: string): { engine: Engine; name: string; agent?: string } | null {
  const reg = /^agent:([a-z][a-z0-9-]{0,31}):(\S+)$/.exec(id)
  if (reg) return { engine: 'agent', name: reg[2]!, agent: reg[1]! }
  const m = /^(claude|local|codex):(.+)$/.exec(id)
  if (!m) return null
  if (m[1] === 'claude' && !knownClaude(m[2]!)) return null
  if (m[1] === 'codex' && !CODEX_MODELS.some((c) => c.id === m[2])) return null
  return { engine: m[1] as Engine, name: m[2]! }
}

/** Whether an agent is there to pick, and whether its own models can run (signed in). */
export interface AgentStatus {
  installed: boolean
  signedIn: boolean
  /** From the agent's own CLI, when it's installed. */
  version?: string | null
  /** The command the hub runs. */
  path?: string | null
  /** Installed by Limeade (in its folder), so Limeade can update it. */
  managed?: boolean
  /** How it's signed in: 'subscription', 'console', 'api-key' or 'chatgpt'. */
  how?: string | null
  account?: string | null
}

/** Codex's own models: offline (shown, not pickable) until Codex is signed in. */
export function codexGroup(status: AgentStatus): ModelGroup {
  return {
    title: !status.signedIn ? 'Codex · not signed in' : status.how === 'api-key' ? 'Codex · your API key' : 'Codex · your OpenAI sign-in',
    engine: 'codex',
    online: status.signedIn,
    models: CODEX_MODELS.map((c) => ({ id: `codex:${c.id}`, label: c.label, hint: c.hint, efforts: true })),
  }
}

/** "claude-opus-5-5" -> "Opus 5.5"; null when it isn't a Claude model id. */
export function claudeLabel(modelId: string): string | null {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(modelId)
  if (!m) return null
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1)
  return m[3] ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`
}

/**
 * Claude group: Claude Code's own list, else the fallback labelled with the versions the CLI last reported
 * (alias -> model id). Offline (shown, not
 * pickable) while Claude Code isn't installed or signed in, when the hub knows.
 */
export function claudeGroup(seen: Readonly<Record<string, string>>, status?: AgentStatus): ModelGroup {
  const title = !status ? 'Claude · your subscription'
    : !status.installed ? 'Claude · not installed'
    : !status.signedIn ? 'Claude · not signed in'
    : status.how === 'api-key' ? 'Claude · your API key'
    : status.how === 'console' ? 'Claude · your Console account'
    : 'Claude · your subscription'
  return {
    title,
    engine: 'claude',
    online: !status || (status.installed && status.signedIn),
    models: claudeList.map((c) => ({
      id: `claude:${c.alias}`,
      label: (!c.listed && seen[c.alias] && claudeLabel(seen[c.alias]!)) || c.label,
      hint: c.hint,
      efforts: true,
    })),
  }
}

/** Local models get only the latest stretch of a long thread (the Assistant's runs to hundreds of messages). */
export const LOCAL_HISTORY = 40

export function historyFor<T>(engine: Engine, history: readonly T[]): readonly T[] {
  return engine === 'local' && history.length > LOCAL_HISTORY ? history.slice(-LOCAL_HISTORY) : history
}

export interface LocalModel {
  name: string
  machine: string
  hint: string
  online: boolean
  /** False when the model can't call tools (LiteLLM model_info.tools: false). */
  tools: boolean
}

/**
 * A LiteLLM model name as people say it: "llama3.1-8b" -> "Llama 3.1 8B", "qwen2.5-7b" -> "Qwen 2.5 7B",
 * "mac-llama3.1-8b" -> "Llama 3.1 8B · Mac". Names that don't fit the pattern stay as they are.
 */
export function localLabel(name: string): string {
  const mac = /^mac-/i.test(name)
  const parts = (mac ? name.slice(4) : name).split(/[-_:]/)
  const words: string[] = []
  for (const p of parts) {
    const fam = /^([a-z]+)(\d+(?:\.\d+)*)?$/i.exec(p)
    const size = /^(\d+(?:\.\d+)?)([bmk])$/i.exec(p)
    if (size) words.push(size[1]! + size[2]!.toUpperCase())
    else if (fam) words.push(fam[1]!.charAt(0).toUpperCase() + fam[1]!.slice(1), ...(fam[2] ? [fam[2]] : []))
    else if (/^\d+(?:\.\d+)*$/.test(p)) words.push(p)
    else return name
  }
  return words.join(' ') + (mac ? ' · Mac' : '')
}

/** Local models grouped by machine, in the order the machines first appear. */
export function localGroups(models: readonly LocalModel[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>()
  for (const m of models) {
    let g = groups.get(m.machine)
    if (!g) {
      g = { title: m.machine, engine: 'local', online: false, models: [] }
      groups.set(m.machine, g)
    }
    g.online ||= m.online
    g.models.push({ id: `local:${m.name}`, label: localLabel(m.name), hint: m.hint, efforts: false, ...(m.tools ? {} : { chatOnly: true }) })
  }
  return [...groups.values()]
}

export function agentLabel(agent: AgentId, registryName?: (id: string) => string | null): string {
  if (!isAgent(agent)) return registryName?.(agent) ?? agent
  return agent === 'codex' ? 'Codex' : 'Claude Code'
}
