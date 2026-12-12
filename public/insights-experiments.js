// Insights › Experiments (Debug mode): the list, a new experiment (pick a job, then the setups), a running
// experiment, the comparison with the judge's summary, the judge's detail, and adding a winning line to a
// role after a confirm step. The Insights page (insights.js) owns the tabs and mounts the list here.
// Uses app.js's helpers (h, put, svg, api, sheet, openPage, pageBar, toast…) when called.
'use strict'
;(function () {
  const ENDED = ['done', 'failed', 'stopped', 'capped']
  const SAFE = 'Re-runs work in a throwaway copy of the folder. Pushing, deploying and sending messages are blocked.'
  const KIND_WORD = { model: 'Model', instruction: 'Instruction line', skill: 'Skill on/off', role: 'Role' }

  const now = () => Date.now()
  const min = (ms) => (ms == null ? '–' : `${(ms / 60_000).toFixed(1)} min`)
  const minShort = (ms) => (ms == null ? '–' : `${(ms / 60_000).toFixed(1)}m`)
  const kTok = (n) => (n == null ? '–' : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
  const tracesUI = () => window.insightsTraces
  const modelName = (id) => tracesUI()?.modelName?.(id) || id

  function ago(at) {
    const s = (now() - at) / 1000
    if (s < 60) return 'just now'
    if (s < 3600) return `${Math.round(s / 60)} min ago`
    const d = new Date(at)
    const today = new Date(); today.setHours(0, 0, 0, 0)
    if (at >= today.getTime()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    if (today.getTime() - at < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: 'short' })
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }

  function onLive(fn) {
    let t = null
    const h2 = () => { clearTimeout(t); t = setTimeout(fn, 300) }
    document.addEventListener('experiment', h2)
    return () => { clearTimeout(t); document.removeEventListener('experiment', h2) }
  }

  /** The red card that says why experiments can't run here. */
  function sandboxCard(problem) {
    return h('div', { class: 'tr-error ex-gap' },
      h('div', { class: 'head' }, "Experiments can't run on this computer"),
      h('div', {}, problem),
      h('div', { class: 'small' }, 'Re-runs only ever run inside an OS sandbox, so nothing they do can push, deploy, send or reach your live services. Nothing runs without it.'))
  }

  // ---------- 28: the list ----------

  function runsLeft(e) {
    const left = e.runs.filter((r) => !ENDED.includes(r.status))
    const done = e.runs.length - left.length
    const est = left.reduce((a, r) => a + Math.max(60_000, e.from.durationMs - (r.startedAt ? now() - r.startedAt : 0)), 0) / 2
    return { done, total: e.runs.length, left: Math.max(1, Math.round(est / 60_000)) }
  }

  function listLine(e) {
    if (e.status === 'running') {
      const p = runsLeft(e)
      return [`${p.done} of ${p.total} runs done · about ${p.left} min left`, p.done / p.total]
    }
    const failed = e.runs.filter((r) => r.status === 'failed').length
    if (e.status === 'stopped') return [`Stopped · ${e.runs.filter((r) => r.status === 'done').length} of ${e.runs.length} runs done`, null]
    if (e.verdict?.winner) return [`Winner ${e.verdict.winner} · ${e.verdict.summary}`, null]
    if (e.verdict) return [`No clear winner · ${e.runsPer} run${e.runsPer === 1 ? '' : 's'} each`, null]
    return [`Done · ${e.runs.length} run${e.runs.length === 1 ? '' : 's'}${failed ? ` · ${failed} failed` : ''}`, null]
  }

  function dotFor(e) {
    if (e.status === 'running') return 'working pulse'
    if (e.runs.some((r) => r.status === 'failed')) return 'needs'
    return e.status === 'stopped' ? 'idle' : 'done'
  }

  function mount(box, { setSub }) {
    let stopped = false
    async function load() {
      let data
      try {
        data = await api('GET', '/insights/experiments')
      } catch (e) {
        return put(box, h('div', { class: 'note' }, e.message))
      }
      if (stopped) return
      const list = data.experiments
      setSub(`${list.length} experiment${list.length === 1 ? '' : 's'}`)
      put(box,
        data.sandbox ? sandboxCard(data.sandbox) : null,
        h('div', { class: 'ex-pad' }, h('button', { class: 'btn primary wide', disabled: !!data.sandbox, onclick: () => openNew() }, 'New experiment')),
        list.length
          ? h('div', { class: 'card tr-list' }, list.map((e) => {
            const [line, frac] = listLine(e)
            return h('button', { class: 'tr-row', onclick: () => openExperiment(e.id) },
              h('span', { class: `state-dot st-${dotFor(e)}` }),
              h('div', { class: 'body' },
                h('div', { class: 'line1' }, h('span', { class: 't' }, e.title), h('span', { class: 'ago' }, e.status === 'running' ? 'running' : ago(e.ended || e.created))),
                h('div', { class: 's' }, line),
                frac != null ? progress(frac) : null))
          }))
          : h('div', { class: 'ins-empty' },
            svg('<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3"/><path d="M7.5 15h9"/>'),
            h('h3', {}, 'No experiments yet'),
            h('p', {}, 'Re-run a finished job with another model, an extra instruction line, a skill on or off, or another role, and compare time, calls, tokens, checks and the judge’s score.')))
    }
    const off = onLive(load)
    load()
    return { stop() { stopped = true; off() } }
  }

  function progress(frac, live) {
    return h('div', { class: 'ex-bar' + (live ? ' live' : '') }, h('span', { style: `width:${Math.max(2, Math.min(100, frac * 100)).toFixed(1)}%` }))
  }

  function subPage(title, sub, build, route = null) {
    openPage((page) => {
      page.classList.add('full-page', 'insights-page', 'ex-page')
      const subEl = h('div', { class: 'sub' }, sub || ' ')
      const bar = pageBar(title, subEl)
      const body = h('div', { class: 'ex-body' })
      page.append(bar, h('div', { class: 'pagebody ins-body' }, typeof insightsTabBar === 'function' ? insightsTabBar('experiments') : null, body))
      build(body, {
        setSub: (t) => { subEl.textContent = t || ' ' },
        setTitle: (t) => { bar.querySelector('h1').textContent = t },
        page,
      })
    }, { route })
  }

  // ---------- 29 + 30: a new experiment ----------

  function openNew() {
    subPage('New experiment', 'Pick a job', (body, ui) => {
      let jobs = null
      let picked = null
      let q = ''
      let timer = null
      const listBox = h('div', {}, h('div', { class: 'card' }, h('div', { class: 'tr-skrow' }, h('span', { class: 'tr-skel', style: 'width:60%' }))))
      const next = h('button', { class: 'btn primary wide', disabled: true, onclick: () => setups(picked) }, 'Next: setups')
      const search = h('input', { type: 'search', placeholder: 'Search jobs', 'aria-label': 'Search jobs', oninput: (ev) => { q = ev.target.value; clearTimeout(timer); timer = setTimeout(load, 250) } })
      put(body, h('div', { class: 'section' }, 'Step 1 of 2 · Pick jobs'), h('div', { class: 'search' }, svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>'), search), listBox, h('div', { class: 'ex-pad' }, next))
      async function load() {
        try {
          jobs = (await api('GET', `/insights/experiments/jobs${q ? `?q=${encodeURIComponent(q)}` : ''}`)).jobs
        } catch (e) { return put(listBox, h('div', { class: 'note' }, e.message)) }
        paint()
      }
      function paint() {
        ui.setSub(picked ? '1 job picked' : 'Pick a job')
        next.disabled = !picked
        if (!jobs.length) return put(listBox, h('div', { class: 'note ex-gap' }, q ? 'No finished job matches.' : 'No finished worker jobs with a brief yet. Jobs show here once a worker finishes while Record traces is on.'))
        put(listBox, h('div', { class: 'card' }, jobs.map((j) => h('button', { class: 'pick' + (picked === j.traceId ? ' on' : ''), role: 'radio', 'aria-checked': String(picked === j.traceId), onclick: () => { picked = j.traceId; paint() } },
          h('span', { class: 'radio' }),
          h('div', {}, h('div', { class: 'name' }, j.title),
            h('div', { class: 'hint2' }, [min(j.durationMs), `${j.llmCalls} calls`, j.judge != null ? `judge ${j.judge.toFixed(1)}` : null, j.checks ? `checks ${j.checks}` : null].filter(Boolean).join(' · ')))))))
      }
      load()

      // Step 2: the setups.
      async function setups(traceId) {
        let opt
        try {
          opt = await api('GET', `/insights/experiments/options?trace=${encodeURIComponent(traceId)}`)
        } catch (e) { return toast(e.message) }
        ui.setSub(`From ${opt.original.title}`)
        const o = opt.original
        const rows = [] // { kind, model, line, skill: {name,on}, role }
        let runsPer = 1
        let judge = !!opt.judgeModel
        const est = h('div', { class: 'ex-note' })
        const start = h('button', { class: 'btn primary wide' })
        const setupBox = h('div')
        const addBox = h('div', { class: 'ex-adds' })
        // A model can be picked again on another engine (a local model on Codex instead of Claude Code).
        const ENGINE = { claude: 'Claude Code', codex: 'Codex' }
        const enginesOf = (id) => opt.models.find((m) => m.id === id)?.engines || []
        const otherEngines = (id) => enginesOf(id).filter((e) => id !== o.model || e !== opt.engine)
        const pickable = opt.models.filter((m) => otherEngines(m.id).length)
        const firstModel = () => pickable.find((m) => m.id !== o.model && m.available)?.id || pickable.find((m) => m.id !== o.model && !m.refused)?.id || pickable[0]?.id || ''
        // An added agent that can't be fenced in: listed, not pickable (why: under the setups).
        const refusedWhy = (id) => opt.models.find((m) => m.id === id)?.refused || null
        const engineFor = (id, was) => { const es = otherEngines(id); return es.includes(was) ? was : es.includes(opt.engine) ? opt.engine : es[0] }
        const engineSeg = (r) => enginesOf(r.model).length < 2 ? null : h('div', { class: 'ex-row' }, h('span', { class: 'hint2' }, 'Runtime'),
          h('div', { class: 'seg2 ex-seg' }, enginesOf(r.model).map((e) => h('button', { class: r.engine === e ? 'on' : '', disabled: !otherEngines(r.model).includes(e), onclick: () => { r.engine = e; paint2() } }, ENGINE[e] || e))))
        const add = (kind) => {
          if (rows.length >= 3) return
          const m = firstModel()
          rows.push(kind === 'model' ? { kind, model: m, engine: engineFor(m) } : kind === 'instruction' ? { kind, line: '' } : kind === 'skill' ? { kind, skill: { name: o.skills[0] || opt.skills[0] || '', on: !o.skills.length } } : { kind, role: opt.roles.find((r) => r.id !== o.role)?.id || '' })
          paint2()
        }
        const select = (value, options, onChange, label) => h('label', { class: 'ex-select' },
          h('select', { 'aria-label': label, onchange: (ev) => onChange(ev.target.value) }, options.map(([v, t, off]) => h('option', { value: v, ...(v === value ? { selected: '' } : {}), ...(off ? { disabled: '' } : {}) }, t))),
          svg('<path d="m6 9 6 6 6-6"/>'))
        function paint2() {
          const letters = ['B', 'C', 'D']
          put(setupBox, h('div', { class: 'card' },
            h('div', { class: 'ex-setup' }, h('span', { class: 'ex-letter' }, 'A'), h('div', {}, h('div', { class: 'n' }, `Original · ${o.modelLabel}${enginesOf(o.model).length > 1 ? ` on ${ENGINE[opt.engine] || opt.engine}` : ''}`), h('div', { class: 'hint2' }, 'the real run, nothing re-run'))),
            rows.map((r, i) => h('div', { class: 'ex-setup' }, h('span', { class: 'ex-letter' }, letters[i]),
              h('div', { class: 'grow' },
                h('div', { class: 'ex-head' }, h('span', { class: 'n' }, KIND_WORD[r.kind]), h('button', { class: 'ex-x', 'aria-label': `Remove setup ${letters[i]}`, onclick: () => { rows.splice(i, 1); paint2() } }, '×')),
                r.kind === 'model' ? h('div', {}, select(r.model, pickable.map((m) => [m.id, m.label + (m.refused ? ' (no sandbox)' : m.available ? '' : ' (offline)'), !!m.refused]), (v) => { r.model = v; r.engine = engineFor(v, r.engine); paint2() }, 'Model'), engineSeg(r))
                : r.kind === 'instruction' ? h('input', { class: 'ex-input', maxlength: 300, placeholder: 'Batch independent commands in one call.', value: r.line, oninput: (ev) => { r.line = ev.target.value; paint3() } })
                : r.kind === 'skill' ? h('div', { class: 'ex-row' }, select(r.skill.name, opt.skills.map((s) => [s, s]), (v) => { r.skill.name = v; paint3() }, 'Skill'),
                  h('div', { class: 'seg2 ex-seg' }, [['on', true], ['off', false]].map(([t, v]) => h('button', { class: r.skill.on === v ? 'on' : '', onclick: () => { r.skill.on = v; paint2() } }, t))))
                : select(r.role, opt.roles.filter((x) => x.id !== o.role).map((x) => [x.id, x.name]), (v) => { r.role = v; paint3() }, 'Role'))))))
          put(addBox, ...['model', 'instruction', 'skill', 'role'].map((k) => h('button', { class: 'chip', disabled: rows.length >= 3 || (k === 'skill' && !opt.skills.length) || (k === 'role' && opt.roles.length < 2), onclick: () => add(k) }, `+ ${KIND_WORD[k]}`)))
          paint3()
        }
        let estSeq = 0
        async function paint3() {
          const n = rows.length * runsPer
          // Only a model setup runs on another engine; the rest run on the original's, which must be able to.
          const ready = rows.length && rows.every((r) => (r.kind === 'model' ? r.model && !refusedWhy(r.model) : opt.originalRunnable !== false && (r.kind === 'instruction' ? r.line.trim() : r.kind === 'skill' ? r.skill.name : r.role)))
          start.textContent = `Start ${n || ''} run${n === 1 ? '' : 's'}`.replace('  ', ' ')
          start.disabled = !ready || !!opt.sandbox
          const seq = ++estSeq
          let e = null
          try { e = await api('GET', `/insights/experiments/estimate?trace=${encodeURIComponent(traceId)}&runs=${Math.max(1, n)}&judge=${judge ? 1 : 0}`) } catch {}
          if (seq !== estSeq) return
          put(est,
            h('b', {}, `About ${kTok(e?.tokensOut ?? o.tokensOut * Math.max(1, n))} output tokens`),
            ` for ${Math.max(1, n)} run${n === 1 ? '' : 's'}, based on the original (${kTok(o.tokensOut)}). `,
            e?.judge ? `The judge adds about ${kTok(e.judge.tokensIn)} in, ${kTok(e.judge.tokensOut)} out. ` : null,
            'Runs use your subscription. Re-runs work in a throwaway copy; push, deploy and messages are blocked.',
            h('div', { class: 'small' }, `Each run stops at ${Math.round(opt.caps.timeMs / 60_000)} min or ${kTok(opt.caps.tokens)} output tokens.`))
        }
        start.onclick = async () => {
          start.disabled = true
          try {
            // The engine only goes with a model more than one engine can run.
            const asked = rows.map((r) => (r.kind === 'model' && enginesOf(r.model).length < 2 ? { kind: r.kind, model: r.model } : r))
            const e = await api('POST', '/insights/experiments', { traceId, setups: asked, runsPer, judge })
            closePage()
            openExperiment(e.id)
          } catch (err) { toast(err.message); start.disabled = false }
        }
        const sw = h('button', { class: 'switch' + (judge ? ' on' : ''), role: 'switch', 'aria-checked': String(judge), 'aria-label': 'Judge each run', disabled: !opt.judgeModel,
          onclick: () => { judge = !judge; sw.classList.toggle('on', judge); sw.setAttribute('aria-checked', String(judge)); paint3() } })
        put(body,
          h('div', { class: 'section' }, 'Step 2 of 2 · Setups'),
          opt.sandbox ? sandboxCard(opt.sandbox) : null,
          !opt.sandbox && opt.originalRefused ? h('div', { class: 'tr-error ex-gap' }, h('div', { class: 'head' }, "This job's runtime can't be re-run here"), h('div', {}, opt.originalRefused),
            h('div', { class: 'small' }, 'You can still compare it with another model that can.')) : null,
          setupBox, addBox,
          // Added agents that can't be fenced in: why, once (they're greyed out in the model list).
          opt.models.filter((m) => m.refused && m.id !== o.model).map((m) => h('div', { class: 'hint2 ex-refused ex-pad' }, m.refused)),
          h('div', { class: 'card ex-gap' },
            h('div', { class: 'ex-opt' }, h('div', {}, h('div', { class: 'n' }, 'Runs per setup'), h('div', { class: 'hint2' }, 'More runs, steadier result')),
              select(String(runsPer), [['1', '1'], ['2', '2'], ['3', '3']], (v) => { runsPer = Number(v); paint3() }, 'Runs per setup')),
            h('div', { class: 'ex-opt' }, h('div', {}, h('div', { class: 'n' }, 'Judge each run'),
              h('div', { class: 'hint2' }, opt.judgeModel ? `${opt.judgeLabel} · ${opt.checks ? 'the checks’ rubric' : 'rubric v1'}` : 'No judge model on this computer')), sw)),
          est,
          h('div', { class: 'ex-pad' }, start))
        add('model')
      }
    })
  }

  // ---------- 31, 32, 35, 37: one experiment ----------

  function runLabel(x, r) {
    return `${r.setup}${x.experiment.runsPer > 1 ? r.n : ''} · ${x.labels[r.setup]}`
  }

  function runRow(x, r) {
    const live = !ENDED.includes(r.status)
    const st = r.status === 'done' ? 'done' : r.status === 'failed' ? 'needs' : live ? 'working pulse' : 'idle'
    const took = r.startedAt ? (r.endedAt || now()) - r.startedAt : null
    const line = r.status === 'queued' ? 'Waiting for a free slot'
      : r.status === 'preparing' ? 'Copying the folder'
      : r.status === 'running' ? `${r.step || 'Working'} · ${r.calls} call${r.calls === 1 ? '' : 's'} so far`
      : r.status === 'failed' ? r.error
      : r.status === 'capped' ? r.error
      : r.status === 'stopped' ? (r.error || 'Stopped')
      : [min(took), `${r.calls} calls`, r.diffStat].filter(Boolean).join(' · ')
    const btn = h('button', { class: 'tr-row', onclick: () => r.traceId && tracesUI()?.openTrace(r.traceId) },
      h('span', { class: `state-dot st-${st}` }),
      h('div', { class: 'body' },
        h('div', { class: 'line1' }, h('span', { class: 't' }, runLabel(x, r)), h('span', { class: 'ago' }, live && took != null ? `${Math.max(1, Math.round(took / 60_000))} min` : r.status)),
        h('div', { class: 's' }, line),
        live && r.status !== 'queued' ? progress((took || 0) / x.caps.timeMs, true) : null))
    return btn
  }

  function originalRow(x) {
    const a = x.columns.find((c) => c.setup === 'A')
    return h('button', { class: 'tr-row', onclick: () => tracesUI()?.openTrace(x.experiment.from.traceId) },
      h('span', { class: 'state-dot st-done' }),
      h('div', { class: 'body' },
        h('div', { class: 'line1' }, h('span', { class: 't' }, `A · ${x.labels.A}`), h('span', { class: 'ago' }, 'done')),
        h('div', { class: 's' }, [min(a?.timeMs), a?.calls != null ? `${a.calls} calls` : null, a?.judge != null ? `judge ${a.judge.toFixed(1)}` : null].filter(Boolean).join(' · '))))
  }

  function setupWords(s, x) {
    const e = x.experiment
    if (s.kind === 'original') return ['the real run, as it happened', `${x.labels.A}`]
    if (s.kind === 'model') return ['model changed', `${x.labels[s.id]} · same brief`]
    if (s.kind === 'instruction') return [`“${s.line}”`, `${x.modelLabel} + one instruction line`]
    if (s.kind === 'skill') return [s.skill.on ? 'asked to use the skill' : 'the skill turned off', x.labels[s.id]]
    return ['same brief, another role', x.labels[s.id]]
  }

  function compareTable(x) {
    const cols = x.columns
    const cell = (v, mark) => h('td', { class: mark === 'best' ? 'good' : mark === 'worse' ? 'bad' : '' }, v)
    const row = (name, key, fmt) => h('tr', {}, h('th', { scope: 'row' }, name), cols.map((c, i) => cell(fmt(c), x.marks[key][i])))
    return h('div', { class: 'card ex-gap' }, h('table', { class: 'ex-table' },
      h('thead', {}, h('tr', {}, h('th', {}, ''), cols.map((c) => h('th', { scope: 'col' }, c.setup)))),
      h('tbody', {},
        row('Time', 'timeMs', (c) => minShort(c.timeMs)),
        row('Model calls', 'calls', (c) => (c.calls == null ? '–' : String(Math.round(c.calls)))),
        row('Tokens out', 'tokensOut', (c) => kTok(c.tokensOut)),
        row('Checks pass', 'checks', (c) => (c.checks ? `${c.checks.passed}/${c.checks.total}` : '–')),
        row('Judge score', 'judge', (c) => (c.judge == null ? '–' : c.judge.toFixed(1))))))
  }

  function openExperiment(id) {
    subPage('Insights', 'Loading…', (body, ui) => {
      let x = null
      async function load() {
        try {
          x = await api('GET', `/insights/experiments/${encodeURIComponent(id)}`)
        } catch (e) { return put(body, h('div', { class: 'note' }, e.message)) }
        paint()
      }
      function paint() {
        const e = x.experiment
        const runs = e.runs
        const failed = runs.filter((r) => r.status === 'failed')
        const doneRuns = runs.filter((r) => ENDED.includes(r.status)).length
        const active = e.applied.filter((a) => !a.undoneAt).at(-1)
        if (e.status === 'running') {
          const p = runsLeft(e)
          ui.setSub(`Running · ${p.done + 1} of ${p.total + 1} · about ${p.left} min left`)
          return put(body,
            h('div', { class: 'tr-asked' }, h('div', {}, h('b', {}, 'From: '), e.from.title), h('div', {}, h('b', {}, 'Comparing: '), e.setups.filter((s) => s.kind !== 'original').map((s) => x.labels[s.id]).join('; '))),
            h('div', { class: 'card' }, originalRow(x), runs.map((r) => runRow(x, r))),
            h('div', { class: 'ex-pad' }, h('button', { class: 'btn danger wide', onclick: () => dialog({ title: 'Stop this experiment?', text: 'Runs still going stop now and their copies are deleted. Finished runs stay.', ok: 'Stop', danger: true, onOk: async () => { try { x = { ...x, experiment: await api('POST', `/insights/experiments/${id}/stop`) }; load() } catch (err) { toast(err.message) } } }) }, 'Stop experiment')),
            h('p', { class: 'ex-foot' }, 'You’ll get a bell notice when it finishes. Tap a run to watch its trace live.'),
            failed.map((r) => failCard(x, r)))
        }
        ui.setSub(active ? `1 experiment · applied to ${roleTitle(active.role)}` : failed.length ? `${doneRuns - failed.length + 1} of ${runs.length + 1} runs · ${failed.length} failed`
          : `1 experiment · ${runs.length + 1} runs · ${e.status === 'stopped' ? 'stopped' : 'done'} ${e.ended ? ago(e.ended) : ''}`)
        const v = e.verdict
        const sugg = v?.suggestion
        const applyBtn = sugg && (active
          ? h('button', { class: 'ex-pill good', onclick: undo }, `Added to ${roleTitle(active.role)} · ${ago(active.at)} · Undo`)
          : h('button', { class: 'ex-pill', onclick: () => apply(sugg) }, `Add ${sugg.setup}'s line to ${roleTitle(sugg.role)}`))
        const traceIds = [['A', e.from.traceId], ...runs.filter((r) => r.traceId).map((r) => [r.id, r.traceId])]
        put(body,
          active ? h('div', { class: 'ex-banner' }, h('b', {}, 'Applied: '), h('span', { class: 'good' }, `${active.setup}'s line is now in ${roleTitle(active.role)} (${ago(active.at)}). `), h('button', { class: 'linkbtn', onclick: undo }, 'Undo')) : null,
          h('div', { class: 'tr-asked' },
            h('div', {}, h('b', {}, 'From: '), [e.from.title, min(e.from.durationMs), `${e.from.llmCalls} calls`].join(' · ')),
            e.asked ? h('div', {}, h('b', {}, 'You asked: '), `“${e.asked}”`) : null,
            h('div', { class: 'small' }, `Copy at ${e.from.startCommit ? `commit ${e.from.startCommit.slice(0, 7)}${e.from.commitGuess ? ' (the last one before the job started)' : ''}` : 'the folder as it is now'}`)),
          (e.status === 'stopped' || failed.length) ? h('div', { class: 'card ex-gap' }, originalRow(x), runs.map((r) => runRow(x, r))) : null,
          failed.map((r) => failCard(x, r)),
          h('div', { class: 'card ex-gap' }, e.setups.map((s) => {
            const [hint, name] = setupWords(s, x)
            return h('div', { class: 'ex-setup' }, h('span', { class: 'ex-letter' }, s.id), h('div', {}, h('div', { class: 'n' }, name), h('div', { class: 'hint2' }, hint)))
          })),
          compareTable(x),
          !x.scored ? h('p', { class: 'ex-foot' }, 'Checks and judge scores show once Insights checks are on this hub.') : null,
          e.judge ? h('div', { class: 'card ex-gap ex-summary' },
            h('div', { class: 'ex-head' }, h('span', { class: 'n' }, 'Summary'), h('span', { class: 'hint2' }, 'by the judge')),
            v ? h('p', {}, v.summary, sugg ? ` Suggestion: add ${sugg.setup}'s line to the ${roleTitle(sugg.role)} role.` : '') : h('p', { class: 'quiet' }, e.verdictError || 'The judge is still scoring the runs; the summary fills in after.'),
            h('div', { class: 'ex-acts' }, applyBtn,
              h('button', { class: 'ex-pill plain', onclick: () => tracesSheet(traceIds) }, `Open traces ${traceIds.map(([k]) => k).join(' · ')}`),
              h('button', { class: 'ex-pill plain', onclick: () => openJudge(x) }, 'Judge detail')))
            : h('div', { class: 'ex-acts ex-pad' }, h('button', { class: 'ex-pill plain', onclick: () => tracesSheet(traceIds) }, `Open traces ${traceIds.map(([k]) => k).join(' · ')}`),
              x.scored ? h('button', { class: 'ex-pill plain', onclick: () => openJudge(x) }, 'Checks detail') : null),
          h('p', { class: 'ex-foot' }, SAFE))
      }
      function failCard(x, r) {
        const settings = r.fix === 'sign-in' || r.fix === 'settings'
        return h('div', { class: 'tr-error ex-gap' },
          h('div', { class: 'head' }, `Run ${x.experiment.runsPer > 1 ? r.id : r.setup} didn’t run`),
          h('div', {}, `${r.error || 'It failed.'} ${settings ? `${r.fix === 'sign-in' ? 'Sign in' : 'Fix it'} in Settings, then retry.` : ''} The others are compared below without it.`),
          h('div', { class: 'acts' },
            h('button', { class: 'linkbtn', onclick: async () => { try { await api('POST', `/insights/experiments/${id}/runs/${r.id}/retry`); load() } catch (e) { toast(e.message) } } }, `Retry ${x.experiment.runsPer > 1 ? r.id : r.setup}`),
            settings && typeof openSettings === 'function' ? h('button', { class: 'linkbtn', onclick: () => openSettings() }, 'Open Settings') : null))
      }
      async function apply(sugg) {
        let p
        try { p = await api('GET', `/insights/experiments/${id}/apply?setup=${sugg.setup}`) } catch (e) { return toast(e.message) }
        confirmLine(p, async () => {
          try {
            await api('POST', `/insights/experiments/${id}/apply`, { setup: sugg.setup, hash: p.hash })
            load()
          } catch (e) { toast(e.message) }
        })
      }
      async function undo() {
        try { await api('POST', `/insights/experiments/${id}/undo`); load() } catch (e) { toast(e.message) }
      }
      const off = onLive(() => { if (!ui.page.isConnected) return off(); load() })
      load()
    }, ['experiment', id])
  }

  function roleTitle(id) {
    const n = typeof roleName === 'function' ? roleName(id) : id
    return n ? n[0].toUpperCase() + n.slice(1) : id
  }

  /** 34: exactly what changes in the role, before anything does. */
  function confirmLine(p, onOk) {
    const root = $('#sheet-root')
    const close = () => root.replaceChildren()
    root.replaceChildren(
      h('div', { class: 'scrim', onclick: close }),
      h('div', { class: 'dialog', role: 'alertdialog', 'aria-label': `Add this line to ${roleTitle(p.role)}?` },
        h('h3', {}, `Add this line to ${roleTitle(p.role)}?`),
        h('p', {}, `New ${roleTitle(p.role)} workers get it from their next start. You can undo this here or in Agents › ${roleTitle(p.role)}.`),
        h('pre', { class: 'ex-diff' }, p.diff.map((d) => h('div', { class: d.added ? 'add' : '' }, `${d.added ? '+ ' : '  '}${d.text}`))),
        h('div', { class: 'acts' }, h('button', { onclick: close }, 'Cancel'), h('button', { onclick: () => { close(); onOk() } }, 'Add line'))))
  }

  function tracesSheet(ids) {
    const el = sheet('Open a trace', 'Each run’s timeline: what it ran, and when.',
      h('div', {}, ids.map(([k, t]) => h('button', { class: 'pick', onclick: () => { el.close(); tracesUI()?.openTrace(t) } }, h('div', {}, h('div', { class: 'name' }, k === 'A' ? 'A · the original' : `Run ${k}`))))))
  }

  // ---------- 33: the judge's detail ----------

  function openJudge(x) {
    const e = x.experiment
    subPage(`Judge · ${e.from.title}`, x.judgeLabel || 'Checks', (body) => {
      const ids = e.setups.map((s) => s.id)
      const names = [...new Set(ids.flatMap((s) => Object.keys(x.rubric[s] || {})))]
      const best = (name) => {
        const vals = ids.map((s) => x.rubric[s]?.[name]).filter((v) => v != null)
        return { hi: Math.max(...vals), lo: Math.min(...vals), same: new Set(vals).size < 2 }
      }
      const fmt = (v) => (v == null ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1))
      put(body,
        names.length ? h('div', { class: 'card' }, h('table', { class: 'ex-table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Rubric'), ids.map((s) => h('th', { scope: 'col' }, s)))),
          h('tbody', {}, names.map((n) => {
            const b = best(n)
            return h('tr', {}, h('th', { scope: 'row' }, n), ids.map((s) => {
              const v = x.rubric[s]?.[n]
              return h('td', { class: b.same || v == null ? '' : v === b.hi ? 'good' : v === b.lo ? 'bad' : '' }, fmt(v))
            }))
          })))) : h('div', { class: 'note ex-gap' }, 'No judge scores yet.'),
        ((rows) => rows.length ? h('div', { class: 'card ex-gap' }, rows) : null)(ids.flatMap((s) => {
          const f = x.failed[s] || []
          const col = x.columns.find((c) => c.setup === s)
          if (!f.length) return col?.checks ? [h('div', { class: 'ex-check' }, h('span', { class: 'ex-mark ok' }, '✓'), h('div', {}, h('div', { class: 'n' }, `${s} · all ${col.checks.total} checks passed`), h('div', { class: 'hint2' }, `${col.calls ?? '–'} calls`)))] : []
          return f.map((line) => {
            const [name, ...why] = line.split(': ')
            return h('div', { class: 'ex-check' }, h('span', { class: 'ex-mark bad' }, '✕'), h('div', {}, h('div', { class: 'n' }, `${s} · ${name}`), h('div', { class: 'hint2' }, why.join(': '))))
          })
        })),
        e.verdict?.why ? h('div', { class: 'card ex-gap ex-summary' }, h('div', { class: 'ex-head' }, h('span', { class: 'n' }, e.verdict.winner ? `Why ${e.verdict.winner}` : 'Why'), h('span', { class: 'hint2' }, 'judge')), h('p', {}, e.verdict.why)) : null)
    })
  }

  window.insightsExperiments = { mount, openExperiment }
})()
