// The dispatcher A/B on speed (docs/designs/dispatcher.md): a short script of his kinds of asks, sent to a throwaway
// Limeade (never his chat) in router or dispatch mode, timing each message to the first words of the worker that
// does it (to the answer, for a quick question). One hub per run; the Assistant and router on the same model.
// usage: node evals/dispatch-timing.ts --out <file.json> [--models haiku,sonnet,opus] [--modes router,dispatch] [--runs 2]

import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { EvalHub } from '../src/adapters/eval-hub.ts'
import { readTokenFile } from '../src/domain/claude-health.ts'
import { modelId } from '../src/domain/evals.ts'

const APP = new URL('..', import.meta.url).pathname
const args = process.argv.slice(2)
const flag = (k: string, d = '') => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1]! : d }
const token = readTokenFile(readFileSync(join(process.env.LIMEADE_CONFIG || join(homedir(), '.config/limeade'), 'claude-token.env'), 'utf8'))?.token
if (!token) throw new Error('no Claude token')

/** His kinds of asks: what each should start (workers: how many new or existing ones speak; answer: a reply here). */
export const SCRIPT: { say: string; workers: number; answer?: boolean; files?: [string, RegExp][] }[] = [
  { say: 'Write the word hello into {work}/hello.txt', workers: 1, files: [['hello.txt', /hello/i]] },
  { say: 'Make a file {work}/colors.txt listing three colors, and also write a two-line poem about snow into {work}/snow.md', workers: 2, files: [['colors.txt', /\w/], ['snow.md', /\w/]] },
  { say: "What's 17% of 2,340?", workers: 0, answer: true },
  { say: 'Can you have someone write a haiku about rain into {work}/rain.md?', workers: 1, files: [['rain.md', /\w/]] },
  { say: 'In hello.txt, add the word world on a second line', workers: 1, files: [['hello.txt', /hello[\s\S]*\n\s*world/i]] },
]

interface Ev { at: number; type: string; chatId: string; text?: string; role?: string; source?: string; id?: string }

/** The hub's live stream, every event with when it came. */
async function listen(hub: EvalHub, evs: Ev[], stop: AbortSignal) {
  const { port, key } = hub as unknown as { port: number; key: string }
  const r = await fetch(`http://127.0.0.1:${port}/stream`, { headers: { authorization: `Bearer ${key}` }, signal: stop })
  const reader = r.body!.getReader()
  let buf = ''
  const dec = new TextDecoder()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const type = /^event: (.*)$/m.exec(block)?.[1] ?? ''
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (!data || !['delta', 'message'].includes(type)) continue
        const d = JSON.parse(data)
        evs.push({ at: Date.now(), type, chatId: d.chatId, ...(d.message ? { text: d.message.text, role: d.message.role, source: d.message.source, id: d.message.id } : { text: d.text }) })
      }
    }
  } catch {}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function run(model: string, mode: string, n: number) {
  process.env.ROUTER_ASSISTANT = mode === 'dispatch' ? 'dispatch' : '1'
  process.env.ROUTER_MODEL = model
  const hub = new EvalHub({ appDir: APP, assistant: readFileSync(join(APP, 'defaults', 'assistant.md'), 'utf8'), claudeToken: token!, path: process.env.PATH ?? '' })
  const evs: Ev[] = []
  const stop = new AbortController()
  const rows: object[] = []
  try {
    await hub.start()
    await hub.api('PATCH', '/chats/assistant', { model: modelId(model) })
    void listen(hub, evs, stop.signal)
    await sleep(500)
    for (const [k, step] of SCRIPT.entries()) {
      const text = step.say.replaceAll('{work}', hub.work)
      const t0 = Date.now()
      const from = evs.length
      await hub.api('POST', '/chats/assistant/messages', { text })
      // Wait for: each expected worker's first words (first delta in a worker chat since he sent it), or the answer.
      const firsts = new Map<string, number>()
      let answered: number | null = null
      let doneAt: number | null = null
      const filesDone = () => (step.files ?? []).every(([f, re]) => re.test(hub.readWorkFile(f) ?? ''))
      const until = t0 + 120_000
      while (Date.now() < until) {
        if (!step.answer && doneAt === null && filesDone()) doneAt = Date.now()
        // A worker counts once his words (or its brief) reached it after he sent this: its first words after that.
        const fed = new Set<string>()
        for (const e of evs.slice(from)) {
          if (e.chatId !== 'assistant' && e.type === 'message' && e.role === 'user') fed.add(e.chatId)
          if (e.chatId !== 'assistant' && e.type === 'delta' && fed.has(e.chatId) && !firsts.has(e.chatId)) firsts.set(e.chatId, e.at)
          if (e.chatId === 'assistant' && e.type === 'message' && e.role === 'assistant' && !/^Started a job|^→ |^\[/.test(e.text ?? '') && answered === null && step.answer) answered = e.at
        }
        if (step.answer ? answered !== null : firsts.size >= step.workers || (doneAt !== null && Date.now() - doneAt > 15_000)) break
        await sleep(200)
      }
      // Then until the work is there (each file with what it should hold), polled from the moment he sent it.
      if (step.answer) doneAt = answered
      while (!step.answer && doneAt === null && Date.now() < t0 + 240_000) {
        if (filesDone()) doneAt = Date.now()
        else await sleep(250)
      }
      const secs = [...firsts.values()].map((t) => (t - t0) / 1000).sort((a, b) => a - b)
      rows.push({ model, mode, run: n, step: k, say: step.say, want: step.workers, workers: firsts.size, first: step.answer ? (answered ? (answered - t0) / 1000 : null) : secs[0] ?? null, last: step.answer ? null : secs.at(-1) ?? null, done: doneAt ? (doneAt - t0) / 1000 : null, timedOut: step.answer ? answered === null : firsts.size < step.workers })
      process.stderr.write(`${model} ${mode} #${n} step ${k}: ${JSON.stringify(rows.at(-1))}\n`)
      // Let the turn it started finish before the next message, as he would read the reply first.
      const quietUntil = Date.now() + 90_000
      while (Date.now() < quietUntil) {
        const ids = ['assistant', ...new Set(evs.map((e) => e.chatId))]
        const busy = await Promise.all(ids.map((id) => hub.chat(id).then((c) => c.busy).catch(() => false)))
        if (!busy.some(Boolean)) break
        await sleep(1000)
      }
    }
  } finally {
    stop.abort()
    await hub.stop()
  }
  return rows
}

const out: object[] = []
for (let n = 1; n <= Number(flag('runs', '2')); n++)
  for (const model of flag('models', 'haiku,sonnet,opus').split(','))
    for (const mode of flag('modes', 'router,dispatch').split(',')) {
      try { out.push(...(await run(model, mode, n))) } catch (err) { process.stderr.write(`${model} ${mode} #${n} failed: ${(err as Error).message}\n`) }
      writeFileSync(flag('out'), JSON.stringify(out, null, 1))
    }
