// Proof on done: the rules a done's proof is checked by (shape, files, folders, age, re-runs), the hub's
// own re-run of a check, and the whole path: a worker's done refused or recorded, the Assistant's event and
// `workers <name>` showing the proof, and a done from `fleet status` marked as having none.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NO_PROOF, commandArgv, doneWhenItems, inside, proofFor, proofLine, proofText, shapeProblems,
  type DoneInput, type ProofRecord,
} from '../src/domain/proof.ts'
import { ProofChecker, refusal, type ProofContext, type RunCheck } from '../src/app/proof.ts'
import { runCheck } from '../src/adapters/check-runner.ts'
import { ControlPlane, ControlTokens } from '../src/app/control-plane.ts'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { FleetDir, HubFleetMode } from '../src/adapters/files.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ControlCaller } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const done = (o: Partial<DoneInput> = {}): DoneInput => ({
  summary: 'Added a dark theme', checks: [{ what: 'tests', command: 'npm test', result: 'pass', output: 'pass 12' }],
  proof: [], not_checked: ['nothing'], left_open: [], ...o,
})

// ---------- the rules ----------

test('a brief\'s "Done when" items are its numbered lines under that heading', () => {
  const brief = '# Job\nDo it.\n\n## Done when\n1. Tests pass.\n2) Shots taken\n   more about 2\n3. Merged\n\n## Limits\n4. not this one'
  assert.deepEqual(doneWhenItems(brief), [1, 2, 3])
  assert.deepEqual(doneWhenItems('no list here\n1. nope'), [])
})

test('shape: summary, checks and not_checked are needed; proof only when no passing check shows output', () => {
  assert.deepEqual(shapeProblems(done()), [])
  const bad = shapeProblems(done({ summary: ' ', checks: [], not_checked: [] }))
  assert.equal(bad.length, 4)
  assert.match(bad[0]!, /summary is empty/)
  assert.match(bad[1]!, /checks is empty/)
  assert.match(bad[2]!, /not_checked is empty/)
  assert.match(bad[3]!, /proof is empty/)
  assert.match(shapeProblems(done({ checks: [{ what: 'tests', result: 'pass' }] }))[0]!, /proof is empty and no passing check has output/)
  assert.deepEqual(shapeProblems(done({ checks: [{ what: 'tests', result: 'pass' }], proof: ['/tmp/x.log'] })), [])
  assert.match(shapeProblems(done({ checks: [{ what: 'tests', result: 'pass', output: 'ok', rerun: true }] }))[0]!, /rerun needs a command/)
})

test('shape: each "Done when" item is in a check\'s "for" or starts a not_checked line', () => {
  const d = done({ checks: [{ what: 'tests', result: 'pass', output: 'ok', for: '1, 2' }], not_checked: ['4: no phone here'] })
  assert.deepEqual(shapeProblems(d, [1, 2, 4]), [])
  assert.match(shapeProblems(d, [1, 2, 3, 4, 5])[0]!, /Done when items 3, 5 are in no check's "for"/)
})

test('a command runs without a shell: plain words and quotes only', () => {
  assert.deepEqual(commandArgv('npm test'), ['npm', 'test'])
  assert.deepEqual(commandArgv(`node --test "test/a b.test.ts" 'x'`), ['node', '--test', 'test/a b.test.ts', 'x'])
  for (const c of ['npm test && rm -rf ~', 'ls | wc', 'echo $HOME', 'a; b', 'cat <x', 'echo `id`', 'a\nb', '']) assert.equal(commandArgv(c), null, c)
  assert.deepEqual(commandArgv('node -e "a(); b | c"'), ['node', '-e', 'a(); b | c']) // quoted: just text
})

test('inside: the folder itself or below it, never a sibling with the same start', () => {
  assert.equal(inside('/a/b', '/a/b'), true)
  assert.equal(inside('/a/b/c.png', '/a/b'), true)
  assert.equal(inside('/a/bc/x', '/a/b'), false)
  assert.equal(inside('/a', '/a/b'), false)
})

test('a done line finds its proof by text and time; a fleet status done has none', () => {
  const rec: ProofRecord = { at: '2026-12-13T10:00:00Z', line: 'Shipped. Left open: none', summary: 'Shipped', checks: [{ what: 't', result: 'pass', output: 'ok' }], files: [], notChecked: ['nothing'] }
  assert.equal(proofFor({ at: '2026-12-13T10:00:02Z', state: 'done', text: 'Shipped. Left open: none' }, [rec]), rec)
  assert.equal(proofFor({ at: '2026-12-13T12:00:00Z', state: 'done', text: 'Shipped. Left open: none' }, [rec]), null) // same words, much later: a new done
  assert.equal(proofFor({ at: '2026-12-13T10:00:02Z', state: 'done', text: 'shipped' }, [rec]), null)
  assert.equal(proofLine(rec), 'Proof: 1 check (1 pass), 0 files; not checked: nothing')
  assert.match(proofText(rec).join('\n'), /PASS t → ok\n {4}not checked: nothing/)
})

// ---------- the hub's checks on files and re-runs ----------

function checker(run: RunCheck = runCheck) {
  const root = tempDir('limeade-test-proof-')
  const folder = join(root, 'task')
  const shared = join(root, 'share')
  const tmp = join(root, 'tmp')
  const elsewhere = join(root, 'elsewhere')
  for (const d of [folder, shared, join(tmp, 'dark-theme'), elsewhere]) mkdirSync(d, { recursive: true })
  const startedAt = Date.now() - 60_000
  const ctx: ProofContext = { slug: 'dark-theme', folder, startedAt, brief: '' }
  const c = new ProofChecker({ home: root, shared: [shared], tmp: [tmp], run })
  const file = (path: string, ageMs = 0) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, 'x')
    if (ageMs) utimesSync(path, (Date.now() - ageMs) / 1000, (Date.now() - ageMs) / 1000)
    return path
  }
  return { c, ctx, root, folder, shared, tmp, elsewhere, startedAt, file }
}

test('proof files: in the folder, /tmp/<worker> or a shared folder, made since it started, are kept', async () => {
  const t = checker()
  const shot = t.file(join(t.folder, 'shots', 'phone-dark.png'))
  const r = await t.c.check(done({ proof: [shot, 'shots/phone-dark.png', t.file(join(t.tmp, 'dark-theme', 'test.log')), t.file(join(t.shared, 'a.png'))] }), t.ctx)
  assert.equal(r.ok, true, JSON.stringify(r))
  if (r.ok) assert.deepEqual(r.record.files.map((f) => f.bytes), [1, 1, 1, 1])
})

test('proof files: missing, outside the allowed folders, or older than the worker are refused, each said plainly', async () => {
  const t = checker()
  const r = await t.c.check(done({
    proof: [join(t.folder, 'nope.png'), t.file(join(t.elsewhere, 'shot.png')), t.file(join(t.folder, 'old.log'), 3_600_000), t.folder, t.file(join(t.tmp, 'other-worker', 'x.log'))],
  }), t.ctx)
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.equal(r.problems.length, 5)
  assert.match(r.problems[0]!, /nope\.png: no such file/)
  assert.match(r.problems[1]!, /shot\.png: outside the folders proof may come from/)
  assert.match(r.problems[2]!, /old\.log: last changed .* before you started; make it again/)
  assert.match(r.problems[3]!, /not a file/)
  assert.match(r.problems[4]!, /x\.log: outside/)
  assert.match(refusal(r.problems), /^done was NOT recorded\. Fix these and call done again:\n- /)
})

test('proof files: a git worktree made since the worker started is its own; an older one is not', async () => {
  const t = checker()
  const wt = join(t.elsewhere, 'app-dark-theme')
  t.file(join(wt, '.git'))
  const old = join(t.elsewhere, 'app-main')
  t.file(join(old, '.git'), 3_600_000)
  const r = await t.c.check(done({ proof: [t.file(join(wt, 'shots', 'a.png')), t.file(join(old, 'b.png'))] }), t.ctx)
  assert.equal(r.ok, false)
  if (!r.ok) assert.deepEqual(r.problems.map((p) => p.replace(/:.*/, '')), [`proof ${join(old, 'b.png')}`])
})

test('re-runs: a passing check marked rerun runs again; a failure or a time-out refuses the done', async () => {
  const t = checker()
  const node = process.execPath
  const pass = await t.c.check(done({ checks: [{ what: 'tests', command: `${node} -e "console.log('pass 3')"`, result: 'pass', output: 'pass 3', rerun: true }] }), t.ctx)
  assert.equal(pass.ok, true)
  if (pass.ok) assert.deepEqual([pass.record.checks[0]!.rerunResult!.ok, pass.record.checks[0]!.rerunResult!.tail], [true, 'pass 3'])
  const fail = await t.c.check(done({ checks: [{ what: 'tests', command: `${node} -e "console.error('1 failing');process.exit(2)"`, result: 'pass', output: 'ok', rerun: true }] }), t.ctx)
  assert.equal(fail.ok, false)
  if (!fail.ok) assert.match(fail.problems[0]!, /checks 1 \("tests"\) failed when the hub re-ran it: exit 2: 1 failing/)
  const shell = await t.c.check(done({ checks: [{ what: 'x', command: 'npm test && echo ok', result: 'pass', output: 'ok', rerun: true }] }), t.ctx)
  assert.equal(shell.ok, false)
  if (!shell.ok) assert.match(shell.problems[0]!, /without a shell/)
  const away = await t.c.check(done({ checks: [{ what: 'x', command: 'true', result: 'pass', output: 'ok', rerun: true, cwd: t.elsewhere }] }), t.ctx)
  assert.equal(away.ok, false)
  // Not re-run: the check said it failed, or it has no rerun.
  let ran = 0
  const counting = checker(async () => { ran++; return { ok: true, exit: 0, timedOut: false, ms: 1, tail: '' } })
  await counting.c.check(done({ checks: [{ what: 'a', command: 'x', result: 'fail', output: 'no', rerun: true }, { what: 'b', command: 'x', result: 'pass', output: 'ok' }] }), counting.ctx)
  assert.equal(ran, 0)
})

test('the re-run runner: no shell, a plain environment, killed at its time limit', async () => {
  const dir = tempDir('limeade-test-proof-run-')
  process.env.LIMEADE_TEST_SECRET = 'hub-key'
  try {
    const env = await runCheck([process.execPath, '-e', 'console.log(process.env.LIMEADE_TEST_SECRET ?? "none", process.cwd())'], dir, 10_000)
    assert.equal(env.ok, true)
    assert.match(env.tail, /^none /)
  } finally {
    delete process.env.LIMEADE_TEST_SECRET
  }
  const slow = await runCheck([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], dir, 300)
  assert.deepEqual([slow.ok, slow.timedOut], [false, true])
  assert.ok(slow.ms < 5_000)
  const missing = await runCheck(['limeade-no-such-program'], dir, 1_000)
  assert.equal(missing.ok, false)
})

// ---------- end to end: the worker's done, the Assistant's view ----------

const W: ControlCaller = { kind: 'worker', slug: 'dark-theme' }
const A: ControlCaller = { kind: 'assistant', slug: 'assistant' }

async function hub() {
  const root = tempDir('limeade-test-proof-hub-')
  const fleetDir = join(root, 'fleet')
  const folder = join(root, 'task')
  mkdirSync(folder, { recursive: true })
  const records = new FleetDir(fleetDir)
  const chats = new Map<string, Chat>()
  const engine = { run: async () => ({ text: 'ok', sessionId: 's' }) }
  const c = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (x) => { chats.set(x.id, structuredClone(x)) }, remove: async (id) => { chats.delete(id) } },
    notices: { since: () => [], append: async (n) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: engine, local: engine },
    fleet: records,
    fleetMode: new HubFleetMode(),
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:opus',
    folders: { home: root, resolve: async (p: string) => (p.startsWith(root) ? p : null), list: async () => [], search: async () => [] },
    defaultFolder: folder,
    fleetNotes: { kind: 'builtin' },
  })
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async () => true })
  const cp = new ControlPlane({
    tokens: new ControlTokens(join(root, 'secret')), workers, records,
    relay: { node: process.execPath, script: 'x', hub: 'http://127.0.0.1:1' }, assistantChat: 'assistant',
    proof: new ProofChecker({ home: root, shared: [], tmp: [join(root, 'tmp')], run: runCheck }),
  })
  const brief = 'Add a dark theme.\n\n## Done when\n1. Tests pass.\n2. Shots, phone and desktop.'
  await cp.call(A, 'worker_start', { role: '-', title: 'Dark theme', folder, brief })
  const chatId = c.workerChats()[0]!.id
  await new Promise<void>((r) => { const check = () => (c.get(chatId).busy ? setTimeout(check, 5) : r()); check() })
  const events = () => readFileSync(join(fleetDir, 'events.log'), 'utf8').trim().split('\n').filter((l) => / reported: /.test(l))
  return { cp, workers, records, folder, fleetDir, events, w: (args: Record<string, unknown>) => cp.call(W, 'done', args) }
}

test('a done with bad proof is refused and nothing is recorded; fixed, it is recorded with its proof', async () => {
  const t = await hub()
  const bad = await t.w({ summary: 'Dark theme added', checks: [{ what: 'tests', result: 'pass', for: '1' }], proof: ['/etc/hostname'], not_checked: ['nothing'], left_open: [] })
  assert.equal(bad.isError, true)
  assert.match(bad.text, /done was NOT recorded/)
  assert.match(bad.text, /\/etc\/hostname: outside the folders/)
  assert.match(bad.text, /Done when item 2 is in no check's "for"/)
  assert.deepEqual(t.events(), [])
  assert.deepEqual(await t.records.statusLines('dark-theme'), [])

  const shot = join(t.folder, 'phone-dark.png')
  writeFileSync(shot, 'png')
  const good = await t.w({
    summary: 'Dark theme added, chosen in settings',
    checks: [
      { what: 'tests', command: `${process.execPath} -e "console.log('pass 12')"`, result: 'pass', output: 'pass 12', for: '1', rerun: true },
      { what: 'phone shot, dark', result: 'pass', for: '2' },
    ],
    proof: [shot], not_checked: ['2: desktop light (no change there)'], left_open: [], links: [shot],
  })
  assert.equal(good.isError, undefined, good.text)
  assert.equal(good.text, 'Recorded with its proof (2 checks, 1 file) and told the Assistant. End your turn.')
  assert.match(t.events()[0]!, /dark-theme reported: done: Dark theme added, chosen in settings \(.*phone-dark\.png\)\. Left open: none \| Proof: 2 checks \(2 pass, 1 re-run by the hub\), 1 file; not checked: 2: desktop light \(no change there\) \(details: workers dark-theme\)/)
  // The Assistant's `workers <name>` lists the proof under the done; the page gets it on the line.
  const detail = (await t.cp.call(A, 'workers', { worker: 'dark-theme' })).text
  assert.match(detail, /done: Dark theme added[^\n]*\n {4}proof:\n {6}PASS tests \(for 1\): `.*` \[hub re-ran it: pass, \d+ s\] → pass 12\n {6}PASS phone shot, dark \(for 2\)\n {6}file .*phone-dark\.png \(3 bytes, .*\)\n {6}not checked: 2: desktop light/)
  const view = await t.workers.get('dark-theme')
  assert.equal(view!.lines.at(-1)!.proof!.files[0]!.path.endsWith('phone-dark.png'), true)
})

test('back-compat: a done written with fleet status still reaches the Assistant, marked as having no proof', async () => {
  const t = await hub()
  await t.records.appendStatus('dark-theme', 'done', 'Shipped. Left open: none')
  await t.workers.watch()
  assert.match(t.events()[0]!, /dark-theme reported: done: Shipped\. Left open: none \[no proof: reported with fleet status\]/)
  assert.match((await t.cp.call(A, 'workers', { worker: 'dark-theme' })).text, new RegExp(`done: Shipped\\. Left open: none\\n {4}\\${NO_PROOF.slice(0, -1)}\\]`))
  assert.equal((await t.workers.get('dark-theme'))!.lines.at(-1)!.proof, null)
})

test('PROOF_DIRS names the shared proof folders (none by default)', async () => {
  const { hubConfig } = await import('../src/config.ts')
  assert.deepEqual(hubConfig({ PROOF_DIRS: '~/share, /srv/proof' }, '/u', '/app').proofDirs, ['/u/share', '/srv/proof'])
  assert.deepEqual(hubConfig({}, '/u', '/app').proofDirs, [])
})
