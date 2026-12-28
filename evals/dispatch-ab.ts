// The dispatcher A/B on routing (docs/designs/dispatcher.md): today's router against the dispatcher, on a labelled
// set of his real messages, each with the jobs open when he sent it. One routing decision per message per model;
// no hub, no workers. Scores destination and split accuracy and the routing call's seconds.
// usage: node evals/dispatch-ab.ts --truth <truth.json> --out <results.json> [--models haiku,sonnet,opus] [--modes router,dispatch] [--only id,id] [--jobs 6]
// truth.json: [{ id, kind, text, chat: [{role, source, text}], jobs: RouterJob[], parts: ["A|J3", "N"] }]
//   A = the Assistant, N = a new worker, Q = answered at once, Jk = job k of that message's jobs; "|" = either is right.

import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ClaudeCli } from '../src/adapters/claude-cli.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import type { ChatState } from '../src/app/conversations.ts'
import { readTokenFile } from '../src/domain/claude-health.ts'
import { assistantAskedLast, assistantTalkingLast, type RouteDecision, type RouterJob } from '../src/domain/router.ts'
import type { Message } from '../src/domain/chat.ts'

interface Case { id: string; kind: string; text: string; chat: { role: string; source?: string; text: string }[]; jobs: RouterJob[]; parts: string[] }
interface Row { id: string; kind: string; model: string; mode: string; got: string[]; reasons: string[]; ms: number; calls: number; want: string[] }

const args = process.argv.slice(2)
const flag = (k: string, d = '') => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1]! : d }
const truth = JSON.parse(readFileSync(flag('truth'), 'utf8')) as Case[]
const only = flag('only') ? new Set(flag('only').split(',')) : null
const models = flag('models', 'haiku,sonnet,opus').split(',')
const modes = flag('modes', 'router,dispatch').split(',')
const roles = ['advisor', 'analyst', 'apologist', 'author', 'designer', 'developer', 'general', 'illustrator', 'promoter', 'scout', 'security', 'strategist', 'writer']
const token = readTokenFile(readFileSync(join(process.env.LIMEADE_CONFIG || join(homedir(), '.config/limeade'), 'claude-token.env'), 'utf8'))?.token
if (!token) throw new Error('no Claude token')
// Claude Code's one-shot, as the hub's router model runs it; its own HOME so nothing of the user's loads.
const claude = new ClaudeCli({ bin: process.env.CLAUDE_BIN || 'claude', cwd: '/tmp', turnsDir: '/tmp', turnTimeoutMs: 120_000, env: { CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } })

/** One decision for one message: the parts' destinations as A / N / Q / S (status) / Jk. */
async function decide(c: Case, model: string, mode: string): Promise<Row> {
  let calls = 0
  const chats = c.jobs.map((j) => ({ id: j.chatId, title: j.title, worker: { slug: j.chatId }, messages: [{ id: 'r', at: '', role: 'assistant', source: 'chat', text: j.lastReply }] })) as unknown as ChatState[]
  const msgs = [...c.chat.map((m, i) => ({ id: `m${i}`, at: '', role: m.role, source: m.source ?? 'chat', text: m.text })), { id: 'me', at: '', role: 'user', source: 'chat', text: c.text }] as Message[]
  const router = new AssistantRouter({
    workerChats: () => chats,
    sendTo: async () => {},
    startWorker: async () => ({ slug: 'x' }),
    say: async () => {},
    toAssistant: async () => {},
    assistantAsked: (text) => assistantAskedLast(msgs, text),
    assistantTalking: (text) => assistantTalkingLast(msgs, text, 0),
    assistantLast: () => c.chat.filter((m) => m.role === 'assistant' && m.source !== 'system').at(-1)?.text ?? '',
    classify: async (system, prompt) => { calls++; return claude.complete({ model, effort: 'low', system, prompt }) },
    dispatch: () => mode === 'dispatch',
    roles: async () => roles,
    folder: () => '/tmp',
    logFile: null,
  })
  const name = (d: RouteDecision) => {
    const r = d.route
    if (r.kind === 'job' || r.kind === 'move') return `J${c.jobs.findIndex((j) => j.chatId === r.chatId) + 1}`
    return { new: 'N', answer: 'Q', assistant: 'A', status: 'S' }[r.kind] ?? r.kind
  }
  const t0 = Date.now()
  const plan = await router.plan(c.text, c.jobs)
  return { id: c.id, kind: c.kind, model, mode, got: plan.map((p) => name(p.d)), reasons: plan.map((p) => p.d.reason), ms: Date.now() - t0, calls, want: c.parts }
}

async function pool<T>(items: T[], n: number, f: (t: T) => Promise<void>) {
  const q = [...items]
  await Promise.all(Array.from({ length: n }, async () => { while (q.length) await f(q.shift()!) }))
}

const rows: Row[] = []
const todo = models.flatMap((model) => modes.flatMap((mode) => truth.filter((c) => !only || only.has(c.id)).map((c) => ({ c, model, mode }))))
let done = 0
await pool(todo, Number(flag('jobs', '6')), async ({ c, model, mode }) => {
  for (let tries = 0; ; tries++) {
    try {
      rows.push(await decide(c, model, mode))
      break
    } catch (err) {
      if (tries >= 2) { rows.push({ id: c.id, kind: c.kind, model, mode, got: ['ERR'], reasons: [String((err as Error).message).slice(0, 120)], ms: 0, calls: 0, want: c.parts }); break }
    }
  }
  if (++done % 25 === 0) process.stderr.write(`${done}/${todo.length}\n`)
})
writeFileSync(flag('out'), JSON.stringify(rows, null, 1))
process.stderr.write(`wrote ${rows.length} rows\n`)
