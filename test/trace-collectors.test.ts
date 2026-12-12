import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { AcpTraceReader } from '../src/adapters/acp-turns.ts'
import { ClaudeAcp, claudeTool } from '../src/adapters/claude-acp.ts'
import { fileURLToPath } from 'node:url'
import { codexTool } from '../src/adapters/codex-acp.ts'
import { genericTool } from '../src/adapters/registry-acp.ts'
import { claudeRecord, codexRecord } from '../src/adapters/session-records.ts'
import { maskSecrets } from '../src/domain/secret-mask.ts'
import { TurnTrace, toolCategory, skillOf, toolSpanName } from '../src/domain/trace-turn.ts'
import { traceBatch } from '../src/domain/trace-batch.ts'
import type { SpanInput, TraceInput, TraceLink } from '../src/domain/traces.ts'
import { TraceCollector } from '../src/app/trace-collector.ts'
import type { SessionRecords, TraceSignal, TraceSink, TurnRequest } from '../src/ports.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { Insights } from '../src/app/insights.ts'
import { Conversations } from '../src/app/conversations.ts'
import { createHub } from '../src/adapters/http.ts'
import type { Chat } from '../src/domain/chat.ts'

/** A made-up token, put together so secret scanners don't take the test for a leak. */
const FAKE_TOKEN = ['abcdefgh', 'ijklmnop'].join('')

const fixture = (name: string) => readFileSync(new URL(`./fixtures/traces/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean)

/** Merges writes like the store does: later fields win, absent ones keep their value. */
class MemSink implements TraceSink {
  spans = new Map<string, SpanInput>()
  traces = new Map<string, TraceInput>()
  links: TraceLink[] = []
  writes = 0
  span(s: SpanInput) {
    this.writes++
    const key = `${s.traceId} ${s.spanId}`
    const defined = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== null))
    this.spans.set(key, { ...this.spans.get(key), ...defined, ...(s.end === null && !this.spans.has(key) ? { end: null } : {}) } as SpanInput)
  }
  trace(t: TraceInput) {
    this.writes++
    const defined = Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined && v !== null))
    this.traces.set(t.traceId, { ...this.traces.get(t.traceId), ...defined } as TraceInput)
  }
  link(l: TraceLink) {
    this.writes++
    this.links.push(l)
  }
  of(traceId: string, op?: string) {
    return [...this.spans.values()].filter((s) => s.traceId === traceId && (!op || s.op === op)).sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
  }
}

/** A recorded out.jsonl as signals with the keeper's times, the way AcpTurns reads it. */
function signals(lines: readonly string[], tool: (call: any) => any): TraceSignal[] {
  const reader = new AcpTraceReader({ tool })
  const out: TraceSignal[] = []
  let at = 0
  for (const line of lines) {
    const msg = JSON.parse(line)
    if (msg.keeper === true && typeof msg.at === 'number' && Object.keys(msg).length === 2) {
      at = msg.at
      continue
    }
    out.push(...reader.read(msg, at))
  }
  return out
}

function play(lines: readonly string[], tool: (call: any) => any, sink = new MemSink()) {
  const sigs = signals(lines, tool)
  const begin = Math.min(...sigs.map((s) => s.at)) - 500
  const t = new TurnTrace({ traceId: 'tr', spanId: 'turn', parentId: null, engine: 'x', model: 'm' }, (s) => sink.span(s))
  t.begin(begin)
  for (const s of sigs) t.signal(s)
  t.end(sigs.at(-1)!.at, 'ok', { reply: { kind: 'message', chat: 'c', id: 'r' } })
  return { sink, t, sigs }
}

test('masking matches the activity rows', () => {
  const { maskSecrets: web } = createRequire(import.meta.url)('../public/step-line.js')
  for (const cmd of [
    `curl -H "Authorization: Bearer ${FAKE_TOKEN}" https://x.test`,
    'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 gh pr list',
    'mysql --password=hunter2 -u me',
    'git clone https://me:s3cret@github.com/a/b',
    'echo a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8',
    'npm test',
  ]) assert.equal(maskSecrets(cmd), web(cmd), cmd)
})

test('Claude Code over ACP: model calls, tools with exit codes, context, and tokens from its transcript', () => {
  const { sink, t, sigs } = play(fixture('claude-acp.jsonl'), claudeTool)
  assert.ok(sigs.some((s) => s.type === 'ready'))
  const llms = sink.of('tr', 'llm')
  const tools = sink.of('tr', 'tool')
  assert.equal(llms.length, 2, 'one call named both commands, one wrote the answer')
  assert.deepEqual(tools.map((s) => [s.name, s.category, s.detail, s.status, s.exitCode ?? null]), [
    ['ls', 'read', 'ls', 'ok', null],
    ['cat', 'read', 'cat missing.txt', 'error', 1],
  ])
  // The first call ends when it names its first tool; the second starts when the tools are back.
  assert.equal(llms[0]!.end, tools[0]!.start)
  assert.equal(llms[1]!.start, Math.max(...tools.map((s) => s.end!)))
  assert.ok((llms[1]!.ttftMs ?? -1) >= 0)
  assert.equal(llms[1]!.model, 'claude-haiku-5-5')
  assert.ok(llms.every((l) => l.contextWindow === 1_000_000 && (l.contextUsed ?? 0) > 29_000))
  assert.deepEqual(llms[1]!.ref, { kind: 'message', chat: 'c', id: 'r' })

  const rec = claudeRecord(fixture('claude-transcript.jsonl'), true)
  assert.equal(rec.calls.length, 2)
  t.finishTokens(rec.calls)
  const after = sink.of('tr', 'llm')
  assert.deepEqual(after.map((l) => l.tokensIn), rec.calls.map((c) => c.usage.in))
  assert.ok(after.every((l) => (l.tokensOut ?? 0) > 0 && l.tokensCached !== undefined))
  // Start-up: measured from the first call, estimated by kind from what the transcript says it was given.
  assert.equal(rec.startup?.tokens, rec.calls[0]!.usage.in)
  for (const k of ['base', 'tools', 'skills', 'instructions', 'history'] as const) assert.ok((rec.startup?.parts[k] ?? 0) > 0, k)
})

test('Codex over ACP: its tools, exit codes, and per-call tokens and context from its rollout', () => {
  const { sink, t } = play(fixture('codex-acp.jsonl'), codexTool)
  const tools = sink.of('tr', 'tool')
  assert.deepEqual(tools.map((s) => [s.tool, s.category, s.status, s.exitCode]), [['Glob', 'search', 'ok', 0], ['Read', 'read', 'error', 1]])
  assert.equal(sink.of('tr', 'llm').length, 3)

  const rec = codexRecord(fixture('codex-rollout.jsonl'), true)
  assert.deepEqual(rec.calls.map((c) => [c.call, c.usage.in, c.usage.cached, c.usage.out, c.usage.thinking]), [
    ['resp_0', 1200, 0, 40, 8], ['resp_1', 1500, 1000, 40, 8], ['resp_2', 1900, 1500, 20, 8],
  ])
  t.finishTokens(rec.calls)
  const llms = sink.of('tr', 'llm')
  assert.deepEqual(llms.map((l) => [l.tokensIn, l.contextUsed, l.contextWindow, l.model]), [
    [1200, 1240, 258400, 'fake-coder'], [1500, 1540, 258400, 'fake-coder'], [1900, 1920, 258400, 'fake-coder'],
  ])
  assert.equal(rec.startup?.tokens, 1200)
  for (const k of ['base', 'skills', 'instructions', 'history'] as const) assert.ok((rec.startup?.parts[k] ?? 0) > 0, k)
})

test('an ACP agent (OpenCode): calls by message id, a command filled in later, exit codes, and the turn total when nothing more is known', () => {
  const { sink, t } = play(fixture('opencode-acp.jsonl'), genericTool)
  const llms = sink.of('tr', 'llm')
  assert.equal(llms.length, 3)
  assert.ok(llms.every((l) => typeof l.attrs?.call === 'string'))
  assert.deepEqual(sink.of('tr', 'tool').map((s) => [s.detail, s.status, s.exitCode]), [['ls', 'ok', 0], ['cat missing.txt', 'error', 1]])
  t.finishTokens(null)
  const last = sink.of('tr', 'llm').at(-1)!
  assert.equal(last.tokensIn, 1900)
  assert.equal(last.attrs?.tokens, 'turn')
})

test('a turn read again after a hub restart rebuilds the same spans', () => {
  const lines = fixture('claude-acp.jsonl')
  const a = play(lines, claudeTool).sink
  const b = play(lines, claudeTool, play(lines, claudeTool).sink).sink
  assert.deepEqual([...b.spans.entries()].sort(), [...a.spans.entries()].sort())
})

test('an engine without signals still gets a model call and its steps as tools', () => {
  const sink = new MemSink()
  const t = new TurnTrace({ traceId: 'tr', spanId: 'turn', parentId: null }, (s) => sink.span(s))
  t.begin(1000)
  t.event({ type: 'step', step: { tool: 'Bash', text: 'npm test' } }, 2000)
  t.event({ type: 'text', text: 'Done' }, 5000)
  t.end(6000, 'ok')
  const [llm1, llm2] = sink.of('tr', 'llm')
  assert.deepEqual([llm1!.start, llm1!.end, llm2!.start, llm2!.end, llm2!.ttftMs], [1000, 2000, 5000, 6000, 0])
  assert.deepEqual(sink.of('tr', 'tool').map((s) => [s.name, s.category, s.start, s.end]), [['npm test', 'test', 2000, 5000]])
})

test('tool categories, span names and skill loads', () => {
  const bash = (command: string) => toolCategory('Bash', { command })
  assert.equal(bash('cd app && npm run check'), 'test')
  assert.equal(bash('npx tsc --noEmit'), 'build')
  assert.equal(bash('gh run watch 123'), 'ci')
  assert.equal(bash('git push origin feat'), 'publish')
  assert.equal(bash('rg -n foo src'), 'search')
  assert.equal(bash('sudo systemctl restart x'), 'server')
  assert.equal(bash('~/bin/fleet start developer "Fix it" ~/dev/app brief.md'), 'delegate')
  assert.equal(toolCategory('mcp__github__create_pr', {}), 'mcp')
  assert.equal(toolCategory('Task', { subagent_type: 'Explore' }), 'delegate')
  assert.equal(toolSpanName('Bash', { command: 'cd x && FOO=1 npm test -- --watch' }), 'npm test')
  assert.equal(toolSpanName('mcp__github__create_pr', {}), 'github · create_pr')
  assert.equal(skillOf('Skill', { skill: 'limeade-monitors' }), 'limeade-monitors')
  assert.equal(skillOf('Read', { file_path: '/h/.claude/skills/visual-book/SKILL.md' }), 'visual-book')
  assert.equal(skillOf('Bash', { command: 'cat ~/.agents/skills/ponytail/SKILL.md' }), 'ponytail')
  assert.equal(skillOf('Bash', { command: 'vim ~/.agents/skills/ponytail/SKILL.md' }), null)
  const sink = new MemSink()
  const t = new TurnTrace({ traceId: 'tr', spanId: 'turn', parentId: null }, (s) => sink.span(s))
  t.begin(0)
  t.signal({ type: 'tool', at: 10, id: 'a', name: 'Skill', input: { skill: 'limeade-monitors' } })
  t.signal({ type: 'tool', at: 11, id: 'b', name: 'Bash', input: { command: `curl -H "Authorization: Bearer sk-${FAKE_TOKEN}qrst" https://x.test` } })
  t.signal({ type: 'tool', at: 12, id: 'c', name: 'Task', input: { subagent_type: 'Explore', description: 'look' } })
  t.end(20, 'ok')
  assert.deepEqual(sink.of('tr', 'skill').map((s) => [s.kind, s.skill, s.name]), [['TOOL', 'limeade-monitors', 'limeade-monitors']])
  const [curl, task] = sink.of('tr', 'tool')
  assert.ok(!curl!.detail!.includes('sk-abc'))
  assert.equal(task!.attrs?.subagent, 'Explore')
})

/** Session records from fixed calls. */
function fakeRecords(calls: Record<string, ReturnType<typeof claudeRecord>>): SessionRecords & { marks: string[] } {
  const marks: string[] = []
  return {
    marks,
    mark: async (_e, s) => (marks.push(s), 100),
    read: async (_e, s) => calls[s] ?? null,
  }
}

test('a worker job: the spawn from the Assistant turn, its turns, reports, waits, and the turn a report woke', async () => {
  let now = 1_000_000
  const sink = new MemSink()
  const c = new TraceCollector({ sink, recording: () => true, now: () => now })
  // The Assistant answers him and runs fleet start.
  const a = c.turn({ chatId: 'assistant', kind: 'assistant', key: 'k1', at: now, agent: 'claude', model: 'opus', role: 'assistant', startedBy: 'user', promptId: 'm1', asked: 'Fix the login page\nplease', sessionId: null })!
  a.signal({ type: 'output', at: now + 2000, call: 'msg_a' })
  a.signal({ type: 'tool', at: now + 30_000, id: 't1', name: 'Bash', input: { command: '~/bin/fleet start developer "Fix login" ~/dev/app b.md' } })
  now += 30_500
  const mark = c.spawnMark()
  // The worker's first turn starts before start() returns (createWorker sends the brief).
  const w = c.turn({ chatId: 'w1', kind: 'worker', key: 'r1', at: now + 100, agent: 'claude', model: 'opus', role: 'developer', startedBy: 'user', promptId: 'brief', sessionId: null, first: true, worker: { slug: 'fix-login', title: 'Fix login', folder: '/h/dev/app' } })!
  now += 200
  c.workerStarted(mark, { chatId: 'w1', slug: 'fix-login', title: 'Fix login', role: 'developer', agent: 'claude', model: 'opus', folder: '/h/dev/app', briefId: 'brief' })
  w.signal({ type: 'ready', at: now + 800 })
  w.signal({ type: 'output', at: now + 1800 })
  now += 1_000
  a.signal({ type: 'tool_end', at: now, id: 't1', ok: true })
  a.end({ replyId: 'r-a', sessionId: 's-a' })
  now += 60_000
  c.approval('w1', 'ap1')
  now += 5_000
  c.approvalDone('ap1', 'yes')
  w.end({ replyId: 'r-w', sessionId: 's-w' })
  c.workerReported({ chatId: 'w1', slug: 'fix-login', index: 0, busy: false }, { at: new Date(now + 10).toISOString(), state: 'needs-decision', text: 'which colour?' })
  // His answer goes through the Assistant: the next turn is its doing, and the wait ends.
  now += 120_000
  c.workerTold('w1')
  const w2 = c.turn({ chatId: 'w1', kind: 'worker', key: 'r2', at: now, agent: 'claude', model: 'opus', role: 'developer', startedBy: 'user', sessionId: 's-w', worker: { slug: 'fix-login', title: 'Fix login', folder: '/h/dev/app' } })!
  now += 1000
  w2.end({ replyId: 'r-w2' })
  c.workerReported({ chatId: 'w1', slug: 'fix-login', index: 1, busy: false }, { at: new Date(now).toISOString(), state: 'done', text: 'fixed' })
  const woke = c.turn({ chatId: 'assistant', kind: 'assistant', key: 'k2', at: now + 5000, agent: 'claude', model: 'opus', role: 'assistant', startedBy: 'worker', sessionId: 's-a', events: [{ seq: 1, at: '', slug: 'fix-login', kind: 'reported', text: 'done: fixed', line: '' }] })!
  woke.end({})

  const at = sink.traces.get('turn:assistant:k1')!
  assert.deepEqual([at.kind, at.title, at.startedBy, at.role, at.engine], ['turn', 'Fix the login page', 'user', 'assistant', 'claude'])
  assert.deepEqual(at.ref, { kind: 'message', chat: 'assistant', id: 'm1' })
  const job = sink.traces.get('job:w1')!
  assert.deepEqual([job.kind, job.title, job.worker, job.project, job.outcome, job.status, job.start], ['job', 'Fix login', 'fix-login', 'app', 'done', 'ok', 1_000_000])
  assert.deepEqual(job.ref, { kind: 'message', chat: 'w1', id: 'brief' })
  const spawn = sink.spans.get('job:w1 spawn')!
  assert.equal(spawn.start, 1_000_000, 'from his message')
  assert.equal(spawn.end, 1_000_000 + 30_500 + 200 + 1800)
  const kids = sink.of('job:w1').filter((s) => s.parentId === 'spawn').map((s) => [s.name, s.end! - s.start!])
  assert.deepEqual(kids, [['Brief', 30_000], ['fleet start', 700], ['Engine up', 800], ['First words', 1000]])
  assert.deepEqual(sink.links.find((l) => l.kind === 'spawned'), { from: { traceId: 'turn:assistant:k1', spanId: 'turn/tool:t1' }, to: { traceId: 'job:w1', spanId: 'spawn' }, kind: 'spawned' })
  assert.deepEqual(sink.links.find((l) => l.kind === 'caused'), { from: { traceId: 'job:w1', spanId: 'handoff:1' }, to: { traceId: 'turn:assistant:k2', spanId: 'turn' }, kind: 'caused' })
  const waits = sink.of('job:w1', 'wait').map((s) => [s.name, s.waitingOn, s.end! - s.start!])
  assert.deepEqual(waits, [['Approval', 'you', 5000], ['Waiting on you', 'you', 120_000 - 10]])
  assert.deepEqual(sink.of('job:w1', 'handoff').map((s) => s.report), ['needs-decision', 'done'])
  assert.deepEqual(sink.of('job:w1', 'turn').map((s) => s.attrs?.startedBy), ['assistant', 'assistant'])
  assert.equal(sink.traces.get('turn:assistant:k2')!.title, 'News from fix-login')
})

test('extras: per-call tokens and a new session\'s start-up context land on the turn', async () => {
  const sink = new MemSink()
  const rec = claudeRecord(fixture('claude-transcript.jsonl'), true)
  const records = fakeRecords({ 's-new': rec })
  const c = new TraceCollector({ sink, recording: () => true, records })
  const tap = c.turn({ chatId: 'assistant', kind: 'assistant', key: 'k', at: 1, agent: 'claude', model: 'haiku', startedBy: 'user', sessionId: null })!
  for (const s of signals(fixture('claude-acp.jsonl'), claudeTool)) tap.signal(s)
  tap.end({ sessionId: 's-new', replyId: 'r' })
  await new Promise((r) => setTimeout(r, 10))
  const turn = sink.spans.get('turn:assistant:k turn')!
  assert.equal(turn.attrs?.startupTokens, rec.calls[0]!.usage.in)
  assert.ok((turn.attrs?.['startup.skills'] as number) > 0)
  assert.equal(sink.of('turn:assistant:k', 'llm')[0]!.tokensIn, rec.calls[0]!.usage.in)
  assert.equal(sink.traces.get('turn:assistant:k')!.model, 'claude-haiku-5-5')
  assert.deepEqual(records.marks, [], 'a new session is read from its start')
})

test('Record traces off: nothing is written or read', () => {
  const sink = new MemSink()
  const c = new TraceCollector({ sink, recording: () => false })
  assert.equal(c.turn({ chatId: 'assistant', kind: 'assistant', key: 'k', at: 1, agent: 'claude', model: 'opus', startedBy: 'user', sessionId: null }), null)
  c.workerStarted(c.spawnMark(), { chatId: 'w', slug: 'w', title: 'W', role: null, agent: 'claude', model: 'opus', folder: null, briefId: null })
  c.workerReported({ chatId: 'w', slug: 'w', index: 0, busy: false }, { at: new Date().toISOString(), state: 'done', text: '' })
  assert.equal(sink.writes, 0)
})

test('a monitor run is a turn trace started by the monitor', () => {
  const sink = new MemSink()
  const c = new TraceCollector({ sink, recording: () => true })
  const tap = c.turn({ chatId: 'monitor:m', kind: 'monitor', key: 'run1', at: 5, agent: 'codex', model: 'gpt-6.1-sol', role: null, startedBy: 'monitor', sessionId: null, monitor: { id: 'm', name: 'Check the build', runId: 'run1' } })!
  tap.end({ error: 'boom' })
  const t = sink.traces.get('turn:monitor:m:run1')!
  assert.deepEqual([t.kind, t.title, t.startedBy, t.engine, t.status], ['turn', 'Check the build', 'monitor', 'codex', 'error'])
})

test('POST /insights/spans bodies are checked, masked and capped', () => {
  const b = traceBatch({
    traces: [{ traceId: 'job:x', kind: 'job', start: 1, title: 'Deploy with GH_TOKEN=abc123' }],
    spans: [{ traceId: 'job:x', spanId: 's', kind: 'TOOL', op: 'tool', name: 'curl', start: 2, detail: `curl -H "Authorization: Bearer ${FAKE_TOKEN}" x` }],
    links: [{ from: { traceId: 'a', spanId: 'b' }, to: { traceId: 'job:x' }, kind: 'spawned' }],
  })
  assert.equal(b.traces[0]!.title, 'Deploy with GH_TOKEN=•••')
  assert.ok(!b.spans[0]!.detail!.includes('abcdefgh'))
  assert.equal(b.links[0]!.to.spanId, null)
  assert.throws(() => traceBatch({ spans: [{ traceId: 'a', spanId: 'b', secret: 1 }] }), /unknown field secret/)
  assert.throws(() => traceBatch({ spans: [{ traceId: 'a', spanId: 'b', kind: 'NOPE' }] }), /kind isn't valid/)
  assert.throws(() => traceBatch({ spans: Array.from({ length: 1001 }, (_, i) => ({ traceId: 'a', spanId: String(i) })) }), /At most 1000/)
  assert.throws(() => traceBatch([]), /Send/)
})

// ---- through the hub: the keeper's time marks, Conversations, the store and the HTTP route ----

test('an ACP turn through its keeper sends signals timed by the keeper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turns-'))
  const fake = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const engine = new ClaudeAcp({ adapter: { bin: process.execPath, args: [fake] }, claudeBin: '/bin/true', cwd: '/tmp', turnsDir: dir, turnTimeoutMs: 60_000, killGraceMs: 500 })
  const got: TraceSignal[] = []
  const before = Date.now()
  const r = await engine.run({ prompt: 'hi', history: [], model: 'opus', effort: 'low', mode: 'ask', sessionId: null, signal: new AbortController().signal, onEvent: () => {}, onTrace: (x) => got.push(x) })
  const after = Date.now()
  assert.equal(r.error, undefined)
  assert.deepEqual([...new Set(got.map((x) => x.type))].sort(), ['output', 'ready', 'usage'])
  assert.ok(got.every((x) => x.at >= before && x.at <= after))
  assert.deepEqual(got.find((x) => x.type === 'usage'), { type: 'usage', at: got.find((x) => x.type === 'usage')!.at, used: 1, size: 2, model: 'claude-fake-1' })
  rmSync(dir, { recursive: true, force: true })
})

// ---- through the hub: Conversations, the store and the HTTP route ----

test('an Assistant turn lands in the store with its model calls and tools; plain chats leave no trace; spans come in with the key only', async () => {
  const KEY = 'k'.repeat(40)
  const dir = mkdtempSync(join(tmpdir(), 'collectors-'))
  const store = new TraceStore({ file: join(dir, 'traces.db'), log: () => {} })
  let data: Record<string, string> = {}
  const settings = { get: () => data, set: async (k: string, v: string) => { data = { ...data, [k]: v } } }
  const insights = new Insights({ store, settings, log: () => {} })
  const traces = new TraceCollector({ sink: insights.sink, recording: () => insights.settings().recording })
  const recorded = signals(fixture('claude-acp.jsonl'), claudeTool)
  const engine = {
    run: async (req: TurnRequest) => {
      for (const sig of recorded) req.onTrace?.(sig)
      req.onEvent({ type: 'text', text: 'There is one file.' })
      return { text: 'There is one file.', sessionId: 'sess' }
    },
  }
  const chats = new Map<string, Chat>()
  const conversations = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (c) => void chats.set(c.id, structuredClone(c)), remove: async (id) => void chats.delete(id) },
    notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: engine, local: engine },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:haiku',
    traces,
  })
  const hub = createHub({
    key: KEY, conversations, notices: { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) },
    fleetMode: { get: async () => 'app' as const, set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    settings, insights, version: 'test', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  try {
    const asked = await conversations.send('assistant', 'How many files are there?')
    const chat = await conversations.create({ model: 'claude:haiku' })
    await conversations.send(chat.id, 'Hello')
    for (let i = 0; i < 100 && (conversations.get('assistant').busy || conversations.get(chat.id).busy); i++) await new Promise((r) => setTimeout(r, 10))
    store.flush()
    const list = store.traces({})
    assert.equal(list.traces.length, 1, 'only the Assistant turn')
    const one = store.traceDetail(list.traces[0]!.traceId, { text: true })!
    assert.equal(one.trace.title, 'How many files are there?')
    assert.deepEqual(one.trace.ref, { kind: 'message', chat: 'assistant', id: asked.id })
    assert.deepEqual([one.trace.llmCalls, one.trace.toolCalls, one.trace.status], [2, 2, 'ok'])
    assert.ok(one.spans.some((x) => x.op === 'tool' && x.detail === 'cat missing.txt' && x.exitCode === 1))
    const reply = conversations.get('assistant').messages.at(-1)!
    // (The recorded signals keep their own times, so order by call, not by start.)
    assert.deepEqual(one.spans.find((x) => x.spanId === 'turn/llm:2')!.ref, { kind: 'message', chat: 'assistant', id: reply.id })

    const body = JSON.stringify({ spans: [{ traceId: 'job:srv', spanId: 'job', kind: 'AGENT', op: 'job', name: 'Server job', start: 1 }], traces: [{ traceId: 'job:srv', kind: 'job', start: 1, title: 'Server job' }] })
    const post = (headers: Record<string, string>) => fetch(`${base}/insights/spans`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...headers } })
    assert.equal((await post({ Authorization: `Bearer ${KEY}` })).status, 202)
    assert.equal((await post({})).status, 403)
    const bad = await post({ Authorization: `Bearer ${KEY}`, 'X-Nothing': '1' }).then(() => fetch(`${base}/insights/spans`, { method: 'POST', body: JSON.stringify({ spans: [{ traceId: 'a', spanId: 'b', nope: 1 }] }), headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } }))
    assert.equal(bad.status, 400)
    store.flush()
    assert.equal(store.traceDetail('job:srv')!.trace.title, 'Server job')
  } finally {
    hub.close()
    hub.closeAllConnections()
    await conversations.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a model call keeps its first words (masked, one line, cut) as its gist; text that came before the call's signal lands on it", () => {
  const sink = new MemSink()
  const t = new TurnTrace({ traceId: 'tr', spanId: 'turn', parentId: null }, (s) => sink.span(s))
  t.begin(0)
  // Claude: the words come a moment before the call's output signal.
  t.event({ type: 'text', text: '\n\nFound it, the terms page ' }, 10)
  t.signal({ type: 'output', at: 11, call: 'm1' })
  t.event({ type: 'text', text: `lives in app/terms.tsx. Token ${'sk-ant-' + FAKE_TOKEN}${FAKE_TOKEN} and a lot more words after that to go past the cut` }, 12)
  t.signal({ type: 'tool', at: 20, id: 'b1', name: 'Bash', input: { command: 'git status' } })
  t.signal({ type: 'tool_end', at: 30, id: 'b1', ok: true })
  t.signal({ type: 'output', at: 31, call: 'm2' })
  t.event({ type: 'text', text: 'Done.' }, 32)
  t.end(40, 'ok')
  const [one, two] = sink.of('tr', 'llm')
  const says = String(one!.attrs!.says)
  assert.ok(says.startsWith('Found it, the terms page lives in app/terms.tsx.'), says)
  assert.ok(!says.includes(FAKE_TOKEN), 'masked')
  assert.ok(says.length <= 80 && says.endsWith('…'))
  assert.equal(one!.attrs!.call, 'm1')
  assert.deepEqual(two!.attrs, { call: 'm2', says: 'Done.' })
})

test("a model call's gist is text: the store returns it only with text=1", () => {
  const store = new TraceStore({ file: ':memory:', log: () => {} })
  store.trace({ traceId: 'job:s', kind: 'job', start: 1, title: 'S' })
  store.span({ traceId: 'job:s', spanId: 'l', parentId: null, kind: 'LLM', op: 'llm', name: 'Model call', start: 1, end: 2, attrs: { call: 'm', says: 'Hello there' } })
  store.flush()
  assert.deepEqual(store.traceDetail('job:s')!.spans[0]!.attrs, { call: 'm' })
  assert.deepEqual(store.traceDetail('job:s', { text: true })!.spans[0]!.attrs, { call: 'm', says: 'Hello there' })
  store.close()
})
