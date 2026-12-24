// Keeps the picker's Claude models in step with Claude Code: read at start and every few hours, so a new
// model shows once Claude Code has it. A failed read keeps what there is (the fallback until a read works).

import { useClaudeModels } from '../domain/models.ts'
import type { ClaudeModelSource } from '../ports.ts'

export const CLAUDE_MODELS_EVERY_MS = 6 * 3600_000

export class ClaudeModelList {
  private readonly o: { source: ClaudeModelSource; log?: (line: string) => void }
  constructor(o: ClaudeModelList['o']) {
    this.o = o
  }

  /** Reads the list now; true when Claude Code gave one. */
  async refresh(): Promise<boolean> {
    try {
      useClaudeModels(await this.o.source.list())
      return true
    } catch (e) {
      this.o.log?.(`Claude Code's model list: couldn't read it (${(e as Error).message}); keeping the current list`)
      return false
    }
  }

  /** Reads now and then every `everyMs`. */
  start(everyMs = CLAUDE_MODELS_EVERY_MS): void {
    void this.refresh()
    setInterval(() => void this.refresh(), everyMs).unref()
  }
}
