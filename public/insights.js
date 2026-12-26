// Insights (Debug mode): the page, its Boards / Traces / Experiments tabs, and Boards. The Traces tab is
// public/insights-traces.js (window.insightsTraces), plugged in here. Uses app.js's page, sheet and DOM helpers.
'use strict'
;(function () {
const BV = window.boardView
const INS = {
  page: null, // the open Insights page, or null
  tab: 'boards',
  body: null, // the tab's content box
  setSub: () => {},
  stopTab: null, // leaves the current tab (stops the Traces tab)
  board: localStorage.getItem('limeade.board') || 'overview',
  boards: null, // Board[] from the hub
  status: null, // /insights/status
  results: {}, // panelId -> { result } | { error } for the board on screen
  head: null, // the Overview's line under the title
  editing: false,
  loadSeq: 0,
  stale: false,
}

// ---------- the page and its tabs ----------

/** Opens Insights on a tab ('boards', 'traces', 'experiments'); if it's open already, just switches tab. */
function openInsights(tab = 'boards') {
  if (INS.page?.isConnected) return showInsightsTab(tab)
  INS.board = localStorage.getItem('limeade.board') || INS.board
  openPage((page) => {
    page.classList.add('full-page', 'insights-page')
    const bar = pageBar('Insights', ' ')
    const sub = bar.querySelector('.sub')
    INS.setSub = (text) => { sub.textContent = text || '' }
    INS.body = h('div', { class: 'ins-tab' })
    page.append(bar, h('div', { class: 'pagebody ins-body' }, insightsTabBar(tab), INS.body))
    INS.page = page
    // Closed (Back, or another page from the sidebar): stop the tab.
    new MutationObserver((_, obs) => {
      if (page.isConnected) return
      obs.disconnect()
      if (INS.page === page) { INS.stopTab?.(); INS.stopTab = null; INS.page = null; INS.editing = false }
    }).observe($('#pages'), { childList: true })
    showInsightsTab(tab)
  }, { route: ['insights', tab] })
}

/**
 * The Boards / Traces / Experiments switch. Trace pages over Insights show it too: with no `onPick`, a tap
 * closes them and shows that tab.
 */
function insightsTabBar(active, onPick) {
  const pick = onPick || ((t) => { closePagesAbove(INS.page); openInsights(t) })
  return h('div', { class: 'seg2 ins-tabs', role: 'tablist' },
    ...[['boards', 'Boards'], ['traces', 'Traces'], ['experiments', 'Experiments']].map(([id, label]) =>
      h('button', { role: 'tab', 'aria-selected': String(id === active), class: id === active ? 'on' : '', 'data-ins-tab': id, onclick: () => pick(id) }, label)))
}

function showInsightsTab(tab) {
  if (!['boards', 'traces', 'experiments'].includes(tab)) tab = 'boards'
  INS.stopTab?.()
  INS.stopTab = null
  INS.tab = tab
  setPageRoute(INS.page, ['insights', tab])
  for (const b of INS.page.querySelectorAll('[data-ins-tab]')) {
    b.classList.toggle('on', b.dataset.insTab === tab)
    b.setAttribute('aria-selected', String(b.dataset.insTab === tab))
  }
  INS.body.replaceChildren()
  INS.setSub('')
  if (tab === 'boards') { INS.editing = false; INS.stopTab = () => {}; return loadBoards() }
  if (tab === 'traces') {
    if (!window.insightsTraces) return INS.body.append(h('div', { class: 'ins-soon' }, h('p', {}, 'Traces aren’t in this version yet.')))
    const t = window.insightsTraces.mount(INS.body, { setSub: INS.setSub })
    INS.stopTab = () => t?.stop?.()
    return
  }
  if (!window.insightsExperiments) return INS.body.append(h('div', { class: 'ins-soon' }, h('p', {}, 'Experiments aren’t in this version yet.')))
  const x = window.insightsExperiments.mount(INS.body, { setSub: INS.setSub })
  INS.stopTab = () => x?.stop?.()
}

// Live: the hub says traces (or a board) changed, at most every 5 s. Only the board on screen re-fetches.
document.addEventListener('insights', () => {
  if (!INS.page?.isConnected || INS.tab !== 'boards' || INS.editing) return
  if (document.visibilityState !== 'visible') { INS.stale = true; return }
  loadBoards({ quiet: true })
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && INS.stale && INS.page?.isConnected && INS.tab === 'boards' && !INS.editing) loadBoards({ quiet: true })
})

// ---------- Boards: loading ----------

const currentBoard = () => INS.boards?.find((b) => b.id === INS.board) || INS.boards?.[0] || null

/** Fetches the boards, the status and every panel's data. `quiet`: keep what's shown while it loads. */
async function loadBoards({ quiet = false } = {}) {
  const seq = ++INS.loadSeq
  INS.stale = false
  if (!quiet || !INS.boards) { INS.results = {}; paintBoards() }
  try {
    const [b, st] = await Promise.all([api('GET', '/insights/boards'), api('GET', '/insights/status')])
    if (seq !== INS.loadSeq) return
    INS.boards = b.boards
    INS.status = st
  } catch (e) {
    if (seq !== INS.loadSeq) return
    INS.boards = null
    INS.error = e.message
    return paintBoards()
  }
  INS.error = null
  const board = currentBoard()
  if (!board) return paintBoards()
  INS.board = board.id
  if (!quiet) paintBoards()
  if (!INS.status.traces) return paintBoards()
  const results = {}
  const head = board.id === 'overview' ? overviewHead() : Promise.resolve(null)
  await Promise.all(board.panels.map(async (p) => {
    // The failing panel explains each check in its own words, so the checks come first.
    if (p.chart === 'failing') await window.insightsChecks?.loadChecks()
    const query = window.insightsChecks?.panelQuery(p) ?? p.query
    try { results[p.id] = { result: await api('POST', '/insights/query', query) } } catch (e) { results[p.id] = { error: e.message, status: e.status } }
  }))
  const line = await head
  if (seq !== INS.loadSeq || INS.editing) return
  INS.results = results
  INS.head = line
  paintBoards()
}

/** The Overview's line: "Last 24 h · 11 jobs · 74 Assistant turns". */
async function overviewHead() {
  const count = (q) => api('POST', '/insights/query', { ...q, measures: ['count'], since: '24h' }).then((r) => r.rows[0]?.[0] ?? 0)
  try {
    const [jobs, turns] = await Promise.all([count({ from: 'jobs' }), count({ from: 'turns', where: { chat: 'assistant' } })])
    return `Last 24 h · ${jobs} job${jobs === 1 ? '' : 's'} · ${turns} Assistant turn${turns === 1 ? '' : 's'}`
  } catch { return null }
}

// ---------- Boards: drawing ----------

function paintBoards() {
  if (!INS.page?.isConnected || INS.tab !== 'boards') return
  if (INS.editing) return paintEditor()
  const box = INS.body
  if (INS.error) {
    INS.setSub('')
    return put(box, h('div', { class: 'ins-empty' }, svg(ICON_BOARD), h('h3', {}, 'Traces can’t be read'), h('p', {}, INS.error),
      h('button', { class: 'btn ghost', onclick: () => loadBoards() }, 'Try again')))
  }
  const board = currentBoard()
  const loading = !INS.boards || !INS.status
  if (!loading && !INS.status.traces) {
    INS.setSub(`${INS.status.recording ? 'Recording' : 'Not recording'} · 0 traces`)
    return put(box, h('div', { class: 'ins-empty' }, svg(ICON_BOARD),
      h('h3', {}, 'No traces yet'),
      h('p', {}, INS.status.recording
        ? 'Limeade records a trace for every Assistant turn and worker job from now on. Send the Assistant a message or start a worker, and this board fills in.'
        : 'Record traces is off in Settings › Debug mode. Turn it on and every Assistant turn and worker job is recorded from then on.'),
      h('button', { class: 'btn primary wide', onclick: goToAssistant }, 'Go to the Assistant')))
  }
  const failed = board ? board.panels.filter((p) => INS.results[p.id]?.error).length : 0
  const done = board && board.panels.every((p) => INS.results[p.id])
  const failingBoard = done && !failed && board.panels.length === 1 && board.panels[0].chart === 'failing' && window.insightsChecks
  INS.setSub(loading || !done ? 'Loading…' : failingBoard ? window.insightsChecks.failingSub(INS.results[board.panels[0].id].result)
    : board.id === 'overview' && !failed ? (INS.head || BV.boardSub(board, 0)) : BV.boardSub(board, failed))
  const title = board?.title || 'Overview'
  const meta = !done ? 'loading…' : failingBoard ? 'built in' : board.id === 'overview' ? (board.updated ? 'edited · live' : 'default · live') : [BV.madeBy(board), 'live'].filter(Boolean).join(' · ')
  const head = h('div', { class: 'ins-head' },
    h('button', { class: 'ins-pick', 'aria-label': `Board: ${title}. Change board`, onclick: boardPicker }, h('span', {}, title), svg(ICON.chevD)),
    h('span', { class: 'ins-meta' }, meta),
    board && !failingBoard ? h('button', { class: 'ins-edit', 'aria-label': 'Edit board', title: 'Edit board', onclick: () => editBoard() }, svg(ICON.pencil)) : null)
  const grid = h('div', { class: 'ins-grid' })
  for (const p of board?.panels || []) grid.append(panelCard(p, INS.results[p.id]))
  if (board && !board.panels.length) {
    grid.append(h('div', { class: 'ins-panel full ins-blank' }, h('p', {}, 'This board has no panels yet.'),
      h('button', { class: 'btn ghost', onclick: () => editBoard(true) }, 'Add a panel')))
  }
  // What the user asked for when an agent made or changed the board, with a way to ask for a change.
  const asked = board?.asked
    ? h('div', { class: 'ins-asked' }, h('b', {}, 'You asked: '), `“${board.asked}” `,
      h('button', { class: 'link', onclick: () => askAssistant(`Change my "${title}" Insights board: `) }, 'Change it ›'))
    : null
  put(box, head, asked, grid)
}

const ICON_BOARD = '<path d="M4 20h16M7 16V11M12 16V5M17 16v-7"/>'

function goToAssistant() {
  closeAllPages()
  setTab('assistant')
}
/** Opens the Assistant with words already in its box, for the user to finish and send. */
function askAssistant(text) {
  goToAssistant()
  const ta = $('#assistant-composer textarea')
  if (!ta) return
  ta.value = text
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  ta.focus()
  ta.setSelectionRange(text.length, text.length)
}

function panelCard(p, state) {
  const width = p.width || (p.chart === 'number' ? 'half' : 'full')
  const cls = `ins-panel ${width} chart-${p.chart}`
  if (!state) return h('div', { class: `${cls} skel`, 'aria-busy': 'true' }, h('i', { class: 'sk t' }), h('i', { class: 'sk big' }), h('i', { class: 'sk s' }))
  if (state.error) {
    return h('div', { class: 'ins-panel full ins-error', role: 'alert' },
      h('div', { class: 'ins-error-t' }, `“${p.title}” can’t load`),
      h('p', {}, state.status === 400 ? 'Its query asks for something traces don’t record.' : 'The hub couldn’t run its query.'),
      h('code', {}, state.error),
      h('div', { class: 'ins-error-a' },
        h('button', { class: 'link', onclick: () => askAssistant(`Fix the Insights panel "${p.title}" on my "${currentBoard()?.title}" board. It says: ${state.error}`) }, 'Ask the Assistant to fix it ›'),
        h('button', { onclick: () => { editBoard(); panelSheet(p) } }, 'Edit panel')))
  }
  const r = state.result
  const empty = !r.rows?.length
  const titleRow = (extra) => h('div', { class: 'ins-ptitle' }, h('span', {}, p.title), extra ? h('span', { class: 'ins-note' }, extra) : null)
  if (p.chart === 'number') {
    const m = BV.numberModel(p, r)
    return h('div', { class: cls }, h('div', { class: 'ins-ptitle' }, h('span', {}, p.title)),
      h('div', { class: 'ins-figure' }, m.figure),
      h('div', { class: 'ins-numfoot' }, h('span', { class: 'ins-note' }, m.sub), m.spark.length > 1 ? sparkline(m.spark) : null))
  }
  if (p.chart === 'failing') {
    return window.insightsChecks ? h('div', { class: 'ins-flat full' }, window.insightsChecks.failingPanel(p, r, () => loadBoards({ quiet: true }))) : h('div', { class: cls }, titleRow(p.note))
  }
  const link = p.link && INS.boards?.some((b) => b.id === p.link)
    ? h('button', { class: 'link ins-link', onclick: () => chooseBoard(p.link) }, `See ${(INS.boards.find((b) => b.id === p.link).title || '').toLowerCase()} ›`)
    : null
  if (empty) return h('div', { class: cls }, titleRow(p.note), h('p', { class: 'ins-none' }, p.query.by === 'checks' ? 'No checked jobs in this window yet.' : 'Nothing in this window yet.'))
  if (p.chart === 'stack') {
    const m = BV.stackModel(p, r)
    // Checks: the share that passed is the headline, by the title.
    const pass = p.query.by === 'checks' ? m.parts.find((x) => x.key === 'pass')?.pct ?? 0 : null
    return h('div', { class: cls }, titleRow(pass != null ? `${pass}%` : p.note), stackBar(m, pass != null), link)
  }
  if (p.chart === 'bar') return h('div', { class: cls }, titleRow(p.note), barChart(BV.seriesModel(p, r)))
  if (p.chart === 'line') return h('div', { class: cls }, titleRow(p.note), lineChart(BV.seriesModel(p, r)))
  if (p.chart === 'jobs') return h('div', { class: `${cls} flush` }, titleRow(p.note), ...BV.jobCards(r).map(jobCard))
  return h('div', { class: `${cls} flush` }, titleRow(p.note),
    ...BV.tableModel(p, r).map((row) => h('div', { class: 'ins-row' },
      h('span', { class: 'ins-rl' }, h('span', { class: row.mono ? 'mono' : '' }, row.label), row.count ? h('span', { class: 'soft' }, ` · ${row.count}`) : null),
      h('span', { class: 'ins-rv' }, row.right))))
}

// ---------- charts (plain SVG: one axis, thin marks, a few direct labels, values on hover) ----------

const NS = 'http://www.w3.org/2000/svg'
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v)
  for (const kid of kids) if (kid != null) el.append(kid)
  return el
}
const tip = (text) => s('title', {}, text)

function sparkline(values) {
  const W = 100, H = 28
  const max = Math.max(...values), min = Math.min(...values)
  const y = (v) => (max === min ? H / 2 : H - 3 - ((v - min) / (max - min)) * (H - 6))
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  return s('svg', { class: 'ins-spark', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' }, s('polyline', { points: pts }))
}

/** Wide windows draw on a wider canvas, so labels stay their size instead of scaling up with the panel. */
const chartWide = matchMedia('(min-width: 900px)')
const chartSize = () => (chartWide.matches ? [1000, 200] : [320, 150])

function barChart({ points }) {
  const [W, H] = chartSize(), top = 18, base = H - 22
  const max = Math.max(1, ...points.map((p) => p.value))
  const slot = W / points.length
  const bw = Math.min(64, slot * 0.72)
  const svgEl = s('svg', { class: 'ins-chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': points.map((p) => `${p.label} ${p.text}`).join(', ') })
  svgEl.append(s('line', { class: 'axis', x1: 0, x2: W, y1: base, y2: base }))
  const step = points.length > 8 ? Math.ceil(points.length / 8) : 1
  points.forEach((p, i) => {
    const hgt = Math.max(p.value ? 3 : 0, ((base - top) * p.value) / max)
    const x = i * slot + (slot - bw) / 2
    const g = s('g', {}, tip(`${p.label}: ${p.text}`))
    g.append(s('rect', { class: 'hit', x: i * slot, y: 0, width: slot, height: H }))
    if (hgt) g.append(s('path', { class: 'ins-bar', d: roundTop(x, base, bw, hgt) }))
    if (points.length <= 12) g.append(s('text', { class: 'val', x: x + bw / 2, y: base - hgt - 5, 'text-anchor': 'middle' }, p.text))
    if (i % step === 0) g.append(s('text', { class: 'lab', x: x + bw / 2, y: H - 5, 'text-anchor': 'middle' }, clip(p.label, slot * step)))
    svgEl.append(g)
  })
  return svgEl
}
/** A bar with 4px rounded ends at the top, square on the baseline. */
function roundTop(x, base, w, hgt) {
  const r = Math.min(4, w / 2, hgt)
  const y = base - hgt
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`
}
const clip = (t, room) => { const n = Math.max(3, Math.floor(room / 6.5)); return t.length > n ? `${t.slice(0, n - 1)}…` : t }

function lineChart({ points }) {
  const [W, H] = chartSize(), top = 20, base = H - 22, padX = 14
  const max = Math.max(1, ...points.map((p) => p.value))
  const x = (i) => (points.length === 1 ? W / 2 : padX + (i * (W - 2 * padX)) / (points.length - 1))
  const y = (v) => base - 6 - ((base - 6 - top) * v) / max
  const svgEl = s('svg', { class: 'ins-chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': points.map((p) => `${p.label} ${p.text}`).join(', ') })
  svgEl.append(s('line', { class: 'axis', x1: 0, x2: W, y1: base, y2: base }))
  svgEl.append(s('polyline', { class: 'line', points: points.map((p, i) => `${x(i)},${y(p.value)}`).join(' ') }))
  // Direct labels on a few points only (first, last, highest, lowest); every value shows on hover.
  const few = points.length <= 8
  const hi = points.reduce((a, p, i) => (p.value > points[a].value ? i : a), 0)
  const lo = points.reduce((a, p, i) => (p.value < points[a].value ? i : a), 0)
  const step = points.length > 8 ? Math.ceil(points.length / 7) : 1
  points.forEach((p, i) => {
    const g = s('g', {}, tip(`${p.label}: ${p.text}`))
    const slot = (W - 2 * padX) / Math.max(1, points.length - 1)
    g.append(s('rect', { class: 'hit', x: x(i) - slot / 2, y: 0, width: slot, height: H }))
    g.append(s('circle', { class: 'pt', cx: x(i), cy: y(p.value), r: 4 }))
    if (i === 0 || i === points.length - 1 || i === hi || i === lo) g.append(s('text', { class: 'val', x: x(i), y: y(p.value) - 9, 'text-anchor': 'middle' }, p.text))
    if (i % step === 0 || i === points.length - 1) g.append(s('text', { class: 'lab', x: x(i), y: H - 5, 'text-anchor': i === 0 && !few ? 'start' : i === points.length - 1 && !few ? 'end' : 'middle' }, p.label))
    svgEl.append(g)
  })
  return svgEl
}

/** Colours follow the group: the same category is the same colour on every board. */
/** 1 blue, 2 teal, 3 amber, 4 violet, 5 neutral grey (CI, Other), 6 pink. */
const STACK_COLOURS = { pass: 2, fail: 3, null: 1, test: 2, read: 2, build: 2, server: 3, screenshot: 4, web: 4, ci: 5, other: 5, __other: 5, edit: 6, search: 6, mcp: 6, publish: 6, delegate: 3 }
/** `counts`: the legend says how many (jobs passing checks), not what share. */
function stackBar({ parts }, counts = false) {
  const used = new Set()
  const colour = (p, i) => {
    let c = STACK_COLOURS[p.key] ?? null
    if (c == null || used.has(c)) c = [1, 2, 3, 4, 5, 6].find((n) => !used.has(n)) ?? 5
    used.add(c)
    return c
  }
  const tones = parts.map(colour)
  return h('div', { class: 'ins-stack' },
    h('div', { class: 'ins-stackbar', role: 'img', 'aria-label': parts.map((p) => `${p.label} ${p.pct}%`).join(', ') },
      ...parts.map((p, i) => h('span', { class: `c${tones[i]}`, style: `flex:${p.value}`, title: `${p.label} ${p.pct}%` }))),
    h('div', { class: 'ins-legend' }, ...parts.map((p, i) => h('span', {}, h('i', { class: `c${tones[i]}` }), counts ? `${p.label} ${p.value}` : `${p.label} ${p.pct}%`))))
}

function jobCard(j) {
  const open = window.insightsTraces?.openTrace
  return h(open ? 'button' : 'div', { class: 'ins-job', onclick: open ? () => open(j.traceId) : null },
    h('div', { class: 'ins-job-top' }, h('span', { class: 'ins-job-t' }, j.title), h('span', { class: 'ins-job-took' }, j.took)),
    j.sub ? h('div', { class: 'ins-job-sub' }, j.sub) : null,
    h('div', { class: 'ins-split' }, ...j.split.map((p) => h('span', { class: `k-${p.key}`, style: `width:${p.pct.toFixed(2)}%` }))),
    h('div', { class: 'ins-chips' }, ...j.chips.map((c) => h('span', { class: `ins-chip${c.tone ? ` ${c.tone}` : ''}` }, c.text))))
}

// ---------- board picker ----------

function boardPicker() {
  const el = sheet('Boards', null,
    h('div', { class: 'ins-boards' }, ...(INS.boards || []).map((b) =>
      h('button', { class: b.id === INS.board ? 'on' : '', onclick: () => { el.close(); chooseBoard(b.id) } },
        svg(ICON_BOARD), h('span', {}, b.title), h('span', { class: 'soft' }, b.id === 'overview' ? ' · default' : ` · ${b.panels.length} panel${b.panels.length === 1 ? '' : 's'}`)))),
    h('div', { class: 'acts ins-acts' },
      h('button', { class: 'btn ghost', onclick: () => { el.close(); newBoard() } }, 'New board'),
      h('button', { class: 'btn primary', onclick: () => { el.close(); askAssistant('Make an Insights board that shows ') } }, 'Ask the Assistant')))
}

function chooseBoard(id) {
  INS.board = id
  localStorage.setItem('limeade.board', id)
  loadBoards()
}

function nameSheet(title, current, ok, onOk) {
  const input = h('input', { class: 'ins-input', value: current || '', maxlength: 60, placeholder: 'Board name', enterkeyhint: 'done' })
  const go = () => { const t = input.value.trim(); if (!t) return input.focus(); el.close(); onOk(t) }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go() })
  const el = sheet(title, null, h('div', { class: 'ins-form' }, input),
    h('div', { class: 'acts ins-acts' }, h('button', { class: 'btn ghost', onclick: () => el.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: go }, ok)))
  setTimeout(() => input.focus(), 50)
}

function newBoard() {
  nameSheet('New board', '', 'Make it', async (title) => {
    const id = BV.freshId(title, (INS.boards || []).map((b) => b.id), 'board')
    try {
      await api('PUT', `/insights/boards/${id}`, { title, panels: [], createdBy: 'you' })
      INS.board = id
      localStorage.setItem('limeade.board', id)
      await loadBoards()
      editBoard(true)
    } catch (e) { toast(e.message) }
  })
}

// ---------- editing a board by hand ----------

/** The board being edited: a copy, saved on each change so the Assistant and other devices see it at once. */
let draft = null

function editBoard(addFirst = false) {
  const b = currentBoard()
  if (!b) return
  draft = JSON.parse(JSON.stringify({ id: b.id, title: b.title, panels: b.panels, updated: b.updated }))
  INS.editing = true
  paintEditor()
  if (addFirst) panelSheet(null)
}

async function saveDraft() {
  try {
    const saved = await api('PUT', `/insights/boards/${draft.id}`, { title: draft.title, panels: draft.panels })
    draft.updated = saved.updated
    const i = INS.boards.findIndex((x) => x.id === saved.id)
    if (i >= 0) INS.boards[i] = saved
  } catch (e) { toast(e.message) }
}

function doneEditing() {
  INS.editing = false
  draft = null
  loadBoards()
}

function paintEditor() {
  if (!draft) return
  INS.setSub('Drag ⋮⋮ to reorder')
  const list = h('div', { class: 'ins-edit-list' })
  draft.panels.forEach((p, i) => {
    const row = h('div', { class: 'ins-erow', 'data-i': i },
      h('span', { class: 'grip', 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24"><g fill="currentColor" stroke="none"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></g></svg>' }),
      h('button', { class: 'ins-ewhat', onclick: () => panelSheet(p) }, h('span', {}, p.title), h('span', { class: 'soft' }, BV.describe(p))),
      h('span', { class: 'ins-moves' },
        h('button', { 'aria-label': `Move ${p.title} up`, disabled: i === 0, onclick: () => move(i, i - 1) }, svg('<path d="M6 15l6-6 6 6"/>')),
        h('button', { 'aria-label': `Move ${p.title} down`, disabled: i === draft.panels.length - 1, onclick: () => move(i, i + 1) }, svg(ICON.chevD))),
      h('button', { class: 'ins-remove', 'aria-label': `Remove ${p.title}`, onclick: () => removePanel(i) }, svg('<circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/>')))
    dragRow(row, list)
    list.append(row)
  })
  const isOverview = draft.id === 'overview'
  put(INS.body,
    h('div', { class: 'ins-head' }, h('span', { class: 'ins-pick static' }, draft.title), h('button', { class: 'ins-done', onclick: doneEditing }, 'Done')),
    draft.panels.length ? list : h('p', { class: 'ins-none' }, 'No panels yet.'),
    h('button', { class: 'ins-add', disabled: draft.panels.length >= 24, onclick: () => panelSheet(null) }, svg(ICON.plus), 'Add panel'),
    h('div', { class: 'ins-panel full flush ins-eacts' },
      isOverview ? null : h('button', { onclick: renameBoard }, 'Rename board'),
      h('button', { onclick: () => askAssistant(`Change my "${draft.title}" Insights board: `) }, h('span', {}, 'Ask the Assistant to change it'), h('span', { class: 'soft' }, '“Add …”, “Split by model”, “Only last month”')),
      isOverview
        ? (draft.updated ? h('button', { class: 'danger', onclick: resetOverview }, 'Put the default Overview back') : null)
        : h('button', { class: 'danger', onclick: deleteBoard }, 'Delete board')))
}

function move(from, to) {
  if (to < 0 || to >= draft.panels.length || from === to) return
  const [p] = draft.panels.splice(from, 1)
  draft.panels.splice(to, 0, p)
  paintEditor()
  saveDraft()
}
function removePanel(i) {
  draft.panels.splice(i, 1)
  paintEditor()
  saveDraft()
}

/** Drag by the grip (mouse or finger) to reorder; the up/down buttons do the same for keyboards. */
function dragRow(row, list) {
  const grip = row.querySelector('.grip')
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    grip.setPointerCapture(e.pointerId)
    const from = Number(row.dataset.i)
    const rows = [...list.children]
    const tops = rows.map((r) => r.getBoundingClientRect())
    const startY = e.clientY
    let to = from
    row.classList.add('lifted')
    const moveTo = (ev) => {
      const dy = ev.clientY - startY
      row.style.transform = `translateY(${dy}px)`
      const mid = tops[from].top + tops[from].height / 2 + dy
      to = tops.findIndex((t) => mid < t.top + t.height)
      if (to < 0) to = rows.length - 1
      rows.forEach((r, i) => {
        if (r === row) return
        const shift = from < to && i > from && i <= to ? -tops[from].height : from > to && i >= to && i < from ? tops[from].height : 0
        r.style.transform = shift ? `translateY(${shift}px)` : ''
      })
    }
    const up = () => {
      grip.removeEventListener('pointermove', moveTo)
      rows.forEach((r) => { r.style.transform = '' })
      row.classList.remove('lifted')
      move(from, to)
    }
    grip.addEventListener('pointermove', moveTo)
    grip.addEventListener('pointerup', up, { once: true })
    grip.addEventListener('pointercancel', up, { once: true })
  })
}

function renameBoard() {
  nameSheet('Rename board', draft.title, 'Rename', (title) => { draft.title = title; paintEditor(); saveDraft() })
}
function deleteBoard() {
  dialog({
    title: `Delete “${draft.title}”?`, text: 'Its panels go too. Traces stay.', ok: 'Delete', danger: true,
    onOk: async () => {
      try {
        await api('DELETE', `/insights/boards/${draft.id}`)
        INS.board = 'overview'
        localStorage.setItem('limeade.board', 'overview')
        doneEditing()
      } catch (e) { toast(e.message) }
    },
  })
}
function resetOverview() {
  dialog({
    title: 'Put the default Overview back?', text: 'Your changes to the Overview are dropped.', ok: 'Put it back',
    onOk: async () => {
      try { await api('DELETE', '/insights/boards/overview'); doneEditing() } catch (e) { toast(e.message) }
    },
  })
}

/** Add panel (no `panel`) or change one. Hand-written queries keep their query unless a pick is changed. */
function panelSheet(panel) {
  const picks = (panel && BV.picksOf(panel)) || { title: panel?.title || '', measure: 'jobs', by: 'role', since: '7d', chart: 'bar' }
  let titleTouched = !!panel
  let changed = !panel
  const custom = panel && !BV.picksOf(panel)
  const titleIn = h('input', { class: 'ins-input', value: picks.title, maxlength: 80, placeholder: 'Panel title' })
  titleIn.addEventListener('input', () => { titleTouched = true })
  const preview = h('div', { class: 'ins-preview' })
  const groups = h('div', {})
  let seq = 0
  const current = () => {
    if (!changed && panel) return { ...panel, title: titleIn.value.trim() || panel.title }
    const title = titleTouched ? titleIn.value : BV.defaultTitle(picks.measure, picks.by, picks.chart)
    return BV.buildPanel({ ...picks, title, id: panel?.id || 'new' })
  }
  const chipRow = (label, opts, key, disabled) => h('div', { class: 'ins-field' }, h('div', { class: 'ins-label' }, label),
    h('div', { class: 'ins-chiprow' }, ...opts.map((o) => h('button', {
      class: `chip${picks[key] === o.id && !(custom && !changed) ? ' on' : ''}`, disabled: disabled ? true : null, 'aria-pressed': String(picks[key] === o.id),
      onclick: () => { picks[key] = o.id; if (key === 'by' && o.id !== 'day' && picks.chart === 'line') picks.chart = 'bar'; changed = true; paint() },
    }, o.label))))
  const windowSel = () => {
    const sel = h('select', { class: 'chip ins-select', 'aria-label': 'Window' }, ...BV.WINDOWS.map((w) => h('option', { value: w.id, selected: picks.since === w.id ? true : null }, w.label)))
    sel.addEventListener('change', () => { picks.since = sel.value; changed = true; paint() })
    return sel
  }
  async function paint() {
    if (!titleTouched) titleIn.value = changed || !panel ? BV.defaultTitle(picks.measure, picks.by, picks.chart) : panel.title
    put(groups,
      custom && !changed ? h('p', { class: 'ins-custom' }, `Built from its own query (${BV.describe(panel)}). Picking below replaces it.`) : null,
      chipRow('Measure', BV.MEASURES, 'measure'),
      chipRow('Group by', BV.GROUPS, 'by', picks.chart === 'number'),
      h('div', { class: 'ins-field' }, h('div', { class: 'ins-label' }, 'Window · chart'),
        h('div', { class: 'ins-chiprow' }, windowSel(), ...BV.CHARTS.map((c) => h('button', {
          class: `chip${picks.chart === c.id && !(custom && !changed) ? ' on' : ''}`, 'aria-pressed': String(picks.chart === c.id),
          onclick: () => { picks.chart = c.id; if (c.id === 'line') picks.by = 'day'; changed = true; paint() },
        }, c.label)))))
    const p = current()
    const mine = ++seq
    preview.replaceChildren(panelCard(p, null))
    try {
      const result = await api('POST', '/insights/query', p.query)
      if (mine === seq) preview.replaceChildren(panelCard(p, { result }))
    } catch (e) { if (mine === seq) preview.replaceChildren(panelCard(p, { error: e.message, status: e.status })) }
  }
  const save = () => {
    const p = current()
    p.title = (titleIn.value.trim() || p.title).slice(0, 80)
    if (!panel) {
      p.id = BV.freshId(p.title, draft.panels.map((x) => x.id), 'panel')
      draft.panels.push(p)
    } else {
      const i = draft.panels.findIndex((x) => x.id === panel.id)
      if (i >= 0) draft.panels[i] = { ...p, id: panel.id, note: changed ? undefined : panel.note, width: changed ? undefined : panel.width }
    }
    el.close()
    paintEditor()
    saveDraft()
  }
  const el = sheet(panel ? 'Change panel' : 'Add panel', 'Built from your traces; it updates live.',
    h('div', { class: 'ins-form' }, h('div', { class: 'ins-field' }, h('div', { class: 'ins-label' }, 'Title'), titleIn), groups, preview),
    h('div', { class: 'acts ins-acts' }, h('button', { class: 'btn ghost', onclick: () => el.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, panel ? 'Save panel' : 'Add panel')))
  el.classList.add('ins-sheet')
  paint()
}

window.openInsights = openInsights
window.insightsTabBar = insightsTabBar
window.insightsAsk = askAssistant
})()
