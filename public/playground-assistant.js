// The Playground's right panel, "Assistant": a small chat of its own that makes and edits skills, outside
// the test (its context is never the test's). On a phone it opens as a sheet. It also owns the skill
// editor every skill pencil opens. The seam with the page is docs/designs/playground-api.md §5; the words
// and state are public/playground-assistant-view.js. Uses app.js's h, put, svg, ICON, api, toast, composer.
'use strict'
;(function () {
const V = window.pgAssistantView
const BOLT = '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>'
const PANEL = '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>'
const narrowScreen = matchMedia('(max-width: 1023.98px)')

const P = {
  test: null, // the open test's id, or null
  testObj: null, // { skills: SetupItem[] } of that test: which skills are on
  thread: V.emptyThread(),
  asking: null, // the skill id "Ask the Assistant to change it" is about, until sent
  host: null, // the page's right column (desktop), or null
  onCollapse: null,
  node: null, // the panel itself; lives in the host, or in the sheet while that's open
  sheetRoot: null,
  editorRoot: null, // the skill editor while it's open
  box: null, // the thread's scroll box
  comp: null,
  loadSeq: 0,
}

// ---------- the panel ----------

function build() {
  if (P.node) return P.node
  P.box = h('div', { class: 'pga-thread scroll', role: 'log', 'aria-live': 'polite' })
  P.comp = composer({ hint: V.HINT, onSend: send, onStop: stop })
  P.comp.classList.add('pga-composer')
  P.askChip = h('div', { class: 'pga-asking', hidden: true })
  P.node = h('div', { class: 'pga' },
    h('div', { class: 'pga-head' },
      h('div', { class: 'pga-titles' }, h('h2', {}, 'Assistant'), h('p', {}, 'Makes and edits skills. Not part of the test.')),
      h('button', { class: 'pga-collapse wide-only', 'aria-label': 'Hide the Assistant', title: 'Hide the Assistant', onclick: () => P.onCollapse?.() }, svg(PANEL))),
    P.box, P.askChip, P.comp)
  return P.node
}

function mount(el, opts = {}) {
  P.host = el
  P.onCollapse = typeof opts.onCollapse === 'function' ? opts.onCollapse : null
  build()
  P.node.querySelector('.pga-collapse').hidden = !P.onCollapse
  if (!P.sheetRoot) el.replaceChildren(P.node)
  setTest(opts.test ?? null)
}

function setTest(id) {
  id = id || null
  const changed = id !== P.test
  P.test = id
  if (changed) { P.thread = V.emptyThread(); P.testObj = null; paint() }
  load()
}

/** The thread and the test's skill switches from the hub. */
async function load() {
  const seq = ++P.loadSeq
  const q = P.test ? `?test=${encodeURIComponent(P.test)}` : ''
  try {
    const [r, t] = await Promise.all([
      api('GET', `/playground/helper${q}`),
      P.test ? api('GET', `/playground/tests/${encodeURIComponent(P.test)}`).catch(() => null) : null,
    ])
    if (seq !== P.loadSeq) return
    P.thread = V.fromHub(r)
    P.testObj = t ? { skills: t.skills || [] } : null
  } catch (e) {
    if (seq !== P.loadSeq) return
    P.loadError = e.message
  }
  paint()
}

async function send(text) {
  const body = { text }
  if (P.test) body.test = P.test
  if (P.asking) body.skill = P.asking
  const r = await api('POST', '/playground/helper/messages', body)
  // His message shows at once; the hub's own copy (same id) replaces it.
  P.thread = V.applyEvent(P.thread, { kind: 'message', message: { id: r.messageId, role: 'user', text, at: new Date().toISOString() } })
  P.thread.running = true
  P.asking = null
  paint()
}

function stop() {
  api('POST', '/playground/helper/stop', P.test ? { test: P.test } : {}).catch((e) => toast(e.message))
}

// ---------- drawing ----------

const STEP_ICON = { cmd: 'term', edit: 'pencil', read: 'file', search: 'search', web: 'globe', worker: 'person', skill: null, mcp: 'chip', other: 'info' }
function stepIcon(kind) {
  return kind === 'skill' ? svg(BOLT) : svg(ICON[STEP_ICON[kind] || 'info'])
}

function stepRows(steps, done) {
  if (!steps || !steps.length) return null
  return h('div', { class: 'pga-steps' }, steps.map((s) => {
    const r = V.stepRow(s, done, window.stepLine)
    return h('div', { class: 'pga-step' }, stepIcon(r.kind), h('span', { class: 'words' }, r.text, r.code ? [' ', h('code', {}, r.code)] : null))
  }))
}

function card(m) {
  const rows = V.cardRows(m, P.test ? P.testObj || { skills: [] } : null)
  if (!rows.length) return null
  return h('div', { class: 'pga-cards' }, rows.map((r) => h('div', { class: 'pga-card' },
    h('button', { class: 'pga-card-name', onclick: () => openSkill(r.id), title: `Open ${r.id}` }, svg(BOLT), h('span', {}, r.id), h('span', { class: 'size' }, r.tokens)),
    r.state === 'off'
      ? h('button', { class: 'pga-card-state off', onclick: () => turnOn(r.id) }, V.cardLabel(r.state))
      : h('span', { class: `pga-card-state ${r.state}` }, V.cardLabel(r.state)))))
}

function messageNodes(m) {
  if (m.role === 'user') return h('div', { class: 'bubble' }, m.text)
  if (m.role === 'error') return h('div', { class: 'pga-error' }, m.text)
  return h('div', { class: 'pga-reply' }, stepRows(m.steps, true),
    m.text || (m.skills && m.skills.length) ? h('div', { class: 'reply-card' }, m.text ? h('div', { html: md.render(m.text) }) : null, card(m)) : null)
}

function paint() {
  if (!P.node) return
  const atEnd = P.box.scrollHeight - P.box.scrollTop - P.box.clientHeight < 40
  const th = P.thread
  const kids = th.messages.map(messageNodes)
  if (th.live) {
    kids.push(h('div', { class: 'pga-reply live' }, stepRows(th.live.steps, false),
      th.live.text ? h('div', { class: 'reply-card' }, h('div', { html: md.render(th.live.text) })) : null))
  }
  if (th.running && !(th.live && th.live.text)) kids.push(h('div', { class: 'status-line pga-working' }, h('span', { class: 'spin' }), 'Working on it…'))
  if (!kids.length) {
    kids.push(h('div', { class: 'pga-empty' },
      h('p', {}, 'Ask for a new skill, or a change to one you have. It reads what it needs, writes the skill and saves it with your skills.'),
      h('p', {}, P.test ? 'A skill it makes is switched on in this test, and nowhere else.' : 'Open a test to try a skill as soon as it’s made.'),
      P.loadError ? h('p', { class: 'pga-error' }, P.loadError) : null))
  }
  put(P.box, kids)
  if (atEnd || th.live) P.box.scrollTop = P.box.scrollHeight
  P.comp.setBusy(!!th.running)
  P.askChip.hidden = !P.asking
  if (P.asking) {
    put(P.askChip, svg(BOLT), h('span', {}, 'Changing ', h('b', {}, P.asking)),
      h('button', { 'aria-label': 'Not about this skill', onclick: () => { P.asking = null; paint() } }, svg(ICON.close)))
  }
  const ta = P.comp.querySelector('textarea')
  ta.placeholder = P.asking ? V.changeHint(P.asking) : V.HINT
}

async function turnOn(id) {
  if (!P.test) return
  try {
    const t = await api('PATCH', `/playground/tests/${encodeURIComponent(P.test)}`, { skills: { [id]: true } })
    if (t && Array.isArray(t.skills)) P.testObj = { skills: t.skills }
    paint()
  } catch (e) { toast(e.message) }
}

// ---------- phone: the panel as a sheet ----------

// The sheet and the editor each add one history entry, so the phone's Back (or a swipe) closes the one on
// top and nothing under it; their own close buttons step back over that entry (same as the file viewer).
const sheetNav = window.fileView.viewerNav(history, () => {
  P.sheetRoot?.remove()
  P.sheetRoot = null
  if (P.host) P.host.replaceChildren(P.node)
})
const editorNav = window.fileView.viewerNav(history, () => {
  P.editorRoot?.remove()
  P.editorRoot = null
})

/** app.js's popstate asks this first: true when Back closed the editor or the sheet. */
function popped() {
  return editorNav.popped() || sheetNav.popped()
}

// Esc closes the editor (or the sheet) and nothing under it, before app.js's own Esc closes a page.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  const nav = editorNav.open ? editorNav : sheetNav.open ? sheetNav : null
  if (!nav) return
  e.stopImmediatePropagation()
  nav.close()
}, true)

function openSheet() {
  build()
  if (P.sheetRoot) return
  P.sheetRoot = h('div', { class: 'pga-sheet-root' },
    h('div', { class: 'scrim', onclick: () => sheetNav.close() }),
    h('div', { class: 'sheet pga-sheet', role: 'dialog', 'aria-label': 'Assistant' }, h('div', { class: 'handle' }), P.node))
  document.body.append(P.sheetRoot)
  wentElsewhere()
  sheetNav.opened()
  if (!P.host) load()
  paint()
  P.box.scrollTop = P.box.scrollHeight
}

// Back from phone to computer width: the panel goes home to its column.
narrowScreen.addEventListener('change', () => { if (!narrowScreen.matches && P.host && P.sheetRoot) sheetNav.close() })

/** "Ask the Assistant to change it": the panel shows, about that skill, ready to type. */
function askAbout(id) {
  P.asking = id
  // offsetParent is null for a fixed column, so ask the layout whether the column takes any room.
  const visible = P.host && P.host.isConnected && P.host.getClientRects().length > 0 && !narrowScreen.matches
  if (!visible) openSheet()
  paint()
  P.comp.querySelector('textarea').focus()
}

// ---------- the skill editor (every skill pencil) ----------

async function openSkill(id) {
  let skill
  try { skill = await api('GET', `/playground/skills/${encodeURIComponent(id)}`) } catch (e) { return toast(e.message) }
  P.editorRoot?.remove()
  const ro = skill.editable === false
  const ta = h('textarea', { class: 'pga-md mono', spellcheck: 'false', 'aria-label': 'SKILL.md', readonly: ro })
  ta.value = skill.content || ''
  const nameOf = () => (/^name:\s*(.*)$/m.exec(ta.value) || [])[1]?.trim() || skill.id
  const nameField = h('input', { class: 'pga-name', value: nameOf(), readonly: true, 'aria-label': 'Name', tabindex: '-1' })
  ta.addEventListener('input', () => { nameField.value = nameOf() })
  const sub = h('div', { class: 'pga-ed-sub' }, V.skillSubtitle(skill, P.testObj))
  const close = () => editorNav.close()
  const save = async () => {
    const bad = V.checkSkill(ta.value)
    if (bad) return toast(bad)
    saveBtns.forEach((b) => { b.disabled = true })
    try {
      const r = await api('PUT', `/playground/skills/${encodeURIComponent(skill.id)}`, P.test ? { content: ta.value, test: P.test } : { content: ta.value })
      if (r && r.test && Array.isArray(r.test.skills)) P.testObj = { skills: r.test.skills }
      toast(`Saved ${skill.id}`)
      close()
      paint()
    } catch (e) { toast(e.message) } finally { saveBtns.forEach((b) => { b.disabled = false }) }
  }
  const saveBtns = ro ? [] : [h('button', { class: 'btn primary', onclick: save }, 'Save')]
  // The same link sits under the text on a phone and beside the buttons on a computer.
  const ask = () => (ro ? null : h('button', { class: 'pga-ask', onclick: () => askFromEditor(skill.id) }, 'Ask the Assistant to change it'))
  const root = h('div', { class: 'pga-editor-root' },
    h('div', { class: 'scrim wide-only', onclick: close }),
    h('div', { class: 'pga-editor', role: 'dialog', 'aria-label': `Edit ${skill.id}` },
      h('div', { class: 'pga-ed-head' },
        h('button', { class: 'pga-back narrow-only', 'aria-label': 'Back', onclick: close }, svg(ICON.back)),
        h('div', { class: 'pga-ed-titles' }, h('h2', {}, skill.id), sub)),
      h('div', { class: 'pga-ed-body' },
        h('label', { class: 'pga-label narrow-only' }, 'Name'), h('div', { class: 'narrow-only' }, nameField),
        h('label', { class: 'pga-label' }, 'SKILL.md'), ta,
        h('div', { class: 'pga-ed-ask narrow-only' }, ask())),
      h('div', { class: 'pga-ed-foot' },
        h('span', { class: 'wide-only pga-ed-askslot' }, ask()),
        h('button', { class: 'btn ghost wide-only', onclick: close }, ro ? 'Close' : 'Cancel'),
        saveBtns)))
  P.editorRoot = root
  document.body.append(root)
  wentElsewhere()
  editorNav.opened()
  if (!narrowScreen.matches) ta.focus()
}

/**
 * The editor steps back over its history entry first; the sheet's entry goes on only after that Back has
 * landed, or the Back would take the sheet's entry instead.
 */
function askFromEditor(id) {
  const stepping = editorNav.open && history.state?.viewer
  editorNav.close()
  if (stepping) addEventListener('popstate', () => setTimeout(() => askAbout(id)), { once: true })
  else askAbout(id)
}

// ---------- live events ----------

document.addEventListener('playground', (e) => {
  const d = e.detail || {}
  if (V.isMine(d, P.test)) {
    P.thread = V.applyEvent(P.thread, d)
    if (d.kind === 'message' && d.message && Array.isArray(d.message.skills) && d.message.skills.length && P.test) load() // its switches changed
    return paint()
  }
  // The test's switches moved (a toggle on the page, a turn): keep the cards' "On in your test" true.
  if (!d.helper && d.kind === 'context' && d.test && d.test === P.test && Array.isArray(d.skills)) {
    P.testObj = { skills: d.skills }
    paint()
  }
})
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (P.host || P.sheetRoot)) load() })

window.playgroundAssistant = { mount, setTest, openSheet, openSkill, popped }
})()
