// What a turn may use, from its role: the built-ins (in Claude Code's names, the roles' own vocabulary) and
// the MCP servers and tools. Every runtime gets only this (docs/designs/lean-runtime-tools.md): Claude Code
// through the role itself, other runtimes through their own switch (lean-runtimes.ts) or, with none, through
// Limeade refusing calls outside it. Pure.

import { LEAN_ASSISTANT_TOOLS, LEAN_TOOLS } from './chat.ts'
import { frontmatter } from './shared-config.ts'
import { listOf } from './agent-mcp.ts'

export interface RoleToolSet {
  /** Built-ins the role may use, in Claude Code's names (Bash, Read, Edit…). */
  builtins: ReadonlySet<string>
  /**
   * MCP servers the role may use, each with all its tools ('*') or some. Null: every server, as on Claude Code
   * (no role: a plain chat; a role with no `tools:` line, which restricts nothing; or a line with `*`).
   * Limeade's own is always in.
   */
  servers: ReadonlyMap<string, '*' | ReadonlySet<string>> | null
}

/**
 * The role's set from its agent file (null: no role, a plain chat). A role with no `tools:` line restricts
 * nothing: the lean built-ins and every MCP server, the runtime's own and the ones picked for it in Limeade,
 * as on Claude Code. Trimming servers applies only to a role that lists its tools (docs/designs/lean-runtime-tools.md).
 */
export function roleToolSet(markdown: string | null, o: { noSubagents: boolean; controlPlane?: string }): RoleToolSet {
  const lean = o.noSubagents ? LEAN_ASSISTANT_TOOLS : LEAN_TOOLS
  const listed = markdown ? listOf(frontmatter(markdown).tools) : []
  if (!markdown || !listed.length || listed.includes('*')) return { builtins: new Set(lean), servers: null }
  const builtins = new Set<string>()
  const servers = new Map<string, '*' | Set<string>>()
  for (const t of listed) {
    const m = /^mcp__(.+?)(?:__(.+))?$/.exec(t)
    if (!m) {
      if (!(o.noSubagents && t === 'Agent')) builtins.add(t)
      continue
    }
    const [, server, tool] = m
    const had = servers.get(server!)
    if (!tool || tool === '*') servers.set(server!, '*')
    else if (had !== '*') servers.set(server!, new Set([...(had ?? []), tool]))
  }
  if (o.controlPlane) servers.set(o.controlPlane, '*')
  return { builtins, servers }
}

export function allowsServer(set: RoleToolSet, server: string): boolean {
  return !set.servers || set.servers.has(server)
}

export function allowsMcpTool(set: RoleToolSet, server: string, tool: string): boolean {
  if (!set.servers) return true
  const s = set.servers.get(server)
  return s === '*' || !!s?.has(tool)
}

/**
 * Built-ins that read the same in a step: a call shown as Edit (ACP's edit, delete or move) is allowed when the
 * role has any tool that writes files, Grep (ACP's search) when it has either search.
 */
const SAME: Record<string, readonly string[]> = {
  Edit: ['Edit', 'Write', 'NotebookEdit'],
  Write: ['Write', 'Edit'],
  Grep: ['Grep', 'Glob'],
  Glob: ['Glob', 'Grep'],
}

/** Claude Code's built-in names a step can carry (registry agents' calls are named by kind: genericTool). */
export const BUILTIN_STEPS: ReadonlySet<string> = new Set(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent', 'NotebookEdit'])

export function allowsBuiltin(set: RoleToolSet, name: string): boolean {
  return (SAME[name] ?? [name]).some((n) => set.builtins.has(n))
}

/** Why a step's tool is outside the set (a built-in the role doesn't have), or null. Other steps aren't judged here. */
export function outsideSet(set: RoleToolSet, stepTool: string): string | null {
  if (!BUILTIN_STEPS.has(stepTool) || allowsBuiltin(set, stepTool)) return null
  return `${stepTool} isn't one of this role's tools`
}

/**
 * What an agent is told after Limeade refuses one of its calls (a bare reject reads as "the user said no"):
 * what and why, not to retry it another way, and to say so plainly instead of promising to do it.
 */
export function refusalNote(why: string | undefined): string {
  return `(From Limeade: that call was refused before it ran because ${why ?? "it's outside this role's tools"}. Don't retry it or work around it. Say plainly in your reply what was refused and why, and carry on with the rest of the job without it.)`
}
