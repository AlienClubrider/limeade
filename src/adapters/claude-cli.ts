// Runs one turn with the installed Claude Code CLI as this user, on their own sign-in. The hub never
// sees his Claude credentials: the CLI reads its own login. Permission prompts come back over the CLI's
// stdio control protocol and are answered by the user in the app.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { claudeMcpConfig, roleWithServer, type RoleDefinition } from '../domain/agent-mcp.ts'
import { backgroundGuard } from '../domain/assistant-shell.ts'
import { attachmentNote, sendsInline, type StoredAttachment } from '../domain/attachments.ts'
import { LOCAL_ALLOW, LOCAL_TOOLS, cliPermissionMode, errorIsReply, localMode, stepFor, type Step } from '../domain/chat.ts'
import type { ApprovalDecision, ContextRequest, OneShot, SteerMessage, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { KEEPER_FILES, allowSteers, recordSteer, steerIds, turnLimit, writeLimit } from './turn-files.ts'

const KEEPER = fileURLToPath(new URL('./turn-keeper.ts', import.meta.url))
/** When the turn started (ms), so its time limit holds across hub restarts. */
const STARTED = 'started'

export interface ClaudeCliOptions {
  bin: string
  cwd: string
  /** Where running turns keep their output (one folder each), so a restarted hub can pick them up. */
  turnsDir: string
  turnTimeoutMs: number
  /** After an interrupt, how long before the CLI is killed. */
  killGraceMs?: number
  env?: NodeJS.ProcessEnv
  /** Keys MCP servers need (from Limeade's key store), read at each start so a new key counts at once. */
  keys?: () => Record<string, string>
  /** Folders outside cwd the CLI may read without asking (the uploads folder). */
  addDirs?: readonly string[]
  /**
   * Run Claude Code against another Anthropic-compatible endpoint (LiteLLM, for local models) instead
   * of the user's subscription. Photos then go by path only: most local models can't see images.
   */
  endpoint?: LocalEndpoint
  /** A role's agent file (Claude Code's agents/<id>.md), null when there's none. */
  role?: (id: string) => Promise<string | null>
}

/**
 * The role a turn runs as, given again with the control plane added when its `tools:` line leaves it out
 * (roleWithServer); null when the turn needs no such override.
 */
export async function reportingRole(
  req: Pick<TurnRequest, 'agent' | 'controlPlane'>, role: ((id: string) => Promise<string | null>) | undefined,
): Promise<Record<string, RoleDefinition> | null> {
  if (!req.agent || !req.controlPlane || !role) return null
  const markdown = await role(req.agent).catch(() => null)
  const def = markdown ? roleWithServer(markdown, req.controlPlane.name) : null
  return def ? { [req.agent]: def } : null
}

/** An Anthropic-style API for local models: LiteLLM, or Ollama itself (which wants its own tag as the model). */
export interface LocalEndpoint {
  url: string
  key: string | null
  /** The endpoint's name for a picker name, when they differ. */
  model?: (name: string) => string
  /** The context window the model really runs with, in tokens (Claude Code assumes a Claude-sized one). */
  window?: (name: string) => Promise<number | null>
}

/**
 * Environment for a turn on another endpoint: every model slot (main, small/fast, subagents) is the
 * chosen model, so nothing quietly falls back to Claude, and the CLI phones nothing home.
 */
/** The model name the endpoint knows (Ollama's tag for a picker name); the name itself otherwise. */
export function endpointModel(name: string, endpoint: LocalEndpoint | undefined): string {
  return endpoint?.model?.(name) ?? name
}

export function endpointEnv(name: string, endpoint: LocalEndpoint): Record<string, string> {
  const model = endpointModel(name, endpoint)
  return {
    // Whatever provider the user's own Claude Code settings route to (a gateway, Bedrock, Vertex), and
    // its keys and headers, stay off a local turn.
    ANTHROPIC_BEDROCK_BASE_URL: '',
    ANTHROPIC_VERTEX_BASE_URL: '',
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_VERTEX: '0',
    CLAUDE_CODE_USE_FOUNDRY: '0',
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_CUSTOM_HEADERS: '',
    ANTHROPIC_BASE_URL: endpoint.url,
    ANTHROPIC_AUTH_TOKEN: endpoint.key ?? 'none',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
}

/**
 * The same, as Claude Code settings. Claude Code applies the env of the user's and project's settings
 * over its own environment, so a provider set there (say a gateway in ~/.claude/settings.json) would win
 * over the environment alone. Settings given with the turn rank above those files, and the empty
 * apiKeyHelper keeps a configured key script from signing local requests.
 */
export function endpointSettings(name: string, endpoint: LocalEndpoint): { apiKeyHelper: string; env: Record<string, string>; permissions: { allow: string[] } } {
  // Its turns run in accept edits (localMode): its own fleet and limeade commands still run unasked.
  return { apiKeyHelper: '', env: endpointEnv(name, endpoint), permissions: { allow: [...LOCAL_ALLOW] } }
}

/**
 * The turn's --settings: a local endpoint's, a sandboxed run's, or both (the sandbox's env added to the endpoint's).
 * A sandboxed run with a provider key (and no endpoint) gets a key helper that reads `keyFile`.
 */
export function turnSettings(req: Pick<TurnRequest, 'model' | 'sandbox' | 'noSubagents'>, endpoint: LocalEndpoint | undefined, keyFile?: string): Record<string, unknown> | null {
  const ep = endpoint ? endpointSettings(req.model, endpoint) : null
  // The Assistant's turns (noSubagents) refuse background shell commands.
  const guard = req.noSubagents ? backgroundGuard(assistantHookCommand()) : null
  if (!req.sandbox) return ep || guard ? { ...ep, ...guard } : null
  const key = !ep && req.sandbox.apiKey && keyFile ? { apiKeyHelper: `cat '${keyFile.replaceAll("'", `'\\''`)}'` } : {}
  return { ...req.sandbox.settings, ...key, ...(ep ? { apiKeyHelper: ep.apiKeyHelper, env: ep.env } : {}), ...guard }
}

/** The command Claude Code runs as the Assistant's PreToolUse hook (src/cli/assistant-hook.ts). */
export function assistantHookCommand(): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  return `${q(process.execPath)} ${q(fileURLToPath(new URL('../cli/assistant-hook.ts', import.meta.url)))}`
}

/** A sandboxed turn's provider key file, beside its settings in the turn folder (which its tools can't read). */
const KEY_FILE = 'provider-key'

/** Writes the sandboxed turn's provider key (if any) into its folder; the file the key helper reads, or undefined. */
function writeKey(dir: string, req: Pick<TurnRequest, 'sandbox'>, endpoint: LocalEndpoint | undefined): string | undefined {
  if (endpoint || !req.sandbox?.apiKey) return undefined
  const file = join(dir, KEY_FILE)
  writeFileSync(file, req.sandbox.apiKey, { mode: 0o600 })
  return file
}

/**
 * A model call's output tokens from the CLI's partial-message stream: message_start names the call,
 * message_delta carries its running output count. `calls` keeps the current call per subagent.
 */
export function usageOf(msg: any, calls: Map<string, string>, onUsage: (u: { call: string; out: number }) => void): void {
  const ev = msg?.event
  const who = String(msg?.parent_tool_use_id ?? '')
  if (ev?.type === 'message_start' && typeof ev.message?.id === 'string') {
    calls.set(who, ev.message.id)
    onUsage({ call: ev.message.id, out: Number(ev.message.usage?.output_tokens) || 0 })
  } else if (ev?.type === 'message_delta' && calls.has(who) && typeof ev.usage?.output_tokens === 'number') {
    onUsage({ call: calls.get(who)!, out: ev.usage.output_tokens })
  }
}

/** A turn's --mcp-config, beside its settings in the turn folder: a sandboxed run's servers, or Limeade's own. */
const MCP_FILE = 'mcp.json'

/**
 * The turn's --mcp-config JSON, or null: a sandboxed run's servers (the only ones it gets), else Limeade's own
 * control plane (added to the user's servers). The file is private to the turn folder, removed with it.
 */
export function turnMcpConfig(req: Pick<TurnRequest, 'sandbox' | 'controlPlane'>): { mcpServers: Record<string, unknown> } | null {
  if (req.sandbox) return req.sandbox.mcpServers ? { mcpServers: req.sandbox.mcpServers } : null
  return req.controlPlane ? claudeMcpConfig(req.controlPlane) : null
}

/** Context in use at a top-level model call's start: its prompt tokens, cached or not. Null for other events. */
export function contextOf(msg: any): number | null {
  const ev = msg?.event
  if (ev?.type !== 'message_start') return null
  const u = ev.message?.usage
  if (!u) return null
  const n = (v: unknown) => (typeof v === 'number' ? v : 0)
  const used = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens)
  return used > 0 ? used : null
}

/** Claude Code's subagent tool (named Task before it was Agent). */
export const SUBAGENT_TOOLS = ['Agent', 'Task'] as const

/** Builds the CLI arguments for one turn. Never bypassPermissions. */
export function claudeArgs(
  req: Pick<TurnRequest, 'model' | 'effort' | 'mode' | 'sessionId' | 'agent' | 'appendSystemPrompt' | 'noSubagents' | 'sandbox' | 'controlPlane'>,
  addDirs: readonly string[] = [],
  /** A settings file for the turn (a local model's endpoint): --settings, above the user's own. */
  settingsFile?: string,
  /** The turn's MCP config (turnMcpConfig): a sandboxed run's only servers, or Limeade's own added to the user's. */
  mcpFile?: string,
  /** The role with Limeade's tools added, over its own file (reportingRole in claude-acp.ts). */
  agents?: Record<string, RoleDefinition> | null,
  /** Only these built-in tools (a local model's LOCAL_TOOLS); all of them when absent. */
  tools?: readonly string[],
): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    // His messages sent into the running turn come back when Claude takes them in (steering).
    '--replay-user-messages',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', cliPermissionMode(req.mode),
    '--model', req.model,
    '--effort', req.effort,
    ...(req.agent ? ['--agent', req.agent] : []),
    ...(agents ? ['--agents', JSON.stringify(agents)] : []),
    ...(req.appendSystemPrompt ? ['--append-system-prompt', req.appendSystemPrompt] : []),
    ...(req.noSubagents ? ['--disallowedTools', SUBAGENT_TOOLS.join(',')] : []),
    ...(req.sessionId ? ['--resume', req.sessionId] : []),
    // A sandboxed run: no other folder, no user/project settings (their hooks and allow rules), no MCP servers.
    ...(req.sandbox ? ['--setting-sources', req.sandbox.settingSources ?? '', '--strict-mcp-config'] : addDirs.flatMap((d) => ['--add-dir', d])),
    ...(mcpFile ? ['--mcp-config', mcpFile] : []),
    // Reporting never waits on an approval.
    ...(!req.sandbox && req.controlPlane ? ['--allowedTools', `mcp__${req.controlPlane.name}`] : []),
    ...(settingsFile ? ['--settings', settingsFile] : []),
    ...(tools ? ['--tools', tools.join(',')] : []),
  ]
}

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

/**
 * The user message for a turn: small images as image blocks first (Claude sees them at once), then the
 * text with a note naming every file and where it's saved. Plain text when nothing is attached.
 */
export async function userContent(
  prompt: string,
  files: readonly StoredAttachment[] = [],
  read: (path: string) => Promise<Buffer> = (p) => readFile(p),
  inline = true,
): Promise<string | ContentBlock[]> {
  if (!files.length) return prompt
  const blocks: ContentBlock[] = []
  for (const f of files) {
    if (inline && sendsInline(f)) blocks.push({ type: 'image', source: { type: 'base64', media_type: f.type, data: (await read(f.path)).toString('base64') } })
  }
  blocks.push({ type: 'text', text: [prompt.trim(), attachmentNote(files, inline)].filter(Boolean).join('\n\n') })
  return blocks
}

/** "Yes, and don't ask again for …": what the CLI's first suggested rule would allow. */
export function alwaysLabel(suggestions: unknown): string {
  if (!Array.isArray(suggestions)) return ''
  for (const s of suggestions) {
    if (s?.type === 'addRules' && Array.isArray(s.rules) && s.rules[0]) {
      const r = s.rules[0]
      return r.ruleContent ? String(r.ruleContent) : String(r.toolName ?? '')
    }
    if (s?.type === 'addDirectories' && Array.isArray(s.directories)) return `files in ${s.directories.join(', ')}`
    if (s?.type === 'setMode') return `edits (${s.mode})`
  }
  return ''
}

export class ClaudeCli implements TurnEngine, OneShot {
  private o: ClaudeCliOptions
  constructor(o: ClaudeCliOptions) {
    this.o = o
  }

  /** CLIs still winding down after their answer, by session; a resume waits for them (briefly). */
  private closing = new Map<string, Promise<void>>()

  async run(req: TurnRequest): Promise<TurnResult> {
    const prev = req.sessionId ? this.closing.get(req.sessionId) : undefined
    if (prev) await Promise.race([prev, new Promise((r) => setTimeout(r, 15_000))])
    let content: Awaited<ReturnType<typeof userContent>>
    try {
      content = await userContent(req.prompt, req.attachments, undefined, !this.o.endpoint)
    } catch (err) {
      return { text: '', sessionId: req.sessionId, error: `couldn't read an attached file (${(err as Error).message})` }
    }
    return this.startTurn(req, content, await reportingRole(req, this.o.role))
  }

  /**
   * Starts the turn in a keeper process (turn-keeper.ts) that outlives the hub, so a hub restart doesn't
   * end it; the next hub picks it up with reattach().
   */
  private startTurn(req: TurnRequest, content: Awaited<ReturnType<typeof userContent>>, agents: Record<string, RoleDefinition> | null): Promise<TurnResult> {
    const handle = randomUUID()
    const dir = join(this.o.turnsDir, handle)
    const mcp = turnMcpConfig(req)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, KEEPER_FILES.first), JSON.stringify({ type: 'user', message: { role: 'user', content } }), { mode: 0o600 })
      writeFileSync(join(dir, STARTED), String(Date.now()), { mode: 0o600 })
      writeLimit(dir, req.timeoutMs)
      allowSteers(dir)
      // A file, not inline JSON, so an endpoint key isn't in the process list.
      const settings = turnSettings(req, this.o.endpoint, writeKey(dir, req, this.o.endpoint))
      if (settings) writeFileSync(join(dir, KEEPER_FILES.settings), JSON.stringify(settings), { mode: 0o600 })
      if (mcp) writeFileSync(join(dir, MCP_FILE), JSON.stringify(mcp), { mode: 0o600 })
    } catch (err) {
      return Promise.resolve({ text: '', sessionId: req.sessionId, error: `couldn't start the turn (${(err as Error).message})` })
    }
    const keeper = spawn(process.execPath, [KEEPER, dir, String((req.timeoutMs || this.o.turnTimeoutMs) + 120_000), this.o.bin, ...claudeArgs({ ...req, model: endpointModel(req.model, this.o.endpoint), mode: this.o.endpoint ? localMode(req.mode) : req.mode }, this.o.addDirs, this.o.endpoint || req.sandbox || req.noSubagents ? join(dir, KEEPER_FILES.settings) : undefined, mcp ? join(dir, MCP_FILE) : undefined, agents, this.o.endpoint ? LOCAL_TOOLS : undefined)], {
      cwd: req.cwd ?? this.o.cwd,
      // A sandboxed run gets only its own environment: no keys, tokens or sockets from the hub's.
      env: req.sandbox
        ? { ...req.sandbox.env, ...(this.o.endpoint ? endpointEnv(req.model, this.o.endpoint) : {}) }
        : { ...process.env, ...this.o.keys?.(), ...this.o.env, ...(this.o.endpoint ? endpointEnv(req.model, this.o.endpoint) : {}), ...req.env },
      stdio: 'ignore',
      // Its own process, not tied to the hub: a hub restart leaves it (and the CLI) running.
      detached: true,
    })
    keeper.on('error', (err) => {
      try {
        writeFileSync(join(dir, KEEPER_FILES.exit), JSON.stringify({ code: null, signal: null, error: err.message }), { mode: 0o600 })
      } catch {}
    })
    keeper.unref()
    req.onStart?.(handle)
    return this.follow(dir, req, false).then((r) => r ?? { text: '', sessionId: req.sessionId, error: 'the turn ended without a word' })
  }

  /**
   * Picks up a turn an earlier hub started: everything it said so far comes back as one 'resumed' event,
   * prompts it's still waiting on are asked again, and the rest streams as usual. Null when there's nothing
   * to pick up (the keeper died with the machine, or the turn is unknown).
   */
  async reattach(handle: string, req: TurnRequest): Promise<TurnResult | null> {
    if (!/^[0-9a-f-]{36}$/.test(handle)) return null
    const dir = join(this.o.turnsDir, handle)
    if (!existsSync(join(dir, STARTED))) return null
    return this.follow(dir, req, true)
  }

  /** Old kept turns nobody came back for: a day on, far past any turn's limit, so no keeper still runs. */
  sweep(maxAgeMs = 24 * 3600_000): void {
    let names: string[] = []
    try {
      names = readdirSync(this.o.turnsDir)
    } catch {
      return
    }
    for (const name of names) {
      const dir = join(this.o.turnsDir, name)
      try {
        if (Date.now() - statSync(dir).mtimeMs > Math.max(maxAgeMs, this.o.turnTimeoutMs * 2)) rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  }

  /** Reads a kept turn's output from the start and talks to its CLI. Null when the keeper vanished. */
  private follow(dir: string, req: TurnRequest, resumed: boolean): Promise<TurnResult | null> {
    return new Promise((resolve) => {
      const file = (f: string) => join(dir, f)
      let session: string | null = req.sessionId
      let streamed = ''
      let result: { text: string; isError: boolean; costUsd?: number } | null = null
      let needBreak = false
      let killTimer: NodeJS.Timeout | undefined
      let timedOut = false
      let finished = false
      let live = !resumed
      const replaySteps: Step[] = []
      const calls = new Map<string, string>() // the model call streaming now, per subagent ('' = the agent)
      const waiting: any[] = []
      const answered = resumed ? answeredIds(file(KEEPER_FILES.answered)) : new Set<string>()
      // His messages sent into this turn (steering) and those Claude has taken in (it echoes them back).
      // The turn isn't over until every one is in: one sent as it finishes runs as one more round.
      const steerable = steerIds(dir)
      const sent = new Set(steerable ?? [])
      const taken = new Set<string>()
      const told = new Map<string, (took: boolean) => void>()

      // The way in: the keeper's socket. Lines wait until it's connected.
      let sock: Socket | null = null
      let sockGone = false
      const outbox: string[] = []
      const write = (obj: unknown) => {
        const line = JSON.stringify(obj) + '\n'
        if (sock && !sock.destroyed) sock.write(line)
        else outbox.push(line)
      }
      const connectBy = Date.now() + (resumed ? 3_000 : 15_000)
      const connect = () => {
        if (finished) return
        const s = createConnection(file(KEEPER_FILES.socket))
        s.on('connect', () => {
          sock = s
          for (const line of outbox.splice(0)) s.write(line)
        })
        s.on('error', () => {})
        s.on('close', () => {
          const wasOpen = sock === s
          if (wasOpen) sock = null
          if (finished) return
          // Not listening yet (just started): try again. Was connected, or never answers: the keeper is gone.
          if (!wasOpen && Date.now() < connectBy && !existsSync(file(KEEPER_FILES.exit))) setTimeout(connect, 50)
          else sockGone = true
        })
      }
      connect()

      const stopNow = () => {
        // Ask politely first (the CLI saves the session), then make sure.
        write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
        killTimer = setTimeout(() => write({ keeper: 'kill' }), this.o.killGraceMs ?? 5_000)
      }
      const startedAt = Number(readText(file(STARTED))) || Date.now()
      const limitMs = turnLimit(dir, this.o.turnTimeoutMs)
      const timer = setTimeout(() => {
        timedOut = true
        stopNow()
      }, Math.max(0, startedAt + limitMs - Date.now()))
      req.signal.addEventListener('abort', stopNow, { once: true })
      if (req.signal.aborted) stopNow()

      let helpers = 0
      const onLine = (line: string) => {
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          return
        }
        if (msg.session_id) session = msg.session_id
        if (msg.type === 'user' && msg.isReplay && sent.has(msg.uuid)) {
          taken.add(msg.uuid)
          told.get(msg.uuid)?.(true)
          told.delete(msg.uuid)
          return
        }
        // Output tokens per model call as they stream (subagents' too: they count against a run's cap).
        if (msg.type === 'stream_event' && live && req.onUsage) usageOf(msg, calls, req.onUsage)
        if (msg.type === 'stream_event' && live && req.onContext && !msg.parent_tool_use_id) {
          const used = contextOf(msg)
          if (used !== null) req.onContext(used)
        }
        // Which Claude version an alias is (for the picker); a local model's name says nothing about that.
        if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.model === 'string' && !this.o.endpoint) {
          req.onEvent({ type: 'model', alias: req.model, modelId: msg.model })
        } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
          const ev = msg.event
          if (ev?.type === 'message_start' && streamed) needBreak = true
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            const text = (needBreak ? '\n\n' : '') + ev.delta.text
            needBreak = false
            streamed += text
            if (live) req.onEvent({ type: 'text', text })
          }
        } else if (msg.type === 'assistant' && !msg.parent_tool_use_id && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block?.type !== 'tool_use') continue
            const step = stepFor(block.name, block.input)
            if (live) req.onEvent({ type: 'step', step })
            else replaySteps.push({ ...step, at: streamed.length })
          }
        } else if (msg.type === 'control_request') {
          if (live) this.answerControl(msg, req, write)
          else if (!answered.has(msg.request_id)) waiting.push(msg)
        } else if (msg.type === 'system' && msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
          // Helpers (subagents) it started in the background: each one's report starts another round, but only
          // while stdin is open. Background commands (a dev server) don't count: they may never end.
          helpers = msg.tasks.filter((t: { task_type?: string }) => t?.task_type === 'local_agent').length
        } else if (msg.type === 'result') {
          // A message of his it hasn't taken in yet starts another round: wait for that one's result.
          if (!msg.is_error && [...sent].some((id) => !taken.has(id))) return
          // So does a helper still running: ending stdin now would lose its report (the turn's limit still holds).
          if (!msg.is_error && helpers > 0) return
          result = {
            text: typeof msg.result === 'string' ? msg.result : '', isError: Boolean(msg.is_error),
            ...(typeof msg.total_cost_usd === 'number' ? { costUsd: msg.total_cost_usd } : {}),
          }
          write({ keeper: 'end-stdin' })
        }
      }

      const steer = async (m: SteerMessage): Promise<boolean> => {
        if (finished || result) return false
        let content: Awaited<ReturnType<typeof userContent>>
        try {
          content = await userContent(m.prompt, m.attachments, undefined, !this.o.endpoint)
        } catch {
          return false
        }
        // Read again: the turn may have ended while the files were read.
        if (finished || result || sockGone) return false
        try {
          recordSteer(dir, m.id)
        } catch {
          return false
        }
        sent.add(m.id)
        const took = new Promise<boolean>((r) => told.set(m.id, r))
        write({ type: 'user', uuid: m.id, session_id: '', parent_tool_use_id: null, message: { role: 'user', content } })
        return took
      }

      // The way out: out.jsonl, read from the start, then as it grows.
      let fd: number | null = null
      let offset = 0
      const decoder = new StringDecoder('utf8')
      let partial = ''
      const readMore = () => {
        if (fd === null) {
          try {
            fd = openSync(file(KEEPER_FILES.out), 'r')
          } catch {
            return
          }
        }
        const buf = Buffer.alloc(64 * 1024)
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, offset)
          if (n <= 0) break
          offset += n
          partial += decoder.write(buf.subarray(0, n))
          let nl: number
          while ((nl = partial.indexOf('\n')) >= 0) {
            const line = partial.slice(0, nl)
            partial = partial.slice(nl + 1)
            onLine(line)
          }
        }
      }

      let watcher: FSWatcher | null = null
      let goneAt = 0
      const tick = () => {
        if (finished) return
        readMore()
        if (!live) {
          // Caught up with what the earlier hub missed: show it, ask what's still open, then stream.
          live = true
          req.onEvent({ type: 'resumed', text: streamed, steps: replaySteps })
          for (const msg of waiting) this.answerControl(msg, req, write)
          if (steerable && !result) req.onSteerable?.(steer)
        }
        if (result) return finish(null, false)
        const exit = readJson(file(KEEPER_FILES.exit))
        if (exit) {
          readMore()
          return finish(exit, false)
        }
        // The keeper is gone without saying how the CLI ended: the box went down under it.
        if (sockGone) {
          goneAt ||= Date.now()
          if (Date.now() - goneAt > 1_000) return finish(null, true)
        }
      }
      let poll: NodeJS.Timeout | undefined

      const finish = (exit: { code: number | null; signal: string | null; error?: string } | null, vanished: boolean) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        clearTimeout(killTimer)
        clearInterval(poll)
        watcher?.close()
        req.signal.removeEventListener('abort', stopNow)
        if (fd !== null) closeSync(fd)
        this.tidy(dir, session)
        sock?.end()
        // Messages it never took in: the hub runs them as turns of their own.
        for (const r of told.values()) r(false)
        told.clear()
        const r = result as { text: string; isError: boolean; costUsd?: number } | null
        if (r && !r.isError) return resolve({ text: r.text || streamed, sessionId: session, ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) })
        if (timedOut) {
          const mins = Math.round(limitMs / 60_000)
          return resolve({ text: streamed, sessionId: session, error: `it ran for more than ${mins} min, so it was stopped` })
        }
        if (req.signal.aborted) return resolve({ text: streamed, sessionId: session })
        if (vanished && !r) return resolve(null)
        // An "error" that is only its own reply (a local model): the turn answered.
        if (r?.isError && errorIsReply(r.text, streamed)) return resolve({ text: streamed, sessionId: session })
        const stderr = readText(file(KEEPER_FILES.err))
        const sessionLost = /no conversation found|session .* not found/i.test(stderr)
        const why = exit?.error || (exit?.signal === 'SIGTERM' ? 'timed out' : lastLine(stderr) || (r?.text ?? '') || `exit ${exit?.code ?? '?'}`)
        resolve({ text: r?.isError ? streamed : r?.text || streamed, sessionId: sessionLost ? null : session, error: why, sessionLost })
      }

      try {
        watcher = watch(dir, () => tick())
        watcher.on('error', () => {})
      } catch {}
      poll = setInterval(tick, 250)
      if (live && steerable) req.onSteerable?.(steer)
      tick()
    })
  }

  /**
   * The turn's result is in. The CLI may still be saving its session and closing MCP servers; a resume
   * of that session waits for it (briefly). The folder goes once the CLI has exited.
   */
  private tidy(dir: string, session: string | null) {
    // No more model calls: the provider key (if any) goes now, whatever the CLI still has to do.
    rmSync(join(dir, KEY_FILE), { force: true })
    const exitFile = join(dir, KEEPER_FILES.exit)
    if (existsSync(exitFile)) return rmSync(dir, { recursive: true, force: true })
    try {
      writeFileSync(join(dir, KEEPER_FILES.collected), '', { mode: 0o600 })
    } catch {}
    // The keeper may have exited between the two checks.
    if (existsSync(exitFile)) return rmSync(dir, { recursive: true, force: true })
    if (!session) return
    const exited = new Promise<void>((r) => {
      const until = Date.now() + 65_000
      const t = setInterval(() => {
        if (!existsSync(dir) || existsSync(exitFile) || Date.now() > until) {
          clearInterval(t)
          r()
        }
      }, 250)
      t.unref()
    })
    this.closing.set(session, exited)
    void exited.then(() => this.closing.get(session) === exited && this.closing.delete(session))
  }

  /**
   * Claude Code's own breakdown of a turn's context (`/context`'s structured `context_usage`), started exactly
   * as that turn would be (same arguments, settings, MCP file and environment). No model call; with a
   * session it's read, never written (--no-session-persistence). Null when Claude Code gave none.
   */
  contextUsage(req: ContextRequest, timeoutMs = 60_000): Promise<unknown | null> {
    const dir = join(this.o.turnsDir, `context-${randomUUID()}`)
    let args: string[]
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const settings = turnSettings(req, this.o.endpoint, writeKey(dir, req, this.o.endpoint))
      if (settings) writeFileSync(join(dir, KEEPER_FILES.settings), JSON.stringify(settings), { mode: 0o600 })
      if (req.sandbox?.mcpServers) writeFileSync(join(dir, MCP_FILE), JSON.stringify({ mcpServers: req.sandbox.mcpServers }), { mode: 0o600 })
      args = [...claudeArgs({ ...req, model: endpointModel(req.model, this.o.endpoint), mode: this.o.endpoint ? localMode(req.mode) : req.mode }, this.o.addDirs, settings ? join(dir, KEEPER_FILES.settings) : undefined, req.sandbox?.mcpServers ? join(dir, MCP_FILE) : undefined, null, this.o.endpoint ? LOCAL_TOOLS : undefined), '--no-session-persistence']
    } catch {
      rmSync(dir, { recursive: true, force: true })
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      const child = spawn(this.o.bin, args, {
        cwd: req.cwd ?? this.o.cwd,
        env: req.sandbox
          ? { ...req.sandbox.env, ...(this.o.endpoint ? endpointEnv(req.model, this.o.endpoint) : {}) }
          : { ...process.env, ...this.o.keys?.(), ...this.o.env, ...(this.o.endpoint ? endpointEnv(req.model, this.o.endpoint) : {}), ...req.env },
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      let found: unknown = null
      let buf = ''
      const done = () => {
        clearTimeout(timer)
        child.kill('SIGTERM')
        rmSync(dir, { recursive: true, force: true })
        resolve(found)
      }
      const timer = setTimeout(done, timeoutMs)
      child.stdout.on('data', (d: Buffer) => {
        buf += d
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          let msg: any
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (msg?.context_usage) found = msg.context_usage
          if (msg?.type === 'result') return done()
        }
      })
      child.on('error', done)
      child.on('close', done)
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: '/context' } }) + '\n')
    })
  }

  /** One reply, no tools, no MCP servers, nothing saved (same as Toolbox's own drafting). */
  complete(req: Parameters<OneShot['complete']>[0]): Promise<string> {
    const args = [
      '-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', '',
      '--output-format', 'json', '--model', req.model, '--effort', req.effort, '--system-prompt', req.system,
    ]
    return new Promise((resolve, reject) => {
      const child = spawn(this.o.bin, args, { cwd: '/tmp', env: { ...process.env, ...this.o.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      const timer = setTimeout(() => child.kill('SIGTERM'), 240_000)
      child.stdout.on('data', (d: Buffer) => (out += d))
      child.stderr.on('data', (d: Buffer) => (err = (err + d).slice(-2000)))
      child.on('error', reject)
      child.on('close', () => {
        clearTimeout(timer)
        try {
          const j = JSON.parse(out)
          if (j.is_error) return reject(new Error(String(j.result || 'Claude could not do that')))
          resolve(String(j.result ?? ''))
        } catch {
          reject(new Error(lastLine(err) || 'Claude did not answer'))
        }
      })
      child.stdin.on('error', () => {})
      child.stdin.end(req.prompt)
    })
  }

  private answerControl(msg: any, req: TurnRequest, write: (o: unknown) => void) {
    const reply = (response: unknown) =>
      write({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } })
    const r = msg.request
    if (r?.subtype !== 'can_use_tool') {
      write({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'Not supported by the hub' } })
      return
    }
    const step = stepFor(r.tool_name, r.input)
    req.onEvent({
      type: 'approval',
      request: {
        tool: step.tool,
        text: step.text,
        description: String(r.description ?? ''),
        alwaysLabel: alwaysLabel(r.permission_suggestions),
      },
      answer: (decision: ApprovalDecision, message?: string) => {
        if (decision === 'no') {
          return reply({ behavior: 'deny', message: message || 'The user said no.', interrupt: !message })
        }
        reply({
          behavior: 'allow',
          updatedInput: r.input,
          ...(decision === 'always' && Array.isArray(r.permission_suggestions) ? { updatedPermissions: r.permission_suggestions } : {}),
        })
      },
    })
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function answeredIds(path: string): Set<string> {
  const ids = new Set<string>()
  for (const line of readText(path).split('\n')) {
    try {
      ids.add(JSON.parse(line).id)
    } catch {}
  }
  return ids
}

function lastLine(s: string): string {
  return s.trim().split('\n').at(-1)?.slice(0, 300) ?? ''
}
