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
import { createServer } from 'node:net'
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { KEEPER_FILES } from './turn-files.ts'
import { configOptionsOf, currentValues, discoveredFrom, modeIds, modelOption } from './acp-discovery.ts'
import { configProblem } from '../domain/agent-registry.ts'
import { fillKeys, unsupportedFor } from '../domain/agent-mcp.ts'
import { conditionsProblem, fillTemplate, isFinal, readState, valueAt, type SteerState, type SteeringProtocol } from '../domain/steering.ts'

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
/** session/prompt has answered (or the turn failed): no new message goes in. */
let promptAnswered = false
/** Every message settled and the end written: whatever comes after is stale. */
let steersSettled = false
/** Each message the hub handed in: where it stands, the agent's own id for it, the turn it went to. */
const ledger = new Map<string, { state: SteerState | 'sending'; agentId?: string; turn?: string }>()
let inFlight = 0
/** Updates naming an id no message has yet, while a steer's answer (which tells it) is still coming. */
let held: unknown[] = []
let steerChain: Promise<void> = Promise.resolve()

const settleOne = (id: string, state: SteerState, why?: string, sweep = false) => {
  const e = ledger.get(id)
  if (!e || (e.state !== 'sending' && isFinal(e.state)) || (steersSettled && !sweep)) return
  e.state = state
  note({ steered: id, outcome: state, final: isFinal(state), ...(why ? { why } : {}) })
}

function steerUpdate(params: unknown) {
  const up = protocol!.updates!
  if (steersSettled) return
  const key = String(valueAt(params, up.inputId) ?? '')
  const id = [...ledger.keys()].find((k) => k === key || ledger.get(k)!.agentId === key)
  if (!id) {
    if (inFlight > 0) held.push(params)
    return
  }
  const e = ledger.get(id)!
  if (up.turnId && e.turn !== undefined && String(valueAt(params, up.turnId) ?? '') !== e.turn) return // another turn's: stale
  const r = readState(params, up.state, up.map)
  if (r.known && isFinal(r.state)) settleOne(id, r.state)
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
    const values = { session: sessionId!, prompt, input: id } as { session: string; prompt: unknown[]; input: string; turn?: string }
    if (p.turnState) {
      try {
        const r = await request(p.turnState.method, fillTemplate(p.turnState.params ?? {}, values))
        const why = conditionsProblem(p.turnState.require, r)
        if (why) return settleOne(id, 'rejected', why)
        if (p.turnState.turnId) e.turn = values.turn = String(valueAt(r, p.turnState.turnId) ?? '')
      } catch (err) {
        return settleOne(id, 'rejected', `turn state: ${(err as { message?: string }).message ?? err}`)
      }
      if (promptAnswered) return settleOne(id, 'rejected', 'notRunning')
    }
    inFlight++
    let r: unknown
    try {
      r = await request(p.request.method, fillTemplate(p.request.params, values))
    } catch (err) {
      return settleOne(id, 'rejected', String((err as { message?: string }).message ?? err).slice(0, 200))
    } finally {
      inFlight--
    }
    if (p.response.inputId) e.agentId = String(valueAt(r, p.response.inputId) ?? '') || undefined
    const s = readState(r, p.response.state, p.response.map)
    settleOne(id, s.state, s.known ? undefined : `unknown answer '${s.word.slice(0, 40)}'`)
    const again = held
    held = []
    for (const u of again) steerUpdate(u)
  })
}

/** Waits (up to `ms`) for messages still on their way, then hands back every one not delivered. */
async function settleSteers(ms: number) {
  promptAnswered = true
  const open = () => [...ledger.values()].some((e) => e.state === 'sending' || !isFinal(e.state))
  const until = Date.now() + ms
  while (open() && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
  settleNow()
}
function settleNow() {
  promptAnswered = true
  if (steersSettled) return
  steersSettled = true
  for (const [id, e] of ledger) if (e.state === 'sending' || !isFinal(e.state)) settleOne(id, 'returned', 'the turn ended first', true)
}

/** Negotiates the engine's steering on this connection, after the session opened. Never fails the turn. */
async function negotiate(p: SteeringProtocol, init: unknown) {
  const unmet = conditionsProblem(p.require, init)
  if (unmet) return note({ steering: { state: 'unsupported', detail: unmet } })
  if (p.enable) {
    try {
      const r = await request(p.enable.method, fillTemplate(p.enable.params ?? {}, { session: sessionId! }))
      const why = conditionsProblem(p.enable.require, r)
      if (why) return note({ steering: { state: 'unsupported', detail: `${p.enable.method}: ${why}` } })
    } catch (err) {
      return note({ steering: { state: 'failed', detail: `${p.enable.method}: ${String((err as { message?: string }).message ?? err).slice(0, 200)}` } })
    }
  }
  negotiated = true
  note({ steering: { state: 'negotiated' } })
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
  const initMeta = protocol?.initializeMeta ? { _meta: protocol.initializeMeta } : {}
  try {
    const init = await request('initialize', { protocolVersion: 1, ...initMeta, clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        // Advisory notices come as their own updates, not as text in Claude's reply (the CLI path doesn't show them).
        session: { notices: {} },
      },
    })
    const g = spec.generic
    const caps = init?.agentCapabilities ?? {}
    // MCP servers picked for the agent: only transports it says it takes, keys filled in here (never in a file).
    let session = spec.session
    if (spec.session.mcpServers?.length) {
      stage = 'mcp'
      const why = g ? unsupportedFor(g.name ?? 'The agent', spec.session.mcpServers, caps) : null
      if (why) throw { message: why }
      const filled = fillKeys(spec.session.mcpServers, process.env)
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
    if (protocol) await negotiate(protocol, init)
    if (cancelled) return finishTurn({ stopReason: 'cancelled' })
    stage = 'prompt'
    const r = await request('session/prompt', { sessionId, prompt: spec.prompt })
    if (protocol) await settleSteers(3_000)
    finishTurn({ stopReason: String(r?.stopReason ?? 'end_turn') })
  } catch (err) {
    const e = err as { code?: number; message?: string; modes?: string[]; mode?: string }
    if (protocol) await settleSteers(exited ? 0 : 3_000)
    finishTurn({ error: e.message ?? String(err), stage, ...(typeof e.code === 'number' ? { code: e.code } : {}), ...(e.modes ? { modes: e.modes, mode: e.mode } : {}) })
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
      const values = { session: sessionId, prompt: [{ type: 'text', text: msg.text }], input: `reason-${++nextId}` }
      steerChain = steerChain.then(() => request(protocol!.request.method, fillTemplate(protocol!.request.params, values)).then(() => {}, () => {}))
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
  // The agent is gone: nothing more can come for the messages it had.
  if (protocol && !finished) settleNow()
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
