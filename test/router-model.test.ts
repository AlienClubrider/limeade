import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultPick, failureLine, pickFromEnv, readSaved, routerPick } from '../src/domain/router-model.ts'
import { catalogFrom, type Catalog } from '../src/domain/roles.ts'
import { claudeGroup, codexGroup, type ModelGroup } from '../src/domain/models.ts'
import { RouterModel, SAVED_KEY } from '../src/app/router-model.ts'
import { CodexAcp } from '../src/adapters/codex-acp.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { RegistryAcp, probeAcp } from '../src/adapters/registry-acp.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import type { KeyValue, OneShot, TurnEngine, TurnRequest } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const geminiGroup: ModelGroup = {
  title: 'Gemini CLI', engine: 'agent', agent: 'gemini', online: true,
  models: [
    { id: 'agent:gemini:gemini-pro', label: 'Gemini Pro', hint: 'Most capable', efforts: false },
    { id: 'agent:gemini:gemini-flash', label: 'Gemini Flash', hint: 'Fast', efforts: false },
  ],
}
const localGroup: ModelGroup = { title: 'GPU box', engine: 'local', online: true, models: [{ id: 'local:qwen3-8b', label: 'Qwen 3 8B', hint: '', efforts: false }] }
const catalog = (codexIn = true): Catalog => catalogFrom(
  [claudeGroup({}), codexGroup({ installed: codexIn, signedIn: codexIn }), geminiGroup, localGroup],
  { claude: { installed: true, signedIn: true }, codex: { installed: codexIn, signedIn: codexIn }, gemini: { installed: true, signedIn: true, name: 'Gemini CLI' } },
)

test('ROUTER_MODEL takes the old forms (a Claude alias, local:<tag>) and any model id, on the runtime it belongs to', () => {
  assert.deepEqual(pickFromEnv('haiku'), { engine: 'claude', model: 'claude:haiku' })
  assert.deepEqual(pickFromEnv(' sonnet '), { engine: 'claude', model: 'claude:sonnet' })
  assert.deepEqual(pickFromEnv('local:qwen3.8:27b'), { engine: 'claude', model: 'local:qwen3.8:27b' })
  assert.deepEqual(pickFromEnv('codex:gpt-6-luna'), { engine: 'codex', model: 'codex:gpt-6-luna' })
  assert.deepEqual(pickFromEnv('agent:gemini:gemini-flash'), { engine: 'gemini', model: 'agent:gemini:gemini-flash' })
  assert.equal(pickFromEnv('gpt-9'), null)
  assert.equal(pickFromEnv(''), null)
})

test("the default is the Assistant's runtime on its smallest, fastest model", () => {
  assert.deepEqual(defaultPick({ model: 'claude:opus' }, null), { engine: 'claude', model: 'claude:haiku' })
  assert.deepEqual(defaultPick({ agent: 'codex', model: 'codex:gpt-6.2-sol' }, null), { engine: 'codex', model: 'codex:gpt-6-luna' })
  // On a local model (no sign-in needed), it keeps that model.
  assert.deepEqual(defaultPick({ agent: 'codex', model: 'local:qwen3-8b' }, null), { engine: 'codex', model: 'local:qwen3-8b' })
  // An added runtime: its model whose name says fast, else the Assistant's own.
  assert.deepEqual(defaultPick({ agent: 'gemini', model: 'agent:gemini:gemini-pro' }, catalog()), { engine: 'gemini', model: 'agent:gemini:gemini-flash' })
  assert.deepEqual(defaultPick({ agent: 'other', model: 'agent:other:big' }, catalog()), { engine: 'other', model: 'agent:other:big' })
})

test('ROUTER_MODEL wins over Settings, which wins over the default', () => {
  const assistant = { model: 'claude:opus' }
  const saved = JSON.stringify({ engine: 'codex', model: 'codex:gpt-6-luna' })
  assert.deepEqual(routerPick({ env: 'haiku', saved, assistant, catalog: null }), { pick: { engine: 'claude', model: 'claude:haiku' }, source: 'env' })
  assert.deepEqual(routerPick({ saved, assistant, catalog: null }), { pick: { engine: 'codex', model: 'codex:gpt-6-luna' }, source: 'set' })
  assert.deepEqual(routerPick({ saved: '', assistant, catalog: null }).source, 'default')
  assert.deepEqual(routerPick({ env: 'nonsense', assistant, catalog: null }), { pick: null, source: 'env' })
  assert.equal(readSaved('{broken'), null)
  assert.equal(failureLine(new Error('\n  Codex is not signed in\nmore')), 'Codex is not signed in')
})

// ---------- the classifier on each runtime ----------

class Mem implements KeyValue {
  data: Record<string, string> = {}
  get() { return this.data }
  async set(k: string, v: string) { this.data = { ...this.data, [k]: v } }
}
const oneShot = (calls: unknown[], answer = '{"job":1}'): OneShot => ({ complete: async (r) => { calls.push(r); return answer } })

function router(o: { env?: string; assistant?: { agent?: string; model: string }; engines?: Record<string, TurnEngine>; claude?: OneShot; cat?: Catalog } = {}) {
  const calls = { claude: [] as any[], local: [] as any[] }
  const settings = new Mem()
  const r = new RouterModel({
    ...(o.env ? { env: o.env } : {}),
    settings,
    assistant: () => o.assistant ?? { model: 'claude:opus' },
    catalog: async () => o.cat ?? catalog(),
    claude: o.claude ?? oneShot(calls.claude),
    local: oneShot(calls.local),
    engine: async (key) => o.engines?.[key],
    folder: join(tempDir('router-model-'), 'turns'),
  })
  return { r, calls, settings }
}
const fakeEngine = (reqs: TurnRequest[], reply: (req: TurnRequest) => { text: string; error?: string }): TurnEngine => ({
  run: async (req) => { reqs.push(req); return { sessionId: null, ...reply(req) } },
})

test("by default on Claude it asks Haiku through Claude Code's one-shot, at low effort", async () => {
  const { r, calls } = router()
  assert.equal(await r.classify('sys', 'msg'), '{"job":1}')
  assert.deepEqual(calls.claude[0], { model: 'haiku', effort: 'low', system: 'sys', prompt: 'msg' })
  const v = await r.view()
  assert.deepEqual([v.engineLabel, v.modelLabel, v.source, v.problem], ['Claude Code', 'Haiku 5.5', 'default', null])
  assert.equal(typeof v.lastMs, 'number')
})

test('a local model goes straight to the model, whichever runtime was picked', async () => {
  const { r, calls } = router({ env: 'local:qwen3-8b' })
  await r.classify('sys', 'msg')
  assert.deepEqual(calls.local[0], { model: 'qwen3-8b', effort: 'low', system: '/no_think sys', prompt: 'msg', json: true })
})

test('Codex (and any other runtime) runs one read-only turn: no history, session or MCP servers', async () => {
  const reqs: TurnRequest[] = []
  const { r } = router({ assistant: { agent: 'codex', model: 'codex:gpt-6.2-sol' }, engines: { codex: fakeEngine(reqs, () => ({ text: '{"status":true}' })) } })
  assert.equal(await r.classify('sys', 'msg'), '{"status":true}')
  const q = reqs[0]!
  assert.deepEqual([q.model, q.effort, q.mode, q.sessionId, q.history.length, q.appendSystemPrompt, q.prompt], ['gpt-6-luna', 'low', 'plan', null, 0, 'sys', 'msg'])
  assert.deepEqual(q.lean, { mcpServers: [] })
  assert.equal(q.controlPlane, undefined)
})

test('an added runtime with no Plan mode gets Ask instead', async () => {
  const reqs: TurnRequest[] = []
  const engine = fakeEngine(reqs, (q) => (q.mode === 'plan' ? { text: '', error: 'Gemini CLI has no mode set for Plan: add modes.plan' } : { text: '{"job":2}' }))
  const { r } = router({ assistant: { agent: 'gemini', model: 'agent:gemini:gemini-pro' }, engines: { 'agent:gemini': engine } })
  assert.equal(await r.classify('sys', 'msg'), '{"job":2}')
  assert.deepEqual(reqs.map((q) => [q.mode, q.model]), [['plan', 'gemini-flash'], ['ask', 'gemini-flash']])
})

test("a failed call throws (so the Assistant answers) and Settings says why in one line; the next good call clears it", async () => {
  let fail = true
  const claude: OneShot = { complete: async () => { if (fail) throw new Error('Not logged in · Please run /login\nstack…'); return '{}' } }
  const { r } = router({ claude })
  await assert.rejects(r.classify('s', 'p'), /Not logged in/)
  assert.equal((await r.view()).problem, 'Last routing failed (Not logged in · Please run /login), so the Assistant answered')
  fail = false
  await r.classify('s', 'p')
  assert.equal((await r.view()).problem, null)
})

test("a pick that can't run says so before any call: a runtime not installed, or a ROUTER_MODEL that isn't a model", async () => {
  const { r } = router({ assistant: { agent: 'codex', model: 'codex:gpt-6.2-sol' }, cat: catalog(false) })
  assert.match((await r.view()).problem!, /^Codex isn't installed or is turned off, so the Assistant answers everything$/)
  await assert.rejects(r.classify('s', 'p'), /codex can't run codex:gpt-6-luna here/)
  const bad = router({ env: 'gpt-9' })
  assert.equal((await bad.r.view()).problem, 'ROUTER_MODEL "gpt-9" isn\'t a model, so the Assistant answers everything')
  await assert.rejects(bad.r.classify('s', 'p'), /isn't a model/)
})

test('Settings saves a runtime + model (checked like a combo) and can go back to the default', async () => {
  const { r, settings } = router()
  await assert.rejects(r.set({ engine: 'codex', model: 'claude:haiku' }), /Codex can't run Haiku 5.5/)
  await assert.rejects(r.set({ engine: 'claude' }), /router must be/)
  const v = await r.set({ engine: 'gemini', model: 'agent:gemini:gemini-flash' })
  assert.deepEqual([v.engineLabel, v.modelLabel, v.source], ['Gemini CLI', 'Gemini Flash', 'set'])
  assert.deepEqual(JSON.parse(settings.data[SAVED_KEY]!), { engine: 'gemini', model: 'agent:gemini:gemini-flash' })
  assert.equal((await r.set(null)).source, 'default')
  // ROUTER_MODEL still wins over a saved pick.
  const env = router({ env: 'sonnet' })
  await env.r.set({ engine: 'codex', model: 'codex:gpt-6-luna' })
  assert.deepEqual([(await env.r.view()).model, (await env.r.view()).source], ['claude:sonnet', 'env'])
})

// ---------- end to end on fake agents (no Codex or Gemini subscription here) ----------

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

test('end to end: the classifier answers through the Codex ACP adapter and an added ACP runtime', async () => {
  const dir = tempDir('router-e2e-')
  const turnsDir = join(dir, 'turns')
  mkdirSync(turnsDir, { recursive: true })
  const log = join(dir, 'codex.log')
  const codex = new CodexAcp({ adapter: { bin: process.execPath, args: [FAKE_CODEX] }, codexBin: '/bin/true', cwd: '/tmp', turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: { FAKE_ACP_LOG: log } })
  const agentDir = join(dir, 'agent')
  const fakeEnv = { FAKE_AGENT_DIR: agentDir, FAKE_AGENT_MODELS: 'gemini-pro,gemini-flash' }
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(dir, 'config', 'agents'), trash: new Bin(join(dir, 'bin')) }),
    discovery: new DiscoveryFiles(join(dir, 'agent-registry')),
    plugins: new AgentPlugins(join(dir, 'config', 'agent-adapters')),
    which: (c) => c,
    envValue: () => undefined,
    folder: () => null,
    acp: (o) => new RegistryAcp({ def: o.def, bin: o.bin, agentEnv: o.env, discovered: o.discovered, remember: o.remember, cwd: dir, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: fakeEnv }),
    probe: (o) => probeAcp({ ...o, env: { ...process.env, ...fakeEnv, ...o.env }, dir, timeoutMs: 10_000 }),
    pluginDir: (id) => join(dir, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [{ id: 'claude', name: 'Claude Code', installed: true }],
  })
  await registry.create({ id: 'gemini', name: 'Gemini CLI', transport: 'acp', command: process.execPath, args: [FAKE_AGENT], modes: { ask: 'careful', acceptEdits: 'edits', auto: 'yolo' } })
  const engines: Record<string, TurnEngine> = { codex, 'agent:gemini': (await registry.engine('gemini'))! }
  const timings: string[] = []
  for (const [agent, model] of [['codex', 'codex:gpt-6.2-sol'], ['gemini', 'agent:gemini:gemini-pro']] as const) {
    const { r } = router({ assistant: { agent, model }, engines })
    const t0 = performance.now()
    const out = await r.classify('Answer only JSON.', 'route this')
    timings.push(`${agent}: ${Math.round(performance.now() - t0)} ms`)
    assert.ok(out.length > 0, `${agent} answered`)
    assert.equal((await r.view()).problem, null)
  }
  // The fake Gemini maps no Plan mode, so it ran in Ask ("careful").
  assert.ok(readFileSync(join(agentDir, 'log.jsonl'), 'utf8').includes('route this'))
  if (process.env.ROUTER_TIMINGS) console.log(`first reply: ${timings.join(', ')}`)
})
