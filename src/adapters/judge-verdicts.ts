// The eval judge's verdicts, kept in one JSON file by question (app/evals.ts VerdictCache), so a re-score of a
// run asks nothing new and gets the verdicts the run got. A missing or unreadable file starts empty.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { VerdictCache } from '../app/evals.ts'
import type { Verdict } from '../domain/evals.ts'

/** Where `limeade evals` and evals/rescore.ts keep them: $LIMEADE_JUDGE_VERDICTS, else under ~/.local/state/limeade. */
export function judgeVerdictPath(env: Record<string, string | undefined> = process.env): string {
  return env.LIMEADE_JUDGE_VERDICTS || join(homedir(), '.local/state/limeade/judge-verdicts.json')
}

export class JudgeVerdictFile implements VerdictCache {
  private file: string
  private kept: Record<string, Verdict[]>
  constructor(file: string) {
    this.file = file
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      this.kept = j && typeof j === 'object' && !Array.isArray(j) ? j : {}
    } catch {
      this.kept = {}
    }
  }

  get(key: string): Verdict[] | undefined {
    return this.kept[key]
  }

  set(key: string, votes: Verdict[]): void {
    this.kept[key] = votes
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.kept), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
