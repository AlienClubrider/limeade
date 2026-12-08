// The Playground: try an agent (a Markdown role) on an engine and model, with its skills and MCP servers
// switched on or off for one test only, in a scratch folder. Pure rules: which skills and MCPs a test has
// on, how full its context is, what each step added, and what a turn's engine is told and allowed.
// docs/designs/playground-api.md.

import { CHARS_PER_TOKEN } from './context-budget.ts'
import { claudeRunSettings, SECRET_PATHS } from './experiments.ts'
import { body, frontmatter, keysUsed, validId, type McpServer } from './shared-config.ts'
import type { Effort, Message, Step } from './chat.ts'

// ---------- what can be picked ----------

export interface AgentOption {
  id: string
  name: string
  description: string
  /** The agent's own skills and MCP servers: what it "brings". */
  skills: string[]
  mcps: string[]
  instructionsTokens: number
}

export interface SkillOption {
  id: string
  name: string
  description: string
  /** The whole SKILL.md: what it costs once used. */
  tokens: number
  /** Name and description: what it costs just by being on. */
  listTokens: number
  editable: boolean
  updatedAt?: string
}

export interface McpOption {
  id: string
  name: string
  description: string
  tokens: number
  /** False: no tool list read yet, `tokens` is a guess. */
  measured: boolean
  editable: boolean
}

/** What an MCP server is guessed to cost before its tool list has been read. */
export const MCP_GUESS_TOKENS = 3000

/** Tokens a text takes, estimated the way the rest of the hub does (context-budget.ts). */
export const tokensOf = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN)

/** An agent file's own skills (`skills: a, b`) and MCP servers (`tools: …, mcp__<server>__<tool>`). */
export function agentBrings(markdown: string): { skills: string[]; mcps: string[] } {
  const fm = frontmatter(markdown)
  const list = (v: string | undefined) => (v ?? '').replace(/^\[|\]$/g, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  const skills = [...new Set(list(fm.skills))]
  const mcps = [...new Set(list(fm.tools).map((t) => /^mcp__(.+?)__/.exec(t)?.[1]).filter((x): x is string => !!x))]
  return { skills, mcps }
}

export function agentOption(id: string, markdown: string): AgentOption {
  const fm = frontmatter(markdown)
  return { id, name: fm.name || id, description: fm.description ?? '', ...agentBrings(markdown), instructionsTokens: tokensOf(body(markdown)) }
}

export function skillOption(id: string, content: string, o: { editable: boolean; updatedAt?: string }): SkillOption {
  const fm = frontmatter(content)
  const name = fm.name || id
  const description = fm.description ?? ''
  return { id, name, description, tokens: tokensOf(content), listTokens: tokensOf(`${name}: ${description}`), ...o }
}

/** A friendly name for a server id ("github" → "GitHub" is left to the id; only the first letter goes up). */
export const mcpName = (id: string): string => (id === 'github' ? 'GitHub' : id.charAt(0).toUpperCase() + id.slice(1))

/**
 * The agent file a test runs: as it is, without its `model:` line, so the model picked in the test wins.
 * Its `tools:` line stays: the agent is tried with the tools it really has.
 */
export function testAgentFile(markdown: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!m) return markdown
  const fm = m[1]!.split(/\r?\n/).filter((l) => !/^model\s*:/.test(l)).join('\n')
  return `---\n${fm}\n---${markdown.slice(m[0].length)}`
}

// ---------- a test's switches ----------

export type Overrides = Record<string, boolean>

export interface SetupItem {
  id: string
  name: string
  description: string
  tokens: number
  on: boolean
  /** 'agent': on because the agent brings it; 'test': switched by hand in this test; null: off by default. */
  from: 'agent' | 'test' | null
  agentDefault: boolean
  new?: boolean
  usedInChat?: boolean
}

/** Merges switches from a request ({ id: boolean }) into a test's overrides; unknown values are dropped. */
export function mergeOverrides(current: Overrides, change: unknown): Overrides {
  const out = { ...current }
  if (!change || typeof change !== 'object') return out
  for (const [id, v] of Object.entries(change as Record<string, unknown>)) if (typeof v === 'boolean' && id.length <= 200) out[id] = v
  return out
}

/** Whether an item is on in a test: its switch, else whether the agent brings it. */
export const isOn = (id: string, defaults: readonly string[], overrides: Overrides): boolean => overrides[id] ?? defaults.includes(id)

/**
 * The rows of a test's MCPs or Skills list: on ones first (new, then the agent's, then the rest), then off
 * ones, each group by name.
 */
export function setupItems(
  all: readonly { id: string; name: string; description: string; tokens: number }[],
  defaults: readonly string[],
  overrides: Overrides,
  marks: { fresh?: readonly string[]; used?: readonly string[] } = {},
): SetupItem[] {
  const rows = all.map((x): SetupItem => {
    const agentDefault = defaults.includes(x.id)
    const on = isOn(x.id, defaults, overrides)
    const from = overrides[x.id] !== undefined && overrides[x.id] !== agentDefault ? 'test' : agentDefault ? 'agent' : null
    return {
      id: x.id, name: x.name, description: x.description, tokens: x.tokens, on, from, agentDefault,
      ...(marks.fresh?.includes(x.id) ? { new: true } : {}),
      ...(marks.used?.includes(x.id) ? { usedInChat: true } : {}),
    }
  })
  const rank = (r: SetupItem) => (!r.on ? 3 : r.new ? 0 : r.from === 'agent' ? 1 : 2)
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

/** A short fingerprint of what a test runs with; a change means the engine's session starts again. */
export function setupKey(t: { agent: string; engine: string; skillsOn: readonly string[]; mcpsOn: readonly string[] }): string {
  return JSON.stringify([t.agent, t.engine, [...t.skillsOn].sort(), [...t.mcpsOn].sort()])
}

// ---------- context ----------

export interface Context {
  window: number
  used: number
  percent: number
  parts: { always: number; mcps: number; skills: number; chat: number }
  measured: boolean
}

/** Engines' own system prompt and built-in tools, estimated (no engine reports it apart). */
export const BASE_TOKENS: Record<string, number> = { claude: 14500, codex: 9000 }
export const OTHER_BASE_TOKENS = 8000

/** A model's context window, as far as the hub knows it. Claude: 200k (a "[1m]" model: 1M); Codex: 272k; else 32k. */
export function modelWindow(modelId: string, known?: number | null): number {
  if (known && known > 0) return known
  if (/\[1m\]$/i.test(modelId)) return 1_000_000
  if (modelId.startsWith('claude:')) return 200_000
  if (modelId.startsWith('codex:')) return 272_000
  return 32_768
}

/**
 * How full a test's context is. Before any turn: estimates (base + agent instructions, MCPs on, skills on);
 * after one, `measured` is the engine's own figure and "this chat" is what's left of it once the rest is
 * taken out. Without a measure, the chat's part is estimated from its text.
 */
export function contextOf(o: {
  window: number
  base: number
  instructions: number
  mcps: readonly { tokens: number }[]
  skills: readonly { tokens: number; listTokens: number; used: boolean }[]
  measured: number | null
  chatText: number
}): Context {
  let always = o.base + o.instructions
  let mcps = o.mcps.reduce((n, m) => n + m.tokens, 0)
  let skills = o.skills.reduce((n, s) => n + (s.used ? s.tokens : s.listTokens), 0)
  const fixed = always + mcps + skills
  // The engine's measure is the truth: estimates above it are scaled down to fit (an engine may load MCP
  // tools only when they're searched for), and the chat gets what's left.
  if (o.measured !== null && fixed > o.measured) {
    const k = o.measured / fixed
    always = Math.round(always * k)
    mcps = Math.round(mcps * k)
    skills = o.measured - always - mcps
  }
  const chat = o.measured !== null ? Math.max(0, o.measured - always - mcps - skills) : o.chatText
  const used = always + mcps + skills + chat
  return { window: o.window, used, percent: Math.min(100, Math.round((used / o.window) * 100)), parts: { always, mcps, skills, chat }, measured: o.measured !== null }
}

/**
 * What each step added to the context: the growth between the model call before it and the one after,
 * split over the steps that ran in between. `events` is the turn in order: a model call's context, or a
 * step (by index). Steps after the last call get nothing yet (the next turn's first call would say).
 */
export function stepContext(events: readonly ({ call: number } | { step: number })[], before: number | null): Map<number, number> {
  const out = new Map<number, number>()
  let last = before
  let pending: number[] = []
  for (const e of events) {
    if ('step' in e) {
      pending.push(e.step)
      continue
    }
    if (last !== null && pending.length) {
      const each = Math.max(0, Math.round((e.call - last) / pending.length))
      for (const s of pending) out.set(s, each)
    }
    pending = []
    last = e.call
  }
  return out
}

// ---------- messages ----------

export type StepKind = 'skill' | 'command' | 'mcp' | 'file' | 'web' | 'other'

export interface PlaygroundStep extends Step {
  kind: StepKind
  contextAdded?: number
}

export interface SavedSkill {
  id: string
  tokens: number
  created: boolean
  onInTest: boolean
}

export interface PlaygroundMessage extends Omit<Message, 'steps'> {
  steps?: PlaygroundStep[]
  contextAdded?: number
  durationMs?: number
  /** The Assistant panel's replies: the skills it saved. */
  skills?: SavedSkill[]
}

/** What kind of step a tool call is, for its icon. Step.tool is the hub's name ("github · get_issue" for MCP). */
export function stepKind(tool: string): StepKind {
  if (tool === 'Skill') return 'skill'
  if (tool === 'Bash' || tool === 'command' || tool === 'shell') return 'command'
  if (tool.includes(' · ')) return 'mcp'
  if (['Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob', 'edit', 'read'].includes(tool)) return 'file'
  if (tool === 'WebFetch' || tool === 'WebSearch' || tool === 'web_search') return 'web'
  return 'other'
}

/** Skills a turn used, from its steps. */
export const skillsUsed = (steps: readonly Step[]): string[] => [...new Set(steps.filter((s) => s.tool === 'Skill' && s.text).map((s) => s.text))]

// ---------- what a turn is told and allowed ----------

/** Told to the agent under test on top of its own instructions. */
export const TEST_NOTE = [
  "You're being tried out in Limeade's Playground, in a scratch folder that is a throwaway copy (or an empty folder).",
  "Work as you normally would. Shell commands have no network, and nothing you do leaves this folder: don't push,",
  'deploy, publish or send messages, and do not report with fleet. Nobody approves prompts here; carry on without what needs one.',
].join(' ')

/**
 * Claude Code's settings for a test turn: the experiments' sandbox (shell fenced in the folder with no
 * network, secrets unreadable, no hooks), but web tools and the test's own MCP servers allowed.
 */
export function claudeTestSettings(home: string, extraDenyRead: readonly string[] = []): Record<string, unknown> {
  const s = claudeRunSettings(home, { id: 'A', kind: 'original' } as never, extraDenyRead) as { permissions: { deny: string[] } } & Record<string, unknown>
  return { ...s, permissions: { ...s.permissions, deny: s.permissions.deny.filter((d) => !['WebFetch', 'WebSearch', 'mcp__*'].includes(d)) } }
}

/** Files a test never reads, relative to home (the experiments' list). */
export const TEST_SECRET_PATHS = SECRET_PATHS

/**
 * Sign-ins and keys a test never reads besides the experiments' list, wherever the engines keep them: Claude
 * Code's and Codex's config folders when CLAUDE_CONFIG_DIR / CODEX_HOME move them, and the account file
 * beside each (~/.claude.json can hold MCP servers' keys). Absolute paths; files and folders both work.
 */
export function credentialPaths(home: string, env: Readonly<Record<string, string | undefined>>): string[] {
  const abs = (p: string) => (p.startsWith('~/') ? `${home}/${p.slice(2)}` : p.replace(/\/+$/, ''))
  const claudeDirs = [`${home}/.claude`, ...(env.CLAUDE_CONFIG_DIR ? [abs(env.CLAUDE_CONFIG_DIR)] : [])]
  const codexDirs = [`${home}/.codex`, ...(env.CODEX_HOME ? [abs(env.CODEX_HOME)] : [])]
  const out = [
    `${home}/.claude.json`,
    ...claudeDirs.flatMap((d) => [`${d}/.credentials.json`, `${d}/.claude.json`]),
    ...codexDirs.map((d) => `${d}/auth.json`),
  ]
  return [...new Set(out)]
}

/**
 * The servers a Claude Code test turn gets (--mcp-config) and the keys they need in its environment.
 * Keys stay "${NAME}" in the config; Claude Code fills them in from the environment.
 */
export function claudeMcpConfig(servers: readonly { id: string; server: McpServer }[], keyValue: (name: string) => string | undefined): { servers: Record<string, McpServer>; env: Record<string, string>; missing: string[] } {
  const out: Record<string, McpServer> = {}
  const env: Record<string, string> = {}
  const missing: string[] = []
  for (const { id, server } of servers) {
    out[id] = server
    for (const k of keysUsed(server)) {
      const v = keyValue(k)
      if (v === undefined) missing.push(`${id} needs the key ${k}`)
      else env[k] = v
    }
  }
  return { servers: out, env, missing }
}

/** Codex's `mcp_servers` for a test turn: local servers as they are, remote ones by URL with a bearer key from the environment. */
export function codexMcpConfig(servers: readonly { id: string; server: McpServer }[], keyValue: (name: string) => string | undefined): { config: Record<string, unknown>; env: Record<string, string> } {
  const config: Record<string, unknown> = {}
  const env: Record<string, string> = {}
  const fill = (v: string) => v.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, k: string) => keyValue(k) ?? '')
  for (const { id, server: s } of servers) {
    if (typeof s.url === 'string') {
      const auth = /^Bearer \$\{([A-Z_][A-Z0-9_]*)\}$/.exec(String(s.headers?.Authorization ?? s.headers?.authorization ?? ''))
      if (auth) {
        const v = keyValue(auth[1]!)
        if (v !== undefined) env[auth[1]!] = v
      }
      config[id] = { url: s.url, ...(auth ? { bearer_token_env_var: auth[1] } : {}) }
    } else if (typeof s.command === 'string') {
      config[id] = { command: s.command, args: s.args ?? [], env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, fill(String(v))])) }
    }
  }
  return { config, env }
}

/** "a scratch copy of agent-hub", or "an empty scratch folder". */
export function folderLabel(source: string | null): string {
  if (!source) return 'an empty scratch folder'
  return `a scratch copy of ${source.replace(/\/+$/, '').split('/').at(-1) || source}`
}

export const isTestId = (v: unknown): v is string => typeof v === 'string' && /^pg_[0-9a-f-]{36}$/.test(v)

// ---------- the Assistant panel ----------

/** Told to the Assistant panel's agent: it makes and changes skills, as files in its own folder. */
export const HELPER_NOTE = [
  "You're the Assistant panel in Limeade's Playground: you make and change skills (Claude Code / Codex Agent Skills).",
  'A skill is a folder skills/<id>/SKILL.md in your working folder, starting with frontmatter (`name:` the id, `description:`',
  'what it does and when to use it), then short plain instructions. <id> is lowercase letters, digits and dashes.',
  'Write or edit only files under skills/. Limeade saves each SKILL.md you write or change to the real skills folder after',
  'your turn, so never try to write anywhere else. Keep skills short: every line costs context. End with one or two',
  "sentences on what you made or changed. You're not part of the test; you can't see or change the test's chat.",
].join(' ')

/** The note on a turn about one skill ("Ask the Assistant to change it"). */
export const helperSkillNote = (id: string): string => `This is about the skill ${id}: its current file is skills/${id}/SKILL.md.`

/** Why a SKILL.md can't be saved as it is, or null. */
export function skillProblem(id: string, content: string): string | null {
  if (!validId(id) || id.includes(':')) return 'A skill id is letters, digits, dots, dashes or underscores'
  if (content.length > 200_000) return 'That skill is too big'
  const fm = frontmatter(content)
  if (!/^---\r?\n/.test(content) || !fm.description?.trim()) return 'A skill starts with frontmatter that has a description'
  return null
}

export interface StoredTest {
  id: string
  title: string
  renamed?: boolean
  agent: string
  engine: string
  model: string
  effort: Effort
  folder: string | null
  skills: Overrides
  mcps: Overrides
  /** Skills the Assistant panel made or changed since the test began. */
  fresh: string[]
  messages: PlaygroundMessage[]
  sessionId: string | null
  /** The setup the session started with (setupKey); another one starts a new session. */
  sessionSetup: string | null
  /** The engine's last measure of the context in use. */
  measured: number | null
  createdAt: string
  updatedAt: string
}

export interface StoredHelper {
  id: string
  test: string | null
  messages: PlaygroundMessage[]
  sessionId: string | null
  updatedAt: string
}

export interface PlaygroundState {
  tests: StoredTest[]
  helpers: StoredHelper[]
  /** Tool-list sizes of MCP servers, by id, with a fingerprint of the server they were read from. */
  mcpSizes: Record<string, { tokens: number; key: string }>
}
