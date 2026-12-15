// `limeade agents`: add, check, test, turn on or off and remove coding agents (the agent registry, issue #20)
// through the hub's API, the same one Settings uses, so a definition is checked the same way either side.
// $LIMEADE_HUB (default http://127.0.0.1:8797); key in $LIMEADE_CONFIG/key.
// Exit codes: 0 ok, 1 Limeade or the agent failed, 2 bad usage or a definition with errors.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentEntry, PluginEntry, TestResult } from '../app/agent-registry.ts'
import { CAPABILITY_NAMES, type CapabilityName, type Problem } from '../domain/agent-registry.ts'
import { hub } from './monitor.ts'
import type { AgentMcpView } from '../app/agent-mcp.ts'
import type { McpServerStatus } from '../domain/agent-mcp.ts'

const USAGE = `limeade agents: runtimes (coding agents such as Gemini CLI) added by configuration
  limeade agents list [--json]
  limeade agents show <id> [--json]                  what it can do; unsupported features are marked
  limeade agents check (--file <def.json> | --json '<definition>')
  limeade agents add   (--file <def.json> | --json '<definition>') [--test] [--replace]
  limeade agents test <id> [--prompt]                start it and ask what it supports (--prompt: also send one message)
  limeade agents enable <id> | disable <id>
  limeade agents remove <id>                         the file goes to Limeade's bin
  limeade agents mcp <id> [--json]                   its MCP servers, and every server on Limeade's MCP list it could use
  limeade agents mcp <id> set [<server>...]          exactly these (no names: none)
  limeade agents mcp <id> add|remove <server>...
  limeade agents mcp <id> check                      connect to each of its servers and say how it went
  limeade agents help steering | sandbox | lean      how to set up messages mid-turn, the sandbox for Experiments, or lean tools
--file - reads the definition from stdin. Built-in agents (Claude Code, Codex) are set up in Settings › Runtimes.
A definition: { "id", "name", "transport": "acp", "command", "args" } (or "transport": "adapter", "adapter", "options").
Optional: enabled, cwd ("chat" or a folder under home), env (keys only as "\${NAME}"), models [{ id, label, hint, window }],
modes (Limeade's ask/acceptEdits/auto/plan to the agent's own), mcpServers (names from the MCP page),
instructions ("prompt", "session" or "none"), capabilities ({ "images": false }, { "steering": true }), steering, sessionMeta, config, effortConfig, sandbox.`

/** Detail the limeade-agents skill leaves out (each read only when needed): `limeade agents help <topic>`. */
const TOPICS = ['steering', 'sandbox', 'lean']
const TOPIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'defaults', 'skills', 'limeade-agents')

const BOOLEAN = new Set(['test', 'replace', 'prompt'])

export class UsageError extends Error {}

/** "--file x --test" -> { words, flags: { file: 'x', test: '1' } }. `--json` alone (list, show) means JSON output. */
export function parseAgentArgs(args: string[]): { words: string[]; flags: Record<string, string> } {
  const words: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) words.push(a)
    else if (BOOLEAN.has(a.slice(2))) flags[a.slice(2)] = '1'
    else if (a === '--json' && (i + 1 >= args.length || args[i + 1]!.startsWith('--'))) flags.json = ''
    else {
      if (i + 1 >= args.length) throw new UsageError(`${a} needs a value`)
      flags[a.slice(2)] = args[++i]!
    }
  }
  return { words, flags }
}

/** The definition from --file (or stdin) or --json. */
export function definitionFrom(flags: Record<string, string>, read: (path: string) => string = (p) => readFileSync(p === '-' ? 0 : p, 'utf8')): unknown {
  const text = flags.file !== undefined ? read(flags.file) : flags.json
  if (!text) throw new UsageError("give the definition: --file <def.json> or --json '<definition>'")
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new UsageError(`the definition isn't valid JSON: ${(err as Error).message}`)
  }
}

/** One problem per line, `<path>: <message>`, so whoever wrote the definition can fix it and try again. */
export function problemLines(problems: Pick<Problem, 'path' | 'message' | 'level'>[]): string[] {
  return problems.map((p) => `${p.level === 'warning' ? 'warning ' : ''}${p.path || '(file)'}: ${p.message}`)
}

const CAPABILITY_LABEL: Record<CapabilityName, string> = {
  streaming: 'Streams its reply',
  cancel: 'Can be stopped',
  sessions: 'Keeps sessions',
  images: 'Takes photos',
  steering: 'Takes messages mid-turn',
  modes: 'Has modes',
  modelChoice: 'Model choice',
  restartSafe: 'Survives a Limeade restart',
}

/** The capability list, unsupported and unknown ones spelled out. */
export function capabilityLines(entry: Pick<AgentEntry, 'capabilities'>): string[] {
  return CAPABILITY_NAMES.filter((n) => entry.capabilities?.[n]).map((n) => {
    const c = entry.capabilities[n]
    const mark = c.supported === true ? 'yes' : c.supported === false ? 'NOT SUPPORTED' : 'unknown'
    return `  ${CAPABILITY_LABEL[n].padEnd(27)} ${mark}${c.note ? ` · ${c.note}` : ''}`
  })
}

function state(e: AgentEntry): string {
  if (e.builtIn) return 'built in'
  if (!e.enabled) return 'off'
  return e.usable ? 'ready' : 'not usable'
}

/** One agent on one line (and its problems under it), for `list`. */
export function entryLine(e: AgentEntry): string {
  const head = `${e.id.padEnd(14)} ${state(e).padEnd(10)} ${e.name}${e.transport === 'adapter' && e.definition?.adapter ? ` (adapter ${e.definition.adapter})` : ''}`
  return [head, ...problemLines(e.problems).map((l) => `    ${l}`)].join('\n')
}

/** Everything about one agent, for `show` and after `add` or `test`. */
export function entryText(e: AgentEntry): string {
  const lines = [`${e.name} (${e.id}) · ${state(e)} · ${e.transport}${e.file ? ` · ${e.file}` : ''}`]
  if (e.problems.length) lines.push('Problems:', ...problemLines(e.problems).map((l) => `  ${l}`))
  const when = e.discoveredAt ? ` (checked ${e.discoveredAt})` : e.transport === 'acp' ? ` (not tested yet: limeade agents test ${e.id})` : ''
  lines.push(`What it can do${when}:`, ...capabilityLines(e))
  if (e.modes?.length && !e.capabilities?.modes?.note?.includes('Its modes')) lines.push(`Its modes: ${e.modes.join(', ')}`)
  if (e.models?.length) lines.push(`Its models: ${e.models.map((m) => m.id).join(', ')}`)
  // Options a mode can set (modes.<mode>.config), with the values each takes.
  if (e.definition?.mcpServers?.length) lines.push(`Its MCP servers: ${e.definition.mcpServers.join(', ')} (limeade agents mcp ${e.id})`)
  if (e.configOptions?.length) lines.push('Its settings (set them per mode in modes.<mode>.config):', ...e.configOptions.map((o) => `  ${o.id}: ${o.values?.length ? o.values.join(', ') : 'any value'}`))
  return lines.join('\n')
}

const MCP_STATE: Record<McpServerStatus['state'], string> = {
  ready: 'ready', unknown: 'not known yet', unsupported: 'NOT SUPPORTED', 'needs-key': 'NEEDS A KEY', missing: 'GONE', failed: 'FAILED',
}

/** An agent's MCP servers: the ones it has first, then the rest of the list it could take. */
export function mcpText(v: AgentMcpView): string {
  const t = v.transports
  const yes = (b: boolean | null) => (b === null ? 'unknown' : b ? 'yes' : 'no')
  const line = (s: McpServerStatus) => {
    const check = s.check ? ` · last check ${s.check.ok ? 'ok' : 'FAILED'}: ${s.check.detail}` : ''
    return [`  ${s.selected ? '[x]' : '[ ]'} ${s.id.padEnd(16)} ${(s.transport ?? '-').padEnd(5)} ${MCP_STATE[s.state]}${s.description ? ` · ${s.description}` : ''}${check}`,
      ...(s.selected || s.state === 'unsupported' ? s.problems.map((p) => `        ${p}`) : [])].join('\n')
  }
  const picked = v.servers.filter((s) => s.selected)
  const rest = v.servers.filter((s) => !s.selected)
  return [
    `${v.name} (${v.agent}) · MCP transports it takes: stdio yes, http ${yes(t.http)}, sse ${yes(t.sse)}`,
    picked.length ? 'Its MCP servers (added to its own MCP setup each turn):' : 'It has no MCP servers from Limeade (its own MCP setup still applies).',
    ...picked.map(line),
    ...(rest.length ? ['On Limeade\'s MCP list (the MCP page), not given to it:', ...rest.map(line)] : []),
  ].join('\n')
}

/** A connection test, step by step. */
export function testText(t: Pick<TestResult, 'ok' | 'steps'>): string {
  return [
    t.ok ? 'Connection test passed.' : 'Connection test FAILED.',
    ...t.steps.map((s) => `  ${s.ok ? 'ok  ' : 'FAIL'} ${s.step.padEnd(10)} ${s.detail}${s.ms ? ` (${s.ms} ms)` : ''}`),
  ].join('\n')
}

function pluginLine(p: PluginEntry): string {
  return `${p.name.padEnd(14)} ${p.ok ? 'loaded' : `FAILED: ${p.error ?? ''}`}${p.usedBy.length ? ` · used by ${p.usedBy.join(', ')}` : ''}`
}

const path = (id: string) => `/registry/agents/${encodeURIComponent(id)}`

async function main(argv: string[]): Promise<number> {
  const [cmd = 'help', ...rest] = argv
  const { words, flags } = parseAgentArgs(rest)
  const say = (s: string) => process.stdout.write(`${s}\n`)
  const asJson = flags.json === ''
  const needId = () => {
    if (!words[0]) throw new UsageError(USAGE)
    return words[0]
  }
  /** Checks a definition with the hub (never writes). False when it has errors. */
  const check = async (definition: unknown): Promise<boolean> => {
    const { problems } = (await hub('POST', '/registry/agents/validate', { definition })) as { problems: Problem[] }
    for (const l of problemLines(problems)) say(l)
    return !problems.some((p) => p.level === 'error')
  }
  switch (cmd) {
    case 'list':
    case 'ls': {
      const r = (await hub('GET', '/registry/agents')) as { agents: AgentEntry[]; adapters: PluginEntry[] }
      if (asJson) return say(JSON.stringify(r, null, 2)), 0
      for (const e of r.agents) say(entryLine(e))
      if (r.adapters.length) {
        say('\nAdapter plugins:')
        for (const p of r.adapters) say(`  ${pluginLine(p)}`)
      }
      return 0
    }
    case 'show': {
      const e = (await hub('GET', path(needId()))) as AgentEntry
      say(asJson ? JSON.stringify(e, null, 2) : entryText(e))
      return 0
    }
    case 'check':
    case 'validate': {
      const ok = await check(definitionFrom(flags))
      say(ok ? 'The definition is fine.' : 'Fix the errors above and check again.')
      return ok ? 0 : 2
    }
    case 'add': {
      const definition = definitionFrom(flags)
      if (!(await check(definition))) return say('Not added: fix the errors above and try again.'), 2
      const id = (definition as { id?: unknown }).id as string
      const { agents } = (await hub('GET', '/registry/agents')) as { agents: AgentEntry[] }
      const exists = agents.some((a) => a.id === id)
      if (exists && !flags.replace) return say(`There's already an agent '${id}'. Add --replace to change it, or pick another id.`), 2
      let e = (await hub(exists ? 'PUT' : 'POST', exists ? path(id) : '/registry/agents', { definition })) as AgentEntry
      say(`${exists ? 'Changed' : 'Added'} ${e.id}${e.file ? ` (${e.file})` : ''}.`)
      let ok = true
      if (flags.test) {
        const t = (await hub('POST', `${path(id)}/test`, {})) as TestResult
        say(testText(t))
        e = t.entry
        ok = t.ok
      }
      say(entryText(e))
      return ok ? 0 : 1
    }
    case 'test': {
      const id = needId()
      const t = (await hub('POST', `${path(id)}/test`, { prompt: !!flags.prompt })) as TestResult
      say(testText(t))
      say(entryText(t.entry))
      return t.ok ? 0 : 1
    }
    case 'enable':
    case 'disable': {
      const e = (await hub('PATCH', path(needId()), { enabled: cmd === 'enable' })) as AgentEntry
      say(`${e.id} is ${e.enabled ? 'on' : 'off'}${e.enabled && !e.usable ? `, but not usable yet:\n${problemLines(e.problems).map((l) => `  ${l}`).join('\n')}` : ''}`)
      return 0
    }
    case 'remove':
    case 'rm': {
      const id = needId()
      await hub('DELETE', path(id))
      say(`Removed ${id}. Its file is in Limeade's bin if you want it back.`)
      return 0
    }
    case 'mcp': {
      const id = needId()
      const [verb, ...names] = words.slice(1)
      let v: AgentMcpView
      if (!verb || verb === 'show') v = (await hub('GET', `${path(id)}/mcp`)) as AgentMcpView
      else if (verb === 'check') v = (await hub('POST', `${path(id)}/mcp/check`)) as AgentMcpView
      else if (verb === 'set' || verb === 'add' || verb === 'remove' || verb === 'rm') {
        if (verb !== 'set' && !names.length) throw new UsageError(`limeade agents mcp ${id} ${verb} <server>...`)
        const now = verb === 'set' ? [] : ((await hub('GET', `${path(id)}/mcp`)) as AgentMcpView).selected
        const servers = verb === 'set' ? names : verb === 'add' ? [...now, ...names.filter((n) => !now.includes(n))] : now.filter((n) => !names.includes(n))
        v = (await hub('PUT', `${path(id)}/mcp`, { servers })) as AgentMcpView
      } else throw new UsageError(USAGE)
      if (asJson) return say(JSON.stringify(v, null, 2)), 0
      say(mcpText(v))
      // Something picked that a turn can't hand over (or that didn't connect): say so in the exit code.
      return v.servers.some((s) => s.selected && ['unsupported', 'needs-key', 'missing', 'failed'].includes(s.state)) ? 1 : 0
    }
    default:
      if (cmd === 'help' && words[0]) {
        if (!TOPICS.includes(words[0])) throw new UsageError(`limeade agents help ${TOPICS.join(' | ')}`)
        return say(readFileSync(join(TOPIC_DIR, `${words[0]}.md`), 'utf8').trimEnd()), 0
      }
      say(USAGE)
      return cmd === 'help' || cmd === '--help' ? 0 : 2
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    process.stderr.write(`${err.message}\n`)
    process.exitCode = 2
  }
}
