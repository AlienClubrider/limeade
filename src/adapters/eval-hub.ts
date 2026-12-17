// A throwaway Limeade for one eval run (docs/designs/orchestration-evals.md): its own HOME, CONFIG_DIR,
// STATE_DIR, fleet folder, work folder and port, in a private temp folder. Claude signs in with the
// long-lived token only, so none of the user's Claude settings, MCP servers, skills or hooks load, and
// nothing reaches the live hub or its fleet folder. Stopping it kills every process that ran in it.

import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { openSync, closeSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ToolCall } from '../domain/evals.ts'
import { SHIPPED_ROLE_COMBOS } from '../domain/shipped-roles.ts'

export interface EvalHubOptions {
  /** Limeade's own folder (src/main.ts is in it). */
  appDir: string
  /** The Assistant's instructions file to install (front matter and all). */
  assistant: string
  /** CLAUDE_CODE_OAUTH_TOKEN for the runs. */
  claudeToken: string
  /** PATH for the hub and its agents. */
  path: string
  /** A local-model server for local:… models (an Ollama URL); off when absent. */
  ollamaUrl?: string
  /** Every model in the run is local: no role may default to a cloud model. */
  localOnly?: boolean
  log?: (line: string) => void
}

export interface ChatMessage {
  role: string
  source: string
  text: string
  at: string
  /** No phone buzz for it (a [quiet] reply, or the router's own lines). */
  quiet?: boolean
  /** His message went into a running turn. */
  steered?: true
}

export interface ChatView {
  busy: boolean
  waiting?: string[]
  messages: ChatMessage[]
}

export interface Totals {
  tokensIn: number
  tokensOut: number
  llmCalls: number
}

/** Every tool an eval run's agents may use without asking (Claude Code's allow rules; a bare name allows all of its uses). */
export const EVAL_ALLOW = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'WebFetch', 'WebSearch', 'NotebookEdit']

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

export class EvalHub {
  readonly root: string
  readonly home: string
  readonly work: string
  private cfg: string
  private state: string
  private fleet: string
  private port = 0
  private key = ''
  private child: ChildProcess | null = null
  private o: EvalHubOptions
  private log: (line: string) => void

  constructor(o: EvalHubOptions) {
    this.o = o
    this.log = o.log ?? (() => {})
    // realpath: macOS's temp folder is behind a link, and Claude Code names project folders by the real path.
    this.root = realpathSync(mkdtempSync(join(tmpdir(), 'limeade-eval-')))
    chmodSync(this.root, 0o700)
    this.home = join(this.root, 'home')
    this.work = join(this.home, 'work')
    this.cfg = join(this.root, 'config')
    this.state = join(this.root, 'state')
    this.fleet = join(this.root, 'fleet')
    for (const d of [this.home, this.work, this.cfg, this.state, this.fleet, join(this.home, '.claude', 'agents')]) mkdirSync(d, { recursive: true, mode: 0o700 })
    // The chosen Assistant: there before the hub starts, so it never installs its default over it.
    writeFileSync(join(this.home, '.claude', 'agents', 'assistant.md'), o.assistant, { mode: 0o600 })
    // Local-model runs: shipped roles start with no combos (else a "designer" worker would run on Claude),
    // so every worker gets the Assistant's model.
    if (o.localOnly) writeFileSync(join(this.state, 'roles.json'), JSON.stringify({ roles: Object.fromEntries(Object.keys(SHIPPED_ROLE_COMBOS).map((id) => [id, { combos: [] }])) }), { mode: 0o600 })
    // No permission prompts in a run, for any model: nobody is there to answer, so a prompt would measure the
    // setup (can it run node or git here?), not the model. Its own HOME, so this reaches nothing else.
    writeFileSync(join(this.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: EVAL_ALLOW } }), { mode: 0o600 })
    writeFileSync(join(this.home, '.gitconfig'), '[user]\n\tname = Eval User\n\temail = eval@example.invalid\n[init]\n\tdefaultBranch = main\n', { mode: 0o600 })
  }

  /** The task's starting files in the work folder, made a git repo with one commit when asked. */
  seed(files: Record<string, string>, git: boolean): void {
    for (const [rel, text] of Object.entries(files)) {
      const p = join(this.work, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, text)
    }
    if (git) {
      const g = (...args: string[]) => execFileSync('git', args, { cwd: this.work, env: this.env(), stdio: 'ignore' })
      g('init', '-q', '-b', 'main')
      g('add', '-A')
      g('commit', '-q', '--allow-empty', '-m', 'Start')
    }
  }

  private env(): Record<string, string> {
    return {
      PATH: this.o.path,
      HOME: this.home,
      LANG: process.env.LANG ?? 'C.UTF-8',
      TZ: process.env.TZ ?? 'UTC',
      CONFIG_DIR: this.cfg,
      STATE_DIR: this.state,
      FLEET_HOME: this.fleet,
      // A local-model run measures one model, and the machine never loads a second: every worker on the Assistant's.
      ...(this.o.localOnly ? { WORKERS_ON_ASSISTANT_MODEL: '1' } : {}),
      // The router Assistant (the default) or, with ROUTER_ASSISTANT=0 on the eval runner, the old one.
      ROUTER_ASSISTANT: ['0', '1'].includes(process.env.ROUTER_ASSISTANT ?? '') ? process.env.ROUTER_ASSISTANT! : 'dispatch',
      ...(process.env.ROUTER_MODEL ? { ROUTER_MODEL: process.env.ROUTER_MODEL } : {}),
      WORK_DIR: this.work,
      CHAT_HOME: this.home,
      UPLOADS_DIR: join(this.root, 'uploads'),
      OLLAMA_URL: this.o.ollamaUrl ?? 'http://127.0.0.1:9',
      CLAUDE_CODE_OAUTH_TOKEN: this.o.claudeToken,
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      DO_NOT_TRACK: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
  }

  async start(): Promise<void> {
    this.port = await freePort()
    const fd = openSync(join(this.root, 'hub.log'), 'a', 0o600)
    this.child = spawn(process.execPath, [join(this.o.appDir, 'src', 'main.ts')], {
      cwd: this.o.appDir,
      env: { ...this.env(), PORT: String(this.port) },
      stdio: ['ignore', fd, fd],
      detached: true,
    })
    closeSync(fd)
    const until = Date.now() + 30_000
    while (Date.now() < until) {
      if (this.child.exitCode !== null) throw new Error(`the throwaway hub stopped: ${this.hubLog().slice(-400)}`)
      if (existsSync(join(this.cfg, 'key'))) {
        this.key = readFileSync(join(this.cfg, 'key'), 'utf8').trim()
        try {
          const r = await fetch(`http://127.0.0.1:${this.port}/status`, { headers: { authorization: `Bearer ${this.key}` } })
          if (r.ok) return
        } catch {}
      }
      await sleep(300)
    }
    throw new Error("the throwaway hub didn't start in 30 s")
  }

  hubLog(): string {
    try {
      return readFileSync(join(this.root, 'hub.log'), 'utf8')
    } catch {
      return ''
    }
  }

  async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await r.text()
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`)
    return (text ? JSON.parse(text) : null) as T
  }

  chat(id: string): Promise<ChatView> {
    return this.api('GET', `/chats/${encodeURIComponent(id)}`)
  }

  /** Runs a check's command in the work folder (as the run's user, HOME and all). */
  run(cmd: string): { exit: number; stdout: string } {
    try {
      const stdout = execFileSync('/bin/sh', ['-c', cmd], { cwd: this.work, env: this.env(), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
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

  /** Where the router sent each of his messages, in order (its log; a job by its chat's title). */
  routes(): string[] {
    let text = ''
    try {
      text = readFileSync(join(this.state, 'router-log.jsonl'), 'utf8')
    } catch {
      return []
    }
    const title = (id: string) => {
      try {
        return (JSON.parse(readFileSync(join(this.state, 'chats', `${id}.json`), 'utf8')) as { title?: string }).title ?? id
      } catch {
        return id
      }
    }
    const out: string[] = []
    for (const l of text.split('\n')) {
      try {
        const r = JSON.parse(l) as { route: string; to: string | null }
        if (['held', 'answered'].includes(r.route)) continue
        out.push(r.route === 'job' || r.route === 'move' ? `job:${title(r.to ?? '')}` : r.route)
      } catch {}
    }
    return out
  }

  /** Tool calls from the run's traces: the Assistant's turns' and its workers'. */
  tools(): ToolCall[] {
    const file = join(this.state, 'traces.db')
    if (!existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db.prepare(`SELECT s.tool AS tool, t.kind AS kind FROM spans s JOIN traces t ON t.trace_id = s.trace_id
        WHERE s.op = 'tool' AND s.tool IS NOT NULL ORDER BY s.start_ms`).all() as { tool: string; kind: string }[]
      return rows.map((r) => ({ tool: r.tool, by: r.kind === 'job' ? 'worker' : 'assistant' }))
    } finally {
      db.close()
    }
  }

  /** Workers that ever ran (one status file each) and, per worker that called done, its passing checks. */
  workerRecords(): { started: number; proofs: { worker: string; passing: number }[] } {
    const list = (d: string) => (existsSync(d) ? readdirSync(d) : [])
    const started = list(join(this.fleet, 'status')).filter((f) => f.endsWith('.status')).length
    const proofs = list(join(this.fleet, 'proof'))
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        let passing = 0
        for (const line of readFileSync(join(this.fleet, 'proof', f), 'utf8').split('\n')) {
          try {
            passing = Math.max(passing, (JSON.parse(line).checks ?? []).filter((c: { result?: string }) => c.result === 'pass').length)
          } catch {}
        }
        return { worker: f.slice(0, -'.jsonl'.length), passing }
      })
    return { started, proofs }
  }

  /** Tokens and model calls from Claude Code's own session files in the run's HOME (every chat, worker and turn). */
  totals(): Totals {
    const t: Totals = { tokensIn: 0, tokensOut: 0, llmCalls: 0 }
    const seen = new Set<string>()
    const walk = (d: string) => {
      for (const name of existsSync(d) ? readdirSync(d) : []) {
        const p = join(d, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (name.endsWith('.jsonl')) {
          for (const line of readFileSync(p, 'utf8').split('\n')) {
            let j: any
            try {
              j = JSON.parse(line)
            } catch {
              continue
            }
            const m = j?.message
            if (j?.type !== 'assistant' || !m?.usage || !m.id || seen.has(m.id)) continue
            seen.add(m.id)
            const u = m.usage
            t.llmCalls++
            t.tokensIn += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
            t.tokensOut += u.output_tokens ?? 0
          }
        }
      }
    }
    walk(join(this.home, '.claude', 'projects'))
    return t
  }

  /** Stops the hub and every process that ran in this run (turn keepers, agents), then deletes the folder. */
  async stop(): Promise<void> {
    if (this.child?.pid) {
      try {
        process.kill(-this.child.pid, 'SIGTERM')
      } catch {}
    }
    for (let i = 0; i < 3; i++) {
      const left = this.processes()
      if (!left.length) break
      for (const pid of left) {
        try {
          process.kill(pid, i < 2 ? 'SIGTERM' : 'SIGKILL')
        } catch {}
      }
      await sleep(1000)
    }
    rmSync(this.root, { recursive: true, force: true })
  }

  /** Processes whose environment points into this run (Linux: /proc). */
  private processes(): number[] {
    if (!existsSync('/proc/self/environ')) return []
    const mark = `HOME=${this.home}`
    const out: number[] = []
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue
      try {
        if (readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(mark)) out.push(Number(name))
      } catch {}
    }
    return out
  }
}
