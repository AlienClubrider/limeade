// Helpers (subagents) Claude Code starts in the background during a turn, as its ACP adapter tells them:
// each one's launch, and its report back. A report that comes after the prompt has answered is handled in a
// round the adapter runs on its own, so the turn isn't over until every helper has reported and that
// round has gone quiet. Pure rules; the keeper (adapters/acp-keeper.ts) does the waiting.

/** How long nothing may happen, after the last helper reported, before the turn counts as over. */
export const HELPER_QUIET_MS = 15_000
/**
 * A helper still not back after nothing at all has happened for this long is lost (the computer slept, its
 * connection died): the turn ends rather than hanging until its time limit.
 */
export const HELPER_STALL_MS = 10 * 60_000

export class BackgroundHelpers {
  /** Helpers by their agent id: true once it reported back. */
  private helpers = new Map<string, boolean>()
  /** The tool call that started each helper -> its agent id. */
  private calls = new Map<string, string>()

  /** Reads one session/update's `update`. */
  read(update: any): void {
    const meta = update?._meta
    const claude = meta?.claudeCode
    const response = claude?.toolResponse
    if (response?.status === 'async_launched' && typeof response.agentId === 'string') {
      if (!this.helpers.has(response.agentId)) this.helpers.set(response.agentId, false)
      if (update.toolCallId) this.calls.set(String(update.toolCallId), response.agentId)
    }
    const parent = claude?.parentToolUseId
    if (claude?.toolName === 'SubagentHandback' && typeof parent === 'string' && this.calls.has(parent)) this.helpers.set(this.calls.get(parent)!, true)
    const origin = meta?.['_claude/origin']
    if (origin?.kind === 'peer' && typeof origin.from === 'string' && this.helpers.has(origin.from)) this.helpers.set(origin.from, true)
  }

  /** Whether the turn started any. */
  get started(): boolean {
    return this.helpers.size > 0
  }

  /** How many haven't reported yet. */
  get running(): number {
    return [...this.helpers.values()].filter((done) => !done).length
  }

  /** Whether the turn may end now: no helper still running and quiet for `quietMs`, or nothing heard for `stallMs`. */
  settled(sinceLastUpdateMs: number, quietMs = HELPER_QUIET_MS, stallMs = HELPER_STALL_MS): boolean {
    return !this.started || (this.running === 0 && sinceLastUpdateMs >= quietMs) || sinceLastUpdateMs >= stallMs
  }
}
