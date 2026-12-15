// Keeps one agent turn running through ACP (the Agent Client Protocol) when the hub restarts, like
// turn-keeper.ts does for the Claude Code CLI. The hub starts this as its own detached process; it runs
// the ACP adapter (claude-agent-acp or codex-acp), opens or resumes the session, sends the prompt and keeps the pipes,
// so the adapter never sees the hub go. Everything the adapter says goes to out.jsonl, where any hub
// reads it from the start. The hub writes to it through in.sock, one JSON line at a time.
//
//   node acp-keeper.ts <turn folder> <max ms> <bin> [args…]
//
// Files in the turn folder are turn-keeper.ts's (KEEPER_FILES). first.json holds the turn (AcpTurnSpec).
// Besides the adapter's own JSON-RPC lines, out.jsonl gets the keeper's: {keeper:'session', sessionId},
// then {keeper:'done', stopReason} or {keeper:'error', stage, code?, message}, and {keeper:true, at} time
// marks (ms) before the lines that came after the clock moved on.
//
// What the hub may write to in.sock:
//   a JSON-RPC response    the answer to one of the adapter's requests (a permission prompt)
//   {keeper:'cancel'}      stop the turn politely (session/cancel)
//   {keeper:'steer', text} tell the agent something mid-turn (after a refused tool, the reason)
//   {keeper:'steer', id, prompt}  his message for the running turn (ACP content blocks); out.jsonl gets
//                          {keeper:true, steered: id, outcome} ('injected' when the agent took it in)
//   {keeper:'kill'}        stop it now
//
// An added engine with a steering protocol (generic.steering, domain/steering.ts) negotiates it on this
// connection: out.jsonl gets {keeper:true, steering:{state:'negotiated'|'unsupported'|'failed', detail?}},
// and its messages' lines are {keeper:true, steered: id, outcome: <state>, final: bool}. Every message the
// keeper took is settled (delivered, rejected or returned) before the turn's end line; after it, nothing is.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { KEEPER_FILES } from './turn-files.ts'
import { configOptionsOf, currentValues, discoveredFrom, modeIds, modelOption } from './acp-discovery.ts'
import { configProblem } from '../domain/agent-registry.ts'
import { BackgroundHelpers, HELPER_QUIET_MS } from '../domain/background-helpers.ts'
import { CONTROL_TOKEN, fillKeys, unsupportedFor } from '../domain/agent-mcp.ts'
import {
  agentIdsAt, agentOwns, canMove, conditionsProblem, fillTemplate, idKey, idsAt, initializeParams, isFinal, negotiate, readState, valueAt, waitingIds,
  type AgentInputId, type SteerState, type SteerValues, type SteeringProtocol,
} from '../domain/steering.ts'

/** The turn the hub hands the keeper in first.json. */
export interface AcpTurnSpec {
  /** The agent's session to resume, or null for a new one. */
  sessionId: string | null
  /** session/new (or session/resume) params, without sessionId. */
  session: { cwd: string; mcpServers: unknown[]; additionalDirectories?: string[]; systemPrompt?: unknown; _meta?: unknown }
  /** ACP session mode id (Claude: default, acceptEdits, auto, plan; Codex: read-only, workspace-write, agent). */
  modeId: string
  /** Session config options set after the mode (Codex's collaboration_mode). */
  config?: { configId: string; value: string }[]
  /** ACP content blocks. */
  prompt: unknown[]
  /**
   * A registry agent (agents/<id>.json): the keeper works out from what the agent says how to reopen its
   * session (resume, else load), whether to set a mode (modeId is then the mapped mode, or '' for none) and
   * how to pick the model. Out of it come {keeper:true, discovered} and, for a load, {keeper:true, loading:true}.
   */
  generic?: {
    model?: string; effort?: { configId: string; value: string }; appMode?: string
    /** The agent's name, for failures. */
    name?: string
    /**
     * The app mode's own session options (approval, access…), set after everything else on every turn, new or
     * resumed, and read back before the prompt: an option the agent doesn't offer, a value it doesn't take or
     * one that didn't stick stops the turn.
     */
    modeConfig?: { configId: string; value: string }[]
    /** Its steering protocol: on for this turn only once negotiated on this connection. */
    steering?: SteeringProtocol
    /** Messages an earlier connection's agent held when it stopped unexpectedly: checked on this one. */
    held?: { id: string; agentInput: AgentInputId }[]
  }
}

const [dir, maxMsArg, bin, ...args] = process.argv.slice(2)
if (!dir || !bin) {
  console.error('usage: acp-keeper.ts <turn folder> <max ms> <bin> [args…]')
  process.exit(2)
}
const path = (f: string) => join(dir, f)
const out = openSync(path(KEEPER_FILES.out), 'a', 0o600)
// When the lines after it came (ms), written whenever the clock has moved on: a hub that reads the file
// later (after a restart) still knows when each thing happened, for Insights traces.
let markedAt = 0
const mark = () => {
  const now = Date.now()
  if (now - markedAt < 50) return
  markedAt = now
  writeSync(out, `{"keeper":true,"at":${now}}\n`)
}
const note = (o: Record<string, unknown>) => {
  mark()
  writeSync(out, JSON.stringify({ keeper: true, ...o }) + '\n')
}
let stderr = ''
let exited = false

// The control plane's token is for its MCP server's entry only: the agent (and the shell it gives its tools) never sees it.
const controlToken = process.env[CONTROL_TOKEN]
delete process.env[CONTROL_TOKEN]
const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true })
const killAll = () => {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  setTimeout(() => {
    try {
      if (child.pid && !exited) process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }, 5_000).unref()
}
child.stdin.on('error', () => {})
child.stderr.on('data', (d: Buffer) => {
  stderr = (stderr + d.toString()).slice(-4000)
})
const send = (o: unknown) => {
  if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + '\n')
}

// The keeper's own requests: ids "keeper-n", so they never meet the hub's answers to the adapter's requests.
let nextId = 0
const waiting = new Map<string, { resolve: (r: any) => void; reject: (e: { code?: number; message: string }) => void }>()
const request = (method: string, params: unknown): Promise<any> =>
  new Promise((resolve, reject) => {
    const id = `keeper-${++nextId}`
    waiting.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })

// The session's config options as the agent last reported them (session/new, set_config_option, updates).
let current = new Map<string, string>()

// Helpers (subagents) started in the background: their reports can come after the prompt answers.
const helpers = new BackgroundHelpers()
let lastUpdateAt = Date.now()
const helperQuietMs = Number(process.env.LIMEADE_HELPER_QUIET_MS) || HELPER_QUIET_MS

/**
 * After the prompt answered: the adapter runs a round of its own for each helper's report that came too
 * late for the prompt. Ending now would lose those rounds (and the helpers), so wait for every helper and
 * for its round to go quiet. A stop, the adapter's exit and the turn's limit still end it.
 */
async function awaitHelpers() {
  while (!cancelled && !exited && !finished && !helpers.settled(Date.now() - lastUpdateAt, helperQuietMs)) {
    await new Promise((r) => setTimeout(r, 250))
  }
}

createInterface({ input: child.stdout }).on('line', (line) => {
  mark()
  writeSync(out, line + '\n')
  let msg: any
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const u = msg?.method === 'session/update' ? msg.params?.update : null
  if (u) {
    helpers.read(u)
    lastUpdateAt = Date.now()
  }
  if (u?.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) current = currentValues(u.configOptions)
  if (protocol?.updates && msg?.method === protocol.updates.method && !('id' in msg)) steerUpdate(msg.params)
  const w = typeof msg?.id === 'string' && !msg.method ? waiting.get(msg.id) : undefined
  if (!w) return
  waiting.delete(msg.id)
  if (msg.error) w.reject({ code: msg.error.code, message: String(msg.error.data?.details ?? msg.error.message ?? 'error') })
  else w.resolve(msg.result)
})

let sessionId: string | null = null
let cancelled = false
let finished = false

// ---------- steering through the engine's own protocol ----------

let protocol: SteeringProtocol | null = null
let negotiated = false
/** This connection's id, from initialize (protocol.connection): the value of $connection. */
let connection: string | undefined
/** session/prompt has answered (or the turn failed): no new message goes in. */
let promptAnswered = false
/** Every message settled and the end written: whatever comes after is stale. */
let steersSettled = false
/** Each message the hub handed in: where it stands, the agent's own id for it, the turn it went to. */
const ledger = new Map<string, { state: SteerState | 'sending'; agentId?: AgentInputId; turn?: string }>()
let inFlight = 0
/** Updates naming an id no message has yet, while a steer's answer (which tells it) is still coming. */
let held: unknown[] = []
let steerChain: Promise<void> = Promise.resolve()
/** The turn's end line, waiting for the agent to stop and let go of what it still held. */
let pendingEnd: Record<string, unknown> | null = null
let stopTimer: NodeJS.Timeout | undefined

const newRequestId = () => `limeade-${randomUUID()}`
const within = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject({ message: `no answer in ${Math.round(ms / 1000)} s` }), ms).unref())])
const why = (err: unknown) => String((err as { message?: string })?.message ?? err).slice(0, 200)

const settleOne = (id: string, state: SteerState, reason?: string, sweep = false) => {
  const e = ledger.get(id)
  if (!e || (steersSettled && !sweep) || !canMove(e.state, state)) return
  e.state = state
  note({ steered: id, outcome: state, final: isFinal(state), ...(reason ? { why: reason } : {}) })
}

function steerUpdate(params: unknown) {
  const up = protocol!.updates!
  if (steersSettled) return
  if (up.when && conditionsProblem(up.when, params)) return
  const keys = up.inputIds ? idsAt(params, up.inputIds) : idsAt(params, up.inputId!)
  if (!keys.length) return
  const r = readState(params, up.state, up.map)
  if (!r.known) return
  const said = up.turnId ? valueAt(params, up.turnId) : undefined
  let unknown = false
  for (const key of keys) {
    const id = [...ledger.keys()].find((k) => {
      const a = ledger.get(k)!.agentId
      return k === key || (a !== undefined && idKey(a) === key)
    })
    if (!id) {
      unknown = true
      continue
    }
    const e = ledger.get(id)!
    // Another turn's word about a message this turn has: stale. Carried input goes to a later turn.
    if (said !== undefined && said !== null && e.turn !== undefined && e.state !== 'carried' && String(said) !== e.turn) continue
    settleOne(id, r.state)
  }
  if (unknown && inFlight > 0) held.push(params)
}

/**
 * Asks the agent whether its turn runs (and its id) when the block says how, then sends the steer request.
 * Rejects (with a reason) when it isn't running.
 */
async function sendSteer(p: SteeringProtocol, values: SteerValues, onTurn?: (turn: string) => void): Promise<unknown> {
  if (p.turnState) {
    let r: unknown
    try {
      r = await request(p.turnState.method, fillTemplate(p.turnState.params ?? {}, { ...values, request: newRequestId() }))
    } catch (err) {
      throw { message: `turn state: ${why(err)}` }
    }
    const unmet = conditionsProblem(p.turnState.require, r)
    if (unmet) throw { message: unmet }
    if (p.turnState.turnId) {
      const t = valueAt(r, p.turnState.turnId)
      if (t === undefined || t === null || t === '') throw { message: 'notRunning: no turn is running' }
      values.turn = String(t)
      onTurn?.(values.turn)
    }
    if (promptAnswered) throw { message: 'notRunning' }
  }
  return request(p.request.method, fillTemplate(p.request.params, { ...values, request: newRequestId() }))
}

/** One message into the running turn, through the engine's protocol; one at a time, in order. */
function steerVia(id: string, prompt: unknown[]) {
  if (ledger.has(id)) return // sent before (a resend): the first answer stands
  ledger.set(id, { state: 'sending' })
  if (!negotiated || promptAnswered || !sessionId) return settleOne(id, 'rejected', 'notRunning')
  const p = protocol!
  steerChain = steerChain.then(async () => {
    if (promptAnswered) return settleOne(id, 'rejected', 'notRunning')
    const e = ledger.get(id)!
    let r: unknown
    inFlight++
    try {
      r = await sendSteer(p, { session: sessionId!, prompt, input: id, ...(connection ? { connection } : {}) }, (t) => (e.turn = t))
    } catch (err) {
      return settleOne(id, 'rejected', why(err))
    } finally {
      inFlight--
    }
    if (p.response.inputId) e.agentId = agentIdsAt(r, p.response.inputId)[0]
    if (p.response.turnId) {
      const t = valueAt(r, p.response.turnId)
      if (typeof t === 'string' || typeof t === 'number') e.turn = String(t)
    }
    const s = readState(r, p.response.state, p.response.map)
    settleOne(id, s.state, s.known ? undefined : `unknown answer '${s.word.slice(0, 40)}'`)
    const again = held
    held = []
    for (const u of again) steerUpdate(u)
  })
}

/** Messages the agent still holds (not delivered, not handed back). */
const agentHolds = () => [...ledger].filter(([, e]) => agentOwns(e.state))

/**
 * After the prompt answered: waits (up to `ms`) for messages still on their way, then asks the agent to
 * hand back what it holds and won't deliver (the block's `return`).
 */
async function settleSteers(ms: number) {
  promptAnswered = true
  const moving = () => [...ledger.values()].some((e) => e.state === 'sending' || e.state === 'accepted' || e.state === 'queued')
  const until = Date.now() + ms
  while (moving() && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
  const p = protocol!
  if (!p.return || exited || !sessionId) return
  for (const [id, e] of agentHolds()) {
    if (e.state !== 'deferred' && e.state !== 'accepted' && e.state !== 'queued') continue
    const agentInput = e.agentId ?? id
    try {
      const r = await within(request(p.return.method, fillTemplate(p.return.params ?? {}, { session: sessionId, input: id, agentInput, request: newRequestId(), ...(connection ? { connection } : {}) })), 10_000)
      if (idsAt(r, p.return.returned).includes(idKey(agentInput))) settleOne(id, 'returned', 'handed back')
    } catch {}
  }
}

/**
 * The connection is over: what the agent still held is Limeade's again when it stopped cleanly (it lets go
 * of it), and `held` when it didn't (a crash may keep it for the reopened session, which is asked then) or
 * when it was deferred and not handed back (the agent keeps that past a stop).
 */
function release(clean: boolean) {
  promptAnswered = true
  if (steersSettled) return
  steersSettled = true
  const canAsk = !!protocol?.turnState?.waiting && !!sessionId
  for (const [id, e] of agentHolds()) {
    if ((clean && e.state !== 'deferred') || !canAsk) settleOne(id, 'returned', clean ? 'the agent let it go when it stopped' : 'the turn ended first', true)
    else {
      e.state = 'returned'
      note({ steered: id, outcome: 'held', final: true, agentInput: e.agentId ?? id, sessionId, why: 'the agent stopped unexpectedly while it held it' })
    }
  }
}

/** Ends the turn: settles every message, stopping the agent first when it still holds some. */
async function endTurn(end: Record<string, unknown>) {
  if (protocol && !finished) {
    await settleSteers(exited ? 0 : 3_000)
    if (pendingEnd || finished) return
    if (!exited && agentHolds().length) {
      pendingEnd = end
      child.stdin.end()
      stopTimer = setTimeout(() => {
        release(false)
        finishTurn(end)
        killAll()
      }, 5_000)
      stopTimer.unref()
      return
    }
    release(!exited)
  }
  finishTurn(end)
}

/**
 * Messages an earlier connection's agent held when it stopped unexpectedly: the reopened session says
 * whether it still keeps each (it reads them first this turn: delivered) or not (Limeade's: returned).
 */
async function reconcile(p: SteeringProtocol, before: { id: string; agentInput: AgentInputId }[]) {
  const stay = (reason: string) => before.forEach((h) => note({ reconciled: h.id, outcome: 'held', why: reason }))
  if (!negotiated) return stay("steering wasn't negotiated on this connection")
  // Handed back on this connection, where the agent can: Limeade's again.
  if (p.return) {
    const left: typeof before = []
    for (const h of before) {
      try {
        const r = await within(request(p.return.method, fillTemplate(p.return.params ?? {}, { session: sessionId!, input: h.id, agentInput: h.agentInput, request: newRequestId(), ...(connection ? { connection } : {}) })), 10_000)
        if (idsAt(r, p.return.returned).includes(idKey(h.agentInput))) {
          note({ reconciled: h.id, outcome: 'returned' })
          continue
        }
      } catch {}
      left.push(h)
    }
    before = left
    if (!before.length) return
  }
  if (!p.turnState?.waiting) return before.forEach((h) => note({ reconciled: h.id, outcome: 'returned' }))
  try {
    const r = await within(request(p.turnState.method, fillTemplate(p.turnState.params ?? {}, { session: sessionId!, request: newRequestId(), ...(connection ? { connection } : {}) })), 10_000)
    const waiting = new Set(waitingIds(r, p.turnState.waiting))
    for (const h of before) note({ reconciled: h.id, outcome: waiting.has(idKey(h.agentInput)) ? 'delivered' : 'returned' })
  } catch (err) {
    stay(`${p.turnState.method}: ${why(err)}`)
  }
}

const finishTurn = (o: Record<string, unknown>) => {
  if (finished) return
  finished = true
  note(o)
  // The adapter has saved the session as it went; let it close, and make sure a minute on.
  child.stdin.end()
  setTimeout(killAll, 60_000).unref()
}

async function runTurn(spec: AcpTurnSpec) {
  let stage = 'initialize'
  protocol = spec.generic?.steering ?? null
  try {
    const init = await request('initialize', initializeParams(protocol, {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      // Advisory notices come as their own updates, not as text in Claude's reply (the CLI path doesn't show them).
      session: { notices: {} },
    }))
    const g = spec.generic
    const caps = init?.agentCapabilities ?? {}
    // MCP servers picked for the agent: only transports it says it takes, keys filled in here (never in a file).
    let session = spec.session
    if (spec.session.mcpServers?.length) {
      stage = 'mcp'
      const why = g ? unsupportedFor(g.name ?? 'The agent', spec.session.mcpServers, caps) : null
      if (why) throw { message: why }
      const filled = fillKeys(spec.session.mcpServers, { ...process.env, ...(controlToken ? { [CONTROL_TOKEN]: controlToken } : {}) })
      if (filled.missing.length) throw { message: `the key${filled.missing.length > 1 ? 's' : ''} ${filled.missing.join(', ')} for its MCP servers ${filled.missing.length > 1 ? "aren't" : "isn't"} saved: save on the MCP page (keys)` }
      session = { ...spec.session, mcpServers: filled.servers }
    }
    stage = spec.sessionId ? 'resume' : 'new'
    let opened: any
    if (!spec.sessionId) opened = await request('session/new', session)
    else if (!g || caps.sessionCapabilities?.resume) opened = await request('session/resume', { ...session, sessionId: spec.sessionId })
    else if (caps.loadSession) {
      // A load replays the conversation as updates first: the hub skips them (they aren't this turn's reply).
      note({ loading: true })
      opened = await request('session/load', { ...session, sessionId: spec.sessionId })
    } else throw { code: -32002, message: "this agent can't reopen sessions" }
    sessionId = spec.sessionId ?? String(opened?.sessionId ?? '')
    // Where its options stand now; set_mode and the rest may move them (their results and updates say so).
    if (Array.isArray(opened?.configOptions)) current = currentValues(opened.configOptions)
    note({ sessionId })
    if (g) note({ discovered: discoveredFrom(init, opened) })
    // Never run in a mode the hub didn't ask for (the session may remember another): stop if it can't be set.
    stage = 'mode'
    if (!g) await request('session/set_mode', { sessionId, modeId: spec.modeId })
    else {
      const modes = modeIds(opened)
      if (modes.length) {
        if (!spec.modeId || !modes.includes(spec.modeId)) throw { message: 'mode not available', modes, mode: g.appMode }
        await request('session/set_mode', { sessionId, modeId: spec.modeId })
      }
      if (g.model && g.model !== 'default') {
        stage = 'model'
        const opt = modelOption(opened)
        if (opt) await request('session/set_config_option', { sessionId, configId: opt, value: g.model })
        else if (opened?.models) await request('session/set_model', { sessionId, modelId: g.model })
        else throw { message: "the agent doesn't say how to pick a model: take models out of its definition to run on its default" }
      }
      stage = 'mode'
      if (g.effort) await request('session/set_config_option', { sessionId, configId: g.effort.configId, value: g.effort.value })
    }
    for (const c of spec.config ?? []) await request('session/set_config_option', { sessionId, configId: c.configId, value: c.value })
    if (g?.modeConfig?.length) {
      stage = 'config'
      const name = g.name ?? 'The agent'
      const mode = g.appMode ?? 'ask'
      // A new session lists every option the agent has; a reopened one may not (then the agent itself refuses).
      const offered = configOptionsOf(opened?.configOptions) ?? (spec.sessionId ? null : [])
      const why = offered && configProblem(name, mode, g.modeConfig, offered)
      if (why) throw { message: why }
      for (const c of g.modeConfig) {
        let r: any
        try {
          r = await request('session/set_config_option', { sessionId, configId: c.configId, value: c.value })
        } catch (e) {
          throw { message: `${name} wouldn't set '${c.configId}' to '${c.value}' (modes.${mode}.config): ${(e as { message?: string }).message ?? e}. Fix its definition, or pick another mode` }
        }
        if (Array.isArray(r?.configOptions)) current = currentValues(r.configOptions)
        else current.set(c.configId, c.value)
      }
      // One option can change another: every one this mode sets must still hold before any work starts.
      for (const c of g.modeConfig) {
        const now = current.get(c.configId)
        if (now !== undefined && now !== c.value) {
          throw { message: `${name}'s '${c.configId}' is '${now}' after setting this mode, not '${c.value}' (modes.${mode}.config): another setting changed it. Stopped so the turn doesn't run with other access than you picked` }
        }
      }
    }
    if (protocol) {
      // Negotiated on this connection (never fails the turn), the same way the connection test does it.
      const n = await negotiate(protocol, init, sessionId, (m, params) => request(m, params))
      connection = n.connection
      negotiated = n.state === 'negotiated'
      note({ steering: { state: n.state, ...(n.detail ? { detail: n.detail } : {}) } })
      if (g?.held?.length) await reconcile(protocol, g.held)
    }
    if (cancelled) return void (await endTurn({ stopReason: 'cancelled' }))
    stage = 'prompt'
    const r = await request('session/prompt', { sessionId, prompt: spec.prompt })
    if (r?.stopReason === 'end_turn') await awaitHelpers()
    await endTurn({ stopReason: String(r?.stopReason ?? 'end_turn') })
  } catch (err) {
    const e = err as { code?: number; message?: string; modes?: string[]; mode?: string }
    // Its session is gone: so is anything an earlier connection's agent kept in it.
    const lost = stage === 'resume' && (e.code === -32002 || /not found|no conversation/i.test(e.message ?? ''))
    if (lost) for (const h of spec.generic?.held ?? []) note({ reconciled: h.id, outcome: 'returned', why: 'its session is gone' })
    await endTurn({ error: e.message ?? String(err), stage, ...(typeof e.code === 'number' ? { code: e.code } : {}), ...(e.modes ? { modes: e.modes, mode: e.mode } : {}) })
  }
}

// Never longer than the hub's own limit (plus a little): a turn whose hub never came back still ends.
const maxMs = Number(maxMsArg) || 30 * 60_000
setTimeout(killAll, maxMs).unref()

const server = createServer((sock) => {
  createInterface({ input: sock }).on('line', (line) => {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg?.keeper === 'kill') return killAll()
    if (msg?.keeper === 'cancel') {
      cancelled = true
      if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      return
    }
    if (protocol && msg?.keeper === 'steer') {
      if (typeof msg.id === 'string') return void (Array.isArray(msg.prompt) ? steerVia(msg.id, msg.prompt) : null)
      // A refused tool's reason: through the protocol once negotiated, else the turn stops.
      if (typeof msg.text !== 'string' || !msg.text || !sessionId) return
      if (!negotiated || promptAnswered) {
        cancelled = true
        return send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      }
      const values: SteerValues = { session: sessionId, prompt: [{ type: 'text', text: msg.text }], input: `reason-${++nextId}`, ...(connection ? { connection } : {}) }
      steerChain = steerChain.then(() => sendSteer(protocol!, values).then(() => {}, () => {}))
      return
    }
    if (msg?.keeper === 'steer' && typeof msg.id === 'string') {
      const id = msg.id
      // Only into a turn that's running: otherwise the hub sends it as a turn of its own.
      if (!sessionId || finished || !Array.isArray(msg.prompt)) return void note({ steered: id, outcome: 'notRunning' })
      const params = { sessionId, prompt: msg.prompt, _meta: { steering: { idleBehavior: 'promptRequired' } } }
      void request('_session/steering', params).then(
        (r) => note({ steered: id, outcome: String(r?.outcome ?? 'failed') }),
        (e) => note({ steered: id, outcome: 'failed', why: String(e?.message ?? e) }),
      )
      return
    }
    if (msg?.keeper === 'steer') {
      if (sessionId && typeof msg.text === 'string' && msg.text) {
        const params = { sessionId, prompt: [{ type: 'text', text: msg.text }], _meta: { steering: { idleBehavior: 'promptRequired' } } }
        void request('_session/steering', params).catch(() => {})
      }
      return
    }
    // An answer to one of the adapter's requests.
    if (msg?.jsonrpc === '2.0' && 'id' in msg && !msg.method) {
      send(msg)
      appendFileSync(path(KEEPER_FILES.answered), JSON.stringify({ id: msg.id }) + '\n', { mode: 0o600 })
    }
  })
  sock.on('error', () => {})
})
// A socket it can't open (a path too long for one) is said, not a silent end.
server.on('error', (err) => {
  finishTurn({ error: `couldn't open the turn's socket (${err.message})`, stage: 'start' })
  killAll()
})
server.listen(path(KEEPER_FILES.socket))

try {
  const spec = JSON.parse(readFileSync(path(KEEPER_FILES.first), 'utf8')) as AcpTurnSpec
  unlinkSync(path(KEEPER_FILES.first))
  void runTurn(spec)
} catch (err) {
  finishTurn({ error: `couldn't read the turn (${(err as Error).message})`, stage: 'start' })
}

const done = (r: { code: number | null; signal: string | null; error?: string }) => {
  if (exited) return
  exited = true
  // The agent is gone: nothing more can come for the messages it had. Stopped by the keeper after the
  // turn: it let go of them (a clean exit). Otherwise they're held, to be asked about on the next connection.
  if (protocol && !finished) {
    clearTimeout(stopTimer)
    release(!!pendingEnd && r.code === 0 && !r.error)
    if (pendingEnd) finishTurn(pendingEnd)
  }
  if (!finished) note({ error: r.error ?? (lastLine(stderr) || `the ACP adapter ended (exit ${r.code ?? r.signal ?? '?'})`), stage: 'exit' })
  writeFileSync(path(KEEPER_FILES.err), stderr, { mode: 0o600 })
  writeFileSync(path(KEEPER_FILES.exit), JSON.stringify(r), { mode: 0o600 })
  server.close()
  // The hub already has what it needs: tidy up. Otherwise the next hub reads exit.json and tidies.
  if (existsSync(path(KEEPER_FILES.collected))) rmSync(dir, { recursive: true, force: true })
  process.exit(0)
}
child.on('error', (err) => done({ code: null, signal: null, error: err.message }))
// Something the adapter started may hold its stdout open after it exits: don't wait for it long.
child.on('exit', (code, signal) => setTimeout(() => done({ code, signal }), 2_000).unref())
child.on('close', (code, signal) => done({ code, signal }))

function lastLine(s: string): string {
  return s.trim().split('\n').at(-1)?.slice(0, 300) ?? ''
}
