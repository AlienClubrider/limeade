import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLAUDE_MODELS, claudeGroup, claudeModels, mergeClaudeModels, parseModelId } from '../src/domain/models.ts'
import { AcpClaudeModels, listedClaudeModels } from '../src/adapters/claude-models.ts'
import { ClaudeModelList } from '../src/app/claude-models.ts'

// session/new's model choices as the Claude ACP adapter gave them (Claude Code 2.1.357, 2026-12-23).
const opened = {
  configOptions: [
    { id: 'mode', category: 'mode', options: [{ value: 'default', name: 'Default' }] },
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default',
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus' },
        { value: 'opus', name: 'Opus 5.6', description: 'Opus 5.6 · For complex work and everyday tasks' },
        { value: 'fable', name: 'Fable 5.2', description: 'Fable 5.2 · For your toughest challenges' },
        { value: 'sonnet', name: 'Sonnet 5.6', description: 'Sonnet 5.6 · Most efficient for simpler tasks' },
        { value: 'haiku', name: 'Haiku 5.5', description: 'Haiku 5.5 · Fastest for quick answers' },
      ],
    },
  ],
}

test("Claude Code's model choices, without its Default", () => {
  assert.deepEqual(listedClaudeModels(opened), [
    { alias: 'opus', label: 'Opus 5.6', hint: 'For complex work and everyday tasks' },
    { alias: 'fable', label: 'Fable 5.2', hint: 'For your toughest challenges' },
    { alias: 'sonnet', label: 'Sonnet 5.6', hint: 'Most efficient for simpler tasks' },
    { alias: 'haiku', label: 'Haiku 5.5', hint: 'Fastest for quick answers' },
  ])
  assert.deepEqual(listedClaudeModels({}), [])
  assert.deepEqual(listedClaudeModels(null), [])
})

test('the listed models keep pinned ids saved chats use, and older pinned models stay', () => {
  const m = mergeClaudeModels(listedClaudeModels(opened))
  assert.deepEqual(m.map((x) => x.alias), ['opus', 'claude-fable-5-2', 'claude-fable-5', 'sonnet', 'haiku'])
  assert.deepEqual(m.map((x) => x.label), ['Opus 5.6', 'Fable 5.2', 'Fable 5', 'Sonnet 5.6', 'Haiku 5.5'])
  // A new Fable: the alias shows it, and the pinned 5.2 stays after it.
  const next = mergeClaudeModels([{ alias: 'opus', label: 'Opus 5.7', hint: '' }, { alias: 'fable', label: 'Fable 5.3', hint: '' }])
  assert.deepEqual(next.map((x) => `${x.alias}=${x.label}`), ['opus=Opus 5.7', 'fable=Fable 5.3', 'claude-fable-5-2=Fable 5.2', 'claude-fable-5=Fable 5'])
  assert.deepEqual(mergeClaudeModels(null), CLAUDE_MODELS)
  assert.deepEqual(mergeClaudeModels([]), CLAUDE_MODELS)
})

test('the picker uses what Claude Code lists; a failed read keeps the fallback', async () => {
  const logs: string[] = []
  const failing = new ClaudeModelList({ source: new AcpClaudeModels(async () => ({ steps: [{ ok: false, detail: "couldn't open a session: not signed in" }] })), log: (l) => logs.push(l) })
  assert.equal(await failing.refresh(), false)
  assert.match(logs[0]!, /not signed in/)
  assert.deepEqual(claudeModels(), CLAUDE_MODELS)
  assert.equal(parseModelId('claude:fable'), null)

  const reading = new ClaudeModelList({ source: new AcpClaudeModels(async () => ({ opened, steps: [] })) })
  assert.equal(await reading.refresh(), true)
  const g = claudeGroup({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' })
  // Claude Code's labels win over the versions an alias pointed at in an older turn.
  assert.deepEqual(g.models.map((x) => x.label), ['Opus 5.6', 'Fable 5.2', 'Fable 5', 'Sonnet 5.6', 'Haiku 5.5'])
  assert.equal(g.models[0]!.hint, 'For complex work and everyday tasks')
  assert.deepEqual(parseModelId('claude:sonnet'), { engine: 'claude', name: 'sonnet' })
  assert.equal(parseModelId('claude:gpt'), null)

  // A later failed read keeps the list it had.
  await failing.refresh()
  assert.equal(claudeModels()[0]!.label, 'Opus 5.6')
  assert.equal(claudeModels()[0]!.listed, true)
})
