// MCP servers for agents added by configuration (issue #23): an agent's definition picks servers by id from
// Limeade's MCP list (the one Claude Code and Codex share, keys as "${NAME}" references), and each turn hands
// them to the agent in ACP's session/new, session/resume or session/load. This is what a server needs from an
// agent, what state it's in for one agent, and its ACP shape. Pure: no I/O.

import { body, frontmatter, isRemote, keysUsed, validId, type McpServer } from './shared-config.ts'

export type McpTransport = 'stdio' | 'http' | 'sse'

/** What an ACP agent takes: stdio always; http and sse when it says so (null: not known yet). */
export interface AgentTransports {
  stdio: true
  http: boolean | null
  sse: boolean | null
}

/** ACP's McpServer: stdio {name, command, args, env[]} or http/sse {type, name, url, headers[]}. */
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: 'http' | 'sse'; name: string; url: string; headers: { name: string; value: string }[] }

export type McpState = 'ready' | 'unknown' | 'unsupported' | 'needs-key' | 'missing' | 'failed'

export interface McpCheck {
  ok: boolean
  detail: string
  ms: number
  at: string
}

export interface McpServerStatus {
  id: string
  selected: boolean
  exists: boolean
  transport: McpTransport | null
  description: string
  from: 'claude' | 'codex' | 'both' | null
  keys: { name: string; set: boolean }[]
  state: McpState
  problems: string[]
  check: McpCheck | null
}

export const mcpTransport = (s: McpServer): McpTransport => (isRemote(s) ? (s.type === 'sse' ? 'sse' : 'http') : 'stdio')

/** The transports an agent advertised in ACP initialize (agentCapabilities); null before it's been asked. */
export function agentTransports(agentCapabilities: any | null | undefined): AgentTransports {
  if (!agentCapabilities) return { stdio: true, http: null, sse: null }
  const m = agentCapabilities.mcpCapabilities ?? {}
  return { stdio: true, http: m.http === true, sse: m.sse === true }
}

const TRANSPORT_NAME: Record<McpTransport, string> = { stdio: 'stdio', http: 'HTTP', sse: 'SSE' }

/**
 * Why `agent` can't be handed this server at all, or null. `transports` from agentTransports; an unknown
 * (null) transport isn't a reason: the turn itself checks it against what the agent says.
 */
export function cannotPass(agent: string, id: string, s: McpServer, transports: AgentTransports): string | null {
  const t = mcpTransport(s)
  if (transports[t] === false) {
    return `${agent} doesn't take ${TRANSPORT_NAME[t]} MCP servers, so it can't use ${id}: untick it, or use a ${t === 'stdio' ? 'remote' : 'stdio'} version of the server`
  }
  if (s.headersHelper) return `${id} gets its headers from a command (headersHelper), which ACP agents can't run: give it fixed headers with a key, like "Authorization": "Bearer \${NAME}"`
  if (!isRemote(s) && (typeof s.command !== 'string' || !s.command)) return `${id} has no command to start: fix it on the MCP page`
  return null
}

/** The keys a server refers to that aren't saved. */
export const missingKeys = (s: McpServer, has: (name: string) => boolean): string[] => keysUsed(s).filter((n) => !has(n))

export const needsKeyMessage = (id: string, missing: readonly string[]) =>
  `${id} needs ${missing.join(', ')}: save ${missing.length > 1 ? 'them' : 'it'} on the MCP page (keys)`

export const missingMessage = (agent: string, id: string) =>
  `${id} isn't on Limeade's MCP list any more: add it back on the MCP page, or untick it for ${agent}`

/**
 * One server's state for one agent. `server` undefined: it's selected but no longer on the MCP list. For an
 * unselected server it's what would happen if it were ticked.
 */
export function serverStatus(o: {
  agent: string
  id: string
  selected: boolean
  server?: McpServer
  from?: 'claude' | 'codex' | 'both'
  description?: string
  transports: AgentTransports
  has: (name: string) => boolean
  check?: McpCheck | null
}): McpServerStatus {
  const { agent, id, server: s } = o
  const base = { id, selected: o.selected, check: o.check ?? null }
  if (!s) return { ...base, exists: false, transport: null, description: '', from: null, keys: [], state: 'missing', problems: [missingMessage(agent, id)] }
  const t = mcpTransport(s)
  const keys = keysUsed(s).map((name) => ({ name, set: o.has(name) }))
  const problems: string[] = []
  let state: McpState = 'ready'
  const cannot = cannotPass(agent, id, s, o.transports)
  const missing = keys.filter((k) => !k.set).map((k) => k.name)
  if (cannot) {
    state = 'unsupported'
    problems.push(cannot)
  }
  if (missing.length) {
    if (state === 'ready') state = 'needs-key'
    problems.push(needsKeyMessage(id, missing))
  }
  if (state === 'ready' && o.check && !o.check.ok) {
    state = 'failed'
    problems.push(`${id} didn't connect last time it was checked: ${o.check.detail}`)
  }
  if (state === 'ready' && o.transports[t] === null) {
    state = 'unknown'
    problems.push(`It isn't known yet whether ${agent} takes ${TRANSPORT_NAME[t]} MCP servers: run its connection test`)
  }
  return { ...base, exists: true, transport: t, description: o.description ?? '', from: o.from ?? null, keys, state, problems }
}

/** The states that stop a turn (a selected server that can't be handed over as it is). */
export const blocksTurn = (s: Pick<McpServerStatus, 'selected' | 'state'>) => s.selected && (s.state === 'unsupported' || s.state === 'needs-key' || s.state === 'missing')

const pairs = (r: Record<string, string> | undefined) => Object.entries(r ?? {}).map(([name, value]) => ({ name, value: String(value) }))

/**
 * The server in ACP's shape, keys still as "${NAME}" (filled in by fillKeys inside the turn, so they're never
 * written to a turn file). `command` is the absolute path when one was found.
 */
export function toAcpMcp(id: string, s: McpServer, command?: string): AcpMcpServer {
  if (isRemote(s)) return { type: mcpTransport(s) as 'http' | 'sse', name: id, url: String(s.url), headers: pairs(s.headers) }
  return { name: id, command: command ?? String(s.command), args: (s.args ?? []).map(String), env: pairs(s.env) }
}

const REFS = /\$\{([A-Z_][A-Z0-9_]*)\}/g

/** The servers with every "${NAME}" filled in from `env`, and the names that weren't there. */
export function fillKeys(servers: readonly unknown[], env: Readonly<Record<string, string | undefined>>): { servers: unknown[]; missing: string[] } {
  const missing = new Set<string>()
  const fill = (v: string) => v.replace(REFS, (all, n: string) => {
    const val = env[n]
    if (val === undefined) {
      missing.add(n)
      return all
    }
    return val
  })
  const out = servers.map((raw) => {
    const s = raw as Record<string, unknown>
    const list = (k: string) => (Array.isArray(s[k]) ? (s[k] as { name: string; value: string }[]).map((p) => ({ ...p, value: fill(String(p.value)) })) : s[k])
    return { ...s, ...('env' in s ? { env: list('env') } : {}), ...('headers' in s ? { headers: list('headers') } : {}) }
  })
  return { servers: out, missing: [...missing].sort() }
}

/** Why an agent that said what it takes can't be handed these servers (checked again at each turn), or null. */
export function unsupportedFor(agent: string, servers: readonly unknown[], agentCapabilities: any): string | null {
  const t = agentTransports(agentCapabilities ?? {})
  const no = servers.map((raw) => raw as { type?: string; name?: string }).filter((s) => (s.type === 'http' || s.type === 'sse') && t[s.type] !== true)
  if (!no.length) return null
  return no.map((s) => `${agent} doesn't take ${TRANSPORT_NAME[s.type as McpTransport]} MCP servers, so it can't use ${s.name}: untick it in ${agent}'s MCP servers (Settings › Runtimes)`).join('; ')
}

/** The shape of a definition's mcpServers: problems as [path, message]. */
export function mcpSelectionProblems(raw: unknown, transport: unknown): [string, string][] {
  const out: [string, string][] = []
  if (!Array.isArray(raw)) return [['mcpServers', 'mcpServers is a list of MCP server ids from the MCP page, like ["github"]']]
  if (transport === 'adapter' && raw.length) out.push(['mcpServers', "plugin agents don't take MCP servers from Limeade: take mcpServers out (set them up in the plugin's own agent)"])
  const seen = new Set<string>()
  raw.forEach((v, i) => {
    if (typeof v !== 'string' || !validId(v)) out.push([`mcpServers.${i}`, 'each entry is a server id from the MCP page, like "github" (no settings or keys here)'])
    else if (seen.has(v)) out.push([`mcpServers.${i}`, `${v} is listed twice`])
    else seen.add(v)
  })
  return out
}

// ---------- Limeade's own `limeade` server (the control plane: the Assistant's and workers' tools) ----------

/** The control plane's server name: Claude Code shows its tools as mcp__limeade__<tool>. */
export const CONTROL_PLANE = 'limeade'
/** The env var the control plane's stdio relay reads its caller's token from. */
export const CONTROL_TOKEN = 'LIMEADE_MCP_TOKEN'

/** A session's MCP servers with the control plane's added (replacing any other server by its name). */
export function withControlPlane(servers: readonly AcpMcpServer[], controlPlane: AcpMcpServer | null | undefined): AcpMcpServer[] {
  if (!controlPlane) return [...servers]
  return [...servers.filter((s) => s.name !== controlPlane.name), controlPlane]
}

/** A Claude role (agent .md) as Claude Code's AgentDefinition: what `--agents` and the SDK's `agents` take. */
export interface RoleDefinition {
  description: string
  prompt: string
  tools: string[]
  disallowedTools?: string[]
  model?: string
  skills?: string[]
  effort?: string
  permissionMode?: string
  memory?: string
  maxTurns?: number
}

/** A frontmatter list: "a, b", "[a, b]" or a YAML block of "- a" lines (which frontmatter() folds to "- a - b"). */
export const listOf = (v: string | undefined): string[] => {
  const t = (v ?? '').trim()
  const items = t.startsWith('- ') ? t.slice(2).split(/\s+-\s+/) : t.replace(/^\[|\]$/g, '').split(',')
  return items.map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
}

/**
 * A role that runs as the session's agent keeps only the tools its `tools:` line names, so a role with a
 * list that leaves out `mcp__limeade` never sees the control plane's report, ask and done (a monitor run
 * as the analyst, 2026-12-14). The role again with the server added, to pass by name over the role's own
 * file (Claude Code puts `--agents` above user and project agents). Null when it needs nothing: no `tools:`
 * line (it has every tool), the server already in it, or settings this can't carry (hooks, its own MCP
 * servers), which stay with the role's file.
 */
export function roleWithServer(markdown: string, server: string): RoleDefinition | null {
  const fm = frontmatter(markdown)
  const tools = listOf(fm.tools)
  if (!tools.length || tools.includes('*')) return null
  if (tools.some((t) => t === `mcp__${server}` || t.startsWith(`mcp__${server}__`))) return null
  if (fm.hooks !== undefined || fm.mcpServers !== undefined) return null
  const maxTurns = Number.parseInt(fm.maxTurns ?? '', 10)
  return {
    description: fm.description ?? '',
    prompt: body(markdown),
    tools: [...tools, `mcp__${server}`],
    ...(fm.disallowedTools ? { disallowedTools: listOf(fm.disallowedTools) } : {}),
    ...(fm.model ? { model: fm.model } : {}),
    ...(fm.skills ? { skills: listOf(fm.skills) } : {}),
    ...(fm.effort ? { effort: fm.effort } : {}),
    ...(fm.permissionMode ? { permissionMode: fm.permissionMode } : {}),
    ...(fm.memory ? { memory: fm.memory } : {}),
    ...(maxTurns > 0 ? { maxTurns } : {}),
  }
}

/**
 * The servers with the control plane's token taken out ("${LIMEADE_MCP_TOKEN}" in its place, filled in by
 * fillKeys inside the turn), and the token as env for the turn's keeper: so it's never written to a turn file.
 */
export function tokenAside(servers: readonly unknown[]): { servers: unknown[]; env: Record<string, string> } {
  const env: Record<string, string> = {}
  const out = servers.map((raw) => {
    const s = raw as { env?: unknown }
    if (!Array.isArray(s?.env)) return raw
    return {
      ...s,
      env: (s.env as { name: string; value: string }[]).map((p) => {
        if (p.name !== CONTROL_TOKEN || p.value === `\${${CONTROL_TOKEN}}`) return p
        env[CONTROL_TOKEN] = String(p.value)
        return { ...p, value: `\${${CONTROL_TOKEN}}` }
      }),
    }
  })
  return { servers: out, env }
}

/** The control plane as Claude Code's --mcp-config JSON. */
export function claudeMcpConfig(s: AcpMcpServer): { mcpServers: Record<string, unknown> } {
  if ('url' in s) return { mcpServers: { [s.name]: { type: s.type, url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) } } }
  return { mcpServers: { [s.name]: { type: 'stdio', command: s.command, args: s.args, env: Object.fromEntries(s.env.map((e) => [e.name, e.value])) } } }
}
