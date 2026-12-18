// What the Assistant's chat showed the user that its session hasn't seen (src/domain/told.ts), and the
// fresh session's recent messages keeping those replies (src/domain/carry-over.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shownByOthers, toldText, untold } from '../src/domain/told.ts'
import { carryOverText } from '../src/domain/carry-over.ts'
import type { Message } from '../src/domain/chat.ts'

let n = 0
const m = (role: Message['role'], source: Message['source'], text: string, over: Partial<Message> = {}): Message =>
  ({ id: `m${++n}`, at: '2026-12-18T22:18:00.000Z', role, source, text, ...over })

test('replies shown by others: the router\'s lines and relayed worker replies, never the Assistant\'s own', () => {
  assert.equal(shownByOthers(m('assistant', 'system', 'Gargle warm salt water.', { quiet: true })), true)
  assert.equal(shownByOthers(m('assistant', 'system', '[Keystone] Take the A Line.', { job: 'w1' })), true)
  assert.equal(shownByOthers(m('assistant', 'chat', 'Yes, we are good.', { model: 'claude:opus' })), false)
  assert.equal(shownByOthers(m('assistant', 'fleet', 'Handled it.', { model: 'claude:opus' })), false)
  // The Assistant's own handoff line is system but has its model.
  assert.equal(shownByOthers(m('assistant', 'system', 'Handoff saved.', { model: 'claude:opus' })), false)
})

test('untold: what was not its input and not told yet, in order; marks win over the old last-own-reply rule', () => {
  const before = [m('user', 'chat', 'old ask'), m('assistant', 'fleet', 'Handled the stuck worker.', { model: 'x' })]
  const q = m('user', 'chat', 'What can I do for my scratchy throat')
  const a = m('assistant', 'system', 'Gargle warm salt water.', { quiet: true })
  const w = m('assistant', 'system', '[Landlord] Accept the increase?', { job: 'w1' })
  const ev = m('event', 'fleet', 'Landlord · needs decision')
  const follow = m('user', 'chat', 'Rest my voice?')
  // No marks yet (a chat from before them): only what came after its own latest reply.
  assert.deepEqual(untold([...before, q, a, ev, w, follow], new Set([follow.id])).map((x) => x.text), [q.text, a.text, w.text])
  // Its own reply landing after the router's (a turn that was running meanwhile) doesn't hide it once marked.
  const own = m('assistant', 'chat', 'Yes, good to continue.', { model: 'x' })
  const marked = [...before.map((x) => ({ ...x, told: true as const })), q, a, own, follow]
  assert.deepEqual(untold(marked, new Set([follow.id])).map((x) => x.text), [q.text, a.text])
  assert.deepEqual(untold(marked.map((x) => ({ ...x, told: true as const }))), [])
})

test('the note names who showed each reply and keeps it whole up to its cap', () => {
  const t = toldText([m('user', 'chat', 'throat?'), m('assistant', 'system', 'Gargle\nwarm salt water.'), m('assistant', 'system', '[Trip] Take the bus.', { job: 'w' })])
  assert.match(t, /^Shown to the user since your last turn/)
  assert.match(t, /\n- He: throat\?\n- Shown to him, by the router: Gargle warm salt water\.\n- Shown to him, by a worker: \[Trip\] Take the bus\.$/)
  assert.equal(toldText([]), '')
  assert.match(toldText([m('user', 'chat', 'a'), m('user', 'chat', 'b')], 1), /\(1 older not listed;.*\)\n- He: b$/s)
})

test('a fresh session\'s recent messages keep the router\'s and workers\' replies in order, marked as said in this chat', () => {
  // A long conversation fills the budget: the router's reply must not be dropped as background.
  const history = [
    m('user', 'chat', 'x'.repeat(3000)), m('assistant', 'chat', 'y'.repeat(3000), { model: 'c' }),
    m('assistant', 'fleet', 'A worker report reply.', { model: 'c' }),
    m('user', 'chat', 'What can I do for my scratchy throat'),
    m('assistant', 'system', 'Gargle warm salt water, sip warm honey-lemon tea, and rest your voice.', { quiet: true }),
    m('assistant', 'system', '[Trip] Take the A Line to Union Station.', { job: 'w1' }),
  ]
  const t = carryOverText({ history, budget: 3200 })
  const i = t.indexOf('--- User · 2026-12-18 22:18 UTC ---\nWhat can I do for my scratchy throat')
  const j = t.indexOf('--- Said in this chat by the router, not you · 2026-12-18 22:18 UTC ---\nGargle warm salt water')
  const k = t.indexOf('--- Said in this chat by a worker, not you · 2026-12-18 22:18 UTC ---\n[Trip] Take the A Line')
  assert.ok(i >= 0 && j > i && k > j, t)
})
