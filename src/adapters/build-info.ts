// Which Limeade build is running, read once at start: the package version, a fingerprint of the code
// and, when known, the date of its commit. The fingerprint is a hash of the files that run (package.json,
// bin, src, public, defaults), so two computers show the same one exactly when they run the same code,
// whether from a git checkout, the public repo or an installed copy. The date comes from a git checkout
// of Limeade itself, or from the build.json the installer leaves in an installed copy (bin/build-stamp.mjs);
// without either there is no date: nothing made up.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export interface BuildInfo {
  version: string
  /** Short hash of the running code. */
  code?: string
  /** The code's commit date (ISO 8601), when known. */
  committedAt?: string
}

/** What runs: the installer's copy list minus docs, which the public repo leaves out. */
const CODE = ['package.json', 'bin', 'src', 'public', 'defaults']

export function readBuildInfo(appDir: string, version: string): BuildInfo {
  const code = codeFingerprint(appDir)
  const committedAt = fromGit(appDir) ?? fromStampFile(appDir)
  return { version, ...(code ? { code } : {}), ...(committedAt ? { committedAt } : {}) }
}

export function codeFingerprint(dir: string): string | null {
  try {
    const hash = createHash('sha256')
    for (const rel of CODE.flatMap((p) => files(dir, p)).sort()) {
      const body = readFileSync(join(dir, rel))
      hash.update(`${rel}\0${body.length}\0`).update(body)
    }
    return hash.digest('hex').slice(0, 7)
  } catch {
    return null
  }
}

function files(root: string, rel: string): string[] {
  let entries
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOTDIR') return [rel]
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return entries
    .filter((e) => e.name !== 'node_modules' && e.name !== '.DS_Store' && !e.name.endsWith('.tmp'))
    .flatMap((e) => (e.isDirectory() ? files(root, `${rel}/${e.name}`) : e.isFile() ? [`${rel}/${e.name}`] : []))
}

function fromGit(dir: string): string | null {
  try {
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    // Sitting inside someone else's repo (a project's node_modules): that repo's dates aren't ours.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(dir)) return null
    const at = git('log', '-1', '--format=%cI')
    return at && !Number.isNaN(Date.parse(at)) ? at : null
  } catch {
    return null // no git, or not a checkout
  }
}

function fromStampFile(dir: string): string | null {
  try {
    const at = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))?.committedAt
    return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : null
  } catch {
    return null
  }
}
