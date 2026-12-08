import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isWebFile } from '../src/adapters/web-files.ts'
const pg = createRequire(import.meta.url)('../public/playground.js')
const read = (f: string) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8')

const options = {
  agents: [
    { id: 'developer', name: 'developer', description: 'Builds features', skills: ['ponytail', 'frontend-design'], mcps: ['github'], instructionsTokens: 2100 },
    { id: 'writer', name: 'writer', description: 'Writes posts', skills: [], mcps: [], instructionsTokens: 900 },
  ],
  engines: [
    { id: 'claude', label: 'Claude Code', maker: 'Anthropic', ready: true, problem: null, models: [{ id: 'claude:opus', label: 'Opus 5.5', window: 200000 }, { id: 'claude:sonnet', label: 'Sonnet 5', window: 200000 }] },
    { id: 'codex', label: 'Codex', maker: 'OpenAI', ready: true, problem: null, models: [{ id: 'codex:gpt-5.5', label: 'GPT-5.5', window: 400000 }] },
    { id: 'gemini', label: 'Gemini CLI', maker: 'Google', ready: true, problem: null, switches: false, models: [] },
  ],
  efforts: ['low', 'medium', 'high'],
  skills: [
    { id: 'commit-style', name: 'commit-style', description: 'Commits', tokens: 1800, listTokens: 40 },
    { id: 'ponytail', name: 'ponytail', description: 'Lazy', tokens: 4000, listTokens: 60 },
    { id: 'frontend-design', name: 'frontend-design', description: 'Design', tokens: 6800, listTokens: 50 },
  ],
  mcps: [
    { id: 'github', name: 'GitHub', description: 'Repos', tokens: 9600 },
    { id: 'obsidian', name: 'Obsidian', description: 'notes vault', tokens: 3400 },
  ],
  baseTokens: { claude: 14500, codex: 9000 },
  defaults: { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high' },
}

test('playground: token sizes as the rows, legend and header show them', () => {
  assert.equal(pg.k(9600), '9.6K')
  assert.equal(pg.k(4000), '4.0K')
  assert.equal(pg.k(400), '0.4K')
  assert.equal(pg.k(200000), '200K')
  assert.equal(pg.k(undefined), '0.0K')
  assert.equal(pg.kWhole(62000), '62K')
  assert.equal(pg.kWhole(61600), '62K')
})

test('playground: the context bar says how full it is, part by part, and hides "This chat" until there is one', () => {
  const bar = pg.contextBar({ window: 200000, used: 62000, percent: 31, parts: { always: 16600, mcps: 9600, skills: 12600, chat: 23200 }, measured: true })
  assert.equal(bar.title, 'Context 31% full')
  assert.equal(bar.amount, '62K of 200K')
  assert.deepEqual(bar.parts.map((p: any) => p.text), ['Always there 16.6K', 'MCPs 9.6K', 'Skills 12.6K', 'This chat 23.2K'])
  assert.equal(bar.parts[0].width, 8.3)
  assert.equal(bar.estimate, false)
  const fresh = pg.contextBar({ window: 200000, parts: { always: 1000, mcps: 0, skills: 0, chat: 0 }, measured: false })
  assert.equal(fresh.percent, 1)
  assert.deepEqual(fresh.parts.map((p: any) => p.key), ['always', 'mcps', 'skills'])
  assert.equal(fresh.estimate, true)
})

test('playground: a blank test turns on what the agent brings, and the toggles flip only this test', () => {
  const t = pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {} })
  // on rows first, then the rest, each keeping the server's order
  assert.deepEqual(t.skills.map((i: any) => [i.id, i.on, i.from]), [['ponytail', true, 'agent'], ['frontend-design', true, 'agent'], ['commit-style', false, null]])
  assert.deepEqual(t.mcps.map((i: any) => [i.id, i.on, i.from]), [['github', true, 'agent'], ['obsidian', false, null]])
  // estimate: engine base + agent instructions; MCPs whole; skills only their name + description until used
  assert.deepEqual(t.context.parts, { always: 16600, mcps: 9600, skills: 110, chat: 0 })
  assert.equal(t.context.window, 200000)
  assert.equal(t.context.measured, false)

  const flipped = pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', skills: { 'commit-style': true, ponytail: false }, mcps: {} })
  const by = Object.fromEntries(flipped.skills.map((i: any) => [i.id, i]))
  assert.equal(by['commit-style'].from, 'test')
  assert.equal(by.ponytail.on, false)
  assert.equal(by.ponytail.from, 'test')
  assert.equal(pg.fromAgent(by.ponytail), false)
  assert.equal(pg.fromAgent(by['frontend-design']), true)
  assert.equal(pg.sectionCount(flipped.skills), '2 on · 8.6K')
})

test('playground: a row\'s small line, and which rows show folded', () => {
  assert.equal(pg.itemNote({ on: true, usedInChat: true, from: 'agent' }), 'used in this chat')
  assert.equal(pg.itemNote({ on: true, from: 'agent' }), 'not used yet')
  assert.equal(pg.itemNote({ on: true, from: 'test' }), '')
  assert.equal(pg.itemNote({ on: false, description: 'notes vault' }), 'notes vault')
  const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => ({ id, on: i === 5 }))
  const folded = pg.visibleItems(items, false)
  assert.deepEqual(folded.rows.map((i: any) => i.id), ['a', 'b', 'c', 'd', 'f'])
  assert.equal(folded.hidden, 2)
  assert.equal(pg.visibleItems(items, true).rows.length, 7)
  assert.equal(pg.visibleItems(items.slice(0, 4), false).hidden, 0)
})

test('playground: header line, phone strip, composer chip and hint', () => {
  const t = { agent: 'developer', engine: 'claude', model: 'claude:opus', folder: { source: '~/dev/agent-hub', label: 'a scratch copy of agent-hub' },
    skills: [{ on: true }, { on: true }, { on: true }, { on: false }], mcps: [{ on: true }, { on: false }] }
  assert.equal(pg.testLine(options, t, false), 'developer · Claude Code · Opus 5.5 · a scratch copy of agent-hub')
  assert.equal(pg.testLine(options, t, true), 'developer · Claude Code · Opus 5.5')
  assert.equal(pg.testLine(options, null), 'Nothing sent yet')
  assert.equal(pg.setupLine(t), 'developer · 3 skills · 1 MCP')
  assert.equal(pg.setupLine({ agent: 'writer', skills: [{ on: true }], mcps: [] }), 'writer · 1 skill · 0 MCPs')
  assert.equal(pg.comboLabel(options, 'claude', 'claude:opus'), 'Claude Code · Opus 5.5')
  assert.equal(pg.composerHint(options, null, { engine: 'claude', model: 'claude:sonnet' }), 'Message Sonnet 5...')
})

test('playground: a new engine keeps the model if it has it, else starts on its first; some engines bring their own setup', () => {
  assert.equal(pg.modelFor(options, 'codex', 'claude:opus'), 'codex:gpt-5.5')
  assert.equal(pg.modelFor(options, 'claude', 'claude:sonnet'), 'claude:sonnet')
  assert.equal(pg.modelFor(options, 'gemini', 'claude:opus'), 'claude:opus')
  assert.equal(pg.switchable(options, 'claude'), true)
  assert.equal(pg.switchable(options, 'gemini'), false)
})

test('playground: step lines and the line under a reply', () => {
  assert.deepEqual(pg.stepView({ tool: 'Skill', text: 'commit-style', kind: 'skill', contextAdded: 1800 }),
    { icon: 'skill', verb: 'Used skill', target: 'commit-style', mono: false, added: '+1.8K' })
  assert.deepEqual(pg.stepView({ tool: 'Bash', text: 'git diff --staged', kind: 'command', contextAdded: 3400 }),
    { icon: 'term', verb: 'Ran', target: 'git diff --staged', mono: true, added: '+3.4K' })
  assert.equal(pg.stepView({ tool: 'Read', label: 'Read the last 30 commits', kind: 'file' }).target, 'Read the last 30 commits')
  assert.equal(pg.stepView({ tool: 'Read', kind: 'file' }).added, '')
  assert.equal(pg.turnFoot({ contextAdded: 6200, durationMs: 7000 }), '+6.2K context · 7s')
  assert.equal(pg.turnFoot({ durationMs: 95000 }), '1m 35s')
  assert.equal(pg.turnFoot({}), '')
})

test('playground: stream events change only the open test, never on the Assistant panel\'s', () => {
  const state: any = { test: { id: 'pg_1', title: 'New chat', messages: [], running: false, skills: [], mcps: [], context: {} }, live: null }
  assert.equal(pg.applyEvent(state, { test: 'pg_2', kind: 'busy', running: true }), 'none')
  assert.equal(pg.applyEvent(state, { helper: 'h1', test: 'pg_1', kind: 'delta', replyId: 'r', text: 'x' }), 'none')
  assert.equal(pg.applyEvent({ test: null }, { test: 'pg_1', kind: 'busy', running: true }), 'none')

  assert.equal(pg.applyEvent(state, { test: 'pg_1', kind: 'busy', running: true }), 'chat')
  assert.equal(state.test.running, true)
  pg.applyEvent(state, { test: 'pg_1', kind: 'step', replyId: 'r1', step: { kind: 'command', text: 'ls' } })
  assert.equal(pg.applyEvent(state, { test: 'pg_1', kind: 'delta', replyId: 'r1', text: 'Here' }), 'live')
  assert.deepEqual(state.live, { replyId: 'r1', text: 'Here', steps: [{ kind: 'command', text: 'ls' }] })

  pg.applyEvent(state, { test: 'pg_1', kind: 'message', message: { id: 'r1', role: 'assistant', text: 'Here it is' } })
  assert.equal(state.live, null)
  assert.equal(state.test.messages.length, 1)
  pg.applyEvent(state, { test: 'pg_1', kind: 'message', message: { id: 'r1', role: 'assistant', text: 'Here it is', contextAdded: 6200 } })
  assert.equal(state.test.messages.length, 1) // an updated message replaces itself
  assert.equal(state.test.messages[0].contextAdded, 6200)

  assert.equal(pg.applyEvent(state, { test: 'pg_1', kind: 'context', context: { used: 5 }, skills: [{ id: 'a' }] }), 'setup')
  assert.deepEqual(state.test.context, { used: 5 })
  assert.deepEqual(state.test.skills, [{ id: 'a' }])
  assert.equal(pg.applyEvent(state, { test: 'pg_1', kind: 'test', summary: { id: 'pg_1', title: 'Commit message test', model: 'claude:sonnet' } }), 'all')
  assert.equal(state.test.title, 'Commit message test')
  assert.equal(state.test.model, 'claude:sonnet')
  pg.applyEvent(state, { test: 'pg_1', kind: 'busy', running: false })
  assert.equal(state.live, null)
})

test('playground page: served, loaded before app.js, in the Chat slot of the nav, events forwarded', () => {
  for (const f of ['/playground.js', '/playground-page.js', '/playground.0123456789.js', '/playground-page.0123456789.js']) assert.ok(isWebFile(f), f)
  const html = read('index.html')
  assert.ok(html.indexOf('/playground-page.js') < html.indexOf('/app.js'))
  assert.match(html, /data-tab="playground"/)
  assert.doesNotMatch(html, /data-tab="chat"/)
  assert.ok(html.indexOf('data-tab="monitors"') < html.indexOf('data-tab="playground"'))
  assert.match(html, /id="view-playground"/)
  const app = read('app.js')
  assert.match(app, /'experiment', 'playground'\]/)
  assert.match(app, /new CustomEvent\('playground', \{ detail: d \}\)/)
  // the Assistant panel's column is a clean slot, and every skill pencil goes to its editor
  const page = read('playground-page.js')
  assert.match(page, /id: 'pg-assistant-slot'/)
  assert.match(page, /pa\.openSkill\(id\)/)
  // no sparkle icon anywhere on the page
  assert.doesNotMatch(page, /sparkle|✨/i)
})

test('folder picker words: the card, the label under the title, the draft test and the search', () => {
  assert.equal(pg.folderLabel('~/dev/agent-hub/'), 'a scratch copy of agent-hub')
  assert.equal(pg.folderLabel(null), 'an empty scratch folder')
  assert.equal(pg.folderName({ source: '~/dev/rulebuddy', label: 'x' }), 'rulebuddy')
  assert.equal(pg.folderName({ source: null }), 'Empty scratch repo')
  const draft = pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {}, folder: '~/dev/app' })
  assert.deepEqual(draft.folder, { source: '~/dev/app', label: 'a scratch copy of app' })
  assert.deepEqual(pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {} }).folder, { source: null, label: 'an empty scratch folder' })
  const roots = [
    { root: '~/dev', folders: [{ path: '~/dev/agent-hub', name: 'agent-hub', git: true }, { path: '~/dev/rulebuddy', name: 'rulebuddy', git: true }] },
    { root: '~/personal', folders: [{ path: '~/personal/books', name: 'books', git: false }] },
  ]
  assert.deepEqual(pg.matchFolders(roots, ''), roots)
  assert.deepEqual(pg.matchFolders(roots, 'RULE').map((r: any) => r.folders.map((f: any) => f.name)), [['rulebuddy']])
  assert.deepEqual(pg.matchFolders(roots, 'personal'), [roots[1]])
  assert.deepEqual(pg.matchFolders(roots, 'nothing-here'), [])
})

test('the page sends the picked folder, and a test changes folder through the hub', () => {
  const page = read('playground-page.js')
  assert.match(page, /\/playground\/folders/)
  assert.match(page, /folder \? \{ folder \} : \{\}/)
  assert.match(page, /replace\(\{ folder: path \}/)
})
