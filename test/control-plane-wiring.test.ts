// Limeade's own `limeade` MCP server (the control plane) reaches every runtime's session: Claude Code and
// Codex through ACP, added ACP agents beside their own picks, and Claude Code's CLI fallback through
// --mcp-config. Its token goes only into the server entry: never a turn file, never the runtime's own env.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeAcp, sessionParams } from '../src/adapters/claude-acp.ts'
import { CodexAcp, codexSession } from '../src/adapters/codex-acp.ts'
import { RegistryAcp } from '../src/adapters/registry-acp.ts'
import { claudeArgs, turnMcpConfig } from '../src/adapters/claude-cli.ts'
import { CONTROL_TOKEN, claudeMcpConfig, fillKeys, tokenAside, withControlPlane, type AcpMcpServer } from '../src/domain/agent-mcp.ts'
import type { AgentDefinition } from '../src/domain/agent-registry.ts'
import type { EngineEvent, TurnRequest } from '../src/ports.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const TOKEN = 'tok-worker-dark-theme-0123456789'
const SERVER: AcpMcpServer = { name: 'limeade', command: '/usr/bin/node', args: ['/x/bin/limeade.mjs', 'mcp'], env: [{ name: CONTROL_TOKEN, value: TOKEN }, { name: 'LIMEADE_HUB', value: 'http://127.0.0.1:8797' }] }
const GITHUB: AcpMcpServer = { name: 'github', command: '/bin/gh-mcp', args: [], env: [{ name: 'GH', value: '${GH_TOKEN}' }] }

const req = (over: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: 'hi', history: [], model: 'opus', effort: 'low', mode: 'auto', sessionId: null,
  signal: new AbortController().signal, onEvent: () => {}, ...over,
})
const sent = (log: string) => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

function allText(dir: string): string {
  let out = ''
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, f)
    if (existsSync(p) && statSync(p).isFile()) out += readFileSync(p, 'utf8')
  }
  return out
}

test('the control plane is added once to a session, replacing a server of the same name', () => {
  assert.deepEqual(withControlPlane([], undefined), [])
  assert.deepEqual(withControlPlane([GITHUB], null), [GITHUB])
  assert.deepEqual(withControlPlane([GITHUB], SERVER), [GITHUB, SERVER])
  assert.deepEqual(withControlPlane([{ ...GITHUB, name: 'limeade' }, GITHUB], SERVER), [GITHUB, SERVER])
})

test('its token is put aside as env for the keeper and filled in again inside the turn; other servers are untouched', () => {
  const aside = tokenAside([GITHUB, SERVER])
  assert.deepEqual(aside.env, { [CONTROL_TOKEN]: TOKEN })
  assert.deepEqual(aside.servers[0], GITHUB)
  assert.doesNotMatch(JSON.stringify(aside.servers), new RegExp(TOKEN))
  assert.match(JSON.stringify(aside.servers), /"\$\{LIMEADE_MCP_TOKEN\}"/)
  const filled = fillKeys(aside.servers, { ...aside.env, GH_TOKEN: 'g' })
  assert.deepEqual(filled.missing, [])
  assert.deepEqual(filled.servers[1], SERVER)
  // Nothing to put aside: as it was.
  assert.deepEqual(tokenAside([GITHUB]), { servers: [GITHUB], env: {} })
})

test("Claude on ACP: the session carries the server and its tools never wait on an approval", () => {
  const p = sessionParams({ model: 'opus', effort: 'high', agent: 'developer', controlPlane: SERVER }, { cwd: '/w' }) as any
  assert.deepEqual(p.mcpServers, [SERVER])
  assert.deepEqual(p._meta.claudeCode.options.allowedTools, ['mcp__limeade'])
  const plain = sessionParams({ model: 'opus', effort: 'high' }, { cwd: '/w' }) as any
  assert.deepEqual(plain.mcpServers, [])
  assert.equal('allowedTools' in plain._meta.claudeCode.options, false)
})

test('Codex on ACP: the session carries the server', () => {
  assert.deepEqual(codexSession({ controlPlane: SERVER }, { cwd: '/w' }).mcpServers, [SERVER])
  assert.deepEqual(codexSession({}, { cwd: '/w' }).mcpServers, [])
})

test("Claude Code's CLI: --mcp-config with the server added to the user's own, allowed; a sandboxed run keeps only its own", () => {
  const base = { model: 'opus', effort: 'low' as const, mode: 'auto' as const, sessionId: null }
  const cfg = turnMcpConfig({ controlPlane: SERVER })!
  assert.deepEqual(cfg, { mcpServers: { limeade: { type: 'stdio', command: '/usr/bin/node', args: ['/x/bin/limeade.mjs', 'mcp'], env: { [CONTROL_TOKEN]: TOKEN, LIMEADE_HUB: 'http://127.0.0.1:8797' } } } })
  assert.deepEqual(claudeMcpConfig(SERVER), cfg)
  const a = claudeArgs({ ...base, controlPlane: SERVER }, ['/up'], undefined, '/t/mcp.json')
  assert.deepEqual(a.slice(a.indexOf('--mcp-config'), a.indexOf('--mcp-config') + 2), ['--mcp-config', '/t/mcp.json'])
  assert.deepEqual(a.slice(a.indexOf('--allowedTools'), a.indexOf('--allowedTools') + 2), ['--allowedTools', 'mcp__limeade'])
  // Additive: the user's own servers still load (no --strict-mcp-config), and his folders stay.
  assert.ok(!a.includes('--strict-mcp-config'))
  assert.ok(a.includes('--add-dir'))
  // No control plane: no MCP file at all.
  assert.equal(turnMcpConfig({}), null)
  assert.ok(!claudeArgs(base).includes('--mcp-config'))
  // A sandboxed run never gets it.
  const sandbox = { settings: {}, env: {}, mcpServers: { only: { command: 'x' } } }
  assert.deepEqual(turnMcpConfig({ sandbox, controlPlane: SERVER }), { mcpServers: sandbox.mcpServers })
  assert.equal(turnMcpConfig({ sandbox: { settings: {}, env: {} }, controlPlane: SERVER }), null)
  assert.ok(!claudeArgs({ ...base, sandbox, controlPlane: SERVER }, [], undefined, '/t/mcp.json').includes('--allowedTools'))
})

/** Runs one turn and checks what reached the agent: the server with its token, and nothing else of it. */
async function throughKeeper(make: (turnsDir: string, log: string) => { run(r: TurnRequest): Promise<{ error?: string }> }, over: Partial<TurnRequest> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cp-wiring-'))
  const log = join(dir, 'fake.log')
  const turnsDir = join(dir, 'turns')
  let during = ''
  try {
    const r = await make(turnsDir, log).run(req({ controlPlane: SERVER, onEvent: (e: EngineEvent) => { if (e.type === 'text' && !during) during = allText(turnsDir) }, ...over }))
    assert.equal(r.error, undefined)
    const got = sent(log)
    const opened = got.find((m) => m.method === 'session/new').params.mcpServers
    // The runtime got the token in the server entry, but not in its own environment (so not its shell's).
    assert.equal(got.find((m) => m.env)?.env.LIMEADE_MCP_TOKEN, null)
    assert.ok(during.length > 0, 'the turn files were read while it ran')
    assert.doesNotMatch(during, new RegExp(TOKEN), 'the token is never written to a turn file')
    return opened
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Claude on ACP: a real turn opens its session with the server, token filled in', async () => {
  const opened = await throughKeeper((turnsDir, log) => new ClaudeAcp({ adapter: { bin: process.execPath, args: [FAKE] }, claudeBin: '/bin/true', cwd: '/tmp', turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: { FAKE_ACP_LOG: log } }))
  assert.deepEqual(opened, [SERVER])
})

test('Codex on ACP: a real turn opens its session with the server, token filled in', async () => {
  const opened = await throughKeeper((turnsDir, log) => new CodexAcp({ adapter: { bin: process.execPath, args: [FAKE] }, codexBin: '/bin/true', cwd: '/tmp', turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: { FAKE_ACP_LOG: log } }), { model: 'gpt-6.1-sol' })
  assert.deepEqual(opened, [SERVER])
})

test("an added ACP agent: the server goes beside the MCP page's picks", async () => {
  const def: AgentDefinition = { id: 'fake', name: 'Fake', transport: 'acp', command: process.execPath, args: [FAKE] } as AgentDefinition
  const opened = await throughKeeper((turnsDir, log) => new RegistryAcp({
    def, bin: process.execPath, agentEnv: () => ({}), discovered: () => null, remember: () => {},
    mcp: async () => ({ servers: [GITHUB], env: { GH_TOKEN: 'gh-1' } }),
    cwd: '/tmp', turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: { FAKE_ACP_LOG: log },
  }), { model: 'default' })
  assert.deepEqual(opened, [{ ...GITHUB, env: [{ name: 'GH', value: 'gh-1' }] }, SERVER])
})
