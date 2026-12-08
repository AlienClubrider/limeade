// The Playground's scratch folders: each test works in a new, empty git repo of its own (one empty commit), so
// `git log`, `git diff` and commits work like anywhere else. No folder of yours is ever copied or read.

import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PlaygroundFolders } from '../app/playground.ts'

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())))
  })

/** What the Playground wrote into a scratch folder's .claude, so the next turn takes away only its own. */
const MARK = '.limeade-playground.json'
/** A scratch folder's first commit is Limeade's, whatever git identity this computer has. */
const AS_LIMEADE = ['-c', 'user.name=Limeade', '-c', 'user.email=limeade@localhost', '-c', 'commit.gpgsign=false']
// Claude Code's sandbox also leaves empty stand-ins for the dotfiles it guards in the working folder.
const SANDBOX_STAND_INS = ['/.bashrc', '/.bash_profile', '/.profile', '/.zshrc', '/.zprofile', '/.gitconfig', '/.gitmodules', '/.idea/', '/.vscode/']
const EXCLUDE = ['/.claude/agents/', '/.claude/skills/', `/.claude/${MARK}`, ...SANDBOX_STAND_INS]

export class PlaygroundFolderFiles implements PlaygroundFolders {
  private base: string
  constructor(base: string) {
    this.base = base
  }

  /** The scratch base: a folder of this user's alone, not a link (it sits in the shared temp folder). */
  private async ownBase() {
    await fs.mkdir(this.base, { recursive: true, mode: 0o700 })
    const st = await fs.lstat(this.base)
    if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
      throw new Error(`${this.base} isn't a private folder of this user, so no scratch folder goes there`)
    }
  }

  async prepare(dest: string): Promise<void> {
    await this.ownBase()
    const work = join(dest, 'work')
    await fs.rm(dest, { recursive: true, force: true })
    await fs.mkdir(work, { recursive: true, mode: 0o700 })
    await git(work, ['init', '-q'])
    await git(work, [...AS_LIMEADE, 'commit', '-q', '--allow-empty', '-m', 'Scratch folder'])
  }

  async setUp(work: string, agent: { id: string; text: string } | null, skills: readonly { id: string; folder: string }[]): Promise<void> {
    const dir = join(work, '.claude')
    await fs.mkdir(join(dir, 'agents'), { recursive: true })
    await fs.mkdir(join(dir, 'skills'), { recursive: true })
    let before: { agent?: string; skills?: string[] } = {}
    try {
      before = JSON.parse(await fs.readFile(join(dir, MARK), 'utf8'))
    } catch {}
    if (before.agent && before.agent !== agent?.id) await fs.rm(join(dir, 'agents', `${before.agent}.md`), { force: true })
    for (const id of before.skills ?? []) await fs.rm(join(dir, 'skills', id), { recursive: true, force: true })
    if (agent) await fs.writeFile(join(dir, 'agents', `${agent.id}.md`), agent.text)
    const names: string[] = []
    for (const s of skills) {
      // A plugin's skill ("plugin:name") goes in as its own name.
      const name = s.id.split(':').at(-1)!
      await fs.cp(s.folder, join(dir, 'skills', name), { recursive: true, dereference: true })
      names.push(name)
    }
    await fs.writeFile(join(dir, MARK), JSON.stringify({ agent: agent?.id, skills: names }))
    await this.exclude(work)
  }

  /** Keeps the Playground's own files out of the scratch folder's git status. */
  private async exclude(work: string) {
    const file = join(work, '.git', 'info', 'exclude')
    if (!existsSync(join(work, '.git'))) return
    const now = await fs.readFile(file, 'utf8').catch(() => '')
    const add = EXCLUDE.filter((l) => !now.split('\n').includes(l))
    if (!add.length) return
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.appendFile(file, `${now && !now.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`)
  }

  async readSkills(work: string): Promise<{ id: string; content: string }[]> {
    const dir = join(work, 'skills')
    const out: { id: string; content: string }[] = []
    for (const id of await fs.readdir(dir).catch(() => [] as string[])) {
      const content = await fs.readFile(join(dir, id, 'SKILL.md'), 'utf8').catch(() => null)
      if (content !== null) out.push({ id, content })
    }
    return out
  }

  async writeSkill(work: string, id: string, content: string): Promise<void> {
    await fs.mkdir(join(work, 'skills', id), { recursive: true })
    await fs.writeFile(join(work, 'skills', id, 'SKILL.md'), content)
  }

  async exists(dest: string): Promise<boolean> {
    return existsSync(dest)
  }

  async remove(dest: string): Promise<void> {
    // Only ever inside the scratch base.
    if (!dest.startsWith(this.base + '/')) throw new Error(`${dest} isn't a Playground folder`)
    await fs.rm(dest, { recursive: true, force: true })
  }
}
