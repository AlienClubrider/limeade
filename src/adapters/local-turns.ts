// A local-model turn: an agent on the model (Claude Code or Codex: tools, the chat's folder, approvals) when
// the model can call tools, a plain chat when it's marked chat only or the chat asks for one. An agent turn
// is fitted to the model's context window first, when there's a fit for it. Turns go through the restart
// gate, so LiteLLM only restarts (for a new model list) between them.

import { LOCAL_TRUTH } from '../domain/local-tool-calls.ts'
import { guardedTurn } from './guarded-turns.ts'
import type { RestartGate } from '../domain/restart-gate.ts'
import type { ContextFit, EngineEvent, TurnEngine, TurnRequest, TurnResult } from '../ports.ts'

export class LocalTurns implements TurnEngine {
  private o: {
    withTools: TurnEngine; chatOnly: TurnEngine; usesTools: (model: string) => Promise<boolean>; gate?: RestartGate; fit?: ContextFit
    /** The runtime's name for an MCP server's tool (Claude Code: mcp__<server>__<tool>); short names stay when absent. */
    toolName?: (server: string, tool: string) => string
  }
  constructor(o: LocalTurns['o']) {
    this.o = o
  }

  /** An agent turn, with the tool-call guard (guarded-turns.ts) and the truth line a small model needs. */
  async run(req: TurnRequest): Promise<TurnResult> {
    if (req.plainChat || !(await this.o.usesTools(req.model).catch(() => false))) return this.once(req)
    return guardedTurn(req, (r) => this.once(r), { toolName: this.o.toolName ?? null, extra: LOCAL_TRUTH })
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
