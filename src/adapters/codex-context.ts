// What Codex puts in front of a local model before the first word of a turn, measured in characters by
// kind, as it starts in full and as it starts lean (see codexConfig). The fixed parts are Codex's own text,
// measured from what codex-cli 0.166 sent through the ACP adapter; the rest is read from this computer.

import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ContextSizes } from '../domain/context-budget.ts'
import type { TurnRequest } from '../ports.ts'

/** Codex's base instructions and its environment note: in every request. */
const BASE = 18_100
/** Its sandbox and approval rules, and the collaboration-mode note: left out when lean (Plan keeps its note). */
const PERMISSIONS = 4_400
const COLLABORATION = 1_350
/** The skill catalog's own text and Codex's bundled skills; then each skill's line. */
const SKILLS_BUILTIN = 2_000
const SKILL_LINE = 80
/** Built-in tool schemas in full (shell, subagents, goals, web search…) and lean (shell, questions, images). */
const TOOLS_FULL = 17_300
const TOOLS_LEAN = 4_100
/** MCP: Codex's resource tools once any server is set, and a server's own tools (unknown until it starts). */
const MCP_RESOURCE_TOOLS = 1_900
const MCP_SERVER_GUESS = 4_000
/** Codex reads at most this much of a folder's AGENTS.md files (its project_doc_max_bytes). */
const PROJECT_DOC_MAX = 32_768

export interface CodexStartup {
  full: ContextSizes
  lean: ContextSizes
  /** The MCP servers in Codex's config, turned off for a lean start. */
  mcpServers: string[]
}

export interface CodexContextOptions {
  codexHome: string
  /** The folder a turn runs in when the chat names none. */
  cwd: string
  /** The skills Codex lists (its shelf). */
  skills: () => Promise<readonly { name: string; description: string }[]>
  /** A persona's instructions, for a turn that runs as one. */
  persona?: (id: string) => Promise<string | null>
}

export class CodexContext {
  private o: CodexContextOptions
  constructor(o: CodexContextOptions) {
    this.o = o
  }

  async startup(req: TurnRequest): Promise<CodexStartup> {
    const [skills, mcpServers, globalDoc, projectDoc, persona] = await Promise.all([
      this.o.skills().catch(() => []),
      this.mcpServers(),
      firstText([join(this.o.codexHome, 'AGENTS.override.md'), join(this.o.codexHome, 'AGENTS.md')]),
      projectDocs(req.cwd ?? this.o.cwd),
      req.agent && this.o.persona ? this.o.persona(req.agent).catch(() => null) : null,
    ])
    const instructions = globalDoc.length + projectDoc + (persona?.length ?? 0) + (req.appendSystemPrompt?.length ?? 0)
    const history = req.history.reduce((n, m) => n + m.text.length, 0) + req.prompt.length
    const skillChars = SKILLS_BUILTIN + skills.reduce((n, s) => n + s.name.length + s.description.length + SKILL_LINE, 0)
    const mcp = mcpServers.length ? MCP_RESOURCE_TOOLS + mcpServers.length * MCP_SERVER_GUESS : 0
    return {
      full: { base: BASE + PERMISSIONS + COLLABORATION, skills: skillChars, tools: TOOLS_FULL + mcp, instructions, history },
      lean: { base: BASE + (req.mode === 'plan' ? COLLABORATION : 0), skills: 0, tools: TOOLS_LEAN, instructions, history },
      mcpServers,
    }
  }

  /** Server names from Codex's config.toml ([mcp_servers.name] or [mcp_servers."a name"]). */
  private async mcpServers(): Promise<string[]> {
    const text = await readFile(join(this.o.codexHome, 'config.toml'), 'utf8').catch(() => '')
    const names = new Set<string>()
    for (const m of text.matchAll(/^\s*\[\s*mcp_servers\.(?:"((?:[^"\\]|\\.)*)"|([A-Za-z0-9_-]+))\s*\]/gm)) names.add(m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2]!)
    return [...names]
  }
}

async function firstText(files: string[]): Promise<string> {
  for (const f of files) {
    const t = await readFile(f, 'utf8').catch(() => null)
    if (t !== null && t.trim()) return t
  }
  return ''
}

/** AGENTS.md (or its override) in the folder and each parent up to the git root, as Codex reads them. */
async function projectDocs(cwd: string): Promise<number> {
  const dirs: string[] = []
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d)
    if (existsSync(join(d, '.git')) || dirname(d) === d) break
  }
  if (!existsSync(join(dirs[0]!, '.git'))) dirs.splice(0, dirs.length - 1)
  let n = 0
  for (const d of dirs) n += (await firstText([join(d, 'AGENTS.override.md'), join(d, 'AGENTS.md')])).length
  return Math.min(n, PROJECT_DOC_MAX)
}
