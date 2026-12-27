// Playground: try one agent on one engine + model with its own on/off skills and MCPs, in a scratch folder.
// Left: Test setup (agent card, context bar, MCPs, Skills). Centre: the test chat. Right: the Assistant
// panel, which another script fills (window.playgroundAssistant, docs/designs/playground-api.md §5); this
// page only gives it an empty column (#pg-assistant-slot) and calls mount / setTest / openSheet / openSkill.
// Phones: the side panels open as sheets, with a context strip under the title. Rules and words live in
// playground.js; this file is the DOM. Uses app.js's DOM helpers, api(), sheet(), composer() and chip().
'use strict'
;(function () {
  const PG = window.playground
  const P = {
    built: false,
    options: null,
    test: null, // the open Test from the hub, or null before the first message
    tests: null, // the list of past tests (summaries, newest first), like the Chat list
    listing: true, // the list shows, not a test; a row or + opens one
    live: null, // the reply being written: { replyId, text, steps }
    pick: null, // before the first message: { agent, engine, model, effort, skills, mcps }
    choosingAgent: false, // the agent list shows instead of the agent card
    open: { skills: false, mcps: false }, // "All 24 skills" unfolded
    folded: { agent: false, mcps: false, skills: false }, // a section's chevron
    left: localStorage.getItem('pg.left') !== 'closed',
    right: localStorage.getItem('pg.right') !== 'closed',
    error: null,
    el: {},
  }
  const PICON = {
    flask: '<path d="M9.5 3h5M10 3v6.2L4.8 18.4A1.8 1.8 0 0 0 6.4 21h11.2a1.8 1.8 0 0 0 1.6-2.6L14 9.2V3M7.5 14h9"/>',
    robot: '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4M9.5 13v1.5M14.5 13v1.5"/>',
    skill: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
    plug: '<path d="M9 3v4M15 3v4M6 7h12v4a6 6 0 0 1-12 0zM12 17v4"/>',
    panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/>',
    panelR: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>',
    clock: '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6M3.5 4v4h4M12 7.5V12l3 2"/>',
    compose: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
    bubble: '<path d="M4 5h16v11H8l-4 4z"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    term: '<path d="M4 7l5 5-5 5M12 17h8"/>',
  }
  const ico = (name) => svg(PICON[name] || ICON[name] || ICON.chip)
  const narrow = () => !wide.matches
  const shown = () => {
    if (P.test) return P.test
    const d = PG.draftTest(P.options, P.pick, P.preview)
    // While a new pick is measured, the last one's rows stay up, marked as being measured.
    if (d.context.pending && P.previewLast?.data) d.context = { ...P.previewLast.data.context, pending: true }
    return d
  }

  /** A draft's context comes from the hub (POST /playground/preview), once per pick. */
  async function ensurePreview() {
    if (P.test || !P.options || !P.pick?.agent || !P.pick?.model) return
    const key = PG.previewKey(P.pick)
    if (P.preview?.key === key) return
    P.preview = { key, data: null }
    const { agent, engine, model, skills, mcps } = P.pick
    try {
      const data = await api('POST', '/playground/preview', { agent, engine, model, skills, mcps })
      if (P.preview?.key !== key) return
      P.preview = P.previewLast = { key, data }
    } catch {
      if (P.preview?.key === key) P.preview = { key, data: null, failed: true }
      return
    }
    paintSetup()
    paintHead()
  }
  const agentOf = (id) => P.options?.agents.find((a) => a.id === id) || null

  // ---------- loading ----------

  /** setTab('playground') calls this: builds the page once, then loads what it needs. */
  function openPlayground() {
    if (!P.built) build()
    load()
  }

  async function load() {
    try {
      P.options = await api('GET', '/playground/options')
      P.error = null
      const d = P.options.defaults || {}
      if (!P.pick) P.pick = { agent: d.agent, engine: d.engine, model: d.model, effort: d.effort, skills: {}, mcps: {} }
      P.tests = (await api('GET', '/playground/tests')).tests || []
      if (P.test) P.test = await api('GET', `/playground/tests/${encodeURIComponent(P.test.id)}`)
    } catch (e) {
      P.error = e.status === 404 ? 'The Playground needs a newer hub.' : e.message
    }
    tellAssistant()
    paint()
  }

  /** The hub's `playground` events, forwarded by app.js. */
  document.addEventListener('playground', (e) => {
    const d = e.detail || {}
    if (d.helper) return
    if (d.kind === 'skills') return void (P.built && S.tab === 'playground' && reloadOptions())
    // An engine's own share was just measured: a draft asks again (an open test hears its own context event).
    if (d.kind === 'measured') return void (!P.test && P.built && ((P.preview = null), ensurePreview()))
    if (d.kind === 'test' && d.summary && P.tests) { P.tests = PG.listWith(P.tests, d.summary); paintList() }
    const what = PG.applyEvent(P, d)
    if (what === 'none') return
    if (what === 'live' || what === 'chat') paintChat()
    if (what === 'setup' || what === 'all') paintSetup()
    if (what === 'all' || what === 'chat') paintHead()
    paintComposer()
  })

  async function reloadOptions() {
    try { P.options = await api('GET', '/playground/options') } catch { return }
    if (P.test) try { P.test = await api('GET', `/playground/tests/${encodeURIComponent(P.test.id)}`) } catch {}
    paint()
  }

  // ---------- the page frame ----------

  function build() {
    P.built = true
    const view = $('#view-playground')
    P.el.list = h('div', { class: 'scroll pg-list' })
    P.el.setup = h('div', { class: 'pg-setup-body' })
    P.el.left = h('aside', { class: 'pg-left', 'aria-label': 'Test setup' },
      h('div', { class: 'pg-panel-head' },
        h('div', { class: 'titles' }, h('h2', {}, 'Test setup'), h('div', { class: 'sub' }, 'Which agent, and what it can use')),
        h('button', { class: 'pg-icon', 'aria-label': 'Hide test setup', title: 'Hide test setup', onclick: () => setPanel('left', false) }, ico('panel'))),
      P.el.setup)
    P.el.title = h('h1', {})
    P.el.sub = h('div', { class: 'sub' })
    P.el.strip = h('button', { class: 'pg-strip', onclick: () => { P.rowsOpen = true; openSetupSheet() } })
    P.el.leftBtn = h('button', { class: 'pg-icon pg-wide', 'aria-label': 'Show test setup', title: 'Show test setup', onclick: () => setPanel('left', true) }, ico('panel'))
    P.el.rightBtn = h('button', { class: 'hbtn pg-open-right', 'aria-label': 'Assistant', title: 'Assistant: makes and edits skills', onclick: openAssistant }, ico('bubble'))
    P.el.head = h('div', { class: 'pg-head' },
      h('button', { class: 'pg-icon pg-narrow', 'aria-label': 'All tests', onclick: showList }, svg(ICON.back)),
      P.el.leftBtn,
      h('div', { class: 'titles' }, P.el.title, P.el.sub),
      h('button', { class: 'hbtn pg-wide', 'aria-label': 'All tests', title: 'All tests', onclick: showList }, ico('clock')),
      h('button', { class: 'hbtn pg-wide', 'aria-label': 'New chat', title: 'New chat', onclick: newTest }, ico('compose')),
      P.el.deleteBtn = h('button', { class: 'hbtn pg-wide', 'aria-label': 'Delete this test', title: 'Delete this test', onclick: deleteTest }, svg(ICON.trash)),
      P.el.moreBtn = h('button', { class: 'hbtn pg-narrow', 'aria-label': 'More', title: 'More', onclick: testActions }, svg(ICON.more)),
      P.el.rightBtn)
    P.el.thread = h('div', { class: 'pg-thread scroll' })
    P.el.composer = composer({ hint: 'Message...', onSend: send, onStop: stop })
    P.el.composer.classList.add('pg-composer')
    P.el.composerWrap = h('div', { class: 'pg-composer-wrap' }, P.el.composer)
    P.el.centre = h('section', { class: 'pg-centre' }, P.el.head, P.el.strip, P.el.thread, P.el.composerWrap)
    // The Assistant panel's column: empty here, filled by playground-assistant.js.
    P.el.right = h('aside', { class: 'pg-assistant', id: 'pg-assistant-slot', 'aria-label': 'Assistant' })
    P.el.page = h('div', { class: 'pg' }, P.el.left, P.el.centre, P.el.right)
    view.append(P.el.list, P.el.page)
    wide.addEventListener('change', paintPanels)
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePicker() })
    document.addEventListener('pointerdown', (e) => { if (P.el.picker && !P.el.picker.contains(e.target) && !e.target.closest('.pg-combo')) closePicker() })
  }

  function setPanel(side, open) {
    P[side] = open
    localStorage.setItem(`pg.${side}`, open ? 'open' : 'closed')
    paintPanels()
  }

  function paintPanels() {
    const pa = window.playgroundAssistant
    const rightOn = !!pa && P.right
    P.el.left.hidden = narrow() || !P.left
    P.el.leftBtn.hidden = narrow() || P.left
    P.el.right.hidden = narrow() || !rightOn
    // The bubble opens the Assistant: always on a phone (as a sheet), on a computer when its column is shut.
    P.el.rightBtn.hidden = !pa || (!narrow() && rightOn)
    if (rightOn && !narrow() && !P.mounted) {
      P.mounted = true
      try { pa.mount(P.el.right, { test: P.test?.id || null, onCollapse: () => setPanel('right', false) }) } catch (e) { console.error(e) }
    }
  }

  function openAssistant() {
    const pa = window.playgroundAssistant
    if (!pa) return
    if (narrow()) pa.openSheet()
    else setPanel('right', true)
  }

  function tellAssistant() {
    const id = P.test?.id || null
    if (P.told === id) return
    P.told = id
    try { window.playgroundAssistant?.setTest(id) } catch (e) { console.error(e) }
  }

  function paint() {
    if (typeof syncRoute === 'function') syncRoute() // an open test is in the URL, so a reload comes back to it
    void ensurePreview()
    paintList()
    paintPanels()
    paintHead()
    paintSetup()
    paintChat()
    paintComposer()
  }

  function paintHead() {
    const t = P.test
    P.el.deleteBtn.hidden = P.el.moreBtn.hidden = !t
    P.el.title.textContent = P.error ? 'Playground' : t ? t.title || 'New chat' : 'New chat'
    put(P.el.sub, PG.testLine(P.options, t))
    // Phone: "Context 31% ▬▬ developer · 3 skills · 1 MCP ›"
    const view = P.options ? shown() : null
    P.el.strip.hidden = !view
    if (!view) return
    const bar = PG.contextBar(view.context)
    const cost = PG.testCost(view)
    put(P.el.strip,
      h('span', { class: 'pg-strip-label' }, 'Context ', h('b', {}, bar.short)),
      h('span', { class: 'pg-strip-bar' }, h('span', { style: `width:${Math.min(100, bar.percent)}%` })),
      cost ? h('span', { class: 'pg-strip-cost mono', title: COST_HINT }, cost.text) : null,
      h('span', { class: 'pg-strip-setup' }, PG.setupLine(view)), svg(ICON.chevR))
    P.el.strip.setAttribute('aria-label', `${bar.title}.${cost ? ` ${cost.text} at API prices.` : ''} ${PG.setupLine(view)}. Open test setup`)
  }

  // ---------- the list of tests (the Chat list's rows, ⋯ menu and topbar) ----------

  /** The list, or the open test: the topbar (title, menu, +) shows only over the list. */
  function paintList() {
    if (!P.built) return
    P.el.list.hidden = !P.listing
    P.el.page.hidden = P.listing
    document.body.classList.toggle('pg-listing', P.listing)
    if (!P.listing) return
    if (!P.tests) return put(P.el.list, P.error ? h('div', { class: 'note' }, P.error) : h('div', { class: 'working' }, h('span', { class: 'spin' })))
    if (!P.tests.length) return put(P.el.list, h('div', { class: 'note' }, 'No tests yet. Tap + to try an agent.'))
    put(P.el.list, P.tests.map(testRow))
  }

  function testRow(t) {
    const on = P.test?.id === t.id
    return h('div', { class: 'chat-row' + (on ? ' on' : '') },
      h('button', { class: 'row-item' + (on ? ' on' : ''), onclick: () => openTest(t.id) },
        h('div', { class: 'body' },
          h('div', { class: 'line1' },
            P.test?.id === t.id && P.test.running ? h('span', { class: 'state-dot st-working pulse', style: 'margin-top:0' }) : null,
            h('span', { class: 't' }, t.title || 'New chat'), h('span', { class: 'ago' }, ago(t.updatedAt))),
          h('div', { class: 'now' }, PG.testLine(P.options, t)),
          t.preview ? h('div', { class: 's one' }, t.preview) : null)),
      h('button', { class: 'row-more', 'aria-label': `Rename or delete ${t.title || 'New chat'}`, onclick: () => rowActions(t) }, svg(ICON.more)))
  }

  /**
   * Opening a test adds one history entry, as opening a chat does, so the phone's Back (or a swipe, or the
   * browser's Back) returns to the list; the back arrow steps back over that entry itself.
   */
  const testNav = window.fileView.viewerNav(history, listShown)
  function showList() {
    if (testNav.open) testNav.close()
    else listShown()
  }
  function listShown() {
    P.listing = true
    closePicker()
    paint()
    if (P.tests) api('GET', '/playground/tests').then((r) => { P.tests = r.tests || []; paintList() }).catch(() => {})
  }

  async function openTest(id) {
    try {
      wentElsewhere()
      showTest(P.test?.id === id ? P.test : await api('GET', `/playground/tests/${encodeURIComponent(id)}`))
    } catch (e) { toast(e.message) }
  }
  function showTest(t, onEntry = false) {
    if (P.test?.id !== t.id) { P.test = t; P.live = null; P.toEnd = true }
    P.listing = false
    testNav.opened(onEntry)
    tellAssistant()
    paint()
  }

  /** The + over the list: a fresh chat with the agent, engine and model of the newest test. */
  function newFromList() {
    if (!P.options) return
    wentElsewhere()
    const last = P.tests?.[0]
    P.test = null
    if (last) P.pick = { ...P.pick, agent: last.agent, engine: last.engine, model: last.model, chosen: true }
    P.listing = false
    testNav.opened()
    newTest()
  }

  /** A row's ⋯: Rename and Delete, as on the Chat list. */
  function rowActions(t) {
    const el = sheet(t.title || 'New chat', PG.testLine(P.options, t),
      h('button', { class: 'pick attach-pick', onclick: () => { el.close(); setTimeout(() => renameTest(t), 50) } }, svg(ICON.pencil), h('span', {}, h('div', { class: 'name' }, 'Rename'))),
      h('button', { class: 'pick attach-pick', onclick: () => { el.close(); setTimeout(() => askDelete(t, listDeleted), 50) } }, svg(ICON.trash), h('span', {}, h('div', { class: 'name' }, 'Delete'))))
  }

  function renameTest(t) {
    const input = h('input', { value: t.title || '', maxlength: 80, 'aria-label': 'Test name' })
    const save = async () => {
      const title = input.value.trim()
      if (!title) return
      try {
        const r = await api('PATCH', `/playground/tests/${encodeURIComponent(t.id)}`, { title })
        P.tests = PG.listWith(P.tests, { ...t, title: r.title, updatedAt: r.updatedAt })
        if (P.test?.id === t.id) P.test.title = r.title
        paint()
        el.close()
      } catch (e) { toast(e.message) }
    }
    input.addEventListener('keydown', (e) => e.key === 'Enter' && save())
    const el = sheet('Rename test', null, h('div', { class: 'field', style: 'margin:6px 16px 12px' }, input),
      h('div', { style: 'padding:0 16px' }, h('button', { class: 'btn primary wide', onclick: save }, 'Save')))
    input.focus()
    input.select()
  }

  /** Deleted from the list: it leaves the list; if it was the open test, nothing is open any more. */
  function listDeleted(t) {
    P.tests = PG.listWithout(P.tests, t.id)
    if (P.test?.id === t.id) { P.test = null; P.live = null; tellAssistant() }
    paint()
  }

  // ---------- Test setup ----------

  function paintSetup() {
    if (!P.built) return
    put(P.el.setup, setupBody())
    if (P.el.setupSheet?.isConnected) put(P.el.setupSheet.querySelector('.pg-setup-body'), setupBody())
  }

  function setupBody() {
    if (P.error) return h('div', { class: 'pg-note' }, P.error)
    if (!P.options) return h('div', { class: 'pg-note' }, 'Loading…')
    const view = shown()
    const agent = agentOf(view.agent)
    // A fresh test with no agent card yet (02): the list is the first thing, the context bar under it.
    // Phones pick from a sheet instead (07), so the card always shows there.
    const list = !narrow() && (P.choosingAgent || (!P.test && !P.pick.chosen))
    const agentSec = section('agent', 'Agent',
      list ? h('span', { class: 'pg-count' }, `Pick one of ${P.options.agents.length}`)
        : h('button', { class: 'pg-link', onclick: changeAgent }, 'Change ›'),
      list ? agentList(view.agent, (id) => pickAgent(id)) : agentCard(agent))
    const ctx = contextBlock(view.context, view)
    if (list) return [agentSec, ctx]
    const own = !PG.switchable(P.options, view.engine)
    return [agentSec, ctx,
      own ? h('div', { class: 'pg-own' }, `${PG.engineOf(P.options, view.engine)?.label || view.engine} runs with its own skills and MCPs, so these can't be switched here.`) : null,
      section('mcps', 'MCPs', h('span', { class: 'pg-count' }, PG.sectionCount(view.mcps)), itemList('mcps', view.mcps, agent)),
      section('skills', 'Skills', h('span', { class: 'pg-count' }, PG.sectionCount(view.skills)), itemList('skills', view.skills, agent))]
  }

  function section(key, title, right, body) {
    const folded = P.folded[key]
    return h('div', { class: `pg-sec${folded ? ' folded' : ''}` },
      h('div', { class: 'pg-sec-head' },
        h('button', { class: 'pg-sec-toggle', 'aria-expanded': String(!folded), onclick: () => { P.folded[key] = !folded; paintSetup() } },
          svg(folded ? ICON.chevR : ICON.chevD), h('span', {}, title)),
        right),
      folded ? null : body)
  }

  function brings(agent) {
    const own = [...(agent?.skills || []).map((id) => ['skill', id]), ...(agent?.mcps || []).map((id) => ['plug', id])]
    if (!own.length) return null
    const name = (kind, id) => kind === 'plug' ? (P.options.mcps.find((m) => m.id === id)?.name || id) : id
    return h('div', { class: 'pg-brings' }, h('span', { class: 'pg-brings-label' }, 'Brings'),
      own.map(([kind, id]) => h('span', { class: 'pg-tag' }, ico(kind), name(kind, id))))
  }

  function agentCard(agent) {
    if (!agent) return h('div', { class: 'pg-note' }, 'This agent is gone. Pick another.')
    return h('div', { class: 'pg-card pg-agent' },
      h('span', { class: 'pg-agent-ico' }, ico('robot')),
      h('div', { class: 'pg-agent-text' },
        h('div', { class: 'name' }, agent.name || agent.id),
        h('div', { class: 'desc' }, agent.description || ''),
        brings(agent)))
  }

  function agentList(current, onPick) {
    return h('div', { class: 'pg-card pg-agents', role: 'radiogroup', 'aria-label': 'Agent' }, P.options.agents.map((a) => {
      const on = a.id === current
      return h('button', { class: `pg-agent-row${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on), onclick: () => onPick(a.id) },
        h('span', { class: 'radio' }),
        h('span', { class: 'pg-agent-text' },
          h('div', { class: 'name' }, a.name || a.id),
          h('div', { class: 'desc' }, a.description || ''),
          on ? brings(a) : null))
    }))
  }

  function contextBlock(context, test) {
    const bar = PG.contextBar(context)
    const cost = PG.testCost(test)
    const open = !!P.rowsOpen
    const flip = () => { P.rowsOpen = !open; paintSetup() }
    return h('div', { class: `pg-context${open ? ' open' : ''}` },
      h('button', { class: 'pg-context-tap', 'aria-expanded': String(open), 'aria-label': `${bar.title}. ${open ? 'Hide' : 'Show'} everything in it`, onclick: flip },
        h('div', { class: 'pg-context-head' }, h('h3', {}, bar.title), h('span', { class: 'mono' }, bar.amount, svg(open ? ICON.chevD : ICON.chevR))),
        h('div', { class: 'pg-bar', role: 'img', 'aria-label': `${bar.title}: ${bar.parts.map((p) => p.text).join(', ')}` },
          bar.parts.map((p) => h('span', { class: `pg-part ${p.key}`, style: `width:${p.width}%` }))),
        h('div', { class: 'pg-legend' }, bar.parts.map((p) => h('span', { class: `pg-key ${p.key}` }, h('i', {}), p.text)))),
      bar.pending ? h('div', { class: 'pg-estimate' }, 'Measuring this setup…')
        : bar.estimate && context?.rows?.length ? h('div', { class: 'pg-estimate' }, 'Some rows are estimates until the first reply') : null,
      open ? contextRowList(context) : null,
      cost ? h('div', { class: 'pg-cost', title: COST_HINT },
        h('span', {}, 'This test ', h('b', { class: 'mono' }, cost.text)), h('span', { class: 'pg-cost-hint' }, 'at API prices')) : null)
  }

  /** Everything sent, row by row, in the setup lists' rows: what it is, how it's known, its tokens. */
  function contextRowList(context) {
    const groups = PG.contextRows(context)
    if (!groups.length) return h('div', { class: 'pg-card pg-ctx-rows' }, h('div', { class: 'pg-note' }, 'Measuring…'))
    return h('div', { class: 'pg-card pg-items pg-ctx-rows' },
      groups.map((g) => [
        h('div', { class: `pg-ctx-group ${g.key}` }, h('span', { class: `pg-key ${g.key}` }, h('i', {}), g.label), h('span', { class: 'mono' }, g.total)),
        g.rows.map((r) => h('div', { class: 'pg-item on pg-ctx-row' },
          h('div', { class: 'pg-item-text' },
            h('div', { class: 'name' }, h('span', { class: 'n', title: r.label }, r.label), h('span', { class: `pg-how ${r.kind}` }, r.how)),
            h('div', { class: 'pg-sub' }, h('span', { class: 'n wrap' }, r.basis))),
          h('span', { class: 'pg-size mono' }, r.tokens))),
      ]),
      h('div', { class: 'pg-ctx-window' }, PG.windowLine(context)))
  }

  function itemList(kind, items, agent) {
    const { rows, hidden } = PG.visibleItems(items, P.open[kind])
    const word = kind === 'skills' ? 'skills' : 'MCPs'
    if (!items.length) return h('div', { class: 'pg-card' }, h('div', { class: 'pg-note' }, kind === 'skills' ? 'No skills yet' : 'No MCP servers yet'))
    return h('div', { class: 'pg-card pg-items' },
      rows.map((i) => itemRow(kind, i, agent)),
      hidden ? h('button', { class: 'pg-more', onclick: () => { P.open[kind] = true; paintSetup() } }, `All ${items.length} ${word}`)
        : P.open[kind] && items.length > 5 ? h('button', { class: 'pg-more', onclick: () => { P.open[kind] = false; paintSetup() } }, 'Show fewer') : null)
  }

  function itemRow(kind, i, agent) {
    const lit = PG.fromAgent(i)
    const note = PG.itemNote(i)
    return h('div', { class: `pg-item${i.on ? ' on' : ''}${lit ? ' from-agent' : ''}` },
      h('div', { class: 'pg-item-text' },
        h('div', { class: 'name' }, h('span', { class: 'n', title: i.name }, i.name), i.new ? h('span', { class: 'pg-new' }, 'new') : null),
        lit || note ? h('div', { class: 'pg-sub' },
          lit ? h('span', { class: 'pg-from' }, ico('robot'), `from ${agent?.name || i.from}`) : null,
          note ? h('span', { class: 'n' }, note) : null) : null),
      h('span', { class: 'pg-size mono' }, PG.k(i.tokens)),
      h('button', { class: 'pg-edit', 'aria-label': `Open ${i.name}`, title: kind === 'skills' ? 'See or change this skill' : 'See this MCP server', onclick: () => (kind === 'skills' ? openSkill(i.id) : openMcp(i)) }, svg(ICON.pencil)),
      h('button', { class: `switch${i.on ? ' on' : ''}`, role: 'switch', 'aria-checked': String(!!i.on), 'aria-label': `${i.name}: ${i.on ? 'on' : 'off'} in this test`, disabled: !PG.switchable(P.options, shown().engine), onclick: () => toggle(kind, i) }))
  }

  /** Toggles change this test only: before the first message they're kept here, then the hub keeps them. */
  async function toggle(kind, item) {
    const on = !item.on
    if (!P.test) {
      P.pick[kind] = { ...P.pick[kind], [item.id]: on }
      return paint()
    }
    item.on = on // shows at once; the hub's answer (and its context event) has the real numbers
    paintSetup()
    try { P.test = await api('PATCH', `/playground/tests/${encodeURIComponent(P.test.id)}`, { [kind]: { [item.id]: on } }) } catch (e) { item.on = !on; toast(e.message) }
    paint()
  }

  function openSkill(id) {
    const pa = window.playgroundAssistant
    if (pa?.openSkill) return pa.openSkill(id)
    toast('The skill editor comes with the Assistant panel')
  }

  async function openMcp(item) {
    const pre = h('pre', { class: 'pg-mcp-json mono' }, 'Loading…')
    sheet(item.name, `MCP server · ${PG.k(item.tokens)} in context · ${item.on ? 'on' : 'off'} in this test`,
      h('div', { class: 'pg-sheet-pad' }, pre,
        h('button', { class: 'btn ghost wide', onclick: () => { history.back(); setTimeout(() => setTab('mcp'), 50) } }, 'Change it on the MCP page')))
    try { pre.textContent = (await api('GET', `/playground/mcps/${encodeURIComponent(item.id)}`)).content } catch (e) { pre.textContent = e.message }
  }

  function changeAgent() {
    if (narrow()) return agentSheet()
    P.choosingAgent = true
    paintSetup()
  }

  function agentSheet() {
    const box = h('div', { class: 'pg-sheet-pad' })
    const el = sheet('Agent', 'One at a time. Its own skills and MCPs switch on.', box)
    put(box, agentList(shown().agent, (id) => { el.close(); pickAgent(id) }))
  }

  /** Picking an agent: before the first message it's just the pick; a test that has messages starts a new chat. */
  async function pickAgent(id) {
    P.choosingAgent = false
    if (!P.test) {
      Object.assign(P.pick, { agent: id, chosen: true, skills: {}, mcps: {} })
      return paint()
    }
    if (id === P.test.agent) return paintSetup()
    await replace({ agent: id }, `New chat with ${agentOf(id)?.name || id}`)
  }

  /** PATCH that may answer 201 with a new test (agent or engine changed on a test with messages). */
  async function replace(body, note) {
    const had = P.test.messages.length > 0
    try {
      P.test = await api('PATCH', `/playground/tests/${encodeURIComponent(P.test.id)}`, body)
      P.live = null
      if (had) toast(note)
    } catch (e) { toast(e.message) }
    tellAssistant()
    paint()
  }

  function openSetupSheet() {
    const el = sheet('Test setup', 'Which agent, and what it can use', h('div', { class: 'pg-setup-body pg-in-sheet' }))
    P.el.setupSheet = el
    paintSetup()
  }

  // ---------- the chat ----------

  function paintChat() {
    if (!P.built) return
    const box = P.el.thread
    const stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    if (P.error) return put(box, h('div', { class: 'empty' }, P.error))
    if (!P.options) return put(box, h('div', { class: 'empty' }, 'Loading…'))
    const msgs = P.test?.messages || []
    if (!msgs.length && !P.test?.running) {
      put(box, h('div', { class: 'pg-blank' }, h('h2', {}, 'Blank canvas'),
        h('p', {}, byWidth('Pick an agent on the left, its runtime and model below, and talk to it.', 'Pick an agent and its runtime and model, and talk to it.'))))
    } else {
      put(box, msgs.map(message), P.test?.running ? liveTurn() : null)
    }
    if (stuck || P.toEnd) box.scrollTop = box.scrollHeight
    P.toEnd = false
  }

  const COST_HINT = 'What these tokens would cost at list API prices. Claude and Codex here run on your subscriptions, so nothing is billed per token. Local models are free; — means the model has no price in the table.'

  function message(m) {
    if (m.role === 'user') return h('div', { class: 'bubble' }, m.text)
    if (m.role === 'error') return h('div', { class: 'error-line' }, m.text)
    const foot = PG.turnFoot(m)
    return h('div', { class: 'pg-turn' },
      steps(m.steps),
      m.text ? h('div', { class: 'md reply-card', html: window.md.render(m.text) }) : null,
      foot ? h('div', { class: 'pg-foot mono', ...('costUsd' in m ? { title: COST_HINT } : {}) }, foot) : null)
  }

  function steps(list) {
    if (!list?.length) return null
    return h('div', { class: 'pg-steps' }, list.map((s) => {
      const v = PG.stepView(s)
      return h('div', { class: `pg-step ${s.kind || 'other'}` }, ico(v.icon),
        h('span', { class: 'what' }, v.verb ? `${v.verb} ` : null, h('span', { class: v.mono ? 'mono t' : v.plain ? '' : 't' }, v.mono ? window.stepLine.maskSecrets(v.target) : v.target)),
        v.added ? h('span', { class: 'added mono' }, v.added) : null)
    }))
  }

  function liveTurn() {
    const l = P.live
    return h('div', { class: 'pg-turn' },
      steps(l?.steps),
      l?.text ? h('div', { class: 'md reply-card', html: window.md.render(l.text) }) : h('div', { class: 'status-line live' }, h('span', { class: 'shimmer' }, 'Thinking…')))
  }

  function paintComposer() {
    if (!P.built || !P.options) return
    const view = shown()
    P.el.composer.querySelector('textarea').placeholder = PG.composerHint(P.options, P.test, P.pick)
    const label = PG.comboLabel(P.options, view.engine, view.model)
    const c = chip(label, null, togglePicker)
    c.classList.add('model', 'pg-combo')
    c.setAttribute('aria-haspopup', 'dialog')
    P.el.composer.setChips([c])
    P.el.composer.setBusy(!!P.test?.running)
  }

  async function send(text) {
    if (!text) return
    if (!P.test) {
      const { agent, engine, model, effort, skills, mcps } = P.pick
      P.test = await api('POST', '/playground/tests', { agent, engine, model, effort, skills, mcps })
      tellAssistant()
    }
    P.toEnd = true
    await api('POST', `/playground/tests/${encodeURIComponent(P.test.id)}/messages`, { text })
    // The user's message and the reply arrive as events; show "Thinking…" meanwhile.
    P.test.running = true
    paint()
  }

  function stop() {
    if (P.test) api('POST', `/playground/tests/${encodeURIComponent(P.test.id)}/stop`).catch((e) => toast(e.message))
  }

  /** The pencil in the header: a fresh chat with the same agent, engine and model. */
  function newTest() {
    if (!P.options) return
    const v = shown()
    P.pick = { agent: v.agent, engine: v.engine, model: v.model, effort: v.effort, skills: {}, mcps: {}, chosen: true }
    P.test = null
    P.live = null
    tellAssistant()
    paint()
  }

  /** Phone: the ⋯ in the header, with Delete (the trash button does it on a computer). */
  function testActions() {
    if (!P.test) return
    const el = sheet(P.test.title || 'New chat', PG.testLine(P.options, P.test),
      h('button', { class: 'pick attach-pick', onclick: () => { el.close(); setTimeout(deleteTest, 50) } }, svg(ICON.trash), h('span', {}, h('div', { class: 'name' }, 'Delete'))))
  }

  /** Ask, then delete a test (its chat, setup and scratch folder); `done(t)` runs once it's gone. */
  function askDelete(t, done) {
    dialog({
      title: 'Delete this test?', text: 'The chat, its setup and its scratch folder go for good. Skills you saved stay.', ok: 'Delete', danger: true,
      onOk: async () => {
        try {
          await api('DELETE', `/playground/tests/${encodeURIComponent(t.id)}`)
          await done(t)
        } catch (e) { toast(e.message) }
      },
    })
  }

  /** Delete the open test from its header, then open the newest one left. */
  function deleteTest() {
    if (P.test) askDelete(P.test, headerDeleted)
  }

  async function headerDeleted(t) {
    if (P.tests) P.tests = PG.listWithout(P.tests, t.id)
    if (P.test?.id !== t.id) return paintList()
    const { tests } = await api('GET', '/playground/tests')
    P.tests = tests || []
    const next = PG.nextAfterDelete(tests, t.id)
    P.live = null
    if (next) P.test = await api('GET', `/playground/tests/${encodeURIComponent(next)}`)
    else { newTest(); return }
    tellAssistant()
    paint()
  }

  // ---------- Engine · Model ----------

  function togglePicker() {
    if (P.el.picker) return closePicker()
    if (narrow()) {
      const el = sheet('Runtime · Model', 'What runs the agent. Changing the runtime starts a new chat.', pickerBody(() => el.close()))
      el.classList.add('pg-picker-sheet')
      return
    }
    P.el.picker = h('div', { class: 'pg-picker', role: 'dialog', 'aria-label': 'Runtime and model' }, pickerBody(closePicker))
    P.el.composerWrap.append(P.el.picker)
  }
  function closePicker() { P.el.picker?.remove(); P.el.picker = null }

  function pickerBody(done) {
    const box = h('div', { class: 'pg-picker-body' })
    const paintBody = () => {
      const v = shown()
      const engines = P.options.engines
      const models = PG.engineOf(P.options, v.engine)?.models || []
      const radio = (on, name, hint, onclick, disabled) => h('button', { class: `pick${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on), disabled, onclick },
        h('span', { class: 'radio' }), h('span', {}, h('div', { class: 'name' }, name), hint ? h('div', { class: 'hint2' }, hint) : null))
      put(box,
        h('div', { class: 'pg-picker-label' }, 'Runtime'),
        h('div', { role: 'radiogroup', 'aria-label': 'Runtime' }, engines.map((e) => radio(e.id === v.engine, e.label, e.ready ? e.maker : e.problem || e.maker, () => setEngine(e.id).then(paintBody), !e.ready && e.id !== v.engine))),
        h('div', { class: 'pg-picker-label' }, 'Model'),
        h('div', { role: 'radiogroup', 'aria-label': 'Model' }, models.length ? models.map((m) => radio(m.id === v.model, m.label, null, () => setCombo({ model: m.id }).then(paintBody)))
          : h('div', { class: 'pg-note' }, 'No models for this runtime')),
        h('div', { class: 'efforts', role: 'radiogroup', 'aria-label': 'Effort' }, (P.options.efforts || []).map((x) =>
          h('button', { class: x === v.effort ? 'on' : '', role: 'radio', 'aria-checked': String(x === v.effort), onclick: () => setCombo({ effort: x }).then(paintBody) }, cap(x)))))
    }
    paintBody()
    box.done = done
    return box
  }

  async function setEngine(id) {
    const v = shown()
    if (id === v.engine) return
    const model = PG.modelFor(P.options, id, v.model)
    if (!P.test) { Object.assign(P.pick, { engine: id, model }); return paint() }
    await replace({ engine: id, model }, `New chat on ${PG.engineOf(P.options, id)?.label || id}`)
  }

  /** Model and effort change mid-test: the next turn uses them. */
  async function setCombo(patch) {
    if (!P.test) { Object.assign(P.pick, patch); return paint() }
    try { P.test = await api('PATCH', `/playground/tests/${encodeURIComponent(P.test.id)}`, patch) } catch (e) { toast(e.message) }
    paint()
  }

  window.openPlayground = openPlayground
  window.newPlaygroundTest = newFromList
  /** app.js's popstate asks this when no page is on top: true when Back closed the open test. */
  window.playgroundTestPopped = () => testNav.popped()
  /** The test on screen (not the list, not a new one not yet sent), for the URL. */
  window.playgroundTestShown = () => (!P.listing && P.test?.id) || null
  /** A reload or Forward onto a test: what shows it again (`onEntry`: it has its history entry). Throws when it can't be read. */
  window.reopenPlaygroundTest = async (id, onEntry) => {
    const t = await api('GET', `/playground/tests/${encodeURIComponent(id)}`)
    return () => showTest(t, onEntry)
  }
})()
