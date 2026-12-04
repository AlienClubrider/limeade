// Codex for experiment runs: the Codex CLI started directly (`codex exec --json`), never through its ACP
// adapter, so the run's sandbox is Codex's own and set before it starts. Each run gets a private CODEX_HOME
// beside its copy holding only the run's config (DESIGN-experiments.md §2.2): none of the user's config, MCP
// servers, rules, hooks, plugins or memories load. The user's Codex skills are copied in (minus one a setup
// turns off) and, for Codex's own models, its sign-in; a local model needs no sign-in at all. Before the run,
// Codex's sandbox must start with that config, or the run is refused. Turns die with the hub (no reattach).

import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { EngineEvent, TraceSignal, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { stepFor } from '../domain/chat.ts'
import { CODEX_RUN_HOME } from '../domain/experiments.ts'
import { LOCAL_PROVIDER, codexCause, type OllamaModel } from './codex-acp.ts'
import { tomlKey, tomlValue } from './codex-toml.ts'

export interface CodexExecOptions {
  /** The Codex CLI (an absolute path). */
  codexBin: string
  /** The user's Codex home: its skills are copied in, and for Codex's own models its sign-in. */
  codexHome: string
  /** Local models: which Ollama model a picker name is. Set: this engine runs local models only. */
  local?: (name: string) => Promise<OllamaModel | null>
  /** A role's instructions, for a run as that role. */
  persona?: (id: string) => Promise<string | null>
  /** Codex's own models: the hub's Codex key variables (an API key the user gave Limeade), when it has them. */
  keyEnv?: () => Readonly<Record<string, string | undefined>>
  killGraceMs?: number
}

/** A whole config as TOML: one `key = value` line per top-level key (tables inline). */
export function configToml(config: Record<string, unknown>): string {
  return `${Object.entries(config).filter(([, v]) => v !== undefined).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`).join('\n')}\n`
}

/** The model part of a run's config: Codex's own model and effort, or a local model on its Ollama machine. */
export function codexModelConfig(model: string, effort: TurnRequest['effort'], local: OllamaModel | null): Record<string, unknown> {
  if (!local) return { model, model_reasoning_effort: effort }
  return {
    model: local.tag,
    model_provider: LOCAL_PROVIDER,
    model_providers: { [LOCAL_PROVIDER]: { name: `Ollama on ${local.machine}`, base_url: `${local.url.replace(/\/$/, '')}/v1`, wire_api: 'responses' } },
  }
}

/** `codex exec`'s arguments for a run: JSON events, nothing kept, no rules files, the prompt on stdin. */
export function codexExecArgs(cwd: string): string[] {
  return ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '--color', 'never', '-C', cwd, '-']
}

/** "/bin/bash -lc 'npm test'" -> "npm test". */
function unwrapShell(command: string): string {
  const m = /^(?:\/usr)?\/bin\/(?:ba|z)?sh -l?c '(.*)'$/s.exec(command)
  return m ? m[1]!.replace(/'\\''/g, "'") : command
}

/** A Codex item as the app's tool (Claude Code's names, so checks and traces read it the same); null: not a tool. */
export function codexItemTool(item: any): { name: string; input: Record<string, unknown> } | null {
  switch (item?.type) {
    case 'command_execution':
      return { name: 'Bash', input: { command: unwrapShell(String(item.command ?? '')) } }
    case 'file_change': {
      const path = Array.isArray(item.changes) ? item.changes[0]?.path : undefined
      return { name: item.changes?.[0]?.kind === 'add' ? 'Write' : 'Edit', input: typeof path === 'string' ? { file_path: path } : {} }
    }
    case 'web_search':
      return { name: 'WebSearch', input: { query: String(item.query ?? '') } }
    case 'mcp_tool_call':
      return { name: `mcp__${item.server ?? 'server'}__${item.tool ?? 'tool'}`, input: {} }
    default:
      return null
  }
}

/**
 * Reads `codex exec --json` lines as the turn's events, trace signals and usage. The reply is the last
 * agent message; Codex says tokens only for the whole turn, at its end.
 */
export class CodexExecReader {
  text = ''
  error: string | null = null
  tokensOut = 0
  sessionId: string | null = null

  read(line: string, at: number): { events: EngineEvent[]; signals: TraceSignal[] } {
    const events: EngineEvent[] = []
    const signals: TraceSignal[] = []
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return { events, signals }
    }
    const item = msg?.item
    switch (msg?.type) {
      case 'thread.started':
        this.sessionId = typeof msg.thread_id === 'string' ? msg.thread_id : null
        signals.push({ type: 'ready', at })
        break
      case 'item.started': {
        const tool = codexItemTool(item)
        if (tool) {
          events.push({ type: 'step', step: stepFor(tool.name, tool.input) })
          signals.push({ type: 'tool', at, id: String(item.id), ...tool })
        }
        break
      }
      case 'item.completed': {
        const tool = codexItemTool(item)
        if (tool) {
          // A file change or search comes only completed: it starts and ends here.
          if (item.type !== 'command_execution') {
            events.push({ type: 'step', step: stepFor(tool.name, tool.input) })
            signals.push({ type: 'tool', at, id: String(item.id), ...tool })
          }
          const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null
          signals.push({ type: 'tool_end', at, id: String(item.id), ok: item.status !== 'failed' && (exitCode ?? 0) === 0, exitCode })
        } else if (item?.type === 'agent_message' && typeof item.text === 'string') {
          signals.push({ type: 'output', at })
          events.push({ type: 'text', text: (this.text ? '\n\n' : '') + item.text })
          this.text = item.text
        } else if (item?.type === 'reasoning') {
          signals.push({ type: 'output', at, thought: true })
        }
        break
      }
      case 'turn.completed': {
        const u = msg.usage ?? {}
        this.tokensOut = Number(u.output_tokens) || 0
        signals.push({
          type: 'tokens', at, scope: 'turn',
          usage: { in: Number(u.input_tokens) || 0, out: this.tokensOut, cached: Number(u.cached_input_tokens) || 0, thinking: Number(u.reasoning_output_tokens) || 0 },
        })
        break
      }
      case 'turn.failed':
        this.error = codexCause(String(msg.error?.message ?? 'Codex stopped'))
        break
      case 'error':
        this.error = codexCause(String(msg.message ?? 'Codex stopped'))
        break
    }
    return { events, signals }
  }
}

/** Where a run's private Codex home goes: beside its copy (cwd), never inside it. */
export function runHomeOf(cwd: string): string {
  return join(dirname(cwd), CODEX_RUN_HOME)
}

export class CodexExec implements TurnEngine {
  private o: CodexExecOptions
  constructor(o: CodexExecOptions) {
    this.o = o
  }

  async run(req: TurnRequest): Promise<TurnResult> {
    // Only ever a sandboxed run: there's no other way to start Codex here.
    if (!req.sandbox || !req.cwd) return { text: '', sessionId: null, error: "Codex runs here only inside its sandbox, and this run didn't ask for one" }
    const local = this.o.local ? await this.o.local(req.model) : null
    if (this.o.local && !local) return { text: '', sessionId: null, error: `${req.model} isn't on any Ollama machine now; pick another model` }
    const home = runHomeOf(req.cwd)
    let auth: { from: string; text: string } | null = null
    try {
      await fs.mkdir(home, { recursive: true, mode: 0o700 })
      await this.copySkills(join(home, 'skills'), req.sandbox.skillsOff ?? [])
      if (!local) auth = await this.copyAuth(home)
      const persona = req.agent && this.o.persona ? await this.o.persona(req.agent) : null
      const instructions = [persona?.trim(), req.appendSystemPrompt?.trim()].filter(Boolean).join('\n\n')
      const config = { ...req.sandbox.settings, ...codexModelConfig(req.model, req.effort, local), ...(instructions ? { developer_instructions: instructions } : {}) }
      await fs.writeFile(join(home, 'config.toml'), configToml(config), { mode: 0o600 })
    } catch (err) {
      return { text: '', sessionId: null, error: `Couldn't set up Codex for the run: ${(err as Error).message}` }
    }
    const keys = local ? {} : pick(this.o.keyEnv?.() ?? {}, ['CODEX_API_KEY', 'OPENAI_API_KEY'])
    const env = { ...req.sandbox.env, ...keys, CODEX_HOME: home }
    try {
      const problem = await this.sandboxProblem(req.cwd, env)
      if (problem) return { text: '', sessionId: null, error: problem }
      return await this.exec(req, env)
    } finally {
      if (auth) await this.returnAuth(home, auth).catch(() => undefined)
    }
  }

  /** Codex's sandbox must start with the run's config (bubblewrap on Linux), or the run doesn't. */
  private sandboxProblem(cwd: string, env: Record<string, string>): Promise<string | null> {
    return new Promise((resolve) => {
      const child = spawn(this.o.codexBin, ['sandbox', '--', '/bin/sh', '-c', 'exit 0'], { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''
      child.stderr.on('data', (d) => (err += d))
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
      child.on('error', (e) => (clearTimeout(timer), resolve(`Codex's sandbox couldn't start, so the run didn't (${e.message})`)))
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0 ? null : `Codex's sandbox couldn't start, so the run didn't (${codexCause(lastLines(err)) || `exit ${code}`})`)
      })
    })
  }

  private exec(req: TurnRequest, env: Record<string, string>): Promise<TurnResult> {
    return new Promise((resolve) => {
      const reader = new CodexExecReader()
      const child = spawn(this.o.codexBin, codexExecArgs(req.cwd!), { cwd: req.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      let buf = ''
      let why: string | null = null
      const stop = (reason: string) => {
        if (why) return
        why = reason
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), this.o.killGraceMs ?? 5_000).unref()
      }
      const onAbort = () => stop('interrupted')
      req.signal.addEventListener('abort', onAbort)
      if (req.signal.aborted) onAbort()
      const timer = req.timeoutMs ? setTimeout(() => stop(`timed out after ${Math.round(req.timeoutMs! / 60_000)} min`), req.timeoutMs) : null
      const line = (l: string) => {
        if (!l.trim()) return
        const { events, signals } = reader.read(l, Date.now())
        for (const ev of events) req.onEvent(ev)
        for (const s of signals) req.onTrace?.(s)
        if (reader.tokensOut && /"turn\.completed"/.test(l)) req.onUsage?.({ call: 'turn', out: reader.tokensOut })
      }
      child.stdout.on('data', (d) => {
        buf += d
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          line(buf.slice(0, i))
          buf = buf.slice(i + 1)
        }
      })
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-8_000)))
      child.stdin.on('error', () => undefined)
      child.stdin.end(req.prompt)
      const done = (error: string | null) => {
        if (timer) clearTimeout(timer)
        req.signal.removeEventListener('abort', onAbort)
        if (buf.trim()) line(buf)
        resolve({ text: reader.text, sessionId: reader.sessionId, ...(error ? { error } : {}) })
      }
      child.on('error', (e) => done(`Codex couldn't start: ${e.message}`))
      child.on('close', (code) => {
        if (why) return done(why)
        if (reader.error) return done(reader.error)
        done(code === 0 ? null : `Codex stopped (exit ${code}): ${codexCause(lastLines(stderr))}`)
      })
    })
  }

  /** The user's Codex skills (links followed), minus the ones the run turns off. */
  private async copySkills(to: string, off: readonly string[]) {
    const from = join(this.o.codexHome, 'skills')
    const names = await fs.readdir(from).catch(() => [] as string[])
    for (const n of names) {
      if (off.includes(n)) continue
      await fs.cp(join(from, n), join(to, n), { recursive: true, dereference: true, errorOnExist: false }).catch(() => undefined)
    }
  }

  /** Codex's sign-in, copied in for Codex's own models (the sandbox can't read it: the run's home is denied). */
  private async copyAuth(home: string): Promise<{ from: string; text: string } | null> {
    const from = join(this.o.codexHome, 'auth.json')
    const text = await fs.readFile(from, 'utf8').catch(() => null)
    if (text === null) return null
    await fs.writeFile(join(home, 'auth.json'), text, { mode: 0o600 })
    return { from, text }
  }

  /**
   * A sign-in Codex refreshed during the run goes back to the user's (its refresh token may be single use),
   * unless the user's changed meanwhile.
   */
  private async returnAuth(home: string, auth: { from: string; text: string }) {
    const now = await fs.readFile(join(home, 'auth.json'), 'utf8').catch(() => null)
    if (!now || now === auth.text) return
    if ((await fs.readFile(auth.from, 'utf8').catch(() => null)) !== auth.text) return
    const tmp = join(dirname(auth.from), `.${basename(auth.from)}.limeade-${process.pid}`)
    await fs.writeFile(tmp, now, { mode: 0o600 })
    await fs.rename(tmp, auth.from)
  }
}

function pick(env: Readonly<Record<string, string | undefined>>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]!]))
}

function lastLines(text: string): string {
  return text.split('\n').filter((l) => l.trim() && !/^WARNING: proceeding|^Reading additional input/.test(l)).slice(-3).join(' ')
}
