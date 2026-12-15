// Claude Code's PreToolUse hook on the Assistant's turns: refuses a shell command sent to the background
// (domain/assistant-shell.ts). Reads the hook's JSON on stdin, prints the answer; any trouble lets it through.

import { hookAnswer } from '../domain/assistant-shell.ts'

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  try {
    process.stdout.write(hookAnswer(JSON.parse(input)))
  } catch {
    // Not JSON: nothing to refuse.
  }
})
