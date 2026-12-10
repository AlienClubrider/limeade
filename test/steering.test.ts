// Steering protocols in engine definitions (issue #26): checking a block, and running it against a fake ACP
// engine that advertises, negotiates, answers and settles messages as each test says. No model runs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acpCapabilities, checkDefinition, type AgentDefinition, type Discovered } from '../src/domain/agent-registry.ts'
import { STANDARD_STEERING, conditionsProblem, fillTemplate, readState, steeringFor, type SteeringProtocol } from '../src/domain/steering.ts'
import { RegistryAcp, probeAcp } from '../src/adapters/registry-acp.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import { entryText, testText } from '../src/cli/agents.ts'
import { recordSteer } from '../src/adapters/turn-files.ts'
import type { EngineEvent, Steer, TurnRequest } from '../src/ports.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'steering-test-'))

/** A block for the fake's test extension: inputs by our id, answers in `outcome`, updates in `_test/steer_update`. */
const block = (over: Partial<SteeringProtocol> = {}): SteeringProtocol => ({
  initializeMeta: { steering: { version: 2 } },
  require: [{ path: '_meta.steering.supported', equals: true }, { path: '_meta.steering.version', min: 1, max: 2 }],
  request: { method: '_test/steer', params: { sessionId: '$session', prompt: '$prompt', inputId: '$input' } },
  response: { state: 'outcome', map: { injected: 'delivered', accepted: 'accepted', busy: 'rejected' } },
  updates: { method: '_test/steer_update', inputId: 'inputId', state: 'state', map: { delivered: 'delivered', returned: 'returned' } },
  ...over,
})
const def = (over: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id: 'fake', name: 'Fake Agent', transport: 'acp', command: process.execPath, args: [FAKE], steering: block(), ...over,
})
const ADVERTISES = JSON.stringify({ steering: { supported: true, version: 2 } })

// ---------- checking a block ----------

test('a steering block is checked with errors that say how to fix them', () => {
  const msgs = (steering: unknown, over: Partial<AgentDefinition> = {}) => checkDefinition({ ...def(over), steering }).map((p) => `${p.level} ${p.path}: ${p.message}`).join('\n')
  assert.equal(msgs(block()), '')
  assert.match(msgs({ ...block(), reqest: {} }), /error steering.reqest: unknown field 'reqest'/)
  assert.match(msgs({ ...block(), request: { method: 'session/prompt', params: { sessionId: '$session', prompt: '$prompt', inputId: '$input' } } }), /steering.request.method: can't be session\/prompt: that's ACP's own/)
  assert.match(msgs({ ...block(), request: { method: 'steer me', params: { sessionId: '$session', prompt: '$prompt' } } }), /isn't a method name/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { sessionId: '$session' } } }), /put "\$prompt" \(the message\) in exactly once/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { prompt: '$prompt', inputId: '$input' } } }), /put "\$session" in/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { sessionId: '$session', prompt: '$prompt', t: '$turn' } } }), /"\$turn" needs steering.turnState.turnId/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { sessionId: '$session', prompt: '$prompt', c: '$conn' } } }), /'\$conn' isn't a placeholder/)
  assert.match(msgs({ ...block(), require: [] }), /give at least one condition/)
  assert.match(msgs({ ...block(), require: [{ path: 'a', equals: 1, min: 0 }] }), /exactly one of/)
  assert.match(msgs({ ...block(), response: { state: 'outcome', map: { ok: 'done' } } }), /'done' isn't a state/)
  // Receipt isn't delivery: accepted needs the updates that settle it, and updates only settle.
  assert.match(msgs({ ...block(), updates: undefined }), /error steering.updates: the answer can be accepted, queued, carried or deferred, which isn't final/)
  assert.match(msgs({ ...block(), updates: { ...block().updates!, map: { seen: 'accepted' } } }), /updates must be able to settle a message/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { sessionId: '$session', prompt: '$prompt' } } }), /updates can't be matched to a message/)
  // No credentials in a definition.
  assert.match(msgs({ ...block(), initializeMeta: { token: 'abc' } }), /don't put a key in the file/)
  assert.match(msgs({ ...block(), request: { method: '_x', params: { sessionId: '$session', prompt: '$prompt', inputId: '$input', k: 'sk-live-1234' } } }), /looks like a key/)
  // Plugins steer themselves; the old flag next to a block is only a warning.
  assert.match(checkDefinition({ id: 'p', name: 'P', transport: 'adapter', adapter: 'p', steering: block() }).map((p) => p.message).join(), /only for ACP agents/)
  assert.match(msgs(block(), { capabilities: { steering: true } }), /^warning capabilities.steering: the steering block decides/)
})

test('conditions, templates and answers read the way a block says', () => {
  const init = { _meta: { steering: { supported: true, version: 3 } } }
  assert.equal(conditionsProblem([{ path: '_meta.steering.supported', equals: true }], init), null)
  assert.equal(conditionsProblem(block().require, init), '_meta.steering.version is 3, needs 1–2')
  assert.equal(conditionsProblem(block().require, {}), '_meta.steering.supported is missing, needs true')
  assert.equal(conditionsProblem([{ path: 'v', oneOf: ['a', 'b'] }], { v: 'sk-secretsecretsecret1234' }), "v is a value that isn't shown, needs one of \"a\", \"b\"")
  assert.deepEqual(fillTemplate({ s: '$session', p: '$prompt', x: ['$input'], keep: 'text' }, { session: 's1', prompt: [{ type: 'text', text: 'hi' }], input: 'm1' }),
    { s: 's1', p: [{ type: 'text', text: 'hi' }], x: ['m1'], keep: 'text' })
  assert.deepEqual(readState({ outcome: 'injected' }, 'outcome', { injected: 'delivered' }), { state: 'delivered', word: 'injected', known: true })
  // A word the block doesn't know: Limeade keeps the message.
  assert.equal(readState({ outcome: 'weird' }, 'outcome', { injected: 'delivered' }).state, 'rejected')
  assert.equal(readState({ outcome: 'toString' }, 'outcome', { injected: 'delivered' }).known, false)
})

test('the old capabilities.steering flag stands for the standard extension, negotiated like any block', () => {
  assert.equal(steeringFor({ capabilities: { steering: true } }), STANDARD_STEERING)
  assert.equal(steeringFor({}), null)
  assert.deepEqual(checkDefinition({ ...def({ steering: undefined }), capabilities: { steering: true } }), [])
  // A flag alone isn't "on": until negotiated it's only configured.
  const c = acpCapabilities(def({ steering: undefined, capabilities: { steering: true } }), { at: 'now' })
  assert.equal(c.steering.supported, null)
  assert.match(c.steering.note!, /Set up \(_session\/steering\); not negotiated yet/)
  assert.equal(acpCapabilities(def({ steering: undefined }), null).steering.supported, false)
})

// ---------- running it ----------

interface Run {
  r: Awaited<ReturnType<RegistryAcp['run']>>
  took: (boolean | 'unsettled')[]
  steerable: boolean
  returned: string[]
  sent: any[]
  log: any[]
  remembered: Discovered | null
}

/**
 * Runs one turn on the fake (a "slow" prompt) and, once it streams, sends `steers` in (by id). `agentEnv`
 * says what the fake advertises and how it steers.
 */
async function steeredTurn(agentEnv: Record<string, string>, o: {
  definition?: AgentDefinition; steers?: string[]; prompt?: string; abortAfterSteer?: boolean; onStartDir?: (dir: string) => void; approve?: (e: any) => void
} = {}): Promise<Run> {
  const root = tmp()
  const turnsDir = join(root, 'turns')
  const agentDir = join(root, 'agent')
  mkdirSync(turnsDir, { recursive: true })
  let remembered: Discovered | null = null
  const engine = new RegistryAcp({
    def: o.definition ?? def(), bin: process.execPath, agentEnv: () => ({}), discovered: () => remembered, remember: (d) => (remembered = d),
    cwd: root, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500,
    env: { FAKE_AGENT_DIR: agentDir, FAKE_AGENT_SLOW_STEPS: '20', FAKE_AGENT_SESSIONS: 'none', FAKE_AGENT_MODES: '', ...agentEnv },
  })
  let steer: Steer | undefined
  let steerable = false
  const took: Promise<boolean | 'unsettled'>[] = []
  const returned: string[] = []
  const ac = new AbortController()
  let sentIn = false
  const req: TurnRequest = {
    prompt: o.prompt ?? 'slow', history: [], model: 'default', effort: 'medium', mode: 'ask', sessionId: null, signal: ac.signal,
    onSteerable: (s) => ((steer = s), (steerable = true)),
    onSteerReturned: (id) => returned.push(id),
    onStart: (handle) => o.onStartDir?.(join(turnsDir, handle)),
    onEvent: (e: EngineEvent) => {
      if (e.type === 'approval') o.approve?.(e)
      if (e.type === 'text' && !sentIn && steer) {
        sentIn = true
        for (const id of o.steers ?? []) took.push(steer({ id, prompt: `note ${id}` }))
        if (o.abortAfterSteer) setTimeout(() => ac.abort(), 150)
      }
    },
  }
  const r = await engine.run(req)
  // A steer the turn never answered would hang here: count it as such instead.
  const settled = await Promise.all(took.map((p) => Promise.race([p, new Promise<'unsettled'>((res) => setTimeout(() => res('unsettled'), 2_000))])))
  const log = existsSync(join(agentDir, 'log.jsonl')) ? readFileSync(join(agentDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  return { r, took: settled, steerable, returned, sent: log.filter((m) => m.method === '_test/steer' || m.method === '_session/steering'), log, remembered }
}

const steerEnv = (s: object, meta = ADVERTISES) => ({ FAKE_AGENT_INIT_META: meta, FAKE_AGENT_STEER: JSON.stringify({ method: '_test/steer', ...s }) })

test('negotiated on the connection: a delivered message goes in once, with the block\'s payload', async () => {
  const run = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }), { steers: ['m-1'] })
  assert.equal(run.r.error, undefined)
  assert.equal(run.steerable, true)
  assert.deepEqual(run.took, [true])
  assert.equal(run.sent.length, 1)
  assert.deepEqual(run.sent[0].params.prompt, [{ type: 'text', text: 'note m-1' }])
  assert.equal(run.sent[0].params.inputId, 'm-1')
  assert.match(run.sent[0].params.sessionId, /^fs-/)
  // The initialize metadata went out, and the result is remembered for diagnostics.
  assert.deepEqual(run.log.find((m) => m.method === 'initialize').params._meta, { steering: { version: 2 } })
  assert.equal(run.remembered?.steering?.state, 'negotiated')
  assert.deepEqual(run.returned, [])
})

test('unsupported or a version mismatch: no steering on that connection, messages wait for the next turn', async () => {
  const missing = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }, JSON.stringify({})), { steers: ['m-1'] })
  assert.equal(missing.r.error, undefined)
  assert.equal(missing.steerable, false)
  assert.equal(missing.sent.length, 0)
  assert.equal(missing.remembered?.steering?.state, 'unsupported')
  const old = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }, JSON.stringify({ steering: { supported: true, version: 3 } })))
  assert.equal(old.steerable, false)
  assert.equal(old.remembered?.steering?.detail, '_meta.steering.version is 3, needs 1–2')
  const c = acpCapabilities(def(), old.remembered)
  assert.equal(c.steering.supported, false)
  assert.match(c.steering.note!, /doesn't offer it: _meta.steering.version is 3, needs 1–2\. Messages sent mid-turn wait for the next turn/)
})

test('an opt-in that fails leaves steering off and the turn running', async () => {
  const d = def({ steering: block({ enable: { method: '_test/enable', params: { sessionId: '$session' }, require: [{ path: 'enabled', equals: true }] } }) })
  const failed = await steeredTurn(steerEnv({ enable: { method: '_test/enable', error: 'not today' } }), { definition: d, steers: ['m-1'] })
  assert.equal(failed.r.error, undefined)
  assert.equal(failed.steerable, false)
  assert.equal(failed.remembered?.steering?.state, 'failed')
  assert.match(failed.remembered!.steering!.detail!, /_test\/enable: not today/)
  const refused = await steeredTurn(steerEnv({ enable: { method: '_test/enable', result: { enabled: false } } }), { definition: d })
  assert.equal(refused.remembered?.steering?.state, 'unsupported')
  const ok = await steeredTurn(steerEnv({ enable: { method: '_test/enable', result: { enabled: true } }, answer: { outcome: 'injected' } }), { definition: d, steers: ['m-1'] })
  assert.deepEqual(ok.took, [true])
  assert.ok(ok.log.findIndex((m) => m.method === '_test/enable') < ok.log.findIndex((m) => m.method === '_test/steer'))
})

test('rejected, an unknown word or an error: Limeade keeps the message (runs it next), sent once', async () => {
  for (const s of [{ answer: { outcome: 'busy' } }, { answer: { outcome: 'what' } }, { error: 'nope' }]) {
    const run = await steeredTurn(steerEnv(s), { steers: ['m-1'] })
    assert.deepEqual(run.took, [false], JSON.stringify(s))
    assert.equal(run.sent.length, 1)
  }
})

test('receipt is not delivery: accepted waits for the update that settles it', async () => {
  const delivered = await steeredTurn(steerEnv({ answer: { outcome: 'accepted' }, updates: [{ ms: 100, state: 'delivered' }] }), { steers: ['m-1'] })
  assert.deepEqual(delivered.took, [true])
  const back = await steeredTurn(steerEnv({ answer: { outcome: 'accepted' }, updates: [{ ms: 100, state: 'returned' }] }), { steers: ['m-1'] })
  assert.deepEqual(back.took, [false])
  // Accepted and never settled before the turn ended: handed back, never lost.
  const silent = await steeredTurn(steerEnv({ answer: { outcome: 'accepted' } }), { steers: ['m-1'] })
  assert.deepEqual(silent.took, [false])
})

test("an update for the agent's own id that beats the steer's answer still counts", async () => {
  const d = def({ steering: block({
    request: { method: '_test/steer', params: { sessionId: '$session', prompt: '$prompt' } },
    response: { state: 'outcome', inputId: 'id', map: { accepted: 'accepted' } },
  }) })
  const run = await steeredTurn(steerEnv({ answer: { outcome: 'accepted', id: '$agentId' }, delayMs: 300, updates: [{ ms: 50, state: 'delivered', by: 'agent' }] }), { definition: d, steers: ['m-1'] })
  assert.deepEqual(run.took, [true])
})

test('duplicate and stale updates are ignored: another turn\'s, and anything after the first final word', async () => {
  const d = def({ steering: block({
    turnState: { method: '_test/turn', params: { sessionId: '$session' }, require: [{ path: 'state', equals: 'running' }], turnId: 'turnId' },
    updates: { ...block().updates!, turnId: 'turnId' },
  }) })
  const run = await steeredTurn(steerEnv({
    turnState: { method: '_test/turn', result: { state: 'running', turnId: 't1' } },
    answer: { outcome: 'accepted' },
    updates: [{ ms: 50, state: 'delivered', turnId: 't0' }, { ms: 100, state: 'returned', turnId: 't1' }, { ms: 150, state: 'delivered', turnId: 't1' }],
  }), { definition: d, steers: ['m-1'] })
  assert.deepEqual(run.took, [false])
  // The turn isn't running by the agent's own account: not sent at all.
  const idle = await steeredTurn(steerEnv({ turnState: { method: '_test/turn', result: { state: 'idle' } }, answer: { outcome: 'injected' } }), { definition: d, steers: ['m-1'] })
  assert.deepEqual(idle.took, [false])
  assert.equal(idle.sent.length, 0)
})

test('completion racing a steer: any answer while the connection lives counts; none before it closes hands it back', async () => {
  // The turn is a few dots long; the steer's answer comes after it ended.
  const inTime = await steeredTurn({ ...steerEnv({ answer: { outcome: 'injected' }, delayMs: 1_500 }), FAKE_AGENT_SLOW_STEPS: '3' }, { steers: ['m-1'] })
  assert.deepEqual(inTime.took, [true])
  // Past the settling window the agent still had it (the connection stays open until it stops): its word stands.
  const late = await steeredTurn({ ...steerEnv({ answer: { outcome: 'injected' }, delayMs: 4_000 }), FAKE_AGENT_SLOW_STEPS: '3' }, { steers: ['m-1'] })
  assert.deepEqual(late.took, [true])
  // No answer before the agent stopped (it let go): Limeade's again, once.
  const never = await steeredTurn({ ...steerEnv({ answer: { outcome: 'injected' }, delayMs: 60_000 }), FAKE_AGENT_SLOW_STEPS: '3' }, { steers: ['m-1'] })
  assert.deepEqual(never.took, [false])
})

test('cancelling the turn hands back a message the agent only queued', async () => {
  const run = await steeredTurn(steerEnv({ answer: { outcome: 'accepted' } }), { steers: ['m-1'], abortAfterSteer: true })
  assert.deepEqual(run.took, [false])
})

test('the agent exiting mid-turn hands its messages back at once', async () => {
  const run = await steeredTurn(steerEnv({ exitOnSteer: true }), { steers: ['m-1'] })
  assert.ok(run.r.error)
  assert.deepEqual(run.took, [false])
})

test('the same message handed in twice goes to the agent once', async () => {
  const run = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }), { steers: ['m-1', 'm-1'] })
  assert.equal(run.sent.length, 1)
  assert.ok(run.took.includes(true))
})

test('after a hub restart, a message an earlier hub recorded but the agent never got comes back once', async () => {
  const run = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }), { onStartDir: (dir) => recordSteer(dir, 'old-1') })
  assert.deepEqual(run.returned, ['old-1'])
})

test('a refused tool\'s reason: through the protocol once negotiated, else the turn stops', async () => {
  const say = (e: any) => e.answer('no', 'not that folder')
  const off = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }, JSON.stringify({})), { prompt: 'permit slow', approve: say })
  assert.ok(off.log.some((m) => m.method === 'session/cancel'))
  assert.equal(off.sent.length, 0)
  const on = await steeredTurn(steerEnv({ answer: { outcome: 'injected' } }), { prompt: 'permit slow', approve: say })
  assert.deepEqual(on.sent.map((m) => m.params.prompt), [[{ type: 'text', text: 'not that folder' }]])
  assert.ok(!on.log.some((m) => m.method === 'session/cancel'))
})

test('an existing definition with capabilities.steering still steers through _session/steering, once negotiated', async () => {
  const d = def({ steering: undefined, capabilities: { steering: true } })
  const env = { FAKE_AGENT_INIT_META: JSON.stringify({ steering: { supported: true } }), FAKE_AGENT_STEER: JSON.stringify({ method: '_session/steering', answer: { outcome: 'injected' } }) }
  const run = await steeredTurn(env, { definition: d, steers: ['m-1'] })
  assert.deepEqual(run.took, [true])
  assert.equal(run.sent[0].method, '_session/steering')
  assert.equal(run.sent[0].params._meta.steering.idleBehavior, 'promptRequired')
  // Not advertised: not on.
  const silent = await steeredTurn({ ...env, FAKE_AGENT_INIT_META: '{}' }, { definition: d, steers: ['m-1'] })
  assert.equal(silent.steerable, false)
})

// ---------- the connection test and diagnostics ----------

test('the connection test negotiates steering and diagnostics say configured, negotiated or unsupported', async () => {
  const root = tmp()
  const state = join(root, 'state')
  let agentEnv: Record<string, string> = {}
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(root, 'config', 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(root, 'config', 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: (n) => (n === 'FAKE_KEY' ? 'sk-live-supersecretvalue123' : undefined),
    folder: () => null,
    acp: () => { throw new Error('no turns here') },
    probe: (o) => probeAcp({ ...o, env: { ...process.env, FAKE_AGENT_DIR: join(root, 'agent'), ...agentEnv, ...o.env }, dir: state, timeoutMs: 10_000 }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [],
  })
  const created = await registry.create(def({ env: { FAKE_AGENT_SECRET: '${FAKE_KEY}' } }))
  assert.deepEqual(created.steering, { state: 'configured', method: '_test/steer' })
  agentEnv = steerEnv({})
  const ok = await registry.test('fake')
  assert.equal(ok.ok, true)
  assert.match(testText(ok), /ok {3}steering {3}negotiated \(_test\/steer\)/)
  assert.equal(ok.entry.steering?.state, 'negotiated')
  assert.match(entryText(ok.entry), /Takes messages mid-turn\s+yes · Negotiated \(_test\/steer\)/)
  agentEnv = steerEnv({}, JSON.stringify({ steering: { supported: true, version: 9 } }))
  const bad = await registry.test('fake')
  assert.equal(bad.ok, false)
  assert.equal(bad.entry.steering?.state, 'unsupported')
  assert.match(testText(bad), /FAIL steering {3}the agent doesn't offer it: _meta.steering.version is 9, needs 1–2/)
  // Changing the block makes it "configured" again until it negotiates.
  const changed = await registry.replace('fake', def({ env: { FAKE_AGENT_SECRET: '${FAKE_KEY}' }, steering: block({ request: { method: '_test/steer2', params: { sessionId: '$session', prompt: '$prompt', inputId: '$input' } } }) }))
  assert.equal(changed.steering?.state, 'configured')
  // No key in anything shown.
  const shown = JSON.stringify([ok, bad, changed]) + testText(ok) + entryText(bad.entry)
  assert.ok(!shown.includes('supersecret'))
})
