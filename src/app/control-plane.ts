// The control-plane MCP's hub side: who a token belongs to, the
// `limeade` server entry each session gets, and what each tool does. The tools only call what the hub
// already does for `fleet`, `limeade monitor`, `limeade roles` and `limeade agents`, with the same checks
// (and print what those commands print).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'
import type { AcpMcpServer } from '../domain/agent-mcp.ts'
import { handleRpc, type ToolResult } from '../domain/control-tools.ts'
import { addTask, backlogText, parseBacklog, setTask, taskLine } from '../domain/backlog.ts'
import { parseEventLine, unhandledEvents } from '../domain/fleet.ts'
import { owedLine, type OwedItem } from '../domain/owed.ts'
import type { StatusLine, WorkerSummary } from '../domain/workers.ts'
import type { ControlCaller, ControlRecords, FleetLog, FleetRecords, StartWorker, WorkerReport } from '../ports.ts'
import type { EngineView } from '../domain/roles.ts'
import { displayFolder } from '../domain/places.ts'
import { NO_PROOF, doneWhenItems, proofText, shapeProblems, type DoneInput, type ProofRecord } from '../domain/proof.ts'
import { refusal, type ProofChecker, type ProofContext } from './proof.ts'
import { HubError } from './conversations.ts'
import type { RoleView } from './roles.ts'
import type { AgentEntry, TestResult } from './agent-registry.ts'
import { enginesText, roleText } from '../cli/roles.ts'
import { entryLine, entryText, testText } from '../cli/agents.ts'

// ---------- tokens ----------

/**
 * A caller's token: "lm1.<payload>.<mac>", the payload naming who it is and (for a worker) its chat, the mac
 * an HMAC under a secret only the hub reads. Nothing is stored per token: the same caller always gets the
 * same token (resumed sessions keep working), and a worker's stops working once it's stopped (checked live).
 */
export class ControlTokens {
  private secret: Buffer
  constructor(secretFile: string) {
    if (existsSync(secretFile)) this.secret = Buffer.from(readFileSync(secretFile, 'utf8').trim(), 'hex')
    else {
      this.secret = randomBytes(32)
      mkdirSync(dirname(secretFile), { recursive: true, mode: 0o700 })
      writeFileSync(secretFile, `${this.secret.toString('hex')}\n`, { mode: 0o600 })
    }
    if (this.secret.length < 32) throw new Error(`${secretFile} is too short to be the control plane's secret`)
  }

  private mac(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url')
  }

  mint(c: ControlCaller, chatId: string): string {
    const payload = Buffer.from(JSON.stringify({ k: c.kind, s: c.slug, c: chatId })).toString('base64url')
    return `lm1.${payload}.${this.mac(payload)}`
  }

  /** Who the token says it is, when its mac is right; null otherwise. */
  read(token: string): (ControlCaller & { chatId: string }) | null {
    const m = /^lm1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token)
    if (!m) return null
    const want = Buffer.from(this.mac(m[1]!))
    const got = Buffer.from(m[2]!)
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null
    try {
      const p = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8'))
      if ((p.k !== 'assistant' && p.k !== 'worker' && p.k !== 'monitor') || typeof p.s !== 'string' || typeof p.c !== 'string') return null
      return { kind: p.k, slug: p.s, chatId: p.c }
    } catch {
      return null
    }
  }
}

// ---------- the hub's side of each tool ----------

/** What the tools need from the workers (HubWorkers). */
export interface ControlWorkers {
  list(): Promise<WorkerSummary[]>
  get(id: string): Promise<{ id: string; title: string; state: string; engineLabel?: string; model: string; agent: string; dir: string; lines: (StatusLine & { proof?: ProofRecord | null })[]; reply: string; chatId: string } | null>
  start(o: StartWorker): Promise<{ id: string; title: string; dir: string; model: string; engineLabel?: string; role?: string | null }>
  send(id: string, text: unknown): Promise<void>
  restart(id: string, text: unknown): Promise<void>
  stop(id: string): Promise<void>
  owed(): Promise<OwedItem[]>
  report(slug: string, r: WorkerReport): Promise<StatusLine>
  briefOf(slug: string): Promise<{ title: string; brief: string; lastMessage: string | null; lastReport: StatusLine | null; chatId: string } | null>
  isOpen(slug: string, chatId: string): boolean
  /** An open worker's chat id, or null. */
  chatOf(slug: string): string | null
  /** What the proof check needs to know about an open worker (folder, start, brief). */
  proofContext(slug: string): Promise<ProofContext | null>
}

/** What the monitor tools need (app/monitors.ts), with its own checks. */
export interface ControlMonitors {
  list(): { id: string; name: string; description: string; agent: string | null; trigger: { text: string }; enabled: boolean; nextRunAt: string | null; lastRun: { status: string; startedAt: string; summary: string } | null }[]
  get(id: string): { id: string; name: string; description: string; agent: string | null; trigger: { text: string }; enabled: boolean; instructions: string; cwd: string; nextRunAt: string | null; runs: { id: string; status: string; startedAt: string; summary: string }[] }
  create(b: Record<string, unknown>): Promise<{ id: string; name: string }>
  update(id: string, b: Record<string, unknown>): Promise<{ id: string; name: string }>
  remove(id: string): Promise<void>
  runNow(id: string): Promise<{ id: string }>
  /** Whether this session of the monitor (a run going now, "run:<id>", or its thread's chat) may still call. */
  isOpen?(id: string, chatId: string): boolean
  /** A monitor's report through the worker tools: kept as the run's outcome, told to the Assistant when it needs it. */
  report?(id: string, chatId: string, r: WorkerReport): Promise<void>
  /** What the proof check needs to know about this run (or thread): its folder and when it started. */
  proofContext?(id: string, chatId: string): ProofContext | null
}

/** What the role tools need (app/roles.ts). */
export interface ControlRoles {
  list(): Promise<RoleView[]>
  get(id: string): Promise<RoleView>
  setCombos(id: string, combos: unknown): Promise<RoleView>
  engines(): Promise<EngineView[]>
}

/** What the runtime tools need (the agent registry, app/agent-registry.ts). Removing stays CLI-only. */
export interface ControlRuntimes {
  list(): Promise<AgentEntry[]>
  get(id: string): Promise<AgentEntry>
  create(raw: unknown): Promise<AgentEntry>
  replace(id: string, raw: unknown): Promise<AgentEntry>
  setEnabled(id: string, enabled: boolean): Promise<AgentEntry>
  test(id: string): Promise<TestResult>
}

export interface ControlPlaneDeps {
  tokens: ControlTokens
  workers: ControlWorkers
  records: FleetRecords & ControlRecords & Pick<FleetLog, 'handled'>
  monitors?: ControlMonitors | null
  roles?: ControlRoles | null
  runtimes?: ControlRuntimes | null
  /** Home, to show definition files as ~/… */
  home?: string
  /** The run log: a stopped worker's outcome (Roles.verdict). */
  verdict?: (worker: string, outcome: 'failed') => void
  /** The stdio relay the server entry starts (bin/limeade-mcp.mjs), the node that runs it and the hub's URL. */
  relay: { node: string; script: string; hub: string }
  /** The Assistant's chat id. */
  assistantChat: string
  /** Checks a done's proof (files, re-runs); without it only the shape is checked. */
  proof?: ProofChecker | null
  now?: () => number
}

const ONE_LINE = 240
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const ok = (text: string): ToolResult => ({ text })
/** A refusal: nothing was done, worded so no model can read it as success (texts already saying NOT stay as they are). */
const no = (text: string): ToolResult => ({ text: /^(NOT |done was NOT)/.test(text) ? text : `NOT DONE: ${text.replace(/\.?$/, '.')} Nothing was changed.`, isError: true })
/** A refused worker_start, worded so no model can read it as a start. */
export const notStarted = (why: string) =>
  `NOT STARTED: ${why.replace(/\.?$/, '.')} No worker is running and nothing was done. Fix that and call worker_start again, or do the job yourself; never tell the user it was started.`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export class ControlPlane {
  private d: ControlPlaneDeps
  constructor(d: ControlPlaneDeps) {
    this.d = d
  }

  private iso(): string {
    return new Date(this.d.now?.() ?? Date.now()).toISOString().replace(/\.\d+Z$/, 'Z')
  }

  /** The `limeade` server for one session (LimeadeServerFor): null for a worker that isn't open. */
  serverFor = (c: ControlCaller): AcpMcpServer | null => {
    const chatId = c.kind === 'assistant' ? this.d.assistantChat : c.kind === 'monitor' ? c.chatId ?? null : this.d.workers.chatOf(c.slug)
    if (!chatId) return null
    if (c.kind === 'monitor' && !this.d.monitors?.isOpen?.(c.slug, chatId)) return null
    return {
      name: 'limeade',
      command: this.d.relay.node,
      args: [this.d.relay.script],
      env: [{ name: 'LIMEADE_MCP_TOKEN', value: this.d.tokens.mint(c, chatId) }, { name: 'LIMEADE_HUB', value: this.d.relay.hub }],
    }
  }

  /** Who a bearer token belongs to, or null (bad token, or a worker that has since been stopped). */
  caller(token: string): ControlCaller | null {
    const t = this.d.tokens.read(token)
    if (!t) return null
    if (t.kind === 'assistant') return t.slug === 'assistant' && t.chatId === this.d.assistantChat ? { kind: 'assistant', slug: 'assistant' } : null
    // A run's token stops working when the run ends; a thread's when the thread is gone.
    if (t.kind === 'monitor') return this.d.monitors?.isOpen?.(t.slug, t.chatId) ? { kind: 'monitor', slug: t.slug, chatId: t.chatId } : null
    return this.d.workers.isOpen(t.slug, t.chatId) ? { kind: 'worker', slug: t.slug } : null
  }

  /** One MCP JSON-RPC message (or a batch) from a caller. */
  async rpc(caller: ControlCaller, body: unknown): Promise<unknown> {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleRpc(m, caller, this.call)))).filter(Boolean)
      return out.length ? out : null
    }
    return handleRpc(body, caller, this.call)
  }

  call = async (c: ControlCaller, name: string, a: Record<string, unknown>): Promise<ToolResult> => {
    try {
      if (c.kind === 'monitor') return await this.monitorTool(c.slug, c.chatId ?? '', name, a)
      return c.kind === 'worker' ? await this.workerTool(c.slug, name, a) : await this.assistantTool(name, a)
    } catch (err) {
      return { text: `FAILED: ${(err as Error).message}`, isError: true }
    }
  }

  // ---------- worker tools ----------

  private async workerTool(slug: string, name: string, a: Record<string, unknown>): Promise<ToolResult> {
    const w = this.d.workers
    switch (name) {
      case 'report': {
        const state = a.state as 'working' | 'paused' | 'blocked' | 'failed'
        await w.report(slug, { state, text: str(a.text) })
        return ok(state === 'working' ? 'Recorded. Carry on.' : `Recorded and told the Assistant. ${state === 'failed' ? 'End your turn.' : 'End your turn unless you can go on.'}`)
      }
      case 'ask':
        // Default: the Assistant's to answer (it never reaches the user's chat); `for: user` only for his own decisions.
        await w.report(slug, { state: 'needs-decision', question: str(a.question), ...(Array.isArray(a.options) ? { options: a.options as string[] } : {}), ...(a.for === 'user' ? { forUser: true } : {}) })
        return ok('Asked. End your turn now; the answer comes as your next message.')
      case 'done': {
        const ctx = await w.proofContext(slug)
        if (!ctx) return no('done was NOT recorded: this worker has been stopped')
        const checked = await this.checkProof(a, ctx)
        if (!checked.ok) return no(refusal(checked.problems))
        await w.report(slug, { state: 'done', outcome: checked.record.summary, leftOpen: a.left_open as string[], ...(Array.isArray(a.links) ? { links: a.links as string[] } : {}), proof: checked.record })
        return ok(`Recorded with its proof (${plural(checked.record.checks.length, 'check')}, ${plural(checked.record.files.length, 'file')}) and told the Assistant. End your turn.`)
      }
      case 'brief': {
        const b = await w.briefOf(slug)
        if (!b) return no('No such worker')
        return ok([
          `# ${b.title}`, '', b.brief,
          ...(b.lastMessage ? ['', '## Latest message from the Assistant', b.lastMessage] : []),
          '', `## Your last report: ${b.lastReport ? `${b.lastReport.state}: ${b.lastReport.text}` : 'none yet'}`,
        ].join('\n'))
      }
    }
    return no(`No tool ${name}`)
  }

  /** A done's proof, checked by the hub's code (shape only on a hub without a ProofChecker). */
  private async checkProof(a: Record<string, unknown>, ctx: ProofContext) {
    const input: DoneInput = {
      summary: str(a.summary), checks: (a.checks ?? []) as DoneInput['checks'], proof: (a.proof ?? []) as string[],
      not_checked: (a.not_checked ?? []) as string[], left_open: (a.left_open ?? []) as string[],
    }
    if (this.d.proof) return this.d.proof.check(input, ctx)
    const problems = shapeProblems(input, doneWhenItems(ctx.brief))
    return problems.length
      ? { ok: false as const, problems }
      : { ok: true as const, record: { at: this.iso(), summary: input.summary.replace(/\s+/g, ' ').trim(), checks: input.checks, files: [], notChecked: input.not_checked } }
  }

  // ---------- a monitor's tools (the worker's four) ----------

  private async monitorTool(id: string, chatId: string, name: string, a: Record<string, unknown>): Promise<ToolResult> {
    const m = this.mon()
    if (!m.report) return no('This hub takes no reports from monitors')
    const run = chatId.startsWith('run:')
    switch (name) {
      case 'report': {
        const state = a.state as 'working' | 'paused' | 'blocked' | 'failed'
        await m.report(id, chatId, { state, text: str(a.text) })
        return ok(state === 'working' ? 'Recorded. Carry on.' : `Recorded and told the Assistant.${run ? " It is this run's outcome." : ''} End your turn${state === 'failed' ? '' : ' unless you can go on'}.`)
      }
      case 'ask':
        await m.report(id, chatId, { state: 'needs-decision', question: str(a.question), ...(Array.isArray(a.options) ? { options: a.options as string[] } : {}) })
        return ok(run ? 'Asked the Assistant; nobody answers during this run. End it now.' : 'Asked the Assistant. Carry on with the user here.')
      case 'done': {
        const ctx = m.proofContext?.(id, chatId) ?? null
        if (!ctx) return no('This monitor run has ended')
        const checked = await this.checkProof(a, ctx)
        if (!checked.ok) return no(refusal(checked.problems))
        await m.report(id, chatId, { state: 'done', outcome: checked.record.summary, leftOpen: a.left_open as string[], ...(Array.isArray(a.links) ? { links: a.links as string[] } : {}), proof: checked.record })
        return ok(`Recorded with its proof and told the Assistant.${run ? ' End your turn.' : ''}`)
      }
      case 'brief': {
        const d = m.get(id)
        const last = d.runs.find((r) => r.status !== 'running')
        return ok([
          `# Monitor ${d.name} (${d.trigger.text})`, '', d.instructions,
          '', `## Its last finished run: ${last ? `${last.status} ${last.startedAt}: ${last.summary}` : 'none yet'}`,
        ].join('\n'))
      }
    }
    return no(`No tool ${name}`)
  }

  // ---------- Assistant tools ----------

  private async assistantTool(name: string, a: Record<string, unknown>): Promise<ToolResult> {
    const w = this.d.workers
    switch (name) {
      case 'workers': {
        if (str(a.worker)) {
          const v = await w.get(str(a.worker))
          if (!v) return no(`No worker ${str(a.worker)}; \`workers\` lists the open ones`)
          const reply = v.reply.length > 3000 ? `…${v.reply.slice(-3000)}` : v.reply
          return ok([
            `${v.title} (${v.id}): ${v.state}, ${v.engineLabel ? `${v.engineLabel} · ` : ''}${v.model}${v.agent ? ` as ${v.agent}` : ''}, in ${v.dir}`,
            ...v.lines.flatMap((l) => [
              `  ${l.at} ${l.state}: ${l.text}`,
              ...(l.state !== 'done' || l.proof === undefined ? [] : l.proof ? ['    proof:', ...proofText(l.proof, '      ')] : [`    ${NO_PROOF}`]),
            ]),
            ...(reply ? ['', 'Last reply:', reply] : []),
          ].join('\n'))
        }
        const all = await w.list()
        return ok(all.length ? all.map((x) => `${x.id}  ${x.state}  ${x.title}: ${clip(x.now, ONE_LINE)}${x.at ? ` (${x.at})` : ''}`).join('\n') : 'No workers.')
      }
      case 'worker_start': {
        const folder = str(a.folder).replace(/^~(?=\/|$)/, homedir())
        if (!isAbsolute(folder)) return no(notStarted('folder must be a full path (or start with ~)'))
        let s: Awaited<ReturnType<NonNullable<typeof w.start>>> & { droppedRole?: string; pinnedFrom?: string }
        try {
          s = await w.start({
            persona: str(a.role), role: str(a.role), title: str(a.title), folder: resolve(folder), brief: String(a.brief), orNoRole: true,
            ...(str(a.runtime) ? { engine: str(a.runtime) } : {}), ...(str(a.model) ? { model: str(a.model) } : {}),
            ...(str(a.escalates) ? { escalates: str(a.escalates) } : {}), ...(str(a.picked_by) ? { pickedBy: str(a.picked_by) } : {}),
          })
        } catch (err) {
          return no(notStarted((err as Error).message))
        }
        let task = ''
        if (str(a.task)) {
          const tasks = parseBacklog(await this.d.records.backlog())
          await this.d.records.setBacklog(backlogText(setTask(tasks, str(a.task).replace(/^#/, ''), { worker: s.id, state: 'running' }, this.iso())))
          task = `; task #${str(a.task).replace(/^#/, '')} is running on it`
        }
        const dropped = (s.droppedRole ? ` There's no worker role named ${s.droppedRole}, so it runs with no role.` : '') +
          (s.pinnedFrom ? ` This hub runs every worker on your own model, so it isn't on ${s.pinnedFrom}.` : '')
        return ok(`Started ${s.id} (${s.role ? `${s.role} · ` : ''}${s.engineLabel ? `${s.engineLabel} · ` : ''}${s.model}) in ${s.dir}${task}.${dropped} Its news comes to you as events.`)
      }
      case 'worker_send':
        await w.send(str(a.worker), a.text)
        return ok(`Sent to ${str(a.worker)}.`)
      case 'worker_restart':
        await w.restart(str(a.worker), a.text)
        return ok(`Restarted ${str(a.worker)}.`)
      case 'worker_stop': {
        const id = str(a.worker)
        const v = await w.get(id)
        if (!v) return no(`No worker ${id}; \`workers\` lists the open ones`)
        await w.stop(id)
        if (a.outcome === 'failed') this.d.verdict?.(id, 'failed')
        // A small model may stop a worker it just started and then report the job as done.
        const unfinished = v.lines.at(-1)?.state !== 'done' ? " It hadn't reported done: its job is not finished, so don't tell the user it is." : ''
        return ok(`Stopped ${id}${a.outcome === 'failed' ? '; its run is marked failed' : ''}.${unfinished}`)
      }
      case 'inbox': {
        const cursor = await this.d.records.cursor()
        // Not the ones handled by answering, restarting or stopping their worker (the implicit ack) either.
        const events = unhandledEvents(await this.d.records.lines(), cursor, (await this.d.records.handled?.()) ?? new Set()).map((e) => e.line)
        const now = this.d.now?.() ?? Date.now()
        const owed = await w.owed()
        const last = parseEventLine(events.at(-1) ?? '')?.seq
        return ok([
          events.length ? `Unhandled events (handle each, then ack through ${last}):` : 'No unhandled events.',
          ...events,
          '',
          owed.length ? `Owed: ${owed.length} worker${owed.length > 1 ? 's' : ''} waiting on you (oldest first):` : 'Nothing owed.',
          ...owed.map((i) => `- ${owedLine(i, now)}`),
        ].join('\n'))
      }
      case 'ack': {
        const newest = parseEventLine((await this.d.records.lines()).at(-1) ?? '')?.seq ?? 0
        const through = Math.min(Number(a.through), newest)
        const cursor = await this.d.records.cursor()
        if (through <= cursor) return ok(`Already handled through ${cursor}.`)
        await this.d.records.setCursor(through)
        return ok(`Acked through ${through}${through < newest ? `; ${newest - through} newer event${newest - through > 1 ? 's' : ''} still unhandled` : ''}.`)
      }
      case 'tasks': {
        const tasks = parseBacklog(await this.d.records.backlog())
        return ok(tasks.length ? tasks.map(taskLine).join('\n') : 'The backlog is empty.')
      }
      case 'task_set': {
        const tasks = parseBacklog(await this.d.records.backlog())
        const change = {
          ...(a.title !== undefined ? { title: str(a.title) } : {}), ...(a.state !== undefined ? { state: str(a.state) } : {}),
          ...(a.worker !== undefined ? { worker: str(a.worker) } : {}), ...(a.note !== undefined ? { note: str(a.note) } : {}),
        }
        if (!str(a.id)) {
          const r = addTask(tasks, change, this.iso())
          await this.d.records.setBacklog(backlogText(r.tasks))
          return ok(`Task #${r.id} added.`)
        }
        const id = str(a.id).replace(/^#/, '')
        await this.d.records.setBacklog(backlogText(setTask(tasks, id, change, this.iso())))
        return ok(`Task #${id} updated.`)
      }
      case 'monitors':
        return this.monitorsTool(str(a.monitor))
      case 'monitor_set':
        return this.monitorSet(a)
      case 'roles': {
        const r = this.need(this.d.roles, 'roles')
        if (str(a.role)) return ok(roleText(await r.get(str(a.role))))
        const all = await r.list()
        return ok(all.length ? all.map(roleText).join('\n') : 'No roles yet (add one on the Roles page).')
      }
      case 'role_set': {
        const combos = (a.combos as Record<string, unknown>[]).map((c) => ({ engine: c.runtime, model: c.model, ...(c.note !== undefined ? { note: c.note } : {}) }))
        return ok(roleText(await this.need(this.d.roles, 'roles').setCombos(str(a.role), combos)))
      }
      case 'runtimes':
        return this.runtimesTool(str(a.runtime))
      case 'runtime_set':
        return this.runtimeSet(a)
    }
    return no(`No tool ${name}`)
  }

  private mon(): ControlMonitors {
    if (!this.d.monitors) throw new HubError(501, 'This hub has no monitors')
    return this.d.monitors
  }

  /** An id, or a monitor's name (any case). */
  private monitorId(word: string): string {
    if (!word) throw new HubError(400, 'Name the monitor')
    const all = this.mon().list()
    const m = all.find((x) => x.id === word) ?? all.find((x) => x.name.toLowerCase() === word.toLowerCase())
    if (!m) throw new HubError(404, `No monitor "${word}"`)
    return m.id
  }

  private monitorsTool(which: string): ToolResult {
    if (!which) {
      const all = this.mon().list()
      return ok(all.length ? all.map((m) => `${m.id}  ${m.enabled ? '' : '[paused] '}${m.name} · ${m.trigger.text}${m.agent ? ` · as ${m.agent}` : ''}${m.description ? ` — ${m.description}` : ''} · ${m.lastRun ? `last: ${m.lastRun.status} ${m.lastRun.startedAt}` : 'never run'}`).join('\n') : 'No monitors yet.')
    }
    const m = this.mon().get(this.monitorId(which))
    return ok([
      `${m.name} (${m.id})${m.enabled ? '' : ' [paused]'} · ${m.trigger.text}${m.agent ? ` · as ${m.agent}` : ''} · in ${m.cwd}`,
      ...(m.description ? [m.description] : []),
      `Next run: ${m.nextRunAt ?? '-'}`,
      '', 'Instructions:', m.instructions,
      '', 'Recent runs:', ...(m.runs.length ? m.runs.slice(0, 5).map((r) => `  ${r.id} ${r.status} ${r.startedAt} ${clip(r.summary, ONE_LINE)}`) : ['  none']),
    ].join('\n'))
  }

  /** The same fields `limeade monitor add|edit` sends; Monitors checks them as it does for the CLI. */
  private async monitorSet(a: Record<string, unknown>): Promise<ToolResult> {
    const m = this.mon()
    const action = String(a.action)
    if (action === 'add' || action === 'change') {
      if (a.when !== undefined && a.check !== undefined) return no('Give when or check, not both')
      const b: Record<string, unknown> = {}
      if (a.name !== undefined) b.name = str(a.name)
      if (a.description !== undefined) b.description = str(a.description)
      if (a.when !== undefined) b.trigger = { kind: 'schedule', text: str(a.when) }
      if (a.check !== undefined) b.trigger = { kind: 'check', command: str(a.check), ...(str(a.every) ? { every: str(a.every) } : {}) }
      if (a.instructions !== undefined) b.instructions = String(a.instructions)
      if (a.role !== undefined) b.agent = str(a.role) === '-' || !str(a.role) ? null : str(a.role)
      if (a.folder !== undefined) b.cwd = resolve(str(a.folder).replace(/^~(?=\/|$)/, homedir()))
      if (action === 'add') {
        const made = await m.create(b)
        return ok(`Monitor ${made.name} (${made.id}) added.`)
      }
      const id = this.monitorId(str(a.monitor))
      if (!Object.keys(b).length) return no('Nothing to change')
      const changed = await m.update(id, b)
      return ok(`Monitor ${changed.name} changed.`)
    }
    const id = this.monitorId(str(a.monitor))
    if (action === 'pause' || action === 'resume') {
      await m.update(id, { enabled: action === 'resume' })
      return ok(`Monitor ${id} ${action === 'pause' ? 'paused' : 'resumed'}.`)
    }
    if (action === 'run') {
      const r = await m.runNow(id)
      return ok(`Monitor ${id} is running (run ${r.id}). Fine runs stay quiet; read it with monitors.`)
    }
    await m.remove(id)
    return ok(`Monitor ${id} removed.`)
  }

  private need<T>(x: T | null | undefined, what: string): T {
    if (!x) throw new HubError(501, `This hub has no ${what}`)
    return x
  }

  private shown(e: AgentEntry): AgentEntry {
    return e.file && this.d.home ? { ...e, file: displayFolder(this.d.home, e.file) } : e
  }

  /** `limeade runtimes` (or `limeade agents show <id>`), and the added runtimes it leaves out because they're off or broken. */
  private async runtimesTool(id: string): Promise<ToolResult> {
    if (id) {
      const e = await this.need(this.d.runtimes, 'runtime registry').get(id)
      return ok(`${entryText(this.shown(e))}${e.definition ? `\nDefinition (change it and runtime_set replace):\n${JSON.stringify(e.definition)}` : ''}`)
    }
    const text = enginesText(await this.need(this.d.roles, 'roles').engines())
    const idle = this.d.runtimes ? (await this.d.runtimes.list()).filter((e) => !e.builtIn && (!e.enabled || !e.usable)) : []
    return ok(idle.length ? `${text}\n\nAdded runtimes that are off or not usable:\n${idle.map(entryLine).join('\n')}` : text)
  }

  /** `limeade agents enable|disable|test`, and `add --test` / `add --replace --test`. */
  private async runtimeSet(a: Record<string, unknown>): Promise<ToolResult> {
    const r = this.need(this.d.runtimes, 'runtime registry')
    const action = String(a.action)
    const id = str(a.runtime)
    if (action === 'add' || action === 'replace') {
      if (a.definition === undefined) return no(`${action} needs a definition`)
      const defId = (a.definition as { id?: unknown }).id
      if (action === 'replace' && id && defId !== undefined && defId !== id) return no(`The definition's id (${String(defId)}) isn't ${id}`)
      const made = action === 'add' ? await r.create(a.definition) : await r.replace(id || String(defId ?? ''), a.definition)
      const t = await r.test(made.id)
      return { text: `${action === 'add' ? 'Added' : 'Changed'} ${made.id}.\n${testText(t)}\n${entryText(this.shown(t.entry))}`, ...(t.ok ? {} : { isError: true }) }
    }
    if (!id) return no(`Name the runtime to ${action}`)
    if (action === 'test') {
      const t = await r.test(id)
      return { text: `${testText(t)}\n${entryText(this.shown(t.entry))}`, ...(t.ok ? {} : { isError: true }) }
    }
    const e = await r.setEnabled(id, action === 'enable')
    const why = e.problems.filter((p) => p.level === 'error').map((p) => `${p.path ? `${p.path}: ` : ''}${p.message}`)
    return ok(`${e.id} is ${e.enabled ? 'on' : 'off'}${e.enabled && !e.usable ? `, but not usable yet${why.length ? `: ${why.join('; ')}` : ''}` : ''}.`)
  }
}
