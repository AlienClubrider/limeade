// The engines' own session files, read (never written) for Insights: Claude Code's transcripts
// (<claude home>/projects/<folder>/<session>.jsonl) and Codex's rollouts
// (<codex home>/sessions/YYYY/MM/DD/rollout-…-<session>.jsonl). They hold what ACP leaves out: each model
// call's tokens, and what a new session was started with. Only sizes and numbers are taken, never text.

import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { CHARS_PER_TOKEN, type ContextPart } from '../domain/context-budget.ts'
import type { CallUsage } from '../domain/trace-turn.ts'
import type { CallTokens, SessionRecord, SessionRecords, StartupContext } from '../ports.ts'

/** More than this to read for one turn: skipped (a turn's own part is far smaller). */
const MAX_READ = 32 * 1024 * 1024

export interface SessionFilesOptions {
  claudeHome: string
  codexHome: string
  now?: () => number
}

export class SessionFiles implements SessionRecords {
  private o: SessionFilesOptions
  private found = new Map<string, string>()
  constructor(o: SessionFilesOptions) {
    this.o = o
  }

  async mark(engine: string, sessionId: string): Promise<number> {
    const file = await this.file(engine, sessionId)
    if (!file) return 0
    try {
      return (await stat(file)).size
    } catch {
      return 0
    }
  }

  async read(engine: string, sessionId: string, from: number): Promise<SessionRecord | null> {
    const file = await this.file(engine, sessionId)
    if (!file) return null
    const lines = await readFrom(file, from)
    if (!lines) return null
    return engine === 'codex' ? codexRecord(lines, from === 0) : claudeRecord(lines, from === 0)
  }

  private async file(engine: string, sessionId: string): Promise<string | null> {
    if (!/^[\w-]{8,80}$/.test(sessionId) || (engine !== 'claude' && engine !== 'codex')) return null
    const key = `${engine}:${sessionId}`
    const known = this.found.get(key)
    if (known) return known
    const file = engine === 'claude' ? await this.claudeFile(sessionId) : await this.codexFile(sessionId)
    if (file) this.found.set(key, file)
    return file
  }

  private async claudeFile(sessionId: string): Promise<string | null> {
    const projects = join(this.o.claudeHome, 'projects')
    let dirs: string[]
    try {
      dirs = await readdir(projects)
    } catch {
      return null
    }
    for (const d of dirs) {
      const f = join(projects, d, `${sessionId}.jsonl`)
      if (await exists(f)) return f
    }
    return null
  }

  /** In the day folders around now (local and UTC dates both, three days back). */
  private async codexFile(sessionId: string): Promise<string | null> {
    const now = this.o.now?.() ?? Date.now()
    const days = new Set<string>()
    for (let back = -1; back <= 3; back++) {
      const d = new Date(now - back * 86_400_000)
      const p = (n: number) => String(n).padStart(2, '0')
      days.add(`${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`)
      days.add(`${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}`)
    }
    for (const day of days) {
      const dir = join(this.o.codexHome, 'sessions', day)
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      const name = names.find((n) => n.startsWith('rollout-') && n.endsWith(`-${sessionId}.jsonl`))
      if (name) return join(dir, name)
    }
    return null
  }
}

async function exists(f: string): Promise<boolean> {
  try {
    return (await stat(f)).isFile()
  } catch {
    return false
  }
}

/** Whole lines from a byte offset on (a partly written last line is left for later). */
async function readFrom(file: string, from: number): Promise<string[] | null> {
  let fh
  try {
    fh = await open(file, 'r')
    const size = (await fh.stat()).size
    if (size <= from) return []
    if (size - from > MAX_READ) return null
    const buf = Buffer.alloc(size - from)
    await fh.read(buf, 0, buf.length, from)
    const text = buf.toString('utf8')
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean)
  } catch {
    return null
  } finally {
    await fh?.close()
  }
}

function parse(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
const size = (v: unknown) => (v == null ? 0 : typeof v === 'string' ? v.length : JSON.stringify(v).length)

function startupFrom(chars: Partial<Record<ContextPart | 'other', number>>, tokens: number | null): StartupContext | null {
  const parts: StartupContext['parts'] = {}
  for (const [k, n] of Object.entries(chars)) if (n) parts[k as ContextPart] = Math.ceil(n / CHARS_PER_TOKEN)
  return Object.keys(parts).length || tokens ? { tokens, parts } : null
}

/** Which start-up kind a Claude Code transcript attachment is. */
const CLAUDE_KIND: Record<string, ContextPart> = {
  environment: 'base', model: 'base', date: 'base', session_context: 'base',
  deferred_tools_delta: 'tools', agent_listing_delta: 'tools',
  skill_listing: 'skills',
  mcp_instructions_delta: 'instructions',
}

/**
 * A Claude Code transcript's part: each main-thread model call's tokens (the last entry of each message id
 * has its final count) and, read from the start, the first call's prompt split by kind: the system prompt,
 * tool schemas, the skill list, instructions (MCP servers' and memory files) and the first message.
 */
export function claudeRecord(lines: readonly string[], fromStart: boolean): SessionRecord {
  const calls = new Map<string, CallUsage>()
  const chars: Partial<Record<ContextPart, number>> = {}
  const add = (k: ContextPart, n: number) => (chars[k] = (chars[k] ?? 0) + n)
  let first: CallUsage | null = null
  let seenTools = false
  let seenSystem = false
  for (const line of lines) {
    const m = parse(line)
    if (!m || m.isSidechain) continue
    if (m.type === 'assistant' && m.message?.id && m.message.usage) {
      const u = m.message.usage
      const cached = num(u.cache_read_input_tokens)
      const cacheWrite = num(u.cache_creation_input_tokens)
      const usage: CallTokens = { in: num(u.input_tokens) + cached + cacheWrite, out: num(u.output_tokens), cached, cacheWrite }
      if (typeof u.output_tokens_details?.thinking_tokens === 'number') usage.thinking = u.output_tokens_details.thinking_tokens
      const c: CallUsage = { call: m.message.id, at: Date.parse(m.timestamp) || 0, usage, ...(typeof m.message.model === 'string' ? { model: m.message.model } : {}) }
      calls.set(c.call!, c)
      first ??= c
      continue
    }
    // What the first call was given: only what came before it.
    if (!fromStart || first) continue
    if (m.type === 'attachment') {
      const a = m.attachment ?? {}
      if (a.type === 'prompt_snapshot' && !seenSystem) {
        seenSystem = true
        add('base', (a.systemPrompt ?? []).reduce((n: number, s: unknown) => n + size(s), 0))
      } else if (a.type !== 'prompt_snapshot') add(CLAUDE_KIND[a.type] ?? 'instructions', size(m.rendered))
    } else if (m.type === 'api-request-shape' && !seenTools) {
      seenTools = true
      add('tools', size(m.shape?.tools))
    } else if (m.type === 'user') add('history', size(m.message?.content))
  }
  return { calls: [...calls.values()], startup: fromStart ? startupFrom(chars, first?.usage.in ?? null) : null }
}

/** Which start-up kind a Codex rollout's context item is ("host_skills.instructions", "environments.environment_context"). */
function codexKind(kind: string): ContextPart {
  if (/skill/.test(kind)) return 'skills'
  if (/environment/.test(kind)) return 'base'
  if (/^user\.text/.test(kind)) return 'history'
  return 'instructions'
}

/**
 * A Codex rollout's part: each response's tokens (token_usage_record; older rollouts only have the running
 * token_count events) and, read from the start, the first call's prompt by kind: base instructions, the
 * environment, skills, other instructions and the first message. Codex's tool schemas aren't in the rollout:
 * whatever the measured total holds beyond the rest is theirs.
 */
export function codexRecord(lines: readonly string[], fromStart: boolean): SessionRecord {
  const records: CallUsage[] = []
  const counts: CallUsage[] = []
  const chars: Partial<Record<ContextPart, number>> = {}
  const add = (k: ContextPart, n: number) => (chars[k] = (chars[k] ?? 0) + n)
  let model: string | undefined
  let window: number | undefined
  let lastTotal = -1
  let asked = false
  const tokensOf = (u: any): CallTokens => ({
    in: num(u.input_tokens), out: num(u.output_tokens), cached: num(u.cached_input_tokens), cacheWrite: num(u.cache_write_input_tokens), thinking: num(u.reasoning_output_tokens),
  })
  const call = (at: number, usage: CallTokens, id?: string): CallUsage => ({
    at, usage, contextUsed: usage.in + usage.out, ...(id ? { call: id } : {}), ...(model ? { model } : {}), ...(window ? { contextWindow: window } : {}),
  })
  for (const line of lines) {
    const m = parse(line)
    const p = m?.payload
    if (!p) continue
    const at = Date.parse(m.timestamp) || 0
    if (m.type === 'turn_context' && typeof p.model === 'string') model = p.model
    else if (m.type === 'event_msg' && typeof p.model_context_window === 'number') window = p.model_context_window
    else if (m.type === 'token_usage_record' && p.usage) records.push(call(at, tokensOf(p.usage), typeof p.response_id === 'string' ? p.response_id : undefined))
    else if (m.type === 'event_msg' && p.type === 'token_count' && p.info?.last_token_usage) {
      if (typeof p.info.model_context_window === 'number') window = p.info.model_context_window
      const total = num(p.info.total_token_usage?.total_tokens)
      if (total !== lastTotal) counts.push(call(at, tokensOf(p.info.last_token_usage)))
      lastTotal = total
    } else if (fromStart && !asked && m.type === 'session_meta') add('base', size(p.base_instructions?.text))
    else if (fromStart && !asked && m.type === 'response_item' && p.type === 'message') {
      const kinds: string[] = p.internal_chat_message_metadata_passthrough?.content_item_kinds ?? []
      ;(p.content ?? []).forEach((c: any, i: number) => add(codexKind(kinds[i] ?? (p.role === 'user' ? 'user.text' : '')), size(c?.text)))
      if (kinds.includes('user.text') || (!kinds.length && p.role === 'user')) asked = true
    }
  }
  const calls = records.length ? records : counts
  // A window learnt late still belongs to every call.
  if (window) for (const c of calls) c.contextWindow ??= window
  let startup = fromStart ? startupFrom(chars, calls[0]?.usage.in ?? null) : null
  if (startup?.tokens) {
    const known = Object.values(startup.parts).reduce((n, v) => n + (v ?? 0), 0)
    if (startup.tokens > known) startup = { ...startup, parts: { ...startup.parts, other: startup.tokens - known } }
  }
  return { calls, startup }
}
