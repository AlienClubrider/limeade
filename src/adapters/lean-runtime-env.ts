// A turn's lean start on an added runtime with a lean-tools hook (domain/lean-runtimes.ts): the extra
// arguments and environment, and the files they name written first (Gemini's policy file). Never touches
// the user's own config files.

import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { customStart, geminiStart, opencodeStart, type LeanStart, type LeanToolsHook } from '../domain/lean-runtimes.ts'
import type { RoleToolSet } from '../domain/role-tools.ts'

export function leanStart(o: {
  hook: LeanToolsHook
  set: RoleToolSet
  /** The runtime's id (the files' names start with it). */
  id: string
  /** The environment it would otherwise get (the user's own inline config is kept). */
  env: Readonly<Record<string, string | undefined>>
  /** Limeade's folder for these files. */
  dir: string
}): LeanStart {
  const sw = o.hook.switch
  if (sw === 'opencode-config') return opencodeStart(o.hook, o.set, o.env.OPENCODE_CONFIG_CONTENT)
  if (sw !== 'gemini-policy') return customStart(o.hook, o.set, sw)
  // One file per tool set: turns of different roles at once never share (or rewrite) each other's.
  const key = createHash('sha256').update(JSON.stringify([[...o.set.builtins].sort(), o.hook])).digest('hex').slice(0, 12)
  const start = geminiStart(o.hook, o.set, join(o.dir, `${o.id}-${key}.toml`))
  for (const [file, text] of Object.entries(start.files)) {
    mkdirSync(o.dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, text, { mode: 0o600 })
    renameSync(tmp, file)
  }
  return start
}
