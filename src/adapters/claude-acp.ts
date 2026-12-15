// Runs one Claude turn through ACP with the official Claude ACP adapter (@agentclientprotocol/claude-agent-acp),
// which drives the installed Claude Code. Same sessions as the CLI path (claude-cli.ts): an ACP session id
// is the Claude Code session id, so a chat moves between the two without losing its conversation. The
// turn itself runs in acp-turns.ts; this file is what's Claude's own.

import { builtinTools, localMode, type Mode } from '../domain/chat.ts'
import { withControlPlane, type RoleDefinition } from '../domain/agent-mcp.ts'
import type { TraceSignal, TurnRequest, TurnResult } from '../ports.ts'
import type { AcpTurnSpec } from './acp-keeper.ts'
import { AcpReplyReader as Reader, AcpTurns, approvalFor as approvalWith, packageEntry, type AcpAgent, type AcpTool, type AcpTurnsOptions } from './acp-turns.ts'
import { endpointEnv, endpointModel, reportingRole, SUBAGENT_TOOLS, turnSettings, type LocalEndpoint } from './claude-cli.ts'

export { acpPrompt, onPath, optionFor } from './acp-turns.ts'

/** Claude's ACP turns' handles (and folders) start with this, so a switch knows which engine a kept turn is. */
export const ACP_HANDLE_PREFIX = 'acp-'

export interface ClaudeAcpOptions extends AcpTurnsOptions {
  /** The Claude Code binary the adapter drives (an absolute path). */
  claudeBin: string
  /** Another Anthropic-compatible endpoint (LiteLLM, for local models); photos then go by path only. */
  endpoint?: LocalEndpoint
  /** A role's agent file (Claude Code's agents/<id>.md), null when there's none. */
  role?: (id: string) => Promise<string | null>
}

/** The adapter's own entry point, from the installed package. */
export function adapterEntry(): string {
  return packageEntry('@agentclientprotocol/claude-agent-acp')
}

/** The app's mode chip as an ACP session mode. */
export function acpMode(mode: Mode): string {
  return mode === 'ask' ? 'default' : mode
}

/** The session/new (and session/resume) params for a turn. Options go to Claude Code as the CLI's flags would. */
export function sessionParams(
  req: Pick<TurnRequest, 'model' | 'effort' | 'agent' | 'appendSystemPrompt' | 'cwd' | 'noSubagents' | 'controlPlane'>,
  o: { cwd: string; addDirs?: readonly string[]; endpoint?: LocalEndpoint; agents?: Record<string, RoleDefinition> | null },
): AcpTurnSpec['session'] {
  return {
    cwd: req.cwd ?? o.cwd,
    // Limeade's own tools (report, done… or the Assistant's): the only server the hub adds; Claude Code loads the user's own.
    mcpServers: withControlPlane([], req.controlPlane),
    ...(o.addDirs?.length ? { additionalDirectories: [...o.addDirs] } : {}),
    _meta: {
      claudeCode: {
        options: {
          model: endpointModel(req.model, o.endpoint),
          effort: req.effort,
          // A local model's endpoint as settings too, so the user's own provider settings can't override it;
          // the Assistant's turns (noSubagents) also refuse background shell commands (domain/assistant-shell.ts).
          ...(o.endpoint || req.noSubagents ? { settings: turnSettings({ model: req.model, noSubagents: req.noSubagents }, o.endpoint) } : {}),
          // A predicted next prompt per turn: the hub doesn't show it, so don't spend on it.
          promptSuggestions: false,
          ...(req.agent ? { agent: req.agent } : {}),
          // The role with Limeade's tools added, over its own file (reportingRole).
          ...(o.agents ? { agents: o.agents } : {}),
          // Only the built-ins the turn needs (builtinTools): a local model's, or the lean set.
          tools: [...builtinTools(req, !!o.endpoint)!],
          ...(req.noSubagents ? { disallowedTools: [...SUBAGENT_TOOLS] } : {}),
          // Reporting never waits on an approval.
          ...(req.controlPlane ? { allowedTools: [`mcp__${req.controlPlane.name}`] } : {}),
        },
      },
      ...(req.appendSystemPrompt ? { systemPrompt: { append: req.appendSystemPrompt } } : {}),
    },
  }
}

/** Claude Code names its tools itself (in _meta); a subagent's own calls carry their parent. */
export function claudeTool(call: any): AcpTool {
  const meta = call?._meta?.claudeCode ?? {}
  const input = call?.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}
  return { name: String(meta.toolName ?? call?.name ?? call?.title ?? 'Tool'), input, ...(meta.parentToolUseId ? { child: true } : {}) }
}

const claudeModel = (update: any): string | undefined => update?._meta?.['_claude/model']

/** A permission request as the app's approval card. */
export function approvalFor(params: any) {
  return approvalWith(params, claudeTool)
}

/** Claude's reply reader (see acp-turns.ts). */
export class AcpReplyReader extends Reader {
  constructor(o: { alias: string; reportModel: boolean }) {
    super({ ...o, agent: { tool: claudeTool, modelOf: claudeModel } })
  }
}

function claudeAgent(o: ClaudeAcpOptions): AcpAgent {
  return {
    name: 'Claude',
    handlePrefix: ACP_HANDLE_PREFIX,
    turn: async (req) => ({
      env: { CLAUDE_CODE_EXECUTABLE: o.claudeBin, ...(o.endpoint ? endpointEnv(req.model, o.endpoint) : {}) },
      spec: { session: sessionParams(req, { cwd: o.cwd, addDirs: o.addDirs, endpoint: o.endpoint, agents: await reportingRole(req, o.role) }), modeId: acpMode(o.endpoint ? localMode(req.mode) : req.mode) },
      inlinePhotos: !o.endpoint,
    }),
    tool: claudeTool,
    modelOf: claudeModel,
  }
}

/**
 * A local model's usage signals with the window it really runs with: Claude Code reports a Claude-sized
 * one (up to 1M tokens) for a model it doesn't know, so Insights and the handoff check would be far off.
 */
export function withWindow(onTrace: (s: TraceSignal) => void, window: number): (s: TraceSignal) => void {
  return (s) => onTrace(s.type === 'usage' ? { ...s, size: window } : s)
}

export class ClaudeAcp extends AcpTurns {
  private local: boolean
  private endpoint: LocalEndpoint | undefined
  constructor(o: ClaudeAcpOptions) {
    super(o, claudeAgent(o))
    this.local = !!o.endpoint
    this.endpoint = o.endpoint
  }

  override async run(req: TurnRequest): Promise<TurnResult> {
    return super.run(await this.realWindow(req))
  }

  override async reattach(handle: string, req: TurnRequest): Promise<TurnResult | null> {
    return super.reattach(handle, await this.realWindow(req))
  }

  private async realWindow(req: TurnRequest): Promise<TurnRequest> {
    if (!req.onTrace || !this.endpoint?.window) return req
    const window = await this.endpoint.window(req.model).catch(() => null)
    return window && window > 0 ? { ...req, onTrace: withWindow(req.onTrace, window) } : req
  }

  /** A local model's name says nothing about Claude versions. */
  protected override reportsModel(): boolean {
    return !this.local
  }
}
