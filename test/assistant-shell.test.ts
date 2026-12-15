import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { BACKGROUND_REFUSED, hookAnswer, sendsToBackground } from '../src/domain/assistant-shell.ts'
import { assistantHookCommand, turnSettings } from '../src/adapters/claude-cli.ts'
import { sessionParams } from '../src/adapters/claude-acp.ts'

const bg = { tool_name: 'Bash', tool_input: { command: 'sh e2e.sh', run_in_background: true } }

test('the Assistant may not send a shell command to the background; anything else goes on', () => {
  assert.equal(sendsToBackground(bg), true)
  assert.equal(sendsToBackground({ tool_name: 'Bash', tool_input: { command: 'ls' } }), false)
  assert.equal(sendsToBackground({ tool_name: 'Bash', tool_input: { command: 'ls', run_in_background: false } }), false)
  assert.equal(sendsToBackground({ tool_name: 'Read', tool_input: { run_in_background: true } }), false)
  assert.equal(sendsToBackground(null), false)
  const answer = JSON.parse(hookAnswer(bg))
  assert.deepEqual(answer.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: BACKGROUND_REFUSED })
  assert.match(BACKGROUND_REFUSED, /cut off when your turn ends.*Hand tests, builds, installs and other long commands to a worker/)
  assert.equal(hookAnswer({ tool_name: 'Bash', tool_input: { command: 'ls' } }), '')
})

test('the hook script refuses a background command, lets others through and never fails on bad input', () => {
  const [node, script] = assistantHookCommand().split("' '").map((s) => s.replaceAll("'", ''))
  const run = (input: string) => execFileSync(node!, [script!], { input, encoding: 'utf8' })
  assert.equal(JSON.parse(run(JSON.stringify(bg))).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })), '')
  assert.equal(run('not json'), '')
})

test("only the Assistant's turns get the hook, on the CLI and through ACP, beside a local endpoint's settings", () => {
  const hook = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: assistantHookCommand() }] }] }
  assert.deepEqual(turnSettings({ model: 'opus', noSubagents: true }, undefined), { hooks: hook })
  assert.equal(turnSettings({ model: 'opus' }, undefined), null)
  const local = turnSettings({ model: 'q', noSubagents: true }, { url: 'http://l:4000', key: null }) as any
  assert.deepEqual(local.hooks, hook)
  assert.equal(local.apiKeyHelper, '')
  const acp = sessionParams({ model: 'opus', effort: 'high', agent: 'assistant', noSubagents: true }, { cwd: '/w' }) as any
  assert.deepEqual(acp._meta.claudeCode.options.settings, { hooks: hook })
  const worker = sessionParams({ model: 'opus', effort: 'high', agent: 'developer' }, { cwd: '/w' }) as any
  assert.equal(worker._meta.claudeCode.options.settings, undefined)
})
