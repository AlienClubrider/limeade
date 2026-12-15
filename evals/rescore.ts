// Re-scores busy-day eval records after a rubric or judge-prompt change, without re-running them: the files and
// commands they saw are kept in each record, so only the judge checks are asked again (with the current task file).
// Each judge check is asked 3 times and the majority counts; verdicts are kept by question ($LIMEADE_JUDGE_VERDICTS),
// so re-scoring the same record twice gives the same result.
// usage: [LIMEADE_CONFIG=<dir>] [KEEP_JUDGED=1] node evals/rescore.ts [--judge opus] <record.json>...   (rewrites each record's scored/row.pass; keeps the old score as `scoredBefore`)
import { readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readTokenFile } from '../src/domain/claude-health.ts'
import { checksFor, JUDGE_MODEL, JUDGE_SYSTEM, judgePrompt, parseTask, score, threadEvents, type Observation } from '../src/domain/evals.ts'
import { steadyVerdict } from '../src/app/evals.ts'
import { JudgeVerdictFile, judgeVerdictPath } from '../src/adapters/judge-verdicts.ts'

// The same long-lived sign-in `limeade evals run` uses.
const configDir = () => process.env.LIMEADE_CONFIG || join(homedir(), '.config/limeade')
const token = (() => {
  try {
    return readTokenFile(readFileSync(join(configDir(), 'claude-token.env'), 'utf8'))?.token ?? process.env.CLAUDE_CODE_OAUTH_TOKEN ?? ''
  } catch {
    return process.env.CLAUDE_CODE_OAUTH_TOKEN ?? ''
  }
})()
const verdicts = new JudgeVerdictFile(judgeVerdictPath())
// --judge <model> anywhere in the arguments picks the judge model (default JUDGE_MODEL, opus).
const argv = process.argv.slice(2)
const judgeAt = argv.indexOf('--judge')
const judgeModel = judgeAt >= 0 ? argv.splice(judgeAt, 2)[1] ?? JUDGE_MODEL : JUDGE_MODEL
function judge(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn('claude', ['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', '', '--output-format', 'json', '--model', judgeModel, '--system-prompt', JUDGE_SYSTEM], {
      cwd: tmpdir(), env: { PATH: process.env.PATH ?? '', HOME: homedir(), LANG: 'C.UTF-8', CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    })
    let out = ''
    c.stdout.on('data', (d: Buffer) => (out += d))
    c.on('close', () => {
      try {
        resolve(String(JSON.parse(out).result ?? ''))
      } catch {
        resolve('')
      }
    })
    c.stdin.end(prompt)
  })
}

for (const f of argv) {
  const r = JSON.parse(readFileSync(f, 'utf8'))
  const task = parseTask(JSON.parse(readFileSync(new URL(`./tasks/${r.row.task}.json`, import.meta.url), 'utf8')))
  const obs: Observation = { ...r.obs }
  if (r.transcript) {
    // Limeade runs: replies from the transcript, empty placeholders skipped, with their times.
    const mine = r.transcript.filter((m: any) => m.role === 'assistant' && m.text.trim())
    obs.replies = mine.map((m: any) => m.text)
    obs.replyAt = mine.map((m: any) => Date.parse(m.at) || 0)
    obs.events = threadEvents(r.transcript)
  }
  const checks = checksFor(task, r.cell.mode)
  obs.judged = {}
  for (const c of checks) {
    // The role check needs the run's role text: keep what it was scored with.
    if ('roleJudge' in c) {
      if (r.obs.judged?.[c.name]) obs.judged[c.name] = r.obs.judged[c.name]
      continue
    }
    if (!('judge' in c)) continue
    // Reply times of 0 (a record from before Infinitary's were read) can't be placed in the conversation.
    const times = obs.sentAt && obs.replyAt && !obs.replyAt.includes(0) ? { sentAt: obs.sentAt, replyAt: obs.replyAt, events: obs.events ?? [] } : undefined
    if (process.env.KEEP_JUDGED && r.obs.judged?.[c.name]) {
      obs.judged[c.name] = r.obs.judged[c.name]
      continue
    }
    obs.judged[c.name] = await steadyVerdict((_s, p) => judge(p), judgePrompt(c.judge, r.said, obs.replies, times), verdicts, judgeModel)
  }
  const scored = score(checks, obs, r.obs.work)
  // Checks other than the judge's keep the result they had when the run was scored (their commands may have been reworded since).
  const before = new Map<string, any>(r.scored.checks.map((c: any) => [c.name, c]))
  scored.checks = scored.checks.map((c) => (!checks.some((k) => k.name === c.name && 'judge' in k) && before.has(c.name) ? before.get(c.name) : c))
  scored.pass = r.row.end === 'settled' && scored.checks.every((c) => c.pass)
  scored.score = scored.checks.filter((c) => c.name !== 'Finished in time' && c.pass).length / checks.length
  r.scoredBefore ??= r.scored
  r.scored = scored
  r.row.pass = scored.pass
  r.row.score = Math.round(scored.score * 1000) / 1000
  r.row.failed = scored.checks.filter((c) => !c.pass).map((c) => c.name).join(', ')
  r.obs = { ...r.obs, judged: obs.judged }
  writeFileSync(f, JSON.stringify(r, null, 1))
  console.log(`${f.split('/').pop()}: ${scored.checks.filter((c) => c.pass).length}/${scored.checks.length}${scored.pass ? ' PASS' : ''} ${r.row.failed}`)
}
