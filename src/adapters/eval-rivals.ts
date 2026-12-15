// Rival harnesses for the evals (docs/designs/orchestration-evals.md, "Other harnesses"): the same task, in a
// throwaway folder of its own, driven through the harness's own headless command, then held to the outcome
// checks only. Each harness keeps its own sign-in and settings; this only hands it the words and the folder,
// switches its telemetry off and reads what it reports about tokens.

import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RivalOutcome, RivalRun } from '../app/evals.ts'

/** Switched off in every harness this starts. */
export const NO_TELEMETRY: Record<string, string> = {
  DO_NOT_TRACK: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  OTEL_SDK_DISABLED: 'true',
  npm_config_update_notifier: 'false',
}

/** A one-shot harness gets the messages as one prompt, oldest first, the way it would read a thread. */
export function joinMessages(messages: string[]): string {
  if (messages.length === 1) return messages[0]!
  return [`Here is what I've said so far, oldest first. Act on the last message; the earlier ones still apply.`,
    ...messages.map((m, i) => `[Message ${i + 1} of ${messages.length}]\n${m}`)].join('\n\n')
}

/** The throwaway folder a rival run works in: work/ for the task, a git identity of its own, removed on stop. */
export abstract class RivalFolder implements RivalRun {
  readonly root: string
  readonly work: string
  protected gitconfig: string

  constructor(prefix: string) {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), `limeade-eval-${prefix}-`)))
    chmodSync(this.root, 0o700)
    this.work = join(this.root, 'work')
    mkdirSync(this.work, { recursive: true, mode: 0o700 })
    this.gitconfig = join(this.root, 'gitconfig')
    writeFileSync(this.gitconfig, '[user]\n\tname = Eval User\n\temail = eval@example.invalid\n[init]\n\tdefaultBranch = main\n', { mode: 0o600 })
  }

  /** Git in the run (the harness's and the checks') uses the folder's identity, never the user's. */
  protected gitEnv(): Record<string, string> {
    return { GIT_CONFIG_GLOBAL: this.gitconfig, GIT_TERMINAL_PROMPT: '0' }
  }

  seed(files: Record<string, string>, git: boolean): void {
    for (const [rel, text] of Object.entries(files)) {
      const p = join(this.work, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, text)
    }
    if (git) {
      const g = (...args: string[]) => execFileSync('git', args, { cwd: this.work, env: { ...process.env, ...this.gitEnv() }, stdio: 'ignore' })
      g('init', '-q', '-b', 'main')
      g('add', '-A')
      g('commit', '-q', '--allow-empty', '-m', 'Start')
    }
  }

  abstract converse(messages: string[], deadline: number): Promise<RivalOutcome>

  run(cmd: string): { exit: number; stdout: string } {
    try {
      const stdout = execFileSync('/bin/sh', ['-c', cmd], { cwd: this.work, env: { ...process.env, ...this.gitEnv() }, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
      return { exit: 0, stdout }
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string }
      return { exit: e.status ?? 1, stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` }
    }
  }

  readWorkFile(rel: string): string | null {
    try {
      return readFileSync(join(this.work, rel), 'utf8')
    } catch {
      return null
    }
  }

  async stop(): Promise<void> {
    rmSync(this.root, { recursive: true, force: true })
  }
}

/** Runs a command to its end or the deadline (then its whole process group is stopped). */
export function runToEnd(cmd: string, args: string[], o: { cwd: string; env: Record<string, string>; deadline: number; stdin?: string }):
  Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const kill = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig)
      } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill('SIGTERM')
      setTimeout(() => kill('SIGKILL'), 5000).unref()
    }, Math.max(1000, o.deadline - Date.now()))
    child.stdout.on('data', (d: Buffer) => (stdout += d))
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d).slice(-200_000)))
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}${err.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.end(o.stdin ?? '')
  })
}

export interface OpenWorkerOptions {
  /** The `openworker` command. */
  bin: string
  /** The model as OpenWorker names it (provider:model). */
  model: string
  /** Its environment (its state folder, provider addresses); telemetry is switched off on top. */
  env: Record<string, string>
}

/**
 * OpenWorker (openworker.com): `openworker run`, its headless one-task mode, with approvals bypassed and
 * questions auto-answered (nobody is there). It has no follow-up turns, so several messages go as one prompt.
 */
export class OpenWorkerRun extends RivalFolder {
  private o: OpenWorkerOptions
  constructor(o: OpenWorkerOptions) {
    super('openworker')
    this.o = o
  }

  async converse(messages: string[], deadline: number): Promise<RivalOutcome> {
    const out = join(this.root, 'record')
    const secs = Math.max(30, Math.floor((deadline - Date.now()) / 1000) - 15)
    const r = await runToEnd(this.o.bin, ['run', '--prompt-file', '-', '--workspace', this.work, '--model', this.o.model,
      '--approval-mode', 'bypass-approvals', '--auto-answer', '--timeout-seconds', String(secs), '--out', out], {
      cwd: this.work, env: { ...this.o.env, ...this.gitEnv(), ...NO_TELEMETRY }, deadline, stdin: joinMessages(messages),
    })
    let summary: any = {}
    try {
      summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'))
    } catch {}
    const tk = summary.tokens ?? {}
    const totals = {
      tokensIn: (tk.input ?? 0) + (tk.cache_read ?? 0) + (tk.cache_write ?? 0),
      tokensOut: tk.output ?? 0,
      llmCalls: summary.model_calls ?? 0,
    }
    const reply = r.stdout.trim()
    const failed = r.timedOut ? null : summary.outcome && summary.outcome !== 'completed' ? `${summary.outcome}: ${summary.error ?? ''}` : r.code !== 0 ? `exit ${r.code}: ${r.stderr.trim().slice(-300)}` : null
    return {
      replies: reply ? [reply] : [],
      asked: summary.answers?.questions_answered ?? 0,
      end: r.timedOut || summary.outcome === 'timeout' ? 'capped' : failed ? 'error' : 'settled',
      ...(failed ? { error: failed } : r.timedOut ? { error: 'hit its time cap' } : {}),
      totals,
      log: `${existsSync(join(out, 'summary.json')) ? JSON.stringify(summary).slice(0, 4000) : ''}\n${r.stderr.slice(-8000)}`,
    }
  }
}

export interface InfinitaryOptions {
  /** An Infinitary checkout with its node_modules installed. */
  checkout: string
  /** Limeade's driver for it (evals/rivals/infinitary.ts). */
  driver: string
  /** The model Infinitary is pinned to, as it names it (anthropic-claude/<id>); absent: its own routing. */
  pin?: string
  /** Claude's long-lived sign-in, the only login the run's home holds. */
  claudeToken: string
  path: string
  quietSecs?: number
}

/**
 * Infinitary (infinitary-labs/infinitary-apps): its core booted headless on a fresh state folder (the way its
 * own benchmark does), a first mate and crew on the installed Claude Code. The work folder is its project, so it
 * must be a git repo: one is made when the task has none. Finished work lands by itself (autonomy on); any card
 * still waiting on the user is answered with its default and counted as a question.
 */
export class InfinitaryRun extends RivalFolder {
  private o: InfinitaryOptions
  private home: string
  constructor(o: InfinitaryOptions) {
    super('infinitary')
    this.o = o
    this.home = join(this.root, 'home')
    mkdirSync(join(this.home, '.claude'), { recursive: true, mode: 0o700 })
    // Claude Code's own file store, holding only the long-lived token (it never needs renewing in a run).
    const year = Date.now() + 300 * 24 * 3600_000
    writeFileSync(join(this.home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: o.claudeToken, refreshToken: '', expiresAt: year, scopes: ['user:inference'], subscriptionType: 'max' },
    }), { mode: 0o600 })
  }

  seed(files: Record<string, string>, _git: boolean): void {
    super.seed(files, true)
  }

  async converse(messages: string[], deadline: number): Promise<RivalOutcome> {
    const file = join(this.root, 'messages.json')
    writeFileSync(file, JSON.stringify(messages), { mode: 0o600 })
    const r = await runToEnd(process.execPath, [this.o.driver, '--infinitary', this.o.checkout, '--state', join(this.root, 'state'),
      '--work', this.work, '--messages', file, '--deadline', String(deadline - 20_000), ...(this.o.pin ? ['--pin', this.o.pin] : []),
      ...(this.o.quietSecs ? ['--quiet-secs', String(this.o.quietSecs)] : [])], {
      cwd: this.root, deadline: deadline + 60_000,
      env: { PATH: this.o.path, HOME: this.home, LANG: process.env.LANG ?? 'C.UTF-8', TZ: process.env.TZ ?? 'UTC', ...this.gitEnv(), ...NO_TELEMETRY, INFINITARY_TELEMETRY: '0', PI_OFFLINE: '1' },
    })
    const line = r.stdout.split('\n').reverse().find((l) => l.startsWith('@@RESULT '))
    const log = r.stderr.split('\n').filter((l) => !l.startsWith('[ticker]')).join('\n')
    if (!line) return { replies: [], asked: 0, end: 'error', error: `the driver said nothing: ${r.stderr.trim().slice(-300)}`, totals: { tokensIn: 0, tokensOut: 0, llmCalls: 0 }, log }
    const j = JSON.parse(line.slice('@@RESULT '.length))
    return { replies: j.replies ?? [], asked: (j.asked ?? []).length, end: j.end, ...(j.error ? { error: j.error } : {}), totals: j.totals, log }
  }

  async stop(): Promise<void> {
    // Anything the run left going (its Claude clients) is found by the home it ran in.
    const mark = `HOME=${this.home}`
    for (let i = 0; i < 3; i++) {
      const left = existsSync('/proc/self/environ') ? readdirSync('/proc').filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid).filter((n) => {
        try {
          return readFileSync(`/proc/${n}/environ`, 'latin1').split('\0').includes(mark)
        } catch {
          return false
        }
      }) : []
      if (!left.length) break
      for (const pid of left) {
        try {
          process.kill(Number(pid), i < 2 ? 'SIGTERM' : 'SIGKILL')
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    await super.stop()
  }
}
