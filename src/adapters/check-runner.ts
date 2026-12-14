// Runs a worker's check again for the hub (proof on done): argv straight to the program, no shell, as the
// hub's own user, with a small plain environment (none of the hub's keys), killed with its children after
// the time limit.

import { spawn } from 'node:child_process'
import { tail } from '../domain/proof.ts'
import type { RunCheck } from '../app/proof.ts'

const KEEP = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SHELL']

export const runCheck: RunCheck = (argv, cwd, timeoutMs) =>
  new Promise((done) => {
    const started = Date.now()
    const env: Record<string, string> = { CI: '1', NO_COLOR: '1', DO_NOT_TRACK: '1' }
    for (const k of KEEP) if (process.env[k]) env[k] = process.env[k]!
    let out = ''
    let timedOut = false
    const keep = (b: Buffer) => { out = (out + b.toString('utf8')).slice(-20_000) }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(argv[0]!, argv.slice(1), { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return done({ ok: false, exit: null, timedOut: false, ms: 0, tail: (err as Error).message })
    }
    child.stdout!.on('data', keep)
    child.stderr!.on('data', keep)
    const kill = () => {
      try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
    const finish = (exit: number | null, err?: Error) => {
      clearTimeout(timer)
      done({ ok: !timedOut && exit === 0, exit, timedOut, ms: Date.now() - started, tail: tail(err ? `${out}\n${err.message}` : out, 1500) })
    }
    child.on('error', (err) => finish(null, err))
    child.on('close', (code) => finish(code))
  })
