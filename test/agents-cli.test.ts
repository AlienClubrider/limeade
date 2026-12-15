// `limeade agents` (the setup helper's command) against a real hub with an agent registry, and the shipped
// skill and example plugin.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { createHub } from '../src/adapters/http.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { RegistryAcp, probeAcp } from '../src/adapters/registry-acp.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import { Conversations } from '../src/app/conversations.ts'
import { capabilityLines, definitionFrom, parseAgentArgs, problemLines, testText, UsageError } from '../src/cli/agents.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const CLI = fileURLToPath(new URL('../src/cli/agents.ts', import.meta.url))
const KEY = 'cli-test-key'

test('arguments: --json alone asks for JSON output, with a value it is the definition', () => {
  assert.deepEqual(parseAgentArgs(['gemini', '--json']), { words: ['gemini'], flags: { json: '' } })
  assert.deepEqual(parseAgentArgs(['--json', '{"id":"x"}', '--test', '--replace']), { words: [], flags: { json: '{"id":"x"}', test: '1', replace: '1' } })
  assert.deepEqual(parseAgentArgs(['--json', '--test']).flags, { json: '', test: '1' })
  assert.throws(() => parseAgentArgs(['--file']), UsageError)
  assert.deepEqual(definitionFrom({ file: 'd.json' }, () => '{"id":"a"}'), { id: 'a' })
  assert.throws(() => definitionFrom({}), /--file <def.json> or --json/)
  assert.throws(() => definitionFrom({ json: '{ nope' }), /isn't valid JSON/)
})

test('problems print one per line as <path>: <message>; unsupported features are spelled out', () => {
  assert.deepEqual(problemLines([
    { path: 'command', message: 'command is required', level: 'error' },
    { path: 'env.K', message: '${K} isn\'t set', level: 'warning' },
    { path: '', message: 'not valid JSON', level: 'error' },
  ]), ['command: command is required', "warning env.K: ${K} isn't set", '(file): not valid JSON'])
  const lines = capabilityLines({ capabilities: {
    streaming: { supported: true, source: 'built-in' },
    sessions: { supported: false, source: 'discovered', note: 'Doesn\'t keep sessions' },
    images: { supported: null, source: 'unknown', note: 'Run the connection test to find out' },
  } as any })
  assert.equal(lines.length, 3)
  assert.match(lines[0]!, /Streams its reply\s+yes$/)
  assert.match(lines[1]!, /Keeps sessions\s+NOT SUPPORTED · Doesn't keep sessions/)
  assert.match(lines[2]!, /Takes photos\s+unknown/)
  assert.match(testText({ ok: false, steps: [{ step: 'start', ok: false, detail: "'x' isn't installed", ms: 0 }] }), /FAILED\.\n  FAIL start\s+'x' isn't installed$/)
})

/** A hub with only the agent registry, in a throwaway folder; the CLI talks to it as the Assistant would. */
async function hubWithRegistry() {
  const root = tempDir('agents-cli-')
  const config = join(root, 'config')
  const state = join(root, 'state')
  mkdirSync(join(state, 'turns'), { recursive: true })
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'key'), KEY)
  const fakeEnv = { FAKE_AGENT_DIR: join(root, 'agent'), FAKE_AGENT_SESSIONS: 'none' }
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(config, 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(config, 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: () => undefined,
    folder: (p) => (p.startsWith('/') && existsSync(p) ? p : null),
    acp: (o) => new RegistryAcp({
      def: o.def, bin: o.bin, agentEnv: o.env, discovered: o.discovered, remember: o.remember,
      cwd: root, turnsDir: join(state, 'turns'), turnTimeoutMs: 60_000, killGraceMs: 500, env: fakeEnv,
      persona: async () => null,
    }),
    probe: (o) => probeAcp({ ...o, env: { ...process.env, ...fakeEnv, ...o.env }, dir: state, timeoutMs: 10_000 }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [{ id: 'claude', name: 'Claude Code', installed: true }],
  })
  const noFleet = { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} }
  const notices = { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) }
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} },
    notices,
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: noFleet,
    fleetMode: { get: async () => 'claude-app', set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
  })
  const hub = createHub({
    key: KEY, conversations, notices,
    fleetMode: { get: async () => 'claude-app', set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    registry, version: 't', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const env = { ...process.env, LIMEADE_HUB: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, LIMEADE_CONFIG: config }
  /** Runs `limeade agents …`; never throws, so exit codes can be checked. */
  const cli = (args: string[], input?: string) => new Promise<{ code: number; out: string; err: string }>((done) => {
    const child = execFile(process.execPath, [CLI, ...args], { env }, (err, out, errOut) => done({ code: (err as any)?.code ?? 0, out, err: errOut }))
    if (input !== undefined) child.stdin!.end(input)
  })
  return { root, config, state, hub, cli }
}

test('the Assistant adds, tests, turns off and removes an agent with `limeade agents`, checked like Settings', async () => {
  const w = await hubWithRegistry()
  try {
    const def = { id: 'fake', name: 'Fake Agent', transport: 'acp', command: process.execPath, args: [FAKE], modes: { ask: 'careful', acceptEdits: 'edits', auto: 'yolo' } }

    // A definition with a key in it is refused, with the fix, and nothing is written.
    const withKey = await w.cli(['check', '--json', JSON.stringify({ ...def, env: { API_KEY: 'plain-secret' } })])
    assert.equal(withKey.code, 2)
    assert.match(withKey.out, /^env\.API_KEY: don't put the key in the file.*"\$\{API_KEY\}"/m)
    const refused = await w.cli(['add', '--json', JSON.stringify({ ...def, comand: 'x' })])
    assert.equal(refused.code, 2)
    assert.match(refused.out, /comand: unknown field 'comand': did you mean 'command'\?/)
    assert.ok(!existsSync(join(w.config, 'agents', 'fake.json')))

    // Added from stdin and tested: what it can't do is said plainly.
    const added = await w.cli(['add', '--file', '-', '--test'], JSON.stringify(def))
    assert.equal(added.code, 0, added.out + added.err)
    assert.match(added.out, /^Added fake/m)
    assert.match(added.out, /Connection test passed\.\n  ok\s+config/)
    assert.match(added.out, /ok\s+initialize\s+fake-agent 0\.1\.0/)
    assert.match(added.out, /Keeps sessions\s+NOT SUPPORTED/)
    assert.match(added.out, /Its modes: careful, edits, yolo/)
    assert.ok(existsSync(join(w.config, 'agents', 'fake.json')))

    // A second add needs --replace.
    assert.equal((await w.cli(['add', '--json', JSON.stringify(def)])).code, 2)
    const renamed = await w.cli(['add', '--json', JSON.stringify({ ...def, name: 'Renamed' }), '--replace'])
    assert.equal(renamed.code, 0, renamed.err)
    assert.match(renamed.out, /^Changed fake/m)

    const list = await w.cli(['list'])
    assert.match(list.out, /^claude\s+built in\s+Claude Code$/m)
    assert.match(list.out, /^fake\s+ready\s+Renamed$/m)
    const shown = JSON.parse((await w.cli(['show', 'fake', '--json'])).out)
    assert.equal(shown.definition.name, 'Renamed')

    assert.match((await w.cli(['disable', 'fake'])).out, /fake is off/)
    assert.match((await w.cli(['list'])).out, /^fake\s+off/m)
    assert.match((await w.cli(['enable', 'fake'])).out, /fake is on$/m)

    // A broken command: added with a warning, and the test fails (exit 1) saying why.
    await w.cli(['add', '--json', JSON.stringify({ id: 'gone', name: 'Gone', transport: 'acp', command: '/nope/agent' })])
    const failed = await w.cli(['test', 'gone'])
    assert.equal(failed.code, 1)
    assert.match(failed.out, /Connection test FAILED/)

    // Built-ins are left alone, in plain words.
    const builtIn = await w.cli(['remove', 'claude'])
    assert.equal(builtIn.code, 1)
    assert.match(builtIn.err, /built into Limeade/)

    const removed = await w.cli(['remove', 'fake'])
    assert.equal(removed.code, 0)
    assert.ok(!existsSync(join(w.config, 'agents', 'fake.json')))
    assert.equal((await w.cli(['show', 'fake'])).code, 1)
    assert.equal((await w.cli(['frobnicate'])).code, 2)
  } finally {
    w.hub.close()
  }
})

test('the setup skill ships with Limeade and the example plugin matches the tested one', () => {
  const skill = readFileSync(new URL('../defaults/skills/limeade-agents/SKILL.md', import.meta.url), 'utf8')
  // The Assistant uses its tools; what only the command does stays in the skill.
  for (const tool of ['`runtimes`', '`runtime_set`', '`add`', '`replace`', '`test`', '`enable`']) assert.ok(skill.includes(tool), tool)
  for (const cmd of ['check', 'test', 'remove', 'mcp']) assert.match(skill, new RegExp(`\\{\\{limeade\\}\\} agents ${cmd}`))
  assert.match(skill, /never in the chat/)
  // Rarely needed detail sits behind `agents help <topic>`, out of the skill's context, and stays generic.
  for (const topic of ['steering', 'sandbox', 'lean']) {
    assert.match(skill, new RegExp(`\\{\\{limeade\\}\\} agents help ${topic}`))
    const text = readFileSync(new URL(`../defaults/skills/limeade-agents/${topic}.md`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /homelab|\{\{|\/home\/|\/Users\//i)
  }
  assert.ok(skill.length < 12_000, `limeade-agents is ${skill.length} characters`)
  assert.equal(
    readFileSync(new URL('../defaults/agent-adapters/echo-cli/index.mjs', import.meta.url), 'utf8'),
    readFileSync(new URL('./fixtures/agent-adapters/echo-cli/index.mjs', import.meta.url), 'utf8'),
  )
})
