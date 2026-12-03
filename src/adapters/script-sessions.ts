// The agent sessions of a server's fleet scripts, for moving them to built-in workers and back: the list
// in <claude dir>/agent-sessions.tsv, their tmux sessions (socket "agents") and Claude Code's transcripts.

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { latestSession, paneStateFrom, parseRegistry, projectFolderName, registryRow, type PaneState, type Registered } from '../domain/workers.ts'

const run = promisify(execFile)

export class ScriptSessions {
  readonly registry: string
  /** Rows moved to built-in workers, kept so the move can be undone by hand. */
  readonly imported: string
  private claudeDir: string
  constructor(claudeDir: string) {
    this.claudeDir = claudeDir
    this.registry = join(claudeDir, 'agent-sessions.tsv')
    this.imported = join(claudeDir, 'agent-sessions.imported.tsv')
  }

  async list(): Promise<Registered[]> {
    return parseRegistry(await fs.readFile(this.registry, 'utf8').catch(() => ''))
  }

  async pane(slug: string): Promise<PaneState> {
    try {
      return paneStateFrom((await run('tmux', ['-L', 'agents', 'capture-pane', '-pt', slug, '-J'], { timeout: 3000 })).stdout)
    } catch {
      return paneStateFrom(null)
    }
  }

  /** Ends its tmux session (and the Claude Code in it). */
  async kill(slug: string): Promise<void> {
    await run('tmux', ['-L', 'agents', 'kill-session', '-t', slug], { timeout: 5000 }).catch(() => undefined)
  }

  /** The newest transcript continuing the session (Remote Control moves the chat on each reconnect); null when it has none. */
  async latest(r: Registered): Promise<string | null> {
    const dir = join(this.claudeDir, 'projects', projectFolderName(r.dir))
    const read = (id: string) => fs.readFile(join(dir, `${id}.jsonl`), 'utf8').catch(() => null)
    const first = await read(r.uuid)
    if (first === null) return null
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.jsonl') && n !== `${r.uuid}.jsonl`)
    // Only transcripts that name a bridge at all can continue it; read those.
    const others: { id: string; jsonl: string }[] = []
    for (const n of names) {
      const jsonl = await read(n.slice(0, -6))
      if (jsonl?.includes('"bridge-session"')) others.push({ id: n.slice(0, -6), jsonl })
    }
    return latestSession({ id: r.uuid, jsonl: first }, others)
  }

  /** Moves a row out of the list (so the boot-time restore leaves it alone) into the imported file, with its newest session. */
  async moveOut(slug: string, session: string): Promise<void> {
    const rows = await this.list()
    const row = rows.find((r) => r.slug === slug)
    if (!row) return
    await fs.appendFile(this.imported, `${registryRow({ ...row, uuid: session })}\n`, { mode: 0o600 })
    await this.write(rows.filter((r) => r.slug !== slug))
  }

  /** Adds rows for the restore script to bring up (moving back to fleet scripts). */
  async add(rows: readonly Registered[]): Promise<void> {
    await this.write([...(await this.list()), ...rows])
  }

  private async write(rows: readonly Registered[]): Promise<void> {
    const tmp = `${this.registry}.tmp`
    await fs.writeFile(tmp, rows.map((r) => `${registryRow(r)}\n`).join(''), { mode: 0o600 })
    await fs.rename(tmp, this.registry)
  }
}
