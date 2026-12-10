// Everything a Playground test sends its engine, row by row, and how each number is known: the engine's own
// count, a measure the engine reported, an estimate from text length, not sent at all, or not known. The rows
// always add up to the total; where the engine's measured total and the rows differ, a row says by how much.
// docs/designs/playground-context-truth.md.

import { CHARS_PER_TOKEN } from './context-budget.ts'

/** rest: a measured total minus the rows (may be below 0), kept apart so no other group ever sums below 0. */
export type ContextGroup = 'always' | 'mcps' | 'skills' | 'chat' | 'rest'
export const CONTEXT_GROUPS: readonly ContextGroup[] = ['always', 'mcps', 'skills', 'chat']

/**
 * engine: the engine's own count of that piece. measured: from token use the engine reported. estimate: text
 * length ÷ 3. rest: a measured total minus the rows above it. not-sent: the engine doesn't get it. unknown: no
 * figure (the basis says why).
 */
export type RowHow = 'engine' | 'measured' | 'estimate' | 'rest' | 'not-sent' | 'unknown'

export interface ContextRow {
  id: string
  group: ContextGroup
  label: string
  /** Null: not known (how is 'unknown'). May be below 0 only on a 'rest' row. */
  tokens: number | null
  how: RowHow
  /** What the number is based on, in words for the screen. */
  basis: string
}

export interface Context {
  /** Null: the model's window isn't known (the bar shows tokens only). */
  window: number | null
  windowBasis: string
  used: number
  percent: number | null
  parts: Record<ContextGroup, number>
  /** The total is a figure the engine gave (its own count or its reported use), not a sum of estimates. */
  measured: boolean
  rows: ContextRow[]
}

export const estimateTokens = (chars: number): number => Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN)
const ESTIMATE = `estimated from its length (${CHARS_PER_TOKEN} characters a token)`

// ---------- the window ----------

/**
 * A model's context window: what the engine reports, else its definition's, else what Claude Code's model ids
 * say ("[1m]"); else unknown. Never a guess.
 */
export function windowFor(o: { modelId: string; engineLabel: string; reported?: { tokens: number; basis: string } | null; defined?: number | null }): { tokens: number | null; basis: string } {
  if (o.reported && o.reported.tokens > 0) return { tokens: o.reported.tokens, basis: o.reported.basis }
  if (o.defined && o.defined > 0) return { tokens: o.defined, basis: `from ${o.engineLabel}'s agent definition` }
  if (/\[1m\]$/i.test(o.modelId)) return { tokens: 1_000_000, basis: 'a [1m] model: 1M tokens' }
  return { tokens: null, basis: `${o.engineLabel} hasn't said yet; it's known after the first reply or from the agent definition's models[].window` }
}

// ---------- Claude Code's own report (/context) ----------

export interface ClaudeReport {
  total: number
  window: number
  systemPrompt: number
  systemTools: number
  deferredTools: number
  customAgents: number
  mcpTools: number
  mcpDeferred: number
  mcpInstructions: number
  mcpByServer: { server: string; tokens: number; tools: number }[]
  memoryFiles: { path: string; tokens: number }[]
  skills: { name: string; source: string; tokens: number }[]
  skillsTotal: number
  messages: number
}

const CATEGORY: Record<string, keyof ClaudeReport> = {
  system_prompt: 'systemPrompt', 'system prompt': 'systemPrompt',
  system_tools: 'systemTools', 'system tools': 'systemTools',
  system_tools_deferred: 'deferredTools', 'system tools (deferred)': 'deferredTools',
  custom_agents: 'customAgents', 'custom agents': 'customAgents',
  mcp_tools: 'mcpTools', 'mcp tools': 'mcpTools',
  mcp_tools_deferred: 'mcpDeferred', 'mcp tools (deferred)': 'mcpDeferred',
  mcp_instructions: 'mcpInstructions', 'mcp server instructions': 'mcpInstructions',
  skills: 'skills', messages: 'messages', memory_files: 'memoryFiles', 'memory files': 'memoryFiles',
}

/** Claude Code's `context_usage` (the structured twin of /context), or null when it isn't one. */
export function parseClaudeReport(raw: unknown): ClaudeReport | null {
  const r = raw as Record<string, any> | null
  if (!r || typeof r.total_tokens !== 'number' || !Array.isArray(r.categories)) return null
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const out: ClaudeReport = {
    total: num(r.total_tokens), window: num(r.raw_max_tokens), systemPrompt: 0, systemTools: 0, deferredTools: 0, customAgents: 0,
    mcpTools: 0, mcpDeferred: 0, mcpInstructions: 0, mcpByServer: [], memoryFiles: [], skills: [], skillsTotal: 0, messages: 0,
  }
  for (const c of r.categories as any[]) {
    const key = CATEGORY[String(c?.id ?? '').toLowerCase()] ?? CATEGORY[String(c?.name ?? '').toLowerCase()]
    if (!key) continue
    if (key === 'skills') out.skillsTotal += num(c.tokens)
    else if (key !== 'memoryFiles') (out[key] as number) += num(c.tokens)
  }
  const servers = new Map<string, { tokens: number; tools: number }>()
  for (const t of Array.isArray(r.mcp_tools) ? r.mcp_tools : []) {
    const s = String(t?.server_name ?? t?.serverName ?? '?')
    const v = servers.get(s) ?? { tokens: 0, tools: 0 }
    servers.set(s, { tokens: v.tokens + num(t?.tokens), tools: v.tools + 1 })
  }
  out.mcpByServer = [...servers].map(([server, v]) => ({ server, ...v }))
  out.memoryFiles = (Array.isArray(r.memory_files) ? r.memory_files : []).map((m: any) => ({ path: String(m?.path ?? ''), tokens: num(m?.tokens) }))
  out.skills = (Array.isArray(r.skills) ? r.skills : []).map((s: any) => ({ name: String(s?.name ?? ''), source: String(s?.source ?? ''), tokens: num(s?.tokens) }))
  return out
}

// ---------- the rows ----------

export interface LedgerInput {
  engineLabel: string
  window: { tokens: number | null; basis: string }
  /**
   * The engine's own share (its system prompt and built-in tools) as measured on an empty test; null: not
   * measured yet (`baseProblem` says why, else it's being measured).
   */
  base: { tokens: number; basis: string; how: 'engine' | 'measured' } | null
  baseProblem?: string | null
  /** Claude Code's own report on this test's setup and chat; null for other engines, or before it's in. */
  report: ClaudeReport | null
  /**
   * Claude Code's real first call minus its own report (it doesn't itemise everything); null until a test's
   * first reply has shown it.
   */
  gap?: { tokens: number; basis: string } | null
  note: { tokens: number }
  role: { name: string; tokens: number; sent: boolean; notSentWhy?: string }
  /** Null: the engine runs with its own MCPs and skills, counted in its base. */
  mcps: { id: string; name: string; tokens: number; measured: boolean }[] | null
  skills: { id: string; name: string; listTokens: number; tokens: number; used: boolean }[] | null
  /** The chat in order; a reply's `contextAdded` is the growth in the engine's count over its turn. */
  messages: { role: string; text: string; contextAdded?: number }[]
  /** The engine's reported use at its last model call; null when it reports none. */
  measured: number | null
  /** Why there's no measure of the chat (an engine that reports tokens only per turn). */
  measuredWhy?: string
}

const short = (text: string, n = 40) => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** The chat as rows: one a turn (your message and its reply), by the growth the engine reported, else estimated. */
function chatRows(i: LedgerInput): ContextRow[] {
  const rows: ContextRow[] = []
  let user: string | null = null
  let n = 0
  for (const m of i.messages) {
    if (m.role === 'user') {
      if (user !== null) rows.push(turnRow(++n, user, null, i.engineLabel))
      user = m.text
    } else if (m.role === 'assistant') {
      rows.push(turnRow(++n, user ?? '', m, i.engineLabel))
      user = null
    }
  }
  if (user !== null) rows.push(turnRow(++n, user, null, i.engineLabel))
  return rows
}

function turnRow(n: number, user: string, reply: { text: string; contextAdded?: number } | null, engine: string): ContextRow {
  const label = `Turn ${n}: “${short(user)}”`
  if (reply?.contextAdded != null) {
    return { id: `turn:${n}`, group: 'chat', label, tokens: reply.contextAdded, how: 'measured', basis: `growth in ${engine}'s reported use over this turn: your message, tool calls and results, and the reply` }
  }
  const chars = user.length + (reply?.text.length ?? 0)
  return { id: `turn:${n}`, group: 'chat', label, tokens: estimateTokens(chars), how: 'estimate', basis: `${reply ? 'your message and the reply' : 'your message'}, ${ESTIMATE}${reply ? '; tool calls and results not counted' : ''}` }
}

function sum(rows: readonly ContextRow[]): number {
  return rows.reduce((n, r) => n + (r.tokens ?? 0), 0)
}

/** Claude Code with its own report: its rows, the role and note split out of the system prompt by length. */
function claudeRows(i: LedgerInput, r: ClaudeReport): ContextRow[] {
  const own = "Claude Code's own count (/context)"
  const rows: ContextRow[] = []
  const role = i.role.sent ? i.role.tokens : 0
  const rest = r.systemPrompt - role - i.note.tokens
  if (rest >= 0) {
    rows.push({ id: 'engine:prompt', group: 'always', label: `${i.engineLabel} system prompt`, tokens: rest, how: 'rest', basis: `${own} of the system prompt (${r.systemPrompt.toLocaleString('en-US')}) minus the role and the Playground note below${role ? "; the role replaces Claude Code's default prompt" : ''}` })
    if (role) rows.push({ id: 'role', group: 'always', label: `${i.role.name} instructions`, tokens: role, how: 'estimate', basis: `the role's file, ${ESTIMATE}; part of the system prompt` })
    rows.push({ id: 'note', group: 'always', label: 'Playground note', tokens: i.note.tokens, how: 'estimate', basis: `"you're in a scratch folder…", ${ESTIMATE}; part of the system prompt` })
  } else {
    rows.push({ id: 'engine:prompt', group: 'always', label: `System prompt${role ? `: ${i.role.name}, ` : ': '}Playground note and environment`, tokens: r.systemPrompt, how: 'engine', basis: `${own}; too small to split by length` })
  }
  rows.push({ id: 'engine:tools', group: 'always', label: 'Built-in tools', tokens: r.systemTools, how: 'engine', basis: `${own}${r.deferredTools ? `; ${r.deferredTools.toLocaleString('en-US')} more tokens of tools load only when searched for` : ''}` })
  if (r.customAgents) rows.push({ id: 'engine:agents', group: 'always', label: 'Subagent list', tokens: r.customAgents, how: 'engine', basis: own })
  for (const m of r.memoryFiles) rows.push({ id: `memory:${m.path}`, group: 'always', label: `Memory file ${m.path.split('/').pop()}`, tokens: m.tokens, how: 'engine', basis: own })
  // MCP tools: per server while all of them are loaded; otherwise what's loaded in one row, the rest only on search.
  const listed = r.mcpByServer.reduce((n, s) => n + s.tokens, 0)
  if (r.mcpTools > 0 && Math.abs(listed - r.mcpTools) <= r.mcpByServer.length) {
    for (const s of r.mcpByServer) rows.push({ id: `mcp:${s.server}`, group: 'mcps', label: s.server, tokens: s.tokens, how: 'engine', basis: `${own}: ${s.tools} tool${s.tools === 1 ? '' : 's'}` })
  } else if (r.mcpTools > 0 || r.mcpByServer.length) {
    const names = r.mcpByServer.map((s) => s.server).join(', ')
    rows.push({ id: 'mcp:tools', group: 'mcps', label: 'MCP tools', tokens: r.mcpTools, how: 'engine', basis: `${own} of the tools loaded now (${names})${r.mcpDeferred ? `; ${r.mcpDeferred.toLocaleString('en-US')} more load only when searched for` : ''}` })
  }
  if (r.mcpInstructions) rows.push({ id: 'mcp:instructions', group: 'mcps', label: 'MCP server instructions', tokens: r.mcpInstructions, how: 'engine', basis: own })
  const skillNames = new Set(r.skills.map((s) => s.name))
  for (const s of r.skills) {
    const builtIn = /built-?in/i.test(s.source)
    rows.push({ id: `skill:${s.name}`, group: 'skills', label: builtIn ? `${s.name} (built into Claude Code)` : s.name, tokens: s.tokens, how: 'engine', basis: `${own}: its name and description in the skill list${builtIn ? "; can't be switched off here" : ''}` })
  }
  const listedSkills = sum(rows.filter((x) => x.group === 'skills'))
  if (r.skillsTotal - listedSkills > 0) rows.push({ id: 'skill:rest', group: 'skills', label: 'Skill list, rest', tokens: r.skillsTotal - listedSkills, how: 'engine', basis: `${own}: the list's own text` })
  // Skills switched on that Claude Code didn't list (a bad file, say): said, not hidden.
  for (const s of i.skills ?? []) if (!skillNames.has(s.id)) rows.push({ id: `skill:${s.id}`, group: 'skills', label: s.name, tokens: 0, how: 'unknown', basis: "on in this test, but Claude Code didn't list it" })
  // What Claude Code adds to the first message (its own notes: lists, date…): not in its breakdown before a chat
  // starts, counted in its messages after. Known from a first reply: its real first call minus its breakdown.
  const gap = i.gap?.tokens ?? null
  rows.push(gap !== null
    ? { id: 'gap', group: 'always', label: "Claude Code's notes with the first message", tokens: gap, how: 'measured', basis: i.gap!.basis }
    : { id: 'gap', group: 'always', label: "Claude Code's notes with the first message", tokens: i.messages.length ? 0 : null, how: 'unknown', basis: i.messages.length ? 'inside the rest of the chat below; not measured apart yet' : "not in Claude Code's breakdown before a chat starts; known after this model's first reply" })
  const turns = chatRows(i)
  rows.push(...turns)
  // Before a chat, its Messages count is only the /context request itself, which is never sent: left out.
  if (turns.length) {
    const chatLeft = r.messages - (gap ?? 0) - sum(turns)
    if (chatLeft !== 0) rows.push({ id: 'chat:rest', group: chatLeft < 0 ? 'rest' : 'chat', label: 'Rest of the chat', tokens: chatLeft, how: 'rest', basis: `${own} of the messages (${r.messages.toLocaleString('en-US')}) minus the notes and the turns above` })
  }
  return rows
}

/** Any engine without its own report: the measured base, then each piece sent, then the measure's remainder. */
function otherRows(i: LedgerInput): ContextRow[] {
  const rows: ContextRow[] = []
  const ownSetup = i.mcps === null ? ', and its own MCPs and skills' : ''
  if (i.base) rows.push({ id: 'engine', group: 'always', label: `${i.engineLabel} system prompt and tools${ownSetup}`, tokens: i.base.tokens, how: i.base.how, basis: i.base.basis })
  else rows.push({ id: 'engine', group: 'always', label: `${i.engineLabel} system prompt and tools${ownSetup}`, tokens: null, how: 'unknown', basis: i.baseProblem ?? 'Measuring: one small turn in an empty test' })
  if (i.role.sent) rows.push({ id: 'role', group: 'always', label: `${i.role.name} instructions`, tokens: i.role.tokens, how: 'estimate', basis: `the role's file, ${ESTIMATE}` })
  else rows.push({ id: 'role', group: 'always', label: `${i.role.name} instructions`, tokens: 0, how: 'not-sent', basis: i.role.notSentWhy ?? `${i.engineLabel} doesn't get the role's instructions in a test yet` })
  rows.push({ id: 'note', group: 'always', label: 'Playground note', tokens: i.note.tokens, how: 'estimate', basis: `"you're in a scratch folder…", ${ESTIMATE}` })
  for (const m of i.mcps ?? []) {
    rows.push({ id: `mcp:${m.id}`, group: 'mcps', label: m.name, tokens: m.tokens, how: 'estimate', basis: m.measured ? `its tool list as the server gave it, ${ESTIMATE}` : "its tool list hasn't been read yet: a guess" })
  }
  for (const s of i.skills ?? []) {
    rows.push({ id: `skill:${s.id}`, group: 'skills', label: s.name, tokens: s.used ? s.tokens : s.listTokens, how: 'estimate', basis: s.used ? `used in this chat: the whole SKILL.md, ${ESTIMATE}` : `its name and description in the skill list, ${ESTIMATE}` })
  }
  rows.push(...chatRows(i))
  // No base, but a measure: the engine's row is what the measure leaves once the rest is taken out.
  if (!i.base && i.measured !== null) {
    const engine = rows[0]!
    const left = i.measured - sum(rows)
    // Below 0 the estimates are too high: the engine's row stays at 0 and the difference gets its own row.
    if (left < 0) rows.push({ id: 'rest', group: 'rest', label: 'Not itemised', tokens: left, how: 'rest', basis: `${i.engineLabel}'s reported use at its last call (${i.measured.toLocaleString('en-US')}) minus the rows above: the estimates are that much too high` })
    Object.assign(engine, { tokens: Math.max(0, left), how: 'rest', basis: `${i.engineLabel}'s reported use at its last call (${i.measured.toLocaleString('en-US')}) minus the rows below; holds its tool calls and results too, as its own share isn't measured${i.baseProblem ? ` (${i.baseProblem})` : ''}` })
    return rows
  }
  if (i.measured !== null && i.base) {
    const left = i.measured - sum(rows)
    if (left !== 0) rows.push({ id: 'rest', group: 'rest', label: 'Not itemised', tokens: left, how: 'rest', basis: `${i.engineLabel}'s reported use at its last call (${i.measured.toLocaleString('en-US')}) minus the rows above${left < 0 ? ': the estimates are that much too high' : ''}` })
  } else if (i.measuredWhy && i.messages.length) {
    rows.push({ id: 'rest', group: 'chat', label: 'Tool calls and results', tokens: null, how: 'unknown', basis: i.measuredWhy })
  }
  return rows
}

/** A test's context, row by row. */
export function contextLedger(i: LedgerInput): Context {
  const rows = i.report ? claudeRows(i, i.report) : otherRows(i)
  const parts = { always: 0, mcps: 0, skills: 0, chat: 0, rest: 0 }
  for (const r of rows) parts[r.group] += r.tokens ?? 0
  const used = Math.max(0, sum(rows))
  const measured = !!i.report || i.measured !== null
  const w = i.window.tokens
  return { window: w, windowBasis: i.window.basis, used, percent: w ? Math.min(100, Math.round((used / w) * 100)) : null, parts, measured, rows }
}

// ---------- measuring an engine's own share ----------

/** What a probe turn asks: as little as possible. */
export const PROBE_PROMPT = 'Reply with the single word: ok'

/** How long a measured base is kept before it's measured again. */
export const BASE_KEEP_DAYS = 30

export interface StoredBase {
  tokens: number
  how: 'engine' | 'measured'
  basis: string
  at: string
  /** The window the engine reported while measuring, if it did. */
  window?: number | null
  /** Claude Code: its real first call minus its own report, from a test's first reply. */
  gap?: number | null
  gapAt?: string | null
}

export const baseKey = (engine: string, model: string): string => `${engine} ${model}`

export const baseFresh = (b: StoredBase | undefined, now: number): b is StoredBase => !!b && now - Date.parse(b.at) < BASE_KEEP_DAYS * 86_400_000

/**
 * A probe's first call, as the engine's base: its reported use minus what the probe itself sent (the note and
 * the prompt, estimated). Null when the engine reported nothing.
 */
export function baseFromProbe(firstCall: number | null, note: number, engineLabel: string, at: string, via: string): StoredBase | null {
  if (firstCall === null || firstCall <= 0) return null
  const own = Math.max(0, firstCall - note - estimateTokens(PROBE_PROMPT.length))
  const day = at.slice(0, 10)
  return { tokens: own, how: 'measured', at, basis: `measured ${day}: ${engineLabel}'s ${via} on an empty test (${firstCall.toLocaleString('en-US')}), minus the note and the one-line prompt` }
}
