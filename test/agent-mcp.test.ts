// Issue #23: added agents get MCP servers picked from Limeade's MCP list, handed over in every session/new,
// resume and load, keys filled in only inside the turn; whatever can't be handed over stops the turn plainly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { agentTransports, fillKeys, serverStatus, toAcpMcp, unsupportedFor, type AgentTransports } from '../src/domain/agent-mcp.ts'
import { checkDefinition, type AgentDefinition } from '../src/domain/agent-registry.ts'
import type { McpServer } from '../src/domain/shared-config.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { checkMcpServer } from '../src/adapters/mcp-check.ts'
import { RegistryAcp, probeAcp } from '../src/adapters/registry-acp.ts'
import { createHub } from '../src/adapters/http.ts'
import { AgentMcp, type SharedMcp } from '../src/app/agent-mcp.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import { Conversations } from '../src/app/conversations.ts'
import { mcpText } from '../src/cli/agents.ts'
import type { TurnRequest } from '../src/ports.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_MCP = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url))
const CLI = fileURLToPath(new URL('../src/cli/agents.ts', import.meta.url))
const KEY = 'mcp-test-key'
const fakeDef = (over: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id: 'fake', name: 'Fake Agent', transport: 'acp', command: process.execPath, args: [FAKE],
  modes: { ask: 'careful', acceptEdits: 'edits', auto: 'yolo' }, ...over,
})

const GITHUB: McpServer = { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { MCP_TOKEN: '${GH_TOKEN}' } }
const REMOTE: McpServer = { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' } }
const EVENTS: McpServer = { type: 'sse', url: 'http://127.0.0.1:9/sse' }
const SECRETS = { GH_TOKEN: 'gh-secret-0001', REMOTE_TOKEN: 'rt-secret-0002' }

// ---------- the rules ----------

test("a definition picks MCP servers by id only; plugin agents can't take them", () => {
  assert.deepEqual(checkDefinition(fakeDef({ mcpServers: ['github', 'remote'] })), [])
  const bad = checkDefinition({ ...fakeDef(), mcpServers: ['github', 'github', { command: 'x' }] })
  assert.deepEqual(bad.map((p) => p.path), ['mcpServers.1', 'mcpServers.2'])
  assert.match(bad[1]!.message, /server id from the MCP page.*no settings or keys/)
  assert.match(checkDefinition({ ...fakeDef(), mcpServers: 'github' })[0]!.message, /a list of MCP server ids/)
  const plugin = checkDefinition({ id: 'p', name: 'P', transport: 'adapter', adapter: 'x', mcpServers: ['github'] })
  assert.match(plugin.find((p) => p.path === 'mcpServers')!.message, /plugin agents don't take MCP servers/)
})

test("a server's state for an agent: unsupported transport, missing key and gone are said plainly", () => {
  const known = agentTransports({ mcpCapabilities: { http: true } })
  assert.deepEqual(known, { stdio: true, http: true, sse: false })
  assert.deepEqual(agentTransports(null), { stdio: true, http: null, sse: null })
  const has = (n: string) => n === 'GH_TOKEN'
  const st = (id: string, server: McpServer | undefined, transports: AgentTransports = known) => serverStatus({ agent: 'Fake Agent', id, selected: true, ...(server ? { server } : {}), transports, has })
  assert.equal(st('github', GITHUB).state, 'ready')
  assert.deepEqual(st('github', GITHUB).keys, [{ name: 'GH_TOKEN', set: true }])
  const sse = st('events', EVENTS)
  assert.equal(sse.state, 'unsupported')
  assert.match(sse.problems[0]!, /Fake Agent doesn't take SSE MCP servers, so it can't use events/)
  const remote = st('remote', REMOTE)
  assert.equal(remote.state, 'needs-key')
  assert.match(remote.problems[0]!, /remote needs REMOTE_TOKEN: save it on the MCP page/)
  assert.equal(st('remote', REMOTE, agentTransports(null)).state, 'needs-key')
  assert.equal(serverStatus({ agent: 'A', id: 'r', selected: false, server: { url: 'https://x' }, transports: agentTransports(null), has }).state, 'unknown')
  assert.equal(st('helper', { url: 'https://x', headersHelper: 'get-token' }).state, 'unsupported')
  const gone = st('old', undefined)
  assert.equal(gone.state, 'missing')
  assert.match(gone.problems[0]!, /isn't on Limeade's MCP list any more/)
  const failed = serverStatus({ agent: 'A', id: 'github', selected: true, server: GITHUB, transports: known, has, check: { ok: false, detail: 'it stopped', ms: 1, at: 'now' } })
  assert.equal(failed.state, 'failed')
})

test("ACP's shape, keys filled in only from the turn's environment", () => {
  const acp = [toAcpMcp('github', GITHUB, '/bin/node'), toAcpMcp('remote', REMOTE)]
  assert.deepEqual(acp[0], { name: 'github', command: '/bin/node', args: [FAKE_MCP], env: [{ name: 'MCP_TOKEN', value: '${GH_TOKEN}' }] })
  assert.deepEqual(acp[1], { type: 'http', name: 'remote', url: REMOTE.url, headers: [{ name: 'Authorization', value: 'Bearer ${REMOTE_TOKEN}' }] })
  const filled = fillKeys(acp, { GH_TOKEN: 'a' })
  assert.equal((filled.servers[0] as any).env[0].value, 'a')
  assert.deepEqual(filled.missing, ['REMOTE_TOKEN'])
  assert.equal(unsupportedFor('Fake', acp, { mcpCapabilities: { http: true } }), null)
  assert.match(unsupportedFor('Fake', acp, {})!, /Fake doesn't take HTTP MCP servers, so it can't use remote/)
})

// ---------- turns ----------

function world(o: { agentEnv?: Record<string, string>; keys?: Record<string, string>; servers?: Record<string, McpServer> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-mcp-test-'))
  const config = join(root, 'config')
  const state = join(root, 'state')
  const agentDir = join(root, 'agent')
  const turnsDir = join(state, 'turns')
  mkdirSync(turnsDir, { recursive: true })
  const keys = { ...(o.keys ?? {}) }
  const servers = { github: GITHUB, remote: REMOTE, events: EVENTS, ...(o.servers ?? {}) }
  const fakeEnv = { FAKE_AGENT_DIR: agentDir, ...(o.agentEnv ?? {}) }
  const mcp = new AgentMcp({
    servers: async (): Promise<SharedMcp[]> => Object.entries(servers).map(([id, server]) => ({ id, server, from: 'claude', description: id })),
    keyValue: (n) => keys[n],
    which: (c) => (c.startsWith('/') ? c : null),
    probe: (s) => checkMcpServer(s, { timeoutMs: 5_000 }),
  })
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(config, 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(config, 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: (n) => keys[n],
    folder: (p) => (p.startsWith('/') && existsSync(p) ? p : null),
    acp: (a) => new RegistryAcp({
      def: a.def, bin: a.bin, agentEnv: a.env, discovered: a.discovered, remember: a.remember, mcp: a.mcp,
      cwd: root, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: fakeEnv,
    }),
    probe: (p) => probeAcp({ ...p, env: { ...process.env, ...fakeEnv, ...p.env }, dir: state, timeoutMs: 10_000 }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [{ id: 'claude', name: 'Claude Code', installed: true }],
    mcp,
  })
  const log = () => (existsSync(join(agentDir, 'log.jsonl')) ? readFileSync(join(agentDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  return { root, config, state, turnsDir, registry, mcp, log, keys, servers }
}

const turn = (over: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: 'hello', history: [], model: 'default', effort: 'medium', mode: 'ask', sessionId: null,
  signal: new AbortController().signal, onEvent: () => {}, ...over,
})

/** Every file under a folder, as text. */
function allText(dir: string): string {
  let out = ''
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, f)
    if (statSync(p).isFile()) out += readFileSync(p, 'utf8')
  }
  return out
}

test('an agent without MCP servers opens its sessions exactly as before', async () => {
  const w = world()
  await w.registry.create(fakeDef())
  const r = await (await w.registry.engine('fake'))!.run(turn())
  assert.equal(r.error, undefined)
  assert.deepEqual(w.log().find((m) => m.method === 'session/new').params.mcpServers, [])
})

test('picked servers go to session/new and again to session/load, keys filled in and never written to the turn files', async () => {
  const w = world({ agentEnv: { FAKE_AGENT_MCP: 'http' }, keys: SECRETS })
  await w.registry.create(fakeDef({ mcpServers: ['github', 'remote'] }))
  const engine = (await w.registry.engine('fake'))!
  // What's on disk while the turn runs (its folder goes when it ends).
  let during = ''
  const first = await engine.run(turn({ onEvent: (e) => { if (e.type === 'text' && !during) during = allText(w.turnsDir) } }))
  assert.equal(first.error, undefined)
  const opened = w.log().find((m) => m.method === 'session/new').params.mcpServers
  assert.deepEqual(opened, [
    { name: 'github', command: process.execPath, args: [FAKE_MCP], env: [{ name: 'MCP_TOKEN', value: SECRETS.GH_TOKEN }] },
    { type: 'http', name: 'remote', url: REMOTE.url, headers: [{ name: 'Authorization', value: `Bearer ${SECRETS.REMOTE_TOKEN}` }] },
  ])
  const second = await engine.run(turn({ prompt: 'again', sessionId: first.sessionId }))
  assert.equal(second.error, undefined)
  assert.deepEqual(w.log().find((m) => m.method === 'session/load').params.mcpServers, opened)
  // Keys reach the agent, never a file Limeade writes (the definition, the turn's files).
  const written = allText(w.config) + during
  assert.match(during, /"keeper":true/, 'the turn files were read while it ran')
  // What the hub hands the turn (written to its spec file) holds references; only the turn fills them in.
  const handed = await w.mcp.forTurn((await w.registry.get('fake')).definition!, null) as any
  assert.equal(handed.servers[0].env[0].value, '${GH_TOKEN}')
  assert.equal(handed.servers[1].headers[0].value, 'Bearer ${REMOTE_TOKEN}')
  assert.ok(!written.includes(SECRETS.GH_TOKEN) && !written.includes(SECRETS.REMOTE_TOKEN))
  assert.match(readFileSync(join(w.config, 'agents', 'fake.json'), 'utf8'), /"mcpServers": \[\s*"github",\s*"remote"\s*\]/)
})

test("a transport the agent doesn't take stops the turn before a session opens, known or not yet known", async () => {
  const w = world({ keys: SECRETS })
  await w.registry.create(fakeDef({ mcpServers: ['remote'] }))
  // Not tested yet: the turn itself finds out from the agent.
  const r = await (await w.registry.engine('fake'))!.run(turn())
  assert.match(r.error!, /Fake Agent doesn't take HTTP MCP servers, so it can't use remote: untick it in Fake Agent.s MCP servers \(Settings › Coding agents\)/)
  assert.ok(!w.log().some((m) => m.method === 'session/new' || m.method === 'session/prompt'))
  // Now known: it's said before the agent even starts, and in the agent list.
  await w.registry.test('fake')
  const entry = await w.registry.get('fake')
  assert.ok(entry.problems.some((p) => p.path === 'mcpServers.0' && p.level === 'warning' && /doesn't take HTTP/.test(p.message)))
  const before = w.log().length
  const again = await (await w.registry.engine('fake'))!.run(turn())
  assert.match(again.error!, /Fake Agent can't start with its MCP servers: Fake Agent doesn't take HTTP/)
  assert.equal(w.log().length, before)
})

test("a missing key or a server gone from the list stops the turn with the fix, and the agent isn't started", async () => {
  const w = world({ agentEnv: { FAKE_AGENT_MCP: 'http' } })
  await w.registry.create(fakeDef({ mcpServers: ['github'] }))
  const r = await (await w.registry.engine('fake'))!.run(turn())
  assert.match(r.error!, /github needs GH_TOKEN: save it on the MCP page \(keys\)/)
  assert.deepEqual(w.log(), [])
  w.keys.GH_TOKEN = 'x'
  delete (w.servers as Record<string, McpServer>).github
  const gone = await (await w.registry.engine('fake'))!.run(turn())
  assert.match(gone.error!, /github isn't on Limeade's MCP list any more: add it back on the MCP page, or untick it for Fake Agent/)
})

test('picking servers: only ids on the list; built-ins and plugin agents are refused; none takes the field out', async () => {
  const w = world({ keys: SECRETS })
  await w.registry.create(fakeDef())
  const v = await w.registry.setMcp('fake', ['github'])
  assert.deepEqual(v.selected, ['github'])
  assert.deepEqual(v.servers.map((s) => [s.id, s.selected, s.state]), [['events', false, 'unknown'], ['github', true, 'ready'], ['remote', false, 'unknown']])
  await assert.rejects(w.registry.setMcp('fake', ['github', 'nope']), (e: any) => e.status === 400 && /nope isn't on Limeade's MCP list/.test(e.message) && e.problems[0].path === 'mcpServers.1')
  await assert.rejects(w.registry.setMcp('fake', 'github'), (e: any) => e.status === 400)
  await assert.rejects(w.registry.mcp('claude'), (e: any) => e.status === 403 && /the MCP page/.test(e.message))
  await assert.rejects(w.registry.mcp('ghost'), (e: any) => e.status === 404)
  mkdirSync(join(w.config, 'agents'), { recursive: true })
  writeFileSync(join(w.config, 'agents', 'plug.json'), JSON.stringify({ id: 'plug', name: 'Plug', transport: 'adapter', adapter: 'x' }))
  await assert.rejects(w.registry.mcp('plug'), (e: any) => e.status === 400 && /plugin agents don't take MCP servers/.test(e.message))
  // Unchanged otherwise, and [] removes the field.
  const def = (await w.registry.get('fake')).definition!
  assert.equal(def.name, 'Fake Agent')
  await w.registry.setMcp('fake', [])
  assert.equal('mcpServers' in (await w.registry.get('fake')).definition!, false)
})

test('checking connections: a stdio server gets its key, a refused key and an unreachable server say so', async () => {
  let answer = 401
  const remote = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (answer !== 200) return res.writeHead(answer).end()
      assert.equal(req.headers.authorization, `Bearer ${SECRETS.REMOTE_TOKEN}`)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: { serverInfo: { name: 'remote-mcp' } } }))
    })
  })
  await new Promise<void>((r) => remote.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`
    const w = world({ agentEnv: { FAKE_AGENT_MCP: 'http' }, keys: SECRETS, servers: { remote: { ...REMOTE, url }, down: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } })
    await w.registry.create(fakeDef({ mcpServers: ['github', 'remote', 'down'] }))
    let v = await w.registry.checkMcp('fake')
    const by = (id: string) => v.servers.find((s) => s.id === id)!
    assert.equal(by('github').check?.ok, true)
    assert.match(by('github').check!.detail, /answered MCP's initialize \(fake-mcp token=yes\)/)
    assert.equal(by('remote').state, 'failed')
    assert.match(by('remote').check!.detail, /refused the key \(HTTP 401\)/)
    assert.match(by('down').check!.detail, /couldn't reach 127\.0\.0\.1:9/)
    assert.equal(by('events').check, null)
    answer = 200
    v = await w.registry.checkMcp('fake')
    assert.equal(by('remote').state, 'unknown') // ok now; whether the agent takes HTTP is found by its test
    assert.match(by('remote').check!.detail, /\(remote-mcp\)/)
  } finally {
    remote.close()
  }
})

// ---------- the Assistant's way in ----------

test('`limeade agents mcp` lists, picks, adds, removes and checks servers through the hub', async () => {
  const w = world({ keys: SECRETS })
  await w.registry.create(fakeDef())
  const cfgDir = join(w.root, 'cli')
  mkdirSync(cfgDir)
  writeFileSync(join(cfgDir, 'key'), KEY)
  const notices = { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) }
  const noFleet = { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} }
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} }, notices,
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: noFleet, fleetMode: { get: async () => 'claude-app', set: async () => {} }, claudeVersions: { get: () => ({}), set: async () => {} }, defaultChatModel: 'local:m',
  })
  const hub = createHub({
    key: KEY, conversations, notices,
    fleetMode: { get: async () => 'claude-app', set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    registry: w.registry, version: 't', log: () => {},
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const env = { ...process.env, LIMEADE_HUB: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, LIMEADE_CONFIG: cfgDir }
  const cli = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(process.execPath, [CLI, 'mcp', ...args], { env }, (err, out, errOut) => done({ code: (err as any)?.code ?? 0, out, err: errOut }))
  })
  try {
    const none = await cli(['fake'])
    assert.equal(none.code, 0, none.err)
    assert.match(none.out, /stdio yes, http unknown, sse unknown/)
    assert.match(none.out, /no MCP servers from Limeade \(its own MCP setup still applies\)/)
    assert.match(none.out, /\[ \] github\s+stdio ready/)
    const set = await cli(['fake', 'set', 'github'])
    assert.equal(set.code, 0, set.err)
    assert.match(set.out, /\[x\] github\s+stdio ready/)
    const added = await cli(['fake', 'add', 'events'])
    assert.equal(added.code, 0) // not known yet whether it takes SSE: that's not an error
    assert.deepEqual(JSON.parse((await cli(['fake', '--json'])).out).selected, ['github', 'events'])
    await w.registry.test('fake') // now it's known: no SSE
    const unsupported = await cli(['fake'])
    assert.equal(unsupported.code, 1)
    assert.match(unsupported.out, /\[x\] events\s+sse\s+NOT SUPPORTED/)
    assert.match(unsupported.out, /doesn't take SSE MCP servers/)
    assert.equal((await cli(['fake', 'remove', 'events'])).code, 0)
    const checked = await cli(['fake', 'check'])
    assert.equal(checked.code, 0, checked.out)
    assert.match(checked.out, /last check ok: it answered MCP's initialize/)
    const unknown = await cli(['fake', 'add', 'nope'])
    assert.equal(unknown.code, 1)
    assert.match(unknown.err, /nope isn't on Limeade's MCP list/)
    assert.match((await cli(['claude'])).err, /built into Limeade/)
    assert.match(mcpText({ agent: 'a', name: 'A', transports: { stdio: true, http: false, sse: null }, selected: [], servers: [] }), /http no, sse unknown/)
  } finally {
    hub.close()
  }
})

test("an MCP list that can't be read (Codex failing) is a warning and a stopped turn, never a broken agent list", async () => {
  const mcp = new AgentMcp({
    servers: async () => { throw new Error('codex mcp list failed') },
    keyValue: () => undefined, which: () => null, probe: async () => ({ ok: true, detail: '' }),
  })
  const def = fakeDef({ mcpServers: ['github'] })
  assert.deepEqual(await mcp.warnings(def, null), [{ path: 'mcpServers', level: 'warning', message: "couldn't read the MCP page's servers: codex mcp list failed" }])
  assert.deepEqual(await mcp.forTurn(def, null), { error: "Fake Agent can't start with its MCP servers: couldn't read the MCP page's servers: codex mcp list failed" })
  assert.deepEqual(await mcp.forTurn(fakeDef(), null), { servers: [], env: {} })
})
