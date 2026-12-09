// Agents added by configuration (Settings › Agents): the editing form <-> the agent definition, and the words
// the pages use for an agent's state, what it can do and its connection test. No DOM here.
'use strict'
;(function () {
  /** What each capability is called, in the order the agent page lists them. */
  const CAPS = [
    ['streaming', 'Shows the reply as it’s written'],
    ['cancel', 'Can be stopped mid-turn'],
    ['sessions', 'Keeps its sessions'],
    ['restartSafe', 'Keeps going through a Limeade restart'],
    ['images', 'Sees photos'],
    ['modes', 'Modes (Ask, Accept edits, Auto, Plan)'],
    ['modelChoice', 'Choice of model'],
    ['steering', 'Takes messages mid-turn'],
  ]
  const APP_MODES = [['ask', 'Ask'], ['acceptEdits', 'Accept edits'], ['auto', 'Auto'], ['plan', 'Plan']]
  const STEPS = { config: 'Definition', start: 'Start', initialize: 'Handshake', session: 'New session', steering: 'Messages mid-turn', prompt: 'Reply' }
  /** The fields the form edits; everything else in a definition is kept as it is. */
  const FORM_KEYS = ['id', 'name', 'transport', 'command', 'args', 'adapter', 'cwd', 'env', 'models', 'modes']

  /** "Gemini CLI" -> "gemini-cli": a valid id (lowercase letters, digits, dashes, starting with a letter). */
  function idFromName(name) {
    const id = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '')
    return id.slice(0, 32).replace(/-+$/, '')
  }

  /** `--acp --model "x y"` -> ['--acp', '--model', 'x y']. Quotes group; a backslash keeps the next character. */
  function splitArgs(text) {
    const out = []
    let cur = null
    let quote = null
    const s = String(text || '')
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (c === '\\' && i + 1 < s.length) { cur = (cur ?? '') + s[++i]; continue }
      if (quote) { if (c === quote) quote = null; else cur += c; continue }
      if (c === '"' || c === "'") { quote = c; cur = cur ?? ''; continue }
      if (/\s/.test(c)) { if (cur !== null) { out.push(cur); cur = null } continue }
      cur = (cur ?? '') + c
    }
    if (cur !== null) out.push(cur)
    return out
  }
  function joinArgs(args) {
    return (args || []).map((a) => (a === '' || /[\s"'\\]/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)).join(' ')
  }

  /** One NAME=value a line. Lines without "=" come back in `bad`. */
  function textToEnv(text) {
    const env = {}
    const bad = []
    for (const line of String(text || '').split('\n')) {
      const t = line.trim()
      if (!t) continue
      const at = t.indexOf('=')
      if (at < 1) { bad.push(t); continue }
      env[t.slice(0, at).trim()] = t.slice(at + 1).trim()
    }
    return { env, bad }
  }
  const envToText = (env) => Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n')

  /** One model a line: "id" or "id | Label". */
  function textToModels(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [id, ...rest] = l.split('|')
      const label = rest.join('|').trim()
      return label ? { id: id.trim(), label } : { id: id.trim() }
    })
  }
  const modelsToText = (models) => (models || []).map((m) => (m.label && m.label !== m.id ? `${m.id} | ${m.label}` : m.id)).join('\n')

  /** A mode's settings as one line: `approval=manual sandbox="read only"`. Items without "=" come back in `bad`. */
  function textToConfig(text) {
    const config = {}
    const bad = []
    for (const item of splitArgs(text)) {
      const at = item.indexOf('=')
      if (at < 1) { bad.push(item); continue }
      config[item.slice(0, at)] = item.slice(at + 1)
    }
    return { config, bad }
  }
  const configToText = (config) => joinArgs(Object.entries(config || {}).map(([k, v]) => `${k}=${v}`))

  /** The form's fields, as text, from a definition (or a blank one for a new agent). */
  function formFrom(def) {
    const d = def || {}
    const modes = {}
    const modeConfig = {}
    for (const [k] of APP_MODES) {
      const v = d.modes && d.modes[k]
      modes[k] = typeof v === 'string' ? v : (v && typeof v.mode === 'string' ? v.mode : '')
      modeConfig[k] = v && typeof v === 'object' && v.config && typeof v.config === 'object' ? configToText(v.config) : ''
    }
    return {
      name: typeof d.name === 'string' ? d.name : '',
      id: typeof d.id === 'string' ? d.id : '',
      transport: d.transport === 'adapter' ? 'adapter' : 'acp',
      command: typeof d.command === 'string' ? d.command : '',
      args: Array.isArray(d.args) ? joinArgs(d.args.map(String)) : '',
      adapter: typeof d.adapter === 'string' ? d.adapter : '',
      cwd: typeof d.cwd === 'string' && d.cwd !== 'chat' ? d.cwd : '',
      env: d.env && typeof d.env === 'object' ? envToText(d.env) : '',
      models: Array.isArray(d.models) ? modelsToText(d.models) : '',
      modes,
      modeConfig,
    }
  }

  /**
   * The definition with the form's fields written in. Fields the form doesn't show (instructions, config, …)
   * stay as they were; an empty optional field is left out; switching transport drops the other one's fields.
   */
  function applyForm(def, form) {
    const out = { ...(def || {}) }
    const set = (k, v) => { if (v === undefined) delete out[k]; else out[k] = v }
    set('id', form.id.trim() || undefined)
    set('name', form.name.trim() || undefined)
    set('transport', form.transport)
    if (form.transport === 'acp') {
      set('command', form.command.trim() || undefined)
      const args = splitArgs(form.args)
      set('args', args.length ? args : undefined)
      set('adapter', undefined)
      set('options', undefined)
    } else {
      set('adapter', form.adapter.trim() || undefined)
      set('command', undefined)
      set('args', undefined)
    }
    set('cwd', form.cwd.trim() || undefined)
    const { env } = textToEnv(form.env)
    set('env', Object.keys(env).length ? env : undefined)
    // A model still listed keeps what the form doesn't show (its hint).
    const before = new Map((Array.isArray(out.models) ? out.models : []).filter((m) => m && typeof m === 'object').map((m) => [m.id, m]))
    const models = textToModels(form.models).map((m) => {
      const was = before.get(m.id)
      if (!was) return m
      const keep = { ...was, ...m }
      if (!m.label) delete keep.label
      return keep
    })
    set('models', models.length ? models : undefined)
    // A mode with settings is {mode, config}; with only a mode id it stays the plain string it always was.
    const modes = {}
    for (const [k] of APP_MODES) {
      const id = (form.modes[k] || '').trim()
      const { config } = textToConfig((form.modeConfig && form.modeConfig[k]) || '')
      if (Object.keys(config).length) modes[k] = id ? { mode: id, config } : { config }
      else if (id) modes[k] = id
    }
    set('modes', Object.keys(modes).length ? modes : undefined)
    // Keep a stable, readable key order: the form's fields first, the rest after.
    const ordered = {}
    for (const k of ['id', 'name', 'enabled', ...FORM_KEYS]) if (k in out) ordered[k] = out[k]
    for (const k of Object.keys(out)) if (!(k in ordered)) ordered[k] = out[k]
    return ordered
  }

  /** Which form field a problem belongs to ('env.X' -> 'env', 'models.0.id' -> 'models'); null = not on the form. */
  function fieldOf(path) {
    const top = String(path || '').split('.')[0]
    return FORM_KEYS.includes(top) ? top : null
  }
  /** A problem in one line, with where it is when that isn't obvious: "instructions: …". */
  function problemLine(p, withPath) {
    return withPath && p.path ? `${p.path}: ${p.message}` : sentence(p.message)
  }
  /** The hub's messages start lowercase (they follow a path); shown on their own they start with a capital. */
  const sentence = (t) => (t ? String(t)[0].toUpperCase() + String(t).slice(1) : '')

  const errorsIn = (problems) => (problems || []).filter((p) => p.level !== 'warning')

  /**
   * The dot by an agent's row says whether it's enabled: green when it's on, red when it's on but something's
   * wrong (its definition, it can't start, or its last test failed), grey when it's turned off.
   */
  function entryDot(e) {
    if (!e.enabled) return ''
    return e.usable && !e.testFailed ? 'on' : 'bad'
  }

  /** The line under an agent's name in Settings. */
  function entryLine(e) {
    if (!e.enabled) return 'Turned off'
    const errs = errorsIn(e.problems)
    if (errs.length) return errs.length === 1 ? `Needs fixing: ${errs[0].message}` : `${errs.length} things need fixing`
    if (e.testFailed) return `Last test failed: ${e.testFailed}`
    const how = e.transport === 'adapter' ? `Plugin ${e.definition?.adapter || ''}`.trim()
      : e.transport === 'acp' ? ['ACP', e.definition?.command, ...(e.definition?.args || [])].filter(Boolean).join(' ') : 'Built in'
    const warns = (e.problems || []).length
    if (warns) return `${how} · ${warns === 1 ? e.problems[0].message : `${warns} warnings`}`
    if (!e.usable) return `${how} · can't start`
    return e.discoveredAt ? `On · ${how}` : `On · ${how} · not tested yet`
  }

  /** A capability in words: "Yes", "Not supported", "Unknown". */
  function capWord(c) {
    if (!c || c.supported === null || c.supported === undefined) return 'Unknown'
    return c.supported ? 'Yes' : 'Not supported'
  }
  /** The capability rows, unsupported and unknown ones first-class: [{ key, label, word, state, note }]. */
  function capRows(capabilities) {
    return CAPS.map(([key, label]) => {
      const c = (capabilities || {})[key]
      const state = !c || c.supported == null ? 'unknown' : c.supported ? 'yes' : 'no'
      return { key, label, word: capWord(c), state, note: (c && c.note) || '' }
    })
  }

  /** The settings an agent offers, one a line: "approval: manual, never". */
  const optionLines = (options) => (options || []).map((o) => `${o.id}: ${o.values && o.values.length ? o.values.join(', ') : 'any value'}`)

  const stepLabel = (s) => STEPS[s] || s
  const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.max(0, Math.round(n))} ms`)

  // ---- An agent's MCP servers (picked from the MCP page's list) ----

  /** Each server state in words, and its tone: on (green), warn (amber), bad (red), '' (grey). */
  const MCP_STATES = {
    ready: ['Ready', 'on'],
    unknown: ['Not checked', ''],
    unsupported: ['Can’t use', 'warn'],
    'needs-key': ['Needs a key', 'bad'],
    missing: ['Not on the list', 'bad'],
    failed: ['Can’t connect', 'bad'],
  }
  const TRANSPORT_WORDS = { stdio: 'local', http: 'HTTP', sse: 'SSE' }

  /**
   * The rows of an agent's MCP block, in the hub's order: { id, selected, exists, canPick, word, tone, line, notes, checked }.
   * A server that isn't picked shows a state only when it would be a problem; one that can't be used can't be picked.
   */
  function mcpRows(m) {
    return ((m && m.servers) || []).map((s) => {
      const [word, tone] = MCP_STATES[s.state] || [s.state, '']
      const quiet = !s.selected && (s.state === 'ready' || s.state === 'unknown')
      const c = s.check
      const checked = c && s.selected ? (c.ok ? `Connected in ${ms(c.ms)}` : '') : ''
      const notes = [...(s.problems || [])] // already sentences, often starting with the server's id: left as they are
      if (c && !c.ok && s.selected && c.detail && !notes.some((n) => n.includes(c.detail))) notes.push(sentence(c.detail))
      return {
        id: s.id,
        selected: !!s.selected,
        exists: s.exists !== false,
        canPick: s.selected || (s.exists !== false && s.state !== 'unsupported'),
        word: quiet ? '' : word,
        tone: quiet ? '' : tone,
        line: s.exists === false ? 'Removed from the MCP page' : s.transport === 'stdio' ? `local · ${s.description}` : s.description || '', // http/sse ones already start "http · …"
        notes: s.selected || s.state === 'unsupported' ? notes : [],
        checked,
      }
    })
  }

  /** The picked ids with one turned on (added at the end) or off; the order of the rest is kept. */
  function mcpToggle(selected, id, on) {
    const rest = (selected || []).filter((x) => x !== id)
    return on ? [...rest, id] : rest
  }

  /** What kinds of server the agent takes, in one line. */
  function mcpTransportsLine(t) {
    const yes = ['local (stdio)']
    const no = []
    const unknown = []
    for (const k of ['http', 'sse']) (t && t[k] === true ? yes : t && t[k] === false ? no : unknown).push(TRANSPORT_WORDS[k])
    let line = `Takes ${yes.join(', ').replace(/, ([^,]*)$/, ' and $1')} servers.`
    if (no.length) line += ` Not ${no.join(' or ')}.`
    if (unknown.length) line += ` ${unknown.join(' and ')}: not known yet, run the connection test to find out.`
    return line
  }

  /** The selected servers that will stop a turn, for the line above the list. */
  const mcpBlocking = (m) => ((m && m.servers) || []).filter((s) => s.selected && ['unsupported', 'needs-key', 'missing'].includes(s.state))

  const api = {
    CAPS, APP_MODES, idFromName, splitArgs, joinArgs, textToEnv, envToText, textToModels, modelsToText,
    textToConfig, configToText, optionLines, formFrom, applyForm, fieldOf, problemLine, sentence, errorsIn, entryDot, entryLine, capWord, capRows, stepLabel, ms,
    mcpRows, mcpToggle, mcpTransportsLine, mcpBlocking,
  }
  if (typeof window !== 'undefined') window.agentRegistryView = api
  if (typeof module !== 'undefined') module.exports = api
})()
