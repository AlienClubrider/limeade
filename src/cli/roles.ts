// `limeade roles | runtimes | runs`: a role's runtime+model combos, what each runtime can run, and the run
// log of which combo did which job, through the hub's API (the same one Settings uses).
// $LIMEADE_HUB (default http://127.0.0.1:8797); key in $LIMEADE_CONFIG/key.
// Exit codes: 0 ok, 1 Limeade said no, 2 bad usage.

import { hub } from './monitor.ts'
import type { ComboView, RoleView } from '../app/roles.ts'
import type { ComboStats, EngineView, Run } from '../domain/roles.ts'

const USAGE = `limeade roles, runtimes and runs: a worker = Role + Runtime + Model
  limeade runtimes [--json]                        each runtime and the models it can run (older name: engines)
  limeade roles [--json]                           each role and its combos (the first is the default)
  limeade roles show <role> [--json]
  limeade roles set <role> <runtime>/<model> [--note "good for…"] [<runtime>/<model> [--note …]]…
  limeade roles add <role> <runtime>/<model> [--note "…"] [--first]
  limeade roles remove <role> <runtime>/<model>|<number>
  limeade roles clear <role>                       no menu: workers run on the Assistant's runtime and model
  limeade runs [--role r] [--runtime r] [--model m] [--outcome o] [--limit n] [--json]
  limeade runs set <worker> done|failed|escalated  your verdict on a run
Start a worker on a combo: fleet start <role> "<Title>" <folder> <brief> [--runtime r] [--model m]
Example combo: codex/local:llama3.1-8b (Codex running a local model), claude/claude:opus.`

export class UsageError extends Error {}

export interface ComboArg {
  engine: string
  model: string
  note?: string
}

/** "codex/local:llama3.1-8b" -> {engine, model}. */
export function parseCombo(word: string): ComboArg {
  const i = word.indexOf('/')
  if (i <= 0 || i === word.length - 1) throw new UsageError(`a combo is <runtime>/<model>, like claude/claude:opus (got "${word}")`)
  return { engine: word.slice(0, i), model: word.slice(i + 1) }
}

/** Combos in order, each optionally followed by --note "…"; other flags (--first, --json) apart. */
export function parseComboArgs(args: string[]): { combos: ComboArg[]; flags: Record<string, string> } {
  const combos: ComboArg[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--note') {
      const last = combos.at(-1)
      if (!last) throw new UsageError('--note goes after the combo it describes')
      if (i + 1 >= args.length) throw new UsageError('--note needs a value')
      last.note = args[++i]!
    } else if (a === '--first' || a === '--json') flags[a.slice(2)] = '1'
    else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`)
    else combos.push(parseCombo(a))
  }
  return { combos, flags }
}

const plain = (c: ComboArg) => ({ engine: c.engine, model: c.model, ...(c.note ? { note: c.note } : {}) })

export function comboLine(c: ComboView, i: number): string {
  return `  ${i + 1}. ${c.engine}/${c.model}  (${c.engineLabel} · ${c.modelLabel})${i === 0 ? ' [default]' : ''}${c.note ? ` — ${c.note}` : ''}${c.problem ? `\n     ! ${c.problem}` : ''}`
}

export function roleText(r: RoleView): string {
  const head = `${r.id}${r.name && r.name !== r.id ? ` (${r.name})` : ''}`
  if (!r.combos.length) return `${head}: no combos (runs on the Assistant's runtime and model)`
  return `${head}:\n${r.combos.map(comboLine).join('\n')}`
}

export function enginesText(engines: EngineView[]): string {
  return engines
    .map((e) => {
      const state = !e.installed ? 'not installed or off' : e.ready ? 'ready' : 'installed, not signed in (local models still work)'
      const models = e.models.map((m) => `  ${e.id}/${m.id}  ${m.label}${m.online ? '' : ' (offline)'}${m.chatOnly ? ' (chat only: no tools)' : ''}`)
      return [`${e.label} [${e.id}]: ${state}`, ...(models.length ? models : ['  (no models)'])].join('\n')
    })
    .join('\n\n')
}

const ago = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) : '-')

export function runsText(o: { runs: Run[]; stats: ComboStats[] }): string {
  if (!o.runs.length) return 'no runs yet'
  const rows = o.runs.map(
    (r) => `${ago(r.startedAt)}  ${r.outcome.padEnd(9)} ${r.id}  ${r.role ?? '-'} · ${r.engineLabel} · ${r.modelLabel}  (picked by ${r.pickedBy}${r.escalatedTo ? `; escalated to ${r.escalatedTo}` : ''}${r.escalatedFrom ? `; escalates ${r.escalatedFrom}` : ''})`,
  )
  const totals = o.stats.map((s) => `  ${s.role ?? '-'} · ${s.engineLabel} · ${s.modelLabel}: ${s.runs} run${s.runs === 1 ? '' : 's'}, ${s.done} done, ${s.failed} failed, ${s.escalated} escalated${s.stopped ? `, ${s.stopped} stopped` : ''}${s.running ? `, ${s.running} running` : ''}`)
  return `${rows.join('\n')}\n\nBy combo:\n${totals.join('\n')}`
}

const say = (s: string) => process.stdout.write(`${s}\n`)
const rolePath = (id: string) => `/roles/${encodeURIComponent(id)}`

export async function main(argv: string[]): Promise<number> {
  const [cmd = 'help', ...rest] = argv
  const json = rest.includes('--json')
  if (cmd === 'runtimes' || cmd === 'engines') {
    const { engines } = await hub('GET', '/runtimes')
    say(json ? JSON.stringify(engines, null, 2) : enginesText(engines))
    return 0
  }
  if (cmd === 'runs') {
    if (rest[0] === 'set') {
      const [, id, outcome] = rest
      if (!id || !outcome) throw new UsageError('limeade runs set <worker> done|failed|escalated')
      const r: Run = await hub('PATCH', `/runs/${encodeURIComponent(id)}`, { outcome })
      say(`${r.id}: ${r.outcome}`)
      return 0
    }
    const q = new URLSearchParams()
    for (let i = 0; i < rest.length; i++) {
      const k = rest[i]!.replace(/^--/, '').replace(/^runtime$/, 'engine') // --engine is the older name
      if (['role', 'engine', 'model', 'outcome', 'limit'].includes(k) && rest[i]!.startsWith('--')) q.set(k, rest[++i] ?? '')
      else if (rest[i] !== '--json') throw new UsageError(USAGE)
    }
    const out = await hub('GET', `/runs${q.size ? `?${q}` : ''}`)
    say(json ? JSON.stringify(out, null, 2) : runsText(out))
    return 0
  }
  if (cmd !== 'roles') {
    say(USAGE)
    return cmd === 'help' || cmd === '--help' ? 0 : 2
  }
  const [verb = 'list', id, ...more] = rest.filter((a) => a !== '--json')
  if (verb === 'list') {
    const { roles } = await hub('GET', '/roles')
    say(json ? JSON.stringify(roles, null, 2) : roles.map(roleText).join('\n') || 'no roles (add one on the Roles page)')
    return 0
  }
  if (!id) throw new UsageError(USAGE)
  let role: RoleView
  if (verb === 'show') role = await hub('GET', rolePath(id))
  else if (verb === 'clear') role = await hub('PUT', `${rolePath(id)}/combos`, { combos: [] })
  else if (verb === 'set') {
    const { combos } = parseComboArgs(more)
    if (!combos.length) throw new UsageError(`limeade roles set ${id} <runtime>/<model> [--note "…"]…`)
    role = await hub('PUT', `${rolePath(id)}/combos`, { combos: combos.map(plain) })
  } else if (verb === 'add') {
    const { combos, flags } = parseComboArgs(more)
    if (combos.length !== 1) throw new UsageError(`limeade roles add ${id} <runtime>/<model> [--note "…"] [--first]`)
    const now = ((await hub('GET', rolePath(id))) as RoleView).combos.map(plain)
    const next = flags.first ? [plain(combos[0]!), ...now] : [...now, plain(combos[0]!)]
    role = await hub('PUT', `${rolePath(id)}/combos`, { combos: next })
  } else if (verb === 'remove' || verb === 'rm') {
    const which = more[0]
    if (!which) throw new UsageError(`limeade roles remove ${id} <runtime>/<model>|<number>`)
    const now = ((await hub('GET', rolePath(id))) as RoleView).combos.map(plain)
    const n = /^\d+$/.test(which) ? Number(which) - 1 : (() => {
      const c = parseCombo(which)
      return now.findIndex((x) => x.engine === c.engine && x.model === c.model)
    })()
    if (n < 0 || n >= now.length) throw new UsageError(`${which} isn't on ${id}'s list`)
    role = await hub('PUT', `${rolePath(id)}/combos`, { combos: now.filter((_, i) => i !== n) })
  } else throw new UsageError(USAGE)
  say(json ? JSON.stringify(role, null, 2) : roleText(role))
  return 0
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
