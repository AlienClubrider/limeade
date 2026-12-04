import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { stepFor } from '../src/domain/chat.ts'
const stepLine = createRequire(import.meta.url)('../public/step-line.js')

// Fake keys, built up so secret scanners don't take the test for a leak.
const fakePat = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789'
const fakeBearer = 'Bea' + 'rer abc.def-123456789'
const bash = (command: string) => stepFor('Bash', { command, description: 'Does a thing' })

test('step line: a command shows as it ran, not as "Running a command"', () => {
  assert.deepEqual(stepLine.line(bash('git status --short'), true), { kind: 'cmd', text: 'git status --short', mono: true })
  // The same for every engine: Claude Code, Codex and added ACP agents all name a shell call Bash.
  assert.equal(stepLine.line(stepFor('Bash', { command: 'npm  test\n' }), false).text, 'npm test')
})

test('step line: other tools by their name and target, past tense once done', () => {
  assert.equal(stepLine.line(stepFor('Read', { file_path: '/work/notes/brief.md' }), true).text, 'Read brief.md')
  assert.equal(stepLine.line(stepFor('Read', { file_path: '/work/notes/brief.md' }), false).text, 'Reading brief.md')
  assert.equal(stepLine.line(stepFor('Edit', { file_path: '/a/app.js' }), true).text, 'Edited app.js')
  assert.equal(stepLine.line(stepFor('Grep', { pattern: 'supportsTools' }), true).text, 'Searched for supportsTools')
  assert.equal(stepLine.line(stepFor('WebFetch', { url: 'https://example.com/a?b=1' }), true).text, 'Read example.com')
  assert.equal(stepLine.line(stepFor('mcp__github__list_issues', {}), true).text, 'Used github list issues')
  assert.equal(stepLine.line(stepFor('TodoWrite', {}), false).text, 'Planning')
  // A row taps open to the whole path.
  assert.equal(stepLine.line(stepFor('Read', { file_path: '/work/notes/brief.md' }), true).full, '/work/notes/brief.md')
})

test('step line: starting or stopping a worker reads as that, with the full command behind it', () => {
  const start = stepLine.line(bash('~/bin/agent-session developer "Limeade #25 local context" ~/dev/x brief.md'), true)
  assert.equal(start.kind, 'worker')
  assert.equal(start.text, 'Started worker Limeade #25 local context')
  assert.match(start.full, /^~\/bin\/agent-session developer/)
  assert.equal(stepLine.line(bash('fleet start writer "Launch post" --dir x'), false).text, 'Starting worker Launch post')
  assert.equal(stepLine.line(bash('~/bin/agent-session-forget cc-123'), true).text, 'Stopped a worker')
})

test('step line: a step with no command or tool keeps its label (monitor logs)', () => {
  assert.deepEqual(stepLine.line({ tool: '', text: '', label: 'Editing day.md' }, true), { kind: 'other', text: 'Editing day.md', full: '' })
})

test('step line: secrets in a command are masked, ordinary paths and words are not', () => {
  const m = stepLine.maskSecrets
  assert.equal(m(`GH_TOKEN=${fakePat} gh api repos/a/b/issues/25/comments`), 'GH_TOKEN=••• gh api repos/a/b/issues/25/comments')
  assert.equal(m(`curl -H "Authorization: ${fakeBearer}"`), 'curl -H "Authorization: Bearer •••"')
  assert.equal(m('mysql --pass' + 'word=hunter22 -u root'), 'mysql --password=••• -u root')
  assert.equal(m("export API_KEY='s3cr3t value'"), 'export API_KEY=•••')
  assert.equal(m('git clone https://me:' + 'pa55word@example.com/r.git'), 'git clone https://me:•••@example.com/r.git')
  assert.equal(m('curl "https://x.test/hook?token=abc123&x=1"'), 'curl "https://x.test/hook?token=•••&x=1"')
  assert.equal(m('echo ' + 'sk-ant-' + 'api03-AbCdEfGhIjKlMnOp'), 'echo •••')
  assert.equal(m(`use ${'9f86d081884c7d65'.repeat(4)} now`), 'use ••• now')
  const plain = 'sed -n 1,80p ~/dev/agent-hub/src/adapters/codex-context-overflow-handling.ts | grep -rn chatOnly'
  assert.equal(m(plain), plain)
  assert.equal(m('git log --format="%ae %ce" -n 3'), 'git log --format="%ae %ce" -n 3')
})

test('step line: the sheet subtitle counts steps by kind', () => {
  const steps = [bash('ls'), bash('pwd'), stepFor('Read', { file_path: '/a/b.md' }), stepFor('Edit', { file_path: '/a/c.md' }), bash('fleet start dev "X"')]
  assert.equal(stepLine.counts(steps), '2 commands · 1 worker · 1 edit · 1 read')
  assert.equal(stepLine.counts([bash('ls')]), '1 command')
})

test('step line: the collapsed row keeps about 15 characters of a command, 24 of anything else', () => {
  const s = (step: ReturnType<typeof bash>) => stepLine.short(stepLine.line(step, true))
  assert.equal(s(bash('which codex; codex --version 2>&1 | head -3')), 'which codex; c…')
  assert.equal(s(bash('git status')), 'git status')
  assert.equal(s(stepFor('Read', { file_path: '/work/notes/a-very-long-brief-name.md' })), 'Read a-very-long-brief-…')
  // Masked first, then cut: no piece of the key shows.
  assert.equal(s(bash(`GH_TOKEN=${fakePat} gh api x`)), 'GH_TOKEN=••• g…')
})
