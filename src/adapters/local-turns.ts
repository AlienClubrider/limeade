// A local-model turn: an agent on the model (Claude Code or Codex: tools, the chat's folder, approvals) when
// the model can call tools, a plain chat when it's marked chat only or the chat asks for one. An agent turn
// is fitted to the model's context window first, when there's a fit for it. Turns go through the restart
// gate, so LiteLLM only restarts (for a new model list) between them.

import type { Step } from '../domain/chat.ts'
import { fullToolNames, LOCAL_TRUTH, LOOP_LIMIT, loopError, missedCalls } from '../domain/local-tool-calls.ts'
import type { RestartGate } from '../domain/restart-gate.ts'
import type { ContextFit, EngineEvent, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'

/** How many times a turn whose tool calls went nowhere is told so (missedCalls) before its reply stands. */
const RETRIES = 2

export class LocalTurns implements TurnEngine {
  private o: {
    withTools: TurnEngine; chatOnly: TurnEngine; usesTools: (model: string) => Promise<boolean>; gate?: RestartGate; fit?: ContextFit
    /** The runtime's name for an MCP server's tool (Claude Code: mcp__<server>__<tool>); short names stay when absent. */
    toolName?: (server: string, tool: string) => string
  }
  constructor(o: LocalTurns['o']) {
    this.o = o
  }

  /**
   * An agent turn: Limeade's tools named in full, the truth line added, and when its calls went nowhere
   * (short names, or a call written as text) the hub says so in the same session, up to RETRIES times.
   */
  async run(req: TurnRequest): Promise<TurnResult> {
    if (req.plainChat || !(await this.o.usesTools(req.model).catch(() => false))) return this.once(req)
    const server = req.controlPlane?.name
    const full = server && this.o.toolName ? (n: string) => this.o.toolName!(server, n) : null
    const named = (t: string) => (full ? fullToolNames(t, full) : t)
    const told: TurnRequest = { ...req, prompt: named(req.prompt), appendSystemPrompt: [req.appendSystemPrompt ? named(req.appendSystemPrompt) : '', LOCAL_TRUTH].filter(Boolean).join('\n\n') }
    const steps: Step[] = []
    // The same call over and over (a small model stuck in a loop) ends the turn instead of running to its time limit.
    const stop = new AbortController()
    if (req.signal.aborted) stop.abort()
    else req.signal.addEventListener('abort', () => stop.abort(), { once: true })
    let looped: string | null = null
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
        }
        req.onEvent(e)
      },
    })
    const ended = (r: TurnResult): TurnResult => (looped ? { ...r, error: loopError(looped) } : r)
    let r = ended(await this.once(watched(told)))
    for (let i = 0; i < RETRIES && !r.error && r.sessionId; i++) {
      const nudge = missedCalls({ text: r.text, steps: steps.splice(0) }, full)
      if (!nudge) break
      r = ended(await this.once(watched({ ...told, prompt: nudge, sessionId: r.sessionId, recap: undefined, attachments: undefined })))
    }
    return r
  }

  private async once(req: TurnRequest): Promise<TurnResult> {
    const turn = async () => {
      if (req.plainChat || !(await this.o.usesTools(req.model))) return this.o.chatOnly.run(req)
      // An agent session: it keeps no history of ours, so a fresh one is told the conversation in its prompt.
      const agentReq = req.recap ? { ...req, prompt: req.recap + req.prompt } : req
      if (!this.o.fit) return this.o.withTools.run(agentReq)
      const plan = await this.o.fit.plan(agentReq)
      if ('error' in plan) return { text: '', sessionId: req.sessionId, error: plan.error }
      // A reply that opens with "{" may be the server's refusal passed on as text: held until the turn ends,
      // so a refusal shows as the plain error alone, not as raw JSON before it.
      const held: EngineEvent[] = []
      let opened: boolean | null = null
      const onEvent = (e: EngineEvent) => {
        if (opened === null && e.type === 'text' && e.text.trim()) opened = e.text.trimStart().startsWith('{')
        if (opened || (opened === null && e.type === 'text')) held.push(e)
        else {
          for (const h of held.splice(0)) req.onEvent(h)
          req.onEvent(e)
        }
      }
      const raw = await this.o.withTools.run({ ...plan.send, onEvent })
      const r = this.o.fit.explain(req.model, raw, plan.estimate)
      if (r === raw) for (const h of held) req.onEvent(h)
      return r
    }
    return this.o.gate ? this.o.gate.through(turn) : turn()
  }

  /** Only agent turns outlive the hub; a plain chat's request died with it. */
  reattach(handle: string, req: TurnRequest): Promise<TurnResult | null> {
    const turn = async () => {
      const r = (await this.o.withTools.reattach?.(handle, req)) ?? null
      return r && this.o.fit ? this.o.fit.explain(req.model, r, null) : r
    }
    return this.o.gate ? this.o.gate.through(turn) : turn()
  }
}
