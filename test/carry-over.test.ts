// What a fresh session is told of the conversation it takes over (src/domain/carry-over.ts): built by the
// hub from its own record, so a new session can always answer "what did you just tell me?".

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { carryOverText, openItemLines, recentMessages } from '../src/domain/carry-over.ts'
import type { Message, Role } from '../src/domain/chat.ts'

let n = 0
const m = (role: Role, text: string): Message => ({ id: String(++n), at: '2026-12-14T15:04:00.000Z', role, source: 'chat', text })

test('the latest exchange is kept whole, older messages while the budget lasts, the next cut to fit', () => {
  const big = 'b'.repeat(900)
  const history = [m('user', 'old one'), m('assistant', 'a'.repeat(500)), m('event', 'noise'), m('user', 'question'), m('assistant', big), m('error', 'x'), m('assistant', 'and more')]
  const { kept, left } = recentMessages(history, 1200)
  // question, big and "and more" are the latest exchange: whole although together near the budget.
  assert.deepEqual(kept.map((k) => k.m.text.slice(0, 8)), ['aaaaaaaa', 'question', 'bbbbbbbb', 'and more'])
  assert.equal(kept[2]!.text, big)
  // 1200 - (8 + 900 + 8) = 284 left: the older answer is cut to that, keeping its start.
  assert.match(kept[0]!.text, /^a{284}… \[216 more characters cut\]$/)
  assert.equal(left, 1)
  // A latest message bigger than the whole budget is still there, cut only at the budget.
  const huge = recentMessages([m('user', 'q'), m('assistant', 'z'.repeat(5000))], 1000).kept
  assert.equal(huge[1]!.text.length > 1000, true)
  assert.ok(huge[1]!.text.startsWith('z'.repeat(1000)))
})

test('the new session is told plainly these are its own messages, then the handoff note and open items', () => {
  const t = carryOverText({
    history: [m('user', 'Which port?'), m('assistant', '**TL;DR:** 8797.')],
    handoff: { path: '~/.claude/handoffs/assistant.md', text: 'Notes.\n', at: '2026-12-14T14:00:00Z' },
    openItems: ['job #1 running: Tunnel'],
  })
  assert.equal(t, [
    '(From Limeade: this is a new session of the same conversation. So nothing is lost, here are the most recent messages of it, copied word for word from Limeade\'s record of this chat, oldest first. "You" are your own replies, exactly as you sent them; "User" is the user; "Said in this chat by" the router or a worker are replies he was shown here that you didn\'t write, and count as what this chat told him. Carry on from them as if you had just said them: when the user refers to what you told them, it is here.)',
    '--- User · 2026-12-14 15:04 UTC ---\nWhich port?',
    '--- You · 2026-12-14 15:04 UTC ---\n**TL;DR:** 8797.',
    '(End of the recent messages.)',
    '(The handoff note you wrote (~/.claude/handoffs/assistant.md, written 2026-12-14 14:00 UTC); where it and the messages above disagree, the messages are newer:)\nNotes.\n(End of the handoff note.)',
    "(Open items, from Limeade's records:)\n- job #1 running: Tunnel",
    '(The new message:)',
  ].join('\n\n') + '\n\n')
  // Another runtime's replies are named as its, and older messages left out are counted.
  const other = carryOverText({ history: [m('user', 'a'), m('assistant', 'b'.repeat(300)), m('user', 'c'), m('assistant', 'd')], from: 'Codex', budget: 100 })
  assert.match(other, /^\(From Limeade: this conversation was with Codex until now; you're taking over\./)
  assert.match(other, /\(2 earlier messages not shown; the whole thread is in Limeade\.\)/)
  assert.match(other, /--- Codex · [^\n]+ ---\nd\n/)
  // Nothing said yet and no note: nothing to carry.
  assert.equal(carryOverText({ history: [m('event', 'New conversation started')] }), '')
})

test('open items: jobs not done, then live workers', () => {
  const tasks = [
    { id: '1', state: 'done', session: '-', title: 'Old', note: '-', updated: '' },
    { id: '2', state: 'waiting', session: 'dark', title: 'Dark theme', note: 'asks which colour', updated: '' },
  ]
  assert.deepEqual(openItemLines(tasks, [{ id: 'dark', title: 'Dark theme', state: 'needs', now: 'Which accent colour?' }]), [
    'job #2 waiting: Dark theme (worker dark), asks which colour',
    'worker Dark theme (dark, needs): Which accent colour?',
  ])
})

// Reported 2026-12-15: overnight, replies to monitor and worker events piled up after the last thing he said,
// and a fresh session in the morning was told those instead of the conversation.
test('replies to hub events never push the conversation out: they get only the room left', () => {
  const ev = (text: string): Message => ({ ...m('assistant', text), source: 'fleet' })
  const history = [
    m('user', 'Should we move the tunnel to the new box?'),
    m('assistant', 'Yes: move it Saturday, keep the old one as a fallback.'),
    m('user', 'ok, and the DNS?'),
    m('assistant', 'Point the domain at the new tunnel id after the move.'),
    ...Array.from({ length: 40 }, (_, i) => ev(`Monitor run ${i} stopped: it ran for more than 30 min, so it was stopped. ${'x'.repeat(300)}`)),
    { ...m('event', 'monitor-x · stopped without reporting'), source: 'fleet' as const },
  ]
  const { kept, left } = recentMessages(history, 1000)
  const texts = kept.map((k) => k.text)
  // The whole conversation is there, though 40 event replies came after it.
  for (const said of history.slice(0, 4)) assert.ok(texts.includes(said.text), said.text)
  // The room left goes to the newest event replies, and the rest are counted as not shown.
  assert.ok(texts.some((t) => t.startsWith('Monitor run 39')))
  assert.ok(!texts.some((t) => t.startsWith('Monitor run 0 ')))
  assert.equal(left, history.length - 1 - kept.length)
  assert.ok(texts.join('').length <= 1000)
  // Oldest first, and event replies are labelled as such.
  assert.equal(kept[0]!.text, history[0]!.text)
  const text = carryOverText({ history, budget: 1000 })
  assert.match(text, /--- You, to a hub event · [^\n]+ ---\nMonitor run 39/)
  assert.match(text, /--- User · [^\n]+ ---\nok, and the DNS\?\n\n--- You · [^\n]+ ---\nPoint the domain/)
})
