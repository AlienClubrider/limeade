// The Playground: switches per test, context accounting, what a turn's engine is told and allowed, the app's
// tests and Assistant panel on fakes, and the scratch folders on a real git folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  agentBrings, claudeMcpConfig, claudeTestSettings, credentialPaths, codexMcpConfig, mergeOverrides, setupItems,
  skillOption, skillProblem, stepContext, stepKind, testAgentFile, TEST_NOTE, type PlaygroundState,
} from '../src/domain/playground.ts'
import { claudeArgs, contextOf as cliContextOf } from '../src/adapters/claude-cli.ts'
import { Playground, PlaygroundError, type PlaygroundDeps, type PlaygroundFolders } from '../src/app/playground.ts'
import { PlaygroundFolderFiles } from '../src/adapters/playground-folders.ts'
import type { TurnEngine, TurnRequest, TurnResult } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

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

test("each step gets the growth between the model calls around it, split over the steps in between", () => {
  const m = stepContext([{ call: 20_000 }, { step: 0 }, { call: 21_800 }, { step: 1 }, { step: 2 }, { call: 25_800 }, { step: 3 }], 18_000)
  assert.deepEqual([...m], [[0, 1_800], [1, 2_000], [2, 2_000]])
  assert.equal(m.has(3), false)
})

test('windows, labels, step kinds and skill checks', () => {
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
  prepared: string[] = []
  setUps: { agent: string | undefined; skills: string[] }[] = []
  files = new Map<string, Map<string, string>>()
  made = new Set<string>()
  async prepare(dest: string) {
    this.prepared.push(dest)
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

function setup(script: Script = (r) => ({ text: 'Hi', sessionId: 's1' }), codexScript: Script = (r) => ({ text: 'codex says hi', sessionId: null }), extra: Partial<PlaygroundDeps> = {}) {
  const folders = new FakeFolders()
  const claude = fakeEngine(script)
  const codex = fakeEngine(codexScript)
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
    folders,
    sandbox: { problem: async () => null },
    turnEngines: { claude: claude.engine, codex: codex.engine },
    now: () => Date.parse('2026-12-07T12:00:00Z'),
    ...extra,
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
  // No engine has said its window here and there's no guess: unknown, and said so.
  assert.equal(o.engines[0]!.models[0]!.window, null)
  assert.match(o.engines[0]!.models[0]!.windowBasis, /hasn't said yet/)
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
  // A folder sent from an old page is ignored: a test always gets an empty scratch folder.
  const t = await pg.create({ agent: 'developer', folder: '~/dev/app', mcps: { obsidian: true } })
  assert.equal('folder' in t, false)
  assert.deepEqual(t.skills.filter((s) => s.on).map((s) => [s.id, s.from]), [['humanizer', 'agent'], ['ponytail', 'agent']])
  assert.deepEqual(t.mcps.filter((s) => s.on).map((s) => [s.id, s.from]), [['github', 'agent'], ['obsidian', 'test']])
  assert.equal(t.context.measured, false)
  pg.send(t.id, 'Write a commit message')
  await settle()
  assert.deepEqual(folders.prepared, [`/scratch/${t.id}/run`])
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

test("Claude Code tests: its own /context rows on the test's exact setup, the window it reports, the gap its first call shows", async () => {
  const report = (total: number, messages: number) => ({
    total_tokens: total, raw_max_tokens: 1_000_000,
    categories: [{ name: 'System prompt', tokens: 3_000, kind: 'used' }, { name: 'System tools', tokens: total - 3_000 - messages, kind: 'used' }, { name: 'Messages', tokens: messages, kind: 'used' }],
    mcp_tools: [], memory_files: [], agents: [],
  })
  const asked: any[] = []
  const { pg } = setup(async (r) => {
    r.onContext?.(19_000)
    return { text: 'ok', sessionId: 'sess-9' }
  }, undefined, {
    claudeContext: async (req) => (asked.push(req), req.agent ? report(14_000, 10) : report(13_000, 10)),
  })
  const t = await pg.create({ agent: 'developer', mcps: { github: false }, skills: { ponytail: false, humanizer: false } })
  await settle()
  const got = await pg.get(t.id)
  // Asked as the turn would start: the agent, the note, the sandbox; the empty-test base too (no agent).
  assert.ok(asked.some((r) => r.agent === 'developer' && r.appendSystemPrompt && r.sandbox?.settingSources === 'project' && r.sessionId === null))
  assert.ok(asked.some((r) => !r.agent))
  assert.equal(got.context.window, 1_000_000)
  assert.equal(got.context.used, 14_000 - 10) // the /context request's own message is never sent
  assert.equal(got.context.rows.reduce((n: number, r: any) => n + (r.tokens ?? 0), 0), 14_000 - 10)
  assert.ok(got.context.rows.some((r: any) => r.id === 'gap' && r.tokens === null))
  pg.send(t.id, 'Reply with ok')
  await settle()
  await settle()
  // The first call (19,000) less the report without its /context message, less the prompt: what Claude Code doesn't itemise.
  const after = await pg.get(t.id)
  const gap = after.context.rows.find((r: any) => r.id === 'gap')!
  assert.equal(gap.tokens, 19_000 - (14_000 - 10 + 5))
  // After a turn it's asked again on the same session, read only.
  assert.ok(asked.some((r) => r.sessionId === 'sess-9'))
})

test("Codex and added engines: their own share measured once by a one-line turn on an empty test; the window from the engine's list", async () => {
  const { pg, codex } = setup(undefined, async (r) => {
    r.onTrace?.({ type: 'tokens', at: 0, scope: 'turn', usage: { in: 12_500, out: 3, cached: 0, thinking: 0 } })
    return { text: 'ok', sessionId: null }
  }, { engineWindows: async () => ({ 'codex:gpt-6.1-sol': 500_000 }) })
  const t = await pg.create({ agent: 'developer', engine: 'codex', model: 'codex:gpt-6.1-sol' })
  const before = (await pg.get(t.id)).context
  assert.deepEqual([before.rows[0]!.tokens, before.rows[0]!.how], [null, 'unknown'])
  await settle()
  // One probe: no agent, nothing switched on, the one-line prompt.
  assert.equal(codex.reqs.length, 1)
  assert.deepEqual([codex.reqs[0]!.agent, codex.reqs[0]!.prompt, codex.reqs[0]!.sandbox!.skillsOff!.length], [undefined, 'Reply with the single word: ok', 2])
  const c = (await pg.get(t.id)).context
  assert.equal(c.rows[0]!.how, 'measured')
  assert.equal(c.rows[0]!.tokens, 12_500 - Math.ceil(TEST_NOTE.length / 3) - 10)
  assert.equal(c.window, 500_000)
  assert.equal(c.rows.find((r: any) => r.id === 'role')!.how, 'estimate')
  // Kept: another test on the same model doesn't measure again.
  await pg.create({ agent: 'writer', engine: 'codex', model: 'codex:gpt-6.1-sol' })
  await settle()
  assert.equal(codex.reqs.length, 1)
})

test("an added engine gets the role's instructions the way a worker on it does, and the Context shows them sent", async () => {
  const gemini = fakeEngine(async (r) => {
    r.onTrace?.({ type: 'usage', at: 0, used: 20_000, size: 1_048_576 })
    return { text: 'gemini says hi', sessionId: null }
  })
  const opened: string[] = []
  const takes = new Map([['gemini', true], ['quiet', false]])
  const added = (id: string, label: string) => ({ id, label, installed: true, ready: true, models: [{ id: `agent:${id}:m1`, label: 'M1', hint: '', group: '', online: true, local: false, chatOnly: false }] })
  const { pg } = setup(undefined, undefined, {
    engines: async () => [added('gemini', 'Gemini CLI'), added('quiet', 'Quiet')],
    acp: {
      problem: async () => null,
      engine: async (id) => (opened.push(id), { engine: gemini.engine, mode: 'acceptEdits' as const, close: async () => {} }),
      takesInstructions: (id) => takes.get(id) ?? true,
    },
  })
  const t = await pg.create({ agent: 'developer', engine: 'gemini', model: 'agent:gemini:m1' })
  await settle()
  const probe = gemini.reqs.length
  // The base probe runs as no role: just the note.
  assert.deepEqual([gemini.reqs[0]!.agent, gemini.reqs[0]!.appendSystemPrompt], [undefined, TEST_NOTE])
  pg.send(t.id, 'hello')
  await settle()
  const req = gemini.reqs[probe]!
  assert.equal(req.agent, 'developer')
  assert.equal(req.appendSystemPrompt, TEST_NOTE)
  assert.doesNotMatch(req.prompt, /scratch folder/)
  const c = (await pg.get(t.id)).context
  const role = c.rows.find((r: any) => r.id === 'role')!
  assert.deepEqual([role.how, (role.tokens ?? 0) > 0], ['estimate', true])
  assert.equal(c.rows.reduce((n: number, r: any) => n + (r.tokens ?? 0), 0), c.used)
  // An engine whose definition takes no instructions: the note goes in the message, the role says why it isn't sent.
  const q = await pg.create({ agent: 'developer', engine: 'quiet', model: 'agent:quiet:m1' })
  await settle()
  pg.send(q.id, 'hey')
  await settle()
  const last = gemini.reqs.at(-1)!
  assert.deepEqual([last.agent, last.appendSystemPrompt], [undefined, undefined])
  assert.match(last.prompt, /hey$/)
  assert.ok(last.prompt.startsWith(TEST_NOTE))
  const qr = (await pg.get(q.id)).context.rows.find((r: any) => r.id === 'role')!
  assert.equal(qr.how, 'not-sent')
  assert.match(qr.basis, /takes no instructions/)
})

test('a draft (no test yet) gets its rows from the server: Claude Code reports on the picked setup', async () => {
  const { pg } = setup(undefined, undefined, {
    claudeContext: async (req) => ({ total_tokens: req.sandbox?.mcpServers ? 20_000 : 13_000, raw_max_tokens: 1_000_000, categories: [{ name: 'System prompt', tokens: 13_000, kind: 'used' }, ...(req.sandbox?.mcpServers ? [{ name: 'MCP tools', tokens: 7_000, kind: 'used' }] : [])], mcp_tools: req.sandbox?.mcpServers ? [{ name: 'mcp__github__x', server_name: 'github', tokens: 7_000 }] : [], memory_files: [], agents: [] }),
  })
  const on = await pg.preview({ agent: 'developer', engine: 'claude', model: 'claude:opus' })
  assert.equal(on.context.used, 20_000)
  assert.deepEqual(on.context.rows.filter((r: any) => r.group === 'mcps').map((r: any) => [r.label, r.tokens]), [['github', 7_000]])
  const off = await pg.preview({ agent: 'developer', engine: 'claude', model: 'claude:opus', mcps: { github: false } })
  assert.equal(off.context.used, 13_000)
  await assert.rejects(pg.preview({ agent: 'nobody', engine: 'claude', model: 'claude:opus' }), /Pick an agent/)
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

test("renaming a test keeps the name, even when its agent is gone; other changes still check the agent", async () => {
  const { pg, events } = setup()
  const t = await pg.create({ agent: 'developer' })
  ;(pg as any).state.tests[0].agent = 'removed-agent' // the agent was deleted since
  const r = await pg.update(t.id, { title: '  Theme check  ' })
  assert.equal(r.created, false)
  assert.equal(r.test.title, 'Theme check')
  assert.equal(pg.list().tests[0].title, 'Theme check')
  assert.equal(events.at(-1).summary.title, 'Theme check')
  await assert.rejects(pg.update(t.id, { title: 'x', effort: 'low' }), /Pick an agent/)
})

// ---------- scratch folders, on a real git folder ----------

test('scratch folder: an empty git repo with one commit, private; setUp writes and takes back', async () => {
  const root = tempDir('pg-test-')
  try {
    const base = join(root, 'base')
    const f = new PlaygroundFolderFiles(base)
    const dest = join(base, 'pg_x', 'run')
    await f.prepare(dest)
    const work = join(dest, 'work')
    const w = (...a: string[]) => run('git', ['-C', work, ...a]).then((r) => r.stdout)
    // A real repo with history: git log and diff work, nothing in it, no remotes.
    assert.match(await w('log', '--oneline'), /Scratch folder/)
    await w('diff', '--quiet', 'HEAD')
    assert.deepEqual(readdirSync(work), ['.git'])
    assert.equal((await w('remote')).trim(), '')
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

    const empty = join(base, 'pg_y', 'run')
    await f.prepare(empty)
    await f.writeSkill(join(empty, 'work'), 'c', SKILL('c'))
    assert.deepEqual((await f.readSkills(join(empty, 'work'))).map((s) => s.id), ['c'])
    await assert.rejects(f.remove('/etc'), /isn't a Playground folder/)
    await f.remove(join(base, 'pg_y'))
    assert.ok(!existsSync(empty))
    chmodSync(base, 0o755)
    await assert.rejects(f.prepare(join(base, 'pg_z', 'run')), /private/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a reply carries its cost at API prices: Claude Code says it, Codex is priced from its tokens', async () => {
  const { pg } = setup(
    (r) => ({ text: 'Hi', sessionId: 's1', costUsd: 0.0412 }),
    // Recorded from a Codex 0.166 turn.completed line, as codex-exec.ts turns it into a signal.
    (r) => {
      r.onTrace?.({ type: 'tokens', at: 1, scope: 'turn', usage: { in: 24_000, out: 1_500, cached: 20_000, thinking: 900 } })
      return { text: 'codex says hi', sessionId: null }
    },
  )
  const a = await pg.create({ agent: 'developer' })
  pg.send(a.id, 'hello')
  await settle()
  const claudeReply = (await pg.get(a.id)).messages.find((m) => m.role === 'assistant')!
  assert.equal(claudeReply.costUsd, 0.0412)
  const b = await pg.create({ agent: 'developer', engine: 'codex' })
  pg.send(b.id, 'hi codex')
  await settle()
  const codexReply = (await pg.get(b.id)).messages.find((m) => m.role === 'assistant')!
  // GPT-6.1 Sol: 4K fresh × $2 + 20K cached × $0.10 + 1.5K out × $10 (reasoning is inside out) per 1M
  assert.ok(Math.abs(codexReply.costUsd! - (4000 * 2 + 20000 * 0.1 + 1500 * 10) / 1e6) < 1e-12)
})

test("a configured Claude Code provider reaches both Playground entry points, its key only as the key, never the tools' env", async () => {
  const env = { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'gw-tok', SECRET_TOKEN: 'x' }
  const { pg, claude } = setup(undefined, undefined, {
    env,
    claudeSettings: async () => ({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus', GOOGLE_APPLICATION_CREDENTIALS: '/keys/sa.json' }, gcpAuthRefresh: 'refresh-it' }),
  })
  const t = await pg.create({ agent: 'developer' })
  pg.send(t.id, 'hi')
  await settle()
  pg.sendHelper({ test: t.id, text: 'Make a skill' })
  await settle()
  const [testReq, helperReq] = claude.reqs.filter((r) => r.prompt)
  assert.ok(testReq && helperReq)
  for (const req of [testReq, helperReq]) {
    const sb = req.sandbox!
    assert.equal(sb.env.ANTHROPIC_BASE_URL, 'https://gw.example')
    assert.equal(sb.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'corp-opus')
    assert.equal(sb.apiKey, 'gw-tok')
    // The token is only the key: not in the environment the tools inherit, nor in the settings.
    assert.ok(!Object.values(sb.env).includes('gw-tok'))
    assert.ok(!JSON.stringify(sb.settings).includes('gw-tok'))
    assert.equal(sb.env.SECRET_TOKEN, undefined)
    // The sandbox stays, with the provider's key file fenced off too, and its refresh command passed on.
    const s = sb.settings as any
    assert.equal(s.sandbox.enabled, true)
    assert.ok(s.sandbox.filesystem.denyRead.includes('/keys/sa.json'))
    assert.equal(s.gcpAuthRefresh, 'refresh-it')
  }
  assert.equal(helperReq.sandbox!.settingSources, '')
  assert.ok(!(await pg.get(t.id)).messages.some((m) => m.role === 'error'))
})

test("a provider setup the Playground can't pass on: both entry points say so by name, nothing runs", async () => {
  const { pg, claude } = setup(undefined, undefined, { env: { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_CUSTOM_HEADERS: 'x-key: s' } })
  const t = await pg.create({ agent: 'developer' })
  pg.send(t.id, 'hi')
  await settle()
  pg.sendHelper({ test: t.id, text: 'Make a skill' })
  await settle()
  assert.equal(claude.reqs.filter((r) => r.prompt).length, 0)
  assert.match((await pg.get(t.id)).messages.at(-1)!.text, /ANTHROPIC_CUSTOM_HEADERS.*sandboxed tools/)
  assert.match(pg.helper(t.id).messages.at(-1)!.text, /ANTHROPIC_CUSTOM_HEADERS/)
})

test('a local model in the Playground keeps its own endpoint: the Claude Code provider is not added', async () => {
  const local = fakeEngine(() => ({ text: 'local hi', sessionId: null }))
  const { pg } = setup(undefined, undefined, {
    env: { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'gw-tok' },
    engines: async () => [{ id: 'claude', label: 'Claude Code', installed: true, ready: true, models: [{ id: 'local:qwen3', label: 'Qwen', hint: '', group: '', online: true, local: true, chatOnly: false }] }],
    turnEngines: { local: local.engine },
  })
  const t = await pg.create({ agent: 'developer', engine: 'claude', model: 'local:qwen3' })
  pg.send(t.id, 'hi')
  await settle()
  const req = local.reqs.find((r) => r.prompt)!
  assert.ok(req, JSON.stringify((await pg.get(t.id)).messages.at(-1)))
  assert.equal(req.sandbox!.apiKey, undefined)
  assert.equal(req.sandbox!.env.ANTHROPIC_BASE_URL, undefined)
})
