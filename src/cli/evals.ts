// `limeade evals`: Limeade's orchestration evals (docs/designs/orchestration-evals.md). Runs the task set in
// evals/tasks on throwaway hubs, with the Assistant and its workers or as one plain chat, across models and
// Assistant instructions, one run at a time; each run's row goes to Insights (the Evals board).
// $LIMEADE_HUB (default http://127.0.0.1:8797); key and Claude's long-lived token in $LIMEADE_CONFIG.
// Exit codes: 0 ok (even when runs fail their checks), 1 something went wrong, 2 bad usage, 3 stopped by a rate limit.

import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { EvalHub } from '../adapters/eval-hub.ts'
import { JudgeVerdictFile, judgeVerdictPath } from '../adapters/judge-verdicts.ts'
import { InfinitaryRun, OpenWorkerRun, OpenWorkerTeamRun } from '../adapters/eval-rivals.ts'
import { readTokenFile } from '../domain/claude-health.ts'
import {
  cells, comboLabel, INSTRUCTIONS, JUDGE_MODEL, MAX_RUNS_DEFAULT, MODES, parseTask, TIERS,
  type EvalMode, type EvalRow, type EvalTask, type Instructions, type Tier,
} from '../domain/evals.ts'
import { EvalRunner } from '../app/evals.ts'
import { noWorse } from '../domain/routing-misses.ts'

const USAGE = `limeade evals: the same tasks, scored by code, across models, with and without the Assistant
  limeade evals tasks [--json]                       the task set (evals/tasks), easy to hard
  limeade evals run [--tasks a,b | --tier easy,medium] [--models haiku,opus] [--modes assistant,solo]
                    [--instructions default,mine] [--repeats 1] [--max-runs 40] [--cap-min n] [--quiet-secs 6] [--ollama <url>] [--judge opus] [--dry-run]
      Runs one at a time, each on a throwaway Limeade (its own HOME, config, state and fleet folder).
      Defaults: every task, haiku, both modes, default instructions, once each. --repeats runs every cell
      that many times, round by round. --cap-min lowers every run's time cap. --judge is the Claude model for judged checks (default opus). A rate limit stops the suite (exit 3).
      Takes minutes per run: start it from a worker, not inside an Assistant turn.
  limeade evals results [--suite <id>] [--json]      runs so far (newest suite when none is given)
  limeade evals routing [--cases a,b] [--notes-file f] [--against before.json] [--json]
                                                     replays every routing case (one per routing miss, kept private
      in the hub's state) through the live routing in seconds, no throwaway hub: pass/fail per case. Exit 1 if any fails.
      --notes-file tries those routing notes instead of the saved ones (nothing is saved). --against a
      saved --json result: exit 0 only if every case that passed there still passes and no fewer pass.
      A routing case also runs like a task: \`limeade evals run --tasks routing-…\` (never part of a run by default).
Modes: assistant = the Assistant and its workers; solo = one plain chat with the same messages, no Assistant;
  openworker, infinitary = another harness given the same messages in a throwaway folder, held to the outcome
  checks only (files, commands, questions, replies; not tool calls, workers or proof). Their own setup:
    --openworker <command> (default openworker) --openworker-model <provider:model>, e.g. openai:claude-{model}-5-5
    --infinitary <checkout with node_modules> [--infinitary-model anthropic-claude/<id>]
  openworker-team = OpenWorker's team mode (Claude Code Lead + workers) in its TUI, messages typed on the clock:
    --openworker-bots <workerbots dist/main.js> [--meridian http://127.0.0.1:3456/v1] [--meridian-home <its HOME>]
  {model} in a harness's model is the --models name (sonnet). Default --modes: assistant,solo.
  router = an eval-only router in front of plain chats: each message goes to the chat already doing that job,
    a new chat, or a status answer from the records; held to the outcome checks. [--router-model haiku] classifies.
Assistant mode runs the router Assistant (the default; ROUTER_MODEL picks its model), held to outcome checks;
  ROUTER_ASSISTANT=0 on the runner measures the old Assistant, every message a turn, on all its checks.
Instructions: default = Limeade's defaults/assistant.md; mine = your ~/.claude/agents/assistant.md.
Results: Insights › Evals board, or \`limeade insights query '{"from":"evals","measures":["avg:pass"],"by":"combo"}'\`.`

const env = process.env
const APP = new URL('../..', import.meta.url).pathname
const say = (line = '') => process.stdout.write(`${line}\n`)

function fail(msg: string, code = 1): never {
  process.stderr.write(`limeade evals: ${msg}\n`)
  process.exit(code)
}

function parseArgs(args: string[]): { words: string[]; flags: Record<string, string> } {
  const words: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) words.push(a)
    else if (a === '--json' || a === '--dry-run') flags[a.slice(2)] = '1'
    else {
      const v = args[i + 1]
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`, 2)
      flags[a.slice(2)] = v
      i++
    }
  }
  return { words, flags }
}

const listFlag = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])

function loadTasks(): EvalTask[] {
  const dir = join(APP, 'evals', 'tasks')
  const order = (t: EvalTask) => TIERS.indexOf(t.tier)
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => parseTask(JSON.parse(readFileSync(join(dir, f), 'utf8')), f))
    .sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id))
}

const configDir = () => env.LIMEADE_CONFIG || join(homedir(), '.config/limeade')
const hubUrl = () => env.LIMEADE_HUB || 'http://127.0.0.1:8797'

/** The routing cases from the hub (private to it: they hold his messages); none when it doesn't answer. */
async function routingCases(): Promise<EvalTask[]> {
  try {
    return ((await hub('GET', '/insights/routing/cases')).cases as unknown[]).map((c, i) => parseTask(c, `routing case ${i + 1}`))
  } catch {
    return []
  }
}

async function hub(method: string, path: string, body?: unknown): Promise<any> {
  const key = readFileSync(join(configDir(), 'key'), 'utf8').trim()
  const r = await fetch(`${hubUrl()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(60_000),
  })
  const out: any = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(out?.error ?? `Limeade said ${r.status}`)
  return out
}

function claudeToken(): string {
  const fromFile = (() => {
    try {
      return readTokenFile(readFileSync(join(configDir(), 'claude-token.env'), 'utf8'))?.token ?? null
    } catch {
      return null
    }
  })()
  const t = fromFile ?? env.CLAUDE_CODE_OAUTH_TOKEN
  if (!t) fail(`evals run Claude with its long-lived sign-in, and there's none in ${join(configDir(), 'claude-token.env')}: make one with \`claude setup-token\` (Settings › Claude in Limeade)`)
  return t
}

/** One judge reply from Claude (`model`, no tools, no settings, nothing saved). */
function judge(token: string, model: string) {
  const ask = reply(token, model, 180_000)
  return async (system: string, prompt: string): Promise<string> => (await ask(system, prompt)).text
}

/** Router mode's classifier: one short reply from a fast model, with its tokens. */
function classifier(token: string, model: string) {
  return reply(token, model, 30_000)
}

/** One reply from Claude (`model`, no tools, no settings, nothing saved) and the tokens it took. */
function reply(token: string, model: string, timeoutMs: number) {
  return (system: string, prompt: string): Promise<{ text: string; tokensIn: number; tokensOut: number }> =>
    new Promise((resolve, reject) => {
      const args = ['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', '', '--output-format', 'json', '--model', model, '--system-prompt', system]
      const child = spawn(env.CLAUDE_BIN || 'claude', args, {
        cwd: tmpdir(),
        env: { PATH: env.PATH ?? '', HOME: homedir(), LANG: env.LANG ?? 'C.UTF-8', CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let out = ''
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
      child.stdout.on('data', (d: Buffer) => (out += d))
      child.on('error', reject)
      child.on('close', () => {
        clearTimeout(timer)
        try {
          const j = JSON.parse(out)
          if (j.is_error) return reject(new Error(String(j.result || 'Claude could not judge')))
          const u = j.usage ?? {}
          resolve({
            text: String(j.result ?? ''),
            tokensIn: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            tokensOut: u.output_tokens ?? 0,
          })
        } catch {
          reject(new Error('the judge did not answer'))
        }
      })
      child.stdin.end(prompt)
    })
}

function assistantText(which: Instructions): string {
  const file = which === 'mine' ? join(homedir(), '.claude', 'agents', 'assistant.md') : join(APP, 'defaults', 'assistant.md')
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return fail(`can't read the ${which} Assistant instructions (${file})`)
  }
}

const pct = (n: number) => `${Math.round(n * 100)}%`
const secs = (ms: number) => `${Math.round(ms / 1000)} s`

function table(rows: EvalRow[]): string[] {
  const combos = [...new Set(rows.map((r) => r.combo))]
  const tasks = [...new Set(rows.map((r) => r.task))]
  const cell = (t: string, c: string) => {
    const rs = rows.filter((x) => x.task === t && x.combo === c)
    const r = rs[0]
    if (!r) return '–'
    if (rs.length === 1) return `${r.pass ? 'pass' : 'FAIL'} ${pct(r.score)} ${secs(r.durationMs)}${r.end !== 'settled' ? ` (${r.end})` : ''}`
    const ms = rs.map((x) => x.durationMs).sort((a, b) => a - b)
    return `${rs.filter((x) => x.pass).length}/${rs.length} pass, median ${secs(ms[Math.floor(ms.length / 2)]!)}`
  }
  const out = [`| task | ${combos.join(' | ')} |`, `|---|${combos.map(() => '---').join('|')}|`]
  for (const t of tasks) out.push(`| ${t} | ${combos.map((c) => cell(t, c)).join(' | ')} |`)
  out.push(`| **passed** | ${combos.map((c) => {
    const rs = rows.filter((r) => r.combo === c)
    return `${rs.filter((r) => r.pass).length}/${rs.length}`
  }).join(' | ')} |`)
  return out
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const { flags } = parseArgs(rest)
  if (!cmd || cmd === 'help' || cmd === '--help') return say(USAGE)
  if (cmd === 'tasks') {
    const tasks = [...loadTasks(), ...(await routingCases())]
    if (flags.json) return say(JSON.stringify(tasks, null, 2))
    for (const t of tasks) say(`${t.tier.padEnd(6)} ${t.id.padEnd(20)} ${t.tests}`)
    return
  }
  if (cmd === 'routing') {
    const notes = flags['notes-file'] ? readFileSync(flags['notes-file'], 'utf8') : undefined
    const out = await hub('POST', '/insights/routing/replay', { cases: listFlag(flags.cases), ...(notes !== undefined ? { notes } : {}) })
    if (flags.json) say(JSON.stringify(out, null, 2))
    else {
      for (const r of out.results as { id: string; pass: boolean; why: string }[]) say(`${r.pass ? 'pass' : 'FAIL'}  ${r.id}  ${r.why}`)
      say(`${out.passed}/${out.total} routing cases pass`)
    }
    if (flags.against) {
      const g = noWorse(JSON.parse(readFileSync(flags.against, 'utf8')).results, out.results)
      if (!flags.json) say(g.ok ? `No worse: ${g.before} → ${g.after} pass` : `Worse: ${g.before} → ${g.after} pass${g.broke.length ? `; broke ${g.broke.join(', ')}` : ''}`)
      return g.ok ? undefined : process.exit(1)
    }
    return out.passed === out.total ? undefined : process.exit(1)
  }
  if (cmd === 'results') {
    const q = (where: Record<string, unknown>) => hub('POST', '/insights/query', {
      from: 'evals', fields: ['suite', 'task', 'tier', 'model', 'mode', 'instructions', 'combo', 'start', 'durationMs', 'pass', 'score', 'end', 'failed', 'tokensIn', 'tokensOut', 'llmCalls', 'workers', 'questions'],
      where, since: '400d', limit: 500,
    })
    let suite = flags.suite
    if (!suite) {
      const last = await q({})
      suite = last.rows[0]?.[0]
      if (!suite) return say('No eval runs yet: `limeade evals run`')
    }
    const res = await q({ suite })
    const rows = res.rows.map((r: unknown[]) => Object.fromEntries(res.columns.map((c: { name: string }, i: number) => [c.name, r[i]]))).map((r: any) => ({ ...r, pass: r.pass === 1 })) as EvalRow[]
    if (flags.json) return say(JSON.stringify(rows, null, 2))
    say(`Suite ${suite}`)
    for (const l of table(rows)) say(l)
    return
  }
  if (cmd !== 'run') fail(`unknown command "${cmd}"\n${USAGE}`, 2)

  // Routing cases run only when named (each is one of his real routing misses).
  const all = loadTasks()
  const cases = listFlag(flags.tasks).some((id) => id.startsWith('routing-')) ? await routingCases() : []
  const byId = new Map([...all, ...cases].map((t) => [t.id, t]))
  const wanted = listFlag(flags.tasks)
  for (const id of wanted) if (!byId.has(id)) fail(`no task "${id}" (limeade evals tasks)`, 2)
  const tiers = listFlag(flags.tier) as Tier[]
  for (const t of tiers) if (!TIERS.includes(t)) fail(`--tier is ${TIERS.join(', ')}`, 2)
  const tasks = (wanted.length ? wanted.map((id) => byId.get(id)!) : all).filter((t) => !tiers.length || tiers.includes(t.tier))
  const modes = (listFlag(flags.modes).length ? listFlag(flags.modes) : ['assistant', 'solo']) as EvalMode[]
  for (const m of modes) if (!MODES.includes(m)) fail(`--modes is ${MODES.join(', ')}`, 2)
  const instructions = (listFlag(flags.instructions).length ? listFlag(flags.instructions) : ['default']) as Instructions[]
  for (const i of instructions) if (!INSTRUCTIONS.includes(i)) fail(`--instructions is ${INSTRUCTIONS.join(', ')}`, 2)
  if (modes.includes('openworker') && !flags['openworker-model']) fail('--modes openworker needs --openworker-model <provider:model>', 2)
  if (modes.includes('openworker-team') && !flags['openworker-bots']) fail('--modes openworker-team needs --openworker-bots <workerbots dist/main.js>', 2)
  if (modes.includes('infinitary') && !flags.infinitary) fail('--modes infinitary needs --infinitary <checkout>', 2)
  const models = listFlag(flags.models).length ? listFlag(flags.models) : ['haiku']
  const judgeModel = flags.judge || JUDGE_MODEL
  const maxRuns = Number(flags['max-runs'] ?? MAX_RUNS_DEFAULT)
  const repeats = Number(flags.repeats ?? 1)
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) fail('--repeats is 1-10', 2)
  if (flags['cap-min'] && !(Number(flags['cap-min']) > 0)) fail('--cap-min is minutes, more than 0', 2)
  const plan = cells({ tasks: tasks.map((t) => t.id), models, modes, instructions, repeats })
  if (!plan.length) fail('nothing to run', 2)
  if (plan.length > maxRuns) fail(`${plan.length} runs is more than --max-runs ${maxRuns}; narrow it or raise --max-runs`, 2)
  if (flags['dry-run']) {
    for (const c of plan) say(`${c.task.padEnd(20)} ${comboLabel(c)}${c.repeat ? ` #${c.repeat}` : ''}`)
    return say(`${plan.length} runs`)
  }

  const token = claudeToken()
  const texts = new Map(instructions.map((i) => [i, assistantText(i)]))
  const suite = `${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}-${randomBytes(2).toString('hex')}`
  const fallback = join(tmpdir(), `limeade-evals-${process.getuid?.() ?? 'user'}`, suite)
  const runner = new EvalRunner({
    routerApp: env.ROUTER_ASSISTANT !== '0',
    assistantRole: (i) => texts.get(i ?? 'default') ?? assistantText('default'),
    hub: (i) => new EvalHub({ appDir: APP, assistant: texts.get(i ?? 'default') ?? assistantText('default'), claudeToken: token, path: env.PATH ?? '', ollamaUrl: flags.ollama, localOnly: models.every((m) => m.startsWith('local:')), log: say }),
    rival: (rival, model) => {
      const bare = model.slice(model.indexOf(':') + 1)
      if (rival === 'openworker') {
        return new OpenWorkerRun({ bin: flags.openworker || 'openworker', model: flags['openworker-model']!.replaceAll('{model}', bare), env: { ...(env as Record<string, string>) } })
      }
      if (rival === 'openworker-team') {
        return new OpenWorkerTeamRun({ bots: flags['openworker-bots']!, driver: join(APP, 'evals', 'rivals', 'openworker-team.py'), model: `claude-${bare}-5-5`,
          meridian: flags.meridian || 'http://127.0.0.1:3456/v1', ...(flags['meridian-home'] ? { meridianHome: flags['meridian-home'] } : {}), claudeToken: token, path: env.PATH ?? '' })
      }
      const pin = flags['infinitary-model']?.replaceAll('{model}', bare)
      return new InfinitaryRun({ checkout: flags.infinitary!, driver: join(APP, 'evals', 'rivals', 'infinitary.ts'), claudeToken: token, path: env.PATH ?? '', ...(pin ? { pin } : {}) })
    },
    judge: judge(token, judgeModel),
    route: classifier(token, flags['router-model'] || 'haiku'),
    judgeModel,
    judgeCache: new JudgeVerdictFile(judgeVerdictPath(env)),
    keep: async (row, name, record) => {
      try {
        const r = await hub('POST', '/insights/evals', { row, name, record })
        if (r.file) return r.file
      } catch (err) {
        say(`  (Limeade didn't keep it: ${(err as Error).message}; saved beside it instead)`)
      }
      mkdirSync(fallback, { recursive: true, mode: 0o700 })
      const file = join(fallback, `${name}.json`)
      writeFileSync(file, JSON.stringify({ row, ...(record as object) }, null, 1), { mode: 0o600 })
      return file
    },
    quietSecs: flags['quiet-secs'] ? Number(flags['quiet-secs']) : undefined,
    capMin: flags['cap-min'] ? Number(flags['cap-min']) : undefined,
    log: say,
  })
  process.on('SIGINT', () => {
    say('Stopping after this run tidies up…')
    runner.stop()
  })
  process.on('SIGTERM', () => runner.stop())
  say(`Suite ${suite}: ${plan.length} runs, one at a time`)
  const { results, stoppedBy } = await runner.suite(suite, byId, plan)
  say('')
  for (const l of table(results.map((r) => r.row))) say(l)
  say('')
  say(`Records: ${results[0] ? results[0].file.replace(/\/[^/]+$/, '') : '–'}`)
  if (stoppedBy === 'rate-limited') fail('stopped by a rate limit; try again later', 3)
  if (stoppedBy) fail(`stopped (${stoppedBy})`, 1)
}

main().catch((err) => fail((err as Error).message))
