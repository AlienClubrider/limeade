// Roles, Engines and Models: a role's combos menu, the combo a worker starts on, and the run log.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Conversations } from '../src/app/conversations.ts'
import { HubWorkers } from '../src/app/workers.ts'
import { Roles } from '../src/app/roles.ts'
import { FleetDir, HubFleetMode, JsonDoc } from '../src/adapters/files.ts'
import { claudeGroup, codexGroup, type ModelGroup } from '../src/domain/models.ts'
import { catalogFrom, chooseCombo, engineModels, parseCombos, pickedByFrom, runStats, type Run } from '../src/domain/roles.ts'
import { parseComboArgs } from '../src/cli/roles.ts'
import type { Chat } from '../src/domain/chat.ts'
import type { ChatStore, Notice, NoticeLog, TurnRequest, TurnResult } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const run = promisify(execFile)
const FLEET = new URL('../bin/fleet', import.meta.url).pathname

const local = (online: boolean): ModelGroup => ({
  title: 'Mac', engine: 'local', online,
  models: [
    { id: 'local:llama3.1-8b', label: 'Llama 3.1 8B', hint: '', efforts: false },
    { id: 'local:tiny', label: 'Tiny', hint: '', efforts: false, chatOnly: true },
  ],
})
const groups = (o: { mac?: boolean; codexIn?: boolean } = {}) => [
  claudeGroup({}),
  codexGroup({ installed: true, signedIn: o.codexIn ?? true }),
  { title: 'Gemini CLI', engine: 'agent' as const, agent: 'gemini', online: true, models: [{ id: 'agent:gemini:pro', label: 'Gemini Pro', hint: '', efforts: false }] },
  local(o.mac ?? true),
]
const agents = { claude: { installed: true, signedIn: true }, codex: { installed: true, signedIn: true }, gemini: { installed: true, signedIn: true, name: 'Gemini CLI' } }
const cat = (o?: { mac?: boolean; codexIn?: boolean }) => catalogFrom(groups(o), agents)
const ASSISTANT = { engine: 'claude', model: 'claude:opus' }

test('each engine runs its own models, and Claude Code and Codex run local ones too', () => {
  const c = cat()
  assert.deepEqual(c.engines.map((e) => [e.id, e.label]), [['claude', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Gemini CLI']])
  assert.deepEqual(engineModels(c, 'gemini').map((m) => m.id), ['agent:gemini:pro'])
  const codex = engineModels(c, 'codex').map((m) => m.id)
  assert.ok(codex.includes('codex:gpt-6.1-sol') && codex.includes('local:llama3.1-8b') && !codex.some((m) => m.startsWith('claude:')))
})

test('a menu is checked: unknown engines and models, models an engine cannot run, and repeats are errors', () => {
  const c = cat()
  assert.deepEqual(parseCombos([{ engine: 'codex', model: 'local:llama3.1-8b', note: '  small   edits ' }], c), [{ engine: 'codex', model: 'local:llama3.1-8b', note: 'small edits' }])
  assert.throws(() => parseCombos([{ engine: 'aider', model: 'claude:opus' }], c), /no runtime 'aider'/)
  assert.throws(() => parseCombos([{ engine: 'claude', model: 'local:gone' }], c), /no model 'local:gone'/)
  assert.throws(() => parseCombos([{ engine: 'codex', model: 'claude:opus' }], c), /Codex can't run Opus/)
  assert.throws(() => parseCombos([{ engine: 'gemini', model: 'local:llama3.1-8b' }], c), /Gemini CLI can't run Llama/)
  assert.throws(() => parseCombos([{ engine: 'claude', model: 'claude:opus' }, { engine: 'claude', model: 'claude:opus' }], c), /already on the list/)
  assert.throws(() => parseCombos('claude:opus', c), /must be a list/)
  // Offline is fine to save: the machine may be asleep.
  assert.equal(parseCombos([{ engine: 'claude', model: 'local:llama3.1-8b' }], cat({ mac: false })).length, 1)
})

test('a worker gets the role\'s first combo by default, never a quiet switch to another', () => {
  const menu = [{ engine: 'claude', model: 'local:llama3.1-8b' }, { engine: 'claude', model: 'claude:opus' }]
  assert.deepEqual(chooseCombo(menu, {}, cat(), ASSISTANT), { engine: 'claude', model: 'local:llama3.1-8b', defaulted: true })
  assert.throws(() => chooseCombo(menu, {}, cat({ mac: false }), ASSISTANT), /first combo can't run: Llama 3.1 8B is offline/)
  assert.deepEqual(chooseCombo(menu, { model: 'claude:opus' }, cat(), ASSISTANT), { engine: 'claude', model: 'claude:opus', defaulted: false })
  assert.throws(() => chooseCombo(menu, { engine: 'codex', model: 'codex:gpt-6.1-sol' }, cat(), ASSISTANT), /isn't on this role's list. Its combos: Claude Code · Llama 3.1 8B; Claude Code · Opus/)
  // No menu: the Assistant's, or any combo that can run now.
  assert.deepEqual(chooseCombo([], {}, cat(), ASSISTANT), { engine: null, model: null, defaulted: true })
  assert.deepEqual(chooseCombo([], { model: 'codex:gpt-6-luna' }, cat(), ASSISTANT), { engine: 'codex', model: 'codex:gpt-6-luna', defaulted: false })
  assert.throws(() => chooseCombo([], { engine: 'codex', model: 'codex:gpt-6-luna' }, cat({ codexIn: false }), ASSISTANT), /can't run now \(Codex · not signed in\)/)
  assert.throws(() => chooseCombo([], { engine: 'codex', model: 'claude:opus' }, cat(), ASSISTANT), /Codex can't run Opus/)
})

test('runs add up per role and combo; who picked it is kept', () => {
  const r = (outcome: Run['outcome'], model = 'local:x'): Run => ({
    id: Math.random().toString(), title: 't', role: 'writer', engine: 'claude', engineLabel: 'Claude Code', model, modelLabel: model,
    startedAt: '', endedAt: null, outcome, pickedBy: 'assistant', escalatedFrom: null, escalatedTo: null,
  })
  const s = runStats([r('done'), r('failed'), r('escalated'), r('done', 'claude:opus')])
  assert.deepEqual(s.map((x) => [x.model, x.runs, x.done, x.failed, x.escalated]), [['local:x', 3, 1, 1, 1], ['claude:opus', 1, 1, 0, 0]])
  assert.equal(pickedByFrom(undefined, 'role default'), 'role default')
  assert.equal(pickedByFrom(undefined, 'assistant default'), 'assistant default')
  assert.equal(pickedByFrom(' user ', null), 'user')
  assert.equal(pickedByFrom(undefined, null), 'assistant')
})

test('the CLI reads combos as <engine>/<model>, each with its own note', () => {
  assert.deepEqual(parseComboArgs(['codex/local:llama3.1-8b', '--note', 'small edits', 'claude/claude:opus', '--first']), {
    combos: [{ engine: 'codex', model: 'local:llama3.1-8b', note: 'small edits' }, { engine: 'claude', model: 'claude:opus' }],
    flags: { first: '1' },
  })
  assert.throws(() => parseComboArgs(['opus']), /<runtime>\/<model>/)
  assert.throws(() => parseComboArgs(['--note', 'x']), /after the combo/)
})

// ---------- end to end in the hub ----------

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
const folders = { home: '/h', resolve: async (p: string) => (p.startsWith('/h/') ? p : null), list: async () => [], search: async () => [] }

function setup(reply: (req: TurnRequest, fleet: (...a: string[]) => Promise<string>) => Promise<TurnResult>) {
  const dir = tempDir('limeade-test-roles-')
  const records = new FleetDir(dir)
  const calls: { engine: string; req: TurnRequest }[] = []
  const engine = (name: string) => ({
    run: async (req: TurnRequest) => {
      calls.push({ engine: name, req })
      const fleet = async (...args: string[]) => (await run(FLEET, args, { env: { ...process.env, FLEET_HOME: dir, LIMEADE_NODE: process.execPath, ...req.env } })).stdout
      return reply(req, fleet)
    },
  })
  const c = new Conversations({
    store: new MemStore(), notices: new MemNotices(),
    engines: { claude: engine('claude'), local: engine('local'), codex: engine('codex'), codexLocal: engine('codexLocal') },
    fleet: records, fleetMode: new HubFleetMode(), claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'claude:opus', folders, defaultFolder: '/h/dev', fleetNotes: { kind: 'builtin' },
  })
  let mac = true
  const roles = new Roles({
    models: async () => ({ groups: groups({ mac }), agents }),
    roles: async () => [{ id: 'writer', name: 'Writer', description: 'Writes', has: 'both' }, { id: 'developer', name: 'Developer', description: 'Builds', has: 'claude' }],
    menus: new JsonDoc(join(dir, 'roles.json')),
    runs: new JsonDoc(join(dir, 'runs.json')),
  })
  const workers = new HubWorkers({ conversations: c, records, machine: 'This computer', hasPersona: async (id) => ['writer', 'developer'].includes(id), roles })
  return { c, workers, roles, calls, setMac: (v: boolean) => (mac = v), done: () => rmSync(dir, { recursive: true, force: true }) }
}
const idle = (c: Conversations, id: string) => new Promise<void>((resolve) => {
  const check = () => (c.get(id).busy ? setTimeout(check, 5) : resolve())
  check()
})

test('a worker starts on its role\'s first combo, shows it, and its run is logged with the outcome it reports', async () => {
  const t = setup(async (req, fleet) => {
    if (req.env?.FLEET_SLUG) await fleet('status', 'done', 'summary written')
    return { text: 'ok', sessionId: 's' }
  })
  try {
    const role = await t.roles.setCombos('writer', [{ engine: 'codex', model: 'local:llama3.1-8b', note: 'Summaries' }, { engine: 'claude', model: 'claude:opus' }])
    assert.deepEqual(role.combos.map((x) => [x.engineLabel, x.modelLabel, x.available]), [['Codex', 'Llama 3.1 8B', true], ['Claude Code', 'Opus 5.6', true]])
    const w = await t.workers.start({ persona: '', role: 'writer', title: 'Summarise notes', folder: '/h/dev', brief: 'summarise' })
    assert.deepEqual([w.role, w.engine, w.engineLabel, w.modelId, w.modelLabel], ['writer', 'codex', 'Codex', 'local:llama3.1-8b', 'Llama 3.1 8B'])
    await idle(t.c, w.chatId)
    assert.equal(t.calls.at(-1)!.engine, 'codexLocal') // Codex pointed at the local model
    await t.workers.watch()
    const { runs, stats } = t.roles.runs()
    assert.deepEqual(runs.map((r) => [r.id, r.role, r.engine, r.model, r.outcome, r.pickedBy, !!r.endedAt]), [['summarise-notes', 'writer', 'codex', 'local:llama3.1-8b', 'done', 'role default', true]])
    assert.equal(stats[0]!.done, 1)
    // The Assistant's verdict: the summary failed its check.
    assert.equal(t.roles.verdict('summarise-notes', 'failed').outcome, 'failed')
    assert.throws(() => t.roles.verdict('summarise-notes', 'great'), /outcome must be one of/)
  } finally {
    t.done()
  }
})

test('an unavailable or off-menu combo is a clear error; escalating re-runs on a bigger combo and stops the first', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    await t.roles.setCombos('writer', [{ engine: 'claude', model: 'local:llama3.1-8b' }, { engine: 'claude', model: 'claude:opus' }])
    t.setMac(false)
    await assert.rejects(t.workers.start({ persona: 'writer', title: 'A', folder: '/h/dev', brief: 'b' }), /first combo can't run: Llama 3.1 8B is offline/)
    await assert.rejects(t.workers.start({ persona: 'writer', title: 'A', folder: '/h/dev', brief: 'b', engine: 'codex', model: 'codex:gpt-6.1-sol' }), /isn't on this role's list/)
    assert.deepEqual(await t.workers.list(), []) // nothing started
    t.setMac(true)
    const a = await t.workers.start({ persona: 'writer', title: 'Release notes', folder: '/h/dev', brief: 'b' })
    await idle(t.c, a.chatId)
    const b = await t.workers.start({ persona: 'writer', title: 'Release notes', folder: '/h/dev', brief: 'b', model: 'claude:opus', pickedBy: 'assistant', escalates: a.id })
    await idle(t.c, b.chatId)
    assert.equal(b.modelId, 'claude:opus')
    assert.deepEqual((await t.workers.list()).map((w) => w.id), [b.id]) // the first one stopped
    const runs = t.roles.runs().runs
    assert.deepEqual(runs.map((r) => [r.id, r.outcome, r.escalatedFrom, r.escalatedTo, r.pickedBy]), [
      [b.id, 'running', a.id, null, 'assistant'],
      [a.id, 'escalated', null, b.id, 'role default'],
    ])
    await assert.rejects(t.workers.start({ persona: 'writer', title: 'X', folder: '/h/dev', brief: 'b', escalates: 'nope' }), /no worker 'nope'/)
    await t.workers.stop(b.id)
    assert.equal(t.roles.run(b.id)!.outcome, 'stopped')
    // A role with no menu runs on the Assistant's engine and model, as before.
    const d = await t.workers.start({ persona: 'developer', title: 'Fix', folder: '/h/dev', brief: 'b' })
    assert.deepEqual([d.engine, d.modelId], ['claude', 'claude:opus'])
    assert.equal(t.roles.run(d.id)!.pickedBy, 'assistant default')
    await idle(t.c, d.chatId)
  } finally {
    t.done()
  }
})

test('roles list their combos with what is wrong with each; unknown roles are a 404', async () => {
  const t = setup(async () => ({ text: 'ok', sessionId: 's' }))
  try {
    await t.roles.setCombos('writer', [{ engine: 'claude', model: 'local:llama3.1-8b' }])
    t.setMac(false)
    const [writer, dev] = await t.roles.list()
    assert.equal(writer!.combos[0]!.problem, 'Llama 3.1 8B is offline (its machine isn\'t answering)')
    assert.deepEqual(dev!.combos, [])
    await assert.rejects(t.roles.setCombos('nobody', []), /no role 'nobody'/)
    await assert.rejects(t.roles.setCombos('writer', [{ engine: 'claude', model: 'codex:gpt-6-luna' }]), /Combo 1: Claude Code can't run GPT-6 Luna/)
    await t.roles.setCombos('writer', [])
    assert.deepEqual((await t.roles.get('writer')).combos, [])
  } finally {
    t.done()
  }
})

test('roles and the Toolbox list show even when an engine\'s MCP list fails, saying why', async () => {
  const { SharedConfig } = await import('../src/app/shared-config.ts')
  const persona = { name: 'writer', description: 'Writes', instructions: 'x' }
  const shelf = (agents: unknown[]) => ({ installed: () => true, agents: async () => agents, skills: async () => [], mcps: async () => { throw new Error('codex mcp list failed') } }) as any
  const sc = new SharedConfig({ claude: shelf([{ id: 'writer', name: 'writer', description: 'Writes', persona }]), codex: shelf([]), keys: { values: () => ({}) } as any })
  const items = await sc.items()
  assert.deepEqual([items.agent.map((i) => i.id), items.mcp, items.problems], [['writer'], [], ["Claude Code's MCP servers can't be read: codex mcp list failed", "Codex's MCP servers can't be read: codex mcp list failed"]])
  assert.deepEqual(await sc.agents(), [{ id: 'writer', name: 'writer', description: 'Writes', has: 'claude' }])
})

test("a shipped role's starting combos go in only when it has no menu, runnable ones first", async () => {
  const dir = tempDir('roles-seed')
  const menus = new JsonDoc<{ roles: Record<string, { combos: { engine: string; model: string; note?: string }[] }> }>(join(dir, 'roles.json'))
  const noCodex = { claude: agents.claude, codex: { installed: false, signedIn: false } }
  const roles = new Roles({
    models: async () => ({ groups: groups(), agents: noCodex }),
    roles: async () => [{ id: 'designer', name: 'designer', description: 'Designs', has: 'claude' }],
    menus,
    runs: new JsonDoc(join(dir, 'runs.json')),
  })
  const { SHIPPED_ROLE_COMBOS } = await import('../src/domain/shipped-roles.ts')
  const shipped = [...SHIPPED_ROLE_COMBOS.designer!].reverse()
  assert.equal(await roles.seedCombos('designer', shipped), true)
  assert.deepEqual((await roles.get('designer')).combos.map((x) => [x.engine, x.available]), [['claude', true], ['codex', false]])
  // A menu the user set (or cleared to one combo) is theirs.
  await roles.setCombos('designer', [{ engine: 'claude', model: 'claude:sonnet' }])
  assert.equal(await roles.seedCombos('designer', shipped), false)
  assert.deepEqual(roles.menu('designer'), [{ engine: 'claude', model: 'claude:sonnet' }])
  rmSync(dir, { recursive: true, force: true })
})
