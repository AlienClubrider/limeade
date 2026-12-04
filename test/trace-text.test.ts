import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cutText, parseTextRef } from '../src/domain/trace-text.ts'

test('reads each kind of text pointer', () => {
  assert.deepEqual(parseTextRef('{"kind":"message","chat":"assistant","id":"m1"}'), { kind: 'message', chat: 'assistant', id: 'm1' })
  assert.deepEqual(parseTextRef('{"kind":"step","chat":"c1","id":"m2","index":3}'), { kind: 'step', chat: 'c1', id: 'm2', index: 3 })
  assert.deepEqual(parseTextRef('{"kind":"file","path":"~/briefs/a.md"}'), { kind: 'file', path: '~/briefs/a.md' })
})

test('refuses anything that is not a text pointer', () => {
  for (const bad of [null, '', 'nope', '[]', '{"kind":"message","chat":"a"}', '{"kind":"step","chat":"a","id":"b","index":-1}',
    '{"kind":"step","chat":"a","id":"b","index":1.5}', '{"kind":"file","path":""}', '{"kind":"file","path":"a\\u0000b"}', '{"kind":"other"}']) {
    assert.equal(parseTextRef(bad), null, String(bad))
  }
})

test('cuts long text and says so', () => {
  assert.deepEqual(cutText('abc', 5), { text: 'abc', truncated: false })
  assert.deepEqual(cutText('abcdef', 5), { text: 'abcde', truncated: true })
})
