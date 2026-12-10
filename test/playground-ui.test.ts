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
  assert.deepEqual([pg.kWhole(1_000_000), pg.kWhole(1_048_576)], ['1M', '1.05M'])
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
  // A window nobody has reported: tokens, never a guessed percent.
  const unknown = pg.contextBar({ window: null, used: 13_000, percent: null, parts: { always: 13_000, mcps: 0, skills: 0, chat: 0 }, measured: true })
  assert.deepEqual([unknown.title, unknown.short, unknown.amount, unknown.parts[0].width], ['Context 13K', '13K', 'window unknown', 0])
})

test('playground: every row sent, grouped as the bar, with how each is known; the window line says where it came from', () => {
  const context = {
    window: 1_048_576, windowBasis: "from Gemini CLI's agent definition", used: 13_100,
    rows: [
      { id: 'engine', group: 'always', label: 'Gemini CLI system prompt and tools', tokens: 13_000, how: 'measured', basis: 'measured 2026-12-09' },
      { id: 'role', group: 'always', label: 'developer instructions', tokens: 0, how: 'not-sent', basis: "Gemini CLI doesn't get it" },
      { id: 'note', group: 'always', label: 'Playground note', tokens: 100, how: 'estimate', basis: 'by length' },
      { id: 'turn:1', group: 'chat', label: 'Turn 1', tokens: 30, how: 'measured', basis: 'growth' },
      { id: 'rest', group: 'rest', label: 'Not itemised', tokens: -1200, how: 'rest', basis: 'the rest' },
      { id: 'x', group: 'chat', label: 'Tool calls', tokens: null, how: 'unknown', basis: 'per turn' },
    ],
  }
  const g = pg.contextRows(context)
  // Not itemised is its own section after This chat, which sums only its turns.
  assert.deepEqual(g.map((x: any) => [x.key, x.label, x.total]), [['always', 'Always there', '13.1K'], ['chat', 'This chat', '0.0K'], ['rest', 'Not itemised', '−1.2K']])
  assert.deepEqual(g[0].rows.map((r: any) => [r.tokens, r.how]), [['13.0K', 'measured'], ['0.0K', 'not sent'], ['0.1K', 'estimate']])
  assert.deepEqual(g[1].rows.map((r: any) => [r.tokens, r.how]), [['0.0K', 'measured'], ['—', 'not known']])
  assert.deepEqual(g[2].rows.map((r: any) => [r.label, r.tokens, r.basis]), [['Not itemised', '−1.2K', 'the rest']])
  assert.equal(pg.windowLine(context), "Window 1.05M: from Gemini CLI's agent definition")
  assert.match(pg.windowLine({ window: null, windowBasis: 'not said yet' }), /^Window not known: not said yet/)
})

test('playground: a blank test turns on what the agent brings, and the toggles flip only this test', () => {
  const t = pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {} })
  // on rows first, then the rest, each keeping the server's order
  assert.deepEqual(t.skills.map((i: any) => [i.id, i.on, i.from]), [['ponytail', true, 'agent'], ['frontend-design', true, 'agent'], ['commit-style', false, null]])
  assert.deepEqual(t.mcps.map((i: any) => [i.id, i.on, i.from]), [['github', true, 'agent'], ['obsidian', false, null]])
  // No guessed numbers before the hub has measured this pick: the context says it's being measured.
  assert.deepEqual(t.context.parts, { always: 0, mcps: 0, skills: 0, chat: 0, rest: 0 })
  assert.equal(t.context.pending, true)
  assert.equal(pg.contextBar(t.context).pending, true)
  // The hub's preview for exactly this pick is what shows; a preview for another pick isn't used.
  const pick = { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {} }
  const data = { skills: [], mcps: [], context: { window: 1_000_000, used: 14_000, parts: { always: 14_000, mcps: 0, skills: 0, chat: 0 }, measured: true, rows: [] } }
  assert.equal(pg.draftTest(options, pick, { key: pg.previewKey(pick), data }).context.used, 14_000)
  assert.equal(pg.draftTest(options, { ...pick, mcps: { github: false } }, { key: pg.previewKey(pick), data }).context.pending, true)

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
  const t = { agent: 'developer', engine: 'claude', model: 'claude:opus',
    skills: [{ on: true }, { on: true }, { on: true }, { on: false }], mcps: [{ on: true }, { on: false }] }
  assert.equal(pg.testLine(options, t), 'developer · Claude Code · Opus 5.5')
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
  assert.equal(pg.turnFoot({ contextAdded: 6200, costUsd: 0.0412, durationMs: 7000 }), '+6.2K context · $0.04 · 7s')
  assert.equal(pg.turnFoot({ costUsd: null, durationMs: 7000 }), '— · 7s')
  assert.equal(pg.turnFoot({ costUsd: 0, durationMs: 7000 }), '$0 · 7s')
  assert.deepEqual([pg.money(0.0042), pg.money(0.0003), pg.money(12.5), pg.money(undefined)], ['$0.004', '<$0.001', '$12.50', '—'])
  const turn = (costUsd?: number | null) => ({ role: 'assistant', ...(costUsd !== undefined ? { costUsd } : {}) })
  assert.equal(pg.testCost({ messages: [{ role: 'user' }, turn()] }), null)
  assert.deepEqual(pg.testCost({ messages: [turn(0.04), { role: 'user' }, turn(0.08)] }), { text: '$0.12', partial: false })
  assert.deepEqual(pg.testCost({ messages: [turn(0.04), turn(null)] }), { text: '$0.04+', partial: true })
  assert.deepEqual(pg.testCost({ messages: [turn(null)] }), { text: '—', partial: true })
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

test('no folder picker: tests get an empty scratch folder, nothing asks the hub for folders', () => {
  const page = read('playground-page.js')
  assert.doesNotMatch(page, /\/playground\/folders|folderSheet|folder:/)
  assert.equal('folder' in pg.draftTest(options, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high', skills: {}, mcps: {} }), false)
})

test('deleting the open test opens the newest one left, or a fresh chat when none are', () => {
  const tests = [{ id: 'pg_c' }, { id: 'pg_b' }, { id: 'pg_a' }]
  assert.equal(pg.nextAfterDelete(tests, 'pg_c'), 'pg_b')
  assert.equal(pg.nextAfterDelete(tests.slice(1), 'pg_c'), 'pg_b')
  assert.equal(pg.nextAfterDelete([{ id: 'pg_c' }], 'pg_c'), null)
  assert.equal(pg.nextAfterDelete([], 'pg_c'), null)
  assert.equal(pg.nextAfterDelete(undefined, 'pg_c'), null)
})

test('playground page: trash in the header on a computer, ⋯ › Delete on a phone, both ask first', () => {
  const page = read('playground-page.js')
  assert.match(page, /class: 'hbtn pg-wide', 'aria-label': 'Delete this test'[^\n]*onclick: deleteTest/)
  assert.match(page, /class: 'hbtn pg-narrow', 'aria-label': 'More'[^\n]*onclick: testActions/)
  assert.match(page, /P\.el\.deleteBtn\.hidden = P\.el\.moreBtn\.hidden = !t/)
  assert.match(page, /dialog\(\{\s*title: 'Delete this test\?'[^\n]*danger: true/)
  assert.match(page, /api\('DELETE', `\/playground\/tests\/\$\{encodeURIComponent\(t\.id\)\}`\)/)
  assert.match(page, /PG\.nextAfterDelete\(tests, t\.id\)/)
  assert.match(page, /function deleteTest\(\) \{\s*if \(P\.test\) askDelete\(P\.test, headerDeleted\)/)
})

test('the list of tests keeps newest first as tests are made, renamed or sent to, and drops deleted ones', () => {
  const list = [{ id: 'pg_b', title: 'B', updatedAt: '2026-12-09T10:00:00Z', preview: 'hi' }, { id: 'pg_a', title: 'A', updatedAt: '2026-12-09T09:00:00Z' }]
  assert.deepEqual(pg.listWith(list, { id: 'pg_a', title: 'A2', updatedAt: '2026-12-09T11:00:00Z' }).map((t: any) => `${t.id}:${t.title}`), ['pg_a:A2', 'pg_b:B'])
  assert.equal(pg.listWith(list, { id: 'pg_b', title: 'Renamed', updatedAt: '2026-12-09T10:00:00Z' })[0].preview, 'hi')
  assert.deepEqual(pg.listWith(list, { id: 'pg_c', title: 'New', updatedAt: '2026-12-09T12:00:00Z' }).map((t: any) => t.id), ['pg_c', 'pg_b', 'pg_a'])
  assert.deepEqual(pg.listWith(null, { id: 'pg_c', updatedAt: 'x' }).map((t: any) => t.id), ['pg_c'])
  assert.deepEqual(pg.listWithout(list, 'pg_b').map((t: any) => t.id), ['pg_a'])
  assert.deepEqual(pg.listWithout(null, 'pg_b'), [])
})

test('playground opens on a list like the Chat list: same rows, ⋯ › Rename / Delete, + for a new test', () => {
  const page = read('playground-page.js')
  const app = read('app.js')
  const css = read('styles.css')
  assert.match(page, /listing: true/)
  assert.match(page, /h\('div', \{ class: 'chat-row' \+/)
  assert.match(page, /class: 'row-more', 'aria-label': `Rename or delete/)
  assert.match(page, /'Rename'[\s\S]*askDelete\(t, listDeleted\)/)
  assert.match(page, /api\('PATCH', `\/playground\/tests\/\$\{encodeURIComponent\(t\.id\)\}`, \{ title \}\)/)
  assert.doesNotMatch(page, /disabled: true, 'aria-label': 'Past runs/)
  assert.match(page, /'aria-label': 'All tests', title: 'All tests', onclick: showList/)
  assert.match(page, /class: 'pg-icon pg-narrow', 'aria-label': 'All tests', onclick: showList/)
  assert.match(page, /window\.newPlaygroundTest = newFromList/)
  assert.match(app, /tab === 'playground'\) actions\.append\(h\('button', \{ class: 'hbtn accent', 'aria-label': 'New test'/)
  assert.match(css, /body\.on-playground:not\(\.pg-listing\) \.topbar \{ display: none \}/)
  assert.match(css, /#chats, \.pg-list \{/)
})

test('playground: an open test is a step in history, so the phone Back returns to the list, as in Chat', () => {
  const page = read('playground-page.js')
  const app = read('app.js')
  assert.match(page, /const testNav = window\.fileView\.viewerNav\(history, listShown\)/)
  assert.match(page, /function showList\(\) \{\s*if \(testNav\.open\) testNav\.close\(\)\s*else listShown\(\)/)
  assert.match(page, /async function openTest[\s\S]*?P\.listing = false\s*testNav\.opened\(\)/)
  assert.match(page, /function newFromList[\s\S]*?P\.listing = false\s*testNav\.opened\(\)/)
  assert.match(page, /window\.playgroundTestPopped = \(\) => testNav\.popped\(\)/)
  // Sheets and pages over the test close first; the test only when nothing is on top of it.
  const sheets = app.indexOf("if ($('#sheet-root').children.length) { $('#sheet-root').replaceChildren(); return }")
  const mine = app.indexOf('if (!pageStack.length && window.playgroundTestPopped?.()) return')
  const pop = app.indexOf('const top = pageStack.pop()')
  assert.ok(sheets > 0 && mine > sheets && pop > mine)
})

test('the open-test history step: Back hides the test once, the back arrow steps back over its own entry', () => {
  const fv = createRequire(import.meta.url)('../public/file-view.js')
  const states: any[] = [null]
  const hist = { get state() { return states.at(-1) }, pushState(s: any) { states.push(s) }, back() { states.pop() } }
  let listing = true
  const nav = fv.viewerNav(hist, () => { listing = true })
  listing = false; nav.opened(); nav.opened()
  assert.equal(states.length, 2) // one entry however often a test opens
  hist.back(); assert.equal(nav.popped(), true); assert.equal(listing, true) // the swipe
  assert.equal(nav.popped(), false) // a later Back is someone else's
  listing = false; nav.opened(); nav.close()
  assert.equal(listing, true); assert.equal(states.length, 1); assert.equal(nav.popped(), true) // the arrow, and its own popstate
})
