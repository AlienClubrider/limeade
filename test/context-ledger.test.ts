// The Playground's context rows: every piece sent, how each number is known, and rows that add up to the total.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baseFresh, baseFromProbe, contextLedger, parseClaudeReport, windowFor, type LedgerInput } from '../src/domain/context-ledger.ts'

/** Claude Code's context_usage on an empty test with a role, as 2.1.337 sends it (trimmed). */
const REPORT = {
  model: 'claude-sonnet-5-5', total_tokens: 14_039, raw_max_tokens: 1_000_000, percentage: 1,
  categories: [
    { name: 'System prompt', tokens: 3_035, kind: 'used' },
    { name: 'System tools', tokens: 8_755, kind: 'used' },
    { name: 'System tools (deferred)', tokens: 11_383, kind: 'deferred' },
    { name: 'Custom agents', tokens: 13, kind: 'used' },
    { name: 'Skills', tokens: 2_226, kind: 'used' },
    { name: 'Messages', tokens: 10, kind: 'used' },
    { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
    { name: 'Free space', tokens: 952_961, kind: 'free' },
  ],
  mcp_tools: [], memory_files: [], agents: [{ agent_type: 'developer', source: 'projectSettings', tokens: 13 }],
  skills: [{ name: 'dataviz', source: 'built-in', tokens: 482 }, { name: 'ponytail', source: 'projectSettings', tokens: 120 }],
}

const total = (rows: { tokens: number | null }[]) => rows.reduce((n, r) => n + (r.tokens ?? 0), 0)

function input(o: Partial<LedgerInput> = {}): LedgerInput {
  return {
    engineLabel: 'Codex', window: { tokens: 272_000, basis: "from Codex's model list" },
    base: { tokens: 12_000, basis: 'measured 2026-12-09', how: 'measured' }, report: null,
    note: { tokens: 110 }, role: { name: 'developer', tokens: 1_500, sent: true },
    mcps: [{ id: 'github', name: 'GitHub', tokens: 9_600, measured: true }],
    skills: [{ id: 'ponytail', name: 'ponytail', listTokens: 40, tokens: 900, used: false }, { id: 'humanizer', name: 'humanizer', listTokens: 30, tokens: 1_200, used: true }],
    messages: [], measured: null, ...o,
  }
}

test("Claude Code's own report: every category a row, built-in skills shown, role and note split out, rows add up", () => {
  const r = parseClaudeReport(REPORT)!
  assert.deepEqual([r.total, r.window, r.systemPrompt, r.systemTools, r.deferredTools, r.skillsTotal, r.messages], [14_039, 1_000_000, 3_035, 8_755, 11_383, 2_226, 10])
  const c = contextLedger(input({ engineLabel: 'Claude Code', report: r, mcps: [], skills: [] }))
  const by = Object.fromEntries(c.rows.map((x) => [x.id, x]))
  assert.equal(by['role']!.tokens, 1_500)
  assert.equal(by['note']!.tokens, 110)
  assert.equal(by['engine:prompt']!.tokens, 3_035 - 1_500 - 110)
  assert.equal(by['skill:dataviz']!.label, 'dataviz (built into Claude Code)')
  assert.equal(by['skill:rest']!.tokens, 2_226 - 482 - 120)
  // The /context request's own 10 tokens are never sent: not a row before the chat.
  assert.equal(by['chat:rest'], undefined)
  // The gap Claude Code doesn't itemise: said, with no number, until a first reply measures it.
  assert.deepEqual([by['gap']!.tokens, by['gap']!.how], [null, 'unknown'])
  assert.equal(c.used, 14_039 - 10)
  assert.equal(total(c.rows), c.used)
  assert.equal(c.measured, true)
  assert.equal(c.percent, 5) // of the input's 272K
  // Once measured, the gap is a row and in the total.
  const g = contextLedger(input({ engineLabel: 'Claude Code', report: r, mcps: [], skills: [], gap: { tokens: 4_100, basis: 'measured' } }))
  assert.equal(g.used, 14_029 + 4_100)
  assert.equal(total(g.rows), g.used)
  // After a turn its report counts those notes in its messages: the notes row, the turn, the rest; it's all Claude's total.
  const after = parseClaudeReport({ ...REPORT, total_tokens: 21_000, categories: REPORT.categories.map((x) => (x.name === 'Messages' ? { ...x, tokens: 6_971 } : x)) })!
  const t = contextLedger(input({ engineLabel: 'Claude Code', report: after, mcps: [], skills: [], gap: { tokens: 4_100, basis: 'measured' }, messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok', contextAdded: 2_000 }] }))
  const tb = Object.fromEntries(t.rows.map((x) => [x.id, x]))
  assert.deepEqual([tb['gap']!.tokens, tb['turn:1']!.tokens, tb['chat:rest']!.tokens], [4_100, 2_000, 6_971 - 4_100 - 2_000])
  assert.equal(t.used, 21_000)
  assert.equal(total(t.rows), 21_000)
})

test("Claude Code's MCP tools: by server while all are loaded, one row with the rest searched for otherwise", () => {
  const withMcp = (loaded: number, deferred: number) => parseClaudeReport({
    ...REPORT,
    categories: [...REPORT.categories, { name: 'MCP tools', tokens: loaded, kind: 'used' }, { name: 'MCP tools (deferred)', tokens: deferred, kind: 'deferred' }],
    mcp_tools: [{ name: 'mcp__github__a', server_name: 'github', tokens: 600 }, { name: 'mcp__github__b', server_name: 'github', tokens: 400 }],
  })!
  const all = contextLedger(input({ engineLabel: 'Claude Code', report: withMcp(1_000, 0), mcps: [], skills: [] }))
  assert.deepEqual(all.rows.filter((x) => x.group === 'mcps').map((x) => [x.label, x.tokens]), [['github', 1_000]])
  const some = contextLedger(input({ engineLabel: 'Claude Code', report: withMcp(0, 1_000), mcps: [], skills: [] }))
  const row = some.rows.find((x) => x.group === 'mcps')!
  assert.equal(row.tokens, 0)
  assert.match(row.basis, /1,000 more load only when searched for/)
})

test('other engines: the measured base, then each piece sent, by how it is known; the rows add to the measure', () => {
  const before = contextLedger(input())
  assert.deepEqual(before.rows.map((r) => [r.id, r.tokens, r.how]), [
    ['engine', 12_000, 'measured'], ['role', 1_500, 'estimate'], ['note', 110, 'estimate'],
    ['mcp:github', 9_600, 'estimate'], ['skill:ponytail', 40, 'estimate'], ['skill:humanizer', 1_200, 'estimate'],
  ])
  assert.equal(before.used, total(before.rows))
  assert.equal(before.measured, false)
  // After a turn: the turn's growth as measured, and what the measure leaves as its own row (never hidden or scaled).
  const msgs = [{ role: 'user', text: 'Fix the failing test' }, { role: 'assistant', text: 'Done.', contextAdded: 6_200 }]
  const after = contextLedger(input({ messages: msgs, measured: 31_000 }))
  const turn = after.rows.find((r) => r.id === 'turn:1')!
  assert.deepEqual([turn.tokens, turn.how, turn.label], [6_200, 'measured', 'Turn 1: “Fix the failing test”'])
  const rest = after.rows.find((r) => r.id === 'rest')!
  assert.equal(rest.tokens, 31_000 - (12_000 + 1_500 + 110 + 9_600 + 40 + 1_200 + 6_200))
  assert.equal(after.used, 31_000)
  assert.equal(total(after.rows), 31_000)
  assert.equal(after.measured, true)
})

test("an added engine: its own MCPs and skills are in its base, the role's instructions are said to be not sent", () => {
  const c = contextLedger(input({ engineLabel: 'Gemini CLI', mcps: null, skills: null, role: { name: 'developer', tokens: 1_500, sent: false, notSentWhy: "Gemini CLI doesn't get the role's instructions in a Playground test yet" } }))
  const role = c.rows.find((r) => r.id === 'role')!
  assert.deepEqual([role.tokens, role.how], [0, 'not-sent'])
  assert.match(c.rows[0]!.label, /its own MCPs and skills/)
  assert.equal(c.used, 12_000 + 110)
})

test("the engine's count minus the rows is its own group, so no other group ever sums below 0", () => {
  const sumOf = (c: any, g: string) => c.rows.filter((r: any) => r.group === g).reduce((t: number, r: any) => t + (r.tokens ?? 0), 0)
  // Estimates too high: a negative Not itemised, outside This chat.
  const low = contextLedger(input({ messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok', contextAdded: 30 }], measured: 12_000 }))
  const rest = low.rows.find((r) => r.id === 'rest')!
  assert.equal(rest.group, 'rest')
  assert.ok(rest.tokens! < 0)
  assert.equal(sumOf(low, 'chat'), 30)
  assert.equal(low.parts.rest, rest.tokens)
  assert.equal(low.used, 12_000)
  // No base and the estimates already above the measure: the engine's row stays at 0, the difference has its own row.
  const none = contextLedger(input({ base: null, mcps: [], skills: [], measured: 1_000 }))
  assert.deepEqual([none.rows[0]!.tokens, none.rows.find((r) => r.id === 'rest')!.group], [0, 'rest'])
  assert.equal(none.used, 1_000)
  for (const c of [low, none]) for (const g of ['always', 'mcps', 'skills', 'chat']) assert.ok(sumOf(c, g) >= 0, g)
})

test("not measured yet: the engine's row says so with no number; a measure without a base fills it from what's left", () => {
  const c = contextLedger(input({ base: null, baseProblem: null, mcps: [], skills: [] }))
  assert.deepEqual([c.rows[0]!.tokens, c.rows[0]!.how], [null, 'unknown'])
  assert.match(c.rows[0]!.basis, /Measuring/)
  assert.equal(c.used, 1_500 + 110)
  const m = contextLedger(input({ base: null, mcps: [], skills: [], measured: 20_000 }))
  assert.deepEqual([m.rows[0]!.tokens, m.rows[0]!.how], [20_000 - 1_610, 'rest'])
  assert.equal(m.used, 20_000)
  // Codex: tokens per turn only, so tool calls and results are a row that says it can't be measured.
  const cx = contextLedger(input({ messages: [{ role: 'user', text: 'hi' }], measuredWhy: 'per turn only' }))
  assert.deepEqual(cx.rows.at(-1), { id: 'rest', group: 'chat', label: 'Tool calls and results', tokens: null, how: 'unknown', basis: 'per turn only' })
})

test('the window: what the engine reports, else the definition, else a [1m] id; never a guess', () => {
  assert.deepEqual(windowFor({ modelId: 'agent:gemini:x', engineLabel: 'Gemini CLI', reported: { tokens: 1_048_576, basis: 'Gemini CLI reported it' }, defined: 500_000 }).tokens, 1_048_576)
  assert.deepEqual(windowFor({ modelId: 'agent:gemini:x', engineLabel: 'Gemini CLI', defined: 1_048_576 }), { tokens: 1_048_576, basis: "from Gemini CLI's agent definition" })
  assert.equal(windowFor({ modelId: 'claude:opus[1m]', engineLabel: 'Claude Code' }).tokens, 1_000_000)
  const none = windowFor({ modelId: 'agent:gemini:x', engineLabel: 'Gemini CLI' })
  assert.equal(none.tokens, null)
  const c = contextLedger(input({ window: none }))
  assert.deepEqual([c.window, c.percent], [null, null])
})

test("a probe's first call as the engine's base, kept 30 days", () => {
  const b = baseFromProbe(13_000, 110, 'Gemini CLI', '2026-12-09T10:00:00Z', 'first model call')!
  assert.equal(b.tokens, 13_000 - 110 - 10)
  assert.match(b.basis, /measured 2026-12-09: Gemini CLI's first model call on an empty test \(13,000\)/)
  assert.equal(baseFromProbe(null, 110, 'x', '2026-12-09T10:00:00Z', 'y'), null)
  assert.equal(baseFresh(b, Date.parse('2026-12-20T00:00:00Z')), true)
  assert.equal(baseFresh(b, Date.parse('2027-01-20T00:00:00Z')), false)
  assert.equal(parseClaudeReport({ nope: 1 }), null)
})
