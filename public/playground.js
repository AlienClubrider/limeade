// Playground: the words and numbers on the page (token sizes, the context bar, the setup lists, step lines)
// and how a `playground` stream event changes the open test. No DOM here; the page is playground-page.js.
'use strict'
;(function () {
  /** Tokens as the rows show them, one decimal: 9600 -> "9.6K", 4000 -> "4.0K", 400 -> "0.4K"; 100K and up whole. */
  function k(n) {
    const v = Math.max(0, Number(n) || 0) / 1000
    return v >= 100 ? `${Math.round(v)}K` : `${v.toFixed(1)}K`
  }
  /** Tokens rounded to whole K, for "62K of 200K"; a million and up in M ("1M", "1.05M"). */
  function kWhole(n) {
    const v = Math.max(0, Number(n) || 0)
    return v >= 1_000_000 ? `${+(v / 1_000_000).toFixed(2)}M` : `${Math.round(v / 1000)}K`
  }

  const PARTS = [
    ['always', 'Always there'],
    ['mcps', 'MCPs'],
    ['skills', 'Skills'],
    ['chat', 'This chat'],
  ]

  /**
   * The context bar: its heading, "62K of 200K", and each part's share of the window (percent of width). A window
   * the hub doesn't know shows tokens only, never a guessed percent.
   */
  function contextBar(context) {
    const c = context || {}
    const window_ = c.window || 0
    const parts = c.parts || {}
    const used = c.used ?? PARTS.reduce((t, [key]) => t + (parts[key] || 0), 0)
    const percent = window_ ? (c.percent ?? Math.round((used / window_) * 100)) : null
    return {
      title: percent === null ? `Context ${kWhole(used)}` : `Context ${percent}% full`,
      short: percent === null ? kWhole(used) : `${percent}%`,
      percent: percent ?? 0,
      amount: window_ ? `${kWhole(used)} of ${kWhole(window_)}` : 'window unknown',
      parts: PARTS.map(([key, label]) => ({
        key, label, tokens: parts[key] || 0, text: `${label} ${k(parts[key] || 0)}`,
        width: window_ ? Math.min(100, (Math.max(0, parts[key] || 0) / window_) * 100) : 0,
      })).filter((p) => p.key !== 'chat' || p.tokens !== 0),
      estimate: c.measured === false,
      pending: !!c.pending,
    }
  }

  const HOW = {
    engine: "runtime's count", measured: 'measured', estimate: 'estimate', rest: "what's left", 'not-sent': 'not sent', unknown: 'not known',
  }

  /** Signed tokens for a row: "9.6K", "−1.2K", "—" when not known. */
  function rowTokens(row) {
    if (row.tokens === null || row.tokens === undefined) return '—'
    return row.tokens < 0 ? `−${k(-row.tokens)}` : k(row.tokens)
  }

  /**
   * Every piece sent, grouped as the bar is: `[{ key, label, total, rows: [{ id, label, tokens, how, basis }] }]`,
   * each row's tokens as text and how it's known in words. Empty groups are left out.
   */
  function contextRows(context) {
    const rows = context?.rows || []
    // Not itemised (the engine's count minus the rows, maybe below 0) is its own section, after the bar's parts.
    return [...PARTS, ['rest', 'Not itemised']].map(([key, label]) => {
      const mine = rows.filter((r) => r.group === key)
      return {
        key, label, total: rowTokens({ tokens: mine.reduce((t, r) => t + (r.tokens || 0), 0) }),
        rows: mine.map((r) => ({ id: r.id, label: r.label, tokens: rowTokens(r), how: HOW[r.how] || r.how, kind: r.how, basis: r.basis || '' })),
      }
    }).filter((g) => g.rows.length)
  }

  /** The line under the rows: "Window 1M: Claude Code's own figure" or why it's unknown. */
  function windowLine(context) {
    const c = context || {}
    return c.window ? `Window ${kWhole(c.window)}: ${c.windowBasis || ''}` : `Window not known: ${c.windowBasis || ''}`
  }

  /** "1 on · 9.6K": a section's count and what its on items cost. */
  function sectionCount(items) {
    const on = (items || []).filter((i) => i.on)
    return `${on.length} on · ${k(on.reduce((t, i) => t + (i.tokens || 0), 0))}`
  }

  /** The agent brought it and it is still on: the teal edge and the "from <agent>" tag. */
  const fromAgent = (item) => !!item.on && item.from === 'agent'

  /** A row's small line under its name: "used in this chat", "not used yet", or what it is. */
  function itemNote(item) {
    if (item.usedInChat) return 'used in this chat'
    if (item.on) return fromAgent(item) ? 'not used yet' : ''
    return item.description || ''
  }

  /**
   * The rows a section shows folded: every item that's on, then off ones up to `max` rows. Unfolded ("All 24
   * skills"): all of them. Order stays the server's.
   */
  function visibleItems(items, open, max = 5) {
    const list = items || []
    if (open || list.length <= max) return { rows: list, hidden: 0 }
    const onCount = list.filter((i) => i.on).length
    let room = Math.max(0, max - onCount)
    const rows = list.filter((i) => i.on || room-- > 0)
    return { rows, hidden: list.length - rows.length }
  }

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

  /** The phone's context strip, right side: "developer · 3 skills · 1 MCP". */
  function setupLine(test) {
    if (!test) return ''
    const skills = (test.skills || []).filter((i) => i.on).length
    const mcps = (test.mcps || []).filter((i) => i.on).length
    return [test.agent, plural(skills, 'skill', 'skills'), plural(mcps, 'MCP', 'MCPs')].filter(Boolean).join(' · ')
  }

  function engineOf(options, id) { return (options?.engines || []).find((e) => e.id === id) || null }
  function modelOf(options, engineId, modelId) {
    const e = engineOf(options, engineId)
    return e?.models.find((m) => m.id === modelId) || (options?.engines || []).flatMap((x) => x.models || []).find((m) => m.id === modelId) || null
  }
  const engineLabel = (options, id) => engineOf(options, id)?.label || id || ''
  const modelLabel = (options, engineId, id) => modelOf(options, engineId, id)?.label || id || ''

  /** The composer chip: "Claude Code · Opus 5.5". */
  function comboLabel(options, engine, model) {
    return [engineLabel(options, engine), modelLabel(options, engine, model)].filter(Boolean).join(' · ')
  }

  /** The line under the test's title: "developer · Claude Code · Opus 5.5". */
  function testLine(options, test) {
    if (!test) return 'Nothing sent yet'
    const parts = [test.agent, engineLabel(options, test.engine), modelLabel(options, test.engine, test.model)]
    return parts.filter(Boolean).join(' · ')
  }

  /** The composer's hint: "Message Opus 5.5..." */
  function composerHint(options, test, pick) {
    const engine = test?.engine || pick?.engine
    const model = test?.model || pick?.model
    const label = modelLabel(options, engine, model)
    return label ? `Message ${label}...` : 'Message...'
  }

  /** The model a new engine starts on: the one asked for if that engine has it, else its first. */
  function modelFor(options, engineId, wanted) {
    const e = engineOf(options, engineId)
    if (!e?.models?.length) return wanted || null
    return e.models.some((m) => m.id === wanted) ? wanted : e.models[0].id
  }

  /**
   * One step as a line: "Used skill commit-style +1.8K", "Ran git diff --staged +3.4K". `target` is the bold
   * or monospace part; `added` the context it cost, when the server knows.
   */
  function stepView(step) {
    const s = step || {}
    const added = s.contextAdded != null ? `+${k(s.contextAdded)}` : ''
    switch (s.kind) {
      case 'skill': return { icon: 'skill', verb: 'Used skill', target: s.text || s.label || '', mono: false, added }
      case 'command': return { icon: 'term', verb: 'Ran', target: s.text || '', mono: true, added }
      case 'file': return { icon: 'file', verb: '', target: s.label || s.text || s.tool || '', mono: false, plain: true, added }
      case 'web': return { icon: 'globe', verb: '', target: s.label || s.text || '', mono: false, plain: true, added }
      case 'mcp': return { icon: 'plug', verb: '', target: s.label || s.tool || '', mono: false, plain: true, added }
      default: return { icon: 'chip', verb: '', target: s.label || s.tool || s.text || '', mono: false, plain: true, added }
    }
  }

  /** Dollars as the page shows them: 0 -> "$0", 0.0042 -> "$0.004", 0.0003 -> "<$0.001", 0.0412 -> "$0.04", 12.5 -> "$12.50"; unknown "—". */
  function money(usd) {
    if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—'
    if (usd <= 0) return '$0'
    if (usd < 0.001) return '<$0.001'
    if (usd < 0.01) return `$${usd.toFixed(3)}`
    return `$${usd.toFixed(2)}`
  }

  /** Under a reply: "+6.2K context · $0.04 · 7s". Replies from before costs were kept show none. */
  function turnFoot(m) {
    const parts = []
    if (m?.contextAdded != null) parts.push(`+${k(m.contextAdded)} context`)
    if (m && 'costUsd' in m) parts.push(money(m.costUsd))
    if (m?.durationMs != null) parts.push(seconds(m.durationMs))
    return parts.join(' · ')
  }

  /**
   * The test's running total at API prices: `{ text, partial }`, or null before any reply has a cost.
   * "—" when no reply's price is known; "$0.12+" when some are known and some aren't.
   */
  function testCost(test) {
    const priced = (test?.messages || []).filter((m) => m.role === 'assistant' && 'costUsd' in m)
    if (!priced.length) return null
    const known = priced.filter((m) => typeof m.costUsd === 'number')
    if (!known.length) return { text: '—', partial: true }
    const sum = known.reduce((t, m) => t + m.costUsd, 0)
    const partial = known.length < priced.length
    return { text: money(sum) + (partial ? '+' : ''), partial }
  }
  function seconds(ms) {
    const s = Math.max(0, Math.round(ms / 1000))
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
  }

  /** What a draft's server preview is for: the pick's agent, engine, model and switches. */
  const previewKey = (pick) => JSON.stringify([pick?.agent, pick?.engine, pick?.model, pick?.skills || {}, pick?.mcps || {}])

  /**
   * Before the first message there is no test on the server yet: what the panel shows for the picked agent,
   * engine and model, with the toggles flipped so far (`pick.skills` / `pick.mcps`, `{ id: boolean }`). The
   * context comes from the hub (`preview`, POST /playground/preview, for this pick); until it's in, the rows
   * show at once and the context says it's being measured, with no number guessed.
   */
  function draftTest(options, pick, preview) {
    const base = { id: null, title: 'New chat', agent: pick.agent, engine: pick.engine, model: pick.model, effort: pick.effort, running: false, messages: [] }
    if (preview && preview.key === previewKey(pick) && preview.data) return { ...base, skills: preview.data.skills, mcps: preview.data.mcps, context: preview.data.context }
    const agent = (options?.agents || []).find((a) => a.id === pick.agent) || { skills: [], mcps: [], instructionsTokens: 0 }
    const rows = (list, own, overrides) => {
      const items = (list || []).map((o) => {
        const agentDefault = own.includes(o.id)
        const set = overrides?.[o.id]
        const on = set ?? agentDefault
        const from = set !== undefined && set !== agentDefault ? 'test' : agentDefault ? 'agent' : null
        return { id: o.id, name: o.name || o.id, description: o.description || '', tokens: o.tokens || 0, listTokens: o.listTokens, on, from, agentDefault, new: false, usedInChat: false }
      })
      return [...items.filter((i) => i.on), ...items.filter((i) => !i.on)]
    }
    const window_ = modelOf(options, pick.engine, pick.model)?.window || null
    return {
      ...base,
      skills: rows(options?.skills, agent.skills || [], pick.skills),
      mcps: rows(options?.mcps, agent.mcps || [], pick.mcps),
      context: { window: window_, used: 0, percent: window_ ? 0 : null, parts: { always: 0, mcps: 0, skills: 0, chat: 0, rest: 0 }, measured: false, pending: true, rows: [] },
    }
  }

  /**
   * A `playground` stream event applied to the page's state `{ test, live }` (live: the reply being written,
   * `{ replyId, text, steps }`). Returns what to repaint: 'none' (not this test, or the Assistant panel's),
   * 'live', 'chat', 'setup' or 'all'. Changes `state` in place.
   */
  function applyEvent(state, d) {
    if (!d || d.helper || !state.test || d.test !== state.test.id) return 'none'
    const t = state.test
    switch (d.kind) {
      case 'delta': {
        state.live = { ...(state.live?.replyId === d.replyId ? state.live : { replyId: d.replyId, steps: [] }), text: d.text }
        return 'live'
      }
      case 'step': {
        const live = state.live?.replyId === d.replyId ? state.live : { replyId: d.replyId, text: '', steps: [] }
        state.live = { ...live, steps: [...live.steps, d.step] }
        return 'live'
      }
      case 'message': {
        const m = d.message
        const i = t.messages.findIndex((x) => x.id === m.id)
        if (i >= 0) t.messages[i] = m
        else t.messages.push(m)
        if (state.live?.replyId === m.id) state.live = null
        return 'chat'
      }
      case 'busy':
        t.running = !!d.running
        if (!t.running) state.live = null
        return 'chat'
      case 'context':
        if (d.context) t.context = d.context
        if (d.skills) t.skills = d.skills
        if (d.mcps) t.mcps = d.mcps
        return 'setup'
      case 'test':
        if (d.summary) for (const key of ['title', 'model', 'effort', 'agent', 'engine']) if (d.summary[key] !== undefined) t[key] = d.summary[key]
        return 'all'
    }
    return 'none'
  }

  /** Engines that run with their own setup (added ACP agents) can't take this test's skill and MCP toggles. */
  function switchable(options, engineId) {
    const e = engineOf(options, engineId)
    return !e || e.switches !== false
  }

  /** After deleting a test: the newest one left (the hub lists newest first), or null for a fresh chat. */
  function nextAfterDelete(tests, deletedId) {
    return (tests || []).find((t) => t.id !== deletedId)?.id || null
  }

  /** The list after a test was made, renamed or sent to: that test's summary in place, newest first. */
  function listWith(tests, summary) {
    const old = (tests || []).find((t) => t.id === summary.id)
    const rest = (tests || []).filter((t) => t.id !== summary.id)
    return [{ ...old, ...summary }, ...rest].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  /** The list after a test was deleted. */
  function listWithout(tests, id) {
    return (tests || []).filter((t) => t.id !== id)
  }

  const api = { listWith, listWithout, nextAfterDelete, switchable, k, kWhole, draftTest, previewKey, contextBar, contextRows, windowLine, sectionCount, fromAgent, itemNote, visibleItems, setupLine, comboLabel, testLine, composerHint, modelFor, engineOf, modelOf, stepView, turnFoot, money, testCost, applyEvent }
  if (typeof window !== 'undefined') window.playground = api
  if (typeof module !== 'undefined') module.exports = api
})()
