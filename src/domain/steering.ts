// How an added ACP engine takes messages while a turn runs (steering, issue #26): the definition's
// `steering` block, how it's checked (errors that say how to fix them), how its conditions, templates and
// answers are read, and the state it shows in diagnostics. Pure: no I/O. The keeper (acp-keeper.ts) runs it.
// Issue #28 adds connection-scoped protocols: JSON Pointer paths, metadata in clientCapabilities._meta, a
// connection id from initialize, several inputs per update, input the agent keeps past the turn (carried,
// deferred) and its explicit return (docs/designs/steering-connections.md).

/**
 * What became of one message sent into a running turn. accepted/queued: the agent has it, for this turn;
 * carried: the agent keeps it for its next turn; deferred: the agent won't deliver it and holds it until
 * it's returned. Final: delivered, or Limeade has it back (rejected, returned).
 */
export const STEER_STATES = ['accepted', 'queued', 'carried', 'deferred', 'rejected', 'delivered', 'returned'] as const
export type SteerState = (typeof STEER_STATES)[number]
/** Final states: delivered (the agent has it) or Limeade has it back (rejected, returned). */
export const isFinal = (s: SteerState) => s === 'delivered' || s === 'rejected' || s === 'returned'
/** The agent owns the message, and Limeade must not run it itself. */
export const agentOwns = (s: SteerState | 'sending') => s === 'sending' || !isFinal(s)

/**
 * Whether a message in state `from` may move to `to`: a final state never changes, and nothing goes back
 * to accepted or queued once the agent said more (carried, deferred).
 */
export function canMove(from: SteerState | 'sending', to: SteerState): boolean {
  if (from === to) return false
  if (from === 'sending') return true
  if (isFinal(from)) return false
  if (to === 'accepted' || to === 'queued') return false
  return true
}

/** A condition on an answer: a value at a dot path equals one, is one of several, or is a number in a range. */
export type SteerCondition =
  | { path: string; equals: string | number | boolean | null }
  | { path: string; oneOf: (string | number | boolean | null)[] }
  | { path: string; min?: number; max?: number }

export interface SteerRequestTemplate {
  method: string
  params: Record<string, unknown>
}

export interface SteeringProtocol {
  /** Merged into ACP initialize's _meta. */
  initializeMeta?: Record<string, unknown>
  /** Merged into initialize's clientCapabilities._meta (where some extensions look for the opt-in). */
  clientCapabilitiesMeta?: Record<string, unknown>
  /** Conditions on the initialize result; all must hold. */
  require: SteerCondition[]
  /** Path in the initialize result to this connection's id: the value of $connection. */
  connection?: string
  /** An opt-in request sent once the session is open. */
  enable?: SteerRequestTemplate & { require?: SteerCondition[] }
  /**
   * Asked before each message: is the agent's turn running, and its id. `waiting`: where its answer lists
   * the inputs the agent keeps for its next turn (each item's id at `inputId` within it).
   */
  turnState?: SteerRequestTemplate & { require?: SteerCondition[]; turnId?: string; waiting?: { list: string; inputId?: string } }
  request: SteerRequestTemplate
  response: { state: string; inputId?: string; turnId?: string; map: Record<string, SteerState> }
  /** Notifications that move a message on; `when` picks them out of a shared method (session/update). */
  updates?: { method: string; when?: SteerCondition[]; inputId?: string; inputIds?: string; turnId?: string; state: string; map: Record<string, SteerState> }
  /** Hands a message the agent holds back to Limeade; `returned` lists (or is) the ids it confirms. */
  return?: SteerRequestTemplate & { returned: string }
}

/** Steering as diagnostics show it. invalid: a block that fails its checks (the schema can't express it). */
export type SteeringState = 'off' | 'invalid' | 'configured' | 'negotiated' | 'unsupported' | 'failed'

/** A message whose agent stopped unexpectedly while it held it: checked on that session's next connection. */
export interface HeldSteer {
  messageId: string
  /** The agent's id for it, as the agent gave it (a number stays a number). */
  agentInput: AgentInputId
  /** The agent's session it went to. */
  sessionId: string
  at: string
}

/** The last negotiation, kept per engine (advisory: each turn negotiates for itself). */
export interface SteeringResult {
  state: 'negotiated' | 'unsupported' | 'failed'
  detail?: string
  /** Which block it was for (blockHash): a changed block is "configured" again until it negotiates. */
  hash: string
  at: string
}

/**
 * The standard ACP steering extension (what Claude Code's and Codex's ACP adapters speak), which
 * `capabilities.steering: true` without a block stands for. Only `injected` counts as taken, as before.
 */
export const STANDARD_STEERING: SteeringProtocol = {
  require: [{ path: '_meta.steering.supported', equals: true }],
  request: { method: '_session/steering', params: { sessionId: '$session', prompt: '$prompt', _meta: { steering: { idleBehavior: 'promptRequired' } } } },
  response: { state: 'outcome', map: { injected: 'delivered' } },
}

/** The engine's protocol: its block, the standard one for the old flag, or none. */
export function steeringFor(def: { steering?: SteeringProtocol; capabilities?: { steering?: boolean } }): SteeringProtocol | null {
  if (def.steering) return def.steering
  return def.capabilities?.steering === true ? STANDARD_STEERING : null
}

/** A short stable fingerprint of a block (not a secret: it only tells blocks apart). */
export function blockHash(p: SteeringProtocol): string {
  const s = JSON.stringify(p)
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

/**
 * The keys of a path: a JSON Pointer (RFC 6901: starts with "/", ~1 is "/", ~0 is "~"), so literal keys with
 * dots and slashes can be named; otherwise a dot path ("_meta.steering.version").
 */
export function pathKeys(path: string): string[] {
  if (path === '') return []
  if (path.startsWith('/')) return path.slice(1).split('/').map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'))
  return path.split('.')
}

/** The value at a path (pathKeys); undefined when it isn't there. */
export function valueAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj
  for (const k of pathKeys(path)) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
}

/**
 * An agent's id for an input, as it gave it: text or a number. Sent back as it came (issue #29: a protocol may
 * want a JSON number); compared by idKey, so 1 and "1" name the same input.
 */
export type AgentInputId = string | number
/** The comparison key of an agent's id. */
export const idKey = (id: AgentInputId) => String(id)

/** Agent ids at a path, with their JSON type kept: a list of them, or one; empty when there are none. */
export function agentIdsAt(obj: unknown, path: string): AgentInputId[] {
  const v = valueAt(obj, path)
  const one = (x: unknown): AgentInputId | null => (typeof x === 'string' && x) || (typeof x === 'number' && Number.isFinite(x) ? x : null)
  return (Array.isArray(v) ? v.map(one) : [one(v)]).filter((x): x is AgentInputId => x !== null)
}

/** Ids at a path as comparison keys (idKey): a list of them, or one; empty when there are none. */
export function idsAt(obj: unknown, path: string): string[] {
  return agentIdsAt(obj, path).map(idKey)
}

/** The ids of the inputs the agent keeps for its next turn, from a turnState answer. */
export function waitingIds(answer: unknown, w: { list: string; inputId?: string }): string[] {
  const v = valueAt(answer, w.list)
  if (!Array.isArray(v)) return []
  return v.flatMap((item) => (w.inputId ? idsAt(item, w.inputId) : idsAt([item], '/0')))
}

/** A value in a diagnostic: scalars as they are, unless they look like a secret; never objects. */
function shown(v: unknown): string {
  if (v === undefined) return 'missing'
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v)
  if (typeof v === 'string') return v.length > 40 || looksLikeKey(v) ? 'a value that isn\'t shown' : JSON.stringify(v)
  return Array.isArray(v) ? 'a list' : 'an object'
}
const looksLikeKey = (v: string) => /^(sk-|sk_|ghp_|gho_|github_pat_|xox[abp]-|AIza|glpat-|hf_)/.test(v) || (v.length >= 24 && /[A-Za-z]/.test(v) && /\d/.test(v) && !/\s/.test(v))

/** Why a condition doesn't hold ("_meta.steering.version is 3, needs 1–2"), or null when it does. */
export function conditionProblem(c: SteerCondition, answer: unknown): string | null {
  const v = valueAt(answer, c.path)
  if ('equals' in c) return v === c.equals ? null : `${c.path} is ${shown(v)}, needs ${JSON.stringify(c.equals)}`
  if ('oneOf' in c) return c.oneOf.includes(v as never) ? null : `${c.path} is ${shown(v)}, needs one of ${c.oneOf.map((x) => JSON.stringify(x)).join(', ')}`
  const range = c.min !== undefined && c.max !== undefined ? (c.min === c.max ? `${c.min}` : `${c.min}–${c.max}`) : c.min !== undefined ? `${c.min} or more` : `${c.max} or less`
  if (typeof v !== 'number') return `${c.path} is ${shown(v)}, needs a number ${range}`
  if ((c.min !== undefined && v < c.min) || (c.max !== undefined && v > c.max)) return `${c.path} is ${v}, needs ${range}`
  return null
}

/** The first condition that doesn't hold, in words; null when all do. */
export function conditionsProblem(cs: readonly SteerCondition[] | undefined, answer: unknown): string | null {
  for (const c of cs ?? []) {
    const why = conditionProblem(c, answer)
    if (why) return why
  }
  return null
}

/** Values for the placeholders. */
export interface SteerValues {
  session: string
  prompt?: unknown[]
  input?: string
  turn?: string
  /** This connection's id (protocol.connection). */
  connection?: string
  /** A fresh id for this request. */
  request?: string
  /** The agent's id for the input (else Limeade's), in the JSON type the agent gave it. */
  agentInput?: AgentInputId
}

/** A template with its placeholders ("$session", "$prompt", "$input", "$turn", "$connection", "$request", "$agentInput") filled in. */
export function fillTemplate(t: unknown, v: SteerValues): unknown {
  if (typeof t === 'string') {
    if (t === '$session') return v.session
    if (t === '$prompt') return v.prompt
    if (t === '$input') return v.input
    if (t === '$turn') return v.turn
    if (t === '$connection') return v.connection
    if (t === '$request') return v.request
    if (t === '$agentInput') return v.agentInput ?? v.input
    return t
  }
  if (Array.isArray(t)) return t.map((x) => fillTemplate(x, v))
  if (t && typeof t === 'object') return Object.fromEntries(Object.entries(t).map(([k, x]) => [k, fillTemplate(x, v)]))
  return t
}

/** The agent's word at `path`, as a state; unknown words are `rejected` (Limeade keeps the message). */
export function readState(answer: unknown, path: string, map: Record<string, SteerState>): { state: SteerState; word: string; known: boolean } {
  const raw = valueAt(answer, path)
  const word = typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : ''
  const state = Object.hasOwn(map, word) ? map[word]! : undefined
  return state ? { state, word, known: true } : { state: 'rejected', word, known: false }
}

// ---------- negotiating (shared by a turn's keeper and the connection test) ----------

/** initialize's params with the block's metadata where it says. */
export function initializeParams(p: SteeringProtocol | null | undefined, clientCapabilities: Record<string, unknown>): Record<string, unknown> {
  const caps = p?.clientCapabilitiesMeta
    ? { ...clientCapabilities, _meta: { ...((clientCapabilities._meta as Record<string, unknown>) ?? {}), ...p.clientCapabilitiesMeta } }
    : clientCapabilities
  return { protocolVersion: 1, ...(p?.initializeMeta ? { _meta: p.initializeMeta } : {}), clientCapabilities: caps }
}

export interface Negotiated {
  state: 'negotiated' | 'unsupported' | 'failed'
  detail?: string
  /** This connection's id, when the block names one. */
  connection?: string
}

/**
 * Negotiates a block on one connection, once its session is open: the initialize conditions, the
 * connection's id, then the opt-in. `ask` sends a request (an error rejects with {message}).
 */
export async function negotiate(p: SteeringProtocol, init: unknown, session: string, ask: (method: string, params: unknown) => Promise<unknown>): Promise<Negotiated> {
  const unmet = conditionsProblem(p.require, init)
  if (unmet) return { state: 'unsupported', detail: unmet }
  let connection: string | undefined
  if (p.connection) {
    const v = valueAt(init, p.connection)
    if (typeof v !== 'string' || !v) return { state: 'unsupported', detail: `${p.connection} is ${v === undefined ? 'missing' : 'not an id'}, needs this connection's id` }
    connection = v
  }
  if (p.enable) {
    try {
      const r = await ask(p.enable.method, fillTemplate(p.enable.params ?? {}, { session, ...(connection ? { connection } : {}), request: 'enable-1' }))
      const why = conditionsProblem(p.enable.require, r)
      if (why) return { state: 'unsupported', detail: `${p.enable.method}: ${why}` }
    } catch (err) {
      return { state: 'failed', detail: `${p.enable.method}: ${String((err as { message?: string }).message ?? err).slice(0, 200)}` }
    }
  }
  return { state: 'negotiated', ...(connection ? { connection } : {}) }
}

/** A steering extension the agent advertises in initialize (a _meta key that mentions steering), for "off". */
export function advertisedSteering(agentCapabilities: unknown, init?: unknown): string | null {
  for (const where of [agentCapabilities, init]) {
    const meta = (where as { _meta?: unknown } | null)?._meta
    if (meta && typeof meta === 'object') for (const k of Object.keys(meta)) if (/steer/i.test(k)) return k
  }
  return null
}

// ---------- checking a block ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const METHOD = /^_?[A-Za-z][A-Za-z0-9_]*([/.][A-Za-z_][A-Za-z0-9_]*)*$/
const PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/
/** A JSON Pointer: "/" then keys; a "~" only as ~0 or ~1. */
const POINTER = /^(\/([^~/]|~[01])*)+$/
/** ACP's own methods: steering goes through the agent's extension method, never one of these. */
const ACP_METHODS = new Set([
  'initialize', 'authenticate', 'session/new', 'session/load', 'session/resume', 'session/prompt', 'session/cancel', 'session/set_mode',
  'session/set_model', 'session/set_config_option', 'session/request_permission', 'session/update', 'session/list',
])
const PLACEHOLDERS = ['$session', '$prompt', '$input', '$turn', '$connection', '$request', '$agentInput']
const BLOCK_KEYS = ['initializeMeta', 'clientCapabilitiesMeta', 'require', 'connection', 'enable', 'turnState', 'request', 'response', 'updates', 'return']

type Err = (path: string, message: string) => void

function unknownKeys(o: Record<string, unknown>, known: readonly string[], path: string, err: Err) {
  for (const k of Object.keys(o)) if (!known.includes(k)) err(`${path}.${k}`, `unknown field '${k}': ${path} has ${known.join(', ')}`)
}

function checkMethod(v: unknown, path: string, err: Err) {
  if (typeof v !== 'string' || !v) return err(path, 'the JSON-RPC method name, like "_session/steering"')
  if (ACP_METHODS.has(v) || v.startsWith('fs/') || v.startsWith('terminal/')) return err(path, `can't be ${v}: that's ACP's own. Use the agent's extension method (usually starting with _)`)
  if (!METHOD.test(v)) err(path, `'${v}' isn't a method name: letters, digits and _, parts joined by / or ., like "_session/steering"`)
}

function checkPath(v: unknown, path: string, err: Err) {
  if (typeof v === 'string' && v.startsWith('/')) {
    if (!POINTER.test(v)) err(path, `'${v}' isn't a JSON Pointer: write "~1" for a / inside a key and "~0" for a ~, like "/agentCapabilities/_meta/com.example~1steering/version"`)
    return
  }
  if (typeof v !== 'string' || !PATH.test(v)) err(path, 'a dot path into the answer, like "_meta.steering.supported", or a JSON Pointer for keys with dots or slashes, like "/_meta/com.example~1steering/version"')
}

function checkConditions(v: unknown, path: string, err: Err, needOne: boolean) {
  if (!Array.isArray(v)) return err(path, 'a list of conditions, like [{"path": "_meta.steering.supported", "equals": true}]')
  if (needOne && !v.length) err(path, 'give at least one condition the agent must meet (what it advertises), so steering is never on by assumption')
  v.forEach((c, i) => {
    const p = `${path}.${i}`
    if (!isObj(c)) return err(p, 'a condition is {"path": …, "equals": …}, {"path": …, "oneOf": […]} or {"path": …, "min": …, "max": …}')
    unknownKeys(c, ['path', 'equals', 'oneOf', 'min', 'max'], p, err)
    checkPath(c.path, `${p}.path`, err)
    const kinds = [('equals' in c) && 'equals', ('oneOf' in c) && 'oneOf', ('min' in c || 'max' in c) && 'range'].filter(Boolean)
    if (kinds.length !== 1) return err(p, 'give exactly one of "equals", "oneOf", or "min"/"max"')
    const scalar = (x: unknown) => x === null || ['string', 'number', 'boolean'].includes(typeof x)
    if ('equals' in c && !scalar(c.equals)) err(`${p}.equals`, 'a single value: text, a number, true, false or null')
    if ('oneOf' in c && (!Array.isArray(c.oneOf) || !c.oneOf.length || !c.oneOf.every(scalar))) err(`${p}.oneOf`, 'a list of values, like [1, 2]')
    for (const k of ['min', 'max']) if (k in c && typeof c[k] !== 'number') err(`${p}.${k}`, 'a number')
  })
}

/** Placeholders a template uses, and strings that look like one but aren't. */
function placeholdersIn(t: unknown, path: string, err: Err, found: string[] = []): string[] {
  if (typeof t === 'string') {
    if (PLACEHOLDERS.includes(t)) found.push(t)
    else if (t.startsWith('$')) err(path, `'${t}' isn't a placeholder: use ${PLACEHOLDERS.join(', ')} as the whole value`)
    else if (/\$(session|prompt|input|turn|connection|request|agentInput)\b/.test(t)) err(path, 'a placeholder must be the whole value, not inside other text')
  } else if (Array.isArray(t)) t.forEach((x, i) => placeholdersIn(x, `${path}.${i}`, err, found))
  else if (isObj(t)) for (const [k, x] of Object.entries(t)) placeholdersIn(x, `${path}.${k}`, err, found)
  return found
}

function checkTemplate(v: unknown, path: string, err: Err, secrets: (o: unknown, path: string) => void, extra: string[]): string[] {
  if (!isObj(v)) {
    err(path, 'an object, like {"method": "_session/steering", "params": {"sessionId": "$session"}}')
    return []
  }
  unknownKeys(v, ['method', 'params', ...extra], path, err)
  checkMethod(v.method, `${path}.method`, err)
  if (v.params === undefined) return []
  if (!isObj(v.params)) {
    err(`${path}.params`, 'params is an object')
    return []
  }
  secrets(v.params, `${path}.params`)
  return placeholdersIn(v.params, `${path}.params`, err)
}

function checkMap(v: unknown, path: string, err: Err): SteerState[] {
  if (!isObj(v) || !Object.keys(v).length) {
    err(path, `maps the agent's words to states, like {"injected": "delivered", "busy": "rejected"} (states: ${STEER_STATES.join(', ')})`)
    return []
  }
  const out: SteerState[] = []
  for (const [k, s] of Object.entries(v)) {
    if (!(STEER_STATES as readonly unknown[]).includes(s)) err(`${path}.${k}`, `'${String(s)}' isn't a state: use ${STEER_STATES.join(', ')}`)
    else out.push(s as SteerState)
  }
  return out
}

/**
 * Problems with a `steering` block. `secrets` reports secret-looking values (the definition's own check).
 * Errors only: a block with any of them is never used.
 */
export function steeringProblems(raw: unknown, secrets: (o: unknown, path: string) => void): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = []
  const err: Err = (path, message) => out.push({ path, message })
  if (!isObj(raw)) {
    err('steering', 'steering is an object with at least "require", "request" and "response" (see the limeade-agents skill)')
    return out
  }
  unknownKeys(raw, BLOCK_KEYS, 'steering', err)
  for (const k of ['initializeMeta', 'clientCapabilitiesMeta'] as const) {
    if (raw[k] === undefined) continue
    const where = k === 'initializeMeta' ? "initialize's _meta" : "initialize's clientCapabilities._meta"
    if (!isObj(raw[k])) err(`steering.${k}`, `an object, merged into ${where}`)
    else {
      secrets(raw[k], `steering.${k}`)
      if (placeholdersIn(raw[k], `steering.${k}`, err).length) err(`steering.${k}`, 'no placeholders here: nothing is known yet when initialize is sent')
    }
  }
  if (raw.require === undefined) err('steering.require', 'say what the agent must advertise in initialize, like [{"path": "_meta.steering.supported", "equals": true}]')
  else checkConditions(raw.require, 'steering.require', err, true)
  const conn = raw.connection !== undefined
  if (conn) checkPath(raw.connection, 'steering.connection', err)
  /** Placeholders a template may use besides $session (and $connection when the block names one). */
  const only = (used: string[], path: string, allowed: string[]) => {
    const ok = ['$session', ...(conn ? ['$connection'] : []), ...allowed]
    const bad = [...new Set(used.filter((p) => !ok.includes(p)))]
    if (bad.includes('$connection')) err(path, '"$connection" needs steering.connection, which says where initialize gives this connection\'s id')
    const rest = bad.filter((p) => p !== '$connection')
    if (rest.length) err(path, `${rest.join(', ')} can't be used here: use ${ok.join(', ')}`)
  }
  let turn = false
  if (raw.enable !== undefined) {
    only(checkTemplate(raw.enable, 'steering.enable', err, secrets, ['require']), 'steering.enable.params', ['$request'])
    if (isObj(raw.enable) && raw.enable.require !== undefined) checkConditions(raw.enable.require, 'steering.enable.require', err, false)
  }
  let waitingList = false
  if (raw.turnState !== undefined) {
    only(checkTemplate(raw.turnState, 'steering.turnState', err, secrets, ['require', 'turnId', 'waiting']), 'steering.turnState.params', ['$input', '$request'])
    if (isObj(raw.turnState)) {
      if (raw.turnState.require !== undefined) checkConditions(raw.turnState.require, 'steering.turnState.require', err, false)
      if (raw.turnState.turnId !== undefined) {
        checkPath(raw.turnState.turnId, 'steering.turnState.turnId', err)
        turn = true
      }
      const w = raw.turnState.waiting
      if (w !== undefined) {
        if (!isObj(w)) err('steering.turnState.waiting', 'where the answer lists the inputs the agent keeps for its next turn, like {"list": "/waitingInput", "inputId": "/inputId"}')
        else {
          unknownKeys(w, ['list', 'inputId'], 'steering.turnState.waiting', err)
          checkPath(w.list, 'steering.turnState.waiting.list', err)
          if (w.inputId !== undefined) checkPath(w.inputId, 'steering.turnState.waiting.inputId', err)
          waitingList = true
        }
      }
    }
  }
  let usesInput = false
  if (raw.request === undefined) err('steering.request', 'the steer request, like {"method": "_session/steering", "params": {"sessionId": "$session", "prompt": "$prompt"}}')
  else {
    const used = checkTemplate(raw.request, 'steering.request', err, secrets, [])
    const prompts = used.filter((p) => p === '$prompt').length
    if (prompts !== 1) err('steering.request.params', `put "$prompt" (the message) in exactly once${prompts ? `, not ${prompts} times` : ''}`)
    if (!used.includes('$session')) err('steering.request.params', 'put "$session" in, so the message goes to this session only')
    if (used.includes('$turn') && !turn) err('steering.request.params', '"$turn" needs steering.turnState.turnId, which says where the turn\'s id comes from')
    only(used.filter((p) => p !== '$turn'), 'steering.request.params', ['$prompt', '$input', '$request'])
    usesInput = used.includes('$input')
  }
  let states: SteerState[] = []
  let agentId = false
  if (raw.response === undefined) err('steering.response', 'how to read the answer, like {"state": "outcome", "map": {"injected": "delivered"}}')
  else if (!isObj(raw.response)) err('steering.response', 'an object with "state" (a path) and "map"')
  else {
    unknownKeys(raw.response, ['state', 'inputId', 'turnId', 'map'], 'steering.response', err)
    checkPath(raw.response.state, 'steering.response.state', err)
    if (raw.response.inputId !== undefined) {
      checkPath(raw.response.inputId, 'steering.response.inputId', err)
      agentId = true
    }
    if (raw.response.turnId !== undefined) checkPath(raw.response.turnId, 'steering.response.turnId', err)
    states = checkMap(raw.response.map, 'steering.response.map', err)
    if (states.length && !states.some((s) => s === 'delivered' || !isFinal(s))) {
      err('steering.response.map', 'no word maps to delivered, accepted, queued, carried or deferred, so no message could ever be taken in')
    }
  }
  const waits = states.some((s) => !isFinal(s))
  if (raw.updates !== undefined) {
    if (!isObj(raw.updates)) err('steering.updates', 'an object with "method", "inputId" (or "inputIds"), "state" and "map"')
    else {
      unknownKeys(raw.updates, ['method', 'when', 'inputId', 'inputIds', 'turnId', 'state', 'map'], 'steering.updates', err)
      if (typeof raw.updates.method !== 'string' || !METHOD.test(raw.updates.method)) err('steering.updates.method', 'the notification\'s method name, like "_session/steering_update"')
      if (raw.updates.when !== undefined) checkConditions(raw.updates.when, 'steering.updates.when', err, false)
      if ((raw.updates.inputId === undefined) === (raw.updates.inputIds === undefined)) err('steering.updates.inputId', 'give one of "inputId" (a path to the id) or "inputIds" (a path to a list of ids)')
      if (raw.updates.inputId !== undefined) checkPath(raw.updates.inputId, 'steering.updates.inputId', err)
      if (raw.updates.inputIds !== undefined) checkPath(raw.updates.inputIds, 'steering.updates.inputIds', err)
      checkPath(raw.updates.state, 'steering.updates.state', err)
      if (raw.updates.turnId !== undefined) checkPath(raw.updates.turnId, 'steering.updates.turnId', err)
      const ups = checkMap(raw.updates.map, 'steering.updates.map', err)
      states = [...states, ...ups]
      if (ups.length && !ups.some(isFinal)) err('steering.updates.map', 'updates must be able to settle a message: map at least one word to delivered, rejected or returned')
      if (!usesInput && !agentId) err('steering.updates.inputId', 'updates can\'t be matched to a message: put "$input" in request.params, or give response.inputId (the agent\'s own id)')
    }
  } else if (waits) err('steering.updates', 'the answer can be accepted, queued, carried or deferred, which isn\'t final: give "updates" (the notifications that say delivered or returned), or map those words to delivered')
  if (raw.return !== undefined) {
    only(checkTemplate(raw.return, 'steering.return', err, secrets, ['returned']), 'steering.return.params', ['$input', '$agentInput', '$request'])
    if (isObj(raw.return)) {
      if (raw.return.returned === undefined) err('steering.return.returned', 'where the answer lists the ids it handed back, like "/returned"')
      else checkPath(raw.return.returned, 'steering.return.returned', err)
    }
  }
  if (states.includes('deferred') && raw.return === undefined) err('steering.return', 'a message can be deferred (the agent holds it until it\'s returned): give "return", the request that hands it back')
  if (states.includes('carried') && !waitingList) err('steering.turnState.waiting', 'a message can be carried (kept for the agent\'s next turn): give turnState.waiting, where the agent lists what it keeps, so it can be checked after a crash')
  return out
}
