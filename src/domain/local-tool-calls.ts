// Small local models and Limeade's tools. They call a tool by the short name the notes give (`worker_start`),
// which no runtime knows (Claude Code names it mcp__limeade__worker_start), or write the call out as text,
// which runs nothing. Either way the turn ends with nothing done. The hub names the tools in full for them,
// and when a turn's calls still went nowhere it says so once in the same session (missedCalls).

import type { Step } from './chat.ts'
import { ASSISTANT_TOOLS, WORKER_TOOLS } from './control-tools.ts'

const NAMES = new Set([...ASSISTANT_TOOLS, ...WORKER_TOOLS].map((t) => t.name))

/** Every `short` Limeade tool name in backticks (also `workers <name>`) as the runtime's full name. */
export function fullToolNames(text: string, full: (name: string) => string): string {
  return text.replace(/`([a-z_]+)(?=[`\s])/g, (m, n: string) => (NAMES.has(n) ? `\`${full(n)}` : m))
}

/** A tool call written out as text (the <function=…> and <tool_call> formats some local models use) instead of made. */
const CALL_AS_TEXT = /<function=[\w.-]+>|<tool_call>\s*[{<]/

/**
 * What the hub tells a local model whose turn's tool calls went nowhere: Limeade tools called by their short
 * names (directly, or run as shell commands), or a call written as text. Null when there were none.
 */
export function missedCalls(o: { text: string; steps: readonly Pick<Step, 'tool' | 'text'>[] }, full: ((name: string) => string) | null): string | null {
  const short = new Set<string>()
  if (full) {
    for (const s of o.steps) {
      if (NAMES.has(s.tool)) short.add(s.tool)
      const first = s.tool === 'Bash' ? /^\s*([a-z_]+)\b/.exec(s.text)?.[1] : undefined
      if (first && NAMES.has(first)) short.add(first)
    }
  }
  if (short.size && full) {
    const names = [...short].map((n) => `\`${n}\` is \`${full(n)}\``).join(', ')
    return `(From Limeade: those calls didn't run. Limeade's tools have full names here: ${names}. Make the calls again with those names, then carry on. Don't say anything was done that a tool result didn't show.)`
  }
  // A Limeade tool named in full in the reply but never called: written out instead of made. A made call's step
  // is "<server> · <name>" (Claude Code), its full name, or "<name>(args)" / "<name> (<server> MCP Server)" (Gemini CLI).
  const made = (n: string) => o.steps.some((s) => s.tool.endsWith(` · ${n}`) || s.tool === full!(n) || s.tool.startsWith(`${n}(`) || s.tool.startsWith(`${n} (`))
  const written = full ? [...NAMES].filter((n) => o.text.includes(full(n)) && !made(n)) : []
  if (CALL_AS_TEXT.test(o.text) || written.length) {
    return "(From Limeade: your last reply wrote a tool call as text, so it didn't run and nothing happened. Make that call now as a real tool call, then carry on.)"
  }
  return null
}

/** Told to every local model working with tools: a small model tends to report what it meant to do. */
export const LOCAL_TRUTH = "Say a file changed, a commit was made, a worker started or a check passed only when a tool result showed it; if a call failed, say so plainly."

/** The same call (tool and what it was on) this many times in a row is a loop: a small model's turn is stopped there. */
export const LOOP_LIMIT = 8

/** Why such a turn was stopped. */
export function loopError(tool: string): string {
  return `Stopped by Limeade: the model made the same call (${tool}) ${LOOP_LIMIT} times in a row, a loop it wasn't getting out of.`
}
