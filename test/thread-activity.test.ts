// #24: tool-only turns (no text for him to read) show as one activity row, not one row (and an empty
// bubble with copy/speaker buttons) per turn.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { stepFor, type Message, type Step } from '../src/domain/chat.ts'
import { claudeTool } from '../src/adapters/claude-acp.ts'
import { codexTool } from '../src/adapters/codex-acp.ts'
import { genericTool } from '../src/adapters/registry-acp.ts'
const liveTurn = createRequire(import.meta.url)('../public/live-turn.js')

// One command, as each engine reports it.
const cli = (cmd: string): Step => stepFor('Bash', { command: cmd }) // Claude Code CLI stream-json
const viaAcp = (tool: { name: string; input: Record<string, unknown> } | null): Step => stepFor(tool!.name, tool!.input)
const claude = (cmd: string) => viaAcp(claudeTool({ _meta: { claudeCode: { toolName: 'Bash' } }, rawInput: { command: cmd } }))
const codex = (cmd: string) => viaAcp(codexTool({ kind: 'execute', title: cmd, rawInput: { command: cmd } }))
const added = (cmd: string) => viaAcp(genericTool({ kind: 'execute', title: cmd, rawInput: { command: cmd } }))

let n = 0
const msg = (role: Message['role'], text: string, extra: Partial<Message> = {}): Message =>
  ({ id: `m${++n}`, at: new Date(2026, 11, 2, 9, n).toISOString(), role, source: 'fleet', text, ...extra })
const toolOnly = (step: Step) => msg('assistant', '', { steps: [step] })

for (const [engine, step] of [['Claude Code CLI', cli], ['Claude Code ACP', claude], ['Codex', codex], ['added ACP agent', added]] as const) {
  test(`thread activity (${engine}): tool-only turns in a row, between background events, show as one row`, () => {
    const msgs = [
      msg('user', 'Check the workers', { source: 'chat' }),
      msg('assistant', 'On it.'),
      msg('event', 'Recipes · done'), toolOnly(step('git status')),
      msg('event', 'Notes · done'), toolOnly(step('ls')),
      msg('event', 'Shop · done'), toolOnly(step('npm test')),
    ]
    const shown = liveTurn.foldActivity(msgs)
    const rows = shown.filter((m: Message) => m.role === 'assistant')
    assert.equal(rows.length, 2, 'the reply, then one activity row')
    assert.equal(rows[1].text, '')
    assert.deepEqual(rows[1].steps.map((s: Step) => s.text), ['git status', 'ls', 'npm test'], 'every command still there when opened')
    assert.ok(rows[1].steps.every((s: Step) => s.tool === 'Bash'), 'still counts as commands')
    // Events stay, in order; the row sits where the last of those turns was.
    assert.deepEqual(shown.map((m: Message) => m.role), ['user', 'assistant', 'event', 'event', 'event', 'assistant'])
    assert.equal(shown.at(-1).id, msgs.at(-1)!.id)
  })
}

test('thread activity: tool-only turns before a reply join that reply\'s activity line', () => {
  const msgs = [toolOnly(codex('ls')), msg('event', 'Recipes · done'), toolOnly(codex('cat a')), msg('assistant', 'All three are done.', { steps: [codex('git log')] })]
  const shown = liveTurn.foldActivity(msgs)
  assert.deepEqual(shown.map((m: Message) => m.role), ['event', 'assistant'])
  assert.equal(shown[1].text, 'All three are done.')
  assert.equal(shown[1].id, msgs[3].id)
  assert.deepEqual(shown[1].steps.map((s: Step) => s.text), ['ls', 'cat a', 'git log'])
})

test('thread activity: his messages, errors, and replies with updates on the way break a run', () => {
  const a = toolOnly(cli('a')), b = toolOnly(cli('b')), c = toolOnly(cli('c')), d = toolOnly(cli('d'))
  const user = msg('user', 'hi', { source: 'chat' })
  const err = msg('error', "That didn't finish: boom")
  const noted = msg('assistant', '', { steps: [cli('x')], notes: [{ before: 0, text: 'Checking the log first.' }] })
  const shown = liveTurn.foldActivity([a, user, b, err, c, noted, d])
  assert.deepEqual(shown.map((m: Message) => m.id), [a.id, user.id, b.id, err.id, c.id, noted.id, d.id])
  assert.equal(shown[5].notes.length, 1, 'the "1 earlier update" fold stays')
})

test('thread activity: a turn that did and said nothing leaves no row at all', () => {
  const blank = msg('assistant', '', { steps: [] })
  const user = msg('user', 'hi', { source: 'chat' })
  assert.deepEqual(liveTurn.foldActivity([user, blank]).map((m: Message) => m.id), [user.id])
})

test('thread activity: replies with text, and the stored messages, are left as they were', () => {
  const r1 = msg('assistant', 'One.', { steps: [cli('a')] }), r2 = msg('assistant', 'Two.', { steps: [cli('b')] })
  const t1 = toolOnly(cli('c')), t2 = toolOnly(cli('d'))
  const msgs = [r1, r2, t1, t2]
  const copy = structuredClone(msgs)
  const shown = liveTurn.foldActivity(msgs)
  assert.deepEqual(shown.map((m: Message) => m.id), [r1.id, r2.id, t2.id])
  assert.deepEqual(shown[0], r1)
  assert.deepEqual(msgs, copy, 'the thread itself is untouched')
})

test('unread badge: only replies with something to read count, not tool-only turns', () => {
  const before = new Date(2026, 11, 2, 8).getTime()
  const msgs = [
    msg('event', 'Recipes · done'), toolOnly(codex('ls')), toolOnly(cli('git status')),
    msg('assistant', '', { steps: [] }),
    msg('assistant', '', { steps: [cli('x')], notes: [{ before: 0, text: 'Checking the log first.' }] }),
    msg('assistant', 'Recipes needs you.', { steps: [claude('cat a')] }),
    msg('error', "That didn't finish: boom"),
  ]
  assert.equal(liveTurn.unread(msgs, before), 2, 'the update and the reply')
  assert.equal(liveTurn.unread(msgs, Date.now()), 0, 'nothing since he last looked')
})
