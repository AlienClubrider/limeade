// Insights › Traces: the list of traces (search, filters), a trace's timeline (a worker job, its spawn, an
// Assistant turn) and a span's sheet. The Insights page (insights.js) owns the tabs and mounts the list here.
// Uses app.js's helpers (h, put, svg, api, sheet, openPage, pageBar…) when called; it loads before app.js.
'use strict'
;(function () {
  const TV = window.traceView
  const KIND_TAG = { AGENT: 'AGENT', CHAIN: 'CHAIN', LLM: 'LLM', TOOL: 'TOOL' }
  const ENGINES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'OpenCode' }
  const STARTED = { user: 'You', worker: 'A worker', monitor: 'A monitor', assistant: 'The Assistant' }
  const WAITING = { you: 'you', ci: 'CI', worker: 'another worker', other: 'something else' }
  const CATEGORY = {
    read: 'Read', edit: 'Edit', test: 'Test', build: 'Build', screenshot: 'Screenshot', server: 'Server', ci: 'CI', publish: 'Publish',
    search: 'Search', web: 'Web', delegate: 'Worker', mcp: 'MCP', other: 'Other',
  }
  const DELETED = 'Not available: this chat message was deleted. Traces keep a pointer, not a copy, so the text goes with it.'
  const HIDDEN = 'Text shows only while Debug mode is on (Settings › Debug).'

  /** "claude-opus-5-5" -> "Opus 5.5"; anything else as the engine says it. */
  function modelName(id) {
    if (!id) return ''
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/.exec(id)
    if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
    return id.replace(/^[a-z]+:/, '')
  }
  function engineName(id) {
    if (!id) return ''
    const plain = id.replace(/^acp:/, '')
    return ENGINES[id] || (typeof S !== 'undefined' ? S.agents?.[plain]?.name : null) || ENGINES[plain] || plain
  }
  const roleLabel = (r) => (r ? (typeof roleName === 'function' ? roleName(r) : r) : '')
  const now = () => Date.now()

  /** Text the trace points at, or why it can't be shown. */
  async function textOf(ref) {
    if (!ref) return { none: true }
    if (!debugOn()) return { hidden: true }
    try {
      const r = await api('GET', `/insights/text?ref=${encodeURIComponent(JSON.stringify(ref))}`)
      const text = ref.kind === 'step' ? stepLine.maskSecrets(r.text) : r.text
      return { text: r.truncated ? `${text}…` : text }
    } catch (e) {
      return { missing: e.status === 404 ? (/message|step/.test(e.message) ? DELETED : e.message) : e.message }
    }
  }
  /** A box for pointed-at text: fills in when it arrives. */
  function textBox(ref, { lead, mono, empty } = {}) {
    const box = h('div', { class: 'tr-text' + (mono ? ' mono' : '') }, h('span', { class: 'tr-skel', style: 'width:70%' }))
    textOf(ref).then((r) => {
      const head = lead ? h('b', {}, `${lead}: `) : null
      if (r.none) return put(box, head, h('span', { class: 'quiet' }, empty || 'Nothing recorded.'))
      if (r.hidden) return put(box, head, h('span', { class: 'quiet' }, HIDDEN))
      if (r.missing) return put(box, head, h('span', { class: 'quiet' }, r.missing))
      put(box, head, r.text)
    })
    return box
  }

  // ---------- the bar under a trace in the list ----------

  function splitBar(t) {
    return h('div', { class: 'tr-split' }, TV.split(t, now()).map((p) => h('span', { class: `tone-${p.part}`, style: `width:${(p.f * 100).toFixed(2)}%` })))
  }

  function stateDot(t) {
    const st = t.end == null ? 'working pulse' : t.status === 'error' ? 'failed' : 'done'
    return h('span', { class: `state-dot st-${st}` })
  }

  /** The line under a trace's title: who ran it, how long, what took the time. */
  function traceLine(t) {
    const ms = TV.length(t, now())
    const who = [roleLabel(t.role), modelName(t.model)].filter(Boolean)
    if (t.kind === 'turn') {
      return [t.startedBy && t.startedBy !== 'user' ? `Started by ${STARTED[t.startedBy].toLowerCase()}` : null, TV.long(ms),
        t.llmCalls ? `${t.llmCalls} model call${t.llmCalls === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')
    }
    const parts = [...who]
    if (t.end == null) parts.push(`running ${TV.long(ms)}`)
    else if (t.waitYouMs > 60_000) parts.push(`${TV.long(ms - (t.waitMs || 0))} active`, `${TV.long(t.waitYouMs)} on you`)
    else parts.push(TV.long(ms))
    if (t.outcome && !['done', 'working'].includes(t.outcome)) parts.push(t.outcome)
    else if (t.llmCalls + t.toolCalls) parts.push(`${t.llmCalls + t.toolCalls} calls`)
    if (t.skills?.length) parts.push(t.skills.join(', '))
    return parts.join(' · ')
  }

  function traceRow(t) {
    const title = t.kind === 'turn' ? (t.startedBy === 'monitor' ? 'Monitor run' : 'Assistant turn') : t.title || 'Worker'
    return h('button', { class: 'tr-row', onclick: () => openTrace(t.traceId, t) },
      stateDot(t),
      h('div', { class: 'body' },
        h('div', { class: 'line1' }, h('span', { class: 't' }, title), h('span', { class: 'ago' }, shortWhen(t.start))),
        h('div', { class: 's' }, t.kind === 'turn' && t.title ? `“${t.title}” · ` : null, traceLine(t)),
        splitBar(t)))
  }

  /** "now", "4:54 PM" today, "Tue" this week, "Nov 28" before. */
  function shortWhen(at) {
    if (now() - at < 60_000) return 'now'
    const d = new Date(at)
    const today = new Date(); today.setHours(0, 0, 0, 0)
    if (at >= today.getTime()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    if (today.getTime() - at < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: 'short' })
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }

  /** The red card for a store that can't be read (503), with what to do. */
  function storeError(message, retry) {
    return h('div', { class: 'tr-error' },
      h('div', { class: 'head' }, "Insights can't read its traces"),
      h('div', {}, cap(message.replace(/^Traces can't be read: /, '')) || 'The trace file could not be opened.'),
      h('div', { class: 'small' }, 'Chats and workers keep working.'),
      h('div', { class: 'acts' }, h('button', { class: 'linkbtn', onclick: retry }, 'Retry'),
        h('button', { class: 'linkbtn', onclick: () => keepDaysSheet() }, 'Keep fewer days')))
  }

  // ---------- the list ----------

  const WHEN_WORD = { today: 'today', '7d': '7 days', '30d': '30 days', dates: 'dates' }
  const SHOW_WORD = { job: 'Workers', turn: 'Assistant', monitor: 'Monitors' }
  /** The list's filters live for the visit, so Back from a trace finds the list as it was. */
  const F = { show: null, role: null, model: null, when: '7d', from: '', to: '', slow: false, failed: false, q: '' }

  function mount(el, { setSub = () => {} } = {}) {
    let traces = null
    let next = null
    let error = null
    let slowMs = null
    let options = null
    let seq = 0
    let timer = null
    let stopped = false

    const input = h('input', { type: 'search', placeholder: 'Search what was asked, titles', 'aria-label': 'Search traces', value: F.q, enterkeyhint: 'search' })
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { F.q = input.value; load() }, 300) })
    const chipsEl = h('div', { class: 'tr-chips' })
    const listEl = h('div', {})
    put(el, h('div', { class: 'search tr-search' }, svg(ICON.search), input), chipsEl, listEl)

    function subtitle() {
      if (error) return setSub(error.status === 503 ? "Traces can't be read" : "Couldn't load traces")
      if (!traces) return setSub('Loading…')
      const shown = traces.filter((t) => TV.keep(t, F, now(), slowMs))
      const n = `${shown.length}${next ? '+' : ''}`
      const what = F.show === 'job' ? 'jobs' : F.show === 'turn' ? 'Assistant turns' : F.show === 'monitor' ? 'monitor runs' : 'traces'
      const words = [n, F.slow ? 'slow' : null, F.failed ? 'failed' : null, F.role ? roleLabel(F.role) : null, F.model ? modelName(F.model) : null, what].filter(Boolean).join(' ')
      setSub(F.when === 'today' ? `${words} today` : `${words} · ${F.when === 'dates' ? datesWord() : WHEN_WORD[F.when]}`)
    }
    const datesWord = () => [F.from, F.to].filter(Boolean).map((d) => new Date(`${d}T00:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' })).join(' – ')

    function paintChips() {
      const c = (label, on, onclick, more) => h('button', { class: 'chip' + (on ? ' on' : ''), onclick }, h('span', {}, label), more ? svg(ICON.chevD) : null)
      const toggleShow = (k) => () => { F.show = F.show === k ? null : k; load() }
      put(chipsEl,
        c('Workers', F.show === 'job', toggleShow('job')),
        c('Assistant', F.show === 'turn', toggleShow('turn')),
        c(F.role ? roleLabel(F.role) : 'Role', !!F.role, () => filterSheet(), true),
        c(F.model ? modelName(F.model) : 'Model', !!F.model, () => filterSheet(), true),
        c(F.when === 'dates' ? datesWord() : cap(WHEN_WORD[F.when]), F.when !== '7d', () => filterSheet(), true),
        c('Slow', F.slow, () => { F.slow = !F.slow; load() }),
        c('Failed', F.failed, () => { F.failed = !F.failed; load() }))
    }

    function paint() {
      paintChips()
      subtitle()
      if (error) return put(listEl, error.status === 503 ? storeError(error.message, load) : h('div', { class: 'error-line tr-pad' }, error.message))
      if (!traces) return put(listEl, skeleton(6, true))
      const shown = traces.filter((t) => TV.keep(t, F, now(), slowMs))
      const any = F.show || F.role || F.model || F.slow || F.failed || F.q || F.when !== '7d'
      put(listEl,
        shown.length ? h('div', { class: 'card tr-list' }, shown.map(traceRow)) : null,
        !shown.length && !next ? h('div', { class: 'note' }, any ? 'No traces match. Try fewer filters or a longer time.' : 'No traces yet. They appear here as the Assistant and workers work.') : null,
        next ? h('button', { class: 'btn ghost wide tr-more', onclick: more }, shown.length ? 'Show older' : 'Look further back') : null)
    }

    async function load() {
      const my = ++seq
      error = null
      traces = null
      paint()
      try {
        const [r, cut] = await Promise.all([
          api('GET', `/insights/traces?${TV.listQuery(F, now())}`),
          F.slow ? slowThreshold() : null,
        ])
        if (my !== seq || stopped) return
        traces = r.traces
        next = r.next
        slowMs = cut ?? TV.slowCut(traces, now())
      } catch (e) {
        if (my !== seq || stopped) return
        error = e
      }
      paint()
    }
    async function more() {
      const my = seq
      try {
        const r = await api('GET', `/insights/traces?${TV.listQuery({ ...F, before: next }, now())}`)
        if (my !== seq || stopped) return
        traces = [...traces, ...r.traces]
        next = r.next
      } catch (e) { toast(e.message) }
      paint()
    }
    /** "Slow" is the slowest tenth of the kind shown, over the time shown. */
    async function slowThreshold() {
      const view = F.show === 'job' ? 'jobs' : 'turns'
      const where = F.role ? { role: F.role } : {}
      try {
        const r = await api('POST', '/insights/query', { from: view, measures: ['p90:durationMs'], ...TV.when(F.when, now(), F.from, F.to), ...(Object.keys(where).length ? { where } : {}) })
        const v = r.rows?.[0]?.[0]
        return typeof v === 'number' ? v : null
      } catch { return null }
    }
    /** Roles and models seen in the last 30 days, for the filter sheet; the loaded list if the query can't say. */
    async function loadOptions() {
      if (options) return options
      const pick = async (by) => {
        try {
          const r = await api('POST', '/insights/query', { from: 'turns', measures: ['count'], by, since: '30d', limit: 30 })
          return r.rows.map((row) => row[0]).filter((v) => typeof v === 'string' && v)
        } catch { return [...new Set((traces || []).map((t) => t[by]).filter(Boolean))] }
      }
      const [roles, models] = await Promise.all([pick('role'), pick('model')])
      options = { roles, models }
      return options
    }

    async function filterSheet() {
      const o = await loadOptions()
      const draft = { ...F }
      const body = h('div', { class: 'tr-filter' })
      const group = (label, items, isOn, set) => items.length ? [h('div', { class: 'tr-flabel' }, label),
        h('div', { class: 'tr-fchips' }, items.map(([v, word]) => h('button', { class: 'chip' + (isOn(v) ? ' on' : ''), onclick: () => { set(v); paintSheet() } }, h('span', {}, word))))] : null
      const fromIn = h('input', { type: 'date', value: draft.from, 'aria-label': 'From', onchange: () => { draft.from = fromIn.value; paintSheet() } })
      const toIn = h('input', { type: 'date', value: draft.to, 'aria-label': 'To', onchange: () => { draft.to = toIn.value; paintSheet() } })
      function paintSheet() {
        put(body,
          group('Show', [['job', 'Workers'], ['turn', 'Assistant turns'], ['monitor', 'Monitors']], (v) => draft.show === v, (v) => { draft.show = draft.show === v ? null : v }),
          group('Role', o.roles.map((r) => [r, roleLabel(r)]), (v) => draft.role === v, (v) => { draft.role = draft.role === v ? null : v }),
          group('Model', o.models.map((m) => [m, modelName(m)]), (v) => draft.model === v, (v) => { draft.model = draft.model === v ? null : v }),
          group('When', [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['dates', 'Pick dates…']], (v) => draft.when === v, (v) => { draft.when = v }),
          draft.when === 'dates' ? h('div', { class: 'tr-dates' }, fromIn, h('span', {}, 'to'), toIn) : null,
          group('Only', [['slow', 'Slow (top 10%)'], ['failed', 'Failed or stopped']], (v) => !!draft[v], (v) => { draft[v] = !draft[v] }),
          h('div', { class: 'tr-sheet-acts' },
            h('button', { class: 'btn ghost', onclick: () => { Object.assign(draft, { show: null, role: null, model: null, when: '7d', from: '', to: '', slow: false, failed: false }); paintSheet() } }, 'Clear'),
            h('button', { class: 'btn primary', disabled: draft.when === 'dates' && !draft.from, onclick: () => { Object.assign(F, draft); s.close(); load() } }, 'Show traces')))
      }
      const s = sheet('Filter traces', null, body)
      paintSheet()
    }

    // New spans landed: refresh the first page quietly (not while he's paging back or the list is loading).
    let soon = null
    const onLive = () => {
      if (stopped || !traces || traces.length > 60) return
      clearTimeout(soon)
      soon = setTimeout(async () => {
        const my = seq
        try {
          const r = await api('GET', `/insights/traces?${TV.listQuery(F, now())}`)
          if (my !== seq || stopped) return
          traces = r.traces
          next = r.next
          paint()
        } catch {}
      }, 400)
    }
    document.addEventListener('insights', onLive)
    load()
    return { stop() { stopped = true; clearTimeout(timer); clearTimeout(soon); document.removeEventListener('insights', onLive) } }
  }

  function skeleton(n, list) {
    return h('div', { class: 'card tr-skeleton' }, Array.from({ length: n }, (_, i) => h('div', { class: 'tr-skrow' },
      h('span', { class: 'tr-skel', style: `width:${list ? 60 + ((i * 17) % 30) : 22 + ((i * 7) % 12)}%` }),
      list ? null : h('span', { class: 'tr-skel tr-bar', style: `margin-left:${10 + i * 4}%;width:${6 + ((i * 5) % 9)}%` }))))
  }

  // ---------- a trace ----------

  /**
   * A trace's page: a worker job, or an Assistant turn. `summary`: the list row it came from, so the title
   * shows while the spans load. `focus`: a span id to open as its own page (a spawn).
   */
  function openTrace(traceId, summary = null, focus = null, tab = 'timeline') {
    openPage(async (page) => {
      page.classList.add('full-page', 'insights-page', 'trace-page')
      const sub = h('div', { class: 'sub' }, 'Loading…')
      const head = pageBar(summary?.title && summary.kind === 'job' ? summary.title : focus ? 'Spawn' : 'Trace', sub)
      const body = h('div', { class: 'pagebody tr-body' })
      page.append(head, body)
      // A worker job has its own tabs (Timeline / Checks / Details); anything else keeps Insights' tabs.
      const tabsEl = h('div', {})
      const insightsTabs = () => (typeof insightsTabBar === 'function' ? insightsTabBar('traces') : null)
      const chipsEl = h('div', { class: 'tr-facts' }, summary ? whoChip(summary) : null,
        summary?.spans ? h('span', { class: 'tr-fact' }, `loading ${summary.spans.toLocaleString()} spans…`) : null)
      const main = h('div', {}, skeleton(8, false))
      put(body, tabsEl, chipsEl, main)
      put(tabsEl, insightsTabs())
      const IC = window.insightsChecks
      let jobTab = tab
      const jobTabs = () => h('div', { class: 'seg2 ins-tabs tr-jobtabs', role: 'tablist' },
        [['timeline', 'Timeline'], ['checks', 'Checks'], ['details', 'Details']].map(([id, label]) =>
          h('button', { role: 'tab', 'aria-selected': String(id === jobTab), class: id === jobTab ? 'on' : '', onclick: () => { jobTab = id; setPageRoute(page, ['trace', traceId, id, focus]); paint() } }, label)))

      let data = null
      let opened = null // the run tapped open below the timeline
      async function load() {
        try {
          data = await api('GET', `/insights/traces/${encodeURIComponent(traceId)}${debugOn() ? '?text=1' : ''}`)
        } catch (e) {
          sub.textContent = e.status === 404 ? 'No trace' : "Couldn't load"
          put(main, e.status === 503 ? storeError(e.message, load) : h('div', { class: 'note' }, e.status === 404
            ? 'No trace for this yet. Traces start when Record traces is on (Settings › Debug) and the work runs.' : e.message))
          return
        }
        paint()
      }
      function paint() {
        const { trace: t, spans, links } = data
        const focusSpan = focus ? spans.find((s) => s.spanId === focus) : null
        const titleEl = head.querySelector('h1')
        if (focusSpan) {
          titleEl.textContent = `${focusSpan.name} · ${t.title || 'worker'}`
          sub.textContent = focusSpan.op === 'spawn' ? `${TV.long(TV.length(focusSpan, now()))} from your message to working` : TV.long(TV.length(focusSpan, now()))
        } else if (t.kind === 'turn') {
          titleEl.textContent = `${t.startedBy === 'monitor' ? 'Monitor run' : 'Assistant turn'} · ${shortWhen(t.start)}`
          const spawned = links.filter((l) => l.kind === 'spawned' && l.from.traceId === t.traceId).length
          sub.textContent = [TV.long(TV.length(t, now())), spawned ? `started ${spawned} worker${spawned === 1 ? '' : 's'}` : null, t.end == null ? 'running' : null].filter(Boolean).join(' · ')
        } else {
          titleEl.textContent = t.title || 'Worker'
          const outcome = t.end == null ? 'Running' : cap(t.outcome || (t.status === 'error' ? 'failed' : 'done'))
          if (IC && jobTab === 'checks') put(sub, IC.scoreDot(data.scorecard), IC.scoreLine(data.scorecard))
          else put(sub, h('span', { class: `dot st-${t.end == null ? 'working' : t.status === 'error' ? 'failed' : 'done'}` }),
            `${outcome} · ${TV.long(TV.length(t, now()))}${t.startedBy === 'user' ? ' from your message' : ''}`)
        }
        const isJob = !focusSpan && t.kind === 'job' && !!IC
        put(tabsEl, isJob ? jobTabs() : insightsTabs())
        if (isJob && jobTab === 'checks') {
          put(chipsEl)
          return put(main, IC.checksTab(t, data.scorecard, load))
        }
        if (isJob && jobTab === 'details') {
          put(chipsEl)
          return put(main, asked(t), details(t, spans))
        }
        const scoped = focusSpan ? subtree(spans, focusSpan) : spans
        put(chipsEl, facts(t, scoped, focusSpan))
        const rows = focusSpan ? TV.rows({ kind: 'turn' }, scoped.map((s) => (s === focusSpan ? { ...s, parentId: null } : s))) : TV.rows(t, spans)
        const from = focusSpan ? focusSpan.start : t.start
        const to = Math.max(from + 1, ...(focusSpan ? scoped : spans).map((s) => s.end ?? now()), focusSpan ? 0 : (t.end ?? now()))
        put(main,
          focusSpan ? null : asked(t),
          timeline(rows, from, to, (r) => tapRow(r)),
          rows.some((r) => r.spans.length > 1) ? h('div', { class: 'hint tr-hint' }, 'Runs of the same kind are grouped; tap one to see its calls.') : null,
          opened ? runList(opened, from) : null,
          focusSpan ? whereWent(focusSpan, scoped) : null,
          focusSpan?.op === 'spawn' ? spawnMedian(focusSpan) : null,
          !focusSpan && t.kind === 'turn' ? speedHint(t, spans) : null,
          !focusSpan && t.kind === 'turn' ? timingCard(data.timing) : null)

        function tapRow(r) {
          if (r.spans.length > 1) { opened = opened === r ? null : r; paint(); return }
          const s = r.spans[0]
          if (!focusSpan && s.op === 'spawn' && r.children.length) return openTrace(traceId, t, s.spanId)
          spanSheet(s, data, from)
        }
        function runList(r, start) {
          return [h('div', { class: 'section' }, `${r.name} · tapped`),
            h('div', { class: 'card' }, r.spans.map((s) => h('button', { class: 'cardrow', onclick: () => spanSheet(s, data, start) },
              h('span', { class: 'grow' }, h('div', { class: s.detail ? 'mono one' : 'one' }, s.detail || s.name),
                h('div', { class: 'small' }, [`+${TV.short(s.start - start)}`, TV.short(TV.length(s, now())), s.exitCode != null ? `exit ${s.exitCode}` : null, s.status === 'error' ? 'failed' : null].filter(Boolean).join(' · '))),
              svg(ICON.chevR))))]
        }
      }
      const onLive = (e) => {
        if (!page.isConnected) return document.removeEventListener('insights', onLive)
        if (data && (data.trace.end == null || jobTab === 'checks') && (e.detail?.traces || []).includes(traceId)) load()
      }
      document.addEventListener('insights', onLive)
      load()
    }, { route: ['trace', traceId, tab, focus] })
  }

  /** The span and everything under it. */
  function subtree(spans, root) {
    const out = [root]
    const ids = new Set([root.spanId])
    let grew = true
    while (grew) {
      grew = false
      for (const s of spans) if (!ids.has(s.spanId) && ids.has(s.parentId)) { ids.add(s.spanId); out.push(s); grew = true }
    }
    return out
  }

  function whoChip(t) {
    const words = [roleLabel(t.role), engineName(t.engine), modelName(t.model)].filter(Boolean)
    return words.length ? h('span', { class: 'tr-fact' }, words.join(' · ')) : null
  }

  /** The small facts under the title: who, how many calls, tokens, context. */
  function facts(t, spans, focusSpan) {
    const fact = (text) => (text ? h('span', { class: 'tr-fact' }, text) : null)
    if (focusSpan) {
      const llm = spans.filter((s) => s.kind === 'LLM')
      const out = llm.reduce((n, s) => n + (s.tokensOut || 0), 0)
      return [fact(`Assistant → ${roleLabel(t.role) || 'worker'}`), out ? fact(`brief ${TV.tokens(out)} tokens`) : null]
    }
    const turn = spans.find((s) => s.op === 'turn')
    const ctx = t.kind === 'turn' ? TV.contextMove(spans) : t.contextPeak ? `peak ${TV.tokens(t.contextPeak)}${t.contextWindow ? ` / ${TV.tokens(t.contextWindow)}` : ''}` : null
    return [
      t.kind === 'turn' ? fact([modelName(t.model), turn?.effort].filter(Boolean).join(' · ')) : whoChip(t),
      t.llmCalls ? fact(`${t.llmCalls} model call${t.llmCalls === 1 ? '' : 's'}`) : t.toolCalls ? fact(`${t.toolCalls} tool calls`) : null,
      t.tokensOut ? fact(`${TV.tokens(t.tokensOut)} out`) : null,
      ctx ? fact(t.kind === 'turn' ? `context ${ctx}` : ctx) : null,
      !t.llmCalls && t.toolCalls ? fact('no model detail from this runtime') : null,
    ]
  }

  /** A job's Details tab: who ran it, when, what it took. */
  function details(t, spans) {
    const row = (k, v) => (v ? h('div', { class: 'cardrow' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)) : null)
    const fmt = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    return [
      h('div', { class: 'card facts tr-details' },
        row('Role', roleLabel(t.role)), row('Runtime', engineName(t.engine)), row('Model', modelName(t.model)), row('Project', t.project),
        row('Started', `${fmt(t.start)}${t.startedBy ? ` · by ${(STARTED[t.startedBy] || t.startedBy).toLowerCase()}` : ''}`),
        row('Took', t.end == null ? 'running' : `${TV.long(t.end - t.start)}${t.waitYouMs ? ` · ${TV.long(t.waitYouMs)} waiting on you` : ''}`),
        row('Outcome', t.outcome ? cap(t.outcome) : null),
        row('Calls', [t.llmCalls ? `${t.llmCalls} model` : null, t.toolCalls ? `${t.toolCalls} tool` : null].filter(Boolean).join(' · ')),
        row('Tokens', t.tokensOut ? `${TV.tokens(t.tokensIn)} in · ${TV.tokens(t.tokensOut)} out` : null),
        row('Context', t.contextPeak ? `peak ${TV.tokens(t.contextPeak)}${t.contextWindow ? ` of ${TV.tokens(t.contextWindow)}` : ''}` : null),
        row('Skills', t.skills?.length ? t.skills.join(', ') : null),
        row('Spans', String(spans.length))),
    ]
  }

  /** What was asked: the worker's brief or the message that started the turn. */
  function asked(t) {
    if (!t.ref) return null
    const lead = t.kind === 'job' ? 'Asked' : STARTED[t.startedBy] === 'You' || !t.startedBy ? 'You' : STARTED[t.startedBy]
    return h('div', { class: 'tr-asked' }, textBox(t.ref, { lead }))
  }

  /** The bars: a name column, a time axis, and one bar per row placed in time. */
  function timeline(rows, from, to, onTap) {
    const total = to - from
    const pos = (ms) => `${Math.max(0, Math.min(100, ((ms - from) / total) * 100)).toFixed(2)}%`
    return h('div', { class: 'card tr-timeline' },
      h('div', { class: 'tr-axis' }, h('span', { class: 'tr-name' }),
        h('span', { class: 'tr-track' }, TV.ticks(total).map((tk) => h('span', { class: 'tick', style: `left:${pos(from + tk)}` }, TV.tickLabel(tk)))),
        h('span', { class: 'tr-ms' })),
      rows.map((r) => {
        const end = r.end ?? now()
        const width = Math.max(0, ((end - r.start) / total) * 100)
        return h('button', { class: `tr-span depth-${r.depth}${r.failed ? ' failed' : ''}${r.end == null ? ' live' : ''}`, onclick: () => onTap(r) },
          h('span', { class: 'tr-name' }, h('span', { class: `tr-kind k-${r.kind}` }, KIND_TAG[r.kind] || r.kind), h('span', { class: 'n' }, r.name)),
          h('span', { class: 'tr-track' }, h('span', { class: `tr-bar tone-${r.tone}`, style: `left:${pos(r.start)};width:max(4px, ${width.toFixed(2)}%)` })),
          h('span', { class: 'tr-ms' }, TV.short(r.ms(now()))))
      }))
  }

  /** "Where the 40 s went": a span's children as one stacked bar with a legend. */
  function whereWent(span, spans) {
    const parts = TV.wentWhere(spans.filter((s) => s.parentId === span.spanId), now())
    const total = TV.length(span, now())
    if (!parts.length || !total) return null
    const label = (p) => (p.label === 'model' ? `${span.op === 'spawn' ? 'Assistant ' : ''}model` : p.label.toLowerCase())
    return h('div', { class: 'card tr-went' },
      h('div', { class: 'line1' }, h('b', {}, `Where the ${TV.long(total)} went`), h('span', { class: 'small' }, `this ${span.op === 'spawn' ? 'spawn' : 'step'}`)),
      h('div', { class: 'tr-split big' }, parts.map((p) => h('span', { class: `tone-${p.tone}`, style: `width:${Math.min(100, (p.ms / total) * 100).toFixed(2)}%` }))),
      h('div', { class: 'legend' }, parts.map((p) => h('span', {}, h('i', { class: `tone-${p.tone}` }), `${label(p)} ${TV.long(p.ms)}`))))
  }

  /** "Your median this week: 20 s. Slowest: 39 s." */
  function spawnMedian(span) {
    const el = h('div', { class: 'hint tr-hint' })
    api('POST', '/insights/query', { from: 'jobs', measures: ['p50:spawnMs', 'max:spawnMs'], since: '7d' }).then((r) => {
      const [p50, max] = r.rows?.[0] || []
      if (typeof p50 !== 'number') return
      const mine = TV.length(span, now())
      el.textContent = `Your median this week: ${TV.long(p50)}. Slowest: ${TV.long(max)}${Math.abs(max - mine) < 1000 ? ' (this one)' : ''}.`
    }).catch(() => {})
    return el
  }

  /**
   * The turn's timing line, hop by hop (router, model calls with what each read, tools, the workers it
   * started): whether the time is the model and its gateway, or Limeade's own steps.
   */
  function timingCard(timing) {
    if (!timing?.line) return null
    const [head, ...hops] = timing.line.split(' · ')
    return h('div', { class: 'card tr-timing' },
      h('div', { class: 'line1' }, h('b', {}, 'Timing'), h('span', { class: 'small' }, head)),
      hops.map((x) => h('div', { class: 'small mono' }, x)))
  }

  /** One plain line on where an Assistant turn's time went, when the model is most of it. */
  function speedHint(t, spans) {
    const total = TV.length(t, now())
    if (!total || t.end == null) return null
    const share = Math.round((t.modelMs / total) * 100)
    const longest = spans.filter((s) => s.kind === 'LLM').sort((a, b) => TV.length(b, now()) - TV.length(a, now()))[0]
    if (share < 50 || !longest) return null
    const part = TV.length(longest, now()) / total
    return h('div', { class: 'hint tr-hint' }, `${share}% of this turn is the model${part > 0.5 ? `; “${longest.name}” is over half` : part > 0.25 ? `; “${longest.name}” is the longest at ${TV.long(TV.length(longest, now()))}` : ''}.`)
  }

  // ---------- a span ----------

  function spanSheet(s, data, from) {
    const ms = TV.length(s, now())
    const head = [s.kind, s.kind === 'TOOL' ? s.tool : null, s.kind === 'LLM' ? s.model : null, s.kind === 'LLM' ? s.effort : null,
      s.kind === 'TOOL' ? TV.long(ms) : null, s.exitCode != null ? `exit ${s.exitCode}` : null].filter(Boolean).join(' · ')
    const row = (label, value) => (value ? h('div', { class: 'tr-kv' }, h('span', { class: 'k' }, label), h('span', { class: 'v' }, value)) : null)
    const clock = new Date(s.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    const tok = s.kind === 'LLM' && (s.tokensOut != null || s.tokensIn != null)
      ? [s.tokensOut != null ? `${TV.tokens(s.tokensOut)} out${s.tokensThinking ? ` (${TV.tokens(s.tokensThinking)} thinking)` : ''}` : null,
        s.tokensIn != null ? `${TV.tokens(s.tokensIn)} in${s.tokensCached ? `, ${s.tokensCached >= s.tokensIn * 0.9 ? 'cached' : `${TV.tokens(s.tokensCached)} cached`}` : ''}` : null].filter(Boolean).join(' · ')
      : null
    const links = data.links.filter((l) => l.from.traceId === s.traceId && l.from.spanId === s.spanId && l.to.traceId !== s.traceId)
    const back = data.links.filter((l) => l.to.traceId === s.traceId && l.to.spanId === s.spanId)
    const parentTurn = data.spans.find((p) => p.spanId === s.parentId && p.op === 'turn')
    const body = h('div', { class: 'tr-sheet' },
      row('Started', `${clock} · +${TV.short(s.start - from)}`),
      row('Took', s.end == null ? `${TV.long(ms)} so far` : `${TV.long(ms)}${s.ttftMs != null ? ` · first output ${TV.long(s.ttftMs)}` : ''}`),
      row('Tokens', tok),
      row('Context', s.contextUsed != null ? `${TV.tokens(s.contextUsed)}${s.contextWindow ? ` of ${TV.tokens(s.contextWindow)}` : ''}` : null),
      row('Category', s.category ? CATEGORY[s.category] || s.category : null),
      row('Skill', s.skill),
      row('Waiting on', s.waitingOn ? WAITING[s.waitingOn] || s.waitingOn : null),
      row('Report', s.report),
      row('Started by', s.op === 'turn' && s.attrs?.startedBy ? STARTED[s.attrs.startedBy] || String(s.attrs.startedBy) : null),
      row('Status', s.status === 'error' ? 'Failed' : null),
      links.map((l) => linkRow(l.to.traceId, { spawned: 'Worker', caused: 'Then', resumed: 'Resumed as' }[l.kind])),
      back.map((l) => linkRow(l.from.traceId, { spawned: 'Started by', caused: 'Caused by', resumed: 'Resumed from' }[l.kind])),
      textSections(s, parentTurn))
    sheet(s.name, head, body)
  }

  function linkRow(traceId, label) {
    const a = h('button', { class: 'linkbtn', onclick: () => { addEventListener('popstate', () => setTimeout(() => openTrace(traceId)), { once: true }); history.back() } }, 'Open trace ›')
    api('GET', `/insights/traces/${encodeURIComponent(traceId)}`).then((r) => {
      a.textContent = `${r.trace.kind === 'turn' ? `Assistant turn · ${shortWhen(r.trace.start)}` : r.trace.title || 'Worker'} ›`
    }).catch(() => {})
    return h('div', { class: 'tr-kv' }, h('span', { class: 'k' }, label), h('span', { class: 'v' }, a))
  }

  /** The text behind a span: a model call's prompt and reply, a tool's command, a turn's message. */
  function textSections(s, parentTurn) {
    const section = (label, box) => [h('div', { class: 'tr-flabel' }, label), box]
    if (!debugOn()) return section(s.kind === 'TOOL' ? 'Command' : 'Prompt and response', h('div', { class: 'tr-text' }, h('span', { class: 'quiet' }, HIDDEN)))
    if (s.kind === 'LLM') {
      return [parentTurn?.ref ? section('Prompt (last message)', textBox(parentTurn.ref)) : null,
        section('Response', textBox(s.ref, { empty: 'This runtime doesn\'t point to its reply text.' }))]
    }
    if (s.kind === 'TOOL') {
      if (s.detail) return section(s.op === 'skill' ? 'Skill' : 'Command', h('div', { class: 'tr-text mono' }, stepLine.maskSecrets(s.detail)))
      return s.ref ? section('Command', textBox(s.ref, { mono: true })) : null
    }
    if (s.ref) return section(s.op === 'handoff' ? 'Report' : s.op === 'job' ? 'Brief' : 'Message', textBox(s.ref))
    return null
  }

  // ---------- Settings › Debug › Keep traces ----------

  /** How many days spans are kept, from the error card or Settings. `done` gets the new hub settings. */
  function keepDaysSheet(current = null, done = () => {}) {
    const choose = async (days) => {
      try { const r = await api('PUT', '/settings', { tracesKeepDays: days }); s.close(); toast(`Keeping traces ${days} days`); done(r) } catch (e) { toast(e.message) }
    }
    const s = sheet('Keep traces', 'Older traces are deleted every hour. Daily totals are kept longer.',
      h('div', { class: 'card', style: 'margin-bottom:8px' }, [7, 14, 30, 90, 365].map((d) => h('button', { class: 'cardrow', onclick: () => choose(d) },
        h('span', { class: 'grow' }, d === 365 ? '1 year' : `${d} days`), current === d ? h('span', { class: 'linkbtn' }, '✓') : null))))
  }

  window.insightsTraces = { mount, openTrace, keepDaysSheet, modelName }
})()
