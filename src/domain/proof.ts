// Proof on done: what a worker's (or a monitor run's) `done` must carry, and the rules the hub's own code
// checks it by before the done is recorded. Pure: the file and re-run checks live in app/proof.ts.

import { isAbsolute, relative, resolve, sep } from 'node:path'

/** One check the worker ran: what, how, and how it came out. */
export interface ProofCheck {
  what: string
  command?: string
  result: 'pass' | 'fail'
  /** An excerpt of what it printed. */
  output?: string
  /** Which "Done when" items it covers ("1", "2,3"). */
  for?: string
  /** Ask the hub to run `command` again itself (a failed re-run refuses the done). */
  rerun?: boolean
  /** Where to re-run it (default: the worker's folder); must be a folder proof may come from. */
  cwd?: string
}

/** What `done` carries. */
export interface DoneInput {
  summary: string
  checks: ProofCheck[]
  proof: string[]
  not_checked: string[]
  left_open: string[]
  links?: string[]
}

/** The hub's own re-run of a check. */
export interface Rerun {
  ok: boolean
  exit: number | null
  timedOut: boolean
  ms: number
  tail: string
}

/** A done's proof as kept with the status line it wrote (fleet/proof/<slug>.jsonl). */
export interface ProofRecord {
  at: string
  /** The status line text it goes with. */
  line: string
  summary: string
  checks: (ProofCheck & { rerunResult?: Rerun })[]
  /** Full paths, as found. */
  files: { path: string; bytes: number; modified: string }[]
  notChecked: string[]
}

export const MAX_CHECKS = 20
export const MAX_OUTPUT = 1500
/** All of one done's re-runs together. */
export const RERUN_BUDGET_MS = 120_000

const one = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')

/** The numbers of a brief's "## Done when" items ("1. …", "2) …"), in order; [] when it has none. */
export function doneWhenItems(brief: string): number[] {
  const lines = brief.split('\n')
  const start = lines.findIndex((l) => /^#{1,6}\s*done when\b/i.test(l.trim()))
  if (start < 0) return []
  const out: number[] = []
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l.trim())) break
    const m = /^\s*(\d+)[.)]\s+\S/.exec(l)
    if (m && !out.includes(Number(m[1]))) out.push(Number(m[1]))
  }
  return out
}

/** Done-when numbers a check's `for` names ("1", "2, 3", "#4"). */
const forNumbers = (s: string | undefined) => [...(s ?? '').matchAll(/\d+/g)].map((m) => Number(m[0]))
/** The Done-when number a not_checked line starts with ("3: no device here", "#3 …"), or null. */
const leadingNumber = (s: string) => {
  const m = /^\s*#?(\d+)\b/.exec(s)
  return m ? Number(m[1]) : null
}

/**
 * What's wrong with a done's shape, before any file or command is looked at: each problem one plain line
 * the worker can act on. `doneWhen`: the brief's Done-when item numbers, each to be in a check's `for` or
 * at the start of a not_checked line.
 */
export function shapeProblems(d: DoneInput, doneWhen: readonly number[] = []): string[] {
  const p: string[] = []
  if (!one(d.summary)) p.push('summary is empty: say what changed, in plain words')
  if (!d.checks.length) p.push('checks is empty: list at least one check you ran ({what, command, result, output})')
  if (d.checks.length > MAX_CHECKS) p.push(`checks has ${d.checks.length} items; keep it to ${MAX_CHECKS}`)
  d.checks.forEach((c, i) => {
    if (!one(c.what)) p.push(`checks ${i + 1}: what is empty`)
    if (c.rerun && !one(c.command)) p.push(`checks ${i + 1}: rerun needs a command`)
  })
  if (!d.not_checked.length || d.not_checked.every((s) => !one(s))) p.push('not_checked is empty: list what you did not check, or say "nothing"')
  if (!d.proof.filter((s) => one(s)).length && !d.checks.some((c) => c.result === 'pass' && one(c.output))) {
    p.push('proof is empty and no passing check has output: give files (screenshots, logs, test output) or paste an output excerpt into a check')
  }
  if (doneWhen.length) {
    const covered = new Set([...d.checks.flatMap((c) => forNumbers(c.for)), ...d.not_checked.map(leadingNumber).filter((n): n is number => n !== null)])
    const missing = doneWhen.filter((n) => !covered.has(n))
    if (missing.length) p.push(`Done when item${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} in no check's "for" and no not_checked line (start it with the number, e.g. "${missing[0]}: why not")`)
  }
  return p
}

/** Is `path` the folder `root` or inside it? Both already resolved (symlinks followed). */
export function inside(path: string, root: string): boolean {
  const r = relative(root, path)
  return r === '' || (!!r && !r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r))
}

/** A proof path as written ("~/x", "/x", or relative to the worker's folder) made absolute. */
export function proofPath(p: string, home: string, folder: string): string {
  const t = p.trim()
  if (t === '~') return home
  if (t.startsWith('~/')) return resolve(home, t.slice(2))
  return resolve(folder, t)
}

/**
 * A check's command as argv, run without a shell: words split on spaces, "…" and '…' kept together.
 * Null when it needs a shell (pipes, redirects, ;, &&, $, backticks outside quotes) or is empty. Nothing is expanded.
 */
export function commandArgv(cmd: string): string[] | null {
  if (/[\n\r]/.test(cmd)) return null
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cmd))) {
    // Shell syntax in a bare word (a pipe, &&, $VAR, a stray quote) would mean something else here: refused.
    // Inside quotes it is just text, passed as it is.
    if (m[3] !== undefined && /[|;&<>`$\\"']/.test(m[3])) return null
    out.push(m[1] ?? m[2] ?? m[3]!)
  }
  return out.length ? out : null
}

/** The end of some output, kept short. */
export function tail(s: string, n = MAX_OUTPUT): string {
  const t = s.trim()
  return t.length > n ? `…${t.slice(-(n - 1))}` : t
}

/** The proof in a few words, for the done event: "Proof: 3 checks (3 pass, 1 re-run by the hub), 2 files; not checked: x". */
/** Every check passed, and every one the hub re-ran passed again: the job needs nothing more from its worker. */
export function proofPassed(r: Pick<ProofRecord, 'checks'>): boolean {
  return r.checks.length > 0 && r.checks.every((c) => c.result === 'pass' && (!c.rerunResult || c.rerunResult.ok))
}

export function proofLine(r: ProofRecord): string {
  const pass = r.checks.filter((c) => c.result === 'pass').length
  const fail = r.checks.length - pass
  const reran = r.checks.filter((c) => c.rerunResult).length
  const counts = [`${pass} pass`, fail ? `${fail} fail` : '', reran ? `${reran} re-run by the hub` : ''].filter(Boolean).join(', ')
  const nc = r.notChecked.map(one).filter(Boolean)
  const nothing = nc.length === 1 && /^(nothing|none)\.?$/i.test(nc[0]!)
  const notChecked = nothing ? 'nothing' : nc.join('; ')
  const clipped = notChecked.length > 200 ? `${notChecked.slice(0, 199)}…` : notChecked
  return `Proof: ${r.checks.length} check${r.checks.length === 1 ? '' : 's'} (${counts}), ${r.files.length} file${r.files.length === 1 ? '' : 's'}; not checked: ${clipped}`
}

/** The proof in full, for `workers <name>`: one line per check, file and thing not checked, indented. */
export function proofText(r: ProofRecord, indent = '    '): string[] {
  return [
    ...r.checks.map((c) => {
      const re = c.rerunResult ? ` [hub re-ran it: ${c.rerunResult.ok ? 'pass' : c.rerunResult.timedOut ? 'timed out' : `exit ${c.rerunResult.exit}`}, ${Math.round(c.rerunResult.ms / 1000)} s]` : ''
      const out = one(c.output)
      return `${indent}${c.result === 'pass' ? 'PASS' : 'FAIL'} ${one(c.what)}${c.for ? ` (for ${one(c.for)})` : ''}${c.command ? `: \`${one(c.command)}\`` : ''}${re}${out ? ` → ${out.length > 300 ? `${out.slice(0, 299)}…` : out}` : ''}`
    }),
    ...r.files.map((f) => `${indent}file ${f.path} (${f.bytes} bytes, ${f.modified})`),
    `${indent}not checked: ${r.notChecked.map(one).filter(Boolean).join('; ')}`,
  ]
}

/** What the event says about a done with no proof (written with `fleet status done`). */
export const NO_PROOF = '[no proof: reported with fleet status]'

/**
 * The proof a done status line carried, or null when it carried none (written with `fleet status done`).
 * A proof goes with the line it wrote: same text, written within ten minutes after it was checked.
 */
export function proofFor(line: { at: string; state: string; text: string }, proofs: readonly ProofRecord[]): ProofRecord | null {
  if (line.state !== 'done') return null
  const at = Date.parse(line.at)
  for (let i = proofs.length - 1; i >= 0; i--) {
    const p = proofs[i]!
    const gap = at - Date.parse(p.at)
    if (p.line === line.text && gap >= -5_000 && gap <= 10 * 60_000) return p
  }
  return null
}
