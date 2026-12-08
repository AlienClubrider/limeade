import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isWebFile } from '../src/adapters/web-files.ts'
const req = createRequire(import.meta.url)
const v = req('../public/playground-assistant-view.js')
const stepLine = req('../public/step-line.js')

test('assistant panel: token sizes read like the mock-ups', () => {
  assert.equal(v.tokens(1800), '1.8K')
  assert.equal(v.tokens(600), '0.6K')
  assert.equal(v.tokens(4000), '4.0K')
  assert.equal(v.tokens(62000), '62K')
  assert.equal(v.tokens(40), '40')
  assert.equal(v.tokens(undefined), '0')
})

test('assistant panel: a skill file it wrote shows its path; labels win; commands run in mono', () => {
  assert.deepEqual(v.stepRow({ tool: 'Write', text: '/tmp/pg/helper-1/skills/commit-style/SKILL.md' }, true, stepLine),
    { kind: 'edit', text: 'Wrote', code: 'skills/commit-style/SKILL.md' })
  assert.deepEqual(v.stepRow({ tool: 'Edit', text: 'skills/x/SKILL.md' }, false, stepLine), { kind: 'edit', text: 'Editing', code: 'skills/x/SKILL.md' })
  assert.deepEqual(v.stepRow({ tool: 'Bash', text: 'git log -30', label: 'Read the last 30 commits', kind: 'command' }, true, stepLine),
    { kind: 'cmd', text: 'Read the last 30 commits' })
  assert.deepEqual(v.stepRow({ tool: 'Bash', text: 'git log -30' }, true, stepLine), { kind: 'cmd', text: 'Ran', code: 'git log -30' })
  assert.deepEqual(v.stepRow({ tool: 'Read', text: '/a/b/notes.md' }, true, stepLine), { kind: 'read', text: 'Read notes.md' })
})

test('assistant panel: the card says on/off from the test, "Saved" with no test', () => {
  const msg = { skills: [{ id: 'commit-style', tokens: 1800, created: true, onInTest: true }] }
  assert.deepEqual(v.cardRows(msg, null), [{ id: 'commit-style', tokens: '1.8K', created: true, state: 'saved' }])
  assert.equal(v.cardRows(msg, { skills: [] })[0].state, 'on') // not in the list yet: the message's note
  assert.equal(v.cardRows(msg, { skills: [{ id: 'commit-style', on: false }] })[0].state, 'off') // switched off since
  assert.deepEqual(v.cardRows({}, null), [])
  assert.equal(v.cardLabel('on'), 'On in your test')
  assert.equal(v.cardLabel('off'), 'Turn on in your test')
})

test('assistant panel: the editor subtitle names its size and whether it is on in this test', () => {
  const sk = { id: 'commit-style', tokens: 1800, editable: true }
  assert.equal(v.skillSubtitle(sk, { skills: [{ id: 'commit-style', on: true }] }), 'Skill · 1.8K in context · on in this test')
  assert.equal(v.skillSubtitle(sk, { skills: [{ id: 'commit-style', on: false }] }), 'Skill · 1.8K in context · off in this test')
  assert.equal(v.skillSubtitle({ ...sk, editable: false }, null), 'Skill · 1.8K in context · from a plugin, read only')
})

test('assistant panel: a SKILL.md needs a front block with name and description', () => {
  assert.equal(v.checkSkill('---\nname: a\ndescription: b\n---\n\nBody'), null)
  assert.match(v.checkSkill('no block'), /--- block/)
  assert.match(v.checkSkill('---\ndescription: b\n---\n'), /name/)
  assert.match(v.checkSkill('---\nname: a\n---\n'), /description/)
})

test('assistant panel: only helper events for this test are its own', () => {
  assert.equal(v.isMine({ helper: 'h1', test: 'pg_1', kind: 'delta' }, 'pg_1'), true)
  assert.equal(v.isMine({ helper: 'h1', test: 'pg_2', kind: 'delta' }, 'pg_1'), false)
  assert.equal(v.isMine({ test: 'pg_1', kind: 'delta' }, 'pg_1'), false) // the test's own chat
  assert.equal(v.isMine({ helper: 'h1', test: null, kind: 'busy' }, null), true)
  assert.equal(v.isMine({ helper: 'h1', kind: 'busy' }, undefined), true)
})

test('assistant panel: a reply streams in, then the finished message replaces the live one', () => {
  let t = v.fromHub({ id: 'h1', messages: [{ id: 'u1', role: 'user', text: 'Make a skill' }], running: false })
  t = v.applyEvent(t, { helper: 'h1', kind: 'busy', running: true })
  t = v.applyEvent(t, { helper: 'h1', kind: 'step', replyId: 'r1', step: { tool: 'Bash', text: 'git log' } })
  t = v.applyEvent(t, { helper: 'h1', kind: 'delta', replyId: 'r1', text: 'Made' })
  assert.equal(t.running, true)
  assert.deepEqual(t.live, { replyId: 'r1', text: 'Made', steps: [{ tool: 'Bash', text: 'git log' }] })
  t = v.applyEvent(t, { helper: 'h1', kind: 'message', message: { id: 'r1', role: 'assistant', text: 'Made it', skills: [] } })
  assert.equal(t.live, null)
  assert.equal(t.messages.length, 2)
  t = v.applyEvent(t, { helper: 'h1', kind: 'message', message: { id: 'r1', role: 'assistant', text: 'Made it.' } })
  assert.equal(t.messages.length, 2) // an update replaces, never doubles
  assert.equal(t.messages[1].text, 'Made it.')
  t = v.applyEvent(t, { helper: 'h1', kind: 'busy', running: false })
  assert.equal(t.running, false)
})

test('assistant panel: the first event names a thread the hub had not made yet', () => {
  const t = v.applyEvent(v.emptyThread(), { helper: 'h9', kind: 'busy', running: true })
  assert.equal(t.id, 'h9')
})

test('assistant panel: its scripts are served, load before app.js and pass the web lint', () => {
  assert.ok(isWebFile('/playground-assistant.js'))
  assert.ok(isWebFile('/playground-assistant-view.js'))
  assert.ok(isWebFile('/playground-assistant.0123456789.js'))
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const at = (s: string) => html.indexOf(`src="/${s}"`)
  assert.ok(at('playground-assistant-view.js') > 0 && at('playground-assistant-view.js') < at('playground-assistant.js'))
  assert.ok(at('playground-assistant.js') < html.indexOf('src="/app.js'))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.scripts['lint:web'], /public\/playground-assistant\.js/)
  assert.match(pkg.scripts['lint:web'], /public\/playground-assistant-view\.js/)
})

test('assistant panel: no sparkle icon anywhere in it', () => {
  const src = readFileSync(new URL('../public/playground-assistant.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /sparkle|✨/i)
})

test('assistant panel: the phone Back asks the panel first, right after the file viewer', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  const viewer = app.indexOf('if (viewerNav.popped()) return')
  const mine = app.indexOf('if (window.playgroundAssistant?.popped()) return')
  assert.ok(viewer > 0 && mine > viewer && mine - viewer < 200)
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.ok(html.indexOf('src="/file-view.js"') < html.indexOf('src="/playground-assistant.js"')) // it reuses fileView.viewerNav
})
