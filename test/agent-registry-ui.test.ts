import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isWebFile } from '../src/adapters/web-files.ts'
import { checkDefinition } from '../src/domain/agent-registry.ts'
const ar = createRequire(import.meta.url)('../public/agent-registry.js')

const read = (f: string) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8')

test('agents settings: an id from the name', () => {
  assert.equal(ar.idFromName('Gemini CLI'), 'gemini-cli')
  assert.equal(ar.idFromName('  2nd OpenCode!! '), 'nd-opencode')
  assert.equal(ar.idFromName('Café Agent'), 'cafe-agent')
  assert.equal(ar.idFromName('x'.repeat(40)), 'x'.repeat(32))
  assert.equal(ar.idFromName(''), '')
})

test('agents settings: arguments split like a shell line and join back', () => {
  assert.deepEqual(ar.splitArgs('--acp'), ['--acp'])
  assert.deepEqual(ar.splitArgs('  acp --model "big one"  '), ['acp', '--model', 'big one'])
  assert.deepEqual(ar.splitArgs(`--x 'a b' c\\ d ""`), ['--x', 'a b', 'c d', ''])
  assert.deepEqual(ar.splitArgs(''), [])
  for (const args of [['--acp'], ['--model', 'big one'], ['say "hi"', ''], ['a\\b']]) assert.deepEqual(ar.splitArgs(ar.joinArgs(args)), args)
})

test('agents settings: env and models as one-a-line text', () => {
  assert.deepEqual(ar.textToEnv('GEMINI_API_KEY=${GEMINI_API_KEY}\n\nNO_TELEMETRY = 1\noops'),
    { env: { GEMINI_API_KEY: '${GEMINI_API_KEY}', NO_TELEMETRY: '1' }, bad: ['oops'] })
  assert.equal(ar.envToText({ A: '1', B: '${B}' }), 'A=1\nB=${B}')
  assert.deepEqual(ar.textToModels('gemini-2.5-pro | Gemini 2.5 Pro\nflash\n'), [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'flash' }])
  assert.equal(ar.modelsToText([{ id: 'a', label: 'A' }, { id: 'b', label: 'b' }, { id: 'c' }]), 'a | A\nb\nc')
})

test('agents settings: the form round-trips a definition and keeps what it does not show', () => {
  const def = {
    id: 'gemini', name: 'Gemini CLI', enabled: false, transport: 'acp', command: 'gemini', args: ['--acp'],
    env: { GEMINI_API_KEY: '${GEMINI_API_KEY}' }, models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', hint: 'Most capable' }],
    modes: { ask: 'default', auto: 'yolo' }, instructions: 'session', config: [{ configId: 'x', value: 'y' }],
  }
  const form = ar.formFrom(def)
  assert.equal(form.args, '--acp')
  assert.equal(form.cwd, '')
  assert.deepEqual(form.modes, { ask: 'default', acceptEdits: '', auto: 'yolo', plan: '' })
  const back = ar.applyForm(def, form)
  assert.deepEqual(back, def) // the hint, instructions and config aren't on the form, and survive it
  form.models = 'gemini-2.5-pro\nflash'
  assert.deepEqual(ar.applyForm(def, form).models, [{ id: 'gemini-2.5-pro', hint: 'Most capable' }, { id: 'flash' }])
  assert.deepEqual(checkDefinition(back), [])
})

test('agents settings: per-mode settings round-trip through the mode editor; a mode without settings stays a plain id', () => {
  const def = {
    id: 'gemini', name: 'Gemini CLI', transport: 'acp', command: 'gemini',
    modes: {
      ask: { mode: 'default', config: { approval: 'manual', sandbox: 'read-only' } },
      auto: { mode: 'yolo', config: { approval: 'never', sandbox: 'full access' } },
    },
  }
  const form = ar.formFrom(def)
  assert.deepEqual(form.modes, { ask: 'default', acceptEdits: '', auto: 'yolo', plan: '' })
  assert.deepEqual(form.modeConfig, { ask: 'approval=manual sandbox=read-only', acceptEdits: '', auto: 'approval=never "sandbox=full access"', plan: '' })
  assert.deepEqual(ar.applyForm(def, form), def)
  form.modes.plan = 'default'
  form.modeConfig.plan = 'approval=manual sandbox=read-only'
  form.modeConfig.auto = ''
  const back = ar.applyForm(def, form)
  assert.deepEqual(back.modes.plan, { mode: 'default', config: { approval: 'manual', sandbox: 'read-only' } })
  assert.equal(back.modes.auto, 'yolo')
  // Auto's settings taken out while Ask and Plan set them: Auto would run on whatever the session had.
  assert.match(checkDefinition(back).map((p) => p.message).join('\n'), /Auto doesn't set 'approval', 'sandbox'/)
  form.modeConfig.auto = 'approval=never sandbox=full'
  assert.deepEqual(checkDefinition(ar.applyForm(def, form)), [])
  form.modeConfig.plan = 'approval=manual'
  assert.match(checkDefinition(ar.applyForm(def, form)).map((p) => p.message).join('\n'), /Plan doesn't set 'sandbox'/)
  assert.deepEqual(ar.textToConfig('a=1 junk b='), { config: { a: '1', b: '' }, bad: ['junk'] })
  assert.deepEqual(ar.optionLines([{ id: 'approval', values: ['manual', 'never'] }, { id: 'x', values: null }]), ['approval: manual, never', 'x: any value'])
})

test('agents settings: a new agent from the form is a valid definition; empty fields are left out', () => {
  const form = ar.formFrom(null)
  Object.assign(form, { name: 'OpenCode', id: 'opencode', command: 'opencode', args: 'acp' })
  const def = ar.applyForm({ transport: 'acp' }, form)
  assert.deepEqual(def, { id: 'opencode', name: 'OpenCode', transport: 'acp', command: 'opencode', args: ['acp'] })
  assert.deepEqual(checkDefinition(def), [])
})

test('agents settings: switching to a plugin drops the command, and back drops the plugin', () => {
  const acp = { id: 'x', name: 'X', transport: 'acp', command: 'x', args: ['--acp'] }
  const form = ar.formFrom(acp)
  form.transport = 'adapter'
  form.adapter = 'echo-cli'
  const plugin = ar.applyForm(acp, form)
  assert.deepEqual(plugin, { id: 'x', name: 'X', transport: 'adapter', adapter: 'echo-cli' })
  assert.deepEqual(checkDefinition(plugin), [])
  const f2 = ar.formFrom({ ...plugin, options: { a: 1 } })
  f2.transport = 'acp'
  f2.command = 'x'
  assert.deepEqual(ar.applyForm({ ...plugin, options: { a: 1 } }, f2), { id: 'x', name: 'X', transport: 'acp', command: 'x' })
})

test('agents settings: a problem lands on its form field, or in the general list', () => {
  assert.equal(ar.fieldOf('env.GEMINI_API_KEY'), 'env')
  assert.equal(ar.fieldOf('models.0.id'), 'models')
  assert.equal(ar.fieldOf('modes.ask'), 'modes')
  assert.equal(ar.fieldOf('command'), 'command')
  assert.equal(ar.fieldOf('instructions'), null)
  assert.equal(ar.fieldOf(''), null)
  assert.equal(ar.problemLine({ path: 'env.K', message: 'no' }, true), 'env.K: no')
  assert.equal(ar.problemLine({ path: 'env.K', message: 'no' }, false), 'No')
  assert.equal(ar.sentence(''), '')
  assert.equal(ar.problemLine({ path: '', message: 'not valid JSON' }, true), 'Not valid JSON')
})

test('agents settings: a row says whether the agent can run, and why not in plain words', () => {
  const base = { transport: 'acp', enabled: true, usable: true, problems: [], discoveredAt: '2026-12-01T00:00:00Z', definition: { command: 'gemini', args: ['--acp'] } }
  assert.equal(ar.entryLine(base), 'ACP gemini --acp')
  assert.equal(ar.entryDot(base), 'on')
  assert.equal(ar.entryLine({ ...base, discoveredAt: null }), 'ACP gemini --acp · not tested yet')
  assert.equal(ar.entryLine({ ...base, enabled: false, usable: false }), 'Off')
  assert.equal(ar.entryDot({ ...base, enabled: false, usable: false }), '')
  const err = { ...base, usable: false, problems: [{ path: 'command', message: 'command is required', level: 'error' }] }
  assert.equal(ar.entryLine(err), 'Needs fixing: command is required')
  assert.equal(ar.entryDot(err), 'bad')
  const warn = { ...base, usable: false, problems: [{ path: 'command', message: "'gemini' isn't installed", level: 'warning' }] }
  assert.equal(ar.entryLine(warn), "ACP gemini --acp · 'gemini' isn't installed")
  assert.equal(ar.entryDot(warn), '')
  assert.equal(ar.entryLine({ ...base, transport: 'adapter', definition: { adapter: 'echo-cli' } }), 'Plugin echo-cli')
})

test('agents settings: every capability shows, unsupported and unknown ones marked as such', () => {
  const rows = ar.capRows({
    streaming: { supported: true, source: 'built-in' },
    images: { supported: false, source: 'discovered', note: 'Photos go by file path' },
    sessions: { supported: null, source: 'unknown', note: 'Run the connection test to find out' },
  })
  assert.equal(rows.length, 8)
  const by = Object.fromEntries(rows.map((r: { key: string }) => [r.key, r]))
  assert.equal(by.streaming.word, 'Yes')
  assert.equal(by.images.word, 'Not supported')
  assert.equal(by.images.state, 'no')
  assert.equal(by.images.note, 'Photos go by file path')
  assert.equal(by.sessions.word, 'Unknown')
  assert.equal(by.steering.state, 'unknown') // not reported at all: never assumed supported
  assert.equal(ar.stepLabel('initialize'), 'Handshake')
  assert.equal(ar.ms(420), '420 ms')
  assert.equal(ar.ms(1520), '1.5 s')
})

test('agents settings: the page loads the helpers, and the hub serves them', () => {
  assert.match(read('index.html'), /<script src="\/agent-registry\.js"><\/script>\s*<script src="\/file-view\.js">/)
  assert.ok(isWebFile('/agent-registry.js'))
  assert.ok(isWebFile('/agent-registry.0123456789.js'))
  const app = read('app.js')
  for (const path of ["'/registry/agents'", "'/registry/agents/validate'", '/test`', "'PATCH'", "'DELETE', `/registry/agents/"]) assert.ok(app.includes(path), path)
  assert.ok(!/sparkle|✨/i.test(app))
})
