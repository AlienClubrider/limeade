// How an added ACP engine takes messages while a turn runs (steering, issue #26): the definition's
// `steering` block, how it's checked (errors that say how to fix them), how its conditions, templates and
// answers are read, and the state it shows in diagnostics. Pure: no I/O. The keeper (acp-keeper.ts) runs it.

/** What became of one message sent into a running turn. */
export const STEER_STATES = ['accepted', 'queued', 'rejected', 'delivered', 'returned'] as const
export type SteerState = (typeof STEER_STATES)[number]
/** Final states: delivered (the agent has it) or Limeade has it back (rejected, returned). */
export const isFinal = (s: SteerState) => s === 'delivered' || s === 'rejected' || s === 'returned'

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
  /** Conditions on the initialize result; all must hold. */
  require: SteerCondition[]
  /** An opt-in request sent once the session is open. */
  enable?: SteerRequestTemplate & { require?: SteerCondition[] }
  /** Asked before each message: is the agent's turn running, and its id. */
  turnState?: SteerRequestTemplate & { require?: SteerCondition[]; turnId?: string }
  request: SteerRequestTemplate
  response: { state: string; inputId?: string; map: Record<string, SteerState> }
  updates?: { method: string; inputId: string; turnId?: string; state: string; map: Record<string, SteerState> }
}

/** Steering as diagnostics show it. */
export type SteeringState = 'off' | 'configured' | 'negotiated' | 'unsupported' | 'failed'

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

/** The value at a dot path ("_meta.steering.version"); undefined when it isn't there. */
export function valueAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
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
}

/** A template with its placeholders ("$session", "$prompt", "$input", "$turn") filled in. */
export function fillTemplate(t: unknown, v: SteerValues): unknown {
  if (typeof t === 'string') {
    if (t === '$session') return v.session
    if (t === '$prompt') return v.prompt
    if (t === '$input') return v.input
    if (t === '$turn') return v.turn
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

// ---------- checking a block ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const METHOD = /^_?[A-Za-z][A-Za-z0-9_]*([/.][A-Za-z_][A-Za-z0-9_]*)*$/
const PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/
/** ACP's own methods: steering goes through the agent's extension method, never one of these. */
const ACP_METHODS = new Set([
  'initialize', 'authenticate', 'session/new', 'session/load', 'session/resume', 'session/prompt', 'session/cancel', 'session/set_mode',
  'session/set_model', 'session/set_config_option', 'session/request_permission', 'session/update', 'session/list',
])
const PLACEHOLDERS = ['$session', '$prompt', '$input', '$turn']
const BLOCK_KEYS = ['initializeMeta', 'require', 'enable', 'turnState', 'request', 'response', 'updates']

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
  if (typeof v !== 'string' || !PATH.test(v)) err(path, 'a dot path into the answer, like "_meta.steering.supported"')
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
    else if (/\$(session|prompt|input|turn)\b/.test(t)) err(path, 'a placeholder must be the whole value, not inside other text')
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

function checkMap(v: unknown, path: string, err: Err, finalOnly: boolean): SteerState[] {
  if (!isObj(v) || !Object.keys(v).length) {
    err(path, `maps the agent's words to states, like {"injected": "delivered", "busy": "rejected"} (states: ${STEER_STATES.join(', ')})`)
    return []
  }
  const out: SteerState[] = []
  for (const [k, s] of Object.entries(v)) {
    if (!(STEER_STATES as readonly unknown[]).includes(s)) err(`${path}.${k}`, `'${String(s)}' isn't a state: use ${STEER_STATES.join(', ')}`)
    else if (finalOnly && !isFinal(s as SteerState)) err(`${path}.${k}`, `updates settle a message: use delivered, rejected or returned, not ${String(s)}`)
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
  if (raw.initializeMeta !== undefined) {
    if (!isObj(raw.initializeMeta)) err('steering.initializeMeta', 'an object, merged into initialize\'s _meta')
    else {
      secrets(raw.initializeMeta, 'steering.initializeMeta')
      if (placeholdersIn(raw.initializeMeta, 'steering.initializeMeta', err).length) err('steering.initializeMeta', 'no placeholders here: nothing is known yet when initialize is sent')
    }
  }
  if (raw.require === undefined) err('steering.require', 'say what the agent must advertise in initialize, like [{"path": "_meta.steering.supported", "equals": true}]')
  else checkConditions(raw.require, 'steering.require', err, true)
  let turn = false
  if (raw.enable !== undefined) {
    const used = checkTemplate(raw.enable, 'steering.enable', err, secrets, ['require'])
    if (used.some((p) => p !== '$session')) err('steering.enable.params', 'only $session can be used here')
    if (isObj(raw.enable) && raw.enable.require !== undefined) checkConditions(raw.enable.require, 'steering.enable.require', err, false)
  }
  if (raw.turnState !== undefined) {
    const used = checkTemplate(raw.turnState, 'steering.turnState', err, secrets, ['require', 'turnId'])
    if (used.some((p) => p !== '$session' && p !== '$input')) err('steering.turnState.params', 'only $session and $input can be used here')
    if (isObj(raw.turnState)) {
      if (raw.turnState.require !== undefined) checkConditions(raw.turnState.require, 'steering.turnState.require', err, false)
      if (raw.turnState.turnId !== undefined) {
        checkPath(raw.turnState.turnId, 'steering.turnState.turnId', err)
        turn = true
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
    usesInput = used.includes('$input')
  }
  let waits = false
  let agentId = false
  if (raw.response === undefined) err('steering.response', 'how to read the answer, like {"state": "outcome", "map": {"injected": "delivered"}}')
  else if (!isObj(raw.response)) err('steering.response', 'an object with "state" (a path) and "map"')
  else {
    unknownKeys(raw.response, ['state', 'inputId', 'map'], 'steering.response', err)
    checkPath(raw.response.state, 'steering.response.state', err)
    if (raw.response.inputId !== undefined) {
      checkPath(raw.response.inputId, 'steering.response.inputId', err)
      agentId = true
    }
    const states = checkMap(raw.response.map, 'steering.response.map', err, false)
    if (states.length && !states.includes('delivered') && !states.includes('accepted') && !states.includes('queued')) {
      err('steering.response.map', 'no word maps to delivered, accepted or queued, so no message could ever be taken in')
    }
    waits = states.includes('accepted') || states.includes('queued')
  }
  if (raw.updates !== undefined) {
    if (!isObj(raw.updates)) err('steering.updates', 'an object with "method", "inputId", "state" and "map"')
    else {
      unknownKeys(raw.updates, ['method', 'inputId', 'turnId', 'state', 'map'], 'steering.updates', err)
      if (typeof raw.updates.method !== 'string' || !METHOD.test(raw.updates.method)) err('steering.updates.method', 'the notification\'s method name, like "_session/steering_update"')
      checkPath(raw.updates.inputId, 'steering.updates.inputId', err)
      checkPath(raw.updates.state, 'steering.updates.state', err)
      if (raw.updates.turnId !== undefined) checkPath(raw.updates.turnId, 'steering.updates.turnId', err)
      checkMap(raw.updates.map, 'steering.updates.map', err, true)
      if (!usesInput && !agentId) err('steering.updates.inputId', 'updates can\'t be matched to a message: put "$input" in request.params, or give response.inputId (the agent\'s own id)')
    }
  } else if (waits) err('steering.updates', 'the answer can be accepted or queued, which isn\'t final: give "updates" (the notifications that say delivered or returned), or map those words to delivered')
  return out
}
