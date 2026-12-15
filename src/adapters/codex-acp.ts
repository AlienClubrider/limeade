// Runs one Codex turn through ACP with the Codex ACP adapter (@agentclientprotocol/codex-acp), which drives
// the installed Codex CLI with its own sign-in. The turn itself runs in acp-turns.ts, exactly as Claude's
// does; this file is what's Codex's own: its modes, its config (model, effort, a local model's machine) and
// how its tool calls read.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Mode } from '../domain/chat.ts'
import { withControlPlane } from '../domain/agent-mcp.ts'
import { allowsBuiltin, allowsServer, BUILTIN_STEPS, type RoleToolSet } from '../domain/role-tools.ts'
import type { TurnRequest } from '../ports.ts'
import type { AcpTurnSpec } from './acp-keeper.ts'
import { AcpTurns, packageEntry, type AcpAgent, type AcpTool, type AcpTurnsOptions } from './acp-turns.ts'

/** Codex turns' handles (and folders) start with this. */
export const CODEX_HANDLE_PREFIX = 'codex-'
/** The provider id local models run under (an Ollama machine's OpenAI-compatible /v1). */
export const LOCAL_PROVIDER = 'limeade-ollama'

/** An Ollama model on one of the machines, for a local model's name in the picker. */
export interface OllamaModel {
  /** The machine's Ollama, e.g. http://192.0.2.10:11434 */
  url: string
  /** Ollama's tag, e.g. gemma4:26b */
  tag: string
  /** The machine, e.g. MacBook Pro */
  machine: string
}

export interface CodexAcpOptions extends AcpTurnsOptions {
  /** The Codex CLI the adapter drives (an absolute path). */
  codexBin: string
  /** Local models: which Ollama model a picker name is (null when no machine has it now). */
  local?: (name: string) => Promise<OllamaModel | null>
  /** A persona's instructions (the Assistant's), for a turn that runs as one; null when there's none. */
  persona?: (id: string) => Promise<string | null>
  /**
   * Codex's model catalog as JSON (`codex debug models`), for turns without subagents. Defaults to asking
   * the Codex CLI.
   */
  models?: (env: NodeJS.ProcessEnv) => Promise<string>
  /** The MCP servers in Codex's own config (cut to the role's for each turn, codexRoleConfig). */
  mcpServerNames?: () => Promise<string[]>
}

/**
 * Codex's config for the role's tools (domain/role-tools.ts): its own MCP servers the role doesn't name
 * switched off for the turn, and web search off when the role has no WebSearch. Its other built-ins have no
 * switch: a step outside the role stops the turn (guarded-turns.ts).
 */
export function codexRoleConfig(set: RoleToolSet | undefined, servers: readonly string[]): Record<string, unknown> {
  if (!set) return {}
  return {
    ...(set.builtins.has('WebSearch') ? {} : { web_search: 'disabled' }),
    ...Object.fromEntries(servers.filter((n) => !allowsServer(set, n)).map((n) => [`mcp_servers.${n}.enabled`, false])),
  }
}

/** Codex's own jobs: what it does through its shell and patches without asking in its workspace and agent modes. */
const CODEX_JOBS = ['Bash', 'Edit', 'Read', 'Grep'] as const

/**
 * The picked mode Limeade answers Codex's approvals for, or null to run the picked mode as it is. A role that
 * leaves out one of Codex's own jobs (its shell, file edits, reading or searching) runs in Codex's asking mode
 * (read-only, approvals on request): every write, escalation and network use comes to Limeade first, which
 * refuses a call outside the role before it runs and approves one inside it (codexPermit), so in-set calls
 * never reach the person as a card. Ask and Plan, and roles with all of Codex's jobs, are unchanged.
 */
export function codexAnswersFor(set: RoleToolSet | undefined, mode: Mode): Mode | null {
  if (!set || (mode !== 'auto' && mode !== 'acceptEdits')) return null
  return CODEX_JOBS.every((t) => allowsBuiltin(set, t)) ? null : mode
}

/** What a Codex permission request is about: an MCP server's tool (Codex asks through an elicitation) or a built-in. */
function codexRequestTool(call: any): { mcp: string | null } | { builtin: string } {
  const raw = call?.rawInput ?? call?.input
  if (typeof raw?.serverName === 'string') return { mcp: raw.serverName }
  // An approval for an MCP call already shown carries only its id and kind: no title, no input.
  if (call?.kind === 'execute' && !call?.title && !raw) return { mcp: null }
  return { builtin: codexTool(call)?.name ?? '' }
}

const insideFolder = (path: unknown, cwd: string) => typeof path === 'string' && (path === cwd || path.startsWith(cwd.endsWith('/') ? cwd : `${cwd}/`))

/**
 * A Codex permission request against the role's tools: a built-in or MCP server outside them refused; with
 * Limeade answering for the picked mode (codexAnswersFor), in-set calls approved: all of them for Auto; for
 * Accept edits those inside the turn's folder, while network use, extra sandbox permissions and anything
 * outside the folder still ask, as Codex's workspace mode would. Null: ask as usual.
 */
export function codexPermit(set: RoleToolSet | undefined, answersFor: Mode | null, call: any, cwd: string): { verdict: 'allow' | 'refuse'; why?: string } | null {
  if (!set) return null
  const t = codexRequestTool(call)
  if ('builtin' in t && BUILTIN_STEPS.has(t.builtin) && !allowsBuiltin(set, t.builtin)) return { verdict: 'refuse', why: `${t.builtin} isn't one of this role's tools` }
  if ('mcp' in t && t.mcp && !allowsServer(set, t.mcp)) return { verdict: 'refuse', why: `${t.mcp} isn't one of this role's MCP servers` }
  if (answersFor === 'auto') return { verdict: 'allow' }
  if (answersFor !== 'acceptEdits') return null
  const raw = call?.rawInput ?? call?.input
  const network = typeof raw?.url === 'string' || /network access/i.test(String(call?.title ?? ''))
  const widens = !!raw?.additionalPermissions || !!raw?.permissions
  const paths = [...(call?.locations ?? []).map((l: any) => l?.path), ...(typeof raw?.cwd === 'string' ? [raw.cwd] : [])]
  return !network && !widens && paths.every((p) => insideFolder(p, cwd)) ? { verdict: 'allow' } : null
}

/** The adapter's own entry point, from the installed package. */
export function codexAdapterEntry(): string {
  return packageEntry('@agentclientprotocol/codex-acp')
}

/**
 * The app's mode chip as Codex's mode (its approval and sandbox preset). "Ask" is Codex's read-only:
 * nothing changes without a yes. Plan is read-only too, with Codex's own plan collaboration mode on.
 */
export function codexMode(mode: Mode): { modeId: string; config: NonNullable<AcpTurnSpec['config']> } {
  const modeId = mode === 'acceptEdits' ? 'workspace-write' : mode === 'auto' ? 'agent' : 'read-only'
  return { modeId, config: [{ configId: 'collaboration_mode', value: mode === 'plan' ? 'plan' : 'default' }] }
}

/**
 * Codex's config for one turn (the adapter's CODEX_CONFIG): the model and effort, or a local model's machine,
 * and with noSubagents its multi_agent features off. That alone isn't enough: see soloCatalog.
 */
export function codexConfig(req: Pick<TurnRequest, 'model' | 'effort' | 'noSubagents' | 'lean'> & { mode?: TurnRequest['mode'] }, local: OllamaModel | null): Record<string, unknown> {
  const features = req.noSubagents ? { features: { multi_agent: false, multi_agent_v2: false } } : {}
  // Outside Plan, Codex's collaboration-mode notes do nothing for a Limeade turn: left out of every prompt.
  const lean = req.mode && req.mode !== 'plan' ? { include_collaboration_mode_instructions: false } : {}
  if (!local) return { model: req.model, model_reasoning_effort: req.effort, ...features, ...lean }
  return {
    ...features,
    ...(req.lean ? leanConfig(req.lean.mcpServers, req.mode === 'plan') : {}),
    model: local.tag,
    model_provider: LOCAL_PROVIDER,
    model_providers: { [LOCAL_PROVIDER]: { name: `Ollama on ${local.machine}`, base_url: `${local.url.replace(/\/$/, '')}/v1`, wire_api: 'responses' } },
  }
}

/**
 * A lean start for a local model's small context (dotted keys where Codex takes them, so the rest of each
 * table stays as the user set it): no skill catalog, MCP servers, web search, subagents or goals, and no sandbox or collaboration
 * notes (Plan keeps its note: it's what makes Plan plan). The chat's AGENTS.md instructions stay.
 */
export function leanConfig(mcpServers: readonly string[], plan: boolean): Record<string, unknown> {
  return {
    'skills.include_instructions': false,
    include_permissions_instructions: false,
    ...(plan ? {} : { include_collaboration_mode_instructions: false }),
    web_search: 'disabled',
    // Codex takes features only as a whole table here, as noSubagents does.
    features: { multi_agent: false, multi_agent_v2: false, goals: false },
    ...Object.fromEntries(mcpServers.map((name) => [`mcp_servers.${name}.enabled`, false])),
  }
}

/**
 * Codex's model catalog with no model marked multi-agent. A model the catalog marks multi-agent (gpt-6-astra
 * and most others in codex-cli 0.166) gets the spawn-agent tools whatever the multi_agent features say, and
 * the catalog only counts when Codex starts (the adapter's CODEX_CONFIG is per thread), so turns without
 * subagents start Codex through soloLauncher.
 */
export function soloCatalog(json: string): string {
  const catalog = JSON.parse(json)
  if (!Array.isArray(catalog?.models)) throw new Error("Codex's model catalog has no models")
  for (const m of catalog.models) {
    delete m.multi_agent_version
    delete m.multi_agent_reasoning_effort
  }
  return JSON.stringify(catalog)
}

/** A shell script that runs Codex on the given catalog (`-c model_catalog_json=…`), passing everything else on. */
export function soloLauncher(codexBin: string, catalog: string): string {
  const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return `#!/bin/sh\nexec ${sh(codexBin)} -c ${sh(`model_catalog_json=${JSON.stringify(catalog)}`)} "$@"\n`
}

/** Each model's context window from Codex's model catalog (`codex debug models`), by slug. */
export function codexWindows(json: string): Record<string, number> {
  const out: Record<string, number> = {}
  try {
    const d = JSON.parse(json)
    for (const m of Array.isArray(d) ? d : Array.isArray(d?.models) ? d.models : []) {
      if (typeof m?.slug === 'string' && typeof m.context_window === 'number' && m.context_window > 0) out[m.slug] = m.context_window
    }
  } catch {}
  return out
}

export function codexModels(bin: string): (env: NodeJS.ProcessEnv) => Promise<string> {
  return (env) => new Promise((resolve, reject) => {
    execFile(bin, ['debug', 'models'], { env, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(`Codex couldn't list its models: ${codexCause(String(stderr || err.message))}`)) : resolve(stdout))
  })
}

/**
 * The session/new (and session/resume) params: the folder, the uploads folder and, for a turn that runs as
 * a persona (the Assistant), its instructions and the hub's note. Codex has no "start as this agent" (its
 * custom agents are only for helpers it spawns), so these go in as text the adapter adds to Codex's
 * developer instructions.
 */
export function codexSession(
  req: Pick<TurnRequest, 'cwd' | 'appendSystemPrompt' | 'controlPlane'>, o: { cwd: string; addDirs?: readonly string[] }, persona?: string | null,
): AcpTurnSpec['session'] {
  const text = [persona?.trim(), req.appendSystemPrompt?.trim()].filter(Boolean).join('\n\n')
  return {
    cwd: req.cwd ?? o.cwd,
    // Limeade's own tools; Codex loads the user's own servers from its config.
    mcpServers: withControlPlane([], req.controlPlane),
    ...(o.addDirs?.length ? { additionalDirectories: [...o.addDirs] } : {}),
    ...(text ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } } : {}),
  }
}

/**
 * A Codex tool call as the app's tool. Codex says what kind of call it is (execute, read, search, edit,
 * fetch, think) rather than naming a tool, so each kind takes the Claude Code tool name that reads the same.
 */
export function codexTool(call: any): AcpTool | null {
  const raw = call?.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}
  const title = typeof call?.title === 'string' ? call.title : ''
  const where = pathOf(call?.locations?.[0]) ?? (Array.isArray(call?.content) ? pathOf(call.content.find((c: any) => c?.type === 'diff')) : undefined)
  switch (call?.kind) {
    case 'think':
      return null
    case 'execute':
      return { name: 'Bash', input: { command: unwrapShell(typeof raw.command === 'string' ? raw.command : title) } }
    case 'read':
      return where ? { name: 'Read', input: { file_path: where } } : { name: 'Glob', input: { pattern: title.replace(/^List files( in )?/, '').replace(/^'|'$/g, '') || '.' } }
    case 'search':
      return { name: 'Grep', input: { pattern: typeof raw.query === 'string' ? raw.query : title } }
    case 'edit':
    case 'delete':
    case 'move':
      return { name: 'Edit', input: where ? { file_path: where } : {} }
    case 'fetch':
      return typeof raw.url === 'string' ? { name: 'WebFetch', input: { url: raw.url } } : { name: 'WebSearch', input: { query: typeof raw.query === 'string' ? raw.query : title } }
    default:
      return { name: title || String(call?.name ?? 'Tool'), input: raw }
  }
}

/** An escalated command comes wrapped ("/bin/bash -lc 'echo hi'"): the command is what's inside. */
function unwrapShell(command: string): string {
  const m = /^(?:\/usr)?\/bin\/(?:ba|z)?sh -l?c '(.*)'$/s.exec(command)
  return m ? m[1]!.replace(/'\\''/g, "'") : command
}

function pathOf(x: any): string | undefined {
  return typeof x === 'string' ? x : typeof x?.path === 'string' ? x.path : undefined
}

/** Codex's notes to the person at the keyboard ("Warning: Model metadata for … not found") come as text without a message. */
function codexNoise(update: any): boolean {
  return typeof update?.messageId !== 'string' && /^Warning: /.test(String(update?.content?.text ?? ''))
}

/** An error's own words, safe to show: anything that looks like a key or token is hidden, and it's kept short. */
export function codexCause(error: string): string {
  const text = error
    .replace(/\bbearer\s+\S+/gi, 'Bearer …')
    .replace(/[A-Za-z0-9_\-.+/=]{24,}/g, (w) => (/[0-9]/.test(w) && /[A-Za-z]/.test(w) && !w.startsWith('/') ? '…' : w))
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

/**
 * A sign-in failure, with what Codex said. With an API key in play (Codex's own, or a custom provider's), the
 * key was there but refused, so signing in again isn't the fix: the key Limeade starts Codex with is.
 */
export function codexFailure(e: { error?: string; stage?: string }, env: NodeJS.ProcessEnv = {}): string | undefined {
  if (!/authenticat|not logged in|sign in|unauthori[sz]ed|\b401\b/i.test(e.error ?? '')) return undefined
  const cause = codexCause(e.error ?? '')
  if (env.CODEX_API_KEY || env.OPENAI_API_KEY) {
    return `Codex's provider refused its API key (${cause}). Check the key in Settings › Runtimes or limeade.env (it wins over the service's environment), then restart Limeade`
  }
  return `Codex isn't signed in on this box (${cause}): sign in under Settings › Agents, or pick a local model`
}

/** Writes a file whole, so a Codex starting at the same moment never reads half of it. */
async function replaceFile(path: string, text: string, mode = 0o644): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}`
  await writeFile(tmp, text, { mode })
  await rename(tmp, path)
}

function codexAgent(o: CodexAcpOptions): AcpAgent {
  // Per turn: the role's set and the picked mode Limeade answers approvals for (codexAnswersFor).
  const answering = new WeakMap<TurnRequest, Mode | null>()
  return {
    name: 'Codex',
    handlePrefix: CODEX_HANDLE_PREFIX,
    turn: async (req) => {
      if (!existsSync(o.codexBin)) throw new Error("Codex isn't installed on this box")
      const local = o.local ? await o.local(req.model) : null
      if (o.local && !local) throw new Error(`${req.model} isn't on any of your machines now`)
      const persona = req.agent ? ((await o.persona?.(req.agent)) ?? null) : null
      if (req.agent && !persona) throw new Error(`Codex has no ${req.agent} agent on this box: add it on the Agents page`)
      const answersFor = codexAnswersFor(req.toolSet, req.mode)
      answering.set(req, answersFor)
      // Limeade answering for Auto or Accept edits: Codex asks (read-only, on request), outside Plan's notes.
      const { modeId, config } = codexMode(answersFor ? 'ask' : req.mode)
      const env = { ...process.env, ...o.env }
      // No subagents: Codex starts on a catalog without multi-agent models, read fresh each turn (it's quick)
      // so it never lags Codex's own list. A local model isn't in the catalog.
      let codexPath = o.codexBin
      if (req.noSubagents && !local) {
        await mkdir(o.turnsDir, { recursive: true })
        const catalog = join(o.turnsDir, 'codex-solo-models.json')
        codexPath = join(o.turnsDir, 'codex-solo')
        await replaceFile(catalog, soloCatalog(await (o.models ?? codexModels(o.codexBin))(env)))
        await replaceFile(codexPath, soloLauncher(o.codexBin, catalog), 0o755)
      }
      return {
        env: {
          CODEX_PATH: codexPath,
          CODEX_CONFIG: JSON.stringify({ ...codexConfig(req, local), ...codexRoleConfig(req.toolSet, req.toolSet ? ((await o.mcpServerNames?.().catch(() => [])) ?? []) : []) }),
          // No browser sign-in from a server, and no predicted next prompts (the app doesn't show them).
          NO_BROWSER: '1',
          CODEX_ACP_PROMPT_SUGGESTIONS: 'false',
          // An API key (the hub's environment, or one saved in Settings › Agents) signs Codex in when it has no sign-in of its own.
          ...(!local && (env.CODEX_API_KEY || env.OPENAI_API_KEY) ? { DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: 'api-key' }) } : {}),
        },
        spec: { session: codexSession(req, o, persona), modeId, config },
        inlinePhotos: true,
      }
    },
    tool: codexTool,
    permit: (call, req) => codexPermit(req.toolSet, answering.get(req) ?? null, call, req.cwd ?? o.cwd),
    noise: codexNoise,
    failure: (e) => codexFailure(e, { ...process.env, ...o.env }),
  }
}

export class CodexAcp extends AcpTurns {
  constructor(o: CodexAcpOptions) {
    super(o, codexAgent(o))
  }
}
