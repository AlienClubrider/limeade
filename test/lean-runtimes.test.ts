// Lean tools on every runtime: the role's set, the lean-tools hook (Gemini CLI, OpenCode, a custom switch),
// permission requests answered against the role, and the guard stopping a step outside it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { roleToolSet, allowsServer, allowsMcpTool, outsideSet } from '../src/domain/role-tools.ts'
import { GEMINI_LEAN, OPENCODE_LEAN, builtinsFor, customStart, geminiStart, geminiToolName, leanHookOf, leanHookProblems, mcpToolNamer, opencodeStart } from '../src/domain/lean-runtimes.ts'
import { leanStart } from '../src/adapters/lean-runtime-env.ts'
import { permitFor } from '../src/adapters/registry-acp.ts'
import { GuardedTurns } from '../src/adapters/guarded-turns.ts'
import { codexRoleConfig } from '../src/adapters/codex-acp.ts'
import { checkDefinition } from '../src/domain/agent-registry.ts'
import { fullToolNames, missedCalls } from '../src/domain/local-tool-calls.ts'
import type { EngineEvent, TurnRequest, TurnResult } from '../src/ports.ts'

const ADVISOR = '---\nname: advisor\ntools: Read, Write, Grep, WebSearch, mcp__finance__get_holdings, mcp__finance__list_accounts\n---\nAdvice.'
const GENERAL = '---\nname: general\ndescription: x\n---\nDo things.'

test("a role's set: its tools line, or the lean set and no MCP servers but Limeade's; a plain chat keeps every server", () => {
  const adv = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  assert.deepEqual([...adv.builtins].sort(), ['Grep', 'Read', 'WebSearch', 'Write'])
  assert.ok(allowsMcpTool(adv, 'finance', 'get_holdings') && !allowsMcpTool(adv, 'finance', 'search_transactions'))
  assert.ok(allowsServer(adv, 'limeade') && allowsMcpTool(adv, 'limeade', 'done') && !allowsServer(adv, 'obsidian'))
  const gen = roleToolSet(GENERAL, { noSubagents: false, controlPlane: 'limeade' })
  assert.ok(gen.builtins.has('Bash') && gen.builtins.has('Agent'))
  assert.deepEqual([...gen.servers!.keys()], ['limeade'])
  const assistant = roleToolSet(GENERAL, { noSubagents: true, controlPlane: 'limeade' })
  assert.ok(!assistant.builtins.has('Agent'))
  assert.equal(roleToolSet(null, { noSubagents: false }).servers, null)
  assert.equal(outsideSet(adv, 'Bash'), "Bash isn't one of this role's tools")
  assert.equal(outsideSet(adv, 'Edit'), null) // Write covers ACP's edit kind
  assert.equal(outsideSet(adv, 'done(summary: x)'), null)
})

test('the hook: presets by command or what the agent said; a definition\'s own wins; checked like the rest', () => {
  assert.equal(leanHookOf({ transport: 'acp', command: '/opt/node24/bin/gemini' }), GEMINI_LEAN)
  assert.equal(leanHookOf({ transport: 'acp', command: '/x/run' }, { agentInfo: { name: 'opencode' } }), OPENCODE_LEAN)
  assert.equal(leanHookOf({ transport: 'acp', command: 'tirion' }, { agentInfo: { name: 'tirion' } }), null)
  const own = { names: { Bash: ['shell'] }, switch: { args: ['--disable', '{off}'] } }
  assert.equal(leanHookOf({ transport: 'acp', command: 'gemini', leanTools: own }), own)
  assert.deepEqual(leanHookProblems(own), [])
  assert.match(leanHookProblems({ names: { Bash: 'shell' }, switch: 'x' }).map((p) => p.path).join(' '), /leanTools\.names leanTools\.switch/)
  const base = { id: 'x', name: 'X', transport: 'acp', command: 'x' }
  assert.ok(!checkDefinition({ ...base, leanTools: own }).some((p) => p.level === 'error'))
  assert.ok(checkDefinition({ ...base, leanTools: { switch: 'nope' } }).some((p) => p.path.startsWith('leanTools')))
})

test('Gemini: a policy denying the built-ins the role lacks, its MCP servers cut to the role\'s', () => {
  const adv = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  const { on, off } = builtinsFor(GEMINI_LEAN, adv)
  assert.ok(on.includes('read_file') && on.includes('google_web_search') && on.includes('write_file'))
  assert.ok(off.includes('run_shell_command') && off.includes('invoke_agent') && off.includes('update_topic') && !off.includes('read_file'))
  const s = geminiStart(GEMINI_LEAN, adv, '/x/p.toml')
  assert.deepEqual(s.args, ['--policy', '/x/p.toml', '--allowed-mcp-server-names', 'finance,limeade'])
  assert.match(s.files['/x/p.toml']!, /toolName = \[.*"run_shell_command".*\]\ndecision = "deny"/)
  // A plain chat: built-ins trimmed, every server kept.
  assert.deepEqual(geminiStart(GEMINI_LEAN, roleToolSet(null, { noSubagents: false }), '/p').args, ['--policy', '/p'])
})

test("OpenCode: everything off but the role's tools and servers (last match wins); the user's inline config kept", () => {
  const adv = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  const cfg = JSON.parse(opencodeStart(OPENCODE_LEAN, adv, '{"model":"a/b"}').env.OPENCODE_CONFIG_CONTENT!)
  assert.equal(cfg.model, 'a/b')
  assert.equal(Object.keys(cfg.tools)[0], '*')
  assert.equal(cfg.tools['*'], false)
  assert.equal(cfg.tools.read, true)
  assert.equal(cfg.tools.bash, undefined)
  assert.equal(cfg.tools['limeade_*'], true)
  assert.equal(cfg.tools.finance_get_holdings, true)
  const chat = JSON.parse(opencodeStart(OPENCODE_LEAN, roleToolSet(null, { noSubagents: false }), undefined).env.OPENCODE_CONFIG_CONTENT!)
  assert.equal(chat.tools['*'], undefined)
  assert.equal(chat.tools.todowrite, false)
  assert.equal(chat.tools.bash, undefined)
  assert.deepEqual(opencodeStart(OPENCODE_LEAN, adv, '{not json'), { args: [], env: {}, files: {} })
})

test('a custom switch gets {off}, {on} and {servers}; the Gemini file is written in Limeade\'s folder', () => {
  const adv = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  const hook = { names: { Bash: ['sh'], Read: ['cat'] }, alwaysOff: ['todo'], switch: { args: ['--off={off}'], env: { ON: '{on}', MCP: '{servers}' } } }
  assert.deepEqual(customStart(hook, adv, hook.switch), { args: ['--off=todo,sh'], env: { ON: 'cat', MCP: 'finance,limeade' }, files: {} })
  const dir = mkdtempSync(join(tmpdir(), 'lean-'))
  try {
    const s = leanStart({ hook: GEMINI_LEAN, set: adv, id: 'gemini', env: {}, dir })
    assert.ok(s.args[1]!.startsWith(join(dir, 'gemini-')))
    assert.match(readFileSync(s.args[1]!, 'utf8'), /decision = "deny"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no switch: out-of-set calls refused before they run; in-set ones answered for the picked mode', () => {
  const set = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  const bash = { kind: 'execute', title: 'rm -rf x', rawInput: { command: 'rm -rf x' } }
  const read = { kind: 'read', title: 'a', locations: [{ path: '/w/a' }] }
  const edit = { kind: 'edit', title: 'b', locations: [{ path: '/etc/b' }] }
  assert.deepEqual(permitFor({ set, hook: null, answersFor: 'auto' }, bash, '/w'), { verdict: 'refuse', why: "Bash isn't one of this role's tools" })
  assert.deepEqual(permitFor({ set, hook: null, answersFor: 'auto' }, read, '/w'), { verdict: 'allow' })
  assert.deepEqual(permitFor({ set, hook: null, answersFor: 'acceptEdits' }, read, '/w'), { verdict: 'allow' })
  assert.equal(permitFor({ set, hook: null, answersFor: 'acceptEdits' }, edit, '/w'), null) // outside the folder: asks him
  assert.equal(permitFor({ set, hook: null, answersFor: null }, read, '/w'), null)
  assert.equal(permitFor(undefined, bash, '/w'), null)
})

test('the guard hands the engine the set and stops a turn at a built-in outside it', async () => {
  const set = roleToolSet(ADVISOR, { noSubagents: false, controlPlane: 'limeade' })
  let seen: TurnRequest | null = null
  let aborted = false
  const engine = {
    async run(req: TurnRequest): Promise<TurnResult> {
      seen = req
      req.onEvent({ type: 'step', step: { tool: 'Read', text: 'a' } } as EngineEvent)
      req.onEvent({ type: 'step', step: { tool: 'Bash', text: 'ls' } } as EngineEvent)
      aborted = req.signal.aborted
      return { text: 'did it', sessionId: 's1' }
    },
  }
  const g = new GuardedTurns(engine, { toolSet: async () => set })
  const r = await g.run({ prompt: 'go', history: [], model: 'm', effort: 'medium', mode: 'auto', sessionId: null, signal: new AbortController().signal, onEvent: () => {} } as unknown as TurnRequest)
  assert.equal(seen!.toolSet, set)
  assert.ok(aborted)
  assert.match(r.error!, /Bash isn't one of this role's tools/)
})

test("Codex: its own MCP servers the role doesn't name are off for the turn, and web search without WebSearch", () => {
  const gen = roleToolSet(GENERAL, { noSubagents: false, controlPlane: 'limeade' })
  assert.deepEqual(codexRoleConfig(gen, ['obsidian', 'limeade']), { 'mcp_servers.obsidian.enabled': false })
  assert.deepEqual(codexRoleConfig(roleToolSet(ADVISOR, { noSubagents: false }), ['finance']), {})
  assert.deepEqual(codexRoleConfig(roleToolSet('---\ntools: Read\n---\n', { noSubagents: false }), []), { web_search: 'disabled' })
  assert.deepEqual(codexRoleConfig(undefined, ['x']), {})
})

test("Gemini's and OpenCode's names for Limeade's tools; Gemini's made calls aren't taken for calls written as text", () => {
  assert.equal(mcpToolNamer(GEMINI_LEAN)!('limeade', 'worker_start'), 'mcp_limeade_worker_start')
  assert.equal(mcpToolNamer(OPENCODE_LEAN)!('lime ade', 'done'), 'lime_ade_done')
  assert.equal(mcpToolNamer(null), null)
  const full = (n: string) => geminiToolName('limeade', n)
  assert.equal(fullToolNames('Finish with `done`.', full), 'Finish with `mcp_limeade_done`.')
  assert.equal(missedCalls({ text: 'Called mcp_limeade_done.', steps: [{ tool: 'done(summary: wrote it)', text: '' }] }, full), null)
  assert.equal(missedCalls({ text: 'Called mcp_limeade_brief.', steps: [{ tool: 'brief (limeade MCP Server)', text: '' }] }, full), null)
  assert.match(missedCalls({ text: 'I will call mcp_limeade_done now.', steps: [] }, full)!, /as text/)
})
