// Insights experiments: setups, caps, the sandbox policy given to Claude Code, the comparison, the role-file
// edit, and the app's run loop (throwaway copy, prompts denied, caps, stop, cleanup, apply/undo) on fakes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  ExperimentError, capsFor, claudeRunSettings, estimateTokens, lineDiff, marks, parseRunsPer, parseSetups, parseVerdict, plannedRuns, runEnv,
  runPrompt, sandboxProblem, setupNumbers, textHash, withLine, withoutLine, type Experiment, type Original,
} from '../src/domain/experiments.ts'
import { claudeArgs, turnSettings, usageOf } from '../src/adapters/claude-cli.ts'
import { Experiments, runFailure } from '../src/app/experiments.ts'
import { GitRunWorkspace } from '../src/adapters/run-workspace.ts'
import type { Span, Trace } from '../src/domain/traces.ts'
import type { SandboxedAgents, TurnEngine, TurnRequest, TurnResult } from '../src/ports.ts'

const run = promisify(execFile)
const ORIG = { model: 'claude:opus', role: 'developer' }

// ---------- domain ----------

test('setups: A is the original, each other one is one valid change', () => {
  const s = parseSetups([{ kind: 'model', model: 'claude:sonnet' }, { kind: 'instruction', line: '  Batch   independent commands. ' }], ORIG)
  assert.deepEqual(s.map((x) => x.id), ['A', 'B', 'C'])
  assert.equal(s[0]!.kind, 'original')
  assert.equal(s[2]!.line, 'Batch independent commands.')
  assert.throws(() => parseSetups([], ORIG), /at least one/)
  assert.throws(() => parseSetups([{ kind: 'model', model: 'claude:opus' }], ORIG), /original's model/)
  assert.throws(() => parseSetups([{ kind: 'role', role: 'developer' }], ORIG), /original's role/)
  assert.throws(() => parseSetups([{ kind: 'instruction', line: 'x'.repeat(301) }], ORIG), /300/)
  assert.throws(() => parseSetups([{ kind: 'model', model: 'a b' }], ORIG), /give a model/)
  assert.throws(() => parseSetups(Array(4).fill({ kind: 'skill', skill: { name: 'x' } }), ORIG), /At most 3/)
  assert.throws(() => parseSetups([{ kind: 'rm -rf' }], ORIG), ExperimentError)
  assert.deepEqual(parseSetups([{ kind: 'skill', skill: { name: 'code-review', on: false } }], ORIG)[1]!.skill, { name: 'code-review', on: false })
})

test('runs per setup, planned runs, caps and the estimate', () => {
  assert.equal(parseRunsPer(undefined), 1)
  assert.throws(() => parseRunsPer(4))
  const runs = plannedRuns(parseSetups([{ kind: 'model', model: 'claude:sonnet' }, { kind: 'instruction', line: 'x' }], ORIG), 2)
  assert.deepEqual(runs.map((r) => r.id), ['B1', 'B2', 'C1', 'C2'])
  assert.deepEqual(capsFor({ durationMs: 60_000, tokensOut: 0 }), { timeMs: 5 * 60_000, tokens: 200_000 })
  assert.deepEqual(capsFor({ durationMs: 3 * 3600_000, tokensOut: 500_000 }), { timeMs: 45 * 60_000, tokens: 300_000 })
  assert.equal(capsFor({ durationMs: 10 * 60_000, tokensOut: 82_000 }).tokens, 164_000)
  assert.equal(estimateTokens({ tokensOut: 82_000 }, 2), 164_000)
})

test("Claude Code's run settings: sandbox on and required, no network, secrets unreadable, no web, MCP or hooks", () => {
  const set = claudeRunSettings('/tmp/example-home', { id: 'B', kind: 'skill', skill: { name: 'code-review', on: false } }) as any
  assert.equal(set.sandbox.enabled, true)
  assert.equal(set.sandbox.failIfUnavailable, true)
  assert.equal(set.sandbox.allowUnsandboxedCommands, false)
  assert.deepEqual(set.sandbox.network.allowedDomains, [])
  assert.ok(set.sandbox.filesystem.denyRead.includes('/tmp/example-home/.ssh'))
  assert.ok(set.sandbox.filesystem.denyRead.includes('/tmp/example-home/.config/limeade'))
  for (const d of ['WebFetch', 'WebSearch', 'mcp__*', 'Skill(code-review)', 'Read(//tmp/example-home/.ssh/**)']) assert.ok(set.permissions.deny.includes(d), d)
  assert.equal(set.disableAllHooks, true)
  // A skill turned on is asked for, not denied.
  const on = claudeRunSettings('/tmp/example-home', { id: 'B', kind: 'skill', skill: { name: 'code-review', on: true } }) as any
  assert.ok(!on.permissions.deny.includes('Skill(code-review)'))
  assert.match(runPrompt({ id: 'B', kind: 'skill', skill: { name: 'code-review', on: true } }), /Use the code-review skill/)
  assert.match(runPrompt({ id: 'C', kind: 'instruction', line: 'Batch commands.' }), /Batch commands\.$/)
})

test('a run keeps only plain variables: no tokens, keys, sockets, fleet or Limeade names', () => {
  const env = runEnv({ PATH: '/bin', HOME: '/h', LANG: 'C', GH_TOKEN: 'x', NPM_TOKEN: 'x', SSH_AUTH_SOCK: '/s', AWS_SECRET_ACCESS_KEY: 'x', FLEET_SLUG: 'w', LIMEADE_HUB: 'h', ANTHROPIC_API_KEY: 'k' })
  assert.deepEqual(Object.keys(env).filter((k) => !/^(DISABLE|CLAUDE_CODE|GIT_|DO_NOT)/.test(k)).sort(), ['HOME', 'LANG', 'PATH'])
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.DISABLE_TELEMETRY, '1')
})

test('claudeArgs for a sandboxed run: no user or project settings, no MCP servers, no extra folders, the settings file', () => {
  const sandbox = { settings: { sandbox: { enabled: true } }, env: {} }
  const a = claudeArgs({ model: 'haiku', effort: 'low', mode: 'acceptEdits', sessionId: null, sandbox }, ['/tmp/example-home/uploads'], '/t/settings.json')
  const at = a.indexOf('--setting-sources')
  assert.equal(a[at + 1], '')
  assert.ok(a.includes('--strict-mcp-config'))
  assert.ok(!a.includes('--add-dir'))
  assert.equal(a[a.indexOf('--settings') + 1], '/t/settings.json')
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'acceptEdits')
  assert.ok(!a.includes('bypassPermissions'))
  // Ordinary turns are as before.
  const b = claudeArgs({ model: 'opus', effort: 'low', mode: 'auto', sessionId: null }, ['/tmp/example-home/uploads'])
  assert.ok(b.includes('--add-dir') && !b.includes('--strict-mcp-config') && !b.includes('--setting-sources'))
  // A local model's endpoint stays in a sandboxed run's settings.
  const s = turnSettings({ model: 'qwen', sandbox }, { url: 'http://l:4000', key: null }) as any
  assert.equal(s.sandbox.enabled, true)
  assert.equal(s.env.ANTHROPIC_BASE_URL, 'http://l:4000')
  assert.equal(turnSettings({ model: 'opus' }, undefined), null)
})

test('no OS sandbox, no experiments: each platform says what is missing', () => {
  assert.equal(sandboxProblem('darwin', { sandboxExec: true }), null)
  assert.match(sandboxProblem('darwin', {})!, /sandbox-exec/)
  assert.equal(sandboxProblem('linux', { bwrap: true, socat: true, bwrapWorks: true }), null)
  assert.match(sandboxProblem('linux', { bwrap: false, socat: true })!, /Install bubblewrap to/)
  assert.match(sandboxProblem('linux', { bwrap: false, socat: false })!, /bubblewrap and socat/)
  assert.match(sandboxProblem('linux', { bwrap: true, socat: true, bwrapWorks: false })!, /can't make its sandbox/)
  assert.match(sandboxProblem('win32', {})!, /win32/)
})

test('comparing: medians per setup, the best in each row, fewer checks than A in red', () => {
  const b = setupNumbers('B', [{ timeMs: 10, calls: 5, tokensOut: 100, checks: { passed: 5, total: 6 }, judge: 3.9 }, { timeMs: 20, calls: 7, tokensOut: 200, checks: { passed: 5, total: 6 }, judge: 4.1 }])
  assert.deepEqual(b, { setup: 'B', timeMs: 15, calls: 6, tokensOut: 150, checks: { passed: 5, total: 6 }, judge: 4 })
  const a = setupNumbers('A', [{ timeMs: 30, calls: 9, tokensOut: 90, checks: { passed: 6, total: 6 }, judge: 4.6 }])
  const m = marks([a, b])
  assert.deepEqual(m.timeMs, [null, 'best'])
  assert.deepEqual(m.tokensOut, ['best', null])
  assert.deepEqual(m.checks, [null, 'worse'])
  assert.deepEqual(m.judge, ['best', null])
  assert.deepEqual(marks([a, { ...a, setup: 'B' }]).timeMs, [null, null]) // a tie marks nothing
})

test("the judge's verdict: read safely; a suggestion only for an instruction-line winner with a role", () => {
  const e = { from: { title: 'x', role: 'developer' } as Original, setups: parseSetups([{ kind: 'model', model: 'claude:sonnet' }, { kind: 'instruction', line: 'Batch.' }], ORIG) }
  const v = parseVerdict('ok {"summary":"C kept quality","why":"fewer calls","winner":"C","suggest":true}', e, 'claude:haiku', 1)
  assert.deepEqual(v?.suggestion, { setup: 'C', role: 'developer' })
  assert.equal(parseVerdict('{"summary":"B","winner":"B","suggest":true}', e, 'm', 1)?.suggestion, null)
  assert.equal(parseVerdict('{"summary":"x","winner":"Z"}', e, 'm', 1)?.winner, null)
  assert.equal(parseVerdict('no json', e, 'm', 1), null)
  assert.equal(parseVerdict('{"summary":"x","winner":"C","suggest":true}', { ...e, from: { ...e.from, role: null } }, 'm', 1)?.suggestion, null)
})

test('adding and removing a line in a role file', () => {
  const role = '---\nname: developer\n---\nDiscipline\n- Smallest diff that does the job.\n'
  const once = withLine(role, 'Batch independent commands in one call.')
  assert.equal(once, `${role}\n## From experiments\n- Batch independent commands in one call.\n`)
  const twice = withLine(once, 'Second.')
  assert.match(twice, /## From experiments\n- Batch independent commands in one call\.\n- Second\.\n$/)
  assert.equal(withoutLine(twice, 'Second.'), once)
  assert.equal(withoutLine(once, 'Batch independent commands in one call.')!.trimEnd(), role.trimEnd())
  assert.equal(withoutLine(role, 'not there'), null)
  const d = lineDiff(role, once)
  assert.deepEqual(d.filter((x) => x.added).map((x) => x.text), ['## From experiments', '- Batch independent commands in one call.'])
  assert.equal(d[0]!.text, '- Smallest diff that does the job.')
  assert.equal(textHash('a'), textHash('a'))
  assert.notEqual(textHash('a'), textHash('b'))
})

test('a failed run says what to do', () => {
  assert.equal(runFailure('Not logged in · Please run /login').fix, 'sign-in')
  assert.equal(runFailure('sandbox required but unavailable').fix, 'settings')
  assert.equal(runFailure('boom').fix, 'retry')
})

// ---------- the throwaway copy ----------

async function sampleRepo(root: string) {
  const live = join(root, 'live')
  const origin = join(root, 'origin.git')
  await run('git', ['init', '-q', '--bare', origin])
  mkdirSync(live)
  const g = (...a: string[]) => run('git', ['-C', live, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a])
  await g('init', '-q')
  writeFileSync(join(live, 'a.txt'), 'one\n')
  writeFileSync(join(live, '.gitignore'), 'node_modules\n')
  await g('add', '.')
  await g('commit', '-qm', 'one')
  const first = (await g('rev-parse', 'HEAD')).stdout.trim()
  writeFileSync(join(live, 'a.txt'), 'two\n')
  await g('commit', '-qam', 'two')
  await g('remote', 'add', 'origin', origin)
  mkdirSync(join(live, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(live, 'node_modules', 'dep', 'index.js'), 'x')
  return { live, origin, first }
}

test('the copy: a clone at the start commit with no remotes, dependencies copied, the live repo untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'exp-ws-'))
  try {
    const { live, first } = await sampleRepo(root)
    const ws = new GitRunWorkspace()
    mkdirSync(join(root, 'runs'), { mode: 0o700 })
    const dest = join(root, 'runs', 'e1', 'B1')
    await ws.prepare(live, first, dest)
    const work = join(dest, 'work')
    assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'one\n')
    assert.equal((await run('git', ['-C', work, 'remote'])).stdout.trim(), '')
    assert.ok(existsSync(join(work, 'node_modules', 'dep', 'index.js')))
    writeFileSync(join(work, 'b.txt'), 'new\n')
    assert.match((await ws.diffStat(dest, first))!, /1 file changed/)
    assert.equal((await run('git', ['-C', live, 'remote'])).stdout.trim(), 'origin')
    assert.equal((await run('git', ['-C', live, 'status', '--porcelain'])).stdout.trim(), '')
    await ws.remove(dest)
    assert.ok(!existsSync(dest))
    // No commit from before the job: a whole copy, and still no remotes.
    const whole = join(root, 'runs', 'e1', 'B2')
    await ws.prepare(live, null, whole)
    assert.equal(readFileSync(join(whole, 'work', 'a.txt'), 'utf8'), 'two\n')
    assert.equal((await run('git', ['-C', join(whole, 'work'), 'remote'])).stdout.trim(), '')
    assert.equal((await run('git', ['-C', live, 'remote'])).stdout.trim(), 'origin')
    // A base folder others can read (or someone else's) gets no copy.
    mkdirSync(join(root, 'open'))
    chmodSync(join(root, 'open'), 0o755)
    await assert.rejects(ws.prepare(live, first, join(root, 'open', 'e1', 'B1')), /private folder/)
    assert.equal(await ws.startCommit(live, Date.now() + 60_000), (await run('git', ['-C', live, 'rev-parse', 'HEAD'])).stdout.trim())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------- the app on fakes ----------

function memDoc<T>() {
  let v: T | null = null
  return { read: () => v, write: (x: T) => void (v = JSON.parse(JSON.stringify(x))) }
}

const JOB: Trace = {
  traceId: 'job:c1', kind: 'job', title: 'Fix the thing', role: 'developer', engine: 'claude', model: 'claude-opus-5-5', project: 'live', chat: 'c1',
  worker: 'w', startedBy: 'assistant', start: 1_000, end: 601_000, status: 'ok', outcome: 'done', ref: { kind: 'message', chat: 'c1', id: 'm1' },
  spans: 3, llmCalls: 40, toolCalls: 30, tokensIn: 1, tokensOut: 50_000, tokensCached: 0, contextPeak: null, contextWindow: null,
  modelMs: 0, toolMs: 0, waitMs: 0, waitYouMs: 0, spawnMs: null, skills: [],
}

function harness(o: { engine: (req: TurnRequest) => Promise<TurnResult>; sandbox?: string | null; role?: string; agent?: string; model?: string; codex?: boolean; agents?: SandboxedAgents }) {
  const root = mkdtempSync(join(tmpdir(), 'exp-app-'))
  const seen: TurnRequest[] = []
  const prepared: string[] = []
  const removed: string[] = []
  let roleText = o.role ?? '---\nname: developer\n---\nBe careful.\n'
  const used: string[] = []
  const tagged = (key: string): TurnEngine => ({ run: (req) => (seen.push(req), used.push(key), o.engine(req)) })
  const engine = tagged('claude')
  const notes: string[] = []
  const x = new Experiments({
    doc: memDoc<{ experiments: Experiment[] }>(),
    dir: join(root, 'experiments'),
    denyRead: ['/state', '/config'],
    flushWaitMs: 0,
    home: '/tmp/example-home',
    env: { PATH: '/bin', HOME: '/tmp/example-home', GH_TOKEN: 'secret' },
    trace: (id) => (id === JOB.traceId ? { trace: JOB, spans: [] as Span[] } : null),
    jobs: () => [JOB],
    chat: (id) => (id === 'c1' ? { folder: '/live', agent: o.agent ?? 'claude', model: o.model ?? 'claude:opus', effort: 'medium' } : null),
    text: async () => 'Fix the thing in a.txt',
    engines: o.codex ? { claude: engine, local: tagged('local'), codex: tagged('codex'), codexLocal: tagged('codexLocal') } : { claude: engine },
    ...(o.agents ? { agents: o.agents } : {}),
    hasRole: async (r) => r === 'developer' || r === 'writer',
    roleFile: { read: async () => roleText, write: async (_r, t) => void (roleText = t) },
    workspace: {
      startCommit: async () => 'abc123',
      prepare: async (_f, _c, dest) => void prepared.push(dest),
      diffStat: async (_d, base) => (base === 'abc123' ? '1 file changed' : 'wrong base'),
      remove: async (dest) => void removed.push(dest),
    },
    sandbox: { problem: async () => o.sandbox ?? null },
    models: async () => [{ id: 'claude:opus', label: 'Opus', available: true }, { id: 'claude:sonnet', label: 'Sonnet', available: true }, { id: 'codex:gpt-6.1-sol', label: 'GPT', available: true }, { id: 'local:qwen3-coder', label: 'Qwen 3 Coder', available: true }, { id: 'agent:gemini:pro', label: 'Gemini', available: true }, { id: 'agent:opencode:qwen', label: 'Qwen · OpenCode', available: true }, { id: 'agent:gemini:default', label: 'Gemini', available: true }],
    roles: async () => [{ id: 'developer', name: 'Developer' }],
    skills: async () => [],
    notify: (t, b) => void notes.push(`${t}: ${b}`),
    concurrency: 2,
  })
  const settle = async (id: string) => {
    for (let i = 0; i < 200 && x.get(id).runs.some((r) => !['done', 'failed', 'stopped', 'capped'].includes(r.status)); i++) await new Promise((r) => setTimeout(r, 10))
    await new Promise((r) => setTimeout(r, 20))
  }
  return { x, seen, used, prepared, removed, notes, root, settle, role: () => roleText, done: () => rmSync(root, { recursive: true, force: true }) }
}

const ok = async (): Promise<TurnResult> => ({ text: 'done', sessionId: 's' })

test('a run: sandboxed Claude Code in the copy, a bare environment, every prompt denied, the copy deleted', async () => {
  const answers: string[] = []
  const h = harness({
    engine: async (req) => {
      req.onEvent({ type: 'approval', request: { id: 'a', tool: 'Bash', text: 'git push' } as any, answer: (d) => void answers.push(d) })
      return ok()
    },
  })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'claude:sonnet' }, { kind: 'instruction', line: 'Batch commands.' }] })
    await h.settle(e.id)
    const after = h.x.get(e.id)
    assert.deepEqual(after.runs.map((r) => r.status), ['done', 'done'])
    assert.equal(after.status, 'done')
    assert.equal(after.from.startCommit, 'abc123')
    assert.equal(after.from.commitGuess, true)
    assert.equal(h.seen.length, 2)
    for (const req of h.seen) {
      assert.ok(req.sandbox, 'every run is sandboxed')
      assert.equal((req.sandbox!.settings as any).sandbox.failIfUnavailable, true)
      assert.ok((req.sandbox!.settings as any).sandbox.filesystem.denyRead.includes('/state'), "the hub's state is unreadable")
      assert.equal(req.sandbox!.env.GH_TOKEN, undefined)
      assert.match(req.cwd!, /experiments\/[^/]+\/[BC]1\/work$/)
      assert.equal(req.mode, 'acceptEdits')
      assert.equal(req.sessionId, null)
      assert.equal(req.agent, 'developer')
      assert.equal(req.prompt, 'Fix the thing in a.txt')
    }
    assert.equal(h.seen.find((r) => r.model === 'sonnet')!.appendSystemPrompt!.includes('Batch commands.'), false)
    assert.ok(h.seen.find((r) => r.model === 'opus')!.appendSystemPrompt!.includes('Batch commands.'))
    assert.deepEqual(answers, ['no', 'no'])
    assert.equal(h.removed.length, 2)
    assert.equal(h.prepared.length, 2)
    assert.equal(after.runs[0]!.diffStat, '1 file changed')
    assert.equal(h.notes.length, 1)
  } finally {
    h.done()
  }
})

test("Codex runs: Codex's CLI with its own run config (never Claude's settings), local models on the engine asked for", async () => {
  const h = harness({ engine: ok, codex: true })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [
      { kind: 'model', model: 'codex:gpt-6.1-sol' },
      { kind: 'model', model: 'local:qwen3-coder', engine: 'codex' },
      { kind: 'model', model: 'local:qwen3-coder' },
    ] })
    await h.settle(e.id)
    assert.deepEqual(h.x.get(e.id).runs.map((r) => r.status), ['done', 'done', 'done'])
    assert.deepEqual([...h.used].sort(), ['codex', 'codexLocal', 'local'])
    for (const req of h.seen) {
      const codex = (req.sandbox!.settings as any).default_permissions !== undefined
      if (codex) {
        const s = req.sandbox!.settings as any
        assert.equal(s.permissions.limeade_run.network.enabled, false)
        assert.equal(s.approval_policy, 'never')
        assert.equal(s.permissions.limeade_run.filesystem['/state'], 'none')
        assert.equal(s.permissions.limeade_run.filesystem[join(req.cwd!, '..', 'codex-home')], 'none', "the run's Codex home is unreadable")
        assert.equal(s.sandbox, undefined)
      } else assert.equal((req.sandbox!.settings as any).sandbox.failIfUnavailable, true)
      assert.equal(req.sandbox!.env.GH_TOKEN, undefined)
    }
    assert.equal(h.seen.filter((r) => (r.sandbox!.settings as any).default_permissions).length, 2)
    const labels = (await h.x.detail(e.id) as any).labels
    assert.equal(labels.C, 'Qwen 3 Coder on Codex')
    const opts = await h.x.options(JOB.traceId) as any
    assert.deepEqual(opts.models.find((m: any) => m.id === 'local:qwen3-coder').engines, ['claude', 'codex'])
    assert.deepEqual(opts.models.find((m: any) => m.id === 'codex:gpt-6.1-sol').engines, ['codex'])
    assert.equal(opts.models.some((m: any) => m.id === 'agent:gemini:pro'), false)
  } finally {
    h.done()
  }
})

test('a Codex job re-runs on Codex: same-model setups run there, with the skill turned off left out', async () => {
  const h = harness({ engine: ok, codex: true, agent: 'codex', model: 'local:qwen3-coder' })
  try {
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'local:qwen3-coder' }] }), /original's model/)
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'skill', skill: { name: 'caveman', on: false } }, { kind: 'model', model: 'local:qwen3-coder', engine: 'claude' }] })
    await h.settle(e.id)
    assert.deepEqual([...h.used].sort(), ['codexLocal', 'local'])
    const onCodex = h.seen[h.used.indexOf('codexLocal')]!
    assert.deepEqual(onCodex.sandbox!.skillsOff, ['caveman'])
    assert.equal(onCodex.model, 'qwen3-coder')
    assert.equal((await h.x.options(JOB.traceId) as any).originalRunnable, true)
  } finally {
    h.done()
  }
})

test('no OS sandbox: an experiment is refused, never run unsandboxed', async () => {
  const h = harness({ engine: ok, sandbox: 'Install bubblewrap and socat to run experiments' })
  try {
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'claude:sonnet' }] }), (err: any) => err.status === 409 && /bubblewrap/.test(err.message))
    assert.equal(h.seen.length, 0)
    assert.equal(h.x.list().length, 0)
  } finally {
    h.done()
  }
})

test('engines without a sandbox the hub can turn on are refused; so are a running job and a re-run', async () => {
  const h = harness({ engine: ok })
  try {
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'agent:gemini:pro' }] }), /Added agents can't run experiments on this hub/)
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'codex:gpt-6.1-sol' }] }), /Codex isn't set up on this hub/)
    await assert.rejects(h.x.create({ traceId: 'exp:x:B1', setups: [{ kind: 'model', model: 'claude:sonnet' }] }), /Pick a worker job/)
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'role', role: 'nobody' }] }), /no role nobody/)
    assert.equal(h.seen.length, 0)
  } finally {
    h.done()
  }
})

test("an added ACP agent: refused unless it can be fenced in, else run inside Limeade's own sandbox, its prompts denied, the sandbox closed", async () => {
  const answers: string[] = []
  const opened: string[] = []
  const closed: string[] = []
  const agentRuns: TurnRequest[] = []
  const agents: SandboxedAgents = {
    problem: async (id) => (id === 'gemini' ? "Gemini can't run experiments yet: its definition doesn't say what it needs inside the sandbox" : null),
    engine: async (id, runDir) => {
      opened.push(`${id} ${runDir}`)
      return {
        engine: { run: async (req) => {
          agentRuns.push(req)
          req.onEvent({ type: 'approval', request: { id: 'a', tool: 'Bash', text: 'curl -X POST' } as any, answer: (d) => void answers.push(d) })
          return ok()
        } },
        mode: 'auto',
        close: async () => void closed.push(runDir),
      }
    },
  }
  // Without the sandboxed agents (a hub that can't), refused; so is an agent whose definition can't be fenced in.
  const none = harness({ engine: ok })
  try {
    await assert.rejects(none.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'agent:opencode:qwen' }] }), (err: any) => err.status === 409 && /Added agents can't run experiments/.test(err.message))
  } finally {
    none.done()
  }
  const h = harness({ engine: ok, agents })
  try {
    await assert.rejects(h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'agent:gemini:default' }] }), /Gemini can't run experiments yet/)
    const opt = await h.x.options(JOB.traceId) as any
    assert.equal(opt.models.find((m: any) => m.id === 'agent:gemini:default').refused.startsWith("Gemini can't"), true)
    assert.equal(opt.models.find((m: any) => m.id === 'agent:gemini:default').available, false)
    assert.equal(opt.models.find((m: any) => m.id === 'agent:opencode:qwen').refused, undefined)
    assert.equal(opt.originalRunnable, true)
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'agent:opencode:qwen' }] })
    await h.settle(e.id)
    assert.deepEqual(h.x.get(e.id).runs.map((r) => r.status), ['done'])
    assert.equal(h.seen.length, 0, 'Claude Code never ran it')
    assert.equal(agentRuns.length, 1)
    const req = agentRuns[0]!
    assert.equal(req.sandbox, undefined, "Claude Code's settings aren't for it: it is inside Limeade's sandbox")
    assert.equal(req.model, 'qwen')
    assert.equal(req.mode, 'auto')
    assert.match(req.cwd!, /experiments\/[^/]+\/B1\/work$/)
    assert.equal(opened.length, 1)
    assert.match(opened[0]!, /^opencode .*experiments\/[^/]+\/B1$/)
    assert.deepEqual(closed, [opened[0]!.split(' ')[1]])
    assert.deepEqual(answers, ['no'])
    assert.equal(h.removed.length, 1)
  } finally {
    h.done()
  }
})

test("an added agent's sandbox that can't be set up fails the run, never runs it", async () => {
  const h = harness({ engine: ok, agents: { problem: async () => null, engine: async () => { throw new Error('bubblewrap failed') } } })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'agent:opencode:qwen' }] })
    await h.settle(e.id)
    const r = h.x.get(e.id).runs[0]!
    assert.equal(r.status, 'failed')
    assert.match(r.error!, /sandbox couldn't be set up/)
    assert.equal(r.fix, 'settings')
    assert.equal(h.seen.length, 0)
  } finally {
    h.done()
  }
})

test('the output-token cap stops a run; Stop stops the rest; a failed run can be retried', async () => {
  let n = 0
  const h = harness({
    engine: (req) => new Promise((resolve) => {
      n++
      req.signal.addEventListener('abort', () => resolve({ text: '', sessionId: null, error: 'interrupted' }))
      // Over the cap (2 × 50k): the hub aborts it.
      if (n === 1) { req.onUsage!({ call: 'm1', out: 60_000 }); req.onUsage!({ call: 'm1', out: 90_000 }); req.onUsage!({ call: 'm2', out: 20_000 }) }
      if (n === 3) resolve({ text: '', sessionId: null, error: 'Not logged in · Please run /login' })
    }),
  })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'claude:sonnet' }], runsPer: 3 })
    for (let i = 0; i < 100 && h.x.get(e.id).runs[0]!.status !== 'capped'; i++) await new Promise((r) => setTimeout(r, 10))
    for (let i = 0; i < 100 && h.x.get(e.id).runs[2]!.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 10))
    let x = h.x.get(e.id)
    assert.equal(x.runs[0]!.status, 'capped')
    assert.match(x.runs[0]!.error!, /100k output tokens/)
    assert.equal(x.runs[2]!.status, 'failed')
    assert.equal(x.runs[2]!.fix, 'sign-in')
    h.x.stop(e.id)
    await h.settle(e.id)
    x = h.x.get(e.id)
    assert.equal(x.runs[1]!.status, 'stopped')
    assert.equal(x.status, 'stopped')
    assert.equal(h.removed.length, 3)
    h.x.retry(e.id, 'B3')
    assert.equal(h.x.get(e.id).status, 'running')
    await h.settle(e.id)
  } finally {
    h.done()
  }
})

test('applying a line: only after the confirm with the hash of what was shown, recorded, undone', async () => {
  const h = harness({ engine: ok })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'claude:sonnet' }, { kind: 'instruction', line: 'Batch commands.' }] })
    await h.settle(e.id)
    await assert.rejects(h.x.preview(e.id, 'B'), /Only an instruction-line/)
    const p = await h.x.preview(e.id, 'C')
    assert.equal(p.role, 'developer')
    assert.ok(p.diff.some((d) => d.added && d.text === '- Batch commands.'))
    assert.ok(!h.role().includes('Batch commands.'), 'nothing changes before the confirm')
    await assert.rejects(h.x.apply(e.id, 'C', 'stale'), /changed since you looked/)
    const done = await h.x.apply(e.id, 'C', p.hash)
    assert.ok(h.role().includes('- Batch commands.'))
    assert.equal(done.applied.length, 1)
    assert.equal(done.applied[0]!.by, 'you')
    await assert.rejects(h.x.apply(e.id, 'C', (await h.x.preview(e.id, 'C')).hash), /already in the role/)
    const undone = await h.x.undo(e.id)
    assert.ok(!h.role().includes('Batch commands.'))
    assert.ok(undone.applied[0]!.undoneAt)
    await assert.rejects(h.x.undo(e.id), /Nothing to undo/)
  } finally {
    h.done()
  }
})

test('a hub restart: unfinished runs are marked stopped and leftover copies deleted', async () => {
  const h = harness({ engine: () => new Promise(() => {}) })
  try {
    const e = await h.x.create({ traceId: JOB.traceId, setups: [{ kind: 'model', model: 'claude:sonnet' }] })
    for (let i = 0; i < 100 && h.x.get(e.id).runs[0]!.status !== 'running'; i++) await new Promise((r) => setTimeout(r, 10))
    mkdirSync(join(h.root, 'experiments', e.id, 'B1', 'work'), { recursive: true })
    // As a new hub would see it on start.
    await h.x.start()
    const x = h.x.get(e.id)
    assert.equal(x.runs[0]!.status, 'stopped')
    assert.match(x.runs[0]!.error!, /restarted/)
    assert.ok(!existsSync(join(h.root, 'experiments')))
  } finally {
    h.done()
  }
})

test('a run is a job-like trace started by an experiment, kept out of boards, daily totals and the trace list', async () => {
  const { TraceStore } = await import('../src/adapters/trace-store.ts')
  const { TraceCollector } = await import('../src/app/trace-collector.ts')
  const dir = mkdtempSync(join(tmpdir(), 'exp-traces-'))
  const store = new TraceStore({ file: join(dir, 'traces.db'), log: () => {} })
  try {
    let now = 10_000
    const c = new TraceCollector({ sink: store, recording: () => true, now: () => now })
    const tap = c.turn({
      chatId: 'exp:e1:B1', kind: 'experiment', key: 'B1', at: now, agent: 'claude', model: 'sonnet', role: 'developer', startedBy: 'experiment', sessionId: null,
      experiment: { traceId: 'exp:e1:B1', title: 'Fix the thing · B1', folder: '/tmp/example-home/dev/app', ref: { kind: 'message', chat: 'c1', id: 'm1' } },
    })!
    tap.signal({ type: 'output', at: now + 10, call: 'm1' })
    tap.signal({ type: 'tokens', at: now + 20, scope: 'call', call: 'm1', usage: { in: 100, out: 50 } })
    now += 60_000
    tap.end({})
    store.flush()
    const d = store.traceDetail('exp:e1:B1')!
    assert.equal(d.trace.kind, 'job')
    assert.equal(d.trace.startedBy, 'experiment')
    assert.equal(d.trace.project, 'app')
    assert.equal(d.trace.end, 70_000)
    assert.ok(d.trace.llmCalls >= 1)
    assert.equal(store.traces({}).traces.length, 0)
    assert.equal(store.query({ from: 'jobs', since: '400d' }).rows.length, 0)
    assert.equal(store.query({ from: 'turns', since: '400d' }).rows.length, 0)
    assert.equal(store.query({ from: 'spans', since: '400d' }).rows.length, 0)
  } finally {
    store.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a model call's output tokens come from the CLI's stream, per call and per subagent", () => {
  const got: { call: string; out: number }[] = []
  const calls = new Map<string, string>()
  const on = (u: { call: string; out: number }) => void got.push(u)
  usageOf({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', usage: { output_tokens: 1 } } } }, calls, on)
  usageOf({ type: 'stream_event', parent_tool_use_id: 't1', event: { type: 'message_start', message: { id: 's1', usage: { output_tokens: 2 } } } }, calls, on)
  usageOf({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 812 } } }, calls, on)
  usageOf({ type: 'stream_event', parent_tool_use_id: 't1', event: { type: 'message_delta', usage: { output_tokens: 40 } } }, calls, on)
  usageOf({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } }, calls, on)
  assert.deepEqual(got, [{ call: 'm1', out: 1 }, { call: 's1', out: 2 }, { call: 'm1', out: 812 }, { call: 's1', out: 40 }])
})
