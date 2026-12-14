// Each orchestration eval run's full record (transcript, what the runner saw, the score), one JSON file per
// run under the hub's state: <STATE_DIR>/evals/<suite>/<task>--<combo>.json. Insights keeps the row.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/

export class EvalRecords {
  private dir: string
  constructor(dir: string) {
    this.dir = dir
  }

  /** Writes it and says where; throws on a suite or name that isn't a plain file name. */
  write(suite: string, name: string, text: string): string {
    if (!NAME.test(suite) || !NAME.test(name)) throw new Error('suite and name are letters, digits and dashes')
    const folder = join(this.dir, suite)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, `${name}.json`)
    writeFileSync(file, text, { mode: 0o600 })
    return file
  }
}
