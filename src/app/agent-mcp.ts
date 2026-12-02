// MCP servers for agents added by configuration (issue #23). An agent's definition picks servers by id from
// Limeade's MCP list (the MCP page, shared by Claude Code and Codex); this says what state each is in for
// that agent, hands the picked ones to each turn (keys as references, filled in inside the turn) and checks
// that they connect. Settings and `limeade agents mcp` both use it, through the registry.

import {
  agentTransports, blocksTurn, fillKeys, serverStatus, toAcpMcp,
  type AcpMcpServer, type AgentTransports, type McpCheck, type McpServerStatus,
} from '../domain/agent-mcp.ts'
import type { AgentDefinition, Discovered, Problem } from '../domain/agent-registry.ts'
import { keysUsed, isRemote, type McpServer } from '../domain/shared-config.ts'

/** A server on Limeade's MCP list. */
export interface SharedMcp {
  id: string
  server: McpServer
  from: 'claude' | 'codex' | 'both'
  description: string
}

export interface AgentMcpView {
  agent: string
  name: string
  transports: AgentTransports
  selected: string[]
  servers: McpServerStatus[]
}

export interface AgentMcpDeps {
  /** Limeade's MCP list (the MCP page). */
  servers(): Promise<SharedMcp[]>
  /** A saved key's value (Limeade's keys, limeade.env or the hub's environment). */
  keyValue(name: string): string | undefined
  /** A command's absolute path, or null. */
  which(command: string): string | null
  /** Connects to one server (keys filled in) and says whether it answered. */
  probe(server: AcpMcpServer): Promise<{ ok: boolean; detail: string }>
}

const CHECK_TIMEOUT_MS = 15_000

export class AgentMcp {
  private d: AgentMcpDeps
  private checks = new Map<string, McpCheck>()
  /** A read of the list still under way (it can start Codex): reads at the same time share it. */
  private reading: Promise<SharedMcp[]> | null = null
  constructor(d: AgentMcpDeps) {
    this.d = d
  }

  /** Limeade's MCP list. Throws, saying so, when it can't be read. */
  list(): Promise<SharedMcp[]> {
    this.reading ??= this.d.servers()
      .catch((err) => {
        throw new Error(`couldn't read the MCP page's servers: ${(err as Error).message}`)
      })
      .finally(() => (this.reading = null))
    return this.reading
  }

  private has = (name: string) => this.d.keyValue(name) !== undefined

  /** Every server on the list (and every picked one that's gone), in its state for this agent. */
  async view(def: AgentDefinition, discovered: Discovered | null): Promise<AgentMcpView> {
    const list = await this.list()
    const selected = def.mcpServers ?? []
    const transports = agentTransports(discovered?.agentCapabilities)
    const byId = new Map(list.map((s) => [s.id, s]))
    const ids = [...new Set([...list.map((s) => s.id), ...selected])].sort((a, b) => a.localeCompare(b))
    const servers = ids.map((id) => {
      const s = byId.get(id)
      return serverStatus({
        agent: def.name, id, selected: selected.includes(id), transports, has: this.has, check: this.checks.get(`${def.id}\0${id}`) ?? null,
        ...(s ? { server: s.server, from: s.from, description: s.description } : {}),
      })
    })
    return { agent: def.id, name: def.name, transports, selected: [...selected], servers }
  }

  /** The picked servers' problems, as warnings on the definition (the agent list shows them). */
  async warnings(def: AgentDefinition, discovered: Discovered | null): Promise<Problem[]> {
    if (!def.mcpServers?.length) return []
    let v: AgentMcpView
    try {
      v = await this.view(def, discovered)
    } catch (err) {
      return [{ path: 'mcpServers', message: (err as Error).message, level: 'warning' }]
    }
    return def.mcpServers.flatMap((id, i) => {
      const s = v.servers.find((x) => x.id === id)
      return s && s.state !== 'ready' ? s.problems.map((message) => ({ path: `mcpServers.${i}`, message, level: 'warning' as const })) : []
    })
  }

  /**
   * What a turn hands the agent: the picked servers in ACP's shape (keys still "${NAME}") and the keys they
   * use, for the turn's environment. An error when one can't go as it is: the turn stops before the agent starts.
   */
  async forTurn(def: AgentDefinition, discovered: Discovered | null): Promise<{ servers: AcpMcpServer[]; env: Record<string, string> } | { error: string }> {
    if (!def.mcpServers?.length) return { servers: [], env: {} }
    let list: Map<string, McpServer>
    let v: AgentMcpView
    try {
      list = new Map((await this.list()).map((s) => [s.id, s.server]))
      v = await this.view(def, discovered)
    } catch (err) {
      return { error: `${def.name} can't start with its MCP servers: ${(err as Error).message}` }
    }
    const blocked = v.servers.filter(blocksTurn)
    if (blocked.length) return { error: `${def.name} can't start with its MCP servers: ${blocked.flatMap((s) => s.problems).join('; ')}` }
    const env: Record<string, string> = {}
    const servers = def.mcpServers.map((id) => {
      const s = list.get(id)!
      for (const k of keysUsed(s)) env[k] = this.d.keyValue(k)!
      return toAcpMcp(id, s, this.commandOf(s))
    })
    return { servers, env }
  }

  private commandOf(s: McpServer): string | undefined {
    if (isRemote(s) || typeof s.command !== 'string') return undefined
    return this.d.which(s.command) ?? undefined
  }

  /** Connects to each picked server that can be handed over, and remembers how it went (until a restart). */
  async check(def: AgentDefinition, discovered: Discovered | null): Promise<AgentMcpView> {
    const list = new Map((await this.list()).map((s) => [s.id, s.server]))
    const before = await this.view(def, discovered)
    await Promise.all(before.servers.filter((s) => s.selected && s.exists).map(async (st) => {
      const key = `${def.id}\0${st.id}`
      if (st.state === 'unsupported' || st.state === 'needs-key') return this.checks.delete(key)
      const s = list.get(st.id)!
      const started = Date.now()
      let r: { ok: boolean; detail: string }
      try {
        const keys = Object.fromEntries(keysUsed(s).map((k) => [k, this.d.keyValue(k)]))
        const [filled] = fillKeys([toAcpMcp(st.id, s, this.commandOf(s))], keys).servers as AcpMcpServer[]
        r = await withTimeout(this.d.probe(filled!), CHECK_TIMEOUT_MS, `no answer in ${CHECK_TIMEOUT_MS / 1000} s`)
      } catch (err) {
        r = { ok: false, detail: (err as Error).message }
      }
      this.checks.set(key, { ...r, ms: Date.now() - started, at: new Date().toISOString() })
    }))
    return this.view(def, discovered)
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(why)), ms)
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)))
  })
}
