// Made-up Insights traces for building and testing the UI (DESIGN-insights.md §9): the last 7 days before
// `now`, deterministic. Never load this into a live Limeade; use test/fixtures/load-insights.ts on a
// throwaway state folder.

import type { SpanInput, SpanKind, SpanOp, ToolCategory, TraceInput, TraceLink } from '../../src/domain/traces.ts'

export interface InsightsFixture {
  traces: TraceInput[]
  spans: SpanInput[]
  links: TraceLink[]
}

const MIN = 60_000
const SEC = 1000

/** A small seeded random (mulberry32), so every run builds the same fixture. */
function seeded(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! }
}

const ASSISTANT = { engine: 'claude', model: 'claude-opus-5-5', effort: 'medium', window: 1_000_000 }

interface JobPlan {
  title: string
  asked: string
  role: string
  engine: string
  model: string
  project: string
  window: number
  minutes: number
  outcome: 'done' | 'failed' | null
  skills: string[]
  /** Waits on you, in minutes. */
  waits: number[]
  /** The engine reports only tools and context (no per-call tokens). */
  noLlm?: boolean
  failedTool?: boolean
}

const JOBS: JobPlan[] = [
  { title: 'Bakery app · order history', asked: 'Show past orders on the account page', role: 'developer', engine: 'claude', model: 'claude-opus-5-5', project: 'bakery-app', window: 1_000_000, minutes: 22, outcome: 'done', skills: ['frontend-design'], waits: [] },
  { title: 'Bakery app · dark theme', asked: 'Add a dark theme, chosen in settings', role: 'developer', engine: 'claude', model: 'claude-sonnet-5', project: 'bakery-app', window: 1_000_000, minutes: 38, outcome: 'done', skills: ['frontend-design'], waits: [9, 15] },
  { title: 'Garden notes · import CSV', asked: 'Import plantings from a spreadsheet', role: 'developer', engine: 'codex', model: 'gpt-5.5-codex', project: 'garden-notes', window: 272_000, minutes: 14, outcome: 'done', skills: [], waits: [] },
  { title: 'Garden notes · flaky test', asked: 'The watering reminder test fails sometimes', role: 'developer', engine: 'codex', model: 'gpt-5.5-codex', project: 'garden-notes', window: 272_000, minutes: 11, outcome: 'failed', skills: [], waits: [], failedTool: true },
  { title: 'Newsletter · March issue', asked: 'Draft the March newsletter from the notes folder', role: 'writer', engine: 'claude', model: 'claude-sonnet-5', project: 'newsletter', window: 1_000_000, minutes: 9, outcome: 'done', skills: ['humanizer'], waits: [] },
  { title: 'Newsletter · launch post', asked: 'Write a short launch post for the bakery app', role: 'writer', engine: 'acp:gemini', model: 'gemini-3-pro', project: 'newsletter', window: 1_000_000, minutes: 7, outcome: 'done', skills: [], waits: [], noLlm: true },
  { title: 'Compare map libraries', asked: 'Which map library fits the garden app?', role: 'researcher', engine: 'claude', model: 'claude-opus-5-5', project: 'garden-notes', window: 1_000_000, minutes: 16, outcome: 'done', skills: ['deep-research'], waits: [] },
  { title: 'Price check for flour', asked: 'Find three cheaper flour suppliers', role: 'researcher', engine: 'acp:gemini', model: 'gemini-3-flash', project: 'bakery-app', window: 1_000_000, minutes: 6, outcome: 'done', skills: [], waits: [], noLlm: true },
  { title: 'Clean up the downloads folder', asked: 'Sort old downloads into folders', role: 'general', engine: 'claude', model: 'claude-haiku-5', project: 'home', window: 200_000, minutes: 4, outcome: 'done', skills: [], waits: [] },
  { title: 'Backup check', asked: 'Check last night\'s backup finished', role: 'general', engine: 'codex', model: 'gpt-5.5-mini', project: 'home', window: 272_000, minutes: 3, outcome: 'done', skills: ['limeade-monitors'], waits: [2] },
  { title: 'Bakery app · checkout bug', asked: 'Checkout button does nothing on small phones', role: 'developer', engine: 'claude', model: 'claude-opus-5-5', project: 'bakery-app', window: 1_000_000, minutes: 27, outcome: 'done', skills: ['frontend-design', 'run'], waits: [] },
  { title: 'Garden notes · photo upload', asked: 'Let me attach a photo to a planting', role: 'developer', engine: 'claude', model: 'claude-opus-5-5', project: 'garden-notes', window: 1_000_000, minutes: 12, outcome: null, skills: [], waits: [] },
]

const TOOLS: { name: string; tool: string; category: ToolCategory; detail: string; secs: [number, number] }[] = [
  { name: 'Read code', tool: 'Read', category: 'read', detail: 'src/app/orders.ts', secs: [1, 4] },
  { name: 'Search', tool: 'Grep', category: 'search', detail: 'grep -rn "order" src', secs: [1, 3] },
  { name: 'Edit', tool: 'Edit', category: 'edit', detail: 'src/app/orders.ts', secs: [1, 2] },
  { name: 'npm check', tool: 'Bash', category: 'test', detail: 'npm run check 2>&1 | tail -30', secs: [40, 95] },
  { name: 'Scratch server', tool: 'Bash', category: 'server', detail: 'PORT=8899 node src/main.ts', secs: [30, 170] },
  { name: 'Screenshot', tool: 'Bash', category: 'screenshot', detail: 'node shot.mjs --width 412', secs: [15, 40] },
  { name: 'Web search', tool: 'WebSearch', category: 'web', detail: 'map library comparison', secs: [3, 9] },
  { name: 'Merge, push', tool: 'Bash', category: 'publish', detail: 'git merge --ff-only feat/x', secs: [5, 20] },
]

export function insightsFixture(now: number): InsightsFixture {
  const r = seeded(20261204)
  const traces: TraceInput[] = []
  const spans: SpanInput[] = []
  const links: TraceLink[] = []
  const span = (traceId: string, spanId: string, parentId: string | null, kind: SpanKind, op: SpanOp, name: string, start: number, end: number | null, extra: Partial<SpanInput> = {}) =>
    spans.push({ traceId, spanId, parentId, kind, op, name, start, end, status: end == null ? 'unset' : 'ok', ...extra })

  /** An Assistant turn; returns its trace id and the span id of its "fleet start" when it spawned. */
  const assistantTurn = (n: number, start: number, o: { spawns?: boolean; startedBy?: 'user' | 'worker' | 'monitor'; skill?: string } = {}) => {
    const traceId = `turn:assistant:m${n}`
    const calls = o.spawns ? r.int(3, 4) : r.int(1, 4)
    let t = start
    const context = 150_000 + n * 600 + r.int(0, 8000)
    span(traceId, 'turn', null, 'CHAIN', 'turn', 'Assistant turn', start, null, { ...ASSISTANT, attrs: { startedBy: o.startedBy ?? 'user' }, ref: { kind: 'message', chat: 'assistant', id: `m${n}` } })
    let fleetStart: string | null = null
    for (let i = 0; i < calls; i++) {
      const ms = (o.spawns && i === 1 ? r.int(13, 38) : r.int(2, 9)) * SEC
      span(traceId, `llm${i}`, 'turn', 'LLM', 'llm', o.spawns && i === 1 ? 'Write the brief' : i === 0 ? 'Think' : 'Reply', t, t + ms, {
        ...ASSISTANT, tokensIn: context + i * 900, tokensCached: context - 2000, tokensOut: r.int(120, o.spawns && i === 1 ? 5300 : 900),
        tokensThinking: r.int(0, 400), ttftMs: r.int(900, 7000), contextUsed: context + i * 900, contextWindow: ASSISTANT.window,
        ref: { kind: 'message', chat: 'assistant', id: `m${n}r` },
      })
      t += ms
      if (o.skill && i === 0) {
        span(traceId, 'skill', 'turn', 'TOOL', 'skill', o.skill, t, t + 300, { tool: 'Skill', skill: o.skill })
        t += 300
      }
      if (o.spawns && i === 1) {
        fleetStart = 'fleet'
        const ms2 = r.int(200, 4400)
        span(traceId, 'fleet', 'turn', 'TOOL', 'tool', 'fleet start', t, t + ms2, { tool: 'Bash', category: 'delegate', detail: 'fleet start developer "…" ~/dev/… brief.md', exitCode: 0 })
        t += ms2
      } else if (i < calls - 1 && r.next() < 0.5) {
        const ms2 = r.int(300, 3000)
        span(traceId, `tool${i}`, 'turn', 'TOOL', 'tool', 'Read notes', t, t + ms2, { tool: 'Read', category: 'read', detail: 'notes/today.md', exitCode: 0 })
        t += ms2
      }
    }
    spans.find((s) => s.traceId === traceId && s.spanId === 'turn')!.end = t
    spans.find((s) => s.traceId === traceId && s.spanId === 'turn')!.status = 'ok'
    traces.push({ traceId, kind: 'turn', title: `Message ${n}`, ...ASSISTANT, chat: 'assistant', startedBy: o.startedBy ?? 'user', start, end: t, status: 'ok', ref: { kind: 'message', chat: 'assistant', id: `m${n}` } })
    return { traceId, fleetStart, end: t }
  }

  let msg = 1
  const firstDay = now - 7 * 24 * 60 * MIN
  // Plain Assistant turns spread over the week (some started by monitors).
  for (let i = 0; i < 56; i++) {
    const start = firstDay + Math.floor((i / 56) * 6.8 * 24 * 60) * MIN + r.int(0, 50) * MIN
    assistantTurn(msg++, start, { startedBy: i % 9 === 4 ? 'monitor' : 'user', skill: i % 7 === 3 ? 'limeade-monitors' : undefined })
  }

  JOBS.forEach((j, idx) => {
    const running = j.outcome === null
    const jobStart = running ? now - (j.minutes + 2) * MIN : firstDay + Math.floor(((idx + 0.5) / JOBS.length) * 6.6 * 24 * 60) * MIN
    const spawner = assistantTurn(msg++, jobStart, { spawns: true })
    const traceId = `job:w${idx + 1}`
    const job = { role: j.role, engine: j.engine, model: j.model }
    const briefRef = { kind: 'file' as const, path: `~/briefs/w${idx + 1}.md` }
    span(traceId, 'job', null, 'AGENT', 'job', j.title, jobStart, null, { ...job, ref: briefRef })
    // Spawn: the Assistant writing the brief, fleet start, the engine starting, its first words.
    const sp = spans.filter((s) => s.traceId === spawner.traceId)
    const brief = sp.find((s) => s.name === 'Write the brief')!
    const fleet = sp.find((s) => s.spanId === 'fleet')!
    const engineUp = fleet.end! + r.int(500, 1800)
    const firstWords = engineUp + r.int(700, 2500)
    span(traceId, 'spawn', 'job', 'AGENT', 'spawn', 'Spawn', jobStart, firstWords)
    span(traceId, 'brief', 'spawn', 'LLM', 'llm', 'Brief', brief.start!, brief.end!, { role: 'assistant', engine: ASSISTANT.engine, model: ASSISTANT.model, tokensOut: brief.tokensOut })
    span(traceId, 'fleet', 'spawn', 'TOOL', 'tool', 'fleet start', fleet.start!, fleet.end!, { tool: 'Bash', category: 'delegate' })
    span(traceId, 'engine', 'spawn', 'CHAIN', 'step', 'Engine up', fleet.end!, engineUp)
    span(traceId, 'first', 'spawn', 'CHAIN', 'step', 'First words', engineUp, firstWords)
    links.push({ from: { traceId: spawner.traceId, spanId: 'fleet' }, to: { traceId, spanId: 'spawn' }, kind: 'spawned' })

    // The work: one turn of model calls and tools, with waits on you between.
    const end = running ? null : firstWords + j.minutes * MIN
    const until = end ?? now - 20 * SEC
    let t = firstWords
    span(traceId, 'turn1', 'job', 'CHAIN', 'turn', 'Worker turn 1', t, null, { ...job, effort: 'medium', attrs: { startedBy: 'assistant' }, ref: { kind: 'file', path: briefRef.path } })
    let context = 40_000 + r.int(0, 20_000)
    let k = 0
    const waits = [...j.waits]
    const skills = [...j.skills]
    const toolPool = j.role === 'developer' ? TOOLS : TOOLS.filter((x) => ['read', 'search', 'edit', 'web'].includes(x.category))
    while (t < until - 20 * SEC) {
      k++
      if (skills.length && k % 3 === 1) {
        const s = skills.shift()!
        span(traceId, `skill${k}`, 'turn1', 'TOOL', 'skill', s, t, t + 400, { tool: 'Skill', skill: s })
        t += 400
      }
      const llmMs = Math.min(r.int(3, 14) * SEC, until - t)
      context = Math.min(j.window * 0.9, context + r.int(800, 4000))
      if (!j.noLlm) {
        span(traceId, `llm${k}`, 'turn1', 'LLM', 'llm', k === 1 ? 'Read the brief' : 'Model call', t, t + llmMs, {
          ...job, tokensIn: Math.round(context), tokensCached: Math.round(context * 0.92), tokensOut: r.int(80, 1500), tokensThinking: r.int(0, 600),
          ttftMs: r.int(700, 4000), contextUsed: Math.round(context), contextWindow: j.window,
        })
      }
      t += llmMs
      if (t >= until - 5 * SEC) break
      const tool = r.pick(toolPool)
      const toolMs = Math.min(r.int(tool.secs[0], tool.secs[1]) * SEC, until - t)
      const fail = j.failedTool && tool.category === 'test'
      span(traceId, `tool${k}`, 'turn1', 'TOOL', 'tool', tool.name, t, t + toolMs, {
        tool: tool.tool, category: tool.category, detail: tool.detail, exitCode: fail ? 1 : 0, status: fail ? 'error' : 'ok',
        ...(j.noLlm ? { contextUsed: Math.round(context), contextWindow: j.window } : {}),
      })
      t += toolMs
      if (waits.length && t > firstWords + ((j.waits.length - waits.length + 1) / (j.waits.length + 1)) * j.minutes * MIN) {
        const w = waits.shift()! * MIN
        span(traceId, `wait${k}`, 'job', 'CHAIN', 'wait', 'Waiting on you', t, t + w, { waitingOn: 'you' })
        t += w
      }
    }
    const turn = spans.find((s) => s.traceId === traceId && s.spanId === 'turn1')!
    if (!running) {
      turn.end = end
      turn.status = j.outcome === 'failed' ? 'error' : 'ok'
      span(traceId, 'handoff', 'job', 'AGENT', 'handoff', `Handoff: ${j.outcome}`, end!, end! + r.int(2, 9) * SEC, { report: j.outcome!, ref: { kind: 'report', worker: traceId.slice(4), index: 0 } })
      const caused = assistantTurn(msg++, end! + 10 * SEC, { startedBy: 'worker' })
      links.push({ from: { traceId, spanId: 'handoff' }, to: { traceId: caused.traceId, spanId: 'turn' }, kind: 'caused' })
      const root = spans.find((s) => s.traceId === traceId && s.spanId === 'job')!
      root.end = end! + 9 * SEC
      root.status = j.outcome === 'failed' ? 'error' : 'ok'
    }
    traces.push({
      traceId, kind: 'job', title: j.title, ...job, project: j.project, chat: `worker-w${idx + 1}`, worker: `w${idx + 1}`, startedBy: 'user',
      start: jobStart, end: running ? null : end! + 9 * SEC, status: running ? 'unset' : j.outcome === 'failed' ? 'error' : 'ok',
      outcome: j.outcome, ref: briefRef,
    })
  })
  return { traces, spans, links }
}

/** What each fixture job asked, for UIs that show "Asked:" without resolving refs. */
export const FIXTURE_ASKED: Record<string, string> = Object.fromEntries(JOBS.map((j, i) => [`job:w${i + 1}`, j.asked]))
