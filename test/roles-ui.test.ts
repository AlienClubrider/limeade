import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isWebFile } from '../src/adapters/web-files.ts'
const rv = createRequire(import.meta.url)('../public/roles.js')

const opus = { engine: 'claude', model: 'claude:opus', note: 'Hard coding', engineLabel: 'Claude Code', modelLabel: 'Opus 5.5', available: true, problem: null }
const llama = { engine: 'codex', model: 'local:llama3.1-8b', note: 'Small edits', engineLabel: 'Codex', modelLabel: 'Llama 3.1 8B', available: false, problem: 'Llama 3.1 8B is offline' }
const gpt = { engine: 'codex', model: 'codex:gpt', engineLabel: 'Codex', modelLabel: 'GPT', available: true, problem: null }
const engines = [
  { id: 'claude', label: 'Claude Code', installed: true, ready: true, models: [
    { id: 'claude:opus', label: 'Opus 5.5', hint: 'Strong all-rounder', group: 'Claude · your subscription', online: true, local: false, chatOnly: false },
    { id: 'local:llama3.1-8b', label: 'Llama 3.1 8B', hint: '', group: 'This computer', online: false, local: true, chatOnly: false },
    { id: 'local:tiny', label: 'Tiny 1B', hint: '', group: 'This computer', online: true, local: true, chatOnly: true },
  ] },
  { id: 'codex', label: 'Codex', installed: true, ready: false, models: [{ id: 'local:llama3.1-8b', label: 'Llama 3.1 8B', group: 'This computer', online: false }] },
  { id: 'gemini', label: 'Gemini CLI', installed: false, ready: false, models: [{ id: 'agent:gemini:pro', label: 'Gemini Pro', online: true }] },
]

test('roles: a role is named from the list, else from its id; none for no role', () => {
  assert.equal(rv.roleName('developer', [{ id: 'developer', name: 'Developer' }]), 'Developer')
  assert.equal(rv.roleName('advisor', null), 'Advisor')
  assert.equal(rv.roleName('assistant', []), 'Assistant')
  assert.equal(rv.roleName(undefined, []), null)
  assert.equal(rv.roleName('-', []), null)
})

test('roles: "Role · Engine · Model" whole on a computer, role and short model on a phone', () => {
  const short = (l: string) => l.replace(/ \d+(?:\.\d+)?[BMK]$/, '')
  assert.deepEqual(rv.workerLine({ role: 'Developer', engine: 'Codex', model: 'Llama 3.1 8B' }, short), { wide: 'Developer · Codex · Llama 3.1 8B', narrow: 'Developer · Llama 3.1' })
  assert.deepEqual(rv.workerLine({ role: null, engine: 'Claude Code', model: 'Opus 5.5' }, short), { wide: 'Claude Code · Opus 5.5', narrow: 'Opus 5.5' })
  // a worker from a server that doesn't say its engine or model: just the role
  assert.deepEqual(rv.workerLine({ role: 'Developer' }, short), { wide: 'Developer', narrow: 'Developer' })
  assert.deepEqual(rv.workerLine({}, short), { wide: '', narrow: '' })
  assert.equal(rv.comboLine(opus), 'Claude Code · Opus 5.5')
  assert.equal(rv.comboLine({ engine: 'x', model: 'agent:x:y' }), 'x · agent:x:y')
})

test('roles: the menu reorders, makes a default and removes without touching the original', () => {
  const list = [opus, llama, gpt]
  assert.deepEqual(rv.move(list, 1, -1), [llama, opus, gpt])
  assert.deepEqual(rv.move(list, 1, 1), [opus, gpt, llama])
  assert.equal(rv.move(list, 0, -1), list)
  assert.equal(rv.move(list, 2, 1), list)
  assert.deepEqual(rv.makeDefault(list, 2), [gpt, opus, llama])
  assert.equal(rv.makeDefault(list, 0), list)
  assert.deepEqual(rv.remove(list, 1), [opus, gpt])
  assert.deepEqual(list, [opus, llama, gpt])
})

test('roles: adding checks for a pick, a duplicate and the limit, and cleans the note', () => {
  assert.equal(rv.add([], { engine: 'claude' }).error, 'Pick a runtime and a model')
  assert.equal(rv.add([opus], { engine: 'claude', model: 'claude:opus' }).error, 'That one is on the list already')
  // the same model on another engine is another combo
  assert.equal(rv.add([opus], { engine: 'codex', model: 'claude:opus' }).error, undefined)
  const full = Array.from({ length: 12 }, (_, i) => ({ engine: 'claude', model: `local:m${i}` }))
  assert.equal(rv.add(full, { engine: 'codex', model: 'codex:gpt' }).error, 'A role can have up to 12')
  const r = rv.add([opus], { engine: 'codex', model: 'codex:gpt', note: '  Quick\n fixes  ' })
  assert.deepEqual(r.list[1], { engine: 'codex', model: 'codex:gpt', note: 'Quick fixes' })
  assert.deepEqual(rv.add([], { engine: 'codex', model: 'codex:gpt', note: '   ' }).list, [{ engine: 'codex', model: 'codex:gpt' }])
  assert.equal(rv.cleanNote('x'.repeat(200)).length, 120)
})

test('roles: the saved body carries only engine, model and note', () => {
  assert.deepEqual(rv.toPayload([opus, gpt]), { combos: [{ engine: 'claude', model: 'claude:opus', note: 'Hard coding' }, { engine: 'codex', model: 'codex:gpt' }] })
  assert.deepEqual(rv.toPayload([]), { combos: [] })
})

test('roles: engines and their models to pick from say why one can\'t run now', () => {
  assert.deepEqual(rv.engineChoices(engines).map((e: any) => [e.id, e.note]), [['claude', null], ['codex', 'not ready'], ['gemini', 'not installed']])
  const groups = rv.modelChoices(engines, 'claude')
  assert.deepEqual(groups.map((g: any) => g.title), ['Claude · your subscription', 'This computer'])
  const [opusM] = groups[0].models
  assert.deepEqual([opusM.ok, opusM.why, opusM.hint], [true, null, 'Strong all-rounder'])
  const [llamaM, tiny] = groups[1].models
  assert.deepEqual([llamaM.ok, llamaM.why], [false, 'Offline now'])
  assert.deepEqual([tiny.ok, tiny.chatOnly], [true, true])
  assert.equal(rv.modelChoices(engines, 'gemini')[0].models[0].why, "Gemini CLI isn't installed")
  assert.deepEqual(rv.modelChoices(engines, 'nope'), [])
  assert.deepEqual(rv.modelChoices(null, 'claude'), [])
})

test('roles: a combo\'s dot is green when it runs, grey when only off for now, red when it needs fixing', () => {
  assert.equal(rv.comboDot(opus, engines), 'on')
  assert.equal(rv.comboDot(llama, engines), '') // offline: the machine may be asleep
  assert.equal(rv.comboDot({ engine: 'gemini', model: 'agent:gemini:pro', available: false }, engines), '') // not installed yet
  assert.equal(rv.comboDot({ engine: 'claude', model: 'local:gone', available: false }, engines), 'bad') // model removed
  assert.equal(rv.comboDot({ engine: 'opencode', model: 'x', available: false }, engines), 'bad') // engine removed
})

test('roles: the menu\'s hint and the Agents list line', () => {
  assert.match(rv.menuHint([]), /Assistant's runtime and model/)
  assert.match(rv.menuHint([opus]), /run on this/)
  assert.match(rv.menuHint([opus, gpt]), /first is the default/)
  assert.equal(rv.roleSummary({ combos: [opus, llama, gpt] }), 'Claude Code · Opus 5.5 +2')
  assert.equal(rv.roleSummary({ combos: [opus] }), 'Claude Code · Opus 5.5')
  assert.equal(rv.roleSummary({ combos: [] }), null)
  assert.equal(rv.roleSummary(undefined), null)
})

test('roles: the page loads roles.js, the hub serves it, and the screens use it', () => {
  assert.ok(isWebFile('/roles.js'))
  const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.ok(index.indexOf('/roles.js') > 0 && index.indexOf('/roles.js') < index.indexOf('/app.js'))
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  for (const needle of ["api('GET', '/roles')", "api('PUT', `/roles/${encodeURIComponent(roleId)}/combos`", "api('GET', '/runtimes')", "name === 'roles'", 'roleMenu(page, item.id, ', 'workerCombo(w)', "roleName('assistant')", 'roleName(chat.worker?.persona)']) {
    assert.ok(app.includes(needle), needle)
  }
})

test("a role page's subtitle counts the runtimes on its list, not where its file lives", () => {
  assert.equal(rv.engineCount({ combos: [opus, llama, gpt] }), '2 runtimes')
  assert.equal(rv.engineCount({ combos: [opus] }), '1 runtime')
  assert.equal(rv.engineCount({ combos: [] }), null)
  assert.equal(rv.engineCount(null), null)
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  assert.match(app, /engineCount \?\? \(item && hasLabel\(item\)\)/)
})
