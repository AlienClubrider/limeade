// Issue #25: a new chat on a small local model (32k context) in Codex failed on "hi" because the model was
// taken as tool-capable without proof and Codex's whole start-up went to it. These pin the fix: tools only
// when verified, a plain-chat route, a lean start that fits, and a plain error with a breakdown otherwise.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { OllamaDirect } from '../src/adapters/ollama-direct.ts'
import { OllamaHttp, UNLOADED_CONTEXT } from '../src/adapters/ollama.ts'
import { LocalTurns } from '../src/adapters/local-turns.ts'
import { CodexContext } from '../src/adapters/codex-context.ts'
import { codexConfig } from '../src/adapters/codex-acp.ts'
import { LocalContextFit } from '../src/app/local-context.ts'
import { breakdown, fits, nearlyFull, overflowOf, tokensOf, type ContextSizes } from '../src/domain/context-budget.ts'
import { verifiedTools, type LiteLlmEntry } from '../src/domain/local-models.ts'
import type { TurnEngine, TurnRequest, TurnResult } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const req = (o: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: 'hi', history: [], model: 'llama3.2-1b', effort: 'low', mode: 'auto', sessionId: null, signal: new AbortController().signal, onEvent: () => {}, ...o,
})

function engine(reply: (r: TurnRequest) => TurnResult = () => ({ text: 'ok', sessionId: null })) {
  const calls: TurnRequest[] = []
  return { calls, run: async (r: TurnRequest) => (calls.push(r), reply(r)) } satisfies TurnEngine & { calls: TurnRequest[] }
}

/** An entry as the list holds it; `info` decides what it says about tools. */
const entry = (name: string, info: Partial<LiteLlmEntry['model_info']>): LiteLlmEntry => ({
  model_name: name, litellm_params: {}, model_info: { machine: 'This computer', hint: '', probe: 'http://localhost:11434', ollama: name.replace('-', ':'), ...info },
})

/** What the issue's saved session held, in characters (its tool schemas weren't kept: 10 MCP servers' worth guessed). */
const ISSUE: { full: ContextSizes; lean: ContextSizes } = {
  full: { base: 16_979 + 4_509 + 1_329 + 1_955, skills: 10_872, tools: 17_300 + 1_900 + 10 * 4_000, instructions: 13_160, history: 2 },
  lean: { base: 16_979 + 1_955, skills: 0, tools: 4_100, instructions: 13_160, history: 2 },
}

test('a model whose entry says nothing about tools chats; only a verified one runs as an agent', async () => {
  assert.equal(verifiedTools({}), false)
  assert.equal(verifiedTools(undefined), false)
  assert.equal(verifiedTools({ tools: false, supports_function_calling: true }), false)
  assert.equal(verifiedTools({ supports_function_calling: true }), true)

  const dir = tempDir('limeade-test-i25-')
  try {
    const o = new OllamaDirect({ file: join(dir, 'models.json'), fetch: (async () => new Response('{"models":[]}')) as typeof fetch })
    await o.write([entry('llama3.2-1b', {}), entry('qwen3-8b', { supports_function_calling: true }), entry('tiny-1b', { tools: false })])
    assert.equal(await o.usesTools('llama3.2-1b'), false) // was true before: "not explicitly false" opted it in
    assert.equal(await o.usesTools('qwen3-8b'), true)
    assert.equal(await o.usesTools('tiny-1b'), false)
    assert.equal(await o.usesTools('gone-7b'), false)
    const labels = (await o.groups())[0]!.models.map((m) => [m.id, !!m.chatOnly])
    assert.deepEqual(Object.fromEntries(labels), { 'local:llama3.2-1b': true, 'local:qwen3-8b': false, 'local:tiny-1b': true })

    const agent = engine()
    const chat = engine()
    const turns = new LocalTurns({ withTools: agent, chatOnly: chat, usesTools: (m) => o.usesTools(m) })
    await turns.run(req())
    assert.equal(agent.calls.length, 0)
    assert.equal(chat.calls.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('"Just chat" sends a tool-capable model straight to the plain chat, with no agent start-up', async () => {
  const agent = engine()
  const chat = engine()
  let planned = 0
  const fit = { plan: async (r: TurnRequest) => (planned++, { send: r, estimate: null }), explain: (_m: string, r: TurnResult) => r }
  const turns = new LocalTurns({ withTools: agent, chatOnly: chat, usesTools: async () => true, fit })
  await turns.run(req({ plainChat: true }))
  assert.deepEqual([agent.calls.length, chat.calls.length, planned], [0, 1, 0])
  await turns.run(req())
  assert.deepEqual([agent.calls.length, chat.calls.length, planned], [1, 1, 1])
})

test("the issue's start-up doesn't fit 32k; the lean start does, and keeps the instructions", async () => {
  assert.equal(fits(tokensOf(ISSUE.full), 32_768), false)
  assert.equal(fits(tokensOf(ISSUE.lean), 32_768), true)

  const agent = engine()
  const fit = new LocalContextFit({ window: async () => 32_768, startup: async () => ({ ...ISSUE, mcpServers: ['github', 'docs'] }) })
  const turns = new LocalTurns({ withTools: agent, chatOnly: engine(), usesTools: async () => true, fit })
  const r = await turns.run(req())
  assert.equal(r.error, undefined)
  assert.deepEqual(agent.calls[0]!.lean, { mcpServers: ['github', 'docs'] })

  // A model with room gets Codex in full.
  const roomy = engine()
  await new LocalTurns({ withTools: roomy, chatOnly: engine(), usesTools: async () => true, fit: new LocalContextFit({ window: async () => 131_072, startup: async () => ({ ...ISSUE, mcpServers: [] }) }) }).run(req())
  assert.equal(roomy.calls[0]!.lean, undefined)
})

test('too big even lean: refused before sending, with a breakdown by kind and the way out', async () => {
  const agent = engine()
  const fit = new LocalContextFit({ window: async () => 8_192, startup: async () => ({ ...ISSUE, mcpServers: [] }) })
  const r = await new LocalTurns({ withTools: agent, chatOnly: engine(), usesTools: async () => true, fit }).run(req())
  assert.equal(agent.calls.length, 0)
  assert.match(r.error!, /^llama3\.2-1b can't start this turn as an agent: its context holds 8,192 tokens/)
  assert.match(r.error!, /agent base ~6\.3k, tools ~1\.4k, instructions ~4\.4k, history ~1/)
  assert.match(r.error!, /"Just chat"/)
  assert.doesNotMatch(r.error!, /skills/) // nothing there when lean
})

test("the server's raw 'exceeds the available context size' reply becomes a plain error, and its window counts next time", async () => {
  const raw = '{"error":{"message":"request (63754 tokens) exceeds the available context size (32768 tokens)","type":"invalid_request_error"}}\n\n'
  assert.deepEqual(overflowOf(raw), { requested: 63_754, window: 32_768 })
  assert.equal(overflowOf('Sure! Here is a poem.'), null)

  // The machine can't say its window (unknown): sent in full, and Codex passes the refusal on as its reply.
  let window: number | null = null
  const agent = engine((r) => (r.onEvent({ type: 'text', text: raw }), { text: raw, sessionId: 's1' }))
  const fit = new LocalContextFit({ window: async () => window, startup: async () => ({ ...ISSUE, mcpServers: ['github'] }) })
  const turns = new LocalTurns({ withTools: agent, chatOnly: engine(), usesTools: async () => true, fit })
  const shown: unknown[] = []
  const r = await turns.run(req({ onEvent: (e) => shown.push(e) }))
  assert.equal(r.text, '')
  assert.deepEqual(shown, []) // the raw JSON never reaches the chat
  assert.match(r.error!, /llama3\.2-1b couldn't take this turn: the request was 63,754 tokens and its context holds 32,768/)
  assert.doesNotMatch(r.error!, /invalid_request_error|\{/)
  // Next turn: the reported 32k counts, so it starts lean.
  window = 1_000_000
  await turns.run(req())
  assert.deepEqual(agent.calls[1]!.lean, { mcpServers: ['github'] })
  assert.equal(breakdown({ base: 0, skills: 0, tools: 0, instructions: 0, history: 0 }), '')
})

test('a reply streams as usual; one that opens with "{" and is a real reply is shown whole at the end', async () => {
  const say = (texts: string[]) => engine((r) => {
    for (const t of texts) r.onEvent({ type: 'text', text: t })
    return { text: texts.join(''), sessionId: null }
  })
  const fit = new LocalContextFit({ window: async () => 131_072, startup: async () => ({ ...ISSUE, mcpServers: [] }) })
  for (const texts of [['', 'Hello', ' there'], ['{"a": 1}', ' is JSON']]) {
    const shown: string[] = []
    const r = await new LocalTurns({ withTools: say(texts), chatOnly: engine(), usesTools: async () => true, fit }).run(req({ onEvent: (e) => e.type === 'text' && shown.push(e.text) }))
    assert.deepEqual(shown, texts)
    assert.equal(r.error, undefined)
  }
})

test('a server that counts more than estimated even lean: the next turn is refused before sending, sized by its count', async () => {
  const raw = '{"error":{"message":"request (40000 tokens) exceeds the available context size (32768 tokens)"}}'
  const agent = engine(() => ({ text: raw, sessionId: null }))
  const fit = new LocalContextFit({ window: async () => 32_768, startup: async () => ({ ...ISSUE, mcpServers: [] }) })
  const turns = new LocalTurns({ withTools: agent, chatOnly: engine(), usesTools: async () => true, fit })
  assert.match((await turns.run(req())).error!, /the request was 40,000 tokens/)
  assert.ok(agent.calls[0]!.lean) // sent lean: the estimate said it fit
  const r = await turns.run(req())
  assert.equal(agent.calls.length, 1) // not sent again
  assert.match(r.error!, /can't start this turn as an agent: its context holds 32,768 tokens and the agent's start-up text alone is about 40k/)
})

test("Ollama's window: the loaded model's, else its num_ctx, else what it was trained for up to 32k", async () => {
  const answers: Record<string, unknown> = {}
  const f = (async (url: string) => {
    const path = new URL(url).pathname
    return path in answers ? new Response(JSON.stringify(answers[path])) : new Response('no', { status: 500 })
  }) as typeof fetch
  const o = new OllamaHttp(f)
  assert.equal(await o.contextWindow('http://m:11434', 'llama3.2:1b'), null)
  answers['/api/ps'] = { models: [] }
  answers['/api/show'] = { capabilities: ['completion', 'tools'], parameters: '', model_info: { 'llama.context_length': 131072 } }
  assert.equal(await o.contextWindow('http://m:11434', 'llama3.2:1b'), UNLOADED_CONTEXT)
  answers['/api/show'] = { parameters: 'stop "<|eot_id|>"\nnum_ctx                        8192', model_info: { 'llama.context_length': 131072 } }
  assert.equal(await o.contextWindow('http://m:11434/', 'llama3.2:1b'), 8192)
  answers['/api/ps'] = { models: [{ name: 'llama3.2:1b', context_length: 4096 }] }
  assert.equal(await o.contextWindow('http://m:11434', 'llama3.2:1b'), 4096)
})

test("a lean Codex start turns off the catalog, MCP servers and extras, and Plan keeps its note", () => {
  const local = { url: 'http://m:11434', tag: 'llama3.2:1b', machine: 'Mac' }
  const lean = codexConfig({ model: 'llama3.2-1b', effort: 'low', mode: 'auto', lean: { mcpServers: ['github'] } }, local)
  assert.equal(lean['skills.include_instructions'], false)
  assert.equal(lean.include_permissions_instructions, false)
  assert.equal(lean.include_collaboration_mode_instructions, false)
  assert.equal(lean.web_search, 'disabled')
  assert.deepEqual(lean.features, { multi_agent: false, multi_agent_v2: false, goals: false })
  assert.equal(lean['mcp_servers.github.enabled'], false)
  assert.equal(lean.model, 'llama3.2:1b')
  assert.equal(codexConfig({ model: 'x', effort: 'low', mode: 'plan', lean: { mcpServers: [] } }, local).include_collaboration_mode_instructions, undefined)
  const full = codexConfig({ model: 'llama3.2-1b', effort: 'low', mode: 'auto' }, local)
  assert.equal(full['skills.include_instructions'], undefined)
  // Codex's own models never get it.
  assert.equal(codexConfig({ model: 'gpt-6', effort: 'low', lean: { mcpServers: ['github'] } }, null)['mcp_servers.github.enabled'], undefined)
})

test("Codex's start-up is measured from its config, skills, AGENTS.md files and the conversation", async () => {
  const dir = tempDir('limeade-test-i25-codex-')
  try {
    const codexHome = join(dir, '.codex')
    const project = join(dir, 'proj', 'sub')
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(join(dir, 'proj', '.git'), { recursive: true })
    mkdirSync(project, { recursive: true })
    writeFileSync(join(codexHome, 'AGENTS.md'), 'g'.repeat(1000))
    writeFileSync(join(dir, 'proj', 'AGENTS.md'), 'p'.repeat(300))
    writeFileSync(join(project, 'AGENTS.md'), 's'.repeat(200))
    writeFileSync(join(codexHome, 'config.toml'), 'model = "x"\n[mcp_servers.github]\ncommand = "gh"\n[mcp_servers."my docs"]\nurl = "http://x"\n[mcp_servers.github.env]\nA = "1"\n')
    const ctx = new CodexContext({ codexHome, cwd: dir, skills: async () => [{ name: 'a', description: 'd'.repeat(20) }] })
    const s = await ctx.startup(req({ cwd: project, appendSystemPrompt: 'n'.repeat(50), history: [{ id: '1', role: 'user', text: 'hello', at: '' }] as any }))
    assert.deepEqual(s.mcpServers, ['github', 'my docs'])
    assert.equal(s.full.instructions, 1000 + 300 + 200 + 50)
    assert.equal(s.lean.instructions, s.full.instructions)
    assert.equal(s.full.history, 5 + 2)
    assert.equal(s.full.skills, 2000 + 1 + 20 + 80)
    assert.equal(s.lean.skills, 0)
    assert.ok(s.lean.tools < s.full.tools && s.lean.base < s.full.base)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Assistant hands off at three quarters of its window, and never on an unknown window', () => {
  assert.equal(nearlyFull(74_999, 100_000), false)
  assert.equal(nearlyFull(75_000, 100_000), true)
  assert.equal(nearlyFull(5, 0), false)
})

test("a local model's fresh agent session gets the recent messages in its prompt; a plain chat gets them as history", async () => {
  const agent = engine()
  const chat = engine()
  const turns = new LocalTurns({ withTools: agent, chatOnly: chat, usesTools: async (m) => m !== 'tiny-1b' })
  await turns.run(req({ prompt: 'what did you say?', recap: '(recent)\n\n' }))
  assert.equal(agent.calls[0]!.prompt, '(recent)\n\nwhat did you say?')
  await turns.run(req({ model: 'tiny-1b', prompt: 'what did you say?', recap: '(recent)\n\n' }))
  assert.equal(chat.calls[0]!.prompt, 'what did you say?')
})
