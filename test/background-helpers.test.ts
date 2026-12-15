import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BackgroundHelpers, HELPER_STALL_MS } from '../src/domain/background-helpers.ts'

const launched = (call: string, agent: string) => ({ sessionUpdate: 'tool_call_update', toolCallId: call, _meta: { claudeCode: { toolName: 'Agent', toolResponse: { status: 'async_launched', agentId: agent } } } })
const handback = (call: string) => ({ sessionUpdate: 'tool_call', toolCallId: `hb-${call}`, _meta: { claudeCode: { toolName: 'SubagentHandback', parentToolUseId: call } } })
const peerRound = (agent: string) => ({ sessionUpdate: 'usage_update', _meta: { '_claude/origin': { kind: 'peer', from: agent } } })

test('background helpers: a turn with none ends at once; one with helpers waits for every report, then for quiet', () => {
  const h = new BackgroundHelpers()
  assert.equal(h.settled(0), true)
  h.read(launched('t1', 'a1'))
  h.read(launched('t2', 'a2'))
  h.read({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } })
  assert.equal(h.running, 2)
  assert.equal(h.settled(60_000), false)
  h.read(handback('t1'))
  h.read(peerRound('a2'))
  assert.equal(h.running, 0)
  assert.equal(h.settled(1_000, 15_000), false, 'its round may still be running')
  assert.equal(h.settled(15_000, 15_000), true)
})

test("background helpers: a subagent run in the foreground, or another agent's report, doesn't count", () => {
  const h = new BackgroundHelpers()
  h.read({ sessionUpdate: 'tool_call_update', toolCallId: 't1', _meta: { claudeCode: { toolName: 'Agent', toolResponse: { status: 'completed', agentId: 'a1' } } } })
  h.read(peerRound('someone-else'))
  h.read(handback('unknown-call'))
  assert.equal(h.started, false)
})

// Reported 2026-12-15: a monitor run whose helper was lost (the laptop slept) held its turn open until the
// 30 min limit. Nothing heard at all for 10 min: the turn ends.
test('background helpers: a helper that went silent for 10 min no longer holds the turn', () => {
  const h = new BackgroundHelpers()
  h.read(launched('t1', 'a1'))
  assert.equal(h.settled(9 * 60_000), false)
  assert.equal(h.settled(HELPER_STALL_MS), true)
})
