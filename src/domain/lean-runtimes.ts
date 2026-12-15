// The lean-tools hook (docs/designs/lean-runtime-tools.md): how an added runtime tells Limeade to switch off
// the built-ins, and the MCP servers of its own, that a turn's role doesn't use. A definition gives it as
// `leanTools`; Gemini CLI and OpenCode get Limeade's presets when theirs is missing. A runtime with no hook
// still gets the role's set enforced (refused calls), but its prompt doesn't shrink. Pure.

import type { AgentDefinition, Discovered, Problem } from './agent-registry.ts'
import type { RoleToolSet } from './role-tools.ts'

/**
 * How the runtime takes it. The presets: `gemini-policy` (a --policy deny file and --allowed-mcp-server-names)
 * and `opencode-config` (OPENCODE_CONFIG_CONTENT's `tools`). Anything else: extra `args` and `env` with
 * {off}, {on} and {servers} filled in (comma lists; {servers} empty when the role may use every server).
 */
export type LeanSwitch = 'gemini-policy' | 'opencode-config' | { args?: string[]; env?: Record<string, string> }

export interface LeanToolsHook {
  /** Each built-in in Claude Code's names (the roles' vocabulary) -> the runtime's own tools for that job. */
  names: Record<string, string[]>
  /** Its built-ins no role uses through Limeade: always off. */
  alwaysOff?: string[]
  switch: LeanSwitch
}

/** Gemini CLI 0.66's built-ins. */
export const GEMINI_LEAN: LeanToolsHook = {
  names: {
    Bash: ['run_shell_command', 'list_background_processes', 'read_background_output'],
    Read: ['read_file', 'read_many_files', 'list_directory'],
    Write: ['write_file'],
    Edit: ['replace'],
    Glob: ['glob'],
    Grep: ['grep_search'],
    WebFetch: ['web_fetch'],
    WebSearch: ['google_web_search'],
    Skill: ['activate_skill'],
    Agent: ['invoke_agent', 'codebase_investigator', 'cli_help', 'generalist'],
  },
  // Its own topics, todo and task trackers, MCP resource browsing, internal docs, browser snapshots, asking the
  // user (Limeade's ask does that), memory and entering plan mode (Limeade sets modes). exit_plan_mode stays.
  alwaysOff: [
    'update_topic', 'write_todos', 'tracker_create_task', 'tracker_update_task', 'tracker_get_task', 'tracker_list_tasks',
    'tracker_add_dependency', 'tracker_visualize', 'list_mcp_resources', 'read_mcp_resource', 'get_internal_docs',
    'take_snapshot', 'ask_user', 'enter_plan_mode', 'save_memory', 'complete_task',
  ],
  switch: 'gemini-policy',
}

/** OpenCode 1.18's built-ins. */
export const OPENCODE_LEAN: LeanToolsHook = {
  names: {
    Bash: ['bash'],
    Read: ['read', 'list'],
    Write: ['write'],
    Edit: ['edit', 'patch', 'apply_patch', 'multiedit'],
    Glob: ['glob'],
    Grep: ['grep'],
    WebFetch: ['webfetch'],
    WebSearch: ['websearch'],
    Skill: ['skill'],
    Agent: ['task'],
  },
  alwaysOff: ['todowrite', 'todoread', 'question', 'plan_enter', 'plan_exit', 'lsp', 'codesearch', 'batch'],
  switch: 'opencode-config',
}

/** The hook a definition uses: its own, else Limeade's preset for the runtime it runs (by command or what it said it is). */
export function leanHookOf(def: Pick<AgentDefinition, 'transport' | 'command' | 'leanTools'>, discovered?: Pick<Discovered, 'agentInfo'> | null): LeanToolsHook | null {
  if (def.leanTools) return def.leanTools
  if (def.transport !== 'acp') return null
  const bin = (def.command ?? '').split(/[\\/]/).pop()?.replace(/\.(exe|cmd|js|mjs)$/i, '').toLowerCase() ?? ''
  const said = discovered?.agentInfo?.name?.toLowerCase() ?? ''
  if (bin === 'gemini' || bin === 'gemini-cli' || said === 'gemini-cli') return GEMINI_LEAN
  if (bin === 'opencode' || said === 'opencode') return OPENCODE_LEAN
  return null
}

/** The runtime's own built-ins the role has (on) and doesn't (off, with the always-off ones). */
export function builtinsFor(hook: LeanToolsHook, set: RoleToolSet): { on: string[]; off: string[] } {
  const on = new Set<string>()
  for (const [claude, own] of Object.entries(hook.names)) if (set.builtins.has(claude)) for (const t of own) on.add(t)
  const off = new Set(hook.alwaysOff ?? [])
  for (const own of Object.values(hook.names)) for (const t of own) if (!on.has(t)) off.add(t)
  for (const t of on) off.delete(t)
  return { on: [...on], off: [...off] }
}

/** The runtime's own name for a built-in it was asked about (a permission request) in Claude Code's names. */
export function claudeNameOf(hook: LeanToolsHook | null, own: string): string | null {
  if (!hook) return null
  for (const [claude, names] of Object.entries(hook.names)) if (names.includes(own)) return claude
  return null
}

/** What a turn adds to the runtime's start: arguments, environment and files to write first (name -> text). */
export interface LeanStart {
  args: string[]
  env: Record<string, string>
  files: Record<string, string>
}

const toml = (s: string) => JSON.stringify(s)

/**
 * Gemini CLI: a policy file denying the built-ins that are off (a denied tool isn't offered to the model at
 * all, so the prompt shrinks), and its MCP servers cut to the role's (Limeade's own and the picked ones are
 * passed in the session; the user's own from its settings).
 */
export function geminiStart(hook: LeanToolsHook, set: RoleToolSet, policyFile: string): LeanStart {
  const { off } = builtinsFor(hook, set)
  const rules = off.length ? `# Written by Limeade for one role's turns: the built-ins it doesn't use.\n[[rule]]\ntoolName = [${off.map(toml).join(', ')}]\ndecision = "deny"\npriority = 999\n` : ''
  return {
    args: [...(rules ? ['--policy', policyFile] : []), ...(set.servers ? ['--allowed-mcp-server-names', [...set.servers.keys()].join(',')] : [])],
    env: {},
    files: rules ? { [policyFile]: rules } : {},
  }
}

/** OpenCode's name for an MCP server's tool: <server>_<tool>, other characters as _. */
export const opencodeToolName = (server: string, tool: string) => `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_')

/**
 * OpenCode: `tools` over any inline config of the user's (OPENCODE_CONFIG_CONTENT; theirs isn't JSON: left as
 * is, no lean set). With a role that names its servers, everything is off but what it names (the last match
 * wins in OpenCode, so "*" goes first), which also cuts the servers from its own config.
 */
export function opencodeStart(hook: LeanToolsHook, set: RoleToolSet, own: string | undefined): LeanStart {
  let base: Record<string, any> = {}
  if (own?.trim()) {
    try {
      const v = JSON.parse(own)
      if (!v || typeof v !== 'object' || Array.isArray(v)) return { args: [], env: {}, files: {} }
      base = v
    } catch {
      return { args: [], env: {}, files: {} }
    }
  }
  const { on, off } = builtinsFor(hook, set)
  const tools: Record<string, boolean> = {}
  if (set.servers) {
    tools['*'] = false
    tools.invalid = true // OpenCode's own answer to a malformed call
    for (const t of on) tools[t] = true
    for (const [server, allowed] of set.servers) {
      if (allowed === '*') tools[`${opencodeToolName(server, '')}*`] = true
      else for (const t of allowed) tools[opencodeToolName(server, t)] = true
    }
  } else for (const t of off) tools[t] = false
  const theirs = base.tools && typeof base.tools === 'object' ? base.tools : {}
  return { args: [], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, tools: { ...tools, ...theirs } }) }, files: {} }
}

/** A definition's own switch: its args and env with {off}, {on} and {servers} filled in. */
export function customStart(hook: LeanToolsHook, set: RoleToolSet, sw: Exclude<LeanSwitch, string>): LeanStart {
  const { on, off } = builtinsFor(hook, set)
  const fill = (s: string) => s.replaceAll('{off}', off.join(',')).replaceAll('{on}', on.join(',')).replaceAll('{servers}', set.servers ? [...set.servers.keys()].join(',') : '')
  return {
    args: (sw.args ?? []).map(fill),
    env: Object.fromEntries(Object.entries(sw.env ?? {}).map(([k, v]) => [k, fill(v)])),
    files: {},
  }
}

/** A `leanTools` block's problems, in words that say how to fix them. */
export function leanHookProblems(v: unknown): Problem[] {
  const out: Problem[] = []
  const err = (path: string, message: string) => out.push({ path: `leanTools${path ? `.${path}` : ''}`, message, level: 'error' })
  const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
  const strings = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === 'string' && s.length > 0)
  if (!isObj(v)) {
    err('', 'leanTools is an object: {"names": {"Bash": ["its_shell_tool"]}, "alwaysOff": [...], "switch": {"args": ["--exclude-tools", "{off}"]}}')
    return out
  }
  if (!isObj(v.names) || !Object.values(v.names).every(strings)) err('names', 'names maps each Claude Code tool name (Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, Skill, Agent) to a list of the runtime\'s own tool names')
  if (v.alwaysOff !== undefined && !strings(v.alwaysOff)) err('alwaysOff', 'alwaysOff is a list of the runtime\'s own tool names')
  const sw = v.switch
  if (sw !== 'gemini-policy' && sw !== 'opencode-config') {
    if (!isObj(sw) || (sw.args === undefined && sw.env === undefined)) err('switch', 'switch is "gemini-policy", "opencode-config" or {"args": [...], "env": {...}} using {off}, {on} and {servers}')
    else {
      if (sw.args !== undefined && !strings(sw.args)) err('switch.args', 'args is a list of arguments')
      if (sw.env !== undefined && (!isObj(sw.env) || !Object.values(sw.env).every((s) => typeof s === 'string'))) err('switch.env', 'env is an object of NAME: value')
    }
  }
  return out
}

/** Gemini CLI's name for an MCP server's tool (its generateValidName): mcp_<server>_<tool>. */
export function geminiToolName(server: string, tool: string): string {
  return `mcp_${server}_${tool}`.replace(/[^a-zA-Z0-9_\-.:]/g, '_')
}

/** The runtime's name for Limeade's tools, when Limeade knows it (Gemini CLI, OpenCode). */
export function mcpToolNamer(hook: LeanToolsHook | null): ((server: string, tool: string) => string) | null {
  if (hook?.switch === 'gemini-policy') return geminiToolName
  if (hook?.switch === 'opencode-config') return opencodeToolName
  return null
}

