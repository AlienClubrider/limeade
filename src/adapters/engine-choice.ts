// Claude runs through ACP, or through the Claude Code CLI where the hub's settings say `claudeAcp: off`,
// picked per turn. A kept turn is picked up by the engine that started it, whatever the setting says now.

import type { TurnEngine, TurnRequest, TurnResult } from '../ports.ts'
import { ACP_HANDLE_PREFIX } from './claude-acp.ts'

/** ACP unless the settings turn it off: an unset value (a fresh install, or one from before ACP was the default) is on. */
export function claudeOnAcp(settings: { claudeAcp?: string }): boolean {
  return settings.claudeAcp !== 'off'
}

export class ChosenEngine implements TurnEngine {
  private o: { cli: TurnEngine; acp: TurnEngine; useAcp: () => boolean }
  constructor(o: ChosenEngine['o']) {
    this.o = o
  }

  run(req: TurnRequest): Promise<TurnResult> {
    return (this.o.useAcp() ? this.o.acp : this.o.cli).run(req)
  }

  async reattach(handle: string, req: TurnRequest): Promise<TurnResult | null> {
    const engine = handle.startsWith(ACP_HANDLE_PREFIX) ? this.o.acp : this.o.cli
    return (await engine.reattach?.(handle, req)) ?? null
  }
}
