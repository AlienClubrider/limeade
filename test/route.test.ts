import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const route = createRequire(import.meta.url)('../public/route.js')

test('route: the Assistant with nothing open is a bare URL', () => {
  assert.equal(route.format({ tab: 'assistant' }), '')
  assert.equal(route.format({ tab: 'assistant', pages: [] }), '')
  assert.equal(route.format({ tab: 'assistant', pages: [['settings']] }), '#/assistant/settings')
})

test('route: a page and what is stacked over it round-trip', () => {
  const r = { tab: 'workers', tabArgs: [], pages: [['worker', 'w1'], ['trace', 'job:w1', 'checks']] }
  const hash = route.format(r)
  assert.equal(hash, '#/workers/worker:w1/trace:job%3Aw1:checks')
  assert.deepEqual(route.parse(hash), r)
})

test('route: the sidebar page carries its own state (an open Playground test)', () => {
  assert.equal(route.format({ tab: 'playground', tabArgs: ['t 1'] }), '#/playground:t%201')
  assert.deepEqual(route.parse('#/playground:t%201'), { tab: 'playground', tabArgs: ['t 1'], pages: [] })
  assert.equal(route.format({ tab: 'playground', tabArgs: [null] }), '#/playground')
})

test('route: ids with slashes and colons survive', () => {
  const r = { tab: 'skill', tabArgs: [], pages: [['tool', 'skill', 'a/b:c']] }
  assert.deepEqual(route.parse(route.format(r)), r)
})

test('route: missing arguments at the end are left off', () => {
  assert.equal(route.format({ tab: 'workers', pages: [['trace', 't1', 'timeline', null]] }), '#/workers/trace:t1:timeline')
  assert.equal(route.format({ tab: 'workers', pages: [['trace', 't1', '', 's1']] }), '#/workers/trace:t1::s1')
  assert.deepEqual(route.parse('#/workers/trace:t1::s1').pages, [['trace', 't1', '', 's1']])
})

test('route: a page without a route ends the hash', () => {
  assert.equal(route.format({ tab: 'skill', pages: [['tool', 'skill', 'x'], null, ['settings']] }), '#/skill/tool:skill:x')
})

test("route: hashes that aren't ours are ignored", () => {
  assert.equal(route.parse(''), null)
  assert.equal(route.parse('#'), null)
  assert.equal(route.parse('#/'), null)
  assert.equal(route.parse('#/Workers'), null)
  assert.equal(route.parse('#/workers/%E0%A4%A'), null)
  assert.equal(route.parse('#top'), null)
})

test('route: a notification link wins over the hash and the last page', () => {
  for (const search of ['?item=i1', '?bell', '?chat=c1', '?tab=workers']) {
    assert.equal(route.startFrom({ search, hash: '#/monitors', standalone: true, saved: '#/workers' }), null)
  }
})

test('route: a reload opens what the hash says', () => {
  assert.deepEqual(route.startFrom({ hash: '#/monitors/monitor:m1' }), { tab: 'monitors', tabArgs: [], pages: [['monitor', 'm1']] })
})

test('route: only the installed app opened bare goes back to the last page', () => {
  assert.equal(route.startFrom({ standalone: false, saved: '#/workers' }), null)
  assert.deepEqual(route.startFrom({ standalone: true, saved: '#/workers' }), { tab: 'workers', tabArgs: [], pages: [] })
  assert.equal(route.startFrom({ standalone: true, saved: '' }), null)
})

test('route: what Forward opens over what is shown', () => {
  const at = (tab: string, pages: (string[] | null)[], tabArgs: (string | null)[] = []) => ({ tab, tabArgs, pages })
  const w = ['worker', 'w1']
  const s = ['settings']
  assert.deepEqual(route.over(at('assistant', []), at('assistant', [w, s])), [w, s])
  assert.deepEqual(route.over(at('assistant', [w]), at('assistant', [w, s])), [s])
  assert.equal(route.over(at('monitors', []), at('assistant', [s])), null, 'another sidebar page')
  assert.equal(route.over(at('assistant', [s]), at('assistant', [w, s])), null, 'another page under it')
  assert.deepEqual(route.over(at('playground', [], [null]), at('playground', [s])), [s])
  assert.equal(route.over(at('playground', [], [null]), at('playground', [s], ['t1'])), null, 'another Playground test')
  assert.deepEqual(route.over(at('skill', [w, null]), at('skill', [w])), [], 'an editor on top has no route')
})
