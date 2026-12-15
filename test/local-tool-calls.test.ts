// Small local models and Limeade's tools: full names, the hub's retry when calls went nowhere, the slim tool set.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fullToolNames, LOCAL_TRUTH, LOOP_LIMIT, missedCalls } from '../src/domain/local-tool-calls.ts'
import { LocalTurns } from '../src/adapters/local-turns.ts'
import { sessionParams } from '../src/adapters/claude-acp.ts'
import { claudeArgs } from '../src/adapters/claude-cli.ts'
import { LOCAL_TOOLS } from '../src/domain/chat.ts'
import type { EngineEvent, TurnRequest, TurnResult } from '../src/ports.ts'

const full = (n: string) => `mcp__limeade__${n}`

test("Limeade's tool names in backticks become the runtime's full names; other code stays", () => {
  assert.equal(
    fullToolNames('Start one with `worker_start`; `workers <name>` lists it; run `npm test` and `done`.', full),
    'Start one with `mcp__limeade__worker_start`; `mcp__limeade__workers <name>` lists it; run `npm test` and `mcp__limeade__done`.',
  )
  assert.equal(fullToolNames('call `workersx` or `fleet status`', full), 'call `workersx` or `fleet status`')
})

test('calls that went nowhere: short names (as tools or shell commands), and a call written as text', () => {
  const bare = missedCalls({ text: 'Done.', steps: [{ tool: 'worker_start', text: '' }, { tool: 'Bash', text: 'workers && inbox' }] }, full)!
  assert.match(bare, /`worker_start` is `mcp__limeade__worker_start`, `workers` is `mcp__limeade__workers`/)
  assert.match(bare, /Don't say anything was done/)
  assert.equal(missedCalls({ text: 'Done.', steps: [{ tool: 'limeade · worker_start', text: '' }, { tool: 'Bash', text: 'npm test' }] }, full), null)
  assert.match(missedCalls({ text: 'Writing it.\n<function=Write>\n<parameter=file_path>a</parameter></function>\n</tool_call>', steps: [] }, full)!, /wrote a tool call as text/)
  assert.match(missedCalls({ text: '<tool_call>\n{"name": "Write"}', steps: [] }, null)!, /as text/)
  // A tool named in full in the reply and never called was written out, not made; one that was called is fine.
  assert.match(missedCalls({ text: '`mcp__limeade__report` State: working', steps: [] }, full)!, /as text/)
  assert.equal(missedCalls({ text: 'Reported with `mcp__limeade__report`.', steps: [{ tool: 'limeade · report', text: '' }] }, full), null)
  // Without full names (a runtime that names them as written), short names aren't a miss.
  assert.equal(missedCalls({ text: 'ok', steps: [{ tool: 'worker_start', text: '' }] }, null), null)
})

function turns(replies: ((req: TurnRequest) => TurnResult & { steps?: string[] })[]) {
  const seen: TurnRequest[] = []
  const shown: EngineEvent[] = []
  const agent = {
    run: async (req: TurnRequest) => {
      seen.push(req)
      const r = replies[Math.min(seen.length - 1, replies.length - 1)]!(req)
      for (const tool of r.steps ?? []) req.onEvent({ type: 'step', step: { tool, text: '' } })
      return { text: r.text, sessionId: r.sessionId, ...(r.error ? { error: r.error } : {}) }
    },
  }
  const t = new LocalTurns({ withTools: agent, chatOnly: agent, usesTools: async () => true, toolName: (s, n) => `mcp__${s}__${n}` })
  const req = {
    prompt: '(call `workers` first) make two pages', appendSystemPrompt: 'Start one with `worker_start`.', history: [], model: 'qwen3-coder-30b', effort: 'low', mode: 'auto',
    sessionId: null, signal: new AbortController().signal, onEvent: (e: EngineEvent) => { shown.push(e) },
    controlPlane: { name: 'limeade', command: 'node', args: [], env: [] },
  } as unknown as TurnRequest
  return { t, req, seen, shown }
}

test('a local agent turn gets full tool names and the truth line; a turn whose calls missed is told so in the same session, at most twice', async () => {
  const k = turns([
    () => ({ text: 'Done.', sessionId: 's1', steps: ['worker_start'] }),
    () => ({ text: 'Done.', sessionId: 's1', steps: ['worker_start'] }),
    () => ({ text: 'Done.', sessionId: 's1', steps: ['worker_start'] }),
  ])
  const r = await k.t.run(k.req)
  assert.equal(k.seen.length, 3)
  assert.equal(k.seen[0]!.prompt, '(call `mcp__limeade__workers` first) make two pages')
  assert.equal(k.seen[0]!.appendSystemPrompt, `Start one with \`mcp__limeade__worker_start\`.\n\n${LOCAL_TRUTH}`)
  assert.match(k.seen[1]!.prompt, /^\(From Limeade: those calls didn't run/)
  assert.equal(k.seen[1]!.sessionId, 's1')
  assert.equal(k.seen[1]!.appendSystemPrompt, k.seen[0]!.appendSystemPrompt)
  assert.equal(r.text, 'Done.')
  assert.equal(k.shown.filter((e) => e.type === 'step').length, 3) // the user still sees every step
})

test('a local turn whose calls worked, or that failed, is not retried', async () => {
  const ok = turns([() => ({ text: 'Started.', sessionId: 's1', steps: ['limeade · worker_start'] })])
  await ok.t.run(ok.req)
  assert.equal(ok.seen.length, 1)
  const failed = turns([() => ({ text: '<function=Write>', sessionId: 's1', error: 'model went away' })])
  await failed.t.run(failed.req)
  assert.equal(failed.seen.length, 1)
  const fixed = turns([() => ({ text: '<function=Write></function>', sessionId: 's1' }), () => ({ text: 'Written.', sessionId: 's1', steps: ['Write'] })])
  assert.equal((await fixed.t.run(fixed.req)).text, 'Written.')
  assert.equal(fixed.seen.length, 2)
})

test('a plain local chat is left as it is', async () => {
  const k = turns([() => ({ text: '<function=Write>', sessionId: null })])
  await k.t.run({ ...k.req, plainChat: true })
  assert.equal(k.seen.length, 1)
  assert.equal(k.seen[0]!.prompt, k.req.prompt)
})

test('a local model session gets only the built-in tools it needs; a Claude one keeps them all', () => {
  const endpoint = { url: 'http://ollama:11434', key: null }
  const local = sessionParams({ model: 'qwen3-coder-30b', effort: 'low' }, { cwd: '/w', endpoint }) as any
  assert.deepEqual(local._meta.claudeCode.options.tools, [...LOCAL_TOOLS])
  for (const t of ['Agent', 'Monitor', 'Workflow', 'CronCreate', 'ToolSearch']) assert.ok(!LOCAL_TOOLS.includes(t), t)
  const claude = sessionParams({ model: 'opus', effort: 'low' }, { cwd: '/w' }) as any
  assert.equal(claude._meta.claudeCode.options.tools, undefined)
  const base = { model: 'm', effort: 'low', mode: 'auto', sessionId: null } as const
  const args = claudeArgs(base, [], '/s.json', undefined, null, LOCAL_TOOLS)
  assert.equal(args[args.indexOf('--tools') + 1], LOCAL_TOOLS.join(','))
  assert.ok(!claudeArgs(base).includes('--tools'))
})

test('a local turn making the same call over and over is stopped, and says why', async () => {
  let aborted = false
  const agent = {
    run: async (req: TurnRequest) => {
      for (let i = 0; i < 50 && !req.signal.aborted; i++) req.onEvent({ type: 'step', step: { tool: 'limeade · ack', text: '' } })
      aborted = req.signal.aborted
      return { text: 'Done.', sessionId: 's1' }
    },
  }
  const t = new LocalTurns({ withTools: agent, chatOnly: agent, usesTools: async () => true })
  const steps: EngineEvent[] = []
  const r = await t.run({ prompt: 'go', history: [], model: 'm', effort: 'low', mode: 'auto', sessionId: null, signal: new AbortController().signal, onEvent: (e: EngineEvent) => { steps.push(e) } } as unknown as TurnRequest)
  assert.ok(aborted)
  assert.equal(steps.length, LOOP_LIMIT)
  assert.match(r.error!, /same call \(limeade · ack\) 8 times in a row/)
})
