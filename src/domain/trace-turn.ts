// One agent turn as Insights spans: the turn, its model calls (LLM), its tool calls and skill loads (TOOL),
// worked out from what the engine said when (ports.ts TraceSignal), or from the plain reply events of an
// engine that says less. Pure: spans go out through `write`; the caller adds the time and the store.
//
// Model calls are inferred: one runs from when its input was ready (the turn's start, or the last running
// tool's end) until the agent named a tool or the turn ended. A new message id starts a new call.

import { stepFor, type Step } from './chat.ts'
import { maskSecrets } from './secret-mask.ts'
import type { SpanInput, SpanStatus, TextRef, ToolCategory } from './traces.ts'
import type { CallTokens, EngineEvent, TraceSignal } from '../ports.ts'

const DETAIL_MAX = 200
/** How much of a model call's words is kept, for its row's gist ("Developer: “Found it, the …”"). */
const SAYS_MAX = 80

/** Who and where: copied onto the turn span and its model calls. */
export interface TurnContext {
  traceId: string
  /** The turn span; every span below it has an id starting with it. */
  spanId: string
  parentId: string | null
  engine?: string | null
  model?: string | null
  role?: string | null
  effort?: string | null
}

/** One model call's tokens as an engine's own files keep them (Claude's transcript, Codex's rollout). */
export interface CallUsage {
  /** The call's message id, when the engine streams it too (Claude). */
  call?: string
  model?: string
  at: number
  usage: CallTokens
  /** Context in use after the call, when the record says it better than the stream (Codex). */
  contextUsed?: number
  contextWindow?: number
}

interface Llm {
  spanId: string
  start: number
  end: number | null
  call?: string
  ttft?: boolean
  /** Its first words so far (raw), and whether the gist has been written. */
  says?: string
  said?: boolean
}

export class TurnTrace {
  readonly ctx: TurnContext
  private write: (s: SpanInput) => void
  /** A model call is owed from this time (its input is ready) and hasn't been seen yet. */
  private owedFrom: number | null = null
  private llm: Llm | null = null
  private llms: Llm[] = []
  private running = new Map<string, { spanId: string; start: number; detail: string | null }>()
  private usage: { used: number; size: number; model?: string } | null = null
  private turnTokens: CallTokens | null = null
  private signals = false
  private fallbackTool: string | null = null
  private steps = 0
  /** Words that came before their call showed (the engine's signal comes a moment later). */
  private saysPending = ''
  private model: string | null
  private ended = false

  constructor(ctx: TurnContext, write: (s: SpanInput) => void) {
    this.ctx = ctx
    this.write = write
    this.model = ctx.model ?? null
  }

  private id(suffix: string): string {
    return `${this.ctx.spanId}/${suffix}`
  }

  private who(): Pick<SpanInput, 'engine' | 'model' | 'role' | 'effort'> {
    return { engine: this.ctx.engine ?? null, model: this.model, role: this.ctx.role ?? null, effort: this.ctx.effort ?? null }
  }

  /** The turn starts: its span, and the first model call is owed from now. */
  begin(at: number, extra: Partial<SpanInput> = {}): void {
    this.owedFrom = at
    this.write({ traceId: this.ctx.traceId, spanId: this.ctx.spanId, parentId: this.ctx.parentId, kind: 'CHAIN', op: 'turn', name: 'Turn', start: at, end: null, status: 'unset', ...this.who(), ...extra })
  }

  /** The model the engine said it ran (Claude's "claude-opus-5-5" for "opus"), when it said. */
  get reportedModel(): string | null {
    return this.model !== (this.ctx.model ?? null) ? this.model : null
  }

  /** Whether the engine sends signals (then the reply events are left alone). */
  get detailed(): boolean {
    return this.signals
  }

  signal(s: TraceSignal): void {
    if (this.ended && s.type !== 'tokens') return
    this.signals = true
    switch (s.type) {
      case 'output': return this.output(s.at, s.call)
      case 'tool': return this.toolStart(s.at, s.id, s.name, s.input, s.inputAt)
      case 'tool_end': return this.toolEnd(s.at, s.id, s.ok ? 'ok' : 'error', s.exitCode ?? null)
      case 'usage': return this.onUsage(s.used, s.size, s.model)
      case 'tokens':
        if (s.scope === 'turn') this.turnTokens = s.usage
        else this.applyCall({ call: s.call, model: s.model, at: s.at, usage: s.usage })
        return
    }
  }

  /** The reply's own events, for an engine that sends no signals: output, and each step as a tool until the next thing. */
  event(e: EngineEvent, at: number): void {
    if (this.ended) return
    if (this.signals) return e.type === 'text' ? this.say(e.text) : undefined
    if (e.type === 'text') {
      this.endFallbackTool(at)
      this.output(at)
      this.say(e.text)
    } else if (e.type === 'step') {
      this.endFallbackTool(at)
      const id = `s${++this.steps}`
      const { name, input } = toolOfStep(e.step)
      this.toolStart(at, id, name, input)
      this.fallbackTool = id
    }
  }

  private endFallbackTool(at: number) {
    if (this.fallbackTool) this.toolEnd(at, this.fallbackTool, 'unset', null)
    this.fallbackTool = null
  }

  private output(at: number, call?: string) {
    if (this.llm && call && this.llm.call && call !== this.llm.call) this.closeLlm(at)
    if (!this.llm) {
      const start = this.owedFrom ?? this.llms.at(-1)?.end ?? at
      this.openLlm(start, call)
    }
    const llm = this.llm!
    if (call && !llm.call) {
      llm.call = call
      this.write({ traceId: this.ctx.traceId, spanId: llm.spanId, attrs: this.llmAttrs(llm) })
    }
    if (!llm.ttft) {
      llm.ttft = true
      this.write({ traceId: this.ctx.traceId, spanId: llm.spanId, ttftMs: Math.max(0, at - llm.start) })
    }
  }

  /**
   * The model's words: the first few are kept (masked) as its call's gist, so its row says what it said.
   * Only that, never the reply: the gist is cut at SAYS_MAX and returned only with text=1, like commands.
   */
  private say(text: string) {
    const llm = this.llm
    if (!llm) {
      if (this.saysPending.length < SAYS_MAX * 2) this.saysPending += text
      return
    }
    if (llm.said) return
    llm.says = (llm.says ?? '') + text
    if (gist(llm.says).length >= SAYS_MAX) this.writeSays(llm)
  }

  private writeSays(llm: Llm) {
    if (llm.said || !llm.says || !gist(llm.says)) return
    llm.said = true
    this.write({ traceId: this.ctx.traceId, spanId: llm.spanId, attrs: this.llmAttrs(llm) })
  }

  /** A model call's attrs, whole (they're written whole): its message id and its gist. */
  private llmAttrs(llm: Llm, more?: SpanInput['attrs']): NonNullable<SpanInput['attrs']> {
    return { ...(llm.call ? { call: llm.call } : {}), ...(llm.said && llm.says ? { says: gist(llm.says) } : {}), ...more }
  }

  private openLlm(start: number, call?: string): Llm {
    const llm: Llm = { spanId: this.id(`llm:${this.llms.length + 1}`), start, end: null, ...(call ? { call } : {}) }
    if (this.saysPending) {
      llm.says = this.saysPending
      this.saysPending = ''
    }
    this.llm = llm
    this.llms.push(llm)
    this.owedFrom = null
    this.write({
      traceId: this.ctx.traceId, spanId: llm.spanId, parentId: this.ctx.spanId, kind: 'LLM', op: 'llm', name: 'Model call', start, end: null, status: 'unset',
      ...this.who(), ...(call ? { attrs: { call } } : {}),
    })
    // Context the engine reported before the call showed (Claude says it as the call starts).
    if (this.usage) this.writeUsage(llm)
    return llm
  }

  private closeLlm(at: number) {
    const llm = this.llm
    if (!llm) return
    llm.end = Math.max(at, llm.start)
    this.llm = null
    this.writeSays(llm)
    this.write({ traceId: this.ctx.traceId, spanId: llm.spanId, end: llm.end, status: 'ok' })
  }

  private toolStart(at: number, id: string, name: string, input: Record<string, unknown>, inputAt?: number) {
    const known = this.running.get(id)
    // Said again with its input filled in: only what it is changes.
    if (known) {
      const fields = this.withWriteMs(this.toolFields(name, input), known.start, inputAt)
      known.detail = fields.detail ?? null
      return this.write({ traceId: this.ctx.traceId, spanId: known.spanId, ...fields })
    }
    if (this.llm) this.closeLlm(at)
    else if (this.owedFrom !== null) {
      // The call that named this tool said nothing before it.
      this.openLlm(this.owedFrom)
      this.closeLlm(at)
    }
    this.owedFrom = null
    const spanId = this.id(`tool:${id}`)
    const fields = this.withWriteMs(this.toolFields(name, input), at, inputAt)
    this.running.set(id, { spanId, start: at, detail: fields.detail ?? null })
    this.write({ traceId: this.ctx.traceId, spanId, parentId: this.ctx.spanId, kind: 'TOOL', start: at, end: null, status: 'unset', ...fields })
  }

  private toolFields(name: string, input: Record<string, unknown>): Partial<SpanInput> {
    const skill = skillOf(name, input)
    const sub = name === 'Task' || name === 'Agent' ? input.subagent_type : undefined
    return {
      op: skill ? 'skill' : 'tool', name: skill ?? toolSpanName(name, input), tool: name, category: toolCategory(name, input), detail: toolDetail(name, input),
      ...(skill ? { skill } : {}), ...(typeof sub === 'string' && sub ? { attrs: { subagent: sub } } : {}),
    }
  }

  /**
   * How long the model was still writing the call's input after naming the tool (a long brief or file is
   * model time, not the tool's): attrs.writeMs, for the turn's timing line.
   */
  private withWriteMs(fields: Partial<SpanInput>, start: number, inputAt?: number): Partial<SpanInput> {
    if (inputAt === undefined || inputAt <= start) return fields
    return { ...fields, attrs: { ...fields.attrs, writeMs: inputAt - start } }
  }

  private toolEnd(at: number, id: string, status: SpanStatus, exitCode: number | null) {
    const spanId = this.running.get(id)?.spanId
    if (!spanId) return
    this.running.delete(id)
    this.write({ traceId: this.ctx.traceId, spanId, end: at, status, ...(exitCode !== null ? { exitCode } : {}) })
    // Every tool is back: the model is called again.
    if (!this.running.size && !this.llm) this.owedFrom = at
  }

  private onUsage(used: number, size: number, model?: string) {
    if (model) this.model = model
    this.usage = { used, size, ...(model ? { model } : {}) }
    // Owed and not seen yet: it lands on that call when it shows.
    if (this.owedFrom !== null && !this.llm) return
    const llm = this.llm ?? this.llms.at(-1)
    if (llm) this.writeUsage(llm)
  }

  private writeUsage(llm: Llm) {
    const u = this.usage!
    this.write({ traceId: this.ctx.traceId, spanId: llm.spanId, contextUsed: u.used, contextWindow: u.size, ...(u.model ? { model: u.model } : {}) })
  }

  /** The turn ended: open spans close, the reply's text is pointed at from its last model call. */
  end(at: number, status: SpanStatus, o: { reply?: TextRef | null; attrs?: SpanInput['attrs'] } = {}): void {
    if (this.ended) return
    this.endFallbackTool(at)
    if (this.llm) this.closeLlm(at)
    for (const { spanId } of this.running.values()) this.write({ traceId: this.ctx.traceId, spanId, end: at, status: status === 'error' ? 'error' : 'unset' })
    this.running.clear()
    this.ended = true
    const last = this.llms.at(-1)
    if (last && o.reply) this.write({ traceId: this.ctx.traceId, spanId: last.spanId, ref: o.reply })
    this.write({ traceId: this.ctx.traceId, spanId: this.ctx.spanId, end: at, status, model: this.model, ...(o.attrs ? { attrs: o.attrs } : {}) })
  }

  /** Tools running now, oldest first (the Assistant's `fleet start` while a worker is made). */
  runningTools(): { spanId: string; start: number; detail: string | null }[] {
    return [...this.running.values()]
  }

  /** The model calls so far (start, end, message id), for the spawn's "Brief" and for matching tokens. */
  calls(): readonly Readonly<Llm>[] {
    return this.llms
  }

  /**
   * Tokens per call from the engine's own files, matched by message id, else in order. Without them, the
   * turn's total (from the engine) goes on its last call, marked as the turn's.
   */
  finishTokens(calls: readonly CallUsage[] | null): void {
    const left = this.llms.filter((l) => !calls?.some((c) => c.call && c.call === l.call))
    const byId = (calls ?? []).filter((c) => c.call && this.llms.some((l) => l.call === c.call))
    for (const c of byId) this.applyCall(c)
    const rest = (calls ?? []).filter((c) => !byId.includes(c))
    if (rest.length && left.length) {
      for (let i = 0; i < Math.min(rest.length, left.length); i++) this.writeTokens(left[i]!, rest[i]!)
      return
    }
    if (calls?.length) return
    const last = this.llms.at(-1)
    if (last && this.turnTokens) this.writeTokens(last, { at: 0, usage: this.turnTokens }, { tokens: 'turn' })
  }

  private applyCall(c: CallUsage) {
    const llm = (c.call && this.llms.find((l) => l.call === c.call)) || null
    if (llm) this.writeTokens(llm, c)
  }

  private writeTokens(llm: Llm, c: CallUsage, attrs?: SpanInput['attrs']) {
    const u = c.usage
    this.write({
      traceId: this.ctx.traceId, spanId: llm.spanId, tokensIn: u.in, tokensOut: u.out, tokensCached: u.cached ?? null, tokensCacheWrite: u.cacheWrite ?? null,
      tokensThinking: u.thinking ?? null, ...(c.model ? { model: c.model } : {}), ...(c.contextWindow ? { contextWindow: c.contextWindow } : {}),
      ...(c.contextUsed ? { contextUsed: c.contextUsed } : {}),
      ...(attrs ? { attrs: this.llmAttrs(llm, attrs) } : {}),
    })
  }
}

/** A model call's first words as its gist: masked, on one line, cut to SAYS_MAX. */
export function gist(text: string): string {
  const line = maskSecrets(text.replace(/\s+/g, ' ').trim())
  return line.length > SAYS_MAX ? `${line.slice(0, SAYS_MAX - 1).trimEnd()}…` : line
}

/** A step from the reply's events as the tool call it was (its text is already masked and cut). */
function toolOfStep(step: Step): { name: string; input: Record<string, unknown> } {
  const mcp = /^(.+?) · (.+)$/.exec(step.tool)
  const name = mcp ? `mcp__${mcp[1]}__${mcp[2]}` : step.tool
  const key: Record<string, string> = {
    Bash: 'command', Read: 'file_path', Edit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path', Grep: 'pattern', Glob: 'pattern',
    WebFetch: 'url', WebSearch: 'query', Skill: 'skill', Agent: 'description', Task: 'description',
  }
  return { name, input: key[name] && step.text ? { [key[name]]: step.text } : {} }
}

/** The skill a tool call loads: Claude's Skill tool, or any agent reading a skill's SKILL.md. */
export function skillOf(tool: string, input: Record<string, unknown>): string | null {
  if (tool === 'Skill') return typeof input.skill === 'string' && input.skill ? input.skill : null
  const target = tool === 'Read' ? input.file_path : tool === 'Bash' ? input.command : undefined
  if (typeof target !== 'string') return null
  if (tool === 'Bash' && !/^\s*(?:cat|sed|head|less|bat)\b/.test(target)) return null
  const m = /\/skills\/([^/\s'"]+)\/SKILL\.md\b/.exec(target)
  return m ? m[1]! : null
}

/** What's kept of a call's target: the command, file, pattern or URL, masked, one line, at most 200 characters. */
export function toolDetail(tool: string, input: Record<string, unknown>): string | null {
  const text = stepFor(tool, input).text
  if (!text) return null
  const masked = maskSecrets(text)
  return masked.length > DETAIL_MAX ? `${masked.slice(0, DETAIL_MAX - 1)}…` : masked
}

/** The command's program and its first word, without a leading `cd …&&` or variables: "npm test", "git push". */
function commandHead(cmd: string): string {
  const parts = cmd.split(/\s*(?:&&|;|\|\|)\s*/).map((p) => p.trim()).filter(Boolean)
  const main = parts.find((p) => !/^cd\s/.test(p)) ?? parts[0] ?? ''
  const words = main.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').replace(/^(?:sudo|timeout\s+\d+[a-z]?|env|nice|time)\s+/, '').split(/\s+/)
  const prog = (words[0] ?? '').split('/').at(-1) ?? ''
  const sub = words[1] && /^[a-z][\w:-]*$/.test(words[1]) ? ` ${words[1]}` : ''
  return `${prog}${sub}`.trim()
}

/** A tool span's short name: the command's head, the MCP server and tool, or the tool. */
export function toolSpanName(tool: string, input: Record<string, unknown>): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (mcp) return `${mcp[1]} · ${mcp[2]}`
  if (tool === 'Bash' && typeof input.command === 'string') return maskSecrets(commandHead(input.command)).slice(0, 60) || 'Command'
  return tool
}

const BY_TOOL: Record<string, ToolCategory> = {
  Read: 'read', NotebookRead: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit', Grep: 'search', Glob: 'search',
  WebFetch: 'web', WebSearch: 'web', Task: 'delegate', Agent: 'delegate', Skill: 'read', LS: 'read',
}

/** What kind of work a tool call is, for "where worker time goes". */
export function toolCategory(tool: string, input: Record<string, unknown>): ToolCategory {
  if (/^mcp__/.test(tool)) return 'mcp'
  if (tool !== 'Bash') return BY_TOOL[tool] ?? 'other'
  const cmd = typeof input.command === 'string' ? input.command : ''
  const head = commandHead(cmd)
  const prog = head.split(' ')[0] ?? ''
  if (/\bfleet start\b|\bagent-session\b|\bclaude -p\b|\bcodex exec\b/.test(cmd)) return 'delegate'
  if (/\bgh (?:run|pr checks|workflow)\b/.test(cmd)) return 'ci'
  if (/\bgit push\b|\b(?:npm|pnpm|yarn) publish\b|\beas (?:build|submit|update)\b|\bdeploy\b|\brsync\b|\bscp\b/.test(cmd)) return 'publish'
  if (/\b(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check)\b|\bnode --test\b|\b(?:jest|vitest|pytest)\b|\b(?:go|cargo) test\b|\bplaywright test\b/.test(cmd)) return 'test'
  if (/\btsc\b|\b(?:npm|pnpm|yarn|bun)(?: run)? (?:build|typecheck|lint)\b|^make\b|\b(?:cargo|go) build\b|\bdocker build\b|\bexpo export\b/.test(cmd)) return 'build'
  if (/screenshot|\bplaywright\b|\bpuppeteer\b|\bchromium\b|--headless/.test(cmd)) return 'screenshot'
  if (/\b(?:systemctl|journalctl)\b|\bcurl\b[^|]*\b(?:localhost|127\.0\.0\.1)\b|\b(?:npm|pnpm|yarn)(?: run)? (?:dev|start|serve)\b/.test(cmd)) return 'server'
  if (['rg', 'grep', 'find', 'fd', 'ag'].includes(prog)) return 'search'
  if (prog === 'apply_patch' || prog === 'patch' || /\bsed -i\b|\bperl -pi\b/.test(cmd)) return 'edit'
  if (['curl', 'wget'].includes(prog)) return 'web'
  if (['cat', 'sed', 'head', 'tail', 'ls', 'less', 'wc', 'jq', 'tree', 'stat', 'file'].includes(prog) || /^git (?:log|show|diff|status|blame)\b/.test(head)) return 'read'
  return 'other'
}
