// A monitor's run as one agent turn: the agent and model the Assistant is on (the same ones its workers
// get), in auto mode, in the monitor's folder, as the monitor's agent. On Claude's own models it gets the
// long-lived token when there is one, so an unattended run doesn't hang on the login's refresh. The handle remembers which engine
// and model it ran on, so a restarted hub can follow it to the end.

import { agentOfEngine, parseModelId, turnEngine, type AgentId, type TurnEngineKey } from '../domain/models.ts'
import { engineOf, type RegistryAgents } from './conversations.ts'
import type { Effort } from '../domain/chat.ts'
import type { MonitorTurn, MonitorTurnResult, MonitorTurns, TurnEngine, TurnRequest } from '../ports.ts'

interface Deps {
  engines: Partial<Record<TurnEngineKey, TurnEngine>>
  /** Agents added by configuration. */
  registry?: RegistryAgents
  /** What the Assistant runs on now. */
  assistant: () => { agent?: AgentId; model: string; effort: Effort }
  /** Extra environment for runs on Claude's own models (its long-lived token, when there is one). */
  claudeEnv?: () => Record<string, string>
}

interface Handle {
  engine: TurnEngineKey
  model: string
  /** The model's full id ("claude:opus"); handles from before threads lack it. */
  id?: string
  effort: Effort
  handle: string
}

export class AgentMonitorTurns implements MonitorTurns {
  private d: Deps
  constructor(d: Deps) {
    this.d = d
  }

  private request(t: MonitorTurn, key: TurnEngineKey, model: string, effort: Effort): TurnRequest {
    const env = { ...(key === 'claude' ? this.d.claudeEnv?.() : undefined), ...t.env }
    return {
      ...(env && Object.keys(env).length ? { env } : {}),
      prompt: t.prompt,
      history: [],
      model,
      effort,
      mode: 'auto',
      sessionId: null,
      cwd: t.cwd,
      ...(t.agent ? { agent: t.agent } : {}),
      appendSystemPrompt: t.note,
      signal: t.signal,
      onEvent: t.onEvent,
      ...(t.onTrace ? { onTrace: t.onTrace } : {}),
      ...(t.controlPlane ? { controlPlane: t.controlPlane } : {}),
    }
  }

  async run(t: MonitorTurn): Promise<MonitorTurnResult> {
    const a = this.d.assistant()
    const parsed = parseModelId(a.model)
    if (!parsed) throw new Error(`Unknown model ${a.model}`)
    const key = turnEngine(a.agent ?? 'claude', parsed)
    const engine = key ? await engineOf(this.d.engines, this.d.registry, key) : undefined
    if (!key || !engine) throw new Error(`The Assistant's agent can't run ${a.model} here`)
    const result = await engine.run({
      ...this.request(t, key, parsed.name, a.effort),
      onStart: (handle) => t.onStart?.(JSON.stringify({ engine: key, model: parsed.name, id: a.model, effort: a.effort, handle } satisfies Handle)),
    })
    return { ...result, ranOn: { agent: agentOfEngine(key), model: a.model, effort: a.effort } }
  }

  async reattach(raw: string, t: MonitorTurn): Promise<MonitorTurnResult | null> {
    let h: Handle
    try {
      h = JSON.parse(raw)
    } catch {
      return null
    }
    const engine = await engineOf(this.d.engines, this.d.registry, h.engine)
    if (!engine?.reattach) return null
    const result = await engine.reattach(h.handle, this.request(t, h.engine, h.model, h.effort))
    return result && (h.id ? { ...result, ranOn: { agent: agentOfEngine(h.engine), model: h.id, effort: h.effort } } : result)
  }
}
