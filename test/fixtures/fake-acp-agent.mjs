#!/usr/bin/env node
// A small third-party ACP agent, for registering by configuration in tests. It keeps its sessions in
// $FAKE_AGENT_DIR (so a later process can load or resume them) and replies "<mode>: <prompt> (#n)", n being
// the turn's number in its session. What it supports comes from the environment:
//   FAKE_AGENT_SESSIONS  resume | load | none (default load)
//   FAKE_AGENT_MODES     its mode ids, comma separated ("" for none; default "careful,edits,yolo")
//   FAKE_AGENT_MODELS    model ids it can switch to by session/set_model ("" for none)
//   FAKE_AGENT_OPTIONS   permission option kinds it offers (default allow_once,allow_always,reject_once)
//   FAKE_AGENT_IMAGES    1: says it takes images
//   FAKE_AGENT_MCP       MCP transports it says it takes besides stdio, comma separated ("http,sse")
//   FAKE_AGENT_CONFIG    session config options, "id=v1|v2;id2=…" (the first value is where a session starts;
//                        values are kept in the session, so one turn's settings stay unless set again)
//   FAKE_AGENT_BARE_SET  1: set_config_option answers {} (no configOptions)
//   FAKE_AGENT_CASCADE   "id=value>other=value": setting the first also sets the second
//   FAKE_AGENT_INIT_META _meta for its initialize answer (JSON), e.g. {"steering":{"supported":true}}
//   FAKE_AGENT_STEER     how it steers (JSON): { method, answer (the result; "$input" and "$agentId" filled in) or
//                        error, delayMs, updates: [{ ms, state, turnId?, by: "input"|"agent" }], enable: { method,
//                        result | error }, turnState: { method, result }, exitOnSteer }
//   FAKE_AGENT_SLOW_STEPS how many dots a "slow" prompt streams (50 ms each; default 100)
//   FAKE_AGENT_CONN      a connection-scoped steering extension under the literal key "com.example.engine/steering"
//                        (JSON): { version (what it speaks, default 1), steer: status its steer answer gives
//                        (default accepted), updates: [{ ms, status }] sent per input as session_info_update
//                        (inputIds batched when given at the same ms), atEnd: carried | deferred (what an input
//                        still accepted becomes when the turn ends), returnRefused, crashOnSteer, forgetOnCrash,
//                        numericIds (its input ids are JSON numbers; a return naming one as text is invalid params) }.
//                        See connSteer below.
// A prompt with "permit" asks permission first and says which option came back; "slow" streams for a while
// (and stops on session/cancel); "env" says $FAKE_AGENT_SECRET. Every request goes to $FAKE_AGENT_DIR/log.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const dir = process.env.FAKE_AGENT_DIR || '/tmp/fake-acp-agent'
mkdirSync(dir, { recursive: true })
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sessionsMode = process.env.FAKE_AGENT_SESSIONS || 'load'
const modes = (process.env.FAKE_AGENT_MODES ?? 'careful,edits,yolo').split(',').filter(Boolean)
const models = (process.env.FAKE_AGENT_MODELS ?? '').split(',').filter(Boolean)
const kinds = (process.env.FAKE_AGENT_OPTIONS ?? 'allow_once,allow_always,reject_once').split(',').filter(Boolean)
const configs = (process.env.FAKE_AGENT_CONFIG ?? '').split(';').filter(Boolean).map((c) => {
  const [id, vals] = c.split('=')
  return { id, values: vals.split('|') }
})
const cascade = (process.env.FAKE_AGENT_CASCADE ?? '').split('>')
const file = (id) => join(dir, `session-${id}.json`)
const load = (id) => (existsSync(file(id)) ? JSON.parse(readFileSync(file(id), 'utf8')) : null)
const save = (s) => writeFileSync(file(s.id), JSON.stringify(s))

const steerCfg = process.env.FAKE_AGENT_STEER ? JSON.parse(process.env.FAKE_AGENT_STEER) : null
let session = null
let cancelled = false
const answers = new Map()
let nextAsk = 100

const update = (u) => out({ method: 'session/update', params: { sessionId: session.id, update: u } })
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })

const configOptions = () => configs.map((c) => ({
  id: c.id, name: c.id.toUpperCase(), type: 'select', currentValue: session.config?.[c.id] ?? c.values[0],
  options: c.values.map((v) => ({ value: v, name: v })),
}))

function opened() {
  return {
    ...(configs.length ? { configOptions: configOptions() } : {}),
    ...(modes.length ? { modes: { currentModeId: session.mode ?? modes.at(-1), availableModes: modes.map((id) => ({ id, name: id })) } } : {}),
    ...(models.length ? { models: { currentModelId: models[0], availableModels: models.map((m) => ({ modelId: m, name: m.toUpperCase() })) } } : {}),
  }
}

async function prompt(msg) {
  const text = msg.params.prompt.map((b) => b.text ?? (b.type === 'image' ? '[image]' : '')).join('')
  session.turns = (session.turns ?? 0) + 1
  session.said = [...(session.said ?? []), text]
  // Input it kept for this session's next turn is read first.
  const carried = (session.waiting ?? []).filter((w) => w.status === 'carried').map((w) => w.text)
  session.waiting = (session.waiting ?? []).filter((w) => w.status !== 'carried')
  save(session)
  turn = { id: `t-${session.turns}`, steered: [] }
  let extra = carried.map((t) => ` [carried: ${t}]`).join('')
  if (text.includes('permit')) {
    const call = { toolCallId: 'c1', title: 'rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' } }
    update({ sessionUpdate: 'tool_call', status: 'pending', ...call })
    const options = kinds.map((k) => ({ optionId: `opt-${k}`, name: k === 'allow_always' ? 'Always allow rm' : k, kind: k }))
    const id = nextAsk++
    out({ id, method: 'session/request_permission', params: { sessionId: session.id, toolCall: call, options } })
    const r = await new Promise((res) => answers.set(id, res))
    extra = ` [${r.outcome?.optionId ?? r.outcome?.outcome}]`
  }
  if (text.includes('slow')) {
    for (let i = 0; i < Number(process.env.FAKE_AGENT_SLOW_STEPS || 100); i++) {
      if (cancelled) {
        if (conn) endConnTurn()
        return out({ id: msg.id, result: { stopReason: 'cancelled' } })
      }
      say('.')
      await sleep(50)
    }
  }
  if (text.includes('env')) extra += ` secret=${process.env.FAKE_AGENT_SECRET ?? 'unset'}`
  if (conn) extra += endConnTurn()
  const cfg = configs.length ? `{${configOptions().map((c) => `${c.id}=${c.currentValue}`).join(',')}}` : ''
  say(`${session.mode ?? 'nomode'}${session.model ? `/${session.model}` : ''}${cfg}: ${text.split('\n').at(-1)} (#${session.turns})${extra}`)
  out({ id: msg.id, result: { stopReason: 'end_turn' } })
}

const rl = createInterface({ input: process.stdin })
rl.on('close', () => {
  // A clean stop: the extension lets go of what it kept for the next turn (deferred input it keeps).
  if (conn && session) {
    session.waiting = (session.waiting ?? []).filter((w) => w.status === 'deferred')
    save(session)
  }
})
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(join(dir, 'log.jsonl'), line + '\n')
  if (!msg.method && answers.has(msg.id)) return answers.get(msg.id)(msg.result)
  switch (msg.method) {
    case 'initialize':
      return out({ id: msg.id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-agent', version: '0.1.0' },
        ...(process.env.FAKE_AGENT_INIT_META ? { _meta: JSON.parse(process.env.FAKE_AGENT_INIT_META) } : {}),
        agentCapabilities: {
          ...connCapability(msg.params),
          loadSession: sessionsMode === 'load',
          ...(sessionsMode === 'resume' ? { sessionCapabilities: { resume: {} } } : {}),
          promptCapabilities: { image: process.env.FAKE_AGENT_IMAGES === '1' },
          mcpCapabilities: Object.fromEntries((process.env.FAKE_AGENT_MCP ?? '').split(',').filter(Boolean).map((t) => [t, true])),
        },
      } })
    case 'session/new':
      session = { id: `fs-${randomUUID()}`, cwd: msg.params.cwd }
      save(session)
      return out({ id: msg.id, result: { sessionId: session.id, ...opened() } })
    case 'session/load':
    case 'session/resume': {
      const s = load(msg.params.sessionId)
      if (!s) return out({ id: msg.id, error: { code: -32002, message: 'Resource not found' } })
      session = s
      // A load replays the conversation before answering.
      if (msg.method === 'session/load') for (const t of s.said ?? []) say(`REPLAY ${t}`)
      return out({ id: msg.id, result: opened() })
    }
    case 'session/set_mode':
      if (!modes.includes(msg.params.modeId)) return out({ id: msg.id, error: { code: -32602, message: 'no such mode' } })
      session.mode = msg.params.modeId
      save(session)
      return out({ id: msg.id, result: {} })
    case 'session/set_model':
      if (!models.includes(msg.params.modelId)) return out({ id: msg.id, error: { code: -32602, message: 'no such model' } })
      session.model = msg.params.modelId
      save(session)
      return out({ id: msg.id, result: {} })
    case 'session/set_config_option': {
      const c = configs.find((x) => x.id === msg.params.configId)
      if (!c || !c.values.includes(msg.params.value)) return out({ id: msg.id, error: { code: -32602, message: 'no such option or value' } })
      session.config = { ...session.config, [c.id]: msg.params.value }
      if (cascade[1] && `${c.id}=${msg.params.value}` === cascade[0]) {
        const [k, v] = cascade[1].split('=')
        session.config[k] = v
      }
      save(session)
      return out({ id: msg.id, result: process.env.FAKE_AGENT_BARE_SET === '1' ? {} : { configOptions: configOptions() } })
    }
    case 'session/cancel':
      cancelled = true
      return
    case 'session/prompt':
      return void prompt(msg)
    default:
      if (conn && connSteer(msg)) return
      if (steerCfg && steerAnswer(msg)) return
      if (msg.id !== undefined) out({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } })
  }
})

let steers = 0
/** The steering extension, as FAKE_AGENT_STEER says. True when the message was one of its methods. */
function steerAnswer(msg) {
  const c = steerCfg
  if (c.enable && msg.method === c.enable.method) {
    out(c.enable.error ? { id: msg.id, error: { code: -32000, message: c.enable.error } } : { id: msg.id, result: c.enable.result ?? {} })
    return true
  }
  if (c.turnState && msg.method === c.turnState.method) {
    out({ id: msg.id, result: c.turnState.result ?? {} })
    return true
  }
  if (msg.method !== c.method) return false
  if (c.exitOnSteer) process.exit(3)
  const input = msg.params?.inputId
  const agentId = `ag-${++steers}`
  const fill = (v) => JSON.parse(JSON.stringify(v).replaceAll('$input', String(input)).replaceAll('$agentId', agentId))
  setTimeout(() => {
    out(c.error ? { id: msg.id, error: { code: -32000, message: c.error } } : { id: msg.id, result: fill(c.answer ?? {}) })
  }, c.delayMs ?? 0)
  for (const u of c.updates ?? []) {
    setTimeout(() => out({ method: c.updatesMethod ?? '_test/steer_update', params: { inputId: u.by === 'agent' ? agentId : input, state: u.state, ...(u.turnId ? { turnId: u.turnId } : {}) } }), u.ms ?? 0)
  }
  return true
}

// ---------- a connection-scoped steering extension (FAKE_AGENT_CONN) ----------

const conn = process.env.FAKE_AGENT_CONN ? JSON.parse(process.env.FAKE_AGENT_CONN) : null
const NS = 'com.example.engine/steering'
const connectionId = `conn-${randomUUID()}`
let negotiatedConn = false
/** The running turn: its id and the inputs steered into it. */
let turn = null
const inputs = new Map()
let nextInput = 0

/** Advertised only to a client that opted in through clientCapabilities._meta. */
function connCapability(params) {
  if (!conn) return {}
  const asked = params?.clientCapabilities?._meta?.[NS]
  if (!asked) return {}
  negotiatedConn = asked.version === (conn.version ?? 1)
  return { _meta: { [NS]: { version: conn.version ?? 1, connectionId, retryScope: 'connection', methods: { state: '_example/turn/state', steer: '_example/turn/steer', return: '_example/steers/return' } } } }
}

const info = (status, ids, turnId) => {
  // Logged too, so tests can see what it said.
  appendFileSync(join(dir, 'log.jsonl'), JSON.stringify({ notice: { status, turnId, inputIds: ids } }) + '\n')
  update({ sessionUpdate: 'session_info_update', _meta: { [NS]: { version: 1, status, turnId, inputIds: ids } } })
}

function setStatus(input, status) {
  if (input.status === 'delivered' || input.status === 'returned') return false
  input.status = status
  if (status === 'delivered' && turn && input.turnId === turn.id) turn.steered.push(input.text)
  return true
}

/** The turn ends: what's still only accepted becomes conf.atEnd (carried or deferred); the reply notes what got in. */
function endConnTurn() {
  const t = turn
  for (const input of inputs.values()) {
    if (input.status !== 'accepted' || !conn.atEnd) continue
    input.status = conn.atEnd
    session.waiting = [...(session.waiting ?? []), { inputId: input.id, status: conn.atEnd, text: input.text }]
    save(session)
    info(conn.atEnd, [input.id], input.turnId)
  }
  turn = null
  return t?.steered.length ? t.steered.map((x) => ` [steered: ${x}]`).join('') : ''
}

function connSteer(msg) {
  const methods = ['_example/turn/state', '_example/turn/steer', '_example/steers/return']
  if (!methods.includes(msg.method)) return false
  const p = msg.params ?? {}
  // Unnegotiated, or another connection's id: refused before admission.
  if (!negotiatedConn || p.connectionId !== connectionId) {
    out({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })
    return true
  }
  if (msg.method === '_example/turn/state') {
    out({ id: msg.id, result: { activeTurnId: turn?.id ?? null, waitingInput: (session?.waiting ?? []).filter((w) => w.status === 'carried') } })
    return true
  }
  if (msg.method === '_example/steers/return') {
    // Its ids have one JSON type: the other one is invalid params, as a typed protocol would say.
    if (typeof p.inputId !== (conn.numericIds ? 'number' : 'string')) {
      out({ id: msg.id, error: { code: -32602, message: `Invalid params: inputId must be a ${conn.numericIds ? 'number' : 'string'}` } })
      return true
    }
    const input = inputs.get(p.inputId) ?? (session?.waiting ?? []).find((w) => w.inputId === p.inputId)
    const ok = !conn.returnRefused && input && (input.status === 'deferred' || input.status === 'accepted')
    if (!ok) out({ id: msg.id, result: { returned: [] } })
    else {
      input.status = 'returned'
      session.waiting = (session.waiting ?? []).filter((w) => w.inputId !== p.inputId)
      save(session)
      out({ id: msg.id, result: { returned: [p.inputId] } })
      info('returned', [p.inputId], input.turnId)
    }
    return true
  }
  // A steer.
  const text = (p.prompt ?? []).map((b) => b.text ?? '').join('')
  const refuse = (rejection) => {
    out({ id: msg.id, result: { accepted: false, status: 'rejected', rejection } })
    return true
  }
  if (!turn) return refuse('no_active_turn')
  if (p.expectedTurnId !== turn.id) return refuse('turn_mismatch')
  const input = { id: conn.numericIds ? ++nextInput : `in-${++nextInput}`, text, turnId: turn.id, status: 'accepted' }
  inputs.set(input.id, input)
  if (conn.crashOnSteer) {
    // It dies holding the input: a reopened session lists it, unless it forgot.
    if (!conn.forgetOnCrash) session.waiting = [...(session.waiting ?? []), { inputId: input.id, status: 'carried', text }]
    save(session)
    out({ id: msg.id, result: { accepted: true, status: 'accepted', acceptedTurnId: turn.id, inputId: input.id } })
    process.exit(9)
  }
  const status = conn.steer ?? 'accepted'
  setStatus(input, status)
  out({ id: msg.id, result: { accepted: status !== 'rejected', status, acceptedTurnId: turn.id, inputId: input.id, ...(status === 'rejected' ? { rejection: 'not_accepting' } : {}) } })
  for (const u of conn.updates ?? []) {
    setTimeout(() => {
      // Updates at the same moment go out together, naming every input they cover.
      const due = [...inputs.values()].filter((i) => !i.sent?.includes(u) && i.status !== 'returned')
      if (!due.length) return
      const ids = []
      for (const i of due) {
        i.sent = [...(i.sent ?? []), u]
        if (setStatus(i, u.status)) ids.push(i.id)
      }
      if (ids.length) info(u.status, ids, due[0].turnId)
    }, u.ms ?? 0)
  }
  return true
}
