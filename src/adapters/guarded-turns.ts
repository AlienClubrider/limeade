// Limeade's tool-call guard, for every runtime: Limeade's tools named in full where the runtime's naming is
// known, a turn whose calls went nowhere (short names, or a call written out as text) told so once in the same
// session (up to RETRIES), and the same call LOOP_LIMIT times in a row stopped as a loop. Wraps any turn engine.

import type { Step } from '../domain/chat.ts'
import { fullToolNames, LOOP_LIMIT, loopError, missedCalls } from '../domain/local-tool-calls.ts'
import type { TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { outsideSet, type RoleToolSet } from '../domain/role-tools.ts'

/** How many times a turn whose tool calls went nowhere is told so (missedCalls) before its reply stands. */
export const RETRIES = 2

export interface GuardOptions {
  /** The runtime's name for an MCP server's tool (Claude Code: mcp__<server>__<tool>); null when not known. */
  toolName?: ((server: string, tool: string) => string) | null
  /** Extra system prompt line (a local model's truth line). */
  extra?: string
  /**
   * The turn's role's tools (role-tools.ts), handed to the engine as req.toolSet; a step with a built-in
   * outside them stops the turn. For runtimes that don't take the role themselves.
   */
  toolSet?: (req: TurnRequest) => Promise<RoleToolSet>
}

/** Runs one turn through `run` with the guard around it. */
export async function guardedTurn(req: TurnRequest, run: (r: TurnRequest) => Promise<TurnResult>, o: GuardOptions = {}): Promise<TurnResult> {
  const server = req.controlPlane?.name
  const full = server && o.toolName ? (n: string) => o.toolName!(server, n) : null
  const named = (t: string) => (full ? fullToolNames(t, full) : t)
  const system = [req.appendSystemPrompt ? named(req.appendSystemPrompt) : '', o.extra ?? ''].filter(Boolean).join('\n\n')
  const set = o.toolSet ? await o.toolSet(req) : undefined
  const told: TurnRequest = { ...req, prompt: named(req.prompt), ...(system ? { appendSystemPrompt: system } : {}), ...(set ? { toolSet: set } : {}) }
  const steps: Step[] = []
  const stop = new AbortController()
  if (req.signal.aborted) stop.abort()
  else req.signal.addEventListener('abort', () => stop.abort(), { once: true })
  let looped: string | null = null
  let outside: string | null = null
  let last = ''
  let times = 0
  const watched = (r: TurnRequest): TurnRequest => ({
    ...r,
    signal: stop.signal,
    onEvent: (e) => {
      if (e.type === 'step') {
        steps.push(e.step)
        const key = `${e.step.tool}\n${e.step.text}`
        times = key === last ? times + 1 : 1
        last = key
        if (times >= LOOP_LIMIT && !looped) {
          looped = e.step.tool
          stop.abort()
        }
        const why = set && !outside ? outsideSet(set, e.step.tool) : null
        if (why) {
          outside = why
          stop.abort()
        }
      }
      req.onEvent(e)
    },
  })
  const ended = (r: TurnResult): TurnResult =>
    outside ? { ...r, error: `Stopped by Limeade: ${outside}, so the turn was stopped (a role's tools are set in its file).` } : looped ? { ...r, error: loopError(looped) } : r
  let r = ended(await run(watched(told)))
  for (let i = 0; i < RETRIES && !r.error && r.sessionId; i++) {
    const nudge = missedCalls({ text: r.text, steps: steps.splice(0) }, full)
    if (!nudge) break
    r = ended(await run(watched({ ...told, prompt: nudge, sessionId: r.sessionId, recap: undefined, attachments: undefined })))
  }
  return r
}

/** Any engine with the guard on its agent turns (plain chats pass straight through). */
export class GuardedTurns implements TurnEngine {
  reattach?: TurnEngine['reattach']
  private inner: TurnEngine
  private o: GuardOptions
  constructor(inner: TurnEngine, o: GuardOptions = {}) {
    this.inner = inner
    this.o = o
    if (inner.reattach) this.reattach = (h, r) => inner.reattach!(h, r)
  }

  run(req: TurnRequest): Promise<TurnResult> {
    if (req.plainChat) return this.inner.run(req)
    return guardedTurn(req, (r) => this.inner.run(r), this.o)
  }
}

/** Claude Code's name for an MCP server's tool. */
export const claudeToolName = (server: string, tool: string) => `mcp__${server}__${tool}`
