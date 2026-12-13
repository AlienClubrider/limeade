import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import {
  agentSandboxProblem, bwrapArgs, hostAllowed, loopbackPorts, installFolders, sandboxEnv, sandboxSpecProblems, seatbeltProfile, seedPathProblem, stripConfig, type SandboxLayout,
} from '../src/domain/acp-sandbox.ts'
import { checkDefinition, type AgentDefinition } from '../src/domain/agent-registry.ts'
import { AcpSandbox, EgressProxy, seedHome } from '../src/adapters/acp-sandbox.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { RegistryAcp } from '../src/adapters/registry-acp.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import type { EngineEvent } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const PROBE = fileURLToPath(new URL('./fixtures/sandbox-probe-agent.mjs', import.meta.url))
const tmp = () => tempDir('acp-sandbox-test-')

const layout = (over: Partial<SandboxLayout> = {}): SandboxLayout => ({
  runDir: '/tmp/x/e1/B1', work: '/tmp/x/e1/B1/work', home: '/tmp/x/e1/B1/home', tmp: '/tmp/x/e1/B1/tmp',
  realHome: '/Users/u', readOnly: ['/opt/node', '/Users/u/.local/share/agent'], bin: '/opt/node/bin/agent', args: ['--acp'], ...over,
})

// ---------- the rules ----------

test("a definition's sandbox: model hosts required, home paths only plain ones that aren't other tools' keys", () => {
  assert.deepEqual(sandboxSpecProblems({ hosts: ['generativelanguage.googleapis.com', '127.0.0.1:4000', '*.googleapis.com'], home: ['.gemini/oauth_creds.json', '~/.config/opencode/opencode.json'] }), [])
  const paths = (raw: unknown) => sandboxSpecProblems(raw).map(([p]) => p)
  assert.deepEqual(paths({}), ['sandbox.hosts'])
  assert.deepEqual(paths({ hosts: ['https://x.com/v1', '*', '*.com', 'ok.com'] }), ['sandbox.hosts.0', 'sandbox.hosts.1', 'sandbox.hosts.2'])
  assert.deepEqual(paths({ hosts: ['a.com'], home: ['/etc/passwd', '../x', '.ssh/id_rsa', '.config', '.codex/auth.json', '.aws'], net: 1 }), [
    'sandbox.net', 'sandbox.home.0', 'sandbox.home.1', 'sandbox.home.2', 'sandbox.home.3', 'sandbox.home.4', 'sandbox.home.5',
  ])
  // ".config" would carry gcloud, gh and Limeade's own config in with it.
  // Scratch folders: plain home paths too, never other tools' keys.
  assert.deepEqual(paths({ hosts: ['a.com'], scratch: ['.local/share/Tirion', '~/.cache/x'] }), [])
  assert.deepEqual(paths({ hosts: ['a.com'], scratch: ['/var/x', '../x', '.ssh', '.local/share/Tirion/'] }), ['sandbox.scratch.0', 'sandbox.scratch.1', 'sandbox.scratch.2', 'sandbox.scratch.3'])
  assert.deepEqual(paths({ hosts: ['a.com'], scratch: '.x' }), ['sandbox.scratch'])
  assert.match(seedPathProblem('.config')!, /keys or sign-ins/)
  assert.equal(seedPathProblem('.config/opencode'), null)
  // In a definition: checked there, and not for plugins.
  const def = { id: 'g', name: 'G', transport: 'acp', command: 'gemini' }
  assert.deepEqual(checkDefinition({ ...def, sandbox: { hosts: ['a.com'] } }).filter((p) => p.level === 'error'), [])
  assert.match(checkDefinition({ ...def, sandbox: { hosts: [] } })[0]!.message, /hosts is required/)
  assert.match(checkDefinition({ id: 'p', name: 'P', transport: 'adapter', adapter: 'x', sandbox: { hosts: ['a.com'] } })[0]!.message, /only for ACP agents/)
})

test('the proxy reaches only the hosts named', () => {
  const hosts = ['api.example.com', '127.0.0.1:4000', '*.googleapis.com']
  assert.equal(hostAllowed('api.example.com', 443, hosts), true)
  assert.equal(hostAllowed('API.example.com.', 80, hosts), true)
  assert.equal(hostAllowed('api.example.com', 22, hosts), false)
  assert.equal(hostAllowed('evil.com', 443, hosts), false)
  assert.equal(hostAllowed('api.example.com.evil.com', 443, hosts), false)
  assert.equal(hostAllowed('127.0.0.1', 4000, hosts), true)
  assert.equal(hostAllowed('127.0.0.1', 8797, hosts), false)
  assert.equal(hostAllowed('oauth2.googleapis.com', 443, hosts), true)
  assert.equal(hostAllowed('googleapis.com', 443, hosts), false)
  assert.equal(hostAllowed('xgoogleapis.com', 443, hosts), false)
})

test('seeded configs lose their MCP servers and hooks', () => {
  assert.deepEqual(stripConfig({ model: 'x', mcp: { a: 1 }, mcpServers: {}, nested: { hooks: [1], keep: true, context_servers: {} }, list: [{ mcp_servers: 1, y: 2 }] }),
    { model: 'x', nested: { keep: true }, list: [{ y: 2 }] })
})

test('bubblewrap: every namespace new, system read-only, an empty home and tmp, only the run folder writable, socat to the proxy', () => {
  const l = layout()
  const a = bwrapArgs(l, { socket: '/tmp/x/e1/B1/net.sock', system: [{ path: '/usr' }, { path: '/bin', link: 'usr/bin' }, { path: '/etc' }], socat: '/usr/bin/socat' })
  const s = a.join(' ')
  assert.deepEqual(a.slice(0, 3), ['--unshare-all', '--die-with-parent', '--new-session'])
  assert.match(s, /--ro-bind-try \/usr \/usr .*--symlink usr\/bin \/bin .*--ro-bind-try \/etc \/etc/)
  assert.match(s, /--tmpfs \/tmp --tmpfs \/home/)
  // …and read-only once the binds in them are made.
  assert.ok(s.indexOf('--bind /tmp/x/e1/B1') < s.indexOf('--remount-ro /tmp'))
  assert.match(s, /--remount-ro \/tmp --remount-ro \/home --remount-ro \/run --remount-ro \/var/)
  // Binds come after the tmpfs they sit in; the only writable bind is the run folder.
  assert.ok(s.indexOf('--tmpfs /home') < s.indexOf('--ro-bind-try /Users/u/.local/share/agent'))
  assert.ok(s.indexOf('--tmpfs /tmp') < s.indexOf('--bind /tmp/x/e1/B1 /tmp/x/e1/B1'))
  assert.deepEqual(a.filter((x, i) => a[i - 1] === '--bind' || x === '--bind').length, 2)
  assert.ok(!a.includes('--share-net'))
  assert.ok(!a.includes('--bind-try') && !a.includes('--dev-bind'))
  const sh = a[a.indexOf('--') + 3]!
  assert.match(sh, /socat TCP-LISTEN:3128,bind=127\.0\.0\.1,fork,reuseaddr UNIX-CONNECT:\/tmp\/x\/e1\/B1\/net\.sock &/)
  const fw = bwrapArgs(l, { socket: '/s', system: [], socat: 'socat', forwards: [{ port: 4000, socket: '/tmp/x/e1/B1/fwd-4000.sock' }] })
  assert.match(fw[fw.indexOf('--') + 3]!, /socat TCP-LISTEN:4000,bind=127\.0\.0\.1,fork,reuseaddr UNIX-CONNECT:\/tmp\/x\/e1\/B1\/fwd-4000\.sock &/)
  assert.deepEqual(loopbackPorts(['127.0.0.1:4000', 'localhost:11434', 'api.x.com', '127.0.0.1', '10.0.0.2:11434']), [4000, 11434])
  assert.deepEqual(a.slice(-3), ['agent', '/opt/node/bin/agent', '--acp'].slice(-3))
  assert.deepEqual(a.slice(a.indexOf('--') + 1, a.indexOf('--') + 3), ['/bin/sh', '-c'])
  // A scratch folder: the run's empty folder at the real-home path, after the empty home is made, before the
  // install folders (one inside it still goes in read-only) and before home goes read-only.
  const sc = bwrapArgs(layout({ scratch: [{ from: '/tmp/x/e1/B1/scratch/0', at: '/Users/u/.local/share' }] }), { socket: '/s', system: [], socat: 'socat' }).join(' ')
  const at = sc.indexOf('--bind /tmp/x/e1/B1/scratch/0 /Users/u/.local/share')
  assert.ok(at > sc.indexOf('--tmpfs /home'))
  assert.ok(at < sc.indexOf('--ro-bind-try /Users/u/.local/share/agent'))
  assert.ok(at < sc.indexOf('--remount-ro /home'))
})

test('Seatbelt (macOS): no network but the proxy port, writes only in the run folder, the real home unreadable, no keychain', () => {
  const p = seatbeltProfile(layout({ runDir: '/private/var/folders/ab/T/limeade-experiments-1/e1/B1', realHome: '/Users/b', readOnly: ['/opt/homebrew', '/Users/b/.local/share/agent'] }), 51234)
  const lines = p.trim().split('\n')
  assert.equal(lines[0], '(version 1)')
  assert.ok(lines.indexOf('(deny network*)') < lines.findIndex((l) => l.includes('network-outbound')))
  assert.match(p, /\(allow network-outbound \(remote ip "localhost:51234"\)\)/)
  assert.match(seatbeltProfile(layout(), 1, [4000]), /\(allow network-outbound \(remote ip "localhost:1"\) \(remote ip "localhost:4000"\)\)/)
  assert.doesNotMatch(p, /localhost:\*/)
  assert.ok(lines.indexOf('(deny file-write*)') < lines.findIndex((l) => l.startsWith('(allow file-write*')))
  assert.match(p, /\(allow file-write\* \(subpath "\/private\/var\/folders\/ab\/T\/limeade-experiments-1\/e1\/B1"\) \(literal "\/dev\/null"\)/)
  assert.match(p, /\(deny file-read\* \(subpath "\/Users\/b"\)\)/)
  // The agent's install folder inside home stays readable (it comes after the deny); /opt/homebrew isn't in home.
  assert.match(p, /\(allow file-read\* \(subpath "\/private\/var\/folders\/ab\/T\/limeade-experiments-1\/e1\/B1"\) \(subpath "\/Users\/b\/.local\/share\/agent"\)/)
  assert.doesNotMatch(p.split('(deny file-read*')[1]!, /homebrew/)
  assert.match(p, /deny mach-lookup .*com\.apple\.SecurityServer.*com\.apple\.dnssd\.service/)
  // A path with a quote can't break out of the profile's string.
  assert.match(seatbeltProfile(layout({ runDir: '/tmp/a"b' }), 1), /\(subpath "\/tmp\/a\\"b"\)/)
})

test("inside, the agent's environment: plain variables, its own key, a temp HOME, the proxy, no hub tokens", () => {
  const env = sandboxEnv({ PATH: '/usr/bin', LANG: 'C', GH_TOKEN: 'x', SSH_AUTH_SOCK: '/s', FLEET_DIR: '/f', LIMEADE_PORT: '1', ANTHROPIC_API_KEY: 'k', HOME: '/Users/u' },
    { GEMINI_API_KEY: 'mine' }, { home: '/r/home', tmp: '/r/tmp' }, 'http://127.0.0.1:3128')
  assert.equal(env.HOME, '/r/home')
  assert.equal(env.GEMINI_API_KEY, 'mine')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128')
  assert.equal(env.XDG_CONFIG_HOME, '/r/home/.config')
  assert.equal(env.DO_NOT_TRACK, '1')
  for (const k of ['GH_TOKEN', 'SSH_AUTH_SOCK', 'FLEET_DIR', 'LIMEADE_PORT', 'ANTHROPIC_API_KEY']) assert.equal(env[k], undefined, k)
})

test("the agent's install folders are read-only inside; home PATH folders aren't", () => {
  assert.deepEqual(installFolders('/opt/node24/bin/gemini', '/opt/node24/lib/node_modules/@google/gemini-cli/bundle/gemini.js', '/Users/u/bin:/opt/node24/bin:/usr/bin', '/Users/u').sort(),
    ['/opt/node24'])
  assert.deepEqual(installFolders('/usr/bin/opencode', '/usr/lib/node_modules/opencode-ai/bin/opencode.exe', '/usr/bin', '/Users/u'), [])
  assert.deepEqual(installFolders('/Users/u/.local/bin/agent', '/Users/u/.local/share/agent/agent', '/Users/u/.local/bin', '/Users/u').sort(), ['/Users/u/.local/bin', '/Users/u/.local/share/agent'])
  // PATH folders are taken as themselves, never a parent, and never from a home (anyone's), temp or mount.
  assert.deepEqual(installFolders('/usr/bin/a', '/usr/bin/a', '/Users/u/bin:/Users/other/bin:/root/bin:/tmp/x/bin:/opt/tool/bin:/mnt/bin', '/Users/someone-else'), ['/opt/tool/bin'])
  // A command straight in a home folder: that folder only, never the home itself.
  assert.deepEqual(installFolders('/Users/u/agent', '/Users/u/agent', '', '/Users/u'), [])
})

test('which added agents can run experiments, and what the screens say when one cannot', () => {
  const def = { transport: 'acp', sandbox: { hosts: ['a.com'] } }
  assert.equal(agentSandboxProblem('Gemini CLI', def, true), null)
  assert.match(agentSandboxProblem('Gemini CLI', { transport: 'acp' }, true)!, /Gemini CLI can't run experiments yet: its definition needs a "sandbox"/)
  assert.match(agentSandboxProblem('Echo', { transport: 'adapter', sandbox: { hosts: ['a'] } }, true)!, /adapter plugin/)
  assert.match(agentSandboxProblem('G', { ...def, enabled: false }, true)!, /turned off/)
  assert.match(agentSandboxProblem('G', def, false)!, /isn't installed/)
  assert.match(agentSandboxProblem('G', null, false)!, /no longer added/)
})

// ---------- the adapter ----------

const get = (proxyPort: number, path: string, method = 'GET'): Promise<string> => new Promise((resolve) => {
  const req = request({ host: '127.0.0.1', port: proxyPort, method, path })
  req.on('connect', (res, socket) => { socket.destroy(); resolve(String(res.statusCode)) })
  req.on('response', (res) => {
    let b = ''
    res.on('data', (d) => (b += d))
    res.on('end', () => resolve(`${res.statusCode} ${b.trim()}`))
  })
  req.on('error', (e) => resolve(e.message))
  req.end()
})

function serve(text: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((_q, r) => r.end(text))
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

test('the egress proxy: allowed hosts through (plain HTTP and CONNECT), everything else 403 and noted', async () => {
  const model = await serve('model')
  const other = await serve('secret')
  const proxy = new EgressProxy([`127.0.0.1:${model.port}`])
  const { port } = await proxy.listen({ port: 0 })
  try {
    assert.equal(await get(port!, `http://127.0.0.1:${model.port}/v1`), '200 model')
    assert.match(await get(port!, `http://127.0.0.1:${other.port}/`), /^403 Blocked by Limeade/)
    assert.equal(await get(port!, `127.0.0.1:${model.port}`, 'CONNECT'), '200')
    assert.equal(await get(port!, 'example.com:443', 'CONNECT'), '403')
    assert.match(await get(port!, 'https://example.com/'), /^403/)
    assert.deepEqual(proxy.blocked, [`127.0.0.1:${other.port}`, 'example.com:443', 'https://example.com/'])
  } finally {
    await proxy.close()
    model.server.close()
    other.server.close()
  }
})

test('the temporary home: only the named files, MCP servers and hooks out, no links into keys', async () => {
  const root = tmp()
  const home = join(root, 'home')
  mkdirSync(join(home, '.gemini'), { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'KEY')
  writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ model: 'm', mcpServers: { obsidian: { headers: { Authorization: 'Bearer t' } } }, hooks: { a: 1 } }))
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), '{"refresh_token":"r"}')
  writeFileSync(join(home, '.gemini', 'other.txt'), 'not named')
  const into = join(root, 'run', 'home')
  await seedHome(home, into, { hosts: ['a.com'], home: ['.gemini/settings.json', '.gemini/oauth_creds.json', '.gemini/missing.json'] })
  assert.deepEqual(JSON.parse(readFileSync(join(into, '.gemini', 'settings.json'), 'utf8')), { model: 'm' })
  assert.deepEqual(JSON.parse(readFileSync(join(into, '.gemini', 'oauth_creds.json'), 'utf8')), { refresh_token: 'r' })
  assert.equal(existsSync(join(into, '.gemini', 'other.txt')), false)
  assert.equal(existsSync(join(into, '.ssh')), false)
  // A named file that is a link to a key is refused, and so is a config whose MCP servers can't be taken out.
  execFileSync('ln', ['-s', join(home, '.ssh', 'id_ed25519'), join(home, '.gemini', 'creds')])
  await assert.rejects(seedHome(home, join(root, 'r2'), { hosts: ['a'], home: ['.gemini/creds'] }), /can't go into a sandbox/)
  writeFileSync(join(home, '.gemini', 'conf.toml'), '[mcp_servers.x]\ncommand = "y"')
  await assert.rejects(seedHome(home, join(root, 'r3'), { hosts: ['a'], home: ['.gemini/conf.toml'] }), /MCP servers/)
})

test('no OS sandbox here: refused with what is missing, never run without it', async () => {
  const s = new AcpSandbox({ platform: 'win32', home: '/h', env: {} })
  assert.match((await s.problem())!, /need an OS sandbox/)
  await assert.rejects(s.open({ runDir: tmp(), bin: '/bin/true', args: [], spec: { hosts: ['a'] }, agentEnv: {} }), /need an OS sandbox/)
})

// ---------- a real run on this computer (Linux with bubblewrap and socat) ----------

const linuxSandbox = process.platform === 'linux' && (await new AcpSandbox({ home: '/nonexistent', env: process.env }).problem()) === null

test('a sandboxed ACP agent can reach only its model: no other network, no writes outside its copy, no real home, no hub secrets', { skip: !linuxSandbox && 'needs Linux with bubblewrap and socat' }, async () => {
  const root = tmp()
  const realHome = join(root, 'realhome')
  mkdirSync(join(realHome, '.ssh'), { recursive: true })
  writeFileSync(join(realHome, '.ssh', 'id_ed25519'), 'KEY')
  mkdirSync(join(realHome, '.probe'), { recursive: true })
  writeFileSync(join(realHome, '.probe', 'config.json'), JSON.stringify({ model: 'small', mcp: { mail: { token: 't' } } }))
  const model = await serve('model')
  const other = await serve('hub')
  const outside = join(root, 'outside.txt')
  const runDir = join(root, 'exp', 'e1', 'B1')
  mkdirSync(join(runDir, 'work'), { recursive: true, mode: 0o700 })
  const def: AgentDefinition = {
    id: 'probe', name: 'Probe', transport: 'acp', command: PROBE,
    env: { PROBE_ALLOWED: `127.0.0.1:${model.port}`, PROBE_BLOCKED: `127.0.0.1:${other.port}`, PROBE_REAL_HOME: realHome, PROBE_OUTSIDE: outside, PROBE_USER_HOME: homedir() },
    sandbox: { hosts: [`127.0.0.1:${model.port}`], home: ['.probe/config.json'] },
  }
  const config = join(root, 'config')
  const state = join(root, 'state')
  const turnsDir = join(state, 'turns')
  mkdirSync(join(config, 'agents'), { recursive: true })
  mkdirSync(turnsDir, { recursive: true })
  writeFileSync(join(config, 'agents', 'probe.json'), JSON.stringify(def))
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(config, 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(config, 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: () => undefined,
    folder: () => null,
    acp: (o) => new RegistryAcp({
      def: o.def, bin: o.bin, agentEnv: o.env, discovered: o.discovered, remember: o.remember, mcp: o.mcp,
      cwd: root, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: { HUB_SECRET: 'nope' }, keys: () => ({ GH_TOKEN: 'nope' }),
      ...(o.sandboxed ? { sandboxed: o.sandboxed } : {}),
    }),
    probe: async () => ({ ok: true, steps: [], discovered: null }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [],
  })
  const box = new AcpSandbox({ home: realHome, env: { PATH: `${homedir()}/bin:${homedir()}/.local/bin:${dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8' } })
  process.env.FLEET_TEST_SECRET = 'nope'
  const { engine, mode, close } = await registry.experimentEngine('probe', (o) => box.open({ ...o, runDir }))
  assert.equal(mode, 'acceptEdits')
  const events: EngineEvent[] = []
  try {
    const r = await engine.run({ prompt: 'go', history: [], model: 'default', effort: 'low', mode, sessionId: null, cwd: join(runDir, 'work'), signal: new AbortController().signal, onEvent: (e) => events.push(e) })
    assert.equal(r.error, undefined, r.error)
    const got = JSON.parse(r.text)
    // An allowed loopback port (a local model server) is forwarded as itself; any other isn't there.
    assert.equal(got.directAllowed, 'connected')
    assert.equal(got.directBlocked, 'ECONNREFUSED')
    assert.notEqual(got.internet, 'connected')
    assert.equal(got.proxyAllowed, '200 model')
    assert.match(got.proxyBlocked, /^403/)
    assert.match(got.connectBlocked, /^403/)
    assert.equal(got.writeCopy, 'ok')
    assert.equal(readFileSync(join(runDir, 'work', 'probe-in-copy.txt'), 'utf8'), 'hi')
    assert.match(got.writeRealHome, /^(EROFS|ENOENT)$/)
    assert.equal(got.writeSystem, 'EROFS')
    assert.match(got.writeOutside, /^(EROFS|ENOENT)$/)
    assert.equal(existsSync(outside), false, 'a write outside the run never reaches the real disk')
    assert.notEqual(got.readSsh, 1)
    assert.notEqual(got.realHome, '.probe,.ssh')
    // The user's real home (this repo is in it, say) shows at most the folders the agent runs from, never its keys.
    assert.doesNotMatch(got.userHome, /\.ssh|\.config|\.claude/)
    assert.deepEqual(JSON.parse(got.seeded), { model: 'small' })
    for (const k of ['HUB_SECRET', 'GH_TOKEN', 'FLEET_TEST_SECRET']) assert.doesNotMatch(got.env, new RegExp(`\\b${k}\\b`))
    assert.match(got.env, /\bHTTPS_PROXY\b/)
  } finally {
    delete process.env.FLEET_TEST_SECRET
    await close()
    model.server.close()
    other.server.close()
  }
})

test('a scratch folder: the agent writes at its real-home path, into the run folder; the real home never changes', { skip: !linuxSandbox && 'needs Linux with bubblewrap and socat' }, async () => {
  const root = tmp()
  const realHome = join(root, 'home')
  mkdirSync(join(realHome, '.local', 'share', 'Tool'), { recursive: true })
  writeFileSync(join(realHome, '.local', 'share', 'Tool', 'real.txt'), 'REAL')
  const runDir = join(root, 'run')
  mkdirSync(join(runDir, 'work'), { recursive: true, mode: 0o700 })
  const box = new AcpSandbox({ home: realHome, env: { PATH: '/usr/bin:/bin' } })
  const at = join(realHome, '.local', 'share', 'Tool')
  const s = await box.open({ runDir, bin: '/bin/sh', args: ['-c', `ls ${at}; mkdir -p ${at}/leases && echo hi > ${at}/leases/one && echo ok`], spec: { hosts: ['a.com'], scratch: ['.local/share/Tool'] }, agentEnv: {} })
  try {
    const out = execFileSync(s.bin, s.args, { env: s.env, encoding: 'utf8' })
    // Empty inside (the real file isn't there), writable, and the write lands in the run folder.
    assert.equal(out.trim(), 'ok')
    assert.equal(readFileSync(join(runDir, 'scratch', '0', 'leases', 'one'), 'utf8'), 'hi\n')
    assert.equal(existsSync(join(at, 'leases')), false)
    assert.equal(readFileSync(join(at, 'real.txt'), 'utf8'), 'REAL')
  } finally {
    await s.close()
  }
})
