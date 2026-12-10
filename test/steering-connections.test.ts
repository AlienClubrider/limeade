// Connection-scoped steering (issue #28): a fake ACP engine whose extension lives under a literal namespaced
// key, takes its opt-in in clientCapabilities._meta, gives a connection id in initialize, wants the running
// turn's id on every steer, reports several inputs per notice, keeps input past the turn (carried, deferred)
// and hands it back on request. Deterministic; no model runs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acpCapabilities, checkDefinition, steeringStatus, type AgentDefinition, type Discovered } from '../src/domain/agent-registry.ts'
import { agentIdsAt, fillTemplate, idsAt, initializeParams, negotiate, valueAt, waitingIds, type SteeringProtocol } from '../src/domain/steering.ts'
import { RegistryAcp, probeAcp } from '../src/adapters/registry-acp.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { AgentRegistry } from '../src/app/agent-registry.ts'
import { entryText, testText } from '../src/cli/agents.ts'
import type { EngineEvent, Steer, TurnRequest } from '../src/ports.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const NS = 'com.example.engine/steering'
const AT = '/agentCapabilities/_meta/com.example.engine~1steering'
const UP = '/update/_meta/com.example.engine~1steering'

/** The fake's extension, written as a block: no engine-specific code anywhere. */
const block = (over: Partial<SteeringProtocol> = {}): SteeringProtocol => ({
  clientCapabilitiesMeta: { [NS]: { version: 1 } },
  require: [{ path: `${AT}/version`, equals: 1 }],
  connection: `${AT}/connectionId`,
  turnState: {
    method: '_example/turn/state', params: { sessionId: '$session', connectionId: '$connection' },
    turnId: '/activeTurnId', waiting: { list: '/waitingInput', inputId: '/inputId' },
  },
  request: { method: '_example/turn/steer', params: { sessionId: '$session', connectionId: '$connection', expectedTurnId: '$turn', requestId: '$request', prompt: '$prompt' } },
  response: { state: '/status', inputId: '/inputId', turnId: '/acceptedTurnId', map: { accepted: 'accepted', delivered: 'delivered', rejected: 'rejected', carried: 'carried', deferred: 'deferred' } },
  updates: {
    method: 'session/update', when: [{ path: '/update/sessionUpdate', equals: 'session_info_update' }],
    inputIds: `${UP}/inputIds`, turnId: `${UP}/turnId`, state: `${UP}/status`,
    map: { accepted: 'accepted', delivered: 'delivered', carried: 'carried', deferred: 'deferred', returned: 'returned', rejected: 'rejected' },
  },
  return: { method: '_example/steers/return', params: { sessionId: '$session', connectionId: '$connection', requestId: '$request', inputId: '$agentInput' }, returned: '/returned' },
  ...over,
})
const def = (over: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id: 'fake', name: 'Fake Agent', transport: 'acp', command: process.execPath, args: [FAKE], steering: block(), ...over,
})

// ---------- the block ----------

test('pointer paths address literal keys with dots and slashes; dot paths still work', () => {
  const init = { agentCapabilities: { _meta: { [NS]: { version: 1, connectionId: 'c1' } } }, a: { b: 2 } }
  assert.equal(valueAt(init, `${AT}/version`), 1)
  assert.equal(valueAt(init, 'a.b'), 2)
  assert.equal(valueAt({ 'x~y': 1 }, '/x~0y'), 1)
  assert.equal(valueAt({ a: {} }, '/a/toString'), undefined)
  assert.deepEqual(idsAt({ ids: ['i1', 'i2'] }, '/ids'), ['i1', 'i2'])
  assert.deepEqual(idsAt({ id: 'i1' }, 'id'), ['i1'])
  assert.deepEqual(waitingIds({ waitingInput: [{ inputId: 'i1' }, { inputId: 'i2' }] }, { list: '/waitingInput', inputId: '/inputId' }), ['i1', 'i2'])
  // The opt-in lands in clientCapabilities._meta; top-level _meta as before.
  const p = initializeParams(block({ initializeMeta: { top: true } }), { terminal: false })
  assert.deepEqual(p, { protocolVersion: 1, _meta: { top: true }, clientCapabilities: { terminal: false, _meta: { [NS]: { version: 1 } } } })
})

test('the new fields are checked with errors that say how to fix them', () => {
  const msgs = (steering: unknown) => checkDefinition({ ...def(), steering }).map((p) => `${p.level} ${p.path}: ${p.message}`).join('\n')
  assert.equal(msgs(block()), '')
  assert.match(msgs({ ...block(), connection: '/a/b~2' }), /steering.connection: '\/a\/b~2' isn't a JSON Pointer/)
  const { connection: _c, ...noConn } = block()
  assert.match(msgs(noConn), /"\$connection" needs steering.connection/)
  assert.match(msgs({ ...block(), return: undefined }), /steering.return: a message can be deferred/)
  assert.match(msgs({ ...block(), turnState: { ...block().turnState!, waiting: undefined } }), /steering.turnState.waiting: a message can be carried/)
  assert.match(msgs({ ...block(), updates: { ...block().updates!, inputId: '/x' } }), /give one of "inputId" .* or "inputIds"/)
  assert.match(msgs({ ...block(), return: { ...block().return!, returned: undefined } }), /steering.return.returned: where the answer lists/)
  assert.match(msgs({ ...block(), request: { ...block().request, params: { ...block().request.params, x: '$agentInput' } } }), /\$agentInput can't be used here/)
  assert.match(msgs({ ...block(), clientCapabilitiesMeta: { [NS]: { token: 'abc' } } }), /don't put a key in the file/)
})

test('one negotiation for turns and the connection test: version, connection id, opt-in', async () => {
  const init = (meta: unknown) => ({ agentCapabilities: { _meta: { [NS]: meta } } })
  const never = async () => { throw new Error('not asked') }
  assert.deepEqual(await negotiate(block(), init({ version: 1, connectionId: 'c1' }), 's', never), { state: 'negotiated', connection: 'c1' })
  assert.deepEqual(await negotiate(block(), init({ version: 2, connectionId: 'c1' }), 's', never), { state: 'unsupported', detail: `${AT}/version is 2, needs 1` })
  assert.equal((await negotiate(block(), init({ version: 1 }), 's', never)).detail, `${AT}/connectionId is missing, needs this connection's id`)
  const asked: unknown[] = []
  const p = block({ enable: { method: '_example/enable', params: { sessionId: '$session', connectionId: '$connection' } } })
  assert.equal((await negotiate(p, init({ version: 1, connectionId: 'c9' }), 's1', async (_m, params) => (asked.push(params), {}))).state, 'negotiated')
  assert.deepEqual(asked, [{ sessionId: 's1', connectionId: 'c9' }])
})

// ---------- running it ----------

interface Turn {
  r: Awaited<ReturnType<RegistryAcp['run']>>
  took: (boolean | 'unsettled')[]
  steerable: boolean
  returned: string[]
  log: any[]
  events: EngineEvent[]
}

/** One engine (and agent folder) across turns, so a later turn reopens the session an earlier one left. */
function rig(conn: object, o: { definition?: AgentDefinition; env?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'steering-conn-'))
  const turnsDir = join(root, 'turns')
  const agentDir = join(root, 'agent')
  mkdirSync(turnsDir, { recursive: true })
  const state = { remembered: null as Discovered | null, conn }
  const engine = () => new RegistryAcp({
    def: o.definition ?? def(), bin: process.execPath, agentEnv: () => ({}), discovered: () => state.remembered, remember: (d) => (state.remembered = d),
    cwd: root, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500,
    env: { FAKE_AGENT_DIR: agentDir, FAKE_AGENT_SLOW_STEPS: '20', FAKE_AGENT_SESSIONS: 'resume', FAKE_AGENT_MODES: '', FAKE_AGENT_CONN: JSON.stringify(state.conn), ...o.env },
  })
  const log = () => (existsSync(join(agentDir, 'log.jsonl')) ? readFileSync(join(agentDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  async function turn(t: { prompt?: string; sessionId?: string | null; steers?: string[]; abortAfterSteer?: boolean } = {}): Promise<Turn> {
    const before = log().length
    let steer: Steer | undefined
    let steerable = false
    const took: Promise<boolean>[] = []
    const returned: string[] = []
    const events: EngineEvent[] = []
    const ac = new AbortController()
    let sentIn = false
    const req: TurnRequest = {
      prompt: t.prompt ?? 'slow', history: [], model: 'default', effort: 'medium', mode: 'ask', sessionId: t.sessionId ?? null, signal: ac.signal,
      onSteerable: (s) => ((steer = s), (steerable = true)),
      onSteerReturned: (id) => returned.push(id),
      onEvent: (e) => {
        events.push(e)
        if (e.type === 'text' && !sentIn && steer) {
          sentIn = true
          for (const id of t.steers ?? []) took.push(steer({ id, prompt: `note ${id}` }))
          if (t.abortAfterSteer) setTimeout(() => ac.abort(), 150)
        }
      },
    }
    const r = await engine().run(req)
    const settled = await Promise.all(took.map((p) => Promise.race([p, new Promise<'unsettled'>((res) => setTimeout(() => res('unsettled'), 2_000))])))
    return { r, took: settled, steerable, returned, log: log().slice(before), events }
  }
  return { turn, state }
}

const sent = (log: any[], m: string) => log.filter((x) => x.method === m)

test('a correction during the active turn goes into that same turn: delivered once, no next prompt', async () => {
  const { turn, state } = rig({ updates: [{ ms: 100, status: 'delivered' }] })
  const t = await turn({ steers: ['m-1'] })
  assert.equal(t.r.error, undefined)
  assert.equal(t.steerable, true)
  assert.deepEqual(t.took, [true])
  assert.deepEqual(t.returned, [])
  // The turn's own reply has it, and nothing ran as a turn of its own.
  assert.match(t.r.text, /\[steered: note m-1\]/)
  assert.equal(sent(t.log, 'session/prompt').length, 1)
  // Bound to this connection and this turn, with a fresh request id; the opt-in went in clientCapabilities._meta.
  const init = sent(t.log, 'initialize')[0]
  assert.deepEqual(init.params.clientCapabilities._meta, { [NS]: { version: 1 } })
  const s = sent(t.log, '_example/turn/steer')
  assert.equal(s.length, 1)
  assert.match(s[0].params.connectionId, /^conn-/)
  assert.equal(s[0].params.expectedTurnId, 't-1')
  assert.match(s[0].params.requestId, /^limeade-/)
  assert.equal(state.remembered?.steering?.state, 'negotiated')
})

test('accepted is not delivered: two inputs settled by one notice naming both', async () => {
  const { turn } = rig({ updates: [{ ms: 300, status: 'delivered' }] })
  const t = await turn({ steers: ['m-1', 'm-2'] })
  assert.deepEqual(t.took, [true, true])
  assert.deepEqual(t.log.filter((x) => x.notice).map((x) => x.notice.inputIds), [['in-1', 'in-2']])
  assert.match(t.r.text, /\[steered: note m-1\] \[steered: note m-2\]/)
  assert.equal(sent(t.log, 'session/prompt').length, 1)
})

test('rejected by the agent, or no turn running by its account: Limeade keeps it, sent once', async () => {
  const { turn } = rig({ steer: 'rejected' })
  const t = await turn({ steers: ['m-1'] })
  assert.deepEqual(t.took, [false])
  assert.equal(sent(t.log, '_example/turn/steer').length, 1)
  assert.equal(sent(t.log, '_example/steers/return').length, 0)
})

test('a version mismatch leaves steering off on that connection: messages wait, nothing sent', async () => {
  const { turn, state } = rig({ version: 2 })
  const t = await turn({ steers: ['m-1'] })
  assert.equal(t.r.error, undefined)
  assert.equal(t.steerable, false)
  assert.equal(sent(t.log, '_example/turn/steer').length, 0)
  assert.equal(state.remembered?.steering?.state, 'unsupported')
  // The fake refuses its methods without negotiation (-32601), as the real kind does.
  assert.match(acpCapabilities(def(), state.remembered).steering.note!, /doesn't offer it/)
})

test('carried past the turn, then the agent stopped cleanly: it let go, so it runs next, once', async () => {
  const { turn } = rig({ atEnd: 'carried' })
  const t = await turn({ steers: ['m-1'] })
  assert.deepEqual(t.took, [false])
  // Carried input can't be returned: not asked; Limeade only replays it once the agent stopped.
  assert.equal(sent(t.log, '_example/steers/return').length, 0)
  assert.equal(sent(t.log, 'session/prompt').length, 1)
})

test('deferred: handed back explicitly before it runs again; refused, it is held, never replayed', async () => {
  const back = rig({ atEnd: 'deferred' })
  const t = await back.turn({ steers: ['m-1'] })
  assert.deepEqual(t.took, [false])
  const ret = sent(t.log, '_example/steers/return')
  assert.equal(ret.length, 1)
  assert.equal(ret[0].params.inputId, 'in-1')
  assert.match(ret[0].params.connectionId, /^conn-/)
  const kept = rig({ atEnd: 'deferred', returnRefused: true })
  const k = await kept.turn({ steers: ['m-1'] })
  // Not Limeade's to run: still the agent's after the stop. Held, and diagnostics say so.
  assert.deepEqual(k.took, [true])
  assert.equal(kept.state.remembered?.steeringHeld?.length, 1)
  assert.match(acpCapabilities(def(), kept.state.remembered).steering.note!, /1 message held by the agent/)
})

test('cancelling with an accepted input: reconciled before it is queued again, once', async () => {
  const { turn } = rig({ atEnd: 'deferred' })
  const t = await turn({ steers: ['m-1'], abortAfterSteer: true })
  assert.deepEqual(t.took, [false])
  assert.equal(sent(t.log, '_example/steers/return').length, 1)
})

test('a receipt after the prompt answered counts while the connection lives; later ones are stale', async () => {
  const late = rig({ updates: [{ ms: 1_800, status: 'delivered' }] })
  const t = await late.turn({ prompt: 'slow', steers: ['m-1'] })
  assert.deepEqual(t.took, [true])
  assert.equal(sent(t.log, 'session/prompt').length, 1)
  // A delivered after returned (or twice) changes nothing.
  const dup = rig({ atEnd: 'deferred', updates: [{ ms: 2_500, status: 'delivered' }] })
  const d = await dup.turn({ steers: ['m-1'] })
  assert.deepEqual(d.took, [false])
})

test('the agent crashes holding a message: held, then the reopened session says whose it is', async () => {
  // It still keeps it: read first in the next turn, never replayed.
  const keeps = rig({ crashOnSteer: true })
  const t1 = await keeps.turn({ steers: ['m-1'] })
  assert.ok(t1.r.error)
  assert.deepEqual(t1.took, [true])
  assert.deepEqual(t1.returned, [])
  assert.equal(keeps.state.remembered?.steeringHeld?.[0]?.messageId, 'm-1')
  assert.equal(steeringStatus(def(), keeps.state.remembered).held, 1)
  keeps.state.conn = {}
  const t2 = await keeps.turn({ prompt: 'next', sessionId: t1.r.sessionId })
  assert.equal(t2.r.error, undefined)
  assert.match(t2.r.text, /\[carried: note m-1\]/)
  assert.deepEqual(t2.returned, [])
  assert.equal(keeps.state.remembered?.steeringHeld, undefined)
  // It forgot it: Limeade's again, queued once.
  const forgets = rig({ crashOnSteer: true, forgetOnCrash: true })
  const f1 = await forgets.turn({ steers: ['m-1'] })
  forgets.state.conn = {}
  const f2 = await forgets.turn({ prompt: 'next', sessionId: f1.r.sessionId })
  assert.deepEqual(f2.returned, ['m-1'])
  assert.doesNotMatch(f2.r.text, /carried/)
  assert.equal(forgets.state.remembered?.steeringHeld, undefined)
})

test('a new connection gets a new id: the old one is refused by the agent, never reused by Limeade', async () => {
  const { turn } = rig({ updates: [{ ms: 50, status: 'delivered' }] })
  const a = await turn({ steers: ['m-1'] })
  const b = await turn({ steers: ['m-2'], sessionId: a.r.sessionId })
  const ids = [...sent(a.log, '_example/turn/steer'), ...sent(b.log, '_example/turn/steer')].map((m) => m.params.connectionId)
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
  assert.deepEqual([...a.took, ...b.took], [true, true])
})

test('existing definitions, standard ACP and engines without steering are unchanged', async () => {
  const plain = rig({}, { definition: def({ steering: undefined }) })
  const t = await plain.turn({ prompt: 'hello' })
  assert.equal(t.r.error, undefined)
  assert.equal(t.steerable, false)
  assert.equal(sent(t.log, 'initialize')[0].params.clientCapabilities._meta, undefined)
  assert.equal(steeringStatus(def({ steering: undefined }), plain.state.remembered).state, 'off')
})

// ---------- diagnostics ----------

test('diagnostics tell unconfigured, a block that can\'t be used, a failed negotiation and usable steering apart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'steering-conn-diag-'))
  const state = join(root, 'state')
  let conn: object = {}
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(root, 'config', 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(root, 'config', 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: () => undefined,
    folder: () => null,
    acp: () => { throw new Error('no turns here') },
    probe: (o) => probeAcp({ ...o, env: { ...process.env, FAKE_AGENT_DIR: join(root, 'agent'), FAKE_AGENT_CONN: JSON.stringify(conn), ...o.env }, dir: state, timeoutMs: 10_000 }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [],
  })
  // Unconfigured, but the agent advertises an extension: said, so it's never silently off.
  await registry.create(def({ steering: undefined }))
  const off = await registry.test('fake')
  assert.equal(off.entry.steering?.state, 'off')
  // Not advertised to a client that didn't opt in; the off note stays plain.
  assert.match(entryText(off.entry), /Takes messages mid-turn\s+NOT SUPPORTED · Messages sent mid-turn wait for the next turn$/m)
  // Usable.
  await registry.replace('fake', def())
  const ok = await registry.test('fake')
  assert.equal(ok.entry.steering?.state, 'negotiated')
  assert.match(testText(ok), /ok {3}steering {3}negotiated \(_example\/turn\/steer\)/)
  // Negotiation failure.
  conn = { version: 3 }
  const bad = await registry.test('fake')
  assert.equal(bad.entry.steering?.state, 'unsupported')
  assert.match(testText(bad), /FAIL steering {3}the agent doesn't offer it: \/agentCapabilities\/_meta\/com.example.engine~1steering\/version is 3, needs 1/)
  // A block the schema can't express: invalid, with the reason.
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(root, 'config', 'agents', 'fake.json'), JSON.stringify({ ...def(), steering: { ...block(), request: { method: '_example/turn/steer', params: { sessionId: '$session', prompt: '$prompt', c: '$conection' } } } }))
  const invalid = (await registry.list()).find((e) => e.id === 'fake')!
  assert.equal(invalid.steering?.state, 'invalid')
  assert.match(invalid.steering!.detail!, /steering.request.params.c: '\$conection' isn't a placeholder/)
  assert.match(invalid.capabilities.steering.note!, /the block can't be used/)
})

test('an agent that advertises a steering extension nobody set up is named in the off note', () => {
  const d: Discovered = { at: 'now', agentCapabilities: { _meta: { [NS]: { version: 1 } } } }
  const s = steeringStatus(def({ steering: undefined }), d)
  assert.equal(s.state, 'off')
  assert.match(acpCapabilities(def({ steering: undefined }), d).steering.note!, /it advertises 'com.example.engine\/steering': describe it in a steering block/)
})

// ---------- the agent's ids keep their JSON type (issue #29) ----------

test('agent ids keep their JSON type for sending back; comparison keys are text', () => {
  assert.deepEqual(agentIdsAt({ inputId: 1 }, '/inputId'), [1])
  assert.deepEqual(agentIdsAt({ ids: [1, 'in-2', '', null, {}] }, '/ids'), [1, 'in-2'])
  assert.deepEqual(idsAt({ ids: [1, 'in-2'] }, '/ids'), ['1', 'in-2'])
  const ret = block().return!
  assert.deepEqual(fillTemplate(ret.params, { session: 's', agentInput: 1 }), { sessionId: 's', connectionId: undefined, requestId: undefined, inputId: 1 })
  assert.deepEqual(fillTemplate(ret.params, { session: 's', agentInput: 'in-1' }), { sessionId: 's', connectionId: undefined, requestId: undefined, inputId: 'in-1' })
})

for (const [kind, numericIds, first] of [['numeric', true, 1], ['string', false, 'in-1']] as const) {
  test(`${kind} agent ids: accepted, then delivered by a notice naming them`, async () => {
    const { turn } = rig({ numericIds, updates: [{ ms: 300, status: 'delivered' }] })
    const t = await turn({ steers: ['m-1'] })
    assert.deepEqual(t.took, [true])
    assert.deepEqual(t.log.filter((x) => x.notice).map((x) => x.notice.inputIds), [[first]])
    assert.equal(sent(t.log, '_example/steers/return').length, 0)
  })

  test(`${kind} agent ids: accepted is not delivered; the return sends the id in its own JSON type`, async () => {
    const { turn } = rig({ numericIds, atEnd: 'deferred' })
    const t = await turn({ steers: ['m-1'] })
    // Only accepted, then deferred: never delivered, so Limeade has it back once the agent returns it.
    assert.deepEqual(t.took, [false])
    const ret = sent(t.log, '_example/steers/return')
    assert.equal(ret.length, 1)
    assert.equal(ret[0].params.inputId, first)
    assert.deepEqual(t.log.filter((x) => x.notice?.status === 'returned').map((x) => x.notice.inputIds), [[first]])
  })

  test(`${kind} agent ids: a held input is kept with its type and handed back on the reopened session`, async () => {
    const h = rig({ numericIds, atEnd: 'deferred', returnRefused: true })
    const t1 = await h.turn({ steers: ['m-1'] })
    assert.deepEqual(t1.took, [true])
    assert.equal(h.state.remembered?.steeringHeld?.[0]?.agentInput, first)
    h.state.conn = { numericIds }
    const t2 = await h.turn({ prompt: 'next', sessionId: t1.r.sessionId })
    assert.equal(t2.r.error, undefined)
    const ret = sent(t2.log, '_example/steers/return')
    assert.equal(ret.length, 1)
    assert.equal(ret[0].params.inputId, first)
    assert.deepEqual(t2.log.filter((x) => x.notice?.status === 'returned').map((x) => x.notice.inputIds), [[first]])
    assert.deepEqual(t2.returned, ['m-1'])
    assert.equal(h.state.remembered?.steeringHeld, undefined)
  })
}
