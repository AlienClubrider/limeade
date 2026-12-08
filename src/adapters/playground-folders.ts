// The Playground's scratch folders. A git folder is cloned at HEAD (never a worktree: that shares the live
// repo's config, refs and hooks), its staged and unstaged changes and untracked files laid on top so the
// copy looks like the folder does now, and every remote removed. Dependency folders are linked, not copied
// (a test's shell can only write inside its copy, so the live ones stay as they are). Any other folder is
// copied whole, up to 1 GB. The live folder is only ever read.

import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { PlaygroundFolders } from '../app/playground.ts'
import { DEPENDENCY_DIRS, GitRunWorkspace } from './run-workspace.ts'

const run = promisify(execFile)
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd: string, args: string[], input?: string) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, ...args], { env: GIT_ENV, maxBuffer: 256 << 20, encoding: 'buffer' }, (err, stdout) => (err ? reject(err) : resolve(stdout.toString('utf8').trim())))
    if (input !== undefined) child.stdin?.end(input)
  })
const gitBytes = (cwd: string, args: string[]) => run('git', ['-C', cwd, ...args], { env: GIT_ENV, maxBuffer: 256 << 20, encoding: 'buffer' }).then((r) => r.stdout)

/** What the Playground wrote into a copy's .claude, so the next turn takes away only its own. */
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
      throw new Error(`${this.base} isn't a private folder of this user, so no copy goes there`)
    }
  }

  async prepare(source: string | null, dest: string): Promise<void> {
    await this.ownBase()
    const work = join(dest, 'work')
    await fs.rm(dest, { recursive: true, force: true })
    await fs.mkdir(dest, { recursive: true, mode: 0o700 })
    if (!source) {
      await fs.mkdir(work, { recursive: true })
      // A real repo with one commit, so `git log`, `git diff` and commits work like anywhere else.
      await git(work, ['init', '-q'])
      await git(work, [...AS_LIMEADE, 'commit', '-q', '--allow-empty', '-m', 'Scratch folder'])
      return
    }
    const top = await git(source, ['rev-parse', '--show-toplevel']).catch(() => null)
    const head = top ? await git(source, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null) : null
    if (!top || top !== source || !head) {
      // Not the top of a git folder with commits: a plain copy (the experiments' rule, 1 GB at most), made a
      // repo with the copy as its first commit, so `git diff` shows what the test changed.
      await new GitRunWorkspace().prepare(source, null, dest)
      if (!existsSync(join(work, '.git'))) {
        await git(work, ['init', '-q'])
        await git(work, ['add', '-A'])
        await git(work, [...AS_LIMEADE, 'commit', '-q', '--allow-empty', '-m', `Copy of ${source.split('/').at(-1)}`])
      }
      return
    }
    await run('git', ['clone', '--no-hardlinks', '--quiet', source, work], { env: GIT_ENV })
    for (const r of (await git(work, ['remote'])).split('\n').filter(Boolean)) await git(work, ['remote', 'remove', r])
    const staged = await gitBytes(source, ['diff', '--cached', '--binary'])
    if (staged.length) await git(work, ['apply', '--index', '--whitespace=nowarn'], staged.toString('utf8'))
    const unstaged = await gitBytes(source, ['diff', '--binary'])
    if (unstaged.length) await git(work, ['apply', '--whitespace=nowarn'], unstaged.toString('utf8'))
    const untracked = (await git(source, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
    for (const f of untracked.slice(0, 5000)) {
      await fs.mkdir(dirname(join(work, f)), { recursive: true })
      await fs.cp(join(source, f), join(work, f), { verbatimSymlinks: true }).catch(() => undefined)
    }
    for (const d of DEPENDENCY_DIRS) {
      if (existsSync(join(source, d)) && !existsSync(join(work, d))) await fs.symlink(join(source, d), join(work, d))
    }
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

  /** Keeps the Playground's own files out of the copy's git status. */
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

  async list(root: string): Promise<{ path: string; git: boolean }[]> {
    const out: { path: string; git: boolean }[] = []
    for (const e of await fs.readdir(root, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
      out.push({ path: join(root, e.name), git: existsSync(join(root, e.name, '.git')) })
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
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
