import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acpCapabilities, checkDefinition, configProblem, definedModels, modeConfig, pickMode, registryModel, withHistory, type AgentDefinition } from '../src/domain/agent-registry.ts'
import { parseModelId, turnEngine, agentOfEngine } from '../src/domain/models.ts'
import { AcpReplyReader, AcpTraceReader, approvalFor, modeNotice, optionFor } from '../src/adapters/acp-turns.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from '../src/adapters/agent-definitions.ts'
import { Bin } from '../src/adapters/agent-shelves.ts'
import { NO_SESSION, RegistryAcp, genericTool, probeAcp, registryHandlePrefix } from '../src/adapters/registry-acp.ts'
import { AgentRegistry, PLUGIN_NO_SESSION } from '../src/app/agent-registry.ts'
import { entryText } from '../src/cli/agents.ts'
import { Conversations } from '../src/app/conversations.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, EngineEvent, Notice, NoticeLog, TurnRequest } from '../src/ports.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const PLUGINS = fileURLToPath(new URL('./fixtures/agent-adapters/', import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'registry-test-'))
const fakeDef = (over: Partial<AgentDefinition> = {}): AgentDefinition => ({
  id: 'fake', name: 'Fake Agent', transport: 'acp', command: process.execPath, args: [FAKE],
  modes: { ask: 'careful', acceptEdits: 'edits', auto: 'yolo' }, ...over,
})

// ---------- definitions ----------

test('a definition is checked with errors that say how to fix them', () => {
  const msgs = (raw: unknown, o = {}) => checkDefinition(raw, o).map((p) => `${p.level} ${p.path}: ${p.message}`)
  assert.deepEqual(checkDefinition(fakeDef(), { file: 'fake' }), [])
  assert.match(msgs({ ...fakeDef(), comand: 'x' }).join('\n'), /error comand: unknown field 'comand': did you mean 'command'\?/)
  assert.match(msgs({ ...fakeDef(), id: 'claude' }).join('\n'), /taken by Limeade itself/)
  assert.match(msgs({ ...fakeDef(), id: 'Fake' }).join('\n'), /lowercase letters/)
  assert.match(msgs(fakeDef(), { file: 'other' }).join('\n'), /doesn't match the file name 'other\.json'/)
  assert.match(msgs({ id: 'x', name: 'X', transport: 'acp' }).join('\n'), /command is required/)
  assert.match(msgs({ id: 'x', name: 'X', transport: 'adapter', adapter: 'p', command: 'y' }).join('\n'), /command is only for ACP agents/)
  assert.match(msgs({ id: 'x', name: 'X', transport: 'ssh' }).join('\n'), /transport must be "acp".*not "ssh"/)
  assert.match(msgs({ ...fakeDef(), modes: { yolo: 'x' } }).join('\n'), /'yolo' isn't one of the app's modes/)
  assert.match(msgs({ ...fakeDef(), command: 'nope' }, { commandFound: () => false }).join('\n'), /^warning command: 'nope' isn't installed/)
  assert.equal(msgs('[]').length, 1)
  // A model may say its context window (the Playground's bar); it's a whole number of tokens.
  assert.deepEqual(checkDefinition({ ...fakeDef(), models: [{ id: 'm', label: 'M', window: 1_048_576 }] }), [])
  assert.match(msgs({ ...fakeDef(), models: [{ id: 'm', window: '1M' }] }).join('\n'), /window is the context window in tokens/)
  assert.deepEqual(definedModels({ models: [{ id: 'm', window: 1_048_576 }] }), [{ id: 'm', label: 'm', hint: '', window: 1_048_576 }])
})

test('secrets never go in a definition: references are fine, keys are refused', () => {
  const errs = (env: Record<string, string>) => checkDefinition({ ...fakeDef(), env }).filter((p) => p.level === 'error').map((p) => p.message)
  assert.deepEqual(errs({ GEMINI_API_KEY: '${GEMINI_API_KEY}', NO_TELEMETRY: '1' }), [])
  assert.match(errs({ GEMINI_API_KEY: 'abc' })[0]!, /don't put the key in the file.*"\$\{GEMINI_API_KEY\}"/)
  assert.match(errs({ HOST_ID: 'sk-live-123' })[0]!, /don't put the key in the file/)
  assert.match(errs({ X: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9' })[0]!, /don't put the key/)
  assert.match(errs({ X: 'pre-${A}' })[0]!, /whole value/)
  // An unset reference is only a warning (save the key later), and the test says so.
  const p = checkDefinition({ ...fakeDef(), env: { K: '${MISSING}' } }, { envHas: () => false })
  assert.deepEqual(p.map((x) => x.level), ['warning'])
  assert.match(checkDefinition({ id: 'x', name: 'X', transport: 'adapter', adapter: 'p', options: { apiToken: 'hunter2' } })[0]!.message, /don't put a key in the file/)
})

test('registry model ids name their agent, and only that agent runs them', () => {
  assert.deepEqual(parseModelId('agent:gemini:gemini-2.5-pro'), { engine: 'agent', name: 'gemini-2.5-pro', agent: 'gemini' })
  assert.deepEqual(registryModel('agent:gemini:default'), { agent: 'gemini', model: 'default' })
  assert.equal(turnEngine('gemini', { engine: 'agent', agent: 'gemini' }), 'agent:gemini')
  assert.equal(turnEngine('claude', { engine: 'agent', agent: 'gemini' }), null)
  assert.equal(turnEngine('gemini', { engine: 'local' }), null)
  assert.equal(turnEngine('gemini', { engine: 'claude' }), null)
  assert.equal(agentOfEngine('agent:gemini'), 'gemini')
  // Built-ins as before.
  assert.equal(turnEngine('codex', { engine: 'local' }), 'codexLocal')
})

test("a registry agent's turn folder name stays short whatever its id (the keeper's socket lives in it)", () => {
  assert.ok(registryHandlePrefix('a'.repeat(32)).length <= 'codex-'.length + 2)
  assert.notEqual(registryHandlePrefix('gemini'), registryHandlePrefix('opencode'))
})

test('modes: only the mapped one, never a broader one picked for it', () => {
  const def = { name: 'Fake', modes: { ask: 'careful' } }
  assert.deepEqual(pickMode(def, 'ask', ['careful', 'yolo']), { modeId: 'careful' })
  assert.match((pickMode(def, 'auto', ['careful', 'yolo']) as { error: string }).error, /no mode set for Auto: add modes.auto .*careful, yolo/)
  assert.match((pickMode({ name: 'Fake', modes: { ask: 'gone' } }, 'ask', ['careful']) as { error: string }).error, /has no mode 'gone'/)
  assert.deepEqual(pickMode(def, 'auto', []), { modeId: null }) // no modes at all: its own rules
})

// ---------- per-mode settings (issue #21) ----------

/** Ask and Plan read-only with manual approval, Accept edits in the workspace, Auto with no approvals. */
const perMode = (): AgentDefinition['modes'] => ({
  ask: { mode: 'careful', config: { approval: 'manual', sandbox: 'read-only' } },
  acceptEdits: { mode: 'edits', config: { approval: 'manual', sandbox: 'workspace' } },
  auto: { mode: 'yolo', config: { approval: 'never', sandbox: 'full' } },
  plan: { mode: 'careful', config: { approval: 'manual', sandbox: 'read-only' } },
})
const FAKE_CONFIG = { FAKE_AGENT_CONFIG: 'approval=manual|never;sandbox=read-only|workspace|full' }

test('per-mode settings: the string form still works, and every mode must set every option any mode sets', () => {
  const msgs = (modes: unknown, over = {}) => checkDefinition({ ...fakeDef(), modes, ...over }).map((p) => `${p.level} ${p.path}: ${p.message}`)
  assert.deepEqual(msgs({ ask: 'careful', auto: 'yolo' }), [])
  assert.deepEqual(msgs(perMode()), [])
  assert.deepEqual(msgs({ ask: 'careful', auto: { mode: 'yolo' } }), [])
  // Auto sets an option Ask leaves out: Ask would inherit Auto's value from the session.
  const leaky = msgs({ ask: 'careful', auto: { mode: 'yolo', config: { approval: 'never' } } })
  assert.match(leaky.join('\n'), /error modes.ask: Ask doesn't set 'approval', which another mode sets: give it its own value \(\{"mode": "careful", "config"/)
  assert.match(msgs({ ask: { mode: 'careful', config: { approval: 'manual' } }, plan: { mode: 'careful', config: { approval: 'manual', sandbox: 'read-only' } } }).join('\n'), /error modes.ask: Ask doesn't set 'sandbox'/)
  assert.match(msgs({ ask: { mode: 'careful', confg: {} } }).join('\n'), /error modes.ask.confg: unknown field 'confg'/)
  assert.match(msgs({ ask: {} }).join('\n'), /give "mode", "config" or both/)
  assert.match(msgs({ ask: { config: { approval: 3 } } }).join('\n'), /modes.ask.config.approval: the option's value, as text/)
  assert.match(msgs(perMode(), { config: [{ configId: 'approval', value: 'manual' }] }).join('\n'), /error config: 'approval' is set per mode and in config/)
  assert.match(msgs(perMode(), { effortConfig: 'sandbox' }).join('\n'), /error effortConfig: 'sandbox' is set per mode and by the effort chip/)
})

test("per-mode settings: a mode gets all of its options, and the agent's offer is checked", () => {
  const def = { name: 'Fake', modes: perMode() }
  assert.deepEqual(modeConfig(def, 'ask'), { config: [{ configId: 'approval', value: 'manual' }, { configId: 'sandbox', value: 'read-only' }] })
  assert.deepEqual(modeConfig({ name: 'Fake', modes: { ask: 'careful' } }, 'ask'), { config: [] })
  // A mode left out can't run once any mode sets options (even on an agent with no modes of its own).
  const { plan: _, ...noPlan } = perMode()!
  assert.match((modeConfig({ name: 'Fake', modes: noPlan }, 'plan') as { error: string }).error, /Fake has no 'approval', 'sandbox' set for Plan, which another mode sets: add it to modes.plan.config/)
  const offered = [{ id: 'approval', name: 'Approval', values: ['manual', 'never'] }, { id: 'sandbox', name: 'Sandbox', values: null }]
  assert.equal(configProblem('Fake', 'ask', [{ configId: 'approval', value: 'manual' }, { configId: 'sandbox', value: 'anything' }], offered), null)
  assert.match(configProblem('Fake', 'auto', [{ configId: 'approval', value: 'yolo' }], offered)!, /Fake's 'approval' can't be 'yolo' \(set for Auto\): it takes manual, never. Fix modes.auto.config/)
  assert.match(configProblem('Fake', 'ask', [{ configId: 'access', value: 'x' }], offered)!, /Fake has no setting 'access' \(set for Ask\): its settings are approval, sandbox/)
})

test('permission choices map strictly for added agents: a yes is never stretched into always', () => {
  const onlyAlways = [{ optionId: 'a', kind: 'allow_always' }, { optionId: 'r', kind: 'reject_always' }]
  assert.equal(optionFor('yes', onlyAlways, true), null)
  assert.equal(optionFor('always', onlyAlways, true), 'a')
  assert.equal(optionFor('no', onlyAlways, true), 'r')
  // Built-ins keep their mapping.
  assert.equal(optionFor('yes', onlyAlways), 'a')
  const req = approvalFor({ toolCall: { title: 'rm', kind: 'execute', rawInput: { command: 'rm x' } }, options: [{ optionId: 'o', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] }, genericTool, true)
  assert.deepEqual(req.choices, ['yes', 'no'])
  assert.equal(req.text, 'rm x')
  assert.equal(approvalFor({ toolCall: {}, options: [] }, genericTool).choices, undefined)
})

test('capabilities: unknown until tested, then what the agent said, and only narrowed by config', () => {
  const unknown = acpCapabilities(fakeDef(), null)
  assert.equal(unknown.sessions.supported, null)
  assert.equal(unknown.streaming.supported, true)
  const d = { at: 'now', agentCapabilities: { loadSession: false, promptCapabilities: { image: true } }, modes: [] }
  const c = acpCapabilities(fakeDef({ capabilities: { images: false } }), d)
  assert.equal(c.sessions.supported, false)
  assert.match(c.sessions.note!, /told the recent conversation/)
  assert.deepEqual([c.images.supported, c.images.source], [false, 'config'])
  assert.equal(c.modes.supported, false)
  assert.equal(c.steering.supported, false)
  assert.match(withHistory([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }], 'next', 'Fake'), /User: hi\n\nFake: yo\n\n\(The new message:\)\n\nnext$/)
})

// ---------- running a registered ACP agent ----------

function world(agentEnv: Record<string, string> = {}, keys: Record<string, string> = {}) {
  const root = tmp()
  const config = join(root, 'config')
  const state = join(root, 'state')
  const agentDir = join(root, 'agent')
  const turnsDir = join(state, 'turns')
  mkdirSync(turnsDir, { recursive: true })
  const fakeEnv = { FAKE_AGENT_DIR: agentDir, ...agentEnv }
  const registry = new AgentRegistry({
    files: new AgentDefinitionFiles({ dir: join(config, 'agents'), trash: new Bin(join(state, 'bin')) }),
    discovery: new DiscoveryFiles(join(state, 'agent-registry')),
    plugins: new AgentPlugins(join(config, 'agent-adapters')),
    which: (c) => (c.startsWith('/') && existsSync(c) ? c : null),
    envValue: (n) => keys[n],
    folder: (p) => (p.startsWith('/') && existsSync(p) ? p : null),
    acp: (o) => new RegistryAcp({
      def: o.def, bin: o.bin, agentEnv: o.env, discovered: o.discovered, remember: o.remember,
      cwd: root, turnsDir, turnTimeoutMs: 60_000, killGraceMs: 500, env: fakeEnv,
      persona: async (id) => (id === 'assistant' ? 'You are the Assistant.' : null),
    }),
    probe: (o) => probeAcp({ ...o, env: { ...process.env, ...fakeEnv, ...o.env }, dir: state, timeoutMs: 10_000 }),
    pluginDir: (id) => join(state, 'plugins', id),
    turnTimeoutMs: 60_000,
    builtIns: async () => [{ id: 'claude', name: 'Claude Code', installed: true }],
  })
  const log = () => readFileSync(join(agentDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  return { root, config, state, registry, log, agentDir }
}

const turn = (over: Partial<TurnRequest> = {}, events: EngineEvent[] = []): TurnRequest => ({
  prompt: 'hello', history: [], model: 'default', effort: 'medium', mode: 'ask', sessionId: null,
  signal: new AbortController().signal, onEvent: (e) => events.push(e), ...over,
})

test('an ACP agent registered by configuration alone runs, keeps its session, and replayed history never shows', async () => {
  const w = world()
  const entry = await w.registry.create(fakeDef())
  assert.equal(entry.usable, true)
  assert.equal(entry.capabilities.sessions.supported, null)
  const engine = (await w.registry.engine('fake'))!
  const events: EngineEvent[] = []
  const first = await engine.run(turn({}, events))
  assert.equal(first.error, undefined)
  assert.equal(first.text, 'careful: hello (#1)')
  assert.ok(first.sessionId?.startsWith('fs-'))
  assert.ok(events.some((e) => e.type === 'text'))
  // What it said about itself is kept and shown.
  const after = await w.registry.get('fake')
  assert.equal(after.capabilities.sessions.supported, true)
  assert.deepEqual(after.modes, ['careful', 'edits', 'yolo'])
  // The next turn loads the same session (a new process): its replay isn't part of the reply.
  const events2: EngineEvent[] = []
  const second = await engine.run(turn({ prompt: 'again', sessionId: first.sessionId, mode: 'acceptEdits' }, events2))
  assert.equal(second.text, 'edits: again (#2)')
  assert.ok(!events2.some((e) => e.type === 'text' && e.text.includes('REPLAY')))
  assert.ok(w.log().some((m) => m.method === 'session/load'))
})

test("a mode the definition doesn't map fails the turn plainly instead of running broader", async () => {
  const w = world()
  await w.registry.create(fakeDef({ modes: { ask: 'careful' } }))
  const r = await (await w.registry.engine('fake'))!.run(turn({ mode: 'auto' }))
  assert.match(r.error!, /Fake Agent has no mode set for Auto: add modes.auto to its definition \(its modes: careful, edits, yolo\)/)
  assert.ok(!w.log().some((m) => m.method === 'session/prompt'))
})

test('per-mode settings: Auto then Ask or Plan on a resumed session puts back every restrictive option before the prompt', async () => {
  const w = world({ FAKE_AGENT_SESSIONS: 'resume', ...FAKE_CONFIG })
  await w.registry.create(fakeDef({ modes: perMode() }))
  const engine = (await w.registry.engine('fake'))!
  const auto = await engine.run(turn({ mode: 'auto', prompt: 'go' }))
  assert.equal(auto.error, undefined)
  assert.equal(auto.text, 'yolo{approval=never,sandbox=full}: go (#1)')
  for (const [mode, prefix] of [['ask', 'careful'], ['auto', 'yolo'], ['plan', 'careful'], ['acceptEdits', 'edits']] as const) {
    const before = w.log().length
    const r = await engine.run(turn({ mode, prompt: mode, sessionId: auto.sessionId }))
    assert.equal(r.error, undefined, r.error)
    const cfg = perMode()![mode] as { config: Record<string, string> }
    assert.equal(r.text, `${prefix}{approval=${cfg.config.approval},sandbox=${cfg.config.sandbox}}: ${mode} (#${(r.text.match(/#(\d+)/) ?? [])[1]})`)
    // On the resumed session, everything is set again before any work.
    const sent = w.log().slice(before).map((m) => m.method === 'session/set_config_option' ? `${m.params.configId}=${m.params.value}` : m.method)
    assert.deepEqual(sent, ['initialize', 'session/resume', 'session/set_mode', `approval=${cfg.config.approval}`, `sandbox=${cfg.config.sandbox}`, 'session/prompt'])
  }
  // The settings it offers are kept and shown.
  assert.deepEqual((await w.registry.get('fake')).configOptions?.map((c) => `${c.id}:${c.values?.join('|')}`), ['approval:manual|never', 'sandbox:read-only|workspace|full'])
  assert.match(entryText(await w.registry.get('fake')), /Its settings \(set them per mode in modes.<mode>.config\):\n  approval: manual, never\n  sandbox: read-only, workspace, full/)
})

test("per-mode settings: an agent whose set_config_option answers without the option list still runs", async () => {
  const w = world({ FAKE_AGENT_SESSIONS: 'resume', FAKE_AGENT_BARE_SET: '1', ...FAKE_CONFIG })
  await w.registry.create(fakeDef({ modes: perMode() }))
  const engine = (await w.registry.engine('fake'))!
  const auto = await engine.run(turn({ mode: 'auto' }))
  assert.equal(auto.error, undefined, auto.error)
  const ask = await engine.run(turn({ mode: 'ask', sessionId: auto.sessionId }))
  assert.equal(ask.text, 'careful{approval=manual,sandbox=read-only}: hello (#2)')
})

test('per-mode settings: a loaded session also gets its mode settings again before the first prompt', async () => {
  const w = world({ FAKE_AGENT_SESSIONS: 'load', ...FAKE_CONFIG })
  await w.registry.create(fakeDef({ modes: perMode() }))
  const engine = (await w.registry.engine('fake'))!
  const first = await engine.run(turn({ mode: 'auto' }))
  const before = w.log().length
  const r = await engine.run(turn({ mode: 'plan', prompt: 'look', sessionId: first.sessionId }))
  assert.equal(r.text, 'careful{approval=manual,sandbox=read-only}: look (#2)')
  const sent = w.log().slice(before).map((m) => m.method)
  assert.deepEqual(sent.slice(1), ['session/load', 'session/set_mode', 'session/set_config_option', 'session/set_config_option', 'session/prompt'])
})

test("per-mode settings: an option or value the agent doesn't have, or one that doesn't stick, stops the turn before any work", async () => {
  const bad = world(FAKE_CONFIG)
  const modes = perMode()!
  await bad.registry.create(fakeDef({ modes: { ...modes, auto: { mode: 'yolo', config: { approval: 'always', sandbox: 'full' } } } }))
  const r = await (await bad.registry.engine('fake'))!.run(turn({ mode: 'auto' }))
  assert.match(r.error!, /Fake Agent's 'approval' can't be 'always' \(set for Auto\): it takes manual, never/)
  assert.ok(!bad.log().some((m) => m.method === 'session/prompt' || m.method === 'session/set_config_option'))
  // After a test, the agent page warns about it too.
  await bad.registry.test('fake')
  assert.match((await bad.registry.get('fake')).problems.map((p) => `${p.level} ${p.path}: ${p.message}`).join('\n'), /warning modes.auto: .*can't be 'always'/)

  // Setting one option quietly widens another: caught on read-back, no prompt.
  const sticky = world({ ...FAKE_CONFIG, FAKE_AGENT_CASCADE: 'sandbox=workspace>approval=never' })
  await sticky.registry.create(fakeDef({ modes: perMode() }))
  const r2 = await (await sticky.registry.engine('fake'))!.run(turn({ mode: 'acceptEdits' }))
  assert.match(r2.error!, /Fake Agent's 'approval' is 'never' after setting this mode, not 'manual'/)
  assert.ok(!sticky.log().some((m) => m.method === 'session/prompt'))

  // An agent with no such options at all.
  const none = world()
  await none.registry.create(fakeDef({ modes: perMode() }))
  const r3 = await (await none.registry.engine('fake'))!.run(turn({ mode: 'ask' }))
  assert.match(r3.error!, /Fake Agent has no setting 'approval' \(set for Ask\): its settings are none/)
  assert.ok(!none.log().some((m) => m.method === 'session/prompt'))
})

test("an agent that can't reopen sessions is told the conversation each turn", async () => {
  const w = world({ FAKE_AGENT_SESSIONS: 'none' })
  await w.registry.create(fakeDef())
  const engine = (await w.registry.engine('fake'))!
  const first = await engine.run(turn())
  assert.ok(first.sessionId?.startsWith(NO_SESSION))
  const history = [{ id: '1', at: '', role: 'user' as const, source: 'chat' as const, text: 'hello' }, { id: '2', at: '', role: 'assistant' as const, source: 'chat' as const, text: first.text }]
  const second = await engine.run(turn({ prompt: 'and now?', sessionId: first.sessionId, history }))
  assert.equal(second.error, undefined)
  assert.equal(second.text, 'careful: and now? (#1)')
  const prompts = w.log().filter((m) => m.method === 'session/prompt')
  assert.match(prompts[1].params.prompt[0].text, /User: hello[\s\S]*Fake Agent: careful: hello \(#1\)[\s\S]*and now\?$/)
  assert.ok(!w.log().some((m) => m.method === 'session/load' || m.method === 'session/resume'))
})

test('permission requests pass through with only the choices the agent offered', async () => {
  const w = world({ FAKE_AGENT_OPTIONS: 'allow_always,reject_once' })
  await w.registry.create(fakeDef())
  const engine = (await w.registry.engine('fake'))!
  const events: EngineEvent[] = []
  const r = await engine.run(turn({
    prompt: 'permit it',
    onEvent: (e) => {
      events.push(e)
      if (e.type === 'approval') {
        assert.deepEqual(e.request.choices, ['always', 'no'])
        assert.equal(e.request.alwaysLabel, 'Always allow rm')
        e.answer('always')
      }
    },
  }))
  assert.match(r.text, /\[opt-allow_always\]/)
  assert.ok(events.some((e) => e.type === 'step'))
})

test('stopping a turn cancels it at the agent', async () => {
  const w = world()
  await w.registry.create(fakeDef())
  const ctl = new AbortController()
  const p = (await w.registry.engine('fake'))!.run(turn({ prompt: 'slow', signal: ctl.signal }))
  setTimeout(() => ctl.abort(), 800)
  const r = await p
  assert.equal(r.error, undefined)
  assert.ok(w.log().some((m) => m.method === 'session/cancel'))
})

test('a model is picked through the agent, and its keys come from Limeade, never the file', async () => {
  const w = world({ FAKE_AGENT_MODELS: 'small,big' }, { FAKE_KEY: 'k-123' })
  await w.registry.create(fakeDef({ models: [{ id: 'big' }], env: { FAKE_AGENT_SECRET: '${FAKE_KEY}' } }))
  const r = await (await w.registry.engine('fake'))!.run(turn({ model: 'big', prompt: 'env' }))
  assert.equal(r.text, 'careful/big: env (#1) secret=k-123')
  assert.ok(!readFileSync(join(w.config, 'agents', 'fake.json'), 'utf8').includes('k-123'))
})

test('the connection test finds what the agent can do; a broken command says so', async () => {
  const w = world({ FAKE_AGENT_SESSIONS: 'resume', FAKE_AGENT_IMAGES: '1' })
  await w.registry.create(fakeDef())
  const t = await w.registry.test('fake')
  assert.equal(t.ok, true, JSON.stringify(t.steps))
  assert.deepEqual(t.steps.map((s) => s.step), ['config', 'start', 'initialize', 'session'])
  assert.match(t.steps[2]!.detail, /fake-agent 0\.1\.0/)
  assert.equal(t.entry.capabilities.sessions.note, 'Resumes its sessions')
  assert.equal(t.entry.capabilities.images.supported, true)
  const withPrompt = await w.registry.test('fake', { prompt: true })
  assert.match(withPrompt.steps.at(-1)!.detail, /it replied .*Reply with the word ok/)

  await w.registry.create({ id: 'notacp', name: 'Not ACP', transport: 'acp', command: '/bin/cat', args: [] })
  const bad = await probeAcp({ bin: '/bin/sh', args: ['-c', 'echo hi; sleep 5'], env: process.env, dir: w.state, timeoutMs: 1_000 })
  assert.equal(bad.ok, false)
  assert.match(bad.steps.find((s) => !s.ok)!.detail, /didn't answer ACP's initialize/)
  const missing = await w.registry.create({ id: 'gone', name: 'Gone', transport: 'acp', command: '/nope/agent' })
  assert.equal(missing.usable, false)
  assert.match(missing.problems[0]!.message, /isn't installed/)
  assert.match((await w.registry.test('gone')).steps[0]!.detail, /isn't installed/)
  const unset = await w.registry.create(fakeDef({ id: 'unset', env: { K: '${NOT_SAVED}' } }))
  assert.equal(unset.problems[0]!.level, 'warning')
  assert.match((await w.registry.test('unset')).steps[0]!.detail, /\$\{NOT_SAVED\} isn't set/)
})

test('a failed connection test shows on the agent until it passes or the definition changes', async () => {
  const w = world()
  await w.registry.create(fakeDef({ id: 'flaky', env: { K: '${NOT_SAVED}' } }))
  assert.equal((await w.registry.get('flaky')).testFailed, null)
  const t = await w.registry.test('flaky')
  assert.equal(t.ok, false)
  assert.match(t.entry.testFailed ?? '', /\$\{NOT_SAVED\} isn't set/)
  assert.match((await w.registry.list()).find((e) => e.id === 'flaky')!.testFailed ?? '', /isn't set/)
  await w.registry.replace('flaky', fakeDef({ id: 'flaky' }))
  assert.equal((await w.registry.get('flaky')).testFailed, null)
  w.registry['failedTests'].set('flaky', 'stale') // as if an earlier test of this definition failed
  assert.equal((await w.registry.get('flaky')).testFailed, 'stale')
  const ok = await w.registry.test('flaky')
  assert.equal(ok.ok, true, JSON.stringify(ok.steps))
  assert.equal(ok.entry.testFailed, null)
})

test('disable, edit, remove; built-ins are listed but left alone; a broken file never stops the rest', async () => {
  const w = world()
  await w.registry.create(fakeDef())
  await assert.rejects(w.registry.create(fakeDef()), /already an agent 'fake'/)
  await assert.rejects(w.registry.create({ ...fakeDef(), env: { API_KEY: 'plain' } }), (e: any) => e.status === 400 && e.problems[0].path === 'env.API_KEY')
  const off = await w.registry.setEnabled('fake', false)
  assert.equal(off.enabled, false)
  assert.equal(off.usable, false)
  assert.equal(await w.registry.engine('fake'), null)
  assert.deepEqual(await w.registry.groups(), [])
  await w.registry.setEnabled('fake', true)
  const changed = await w.registry.replace('fake', fakeDef({ name: 'Renamed' }))
  assert.equal(changed.name, 'Renamed')
  await assert.rejects(w.registry.replace('fake', fakeDef({ id: 'other' })), /doesn't match the file name/)
  writeFileSync(join(w.config, 'agents', 'broken.json'), '{ nope')
  const list = await w.registry.list()
  assert.deepEqual(list.map((a) => [a.id, a.builtIn, a.usable]), [['claude', true, true], ['broken', false, false], ['fake', false, true]])
  assert.match(list[1]!.problems[0]!.message, /not valid JSON/)
  const groups = await w.registry.groups()
  assert.deepEqual(groups.map((g) => [g.agent, g.models.map((m) => m.id)]), [['fake', ['agent:fake:default']]])
  await assert.rejects(w.registry.remove('claude'), /built into Limeade/)
  await assert.rejects(w.registry.setEnabled('claude', false), (e: any) => e.status === 403)
  await w.registry.remove('fake')
  assert.ok(!existsSync(join(w.config, 'agents', 'fake.json')))
  assert.equal(readdirSync(join(w.state, 'bin')).filter((n) => n.endsWith('agent-fake.json')).length, 1)
})

// ---------- adapter plugins ----------

test('a non-ACP agent is installed as an adapter plugin, without changing Limeade', async () => {
  const w = world()
  await w.registry.create({ id: 'echo', name: 'Echo', transport: 'adapter', adapter: 'echo-cli' }).catch(() => null)
  // Before the plugin is there: listed, with a plain reason, not usable.
  const before = await w.registry.get('echo')
  assert.equal(before.usable, false)
  assert.match(before.problems.map((p) => p.message).join(' '), /no plugin 'echo-cli'/)
  cpSync(PLUGINS, join(w.config, 'agent-adapters'), { recursive: true })
  const entry = await w.registry.get('echo')
  assert.equal(entry.usable, true, JSON.stringify(entry.problems))
  assert.equal(entry.capabilities.sessions.supported, false)
  assert.equal(entry.capabilities.restartSafe.supported, false)
  assert.deepEqual((await w.registry.plugins()).map((p) => [p.name, p.ok, p.usedBy]), [['echo-cli', true, ['echo']]])
  assert.equal((await w.registry.test('echo')).ok, true)
  const events: EngineEvent[] = []
  const r = await (await w.registry.engine('echo'))!.run(turn({ prompt: 'hi there' }, events))
  assert.equal(r.text, 'hi there (history 0)')
  assert.equal(r.sessionId, PLUGIN_NO_SESSION) // still this agent's turn: the next one isn't a handover
  assert.ok(events.some((e) => e.type === 'text'))
  // A plugin that doesn't load is shown with its error.
  mkdirSync(join(w.config, 'agent-adapters', 'bad'))
  writeFileSync(join(w.config, 'agent-adapters', 'bad', 'index.mjs'), 'export default { apiVersion: 2 }')
  assert.match((await w.registry.plugins()).find((p) => p.name === 'bad')!.error!, /plugin API 2/)
})

// ---------- picked in a chat ----------

class MemStore implements ChatStore {
  chats = new Map<string, Chat>()
  list() { return [...this.chats.values()] }
  get(id: string) { return this.chats.get(id) ?? null }
  async save(c: Chat) { this.chats.set(c.id, structuredClone(c)) }
  async remove(id: string) { this.chats.delete(id) }
}
class MemNotices implements NoticeLog {
  items: Notice[] = []
  since(seq: number) { return this.items.filter((n) => n.seq > seq) }
  async append(n: Omit<Notice, 'seq' | 'at'>) {
    const saved = { ...n, seq: this.items.length + 1, at: 'now' }
    this.items.push(saved)
    return saved
  }
}

test('a registered agent is picked for a chat and holds a conversation; turning it off stops new turns', async () => {
  const w = world()
  await w.registry.create(fakeDef())
  const never = { run: async () => { throw new Error('built-in used') } }
  const c = new Conversations({
    store: new MemStore(), notices: new MemNotices(), engines: { claude: never, local: never }, registry: w.registry,
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app', set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:opus',
    folders: { home: w.root, resolve: async () => w.root, list: async () => [], search: async () => [] },
    defaultFolder: w.root, fleetNotes: null,
  })
  await assert.rejects(c.create({ agent: 'fake', model: 'claude:opus' }), /runs only its own models|can't run that model/)
  await assert.rejects(c.create({ agent: 'nobody', model: 'agent:nobody:default' }), /no agent 'nobody'/)
  const chat = await c.create({ agent: 'fake', model: 'agent:fake:default' })
  const idle = () => new Promise<void>((r) => { const t = () => (c.get(chat.id).busy ? setTimeout(t, 20) : r()); t() })
  await c.update(chat.id, { mode: 'ask' })
  await c.send(chat.id, 'first')
  await idle()
  await c.send(chat.id, 'second')
  await idle()
  const msgs = c.get(chat.id).messages.map((m) => `${m.role}: ${m.text}`)
  assert.deepEqual(msgs, ['user: first', 'assistant: careful: first (#1)', 'user: second', 'assistant: careful: second (#2)'])
  await w.registry.setEnabled('fake', false)
  await c.send(chat.id, 'third')
  await idle()
  assert.match(c.get(chat.id).messages.at(-1)!.text, /Fake Agent can't run now/)
})

test("an agent's mode-change notice (Gemini's \"[MODE_UPDATE] yolo\") is never reply text or output", () => {
  const notice = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[MODE_UPDATE] yolo' } }
  const reply = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "Hello! I'm ready." } }
  const r = new AcpReplyReader({ alias: 'x', reportModel: false, agent: { tool: genericTool } })
  const ev = [
    { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'search', title: 'Searching', status: 'completed', rawInput: { query: 'x' } },
    notice,
    reply,
  ].flatMap((u) => r.read(u))
  assert.equal(r.text, "Hello! I'm ready.")
  assert.equal(r.last, "Hello! I'm ready.")
  assert.deepEqual(ev.filter((e) => e.type === 'text').map((e: any) => e.text), ["Hello! I'm ready."])
  const t = new AcpTraceReader({ tool: genericTool })
  assert.deepEqual(t.read({ method: 'session/update', params: { update: notice } }, 1), [])
  assert.equal(t.read({ method: 'session/update', params: { update: reply } }, 2).length, 1)
  // Only a whole notice: a reply that mentions one stays.
  assert.equal(modeNotice({ content: { type: 'text', text: 'Gemini sends [MODE_UPDATE] yolo when it changes mode.' } }), false)
  assert.equal(modeNotice({ content: { type: 'text', text: '[MODE_UPDATE] autoEdit\n' } }), true)
})
