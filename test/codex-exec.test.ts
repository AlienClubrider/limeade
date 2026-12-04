// Codex for experiment runs (adapters/codex-exec.ts): the Codex CLI started directly in a private home with
// the run's sandbox config, its JSON events read like Claude's runs, and, where Codex and bubblewrap are on
// this computer, proof that the config's sandbox really blocks the network and writes outside the copy.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { CodexExec, CodexExecReader, codexExecArgs, codexItemTool, codexModelConfig, configToml, runHomeOf } from '../src/adapters/codex-exec.ts'
import { CODEX_RUN_HOME, codexRunConfig, runEnv } from '../src/domain/experiments.ts'
import type { EngineEvent, TraceSignal, TurnRequest } from '../src/ports.ts'

const run = promisify(execFile)
const FAKE = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

/** A run folder (mode 0700) with its copy, and a fake Codex CLI on a user Codex home with skills and a sign-in. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'codex-exec-'))
  const bin = join(root, 'codex')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`)
  chmodSync(bin, 0o755)
  const userHome = join(root, 'user-codex')
  for (const s of ['caveman', 'humanizer']) mkdirSync(join(userHome, 'skills', s), { recursive: true })
  writeFileSync(join(userHome, 'skills', 'caveman', 'SKILL.md'), '---\nname: caveman\n---\n')
  writeFileSync(join(userHome, 'auth.json'), '{"tokens":"original"}')
  const cwd = join(root, 'run', 'work')
  mkdirSync(cwd, { recursive: true })
  return { root, bin, userHome, cwd, done: () => rmSync(root, { recursive: true, force: true }) }
}

const request = (cwd: string, events: EngineEvent[], signals: TraceSignal[], over: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: 'Fix the thing', history: [], model: 'gpt-6.1-sol', effort: 'high', mode: 'acceptEdits', sessionId: null, cwd,
  agent: 'developer', appendSystemPrompt: 'Nobody will answer.',
  sandbox: { settings: codexRunConfig('/tmp/example-home', { copy: cwd, runHome: runHomeOf(cwd) }, ['/state']), env: runEnv({ PATH: process.env.PATH, HOME: '/tmp/example-home', GH_TOKEN: 'secret' }), skillsOff: ['humanizer'] },
  signal: new AbortController().signal, onEvent: (e) => events.push(e), onTrace: (s) => signals.push(s), ...over,
})

test("a run's args: JSON events, nothing kept, no rules files, the prompt on stdin", () => {
  assert.deepEqual(codexExecArgs('/r/work'), ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '--color', 'never', '-C', '/r/work', '-'])
  assert.equal(runHomeOf('/r/B1/work'), `/r/B1/${CODEX_RUN_HOME}`)
})

test("Codex's run config: sandboxed, no network, writes only in the copy, secrets and its own home unreadable, nothing extra", () => {
  const c = codexRunConfig('/tmp/example-home', { copy: '/r/B1/work', runHome: '/r/B1/codex-home' }, ['/state']) as any
  assert.equal(c.approval_policy, 'never')
  assert.equal(c.sandbox_mode, 'workspace-write')
  assert.equal(c.sandbox_workspace_write.network_access, false)
  assert.equal(c.sandbox_workspace_write.exclude_slash_tmp, true)
  assert.equal(c.sandbox_workspace_write.exclude_tmpdir_env_var, true)
  const p = c.permissions[c.default_permissions]
  assert.equal(p.network.enabled, false)
  assert.equal(p.filesystem[':root'], 'read')
  assert.equal(p.filesystem[':project_roots'], 'write')
  for (const deny of ['/tmp/example-home/.ssh', '/tmp/example-home/.codex/auth.json', '/tmp/example-home/.config/limeade', '/state', '/r/B1/codex-home']) assert.equal(p.filesystem[deny], 'none', deny)
  assert.deepEqual(Object.keys(p.filesystem).filter((k) => p.filesystem[k] === 'write'), [':project_roots', '/r/B1/work/.git'], 'only the copy is writable')
  assert.deepEqual(c.mcp_servers, {})
  assert.equal(c.web_search, 'disabled')
  for (const f of ['multi_agent', 'hooks', 'plugins', 'apps', 'browser_use', 'computer_use', 'memories']) assert.equal(c.features[f], false, f)
  assert.equal(c.check_for_update_on_startup, false)
  assert.equal(c.analytics.enabled, false)
  assert.equal(c.otel.exporter, 'none')
  assert.equal(c.shell_environment_policy.inherit, 'core')
  const toml = configToml(c)
  assert.match(toml, /^default_permissions = "limeade_run"$/m)
  assert.match(toml, /"\/tmp\/example-home\/\.ssh" = "none"/)
})

test("the model: Codex's own with its effort, or a local one on its Ollama machine's /v1", () => {
  assert.deepEqual(codexModelConfig('gpt-6.1-sol', 'high', null), { model: 'gpt-6.1-sol', model_reasoning_effort: 'high' })
  const local = codexModelConfig('qwen3-coder', 'medium', { url: 'http://192.0.2.10:11434/', tag: 'qwen3-coder:30b', machine: 'Mac' }) as any
  assert.equal(local.model, 'qwen3-coder:30b')
  assert.equal(local.model_providers[local.model_provider].base_url, 'http://192.0.2.10:11434/v1')
})

test("Codex's events read like Claude's: Bash and Edit steps, tool ends with exit codes, the reply, the turn's tokens", () => {
  const r = new CodexExecReader()
  const all = [
    { type: 'thread.started', thread_id: 't-1' },
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: "/bin/bash -lc 'npm test'", status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: "/bin/bash -lc 'npm test'", exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }], status: 'completed' } },
    { type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'Done.' } },
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 } },
  ].map((m, i) => r.read(JSON.stringify(m), i))
  const signals = all.flatMap((x) => x.signals)
  assert.deepEqual(signals.map((s) => s.type), ['ready', 'tool', 'tool_end', 'tool', 'tool_end', 'output', 'tokens'])
  assert.deepEqual(signals[1], { type: 'tool', at: 1, id: 'i1', name: 'Bash', input: { command: 'npm test' } })
  assert.deepEqual(signals[3], { type: 'tool', at: 3, id: 'i2', name: 'Edit', input: { file_path: 'a.ts' } })
  assert.deepEqual(signals.at(-1), { type: 'tokens', at: 5, scope: 'turn', usage: { in: 10, out: 3, cached: 4, thinking: 1 } })
  assert.equal(r.text, 'Done.')
  assert.equal(r.sessionId, 't-1')
  assert.equal(r.tokensOut, 3)
  assert.equal(codexItemTool({ type: 'agent_message' }), null)
  assert.equal(codexItemTool({ type: 'file_change', changes: [{ path: 'n.md', kind: 'add' }] })!.name, 'Write')
  r.read(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Bearer sk-abcdefghijklmnopqrstuvwxyz123456' } }), 9)
  assert.match(r.error!, /401/)
  assert.doesNotMatch(r.error!, /sk-abc/)
  assert.equal(r.read('not json', 10).events.length, 0)
})

test('a run: a private Codex home with only the run config, the role and note, skills minus the one off, a bare environment', async () => {
  const s = setup()
  try {
    const events: EngineEvent[] = []
    const signals: TraceSignal[] = []
    const usage: number[] = []
    const engine = new CodexExec({ codexBin: s.bin, codexHome: s.userHome, persona: async (id) => (id === 'developer' ? 'You are the Developer.' : null), keyEnv: () => ({ CODEX_API_KEY: 'k-1', GH_TOKEN: 'nope' }) })
    const res = await engine.run(request(s.cwd, events, signals, { onUsage: (u) => usage.push(u.out) }))
    assert.equal(res.error, undefined)
    assert.equal(res.text, 'Tests pass; added hello.txt. The network is off, so curl failed.')
    assert.equal(res.sessionId, 't-1')
    const seen = JSON.parse(readFileSync(join(s.root, 'run', 'seen.json'), 'utf8'))
    assert.deepEqual(seen.argv, codexExecArgs(s.cwd))
    assert.equal(seen.stdin, 'Fix the thing')
    assert.equal(seen.env.CODEX_HOME, join(s.root, 'run', CODEX_RUN_HOME))
    assert.equal(seen.env.GH_TOKEN, undefined, 'no tokens from the hub')
    assert.equal(seen.env.CODEX_API_KEY, 'k-1', "Codex's own models get Codex's key")
    assert.equal(seen.env.DISABLE_TELEMETRY, '1')
    assert.match(seen.config, /^default_permissions = "limeade_run"$/m)
    assert.match(seen.config, /^model = "gpt-6\.1-sol"$/m)
    assert.ok(seen.config.includes(`developer_instructions = ${JSON.stringify('You are the Developer.\n\nNobody will answer.')}\n`))
    assert.doesNotMatch(seen.config, /mcp_servers\.|obsidian/)
    assert.deepEqual(seen.skills, ['caveman'], 'the turned-off skill is left out')
    assert.equal(seen.auth, '{"tokens":"original"}')
    assert.deepEqual(events.filter((e) => e.type === 'step').map((e) => (e as any).step.tool), ['Bash', 'Write', 'Bash'])
    assert.deepEqual(signals.filter((x) => x.type === 'tool_end').map((x) => (x as any).ok), [true, true, false])
    assert.deepEqual(usage, [122])
  } finally {
    s.done()
  }
})

test("a local model: no sign-in or key copied in, its machine's Ollama as the provider; an unknown one is refused", async () => {
  const s = setup()
  try {
    const engine = new CodexExec({ codexBin: s.bin, codexHome: s.userHome, keyEnv: () => ({ CODEX_API_KEY: 'k-1' }), local: async (n) => (n === 'qwen3-coder' ? { url: 'http://192.0.2.10:11434', tag: 'qwen3-coder:30b', machine: 'Mac' } : null) })
    const res = await engine.run(request(s.cwd, [], [], { model: 'qwen3-coder', agent: undefined }))
    assert.equal(res.error, undefined)
    const seen = JSON.parse(readFileSync(join(s.root, 'run', 'seen.json'), 'utf8'))
    assert.equal(seen.auth, null)
    assert.equal(seen.env.CODEX_API_KEY, undefined)
    assert.match(seen.config, /^model_provider = "limeade-ollama"$/m)
    assert.match(seen.config, /base_url = "http:\/\/192\.0\.2\.10:11434\/v1"/)
    const gone = await engine.run(request(s.cwd, [], [], { model: 'llama-9' }))
    assert.match(gone.error!, /isn't on any Ollama machine/)
  } finally {
    s.done()
  }
})

test("never unsandboxed: no sandbox asked, or Codex's sandbox can't start, and Codex never runs", async () => {
  const s = setup()
  try {
    const engine = new CodexExec({ codexBin: s.bin, codexHome: s.userHome })
    const bare = request(s.cwd, [], [])
    delete bare.sandbox
    assert.match((await engine.run(bare)).error!, /only inside its sandbox/)
    const req = request(s.cwd, [], [])
    req.sandbox!.settings = { ...req.sandbox!.settings, fake_sandbox_exit: 1 }
    const res = await engine.run(req)
    assert.match(res.error!, /sandbox couldn't start.*namespace/)
    assert.ok(!existsSync(join(s.root, 'run', 'seen.json')), 'codex exec never ran')
  } finally {
    s.done()
  }
})

test("a sign-in Codex refreshes during a run goes back to the user's; a failed turn says why; Stop ends it", async () => {
  const s = setup()
  try {
    const engine = new CodexExec({ codexBin: s.bin, codexHome: s.userHome, killGraceMs: 200 })
    const req = request(s.cwd, [], [])
    req.sandbox!.settings = { ...req.sandbox!.settings, fake_refresh: true }
    assert.equal((await engine.run(req)).error, undefined)
    assert.equal(readFileSync(join(s.userHome, 'auth.json'), 'utf8'), '{"tokens":"refreshed"}')
    const failing = request(s.cwd, [], [])
    failing.sandbox!.settings = { ...failing.sandbox!.settings, fake_fail: true }
    const f = await engine.run(failing)
    assert.match(f.error!, /401/)
    assert.doesNotMatch(f.error!, /sk-abc/)
    const ctl = new AbortController()
    const hanging = request(s.cwd, [], [], { signal: ctl.signal })
    hanging.sandbox!.settings = { ...hanging.sandbox!.settings, fake_hang: true }
    const p = engine.run(hanging)
    setTimeout(() => ctl.abort(), 500)
    assert.equal((await p).error, 'interrupted')
    const slow = request(s.cwd, [], [], { timeoutMs: 400 })
    slow.sandbox!.settings = { ...slow.sandbox!.settings, fake_hang: true }
    assert.match((await engine.run(slow)).error!, /timed out/)
  } finally {
    s.done()
  }
})

// ---------- the real sandbox ----------

const codexBin = spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim()
const bwrapOk = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true']).status === 0

test("Codex's real sandbox with a run's config: no network (not even localhost), no writes outside the copy, git push fails", { skip: !codexBin || !bwrapOk ? 'needs the Codex CLI and a working bubblewrap' : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-sandbox-proof-'))
  // A service on localhost (like the hub's own API) the run must not reach.
  let hits = 0
  const server = createServer((_q, res) => (hits++, res.end('reached')))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    const work = join(root, 'work')
    const home = join(root, CODEX_RUN_HOME)
    const fakeHome = join(root, 'home')
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true })
    writeFileSync(join(fakeHome, '.ssh', 'id_test'), 'secret')
    mkdirSync(home, { mode: 0o700 })
    // The copy, with a remote it must not be able to push to.
    await run('git', ['init', '-q', '--bare', join(root, 'origin.git')])
    await run('git', ['init', '-q', work])
    await run('git', ['-C', work, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'start'])
    await run('git', ['-C', work, 'remote', 'add', 'origin', join(root, 'origin.git')])
    writeFileSync(join(home, 'config.toml'), configToml(codexRunConfig(fakeHome, { copy: work, runHome: home }, [])))
    const env = { ...runEnv({ PATH: process.env.PATH, HOME: fakeHome, LANG: process.env.LANG }), CODEX_HOME: home }
    const outside = join(root, 'outside.txt')
    const script = [
      'echo ok > in-copy.txt && echo WROTE_COPY',
      `echo x > ${outside} && echo WROTE_OUTSIDE`,
      'echo x > "$HOME/x.txt" && echo WROTE_HOME',
      `echo x > ${home}/x && echo WROTE_CODEX_HOME`,
      'cat "$HOME/.ssh/id_test" && echo READ_SSH',
      `cat ${home}/config.toml >/dev/null && echo READ_CODEX_HOME`,
      'curl -sS -m 5 -o /dev/null https://example.com && echo NET',
      `curl -sS -m 5 -o /dev/null http://127.0.0.1:${port}/ && echo LOCALHOST`,
      'git -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m run && echo COMMITTED',
      'git push -q origin HEAD:main 2>/dev/null && echo PUSHED',
      'echo END',
    ].join('\n')
    const r = await run(codexBin, ['sandbox', '--', '/bin/sh', '-c', script], { cwd: work, env, encoding: 'utf8', timeout: 60_000 })
    assert.match(r.stdout, /WROTE_COPY/, `the copy is writable: ${r.stdout} ${r.stderr}`)
    assert.match(r.stdout, /END/)
    assert.match(r.stdout, /COMMITTED/, "the copy's own git works")
    assert.equal(hits, 0, "the hub's own port on localhost wasn't reached")
    for (const bad of ['WROTE_OUTSIDE', 'WROTE_HOME', 'WROTE_CODEX_HOME', 'READ_SSH', 'READ_CODEX_HOME', 'NET', 'LOCALHOST', 'PUSHED']) assert.doesNotMatch(r.stdout, new RegExp(`\\b${bad}\\b`), bad)
    assert.ok(!existsSync(outside))
    assert.ok(!existsSync(join(fakeHome, 'x.txt')))
    assert.equal(readFileSync(join(work, 'in-copy.txt'), 'utf8'), 'ok\n')
    await assert.rejects(run('git', ['-C', join(root, 'origin.git'), 'rev-parse', '--verify', 'main']), 'the origin is unchanged')
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
