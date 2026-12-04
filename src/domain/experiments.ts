// Insights experiments: re-run a finished worker job from its brief under changed setups, in a throwaway
// copy with the engine's OS sandbox on, and compare. Pure rules: setups, caps, the estimate, the sandbox
// policy, the comparison and the role-file edit. DESIGN-experiments.md.

import { createHash } from 'node:crypto'
import type { TextRef } from './traces.ts'

export type SetupKind = 'original' | 'model' | 'instruction' | 'skill' | 'role'
export const SETUP_IDS = ['A', 'B', 'C', 'D'] as const
export type SetupId = (typeof SETUP_IDS)[number]

export interface Setup {
  id: SetupId
  kind: SetupKind
  /** model: the model id ("claude:sonnet", "local:qwen2.5-7b"). */
  model?: string
  /** model: the engine to run it on ("claude", "codex"), for a model more than one can run (local ones). */
  engine?: string
  /** instruction: one line added to the role's instructions for this run only. */
  line?: string
  /** skill: turned off (on: false), or asked for (on: true). */
  skill?: { name: string; on: boolean }
  /** role: run the brief as this role. */
  role?: string
}

export type RunStatus = 'queued' | 'preparing' | 'running' | 'done' | 'failed' | 'stopped' | 'capped'
export const RUN_ENDED: readonly RunStatus[] = ['done', 'failed', 'stopped', 'capped']

/** What a failed run's card offers (mock-up 37). */
export type RunFix = 'retry' | 'settings' | 'sign-in'

export interface Run {
  id: string // "B1"
  setup: SetupId
  n: number
  status: RunStatus
  traceId: string | null
  startedAt: number | null
  endedAt: number | null
  error: string | null
  fix: RunFix | null
  /** Live: its latest step ("Running tests") and counts so far. */
  step: string | null
  calls: number
  tokensOut: number
  /** What it changed in the copy, before the copy was deleted ("3 files changed, 40 insertions(+)"). */
  diffStat: string | null
}

export interface Original {
  traceId: string
  title: string
  chatId: string
  folder: string
  role: string | null
  engine: string // "claude", "codex", an added agent's id
  model: string // model id ("claude:opus")
  start: number
  durationMs: number
  llmCalls: number
  tokensOut: number
  startCommit: string | null
  /** The commit was worked out from the job's start time, not recorded. */
  commitGuess: boolean
  /** The brief. */
  ref: TextRef | null
  effort: 'low' | 'medium' | 'high'
}

export interface Applied {
  setup: SetupId
  role: string
  line: string
  at: number
  by: string
  undoneAt: number | null
}

export interface Verdict {
  summary: string
  why: string
  winner: SetupId | null
  suggestion: { setup: SetupId; role: string } | null
  model: string
  at: number
}

export interface Experiment {
  id: string
  title: string
  asked: string | null
  from: Original
  setups: Setup[]
  runsPer: number
  judge: boolean
  /** The judge model ("claude:haiku"); null: the checks' default. */
  judgeModel: string | null
  runs: Run[]
  created: number
  ended: number | null
  status: 'running' | 'done' | 'stopped'
  verdict: Verdict | null
  verdictError: string | null
  applied: Applied[]
}

export class ExperimentError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const MAX_SETUPS = 4 // A + three
export const MAX_RUNS_PER = 3
export const LINE_MAX = 300
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

/**
 * Setups as asked: A is always the original (prepended when missing); each other one is exactly one change.
 * Throws an ExperimentError naming what's wrong.
 */
export function parseSetups(raw: unknown, original: Pick<Original, 'model' | 'role'> & { engine?: string }): Setup[] {
  if (!Array.isArray(raw)) throw new ExperimentError(400, 'setups must be a list')
  const asked = raw.filter((s) => s?.kind !== 'original')
  if (asked.length < 1) throw new ExperimentError(400, 'Add at least one setup to compare with the original')
  if (asked.length > MAX_SETUPS - 1) throw new ExperimentError(400, `At most ${MAX_SETUPS - 1} setups besides the original`)
  const out: Setup[] = [{ id: 'A', kind: 'original' }]
  asked.forEach((s: any, i) => {
    const id = SETUP_IDS[i + 1]!
    const name = (v: unknown, what: string) => {
      if (typeof v !== 'string' || !NAME.test(v.trim())) throw new ExperimentError(400, `Setup ${id}: give a ${what}`)
      return v.trim()
    }
    switch (s?.kind) {
      case 'model': {
        const model = name(s.model, 'model')
        const engine = s.engine === undefined || s.engine === null || s.engine === '' ? undefined : name(s.engine, 'engine')
        if (model === original.model && (engine ?? original.engine) === original.engine) throw new ExperimentError(400, `Setup ${id}: that's the original's model`)
        out.push({ id, kind: 'model', model, ...(engine ? { engine } : {}) })
        break
      }
      case 'instruction': {
        const line = typeof s.line === 'string' ? s.line.replace(/\s+/g, ' ').trim() : ''
        if (!line) throw new ExperimentError(400, `Setup ${id}: write the instruction line`)
        if (line.length > LINE_MAX) throw new ExperimentError(400, `Setup ${id}: keep the line under ${LINE_MAX} characters`)
        out.push({ id, kind: 'instruction', line })
        break
      }
      case 'skill':
        out.push({ id, kind: 'skill', skill: { name: name(s.skill?.name, 'skill'), on: s.skill?.on === true } })
        break
      case 'role': {
        const role = name(s.role, 'role')
        if (role === original.role) throw new ExperimentError(400, `Setup ${id}: that's the original's role`)
        out.push({ id, kind: 'role', role })
        break
      }
      default:
        throw new ExperimentError(400, `Setup ${id}: kind is model, instruction, skill or role`)
    }
  })
  return out
}

export function parseRunsPer(v: unknown): number {
  const n = v === undefined ? 1 : Number(v)
  if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS_PER) throw new ExperimentError(400, `Runs per setup is 1 to ${MAX_RUNS_PER}`)
  return n
}

/** The runs to make: every setup but A, runsPer times. */
export function plannedRuns(setups: readonly Setup[], runsPer: number): Run[] {
  return setups.filter((s) => s.kind !== 'original').flatMap((s) =>
    Array.from({ length: runsPer }, (_, i) => ({
      id: `${s.id}${i + 1}`, setup: s.id, n: i + 1, status: 'queued' as RunStatus, traceId: null, startedAt: null, endedAt: null,
      error: null, fix: null, step: null, calls: 0, tokensOut: 0, diffStat: null,
    })))
}

// ---------- caps and the estimate ----------

const MIN = 60_000
export const DEFAULT_TOKENS = 100_000

/** Per run: 2× the original's time (5–45 min) and 2× its output tokens (at most 300k; 200k when unknown). */
export function capsFor(o: Pick<Original, 'durationMs' | 'tokensOut'>): { timeMs: number; tokens: number } {
  const timeMs = Math.min(45 * MIN, Math.max(5 * MIN, Math.round((o.durationMs || 0) * 2)))
  const tokens = Math.min(300_000, o.tokensOut > 0 ? o.tokensOut * 2 : 2 * DEFAULT_TOKENS)
  return { timeMs, tokens }
}

/** About how many output tokens the runs take: the original's for each run. */
export function estimateTokens(o: Pick<Original, 'tokensOut'>, runs: number): number {
  return (o.tokensOut > 0 ? o.tokensOut : DEFAULT_TOKENS) * runs
}

// ---------- what each run is told and allowed ----------

/** Told to every run on top of the role: nobody will answer, and nothing it does leaves the copy. */
export const RUN_NOTE = [
  'You are re-running a past job for a comparison, in a throwaway copy of its folder. Nobody will answer questions:',
  'decide for yourself and do the whole job, then end with a short summary of what you did and how you checked it.',
  'The network is off and nothing you do leaves this copy: pushing, deploying, publishing and sending messages will fail,',
  'so skip those steps and say so. Do not report with fleet.',
].join(' ')

/** The engine's extra instructions for a run of this setup. */
export function runPrompt(s: Setup): string {
  const parts = [RUN_NOTE]
  if (s.kind === 'instruction' && s.line) parts.push(s.line)
  if (s.kind === 'skill' && s.skill?.on) parts.push(`Use the ${s.skill.name} skill for this job.`)
  return parts.join('\n\n')
}

/** Files a run never reads (keys, sign-ins, this hub's own state), relative to home. */
export const SECRET_PATHS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.config/gcloud', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
  '.config/gh', '.config/limeade', '.local/state/limeade', '.claude/.credentials.json', '.codex/auth.json', 'Library/Keychains',
]

/**
 * Claude Code's settings for a run (given with --settings, above every other source): every shell command in
 * the OS sandbox (bubblewrap on Linux, Seatbelt on macOS) with no network and writes only in the copy; the
 * CLI refuses to start when the sandbox can't (failIfUnavailable); no web tools, no MCP servers, no hooks.
 */
export function claudeRunSettings(home: string, s: Setup, extraDenyRead: readonly string[] = []): Record<string, unknown> {
  const secrets = [...SECRET_PATHS.map((p) => `${home}/${p}`), ...extraDenyRead]
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [], allowLocalBinding: false },
      filesystem: { denyRead: secrets },
    },
    permissions: {
      deny: [
        'WebFetch', 'WebSearch', 'mcp__*',
        ...secrets.flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]),
        ...(s.kind === 'skill' && s.skill && !s.skill.on ? [`Skill(${s.skill.name})`] : []),
      ],
    },
    disableAllHooks: true,
    enableAllProjectMcpServers: false,
  }
}

/** A Codex run's private CODEX_HOME: this folder beside its copy (`<run>/work`), never inside it. */
export const CODEX_RUN_HOME = 'codex-home'

/** The name of Codex's permission profile for a run (its config's `default_permissions`). */
export const CODEX_RUN_PROFILE = 'limeade_run'

/**
 * Codex's whole config for a run (its config.toml in a private CODEX_HOME made for the run, so none of the
 * user's config, MCP servers, rules, hooks, plugins or memories load): every shell command in Codex's OS
 * sandbox (bubblewrap on Linux, Seatbelt on macOS) reading everything but the secrets and its own home,
 * writing only in the copy (the project root, its .git too), with no network; approvals never asked (what would need one
 * fails); no web search, MCP servers, subagents, plugins, apps, browser or computer use; telemetry and
 * update checks off. The adapter adds the model (and a local model's provider).
 */
export function codexRunConfig(home: string, run: { copy: string; runHome: string }, extraDenyRead: readonly string[] = []): Record<string, unknown> {
  const secrets = [...SECRET_PATHS.map((p) => `${home}/${p}`), ...extraDenyRead, run.runHome]
  const off = [
    'multi_agent', 'multi_agent_v2', 'hooks', 'plugins', 'remote_plugin', 'plugin_discovery_prefetch', 'apps', 'browser_use',
    'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation', 'memories', 'goals', 'tool_suggest',
    'skill_mcp_dependency_install', 'web_search_request', 'web_search_cached',
  ]
  return {
    approval_policy: 'never',
    sandbox_mode: 'workspace-write',
    sandbox_workspace_write: { network_access: false, writable_roots: [], exclude_slash_tmp: true, exclude_tmpdir_env_var: true },
    default_permissions: CODEX_RUN_PROFILE,
    permissions: {
      [CODEX_RUN_PROFILE]: {
        // Codex keeps a project's .git read-only; the copy's is throwaway (no remotes), so a run can commit like Claude's.
        filesystem: { ':root': 'read', ':project_roots': 'write', [`${run.copy}/.git`]: 'write', ...Object.fromEntries(secrets.map((p) => [p, 'none'])) },
        network: { enabled: false },
      },
    },
    shell_environment_policy: { inherit: 'core' },
    web_search: 'disabled',
    mcp_servers: {},
    features: Object.fromEntries(off.map((f) => [f, false])),
    check_for_update_on_startup: false,
    history: { persistence: 'none' },
    analytics: { enabled: false },
    feedback: { enabled: false },
    otel: { exporter: 'none', log_user_prompt: false },
  }
}

/** Variables a run keeps from the hub's environment; everything else (tokens, keys, sockets) stays out. */
const KEEP_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TERM|TZ|TMPDIR|XDG_RUNTIME_DIR|CLAUDE_CONFIG_DIR|CODEX_HOME|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/

/** The whole environment of a run's engine: the few plain variables, its sign-in's config folder, telemetry off. */
export function runEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && KEEP_ENV.test(k)) out[k] = v
  return {
    ...out,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DO_NOT_TRACK: '1',
  }
}

/** Skills a run leaves out: the one a skill-off setup turns off. */
export function skillsOff(s: Setup): string[] {
  return s.kind === 'skill' && s.skill && !s.skill.on ? [s.skill.name] : []
}

/** Engines whose OS sandbox the hub can turn on for a run: Claude Code's CLI and Codex's (on its own models or local ones). */
export const SANDBOXED_ENGINES = ['claude', 'local', 'codex', 'codexLocal'] as const

/**
 * Whether this computer has an OS sandbox for runs: Seatbelt on macOS, bubblewrap and socat on Linux (and
 * bubblewrap can make its namespaces). Null when ready; otherwise what's missing, in words for the screen.
 */
export function sandboxProblem(platform: string, has: { bwrap?: boolean; socat?: boolean; bwrapWorks?: boolean; sandboxExec?: boolean }): string | null {
  if (platform === 'darwin') return has.sandboxExec ? null : "macOS's sandbox (sandbox-exec) isn't on this computer, so re-runs can't be fenced in."
  if (platform === 'linux') {
    const missing = [!has.bwrap && 'bubblewrap', !has.socat && 'socat'].filter(Boolean)
    if (missing.length) return `Install ${missing.join(' and ')} to run experiments: re-runs only run inside Claude Code's or Codex's OS sandbox, which needs them.`
    if (!has.bwrapWorks) return "bubblewrap is installed but can't make its sandbox here (user namespaces are off), so re-runs can't be fenced in."
    return null
  }
  return `Experiments need an OS sandbox, and there isn't one Limeade can use on ${platform}.`
}

// ---------- comparing ----------

export interface SetupNumbers {
  setup: SetupId
  timeMs: number | null
  calls: number | null
  tokensOut: number | null
  checks: { passed: number; total: number } | null
  judge: number | null
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/** A setup's runs as one column: the median of each figure over the runs that finished. */
export function setupNumbers(setup: SetupId, runs: readonly Omit<SetupNumbers, 'setup'>[]): SetupNumbers {
  const nums = (f: (r: Omit<SetupNumbers, 'setup'>) => number | null) => runs.map(f).filter((v): v is number => typeof v === 'number')
  const checks = runs.map((r) => r.checks).filter((c): c is { passed: number; total: number } => !!c)
  return {
    setup,
    timeMs: median(nums((r) => r.timeMs)),
    calls: median(nums((r) => r.calls)),
    tokensOut: median(nums((r) => r.tokensOut)),
    checks: checks.length ? { passed: Math.round(median(checks.map((c) => c.passed))!), total: checks[0]!.total } : null,
    judge: median(nums((r) => r.judge)),
  }
}

export type Mark = 'best' | 'worse' | null

/** Per row: the best value green (lowest time/calls/tokens, highest judge), a checks count below A's red. */
export function marks(cols: readonly SetupNumbers[]): Record<'timeMs' | 'calls' | 'tokensOut' | 'checks' | 'judge', Mark[]> {
  const best = (vals: (number | null)[], low: boolean): Mark[] => {
    const known = vals.filter((v): v is number => v !== null)
    if (known.length < 2 || new Set(known).size < 2) return vals.map(() => null)
    const b = low ? Math.min(...known) : Math.max(...known)
    return vals.map((v) => (v === b ? 'best' : null))
  }
  const a = cols.find((c) => c.setup === 'A')?.checks
  return {
    timeMs: best(cols.map((c) => c.timeMs), true),
    calls: best(cols.map((c) => c.calls), true),
    tokensOut: best(cols.map((c) => c.tokensOut), true),
    checks: cols.map((c) => (a && c.checks && c.checks.passed / (c.checks.total || 1) < a.passed / (a.total || 1) ? 'worse' : null)),
    judge: best(cols.map((c) => c.judge), false),
  }
}

const ENGINE_LABELS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' }

/** "Claude Code", "Codex", an added agent by its id. */
export const engineLabel = (id: string): string => ENGINE_LABELS[id] ?? id

/** "Sonnet", "Qwen 3 Coder on Codex", "code-review off", "as Writer". */
export function setupLabel(s: Setup, modelLabel: (id: string) => string, roleLabel: (id: string) => string): string {
  switch (s.kind) {
    case 'original': return 'Original'
    case 'model': return s.engine ? `${modelLabel(s.model!)} on ${engineLabel(s.engine)}` : modelLabel(s.model!)
    case 'instruction': return `“${s.line!.length > 40 ? `${s.line!.slice(0, 39)}…` : s.line}”`
    case 'skill': return `${s.skill!.name} ${s.skill!.on ? 'on' : 'off'}`
    case 'role': return `As ${roleLabel(s.role!)}`
  }
}

/** The judge's prompt over the setups' numbers and scores (no brief or reply text). */
export function verdictPrompt(e: Pick<Experiment, 'setups' | 'from'>, cols: readonly SetupNumbers[], notes: Record<string, string[]>): string {
  const lines = e.setups.map((s) => {
    const c = cols.find((x) => x.setup === s.id)
    const what = s.kind === 'original' ? 'the original run' : s.kind === 'model' ? `model ${s.model}${s.engine ? ` on ${engineLabel(s.engine)}` : ''}` : s.kind === 'instruction' ? `one added instruction line: "${s.line}"`
      : s.kind === 'skill' ? `skill ${s.skill!.name} ${s.skill!.on ? 'on' : 'off'}` : `run as role ${s.role}`
    const fig = c ? [
      c.timeMs !== null ? `${(c.timeMs / 60_000).toFixed(1)} min` : 'time ?', c.calls !== null ? `${c.calls} model calls` : 'calls ?',
      c.tokensOut !== null ? `${c.tokensOut} tokens out` : 'tokens ?', c.checks ? `checks ${c.checks.passed}/${c.checks.total}` : 'checks ?',
      c.judge !== null ? `judge ${c.judge.toFixed(1)}/5` : 'judge ?',
    ].join(', ') : 'no result'
    return `${s.id} (${what}): ${fig}${notes[s.id]?.length ? `; failed checks: ${notes[s.id]!.join('; ')}` : ''}`
  })
  return [
    `The same job ("${e.from.title}", role ${e.from.role ?? 'none'}) was run under these setups:`, ...lines, '',
    'Which setup is best, weighing quality (checks, judge) above speed and cost? Answer only JSON:',
    '{"summary": "<= 300 chars, plain words", "why": "<= 300 chars: why the winner", "winner": "A"|"B"|"C"|"D"|null,',
    ' "suggest": true|false (true only when the winner added an instruction line that is worth keeping in the role)}',
  ].join('\n')
}

/** The judge's answer, checked; null when it isn't usable. */
export function parseVerdict(text: string, e: Pick<Experiment, 'setups' | 'from'>, model: string, at: number): Verdict | null {
  const m = /\{[\s\S]*\}/.exec(text)
  if (!m) return null
  let v: any
  try {
    v = JSON.parse(m[0])
  } catch {
    return null
  }
  if (typeof v?.summary !== 'string' || !v.summary.trim()) return null
  const winner = e.setups.some((s) => s.id === v.winner) ? (v.winner as SetupId) : null
  const ws = e.setups.find((s) => s.id === winner)
  const role = e.from.role
  const suggestion = v.suggest === true && ws?.kind === 'instruction' && role ? { setup: ws.id, role } : null
  const cut = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 300) : '')
  return { summary: cut(v.summary), why: cut(v.why), winner, suggestion, model, at }
}

// ---------- adding a line to a role ----------

export const FROM_EXPERIMENTS = '## From experiments'

/** sha256 of a role file's text, short: the confirm step sends it back so a changed file isn't overwritten. */
export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** The role file with `- <line>` added under "## From experiments" (made at the end when missing). */
export function withLine(text: string, line: string): string {
  const bullet = `- ${line}`
  const lines = text.replace(/\s+$/, '').split('\n')
  const at = lines.findIndex((l) => l.trim() === FROM_EXPERIMENTS)
  if (at < 0) return `${lines.join('\n')}\n\n${FROM_EXPERIMENTS}\n${bullet}\n`
  let end = at + 1
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end]!)) end++
  while (end > at + 1 && !lines[end - 1]!.trim()) end--
  lines.splice(end, 0, bullet)
  return `${lines.join('\n')}\n`
}

/** The role file without that exact bullet (and without an emptied "From experiments" heading). Null: it isn't there. */
export function withoutLine(text: string, line: string): string | null {
  const lines = text.split('\n')
  const i = lines.lastIndexOf(`- ${line}`)
  if (i < 0) return null
  lines.splice(i, 1)
  const h = lines.findIndex((l) => l.trim() === FROM_EXPERIMENTS)
  if (h >= 0) {
    let end = h + 1
    while (end < lines.length && !/^#{1,6}\s/.test(lines[end]!)) end++
    if (lines.slice(h + 1, end).every((l) => !l.trim())) {
      lines.splice(h, end - h)
      while (lines.length > 1 && !lines.at(-1)!.trim() && !lines.at(-2)!.trim()) lines.pop()
    }
  }
  return lines.join('\n')
}

/** What the confirm dialog shows: a few lines before the change, then the added line (marked "+"). */
export function lineDiff(before: string, after: string, context = 2): { text: string; added: boolean }[] {
  const a = before.split('\n')
  const b = after.split('\n')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  let j = 0
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++
  const added = b.slice(i, b.length - j)
  while (added.length && !added[0]!.trim()) added.shift()
  while (added.length && !added.at(-1)!.trim()) added.pop()
  const lead = b.slice(Math.max(0, i - context), i).filter((l, k, all) => l.trim() || k === all.length - 1)
  return [...lead.map((text) => ({ text, added: false })), ...added.map((text) => ({ text, added: true }))]
}
