// A test's temp folders, removed when its file's tests end (pass or fail), so runs leave nothing in /tmp.
// Again at exit: a turn still settling when the last test ends can write into a folder after after() ran.
import { after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const made: string[] = []
const removeAll = () => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Still being written to: the exit pass gets it.
    }
  }
}
after(removeAll)
process.on('exit', removeAll)

/** A fresh folder under the system temp dir, named `<prefix>XXXXXX`, deleted after this file's tests. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
