// The date of the Limeade commit the installer is copying, saved as build.json in the installed copy (which
// has no .git) so Settings can show it beside the code fingerprint. Only from a git clone of Limeade itself;
// an `npx github:…` install has no commit date to give. Plain JavaScript: it runs from node_modules.

import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

/** @returns {{ committedAt: string } | null} */
export function buildStamp(dir) {
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    // Only Limeade's own checkout, not a repo it happens to sit in.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(dir)) return null
    const committedAt = git('log', '-1', '--format=%cI')
    return committedAt ? { committedAt } : null
  } catch {
    return null
  }
}
