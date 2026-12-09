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
  save(session)
  let extra = ''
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
      if (cancelled) return out({ id: msg.id, result: { stopReason: 'cancelled' } })
      say('.')
      await sleep(50)
    }
  }
  if (text.includes('env')) extra += ` secret=${process.env.FAKE_AGENT_SECRET ?? 'unset'}`
  const cfg = configs.length ? `{${configOptions().map((c) => `${c.id}=${c.currentValue}`).join(',')}}` : ''
  say(`${session.mode ?? 'nomode'}${session.model ? `/${session.model}` : ''}${cfg}: ${text.split('\n').at(-1)} (#${session.turns})${extra}`)
  out({ id: msg.id, result: { stopReason: 'end_turn' } })
}

createInterface({ input: process.stdin }).on('line', (line) => {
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
