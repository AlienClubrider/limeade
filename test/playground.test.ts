// The Playground: switches per test, context accounting, what a turn's engine is told and allowed, the app's
// tests and Assistant panel on fakes, and the scratch folders on a real git folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  agentBrings, claudeMcpConfig, claudeTestSettings, credentialPaths, codexMcpConfig, contextOf, folderLabel, mergeOverrides, modelWindow, setupItems,
  skillOption, skillProblem, stepContext, stepKind, testAgentFile, type PlaygroundState,
} from '../src/domain/playground.ts'
import { claudeArgs, contextOf as cliContextOf } from '../src/adapters/claude-cli.ts'
import { Playground, PlaygroundError, type PlaygroundFolders } from '../src/app/playground.ts'
import { PlaygroundFolderFiles } from '../src/adapters/playground-folders.ts'
import type { TurnEngine, TurnRequest, TurnResult } from '../src/ports.ts'

const run = promisify(execFile)

// ---------- domain ----------

const DEV = `---
name: developer
model: claude-opus-5-5
description: Builds features
tools: Read, Bash, Skill, mcp__github__get_issue, mcp__github__list_prs, mcp__claude_ai_X__y
skills: ponytail, frontend-design
---

You build things.
`

test("an agent brings its frontmatter skills and its tools' MCP servers", () => {
  assert.deepEqual(agentBrings(DEV), { skills: ['ponytail', 'frontend-design'], mcps: ['github', 'claude_ai_X'] })
  assert.deepEqual(agentBrings('---\nname: x\n---\nhi'), { skills: [], mcps: [] })
})

test("the test's agent file drops its model line so the picked model wins, and keeps its tools", () => {
  const f = testAgentFile(DEV)
  assert.doesNotMatch(f, /^model:/m)
  assert.match(f, /^tools: Read/m)
  assert.match(f, /You build things\./)
  assert.equal(testAgentFile('no frontmatter'), 'no frontmatter')
})

test("switches: the agent's own are on and marked, a hand switch is 'test', order is new, agent, other on, then off", () => {
  const all = [
    { id: 'humanizer', name: 'humanizer', description: '', tokens: 3 },
    { id: 'ponytail', name: 'ponytail', description: '', tokens: 4 },
    { id: 'commit-style', name: 'commit-style', description: '', tokens: 1 },
    { id: 'caveman', name: 'caveman', description: '', tokens: 2 },
  ]
  const rows = setupItems(all, ['ponytail'], { 'commit-style': true, caveman: true }, { fresh: ['commit-style'], used: ['commit-style'] })
  assert.deepEqual(rows.map((r) => [r.id, r.on, r.from]), [
    ['commit-style', true, 'test'], ['ponytail', true, 'agent'], ['caveman', true, 'test'], ['humanizer', false, null],
  ])
  assert.equal(rows[0]!.new, true)
  assert.equal(rows[0]!.usedInChat, true)
  // Turning the agent's own off is a hand switch.
  const off = setupItems(all, ['ponytail'], { ponytail: false }).find((r) => r.id === 'ponytail')!
  assert.deepEqual([off.on, off.from, off.agentDefault], [false, 'test', true])
  // Switching it back to what the agent has reads as the agent's again.
  assert.equal(setupItems(all, ['ponytail'], { ponytail: true }).find((r) => r.id === 'ponytail')!.from, 'agent')
  assert.deepEqual(mergeOverrides({ a: true }, { b: false, c: 'yes', d: 1 }), { a: true, b: false })
})

test('context: estimates before a turn; after, the chat is what the real measure leaves', () => {
  const base = { window: 200_000, base: 14_000, instructions: 2_000, mcps: [{ tokens: 9_000 }], skills: [{ tokens: 4_000, listTokens: 50, used: false }, { tokens: 1_800, listTokens: 30, used: true }] }
  const est = contextOf({ ...base, measured: null, chatText: 100 })
  assert.deepEqual(est.parts, { always: 16_000, mcps: 9_000, skills: 1_850, chat: 100 })
  assert.equal(est.measured, false)
  const real = contextOf({ ...base, measured: 60_000, chatText: 100 })
  assert.equal(real.parts.chat, 60_000 - 16_000 - 9_000 - 1_850)
  assert.equal(real.used, 60_000)
  assert.equal(real.percent, 30)
  // A measure below the estimates scales them down to fit it; the chat is never negative.
  const low = contextOf({ ...base, measured: 13_425, chatText: 0 })
  assert.deepEqual([low.used, low.parts.chat, low.parts.always], [13_425, 0, 8_000])
})

test("each step gets the growth between the model calls around it, split over the steps in between", () => {
  const m = stepContext([{ call: 20_000 }, { step: 0 }, { call: 21_800 }, { step: 1 }, { step: 2 }, { call: 25_800 }, { step: 3 }], 18_000)
  assert.deepEqual([...m], [[0, 1_800], [1, 2_000], [2, 2_000]])
  assert.equal(m.has(3), false)
})

test('windows, labels, step kinds and skill checks', () => {
  assert.equal(modelWindow('claude:opus'), 200_000)
  assert.equal(modelWindow('claude:opus[1m]'), 1_000_000)
  assert.equal(modelWindow('local:qwen', 65_536), 65_536)
  assert.equal(folderLabel('/h/u/dev/agent-hub/'), 'a scratch copy of agent-hub')
  assert.equal(folderLabel(null), 'an empty scratch folder')
  assert.deepEqual(['Skill', 'Bash', 'github · get_issue', 'Read', 'WebFetch', 'TodoWrite'].map(stepKind), ['skill', 'command', 'mcp', 'file', 'web', 'other'])
  assert.equal(skillProblem('commit-style', '---\nname: commit-style\ndescription: Write commits\n---\nDo it'), null)
  assert.match(skillProblem('bad id', '---\ndescription: x\n---')!, /id/)
  assert.match(skillProblem('x', 'no frontmatter')!, /description/)
  const s = skillOption('x', '---\nname: x\ndescription: Does x\n---\n' + 'a'.repeat(300), { editable: true })
  assert.ok(s.tokens > s.listTokens)
})

test("a test turn's Claude settings: shell fenced like experiments, but web tools and the test's MCPs allowed", () => {
  const s = claudeTestSettings('/h/u', ['/state']) as any
  assert.equal(s.sandbox.enabled, true)
  assert.equal(s.sandbox.failIfUnavailable, true)
  assert.deepEqual(s.sandbox.network.allowedDomains, [])
  assert.equal(s.disableAllHooks, true)
  assert.ok(!s.permissions.deny.includes('mcp__*'))
  assert.ok(!s.permissions.deny.includes('WebFetch'))
  assert.ok(s.permissions.deny.includes('Read(//h/u/.ssh)'))
  assert.ok(s.sandbox.filesystem.denyRead.includes('/state'))
})

test('sign-ins a test never reads: home defaults, and wherever CLAUDE_CONFIG_DIR and CODEX_HOME move them', () => {
  const p = credentialPaths('/h/u', { CLAUDE_CONFIG_DIR: '/srv/claude-x/', CODEX_HOME: '~/alt-codex' })
  for (const x of ['/h/u/.claude.json', '/h/u/.claude/.credentials.json', '/srv/claude-x/.credentials.json', '/srv/claude-x/.claude.json', '/h/u/.codex/auth.json', '/h/u/alt-codex/auth.json']) assert.ok(p.includes(x), x)
  assert.deepEqual(credentialPaths('/h/u', {}).filter((x) => x.includes('claude-x')), [])
})

test("MCP servers for a turn: Claude keeps key refs and gets the values in its env; Codex gets filled local servers", () => {
  const servers = [
    { id: 'github', server: { url: 'https://api.example/mcp', headers: { Authorization: 'Bearer ${GH_TOKEN}' } } },
    { id: 'notes', server: { command: 'notes-mcp', args: ['--x'], env: { NOTES_KEY: '${NOTES_KEY}' } } },
  ]
  const keys: Record<string, string> = { GH_TOKEN: 'ghp_1', NOTES_KEY: 'n1' }
  const c = claudeMcpConfig(servers, (k) => keys[k])
  assert.equal((c.servers.github as any).headers.Authorization, 'Bearer ${GH_TOKEN}')
  assert.deepEqual(c.env, { GH_TOKEN: 'ghp_1', NOTES_KEY: 'n1' })
  assert.deepEqual(claudeMcpConfig(servers, () => undefined).missing.length, 2)
  const x = codexMcpConfig(servers, (k) => keys[k])
  assert.deepEqual(x.config.github, { url: 'https://api.example/mcp', bearer_token_env_var: 'GH_TOKEN' })
  assert.deepEqual(x.config.notes, { command: 'notes-mcp', args: ['--x'], env: { NOTES_KEY: 'n1' } })
  assert.deepEqual(x.env, { GH_TOKEN: 'ghp_1' })
})

test("Claude Code's arguments for a test turn: project settings only, its own MCP file, strict", () => {
  const base = { model: 'opus', effort: 'high' as const, mode: 'acceptEdits' as const, sessionId: null }
  const a = claudeArgs({ ...base, sandbox: { settings: {}, env: {}, settingSources: 'project', mcpServers: {} } }, [], '/t/settings.json', '/t/mcp.json')
  assert.deepEqual(a.slice(a.indexOf('--setting-sources'), a.indexOf('--setting-sources') + 2), ['--setting-sources', 'project'])
  assert.ok(a.includes('--strict-mcp-config'))
  assert.deepEqual(a.slice(a.indexOf('--mcp-config'), a.indexOf('--mcp-config') + 2), ['--mcp-config', '/t/mcp.json'])
  // Experiments are as before: no sources, no MCP file.
  const e = claudeArgs({ ...base, sandbox: { settings: {}, env: {} } }, [], '/t/settings.json')
  assert.equal(e[e.indexOf('--setting-sources') + 1], '')
  assert.ok(!e.includes('--mcp-config'))
  assert.equal(cliContextOf({ event: { type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 300 } } } }), 20_305)
  assert.equal(cliContextOf({ event: { type: 'message_delta' } }), null)
})

// ---------- the app, on fakes ----------

function memDoc() {
  let v: PlaygroundState | null = null
  return { read: () => v, write: (x: PlaygroundState) => void (v = JSON.parse(JSON.stringify(x))), get: () => v }
}

class FakeFolders implements PlaygroundFolders {
  prepared: (string | null)[] = []
  setUps: { agent: string | undefined; skills: string[] }[] = []
  files = new Map<string, Map<string, string>>()
  made = new Set<string>()
  async prepare(source: string | null, dest: string) {
    this.prepared.push(source)
    this.made.add(join(dest, 'work'))
  }
  async setUp(_w: string, agent: { id: string; text: string } | null, skills: readonly { id: string }[]) {
    this.setUps.push({ agent: agent?.id, skills: skills.map((s) => s.id) })
  }
  async readSkills(work: string) {
    return [...(this.files.get(work) ?? new Map()).entries()].map(([id, content]) => ({ id, content }))
  }
  async writeSkill(work: string, id: string, content: string) {
    if (!this.files.has(work)) this.files.set(work, new Map())
    this.files.get(work)!.set(id, content)
  }
  async exists(p: string) {
    return this.made.has(p)
  }
  async list(root: string) {
    return root.endsWith('/dev') ? [{ path: `${root}/app`, git: true }, { path: `${root}/notes`, git: false }] : []
  }
  async remove(p: string) {
    for (const m of [...this.made]) if (m.startsWith(p)) this.made.delete(m)
  }
}

type Script = (req: TurnRequest) => Promise<TurnResult> | TurnResult

function fakeEngine(script: Script) {
  const reqs: TurnRequest[] = []
  const engine: TurnEngine = { run: async (r) => (reqs.push(r), script(r)) }
  return { engine, reqs }
}

const SKILL = (id: string, d = 'Does things') => `---\nname: ${id}\ndescription: ${d}\n---\n\nStep one.\n`

function setup(script: Script = (r) => ({ text: 'Hi', sessionId: 's1' })) {
  const folders = new FakeFolders()
  const claude = fakeEngine(script)
  const codex = fakeEngine((r) => ({ text: 'codex says hi', sessionId: null }))
  const doc = memDoc()
  const skills = new Map<string, string>([['ponytail', SKILL('ponytail')], ['humanizer', SKILL('humanizer')]])
  const saved: [string, string, boolean][] = []
  const events: any[] = []
  const pg = new Playground({
    doc,
    dir: '/scratch',
    home: '/h/u',
    env: { PATH: '/bin', SECRET_TOKEN: 'x', CLAUDE_CONFIG_DIR: '/srv/cc', CODEX_HOME: '/srv/cx' },
    denyRead: ['/state'],
    engines: async () => [
      { id: 'claude', label: 'Claude Code', installed: true, ready: true, models: [{ id: 'claude:opus', label: 'Opus 5.5', hint: '', group: '', online: true, local: false, chatOnly: false }, { id: 'claude:sonnet', label: 'Sonnet 5', hint: '', group: '', online: true, local: false, chatOnly: false }] },
      { id: 'codex', label: 'Codex', installed: true, ready: true, models: [{ id: 'codex:gpt-6.1-sol', label: 'GPT-6.1 Sol', hint: '', group: '', online: true, local: false, chatOnly: false }] },
      { id: 'gemini', label: 'Gemini CLI', installed: false, ready: false, models: [] },
    ],
    agents: async () => [{ id: 'developer', markdown: DEV.replace('frontend-design', 'humanizer') }, { id: 'writer', markdown: '---\nname: writer\ndescription: Writes\n---\nWrite.' }, { id: 'assistant', markdown: '---\nname: assistant\n---\nx' }, { id: 'egm:egm-style', markdown: '---\nname: egm-style\n---\nx' }],
    skills: async () => [...skills].map(([id, content]) => ({ id, content, folder: `/skills/${id}`, editable: true })),
    mcps: async () => [{ id: 'github', server: { url: 'https://gh/mcp', headers: { Authorization: 'Bearer ${GH}' } }, description: 'GitHub' }, { id: 'obsidian', server: { command: 'obs' }, description: 'notes' }],
    keyValue: (k) => (k === 'GH' ? 'tok' : undefined),
    measureMcp: async (id) => (id === 'github' ? 9600 : null),
    saveSkill: async (id, content, isNew) => {
      saved.push([id, content, isNew])
      skills.set(id, content)
    },
    folder: (p) => (p.startsWith('~/') ? p.replace('~', '/h/u') : null),
    display: (p) => p.replace('/h/u', '~'),
    folderRoots: ['/h/u/dev', '/h/u/personal'],
    folders,
    sandbox: { problem: async () => null },
    turnEngines: { claude: claude.engine, codex: codex.engine },
    now: () => Date.parse('2026-12-07T12:00:00Z'),
  })
  pg.on('playground', (e) => events.push(e))
  return { pg, folders, claude, codex, doc, saved, events, skills }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

test('options: agents with what they bring, engines with their models and problems, skills and MCP sizes', async () => {
  const { pg, events } = setup()
  const o = await pg.options()
  assert.deepEqual(o.agents.map((a) => a.id), ['developer', 'writer'])
  const dev = o.agents.find((a) => a.id === 'developer')!
  // Only servers on the MCP list and skills that exist count as the agent's.
  assert.deepEqual([dev.skills, dev.mcps], [['ponytail', 'humanizer'], ['github']])
  assert.deepEqual(o.engines.map((e) => [e.id, e.ready, e.problem]), [['claude', true, null], ['codex', true, null], ['gemini', false, 'Not installed']])
  assert.equal(o.engines[0]!.models[0]!.window, 200_000)
  assert.equal(o.mcps.find((m) => m.id === 'github')!.measured, false)
  assert.deepEqual(o.defaults, { agent: 'developer', engine: 'claude', model: 'claude:opus', effort: 'high' })
  await settle()
  assert.ok(events.some((e) => e.kind === 'skills'))
  const again = await pg.options()
  assert.deepEqual([again.mcps.find((m) => m.id === 'github')!.tokens, again.mcps.find((m) => m.id === 'github')!.measured], [9600, true])
})

test("a test: the agent's skills and MCPs on, a turn in a sandboxed scratch folder with exactly those, context measured", async () => {
  const { pg, folders, claude, events } = setup(async (r) => {
    r.onContext?.(40_000)
    r.onEvent({ type: 'step', step: { tool: 'Skill', text: 'ponytail', label: 'Using the ponytail skill' } })
    r.onContext?.(44_000)
    r.onEvent({ type: 'text', text: 'Done.' })
    return { text: 'Done.', sessionId: 'sess-1' }
  })
  const t = await pg.create({ agent: 'developer', folder: '~/dev/app', mcps: { obsidian: true } })
  assert.equal(t.folder.label, 'a scratch copy of app')
  assert.deepEqual(t.skills.filter((s) => s.on).map((s) => [s.id, s.from]), [['humanizer', 'agent'], ['ponytail', 'agent']])
  assert.deepEqual(t.mcps.filter((s) => s.on).map((s) => [s.id, s.from]), [['github', 'agent'], ['obsidian', 'test']])
  assert.equal(t.context.measured, false)
  pg.send(t.id, 'Write a commit message')
  await settle()
  assert.deepEqual(folders.prepared, ['/h/u/dev/app'])
  assert.deepEqual(folders.setUps.at(-1), { agent: 'developer', skills: ['ponytail', 'humanizer'] })
  const req = claude.reqs[0]!
  assert.equal(req.cwd, `/scratch/${t.id}/run/work`)
  assert.equal(req.agent, 'developer')
  assert.equal(req.model, 'opus')
  assert.equal(req.sandbox!.settingSources, 'project')
  assert.deepEqual(Object.keys(req.sandbox!.mcpServers!), ['github', 'obsidian'])
  assert.equal(req.sandbox!.env.GH, 'tok')
  assert.equal(req.sandbox!.env.SECRET_TOKEN, undefined)
  // No sign-in can be read from a test: not the moved Claude config, not Codex's, not the hub's state.
  const deny = (req.sandbox!.settings as any).permissions.deny as string[]
  const denyRead = (req.sandbox!.settings as any).sandbox.filesystem.denyRead as string[]
  for (const x of ['/srv/cc/.credentials.json', '/srv/cx/auth.json', '/h/u/.claude.json', '/h/u/.claude/.credentials.json', '/state']) {
    assert.ok(denyRead.includes(x), x)
    assert.ok(deny.includes(`Read(/${x})`), x)
  }
  const got = await pg.get(t.id)
  const reply = got.messages.at(-1)!
  assert.equal(reply.text, 'Done.')
  assert.equal(reply.steps![0]!.contextAdded, 4000)
  assert.equal(reply.steps![0]!.kind, 'skill')
  assert.ok(reply.contextAdded! > 0 && reply.contextAdded! < 44_000) // grown from the setup's estimate, not from nothing
  assert.equal(got.context.measured, true)
  assert.equal(got.context.used, 44_000)
  assert.equal(got.skills.find((s) => s.id === 'ponytail')!.usedInChat, true)
  assert.equal(got.title, 'Write a commit message')
  assert.ok(events.some((e) => e.kind === 'delta' && e.text === 'Done.'))
  assert.ok(events.some((e) => e.kind === 'context'))
  assert.ok(events.some((e) => e.kind === 'test' && e.summary.title === 'Write a commit message'))
})

test('the session carries on while the setup is the same; a switch starts it again with the chat handed over', async () => {
  const { pg, claude } = setup()
  const t = await pg.create({ agent: 'developer' })
  pg.send(t.id, 'one')
  await settle()
  pg.send(t.id, 'two')
  await settle()
  assert.equal(claude.reqs[1]!.sessionId, 's1')
  assert.equal(claude.reqs[1]!.prompt, 'two')
  const r = await pg.update(t.id, { skills: { ponytail: false } })
  assert.equal(r.created, false)
  assert.equal(r.test.skills.find((s) => s.id === 'ponytail')!.from, 'test')
  pg.send(t.id, 'three')
  await settle()
  assert.equal(claude.reqs[2]!.sessionId, null)
  assert.match(claude.reqs[2]!.prompt, /one[\s\S]*two[\s\S]*three/)
  // Model and effort change in place.
  assert.equal((await pg.update(t.id, { model: 'claude:sonnet', effort: 'low' })).created, false)
})

test('changing the agent or engine on a test with messages makes a new test; on an empty one it changes it', async () => {
  const { pg, codex } = setup()
  const empty = await pg.create({ agent: 'developer' })
  const same = await pg.update(empty.id, { agent: 'writer' })
  assert.deepEqual([same.created, same.test.id, same.test.agent], [false, empty.id, 'writer'])
  pg.send(empty.id, 'hello')
  await settle()
  const moved = await pg.update(empty.id, { engine: 'codex' })
  assert.equal(moved.created, true)
  assert.notEqual(moved.test.id, empty.id)
  assert.deepEqual([moved.test.engine, moved.test.model, moved.test.messages.length], ['codex', 'codex:gpt-6.1-sol', 0])
  pg.send(moved.test.id, 'hi codex')
  await settle()
  const req = codex.reqs[0]!
  assert.equal((req.sandbox!.settings as any).mcp_servers !== undefined, true)
  assert.ok(req.sandbox!.skillsOff!.includes('ponytail') && req.sandbox!.skillsOff!.includes('humanizer'))
  const fs = (req.sandbox!.settings as any).permissions[Object.keys((req.sandbox!.settings as any).permissions)[0]!].filesystem
  assert.equal(fs['/srv/cc/.credentials.json'], 'none')
  assert.equal(fs['/srv/cx/auth.json'], 'none')
  await assert.rejects(pg.update(empty.id, { engine: 'nope' }), PlaygroundError)
  await assert.rejects(pg.create({ agent: 'nobody' }), /Pick an agent/)
  await assert.rejects(pg.create({ agent: 'developer', folder: '/etc' }), /home folder/)
  // Only folders in the picker's roots: never the home folder itself or one beside them.
  await assert.rejects(pg.create({ agent: 'developer', folder: '~/secrets' }), /a folder in ~\/dev or ~\/personal/)
  await assert.rejects(pg.create({ agent: 'developer', folder: '~/dev' }), /a folder in/)
})

test('the folder picker: folders in each root, git repos marked; picking one copies it, the original untouched', async () => {
  const { pg, folders } = setup()
  assert.deepEqual(await pg.folders(), { roots: [{ root: '~/dev', folders: [{ path: '~/dev/app', name: 'app', git: true }, { path: '~/dev/notes', name: 'notes', git: false }] }] })
  const t = await pg.create({ agent: 'developer' })
  assert.deepEqual(t.folder, { source: null, label: 'an empty scratch folder' })
  const moved = await pg.update(t.id, { folder: '~/dev/app' })
  assert.deepEqual([moved.created, moved.test.folder], [false, { source: '~/dev/app', label: 'a scratch copy of app' }])
  pg.send(t.id, 'hi')
  await settle()
  assert.deepEqual(folders.prepared, ['/h/u/dev/app'])
  // A different folder on a test with messages is a new test; back to none is the empty scratch repo.
  const again = await pg.update(t.id, { folder: null })
  assert.deepEqual([again.created, again.test.folder.source], [true, null])
})

test('prompts are answered no, errors land as an error message, stop ends a turn', async () => {
  let answered = ''
  const { pg } = setup(async (r) => {
    r.onEvent({ type: 'approval', request: {} as never, answer: (d) => void (answered = d) })
    await new Promise((res) => {
      if (r.signal.aborted) return res(null)
      r.signal.addEventListener('abort', () => res(null))
    })
    return { text: '', sessionId: null, error: 'interrupted' }
  })
  const t = await pg.create({ agent: 'developer' })
  pg.send(t.id, 'go')
  await settle()
  assert.equal(answered, 'no')
  assert.equal((await pg.get(t.id)).running, true)
  assert.equal(pg.stop(t.id), true)
  await settle()
  const g = await pg.get(t.id)
  assert.equal(g.running, false)
  assert.ok(!g.messages.some((m) => m.role === 'error'))

  const failing = setup(() => ({ text: '', sessionId: null, error: 'sign in again' }))
  const t2 = await failing.pg.create({ agent: 'developer' })
  failing.pg.send(t2.id, 'go')
  await settle()
  assert.equal((await failing.pg.get(t2.id)).messages.at(-1)!.role, 'error')
})

test('skills: read, save and make one; a new one is on and marked new in the test it was made for', async () => {
  const { pg, saved } = setup()
  const t = await pg.create({ agent: 'writer' })
  assert.equal((await pg.skill('ponytail')).usedBy[0], 'developer')
  const made = await pg.saveSkill('commit-style', SKILL('commit-style', 'Write commits'), { isNew: true, test: t.id })
  assert.equal(made.skill.id, 'commit-style')
  const row = (made.test as any).skills.find((s: any) => s.id === 'commit-style')
  assert.deepEqual([row.on, row.new, row.from], [true, true, 'test'])
  await pg.saveSkill('ponytail', SKILL('ponytail', 'Lazier'), { isNew: false })
  assert.deepEqual(saved.map((s) => [s[0], s[2]]), [['commit-style', true], ['ponytail', false]])
  await assert.rejects(pg.saveSkill('ponytail', SKILL('ponytail'), { isNew: true }), /already/)
  await assert.rejects(pg.saveSkill('nope', SKILL('nope'), { isNew: false }), /No such skill/)
  await assert.rejects(pg.saveSkill('x', 'no frontmatter', { isNew: true }), /description/)
  assert.match((await pg.mcp('github')).content, /\$\{GH\}/)
})

test('the Assistant panel: its own thread and folder; skills it writes are saved and turned on in its test', async () => {
  const h = setup()
  const { pg, folders, saved, claude } = h
  claude.reqs.length = 0
  const t = await pg.create({ agent: 'developer' })
  assert.deepEqual(pg.helper(t.id), { id: null, test: t.id, messages: [], running: false })
  // Its turn writes a skill into skills/ in its own folder.
  ;(claude.engine as any).run = async (r: TurnRequest) => {
    claude.reqs.push(r)
    await folders.writeSkill(r.cwd!, 'commit-style', SKILL('commit-style', 'Write commits'))
    if (r.prompt.includes('ponytail')) await folders.writeSkill(r.cwd!, 'ponytail', SKILL('ponytail', 'Changed'))
    r.onEvent({ type: 'text', text: 'Made commit-style.' })
    return { text: 'Made commit-style.', sessionId: 'h1' }
  }
  pg.sendHelper({ test: t.id, text: 'Make a commit skill' })
  await settle()
  const thread = pg.helper(t.id)
  assert.ok(thread.id)
  const reply = thread.messages.at(-1)!
  assert.deepEqual(reply.skills, [{ id: 'commit-style', tokens: reply.skills![0]!.tokens, created: true, onInTest: true }])
  assert.deepEqual(saved.map((s) => s[0]), ['commit-style'])
  const req = claude.reqs[0]!
  assert.match(req.cwd!, /\/scratch\/pgh_/)
  assert.equal(req.sandbox!.settingSources, '')
  assert.equal(req.agent, undefined)
  const got = await pg.get(t.id)
  assert.deepEqual(got.skills.filter((s) => s.new).map((s) => [s.id, s.on]), [['commit-style', true]])
  // Asked about an existing skill: that skill is put in its folder first; only what changed is saved.
  pg.sendHelper({ test: t.id, text: 'Make it shorter', skill: 'ponytail' })
  await settle()
  assert.match(claude.reqs[1]!.prompt, /skills\/ponytail\/SKILL\.md/)
  assert.equal(claude.reqs[1]!.sessionId, 'h1')
  assert.deepEqual(saved.map((s) => [s[0], s[2]]), [['commit-style', true], ['ponytail', false]])
  assert.throws(() => pg.sendHelper({ test: 'pg_bad', text: 'x' }), /Bad test/)
})

test('deleting a test removes it, its folder and its Assistant thread', async () => {
  const { pg, folders } = setup()
  const t = await pg.create({ agent: 'developer' })
  pg.send(t.id, 'hi')
  await settle()
  assert.equal(folders.made.size, 1)
  await pg.delete(t.id)
  assert.equal(folders.made.size, 0)
  assert.deepEqual(pg.list().tests, [])
  await assert.rejects(pg.get(t.id), /No such test/)
})

// ---------- scratch folders, on a real git folder ----------

test('scratch copy: clone at HEAD with staged, unstaged and untracked changes, no remotes, deps linked; setUp writes and takes back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pg-test-'))
  try {
    const src = join(root, 'src')
    mkdirSync(src)
    const g = (...a: string[]) => run('git', ['-C', src, ...a])
    await g('init', '-q')
    await g('config', 'user.email', 't@t')
    await g('config', 'user.name', 't')
    writeFileSync(join(src, 'a.txt'), 'one\n')
    writeFileSync(join(src, '.gitignore'), 'node_modules/\n')
    await g('add', '.')
    await g('commit', '-qm', 'first')
    await g('remote', 'add', 'origin', 'https://example.invalid/x.git')
    writeFileSync(join(src, 'a.txt'), 'two\n')
    await g('add', 'a.txt')
    writeFileSync(join(src, 'b.txt'), 'untracked\n')
    writeFileSync(join(src, 'a.txt'), 'three\n')
    mkdirSync(join(src, 'node_modules'))
    const base = join(root, 'base')
    const f = new PlaygroundFolderFiles(base)
    const dest = join(base, 'pg_x', 'run')
    await f.prepare(src, dest)
    const work = join(dest, 'work')
    const w = (...a: string[]) => run('git', ['-C', work, ...a]).then((r) => r.stdout)
    assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'three\n')
    assert.equal(await w('show', ':a.txt'), 'two\n')
    assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'untracked\n')
    assert.equal((await w('remote')).trim(), '')
    assert.ok(lstatSync(join(work, 'node_modules')).isSymbolicLink())
    assert.equal(lstatSync(base).mode & 0o077, 0)

    const skill = join(root, 'skill-a')
    mkdirSync(skill)
    writeFileSync(join(skill, 'SKILL.md'), SKILL('a'))
    await f.setUp(work, { id: 'developer', text: 'agent' }, [{ id: 'a', folder: skill }, { id: 'plug:b', folder: skill }])
    assert.ok(existsSync(join(work, '.claude/skills/a/SKILL.md')))
    assert.ok(existsSync(join(work, '.claude/skills/b/SKILL.md')))
    assert.equal(readFileSync(join(work, '.claude/agents/developer.md'), 'utf8'), 'agent')
    assert.doesNotMatch(await w('status', '--porcelain'), /\.claude/)
    writeFileSync(join(work, '.bashrc'), '')
    assert.doesNotMatch(await w('status', '--porcelain'), /bashrc/) // the sandbox's stand-ins don't show as changes
    await f.setUp(work, { id: 'writer', text: 'w' }, [])
    assert.ok(!existsSync(join(work, '.claude/skills/a')))
    assert.ok(!existsSync(join(work, '.claude/agents/developer.md')))

    // A folder that isn't a git repo: copied, and made one with the copy as its first commit.
    const plain = join(root, 'plain')
    mkdirSync(plain)
    writeFileSync(join(plain, 'n.md'), 'note\n')
    const pd = join(base, 'pg_p', 'run')
    await f.prepare(plain, pd)
    assert.match((await run('git', ['-C', join(pd, 'work'), 'log', '--oneline'])).stdout, /Copy of plain/)
    assert.equal((await run('git', ['-C', join(pd, 'work'), 'status', '--porcelain'])).stdout, '')
    assert.equal(readFileSync(join(plain, 'n.md'), 'utf8'), 'note\n')
    assert.ok(!existsSync(join(plain, '.git')))
    assert.deepEqual(await f.list(root), [{ path: join(root, 'base'), git: false }, { path: plain, git: false }, { path: skill, git: false }, { path: src, git: true }])

    const empty = join(base, 'pg_y', 'run')
    await f.prepare(null, empty)
    assert.ok(existsSync(join(empty, 'work', '.git')))
    // A real repo with history: git log and diff work in an empty scratch folder too.
    assert.match((await run('git', ['-C', join(empty, 'work'), 'log', '--oneline'])).stdout, /Scratch folder/)
    await run('git', ['-C', join(empty, 'work'), 'diff', '--quiet', 'HEAD'])
    assert.ok(Number((await w('rev-list', '--count', 'HEAD')).trim()) >= 1)
    await f.writeSkill(join(empty, 'work'), 'c', SKILL('c'))
    assert.deepEqual((await f.readSkills(join(empty, 'work'))).map((s) => s.id), ['c'])
    await assert.rejects(f.remove('/etc'), /isn't a Playground folder/)
    await f.remove(join(base, 'pg_y'))
    assert.ok(!existsSync(empty))
    chmodSync(base, 0o755)
    await assert.rejects(f.prepare(null, join(base, 'pg_z', 'run')), /private/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
