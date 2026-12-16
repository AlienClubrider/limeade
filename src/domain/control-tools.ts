// The control-plane MCP's tools and the MCP messages around them.
// A worker (or monitor) gets four tools, the Assistant fifteen; which set a caller sees and may call depends only on who
// it is (ControlCaller, from its token). Pure: the hub's handlers do the work (app/control-plane.ts).

import type { ControlCaller } from '../ports.ts'

export interface ToolDef {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }
}

const str = (description: string) => ({ type: 'string', description })
const strs = (description: string) => ({ type: 'array', items: { type: 'string' }, description })
const obj = (properties: Record<string, unknown>, required: string[] = []): ToolDef['inputSchema'] => ({
  type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
})

export const WORKER_TOOLS: readonly ToolDef[] = [
  {
    name: 'report',
    description: 'Report progress (working) or a stop that is not a question: paused (waiting on something outside you), blocked, failed.',
    inputSchema: obj({ state: { type: 'string', enum: ['working', 'paused', 'blocked', 'failed'] }, text: str('One plain line.') }, ['state', 'text']),
  },
  {
    name: 'ask',
    description: 'Ask the Assistant a question you need answered to go on. Then end your turn; the answer comes as your next message.',
    inputSchema: obj({
      question: str('One line.'), options: strs('Choices, if any.'),
      for: { type: 'string', enum: ['assistant', 'user'], description: 'Who decides. assistant (default): tech, git, setup. user: only his own call (money, public posts, deleting, his hands).' },
    }, ['question']),
  },
  {
    name: 'done',
    description: 'Job finished, with proof. The hub checks it (files, re-runs) before recording; if refused, fix and call again.',
    inputSchema: obj({
      summary: str('What changed, plainly.'),
      checks: {
        type: 'array', description: 'Checks you ran (1+).',
        items: obj({
          what: str('What it checks.'), command: str('Command.'), result: { type: 'string', enum: ['pass', 'fail'] },
          output: str('Output excerpt.'), for: str('Done-when item(s): "1", "2,3".'),
          rerun: { type: 'boolean', description: 'Hub re-runs command (no shell, 120 s); failing refuses done.' }, cwd: str('Re-run folder.'),
        }, ['what', 'result']),
      },
      proof: strs('Proof file paths, made since you started, in your folder, worktree, /tmp/<you> or a shared folder. [] if a check has output.'),
      not_checked: strs('What you did not check, or ["nothing"]. A skipped Done-when item: "3: why".'),
      left_open: strs('Each unfinished or waiting item and who it waits on; [] for none.'),
      links: strs('Links or full paths to what you made.'),
    }, ['summary', 'checks', 'proof', 'not_checked', 'left_open']),
  },
  { name: 'brief', description: 'Your brief, your last message from the Assistant and your last report.', inputSchema: obj({}) },
]

const WORKER = str('Worker name.')

export const ASSISTANT_TOOLS: readonly ToolDef[] = [
  { name: 'workers', description: 'Open workers and their last report; with a name, its reports and last reply.', inputSchema: obj({ worker: WORKER }) },
  {
    name: 'worker_start',
    description: "Start a worker. A build with parts: one per part, all in one turn, then one to merge. No runtime/model: the role's first combo.",
    inputSchema: obj({
      role: str('Role name, or - for none.'), title: str('Short title.'), folder: str('Folder to work in.'),
      brief: str('Full brief, one rule per line: goal, where, what done looks like (numbered), what not to touch.'),
      runtime: str('Runtime id.'), model: str('Model id.'), escalates: str('Worker this re-runs on a bigger combo.'), task: str('Backlog task id.'),
      picked_by: str('Who chose the runtime and model, if not you ("user").'),
    }, ['role', 'title', 'folder', 'brief']),
  },
  { name: 'worker_send', description: 'Answer or steer a worker.', inputSchema: obj({ worker: WORKER, text: str('Message.') }, ['worker', 'text']) },
  { name: 'worker_restart', description: 'End a stuck turn; it carries on in the same session.', inputSchema: obj({ worker: WORKER, text: str('What to tell it.') }, ['worker']) },
  {
    name: 'worker_stop',
    description: 'Stop a worker. Not needed after a done whose proof passed: the hub closes that one. outcome failed marks its run failed.',
    inputSchema: obj({ worker: WORKER, outcome: { type: 'string', enum: ['ok', 'failed'] } }, ['worker']),
  },
  { name: 'inbox', description: 'Unhandled worker events and what you owe workers.', inputSchema: obj({}) },
  { name: 'ack', description: 'Mark inbox events handled, up to and including this number. Once per inbox read.', inputSchema: obj({ through: { type: 'integer', minimum: 0 } }, ['through']) },
  { name: 'tasks', description: 'The backlog of jobs.', inputSchema: obj({}) },
  {
    name: 'task_set',
    description: 'Add a backlog task (no id) or change one.',
    inputSchema: obj({
      id: str('Task id.'), title: str('Title.'), state: { type: 'string', enum: ['queued', 'running', 'waiting', 'done'] }, worker: str('Worker on it.'), note: str('Short note.'),
    }),
  },
  { name: 'monitors', description: 'Monitors (recurring jobs); with an id or name, its details and recent runs.', inputSchema: obj({ monitor: str('Id or name.') }) },
  {
    name: 'monitor_set',
    description: 'Add, change, pause, resume, run or remove a monitor.',
    inputSchema: obj({
      action: { type: 'string', enum: ['add', 'change', 'pause', 'resume', 'run', 'remove'] },
      monitor: str('Id or name (all but add).'), name: str('Name.'), description: str('One plain line on what it does.'),
      when: str('Schedule: "every 30 min", "daily 21:00", "weekdays 07:30".'), check: str('Shell command; runs the job when its output changes.'),
      every: str('How often the check runs ("10 min").'), instructions: str('Full brief for each run, one rule per line; it starts with no history.'), role: str('Role, or - for none.'), folder: str('Folder.'),
    }, ['action']),
  },
  { name: 'roles', description: 'Roles and their runtime/model combos (first is the default); with a name, one role.', inputSchema: obj({ role: str('Role id.') }) },
  {
    name: 'role_set',
    description: "Set a role's combos, in order (first is the default). [] clears it.",
    inputSchema: obj({
      role: str('Role id.'),
      combos: {
        type: 'array', description: 'Combos in order.',
        items: obj({ runtime: str('Runtime id.'), model: str('Model id.'), note: str('Good for (short).') }, ['runtime', 'model']),
      },
    }, ['role', 'combos']),
  },
  { name: 'runtimes', description: 'Runtimes, their status and models; with an id, what it can do and its definition.', inputSchema: obj({ runtime: str('Runtime id.') }) },
  {
    name: 'runtime_set',
    description: 'Enable, disable or test an added runtime, or add/replace one from a definition (checked, then tested).',
    inputSchema: obj({
      action: { type: 'string', enum: ['enable', 'disable', 'test', 'add', 'replace'] },
      runtime: str('Runtime id (all but add).'), definition: { type: 'object', description: 'Agent definition (add, replace).' },
    }, ['action']),
  },
]

export function toolsFor(c: ControlCaller): readonly ToolDef[] {
  // A monitor gets the worker's four: it reports like a worker and can't touch anything else.
  return c.kind === 'assistant' ? ASSISTANT_TOOLS : WORKER_TOOLS
}

export function mayCall(c: ControlCaller, tool: string): boolean {
  return toolsFor(c).some((t) => t.name === tool)
}

/** A tool's arguments that don't fit its schema, as one line (null when they fit). Only the shapes used above. */
export function argProblem(def: ToolDef, args: unknown): string | null {
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return 'arguments must be an object'
  const a = (args ?? {}) as Record<string, unknown>
  const props = def.inputSchema.properties as Record<string, { type: string; enum?: string[]; minimum?: number; items?: { type: string } }>
  for (const k of def.inputSchema.required ?? []) if (a[k] === undefined || a[k] === null || a[k] === '') return `${k} is required`
  for (const [k, v] of Object.entries(a)) {
    const p = props[k]
    if (!p) return `unknown argument ${k}`
    if (v === undefined || v === null) continue
    if (p.type === 'string' && typeof v !== 'string') return `${k} must be text`
    if (p.type === 'boolean' && typeof v !== 'boolean') return `${k} must be true or false`
    if (p.type === 'integer' && (!Number.isInteger(v) || (p.minimum !== undefined && (v as number) < p.minimum))) return `${k} must be a whole number`
    if (p.type === 'array' && p.items?.type === 'object') {
      if (!Array.isArray(v)) return `${k} must be a list`
      for (const [i, x] of v.entries()) {
        const inner = argProblem({ name: k, description: '', inputSchema: p.items as ToolDef['inputSchema'] }, x)
        if (inner) return `${k} ${i + 1}: ${inner}`
      }
    } else if (p.type === 'array' && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) return `${k} must be a list of text`
    if (p.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) return `${k} must be an object`
    if (p.enum && !p.enum.includes(v as string)) return `${k} must be one of: ${p.enum.join(', ')}`
  }
  return null
}

// ---------- MCP over JSON-RPC (the subset a tools-only server needs) ----------

export const MCP_PROTOCOL = '2025-06-18'
const KNOWN_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18']

export type ToolResult = { text: string; isError?: boolean }
export type CallTool = (caller: ControlCaller, name: string, args: Record<string, unknown>) => Promise<ToolResult>

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }

const INSTRUCTIONS = {
  worker: "Limeade's worker tools: report progress with report, ask when you need an answer, done when the job is finished. Every turn that stops work ends with one of them.",
  monitor: "Limeade's tools for a monitor: done, ask or report tell the user's Assistant what this run found or needs. A routine run with nothing to tell calls none.",
  assistant: "Limeade's control plane: start, steer and stop workers, read and ack their events, keep the backlog, manage monitors, roles' combos and runtimes.",
}

/**
 * One JSON-RPC message from an MCP client, answered for `caller`. Null for a notification (nothing to send
 * back). Tool failures come back as an isError result so the model sees why; only protocol faults are errors.
 */
export async function handleRpc(msg: unknown, caller: ControlCaller, call: CallTool): Promise<object | null> {
  const m = (msg && typeof msg === 'object' ? msg : {}) as Rpc
  const id = m.id ?? null
  const ok = (result: object) => ({ jsonrpc: '2.0', id, result })
  const fault = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (typeof m.method !== 'string') return fault(-32600, 'Invalid request')
  if (m.id === undefined) return null
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion
      return ok({
        protocolVersion: KNOWN_PROTOCOLS.includes(asked) ? asked : MCP_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'limeade', version: '1' },
        instructions: INSTRUCTIONS[caller.kind],
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: toolsFor(caller) })
    case 'tools/call': {
      const name = String(m.params?.name ?? '')
      const def = toolsFor(caller).find((t) => t.name === name)
      if (!def) return ok(toolText({ text: `NOT DONE: No tool ${name} for ${caller.kind === 'worker' ? 'a worker' : caller.kind === 'monitor' ? 'a monitor' : 'the Assistant'}. Its tools: ${toolsFor(caller).map((t) => t.name).join(', ')}.`, isError: true }))
      const problem = argProblem(def, m.params?.arguments)
      if (problem) return ok(toolText({ text: `NOT DONE: ${name}: ${problem}. Nothing happened; fix the arguments and call it again.${name === 'done' ? oldDoneHint(m.params?.arguments) : ''}`, isError: true }))
      try {
        return ok(toolText(await call(caller, name, (m.params?.arguments ?? {}) as Record<string, unknown>)))
      } catch (err) {
        return ok(toolText({ text: `${name} failed: ${(err as Error).message}`, isError: true }))
      }
    }
    default:
      return fault(-32601, `Method not found: ${m.method}`)
  }
}

/**
 * A done in the shape it had before proof (outcome, no summary or checks): the session started before the
 * change and its tool can't send the new fields, so say how to go on.
 */
export function oldDoneHint(args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  if (!('outcome' in a) || 'summary' in a || 'checks' in a) return ''
  return ' Your session started before done needed proof, so your done tool lacks the new fields (summary, checks, proof, not_checked).'
    + ' Either ask the Assistant to restart you (worker_restart) to get the new done, or report with `fleet status done "<outcome>. Left open: …"`, which is marked "no proof".'
}

function toolText(r: ToolResult): object {
  return { content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) }
}

// ---------- what a report says ----------

/** The status line a done report writes: the outcome, where to see it, and the Left open line the hub adds. */
export function doneLine(outcome: string, leftOpen: readonly string[], links: readonly string[] = []): string {
  const one = (s: string) => s.replace(/\s+/g, ' ').trim()
  const base = one(outcome).replace(/[.\s]+$/, '')
  const where = links.map(one).filter(Boolean)
  const open = leftOpen.map(one).filter(Boolean)
  return `${base}${where.length ? ` (${where.join(', ')})` : ''}. Left open: ${open.length ? open.join('; ') : 'none'}`
}

/** Starts the status line of an ask that is the user's to decide (an ask without it is the Assistant's). */
export const FOR_USER = 'For the user: '

/** The status line an ask writes. */
export function askLine(question: string, options: readonly string[] = [], forUser = false): string {
  const q = question.replace(/\s+/g, ' ').trim()
  const o = options.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)
  return `${forUser ? FOR_USER : ''}${o.length ? `${q} Options: ${o.join(' | ')}` : q}`
}

/** An ask's status line marked as the user's decision. */
export function isForUser(askText: string): boolean {
  return askText.startsWith(FOR_USER)
}
