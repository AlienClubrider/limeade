// Proof on done, the hub's side: before a `done` is recorded, the hub's own code (no model) checks its proof.
// The shape (domain/proof.ts), then every proof file: it exists, is readable, sits in a folder the worker may
// leave proof in, and changed after the worker started. Checks marked `rerun` are run again here, without a
// shell, in the worker's folder, with a time limit; a failed re-run refuses the done.

import { constants, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  RERUN_BUDGET_MS, commandArgv, inside, proofPath, shapeProblems, tail, doneWhenItems,
  type DoneInput, type ProofRecord, type Rerun,
} from '../domain/proof.ts'

/** Runs argv in a folder without a shell, killed after `timeoutMs`. */
export type RunCheck = (argv: string[], cwd: string, timeoutMs: number) => Promise<Rerun>

/** Who is calling done, and what the hub knows about them. */
export interface ProofContext {
  /** Worker slug or monitor id: /tmp/<slug> is theirs. */
  slug: string
  /** Its working folder (relative proof paths start here). */
  folder: string
  /** When it started (ms): proof files must have changed since. */
  startedAt: number
  /** Its brief, for "## Done when" items ('' for none). */
  brief: string
}

export interface ProofDeps {
  home: string
  /** Shared folders proof may also sit in (PROOF_DIRS). */
  shared: readonly string[]
  /** Temp folders whose <slug> subfolder is the caller's (default /tmp). */
  tmp: readonly string[]
  run: RunCheck
  now?: () => number
}

export type ProofResult = { ok: true; record: Omit<ProofRecord, 'line'> } | { ok: false; problems: string[] }

const real = (p: string) => fs.realpath(p).catch(() => null)

export class ProofChecker {
  private d: ProofDeps
  constructor(d: ProofDeps) {
    this.d = d
  }

  /** The folders this caller may leave proof in, resolved (missing ones dropped). */
  private async roots(c: ProofContext): Promise<string[]> {
    const all = [c.folder, ...this.d.shared, ...this.d.tmp.map((t) => join(t, c.slug))]
    return (await Promise.all(all.map(real))).filter((r): r is string => !!r)
  }

  /**
   * The git worktree a path is in, when it's a linked worktree (its .git is a file) made since the worker
   * started: the worker's own worktree. Null otherwise.
   */
  private async worktreeOf(path: string, startedAt: number): Promise<string | null> {
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const st = await fs.lstat(join(dir, '.git')).catch(() => null)
      if (st) return st.isFile() && st.mtimeMs >= startedAt ? dir : null
      if (dirname(dir) === dir) return null
    }
  }

  async check(input: DoneInput, c: ProofContext): Promise<ProofResult> {
    const problems = shapeProblems(input, doneWhenItems(c.brief))
    const roots = await this.roots(c)
    const files: ProofRecord['files'] = []
    for (const raw of input.proof.map((p) => p.trim()).filter(Boolean)) {
      const abs = proofPath(raw, this.d.home, c.folder)
      const path = await real(abs)
      if (!path) { problems.push(`proof ${raw}: no such file`); continue }
      const st = await fs.stat(path).catch(() => null)
      if (!st?.isFile()) { problems.push(`proof ${raw}: not a file`); continue }
      if (!roots.some((r) => inside(path, r)) && !(await this.worktreeOf(path, c.startedAt))) {
        problems.push(`proof ${raw}: outside the folders proof may come from (your folder ${c.folder}, your worktree, /tmp/${c.slug}${this.d.shared.length ? `, ${this.d.shared.join(', ')}` : ''}); copy it there`)
        continue
      }
      if (await fs.access(path, constants.R_OK).then(() => false, () => true)) { problems.push(`proof ${raw}: not readable`); continue }
      if (st.mtimeMs < c.startedAt) { problems.push(`proof ${raw}: last changed ${new Date(st.mtimeMs).toISOString()}, before you started; make it again`); continue }
      files.push({ path, bytes: st.size, modified: new Date(st.mtimeMs).toISOString().replace(/\.\d+Z$/, 'Z') })
    }
    // Re-runs only when everything else is right, so a worker fixing a typo doesn't wait on its tests again.
    const checks: ProofRecord['checks'] = input.checks.map((x) => ({ ...x, ...(x.output ? { output: tail(x.output) } : {}) }))
    if (!problems.length) {
      const now = this.d.now ?? Date.now
      const end = now() + RERUN_BUDGET_MS
      for (const [i, x] of checks.entries()) {
        if (!x.rerun || x.result !== 'pass' || !x.command) continue
        const argv = commandArgv(x.command)
        if (!argv) { problems.push(`checks ${i + 1}: the hub runs commands without a shell; "${x.command}" needs one (pipes, redirects, &&, $). Give a plain command or drop rerun`); continue }
        const cwd = x.cwd ? await real(proofPath(x.cwd, this.d.home, c.folder)) : await real(c.folder)
        if (!cwd || !(roots.some((r) => inside(cwd, r)) || (await this.worktreeOf(join(cwd, 'x'), c.startedAt)))) {
          problems.push(`checks ${i + 1}: cwd ${x.cwd ?? c.folder} is not your folder, your worktree or /tmp/${c.slug}`)
          continue
        }
        const left = end - now()
        if (left <= 0) { problems.push(`checks ${i + 1}: no time left to re-run it (all re-runs share ${RERUN_BUDGET_MS / 1000} s)`); continue }
        const r = await this.d.run(argv, cwd, left)
        x.rerunResult = r
        if (!r.ok) problems.push(`checks ${i + 1} ("${x.what}") failed when the hub re-ran it: ${r.timedOut ? `timed out after ${Math.round(r.ms / 1000)} s` : `exit ${r.exit}`}${r.tail ? `: ${r.tail.slice(-400)}` : ''}`)
      }
    }
    if (problems.length) return { ok: false, problems }
    const at = new Date((this.d.now ?? Date.now)()).toISOString().replace(/\.\d+Z$/, 'Z')
    return {
      ok: true,
      record: {
        at, summary: input.summary.replace(/\s+/g, ' ').trim(), checks, files,
        notChecked: input.not_checked.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean),
      },
    }
  }
}

/** What a refused done tells the worker. */
export function refusal(problems: readonly string[]): string {
  return [
    'done was NOT recorded. Fix these and call done again:',
    ...problems.map((p) => `- ${p}`),
    'Fields: summary (what changed), checks [{what, command?, result: pass|fail, output?, for?: "1", rerun?: true, cwd?}], proof (file paths; [] only if a passing check has output), not_checked (list, or ["nothing"]), left_open, links.',
  ].join('\n')
}
