// Experiment runs' throwaway copies and the OS sandbox check. A git folder is cloned (never a worktree: a
// worktree shares the live repo's config, refs and hooks), checked out at the job's start commit, and every
// remote is removed; gitignored dependency folders are copied so checks run without a network. The live
// folder is only ever read.

import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { sandboxProblem } from '../domain/experiments.ts'
import type { RunWorkspace, SandboxCheck } from '../ports.ts'

const run = promisify(execFile)
/** Dependency folders a clone doesn't have, copied from the live folder when it has them. */
export const DEPENDENCY_DIRS = ['node_modules', '.venv', 'venv', 'vendor']
const COPY_MAX_KB = 1024 * 1024 // a non-git folder: 1 GB

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd: string, ...args: string[]) => run('git', ['-C', cwd, ...args], { env: GIT_ENV, maxBuffer: 4 << 20 }).then((r) => r.stdout.trim())

export class GitRunWorkspace implements RunWorkspace {
  async startCommit(folder: string, at: number): Promise<string | null> {
    try {
      return (await git(folder, 'rev-list', '-1', `--before=${new Date(at).toISOString()}`, 'HEAD')) || null
    } catch {
      return null
    }
  }

  async prepare(folder: string, commit: string | null, dest: string): Promise<void> {
    await fs.mkdir(dest, { recursive: true, mode: 0o700 })
    // <base>/<experiment>/<run>: the base sits in a shared temp folder, so it must be ours alone and not a link.
    const base = dirname(dirname(dest))
    const st = await fs.lstat(base)
    if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      throw new Error(`${base} isn't a private folder of this user, so no copy goes there`)
    }
    const work = join(dest, 'work')
    if (commit) {
      await run('git', ['clone', '--no-hardlinks', '--quiet', '--no-checkout', folder, work], { env: GIT_ENV })
      await git(work, 'checkout', '--quiet', '--detach', commit)
      for (const r of (await git(work, 'remote')).split('\n').filter(Boolean)) await git(work, 'remote', 'remove', r)
      for (const d of DEPENDENCY_DIRS) {
        const from = join(folder, d)
        if (existsSync(from) && !existsSync(join(work, d))) await fs.cp(from, join(work, d), { recursive: true, verbatimSymlinks: true })
      }
      return
    }
    const kb = Number((await run('du', ['-sk', folder])).stdout.split(/\s/)[0])
    if (!(kb < COPY_MAX_KB)) throw new Error('The folder is over 1 GB and not a git repo, so it is too big to copy for a re-run')
    await fs.cp(folder, work, { recursive: true, verbatimSymlinks: true })
    // A git folder copied whole (no commit from before the job): its remotes go too.
    if (existsSync(join(work, '.git'))) {
      for (const r of (await git(work, 'remote').catch(() => '')).split('\n').filter(Boolean)) await git(work, 'remote', 'remove', r)
    }
  }

  async diffStat(dest: string, base: string | null): Promise<string | null> {
    try {
      const work = join(dest, 'work')
      // Copied dependency folders aren't the run's work; git refuses to exclude one it already ignores.
      const copied = []
      for (const d of DEPENDENCY_DIRS) {
        if (!existsSync(join(work, d))) continue
        const ignored = await git(work, 'check-ignore', '-q', d).then(() => true, () => false)
        if (!ignored) copied.push(`:!${d}`)
      }
      await git(work, 'add', '-A', '--', '.', ...copied)
      // Against the start commit: a run may commit its work in the copy.
      return (await git(work, 'diff', '--cached', '--shortstat', base ?? 'HEAD')) || 'no changes'
    } catch {
      return null
    }
  }

  async remove(dest: string): Promise<void> {
    await fs.rm(dest, { recursive: true, force: true })
  }
}

async function onPath(bin: string): Promise<boolean> {
  try {
    await run('sh', ['-c', `command -v ${bin}`])
    return true
  } catch {
    return false
  }
}

/** Is there an OS sandbox for runs here? Checked once and kept; null = ready. */
export class OsSandboxCheck implements SandboxCheck {
  private cached: Promise<string | null> | null = null
  problem(): Promise<string | null> {
    this.cached ??= this.look()
    return this.cached
  }
  private async look(): Promise<string | null> {
    if (process.platform === 'darwin') return sandboxProblem('darwin', { sandboxExec: existsSync('/usr/bin/sandbox-exec') })
    if (process.platform !== 'linux') return sandboxProblem(process.platform, {})
    const bwrap = await onPath('bwrap')
    const socat = await onPath('socat')
    let bwrapWorks = false
    if (bwrap) {
      try {
        await run('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true'], { timeout: 10_000 })
        bwrapWorks = true
      } catch {}
    }
    return sandboxProblem('linux', { bwrap, socat, bwrapWorks })
  }
}
