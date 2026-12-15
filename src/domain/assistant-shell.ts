// The Assistant's turn may not leave a shell command running in the background. Its turn ends when it
// replies, the hub then cuts the command off, and nothing wakes the Assistant when it would have finished
// (the busy-day eval: a test suite killed this way left a promised commit undone). Long commands are a
// worker's job, so Claude Code refuses them with a reason, through a PreToolUse hook the hub adds to the
// Assistant's turns (src/cli/assistant-hook.ts). Pure rules.

/** Told to the Assistant in place of running the command. */
export const BACKGROUND_REFUSED =
  'Refused by Limeade: a background command in your turn is cut off when your turn ends, and nothing wakes you when it finishes. ' +
  'Hand tests, builds, installs and other long commands to a worker; run only quick commands yourself, in the foreground.'

/** Whether a PreToolUse hook's input is a shell command sent to the background. */
export function sendsToBackground(hookInput: unknown): boolean {
  const i = hookInput as { tool_name?: unknown; tool_input?: { run_in_background?: unknown } } | null
  return i?.tool_name === 'Bash' && i.tool_input?.run_in_background === true
}

/** The hook's answer: refuse with the reason, or nothing (Claude Code goes on as usual). */
export function hookAnswer(hookInput: unknown): string {
  if (!sendsToBackground(hookInput)) return ''
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: BACKGROUND_REFUSED } })
}

/** Claude Code settings that run `command` before every shell command (added to the user's own hooks). */
export function backgroundGuard(command: string): { hooks: { PreToolUse: { matcher: string; hooks: { type: 'command'; command: string }[] }[] } } {
  return { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }
}
