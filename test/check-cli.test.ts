// `limeade check`: its steps and options, the read-only rule, which checkout files it serves, and the shipped
// limeade-check skill. The browser side (src/cli/check.ts) is proved against a running hub, not here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { allowRequest, PAGES, parseOptions, parseStep, publicFile, stepText, UsageError } from '../src/cli/check-steps.ts'

test('steps parse as written', () => {
  assert.deepEqual(parseStep('open workers'), { op: 'open', page: 'workers' })
  assert.deepEqual(parseStep('open worker "Fix login page"'), { op: 'open', page: 'worker', text: 'Fix login page' })
  assert.deepEqual(parseStep('open overview'), { op: 'open', page: 'insights' })
  assert.deepEqual(parseStep('tap Checks'), { op: 'tap', text: 'Checks' })
  assert.deepEqual(parseStep('tap css=.tr-row'), { op: 'tap', css: '.tr-row' })
  assert.deepEqual(parseStep(' reload '), { op: 'reload' })
  assert.deepEqual(parseStep('expect url #/workers'), { op: 'expect', url: '#/workers' })
  assert.deepEqual(parseStep('expect not url playground'), { op: 'expect', url: 'playground', not: true })
  assert.deepEqual(parseStep("expect 'No workers yet'"), { op: 'expect', text: 'No workers yet' })
  assert.deepEqual(parseStep('expect not Error'), { op: 'expect', text: 'Error', not: true })
  assert.deepEqual(parseStep('expect playing'), { op: 'playing' })
  assert.deepEqual(parseStep('shot 03-worker.png'), { op: 'shot', name: '03-worker' })
  assert.deepEqual(parseStep('goto #/workers/worker:gone'), { op: 'goto', to: '#/workers/worker:gone' })
  assert.deepEqual(parseStep('wait 500'), { op: 'wait', ms: 500 })
  for (const s of ['open nowhere', 'tap', 'reload now', 'shot ../x', 'wait 0', 'click Save', '']) assert.throws(() => parseStep(s), UsageError, s)
  assert.equal(stepText(parseStep('open worker "Fix it"')), 'open worker "Fix it"')
})

test('options: phone and dark unless told, steps from arguments and a JSON file', () => {
  const files: Record<string, string> = { 'a.json': '["open settings", "reload"]', 'bad.json': '{"x":1}' }
  const read = (f: string) => { if (!(f in files)) throw new Error('no file'); return files[f]! }
  const o = parseOptions(['open workers', '--steps', 'a.json'], {}, read)
  assert.equal(o.hub, 'http://127.0.0.1:8797')
  assert.equal(o.phone, true)
  assert.deepEqual(o.themes, ['dark'])
  assert.equal(o.debug, true)
  assert.deepEqual(o.steps.map(stepText), ['open workers', 'open settings', 'reload'])
  const p = parseOptions(['--desktop', '--light', '--dark', '--no-debug', '--hub', 'http://h:1/', 'back'], { LIMEADE_HUB: 'http://x' }, read)
  assert.deepEqual([p.phone, p.themes, p.debug, p.hub], [false, ['light', 'dark'], false, 'http://h:1'])
  assert.equal(parseOptions(['back'], { LIMEADE_HUB: 'http://x:2' }, read).hub, 'http://x:2')
  for (const a of [[], ['--steps', 'bad.json'], ['--steps', 'none.json'], ['--frob', 'back'], ['--out']]) assert.throws(() => parseOptions(a, {}, read), UsageError)
})

test('only reads reach the hub', () => {
  assert.ok(allowRequest('GET', '/workers'))
  assert.ok(allowRequest('POST', '/insights/query'))
  assert.ok(allowRequest('POST', '/speech'))
  assert.ok(allowRequest('POST', '/monitors/m1/thread'), 'opening a monitor thread')
  for (const [m, p] of [['PUT', '/monitors/m1/thread'], ['POST', '/monitors/m1/thread/x'], ['POST', '/monitors/a/b/thread'], ['POST', '/monitors//thread'], ['POST', '/chats/c1/messages'], ['POST', '/playground/tests'], ['POST', '/monitors/m/run'], ['PUT', '/settings'], ['DELETE', '/workers/w']]) assert.equal(allowRequest(m!, p!), false, `${m} ${p}`)
})

test('a checkout serves its own web files and nothing outside its folder', () => {
  assert.equal(publicFile('/w/public', '/'), '/w/public/index.html')
  assert.equal(publicFile('/w/public', '/app.js'), '/w/public/app.js')
  assert.equal(publicFile('/w/public', '/fonts/a.woff2'), '/w/public/fonts/a.woff2')
  assert.equal(publicFile('/w/public', '/workers'), null)
  assert.equal(publicFile('/w/public', '/../secret.js'), null)
  assert.equal(publicFile('/w/public', '/%2e%2e/secret.js'), null)
})

const cli = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((done) => {
  execFile(process.execPath, [fileURLToPath(new URL('../src/cli/check.ts', import.meta.url)), ...args], { env: { ...process.env, LIMEADE_HUB: 'http://127.0.0.1:9' } },
    (e, out, err) => done({ code: e ? (e.code as number) : 0, out, err }))
})

test('the command: bad steps exit 2 before any browser, and the map prints', async () => {
  const bad = await cli(['open nowhere'])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /no page "nowhere"/)
  const map = await cli(['map'])
  assert.equal(map.code, 0)
  assert.match(map.out, /public\/app\.js/)
  const down = await cli(['open workers'])
  assert.equal(down.code, 1)
  assert.match(down.out, /isn't answering/)
})

test('the limeade-check skill ships with Limeade and names every page and step', () => {
  const skill = readFileSync(new URL('../defaults/skills/limeade-check/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /^---\nname: limeade-check\n/)
  assert.match(skill, /\{\{limeade\}\} check map/)
  for (const p of PAGES) assert.ok(skill.includes(p), p)
  for (const s of ['tap', 'reload', 'back', 'forward', 'goto', 'expect url', 'expect playing', 'shot', 'wait']) assert.ok(skill.includes(`\`${s}`), s)
})
