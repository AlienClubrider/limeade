import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AcpTraceReader } from '../src/adapters/acp-turns.ts'
import { claudeTool } from '../src/adapters/claude-acp.ts'
import { TraceCollector } from '../src/app/trace-collector.ts'
import { TurnTrace } from '../src/domain/trace-turn.ts'
import { spawnedHops, turnTiming } from '../src/domain/turn-timing.ts'
import type { Span, SpanInput, TraceLink } from '../src/domain/traces.ts'
import type { TraceSink } from '../src/ports.ts'

/** Merges writes like the store does, and reads them back as stored spans. */
class MemSink implements TraceSink {
  spans = new Map<string, SpanInput>()
  links: TraceLink[] = []
  span(s: SpanInput) {
    const key = `${s.traceId} ${s.spanId}`
    const defined = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== null))
    this.spans.set(key, { ...this.spans.get(key), ...defined } as SpanInput)
  }
  trace() {}
  link(l: TraceLink) {
    this.links.push(l)
  }
  of(traceId: string): Span[] {
    return [...this.spans.values()].filter((s) => s.traceId === traceId).map((s) => ({ end: null, ...s }) as Span).sort((a, b) => a.start - b.start)
  }
}

test('ACP: a tool the model was still writing says when its input was filled in', () => {
  const reader = new AcpTraceReader({ tool: claudeTool })
  const upd = (u: object) => ({ method: 'session/update', params: { update: { toolCallId: 't1', ...u } } })
  assert.deepEqual(reader.read(upd({ sessionUpdate: 'tool_call', name: 'Bash', rawInput: {}, _meta: { claudeCode: { toolName: 'Bash' } } }), 1000), [])
  const [sig] = reader.read(upd({ sessionUpdate: 'tool_call_update', rawInput: { command: 'fleet start x' }, _meta: { claudeCode: { toolName: 'Bash' } } }), 9000)
  assert.equal(sig!.type, 'tool')
  assert.deepEqual([sig!.at, (sig as { inputAt?: number }).inputAt], [1000, 9000])
})

test('a tool span keeps how long its input took to write', () => {
  const sink = new MemSink()
  const t = new TurnTrace({ traceId: 'tr', spanId: 'turn', parentId: null }, (s) => sink.span(s))
  t.begin(0)
  t.signal({ type: 'output', at: 500 })
  t.signal({ type: 'tool', at: 1000, id: 'a', name: 'Bash', input: { command: 'fleet start x' }, inputAt: 9000 })
  t.signal({ type: 'tool_end', at: 10_000, id: 'a', ok: true })
  t.end(11_000, 'ok')
  assert.equal(sink.spans.get('tr turn/tool:a')!.attrs?.writeMs, 8000)
})

test("an Assistant turn's timing line: router, queue, runtime up, each model call with what it read, writing vs running, and the worker", () => {
  let now = 10_000
  const sink = new MemSink()
  const logs: string[] = []
  const c = new TraceCollector({ sink, recording: () => true, now: () => now, log: (l) => logs.push(l), detail: (id) => ({ spans: sink.of(id), links: sink.links }) })
  // His message came at 8 s; routing took 1.5 s; the turn starts at 10 s.
  const a = c.turn({ chatId: 'assistant', kind: 'assistant', key: 'k', at: now, agent: 'claude', model: 'opus', role: 'assistant', startedBy: 'user', promptId: 'm', sessionId: 's', askedAt: 8000, routerMs: 1500 })!
  a.signal({ type: 'ready', at: 10_800 })
  a.signal({ type: 'output', at: 13_000, call: 'c1' })
  a.signal({ type: 'tokens', at: 14_000, scope: 'call', call: 'c1', usage: { in: 200_000, out: 900, cached: 198_000 } })
  a.signal({ type: 'tool', at: 14_000, id: 't1', name: 'Bash', input: { command: 'fleet start developer "X" ~/dev b.md' }, inputAt: 24_000 })
  now = 25_000
  const mark = c.spawnMark()
  c.workerStarted(mark, { chatId: 'w', slug: 'x', title: 'X', role: 'developer', agent: 'claude', model: 'opus', folder: null, briefId: null })
  const w = c.turn({ chatId: 'w', kind: 'worker', key: 'r', at: now, agent: 'claude', model: 'opus', role: 'developer', startedBy: 'user', sessionId: null, first: true, worker: { slug: 'x', title: 'X', folder: null } })!
  w.signal({ type: 'ready', at: 25_700 })
  w.signal({ type: 'output', at: 28_000 })
  a.signal({ type: 'tool_end', at: 25_000, id: 't1', ok: true })
  a.signal({ type: 'output', at: 27_000, call: 'c2' })
  now = 28_000
  a.end({ replyId: 'r' })
  c.workerReported({ chatId: 'w', slug: 'x', index: 0, busy: true }, { at: new Date(40_000).toISOString(), state: 'working', text: 'on it' })

  const timing = turnTiming(sink.of('turn:assistant:k'), spawnedHops(sink.links, 'turn:assistant:k', (id) => sink.of(id)))!
  assert.deepEqual(timing.hops.map((h) => [h.name, h.ms, h.who]), [
    ['router', 1500, 'model'], ['queue', 500, 'ours'], ['runtime up', 800, 'ours'],
    ['model 1', 3200, 'model'], ['writing fleet start', 10_000, 'model'], ['fleet start', 1000, 'tool'], ['model 2', 3000, 'model'],
  ])
  assert.equal(timing.totalMs, 20_000)
  assert.equal(timing.modelMs, 17_700)
  assert.deepEqual(timing.workers.map((x) => [x.createdAt, x.upMs, x.firstWordsMs, x.firstReportAt]), [[25_000, 700, 2300, 40_000]])
  assert.equal(timing.line,
    '20s: model 18s (89%), our steps 1.3s (7%), tools 1.0s (5%) · router 1.5s · queue 0.5s · runtime up 0.8s · model 1 3.2s 200k in 99% cached · '
    + 'writing fleet start 10s · fleet start 1.0s · model 2 3.0s · worker made +17s, up 0.7s, first words 2.3s, first report +32s')
  // The hub log has it too, once the turn's tokens are in, and the worker's spawn when it first speaks.
  assert.ok(logs.some((l) => l.startsWith('timing: worker x made +15.0s · up 0.7s · first words 2.3s')), logs.join('\n'))
  return new Promise<void>((r) => setTimeout(() => {
    assert.ok(logs.some((l) => l.startsWith('timing: turn:assistant:k 20s: model')), logs.join('\n'))
    r()
  }, 10))
})

test('an old turn without the new attrs still gets a line from its spans', () => {
  const spans = [
    { spanId: 'turn', parentId: null, op: 'turn', name: 'Turn', start: 0, end: 5000, attrs: { startedBy: 'user' } },
    { spanId: 'turn/llm:1', parentId: 'turn', op: 'llm', name: 'Model call', start: 0, end: 5000, tokensIn: 50_000 },
  ] as Span[]
  assert.equal(turnTiming(spans)!.line, '5.0s: model 5.0s (100%), our steps 0.0s (0%), tools 0.0s (0%) · model 1 5.0s 50k in')
  assert.equal(turnTiming([]), null)
})
