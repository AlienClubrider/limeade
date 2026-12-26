// Insights checks and scores (Debug mode, DESIGN-insights.md §12): a job's Checks tab with the judge's score and
// your thumbs (mock-ups 25, 38), the failing-checks board (26), a check's page (27), and Settings › Debug ›
// Checks and judge. Uses app.js's helpers (h, put, svg, api, sheet, openPage, pageBar…) when called.
'use strict'
;(function () {
  const IC = {
    /** The failing-checks board's chips. */
    filters: { since: '7d', role: null, check: null },
    checks: null, // Check[] from the hub, fetched once per page visit
  }
  const WINDOWS = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']]
  /** How much a failing check matters: the dot's colour and what it says next to it. */
  const SEVERITY = { look: ['warn', 'Worth a look'], minor: ['', 'Minor, nothing broke'] }
  const CATEGORY_WORDS = { test: 'tests', build: 'builds', edit: 'edits', screenshot: 'screenshots' }
  const MARK = {
    pass: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    na: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    fail: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    error: '<path d="M12 7v6M12 16.5v.5"/>',
  }
  const THUMB_UP = '<path d="M7 11v9H4v-9zM7 11l4-7c1.4 0 2.3 1 2 2.5L12.4 10H18a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 16.8 20H7"/>'
  const THUMB_DOWN = '<path d="M7 13V4H4v9zM7 13l4 7c1.4 0 2.3-1 2-2.5l-.6-3.5H18a2 2 0 0 0 2-2.3l-1.2-6A2 2 0 0 0 16.8 4H7"/>'
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s)

  async function checks(fresh = false) {
    if (!IC.checks || fresh) IC.checks = (await api('GET', '/insights/checks')).checks
    return IC.checks
  }

  /** For the failing panel: the checks' names and words. Without them it shows the names kept with the results. */
  const loadChecks = () => checks(true).catch(() => null)

  /**
   * A result's reason in plain words. New results are saved that way; this rewrites the ones saved by 1.30.1 and
   * older ("2 of 49 calls side by side (needs 10%)"), which stay until their traces are pruned.
   */
  function plainReason(reason) {
    const old = String(reason || '')
    const side = /^([\d,]+) of ([\d,]+) calls? side by side \(needs ([\d.]+)%\)$/.exec(old)
    if (side) return `Ran ${side[1]} of ${side[2]} step${side[2] === '1' ? '' : 's'} together; the goal is ${side[3]}%`
    const after = /^No (.+) after the last (.+?)( before saying done)?$/.exec(old)
    if (after) {
      const what = { 'edit to a code file': 'code change', 'edit to a UI file': 'screen change' }[after[2]] || after[2]
      return after[3] ? `Said it was done with no ${after[1]} after its last ${what}` : `No ${after[1]} ran after its last ${what}`
    }
    if (old === "The done report doesn't have it") return 'Its final report doesn’t say what this check looks for'
    const time = (min) => {
      const m = Math.ceil(Number(min))
      return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`
    }
    const over = old.split(' · ').map((part) => {
      const t = /^([\d.]+) min active \(limit ([\d.]+) min\)$/.exec(part)
      if (t) return `worked for ${time(t[1])} (limit ${time(t[2])})`
      const c = /^([\d,]+) calls? \(limit ([\d,]+) calls?\)$/.exec(part)
      return c ? `made ${c[1]} model calls (limit ${c[2]})` : null
    })
    return over.every(Boolean) ? cap(over.join(' and ')) : old
  }

  /** "Haiku 5.5" for "claude:haiku" (the picker's label), a local model's own name otherwise. */
  function judgeName(id) {
    if (!id) return 'no model'
    const listed = typeof S !== 'undefined' && S.models?.flatMap((g) => g.models).find((m) => m.id === id)
    if (listed) return listed.label
    const [engine, ...rest] = id.split(':')
    const name = rest.join(':')
    if (engine === 'claude') return window.insightsTraces?.modelName(name.startsWith('claude-') ? name : `claude-${name}-0`)?.replace(/ 0$/, '') || cap(name)
    return name
  }

  function tokens(n) {
    return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n)
  }

  function estimateWords(e) {
    if (!e?.model) return 'No model here can judge yet: set up Claude or a local model.'
    const where = e.plan === 'local' ? 'on this computer, free' : 'from your plan'
    return `About ${tokens(e.tokensIn + e.tokensOut)} tokens${e.jobs > 1 ? ` for ${e.jobs} jobs` : ''} on ${judgeName(e.model)}, ${where}`
  }

  // ---------- the rule in words ----------

  function matchWords(m) {
    if (!m) return 'step'
    if (m.label) return m.label
    const list = (v) => (v == null ? null : Array.isArray(v) ? v : [v])
    const cats = list(m.category)
    if (cats) return cats.join(' or ')
    if (list(m.skill)) return `${list(m.skill).join(' or ')} skill`
    return (list(m.tool) || list(m.op) || ['matching step']).join(' or ')
  }

  const LIMIT_WORDS = {
    durationMs: (v) => `${Math.round(v / 60000)} min in all`, activeMs: (v) => `${Math.round(v / 60000)} min active`, llmCalls: (v) => `${v} model calls`,
    toolCalls: (v) => `${v} tool calls`, tokensIn: (v) => `${tokens(v)} tokens in`, tokensOut: (v) => `${tokens(v)} tokens out`,
    contextPeak: (v) => `${tokens(v)} context`, contextPct: (v) => `${v}% of the context window`,
  }

  /** "Passes when": the rule as a phrase, with the key word in bold. */
  function ruleWords(rule) {
    const b = (t) => h('b', {}, t)
    switch (rule?.type) {
      case 'report': return [`its ${rule.state || 'done'} report contains `, b(`“${rule.text.replace(/\\s\*/g, '').replace(/\\/g, '')}”`)]
      case 'after': {
        const need = matchWords(rule.require)
        return [`a `, b(need), ` step ran after the last ${matchWords(rule.after)}`]
      }
      case 'skills': return rule.require.length
        ? ['it loaded ', b(rule.require.map((r) => r.skill).join(', ')), rule.require.some((r) => r.when) ? ' when its title calls for it' : '']
        : ['no skill is required yet; ask the Assistant to add some']
      case 'limits': return ['at most ', b(Object.entries(rule.max).map(([k, v]) => (LIMIT_WORDS[k] || ((x) => `${x} ${k}`))(v)).join(' and '))]
      case 'parallel': return ['at least ', b(`${rule.minPct}%`), ' of its tool calls run side by side']
      case 'count': {
        const n = rule.min != null && rule.max != null ? `${rule.min} to ${rule.max}` : rule.min != null ? `at least ${rule.min}` : rule.max === 0 ? 'no' : `at most ${rule.max}`
        return [b(n), ` ${CATEGORY_WORDS[matchWords(rule.match)] || `${matchWords(rule.match)} steps`}`]
      }
      default: return ['(a rule this version can’t show)']
    }
  }

  // ---------- a job's Checks tab (25, 38) ----------

  /** The line under the job's title on its Checks tab: "5 of 6 checks · judge 4.6". */
  function scoreLine(sc) {
    if (!sc) return ''
    const s = sc.summary
    const parts = [s ? `${s.passed} of ${s.total} checks` : 'not checked yet']
    const j = sc.judge
    if (j?.state === 'done') parts.push(`judge ${j.score}`)
    else if (j?.error) parts.push('judge waiting')
    else if (j) parts.push('judge scoring…')
    return parts.join(' · ')
  }

  function scoreDot(sc) {
    const s = sc?.summary
    return h('span', { class: `dot${s ? ' on' : ''}` })
  }

  /**
   * The Checks tab. `t` is the trace, `sc` its scorecard, `reload` fetches it again (after an action).
   */
  function checksTab(t, sc, reload) {
    const box = h('div', { class: 'ck-tab' })
    const rows = (sc?.checks || []).map((c) => h('button', { class: `ck-row r-${c.result}`, onclick: () => openCheck(c.check) },
      h('span', { class: `ck-mark m-${c.result}`, 'aria-label': { pass: 'Passed', fail: 'Didn’t pass', na: 'Didn’t apply', error: 'Couldn’t run' }[c.result] }, svg(MARK[c.result] || MARK.na)),
      h('span', { class: 'grow' }, h('div', { class: 'ck-name' }, c.name), h('div', { class: 'small' }, c.detail && c.result !== 'fail' ? c.detail : plainReason(c.reason)))))
    const notYet = t.end == null
      ? h('p', { class: 'ck-none' }, 'Checks run when the job ends.')
      : h('div', { class: 'ck-none' }, h('p', {}, 'This job hasn’t been checked yet (it may have ended before checks existed).'),
        h('button', { class: 'btn ghost', onclick: async (e) => {
          e.currentTarget.disabled = true
          try { await api('POST', '/insights/checks/run', { traceId: t.traceId }); reload() } catch (err) { toast(err.message); e.currentTarget.disabled = false }
        } }, 'Run checks now'))
    put(box,
      rows.length ? h('div', { class: 'card ck-list' }, rows) : notYet,
      t.end != null ? judgeCard(t, sc, reload) : null,
      t.end != null ? h('div', { class: 'hint' }, 'Checks run by themselves when a job ends. Change them in Settings › Debug › Checks.') : null)
    return box
  }

  function thumbs(t, sc, reload) {
    const cur = sc?.thumbs?.value || null
    const set = async (v) => {
      try { await api('PUT', `/insights/traces/${encodeURIComponent(t.traceId)}/thumbs`, { value: cur === v ? null : v }); reload() } catch (e) { toast(e.message) }
    }
    return h('div', { class: 'ck-thumbs' },
      h('button', { class: `ck-thumb up${cur === 'up' ? ' on' : ''}`, 'aria-pressed': String(cur === 'up'), onclick: () => set('up') }, svg(THUMB_UP), 'Good job'),
      h('button', { class: `ck-thumb down${cur === 'down' ? ' on' : ''}`, 'aria-pressed': String(cur === 'down'), onclick: () => set('down') }, svg(THUMB_DOWN), 'Not right'))
  }

  function judgeCard(t, sc, reload) {
    const j = sc?.judge
    if (j?.error) {
      const name = judgeName(j.model)
      const signedOut = j.error.code === 'signed-out'
      const text = j.error.code === 'no-model'
        ? 'No model here can judge yet. Set up Claude or a local model, or pick one.'
        : `The judge model (${name}) didn’t answer: ${j.error.message.replace(/\.$/, '')}. ${j.state === 'error' ? 'It stopped trying; run it again once that’s fixed.' : 'Scores are queued and fill in after.'}`
      return [
        h('div', { class: 'ck-error', role: 'alert' },
          h('div', { class: 'ck-error-t' }, 'No judge score yet'),
          h('p', {}, text),
          h('div', { class: 'ck-error-a' },
            signedOut && typeof openAgentSetup === 'function' ? h('button', { class: 'link', onclick: () => openAgentSetup('claude') }, 'Renew sign-in') : null,
            j.state === 'error' ? h('button', { class: 'link', onclick: () => judgeNow(t, reload) }, 'Try again') : null,
            h('button', { class: 'link', onclick: () => modelSheet(() => reload()) }, 'Pick another judge'))),
        h('div', { class: 'card ck-judge' }, thumbs(t, sc, reload)),
      ]
    }
    if (!j) {
      const est = h('div', { class: 'small ck-est' }, ' ')
      api('POST', '/insights/judge/estimate', { traceIds: [t.traceId] }).then((e) => { est.textContent = estimateWords(e) }, () => { est.textContent = '' })
      return h('div', { class: 'card ck-judge' },
        h('div', { class: 'ck-jhead' }, h('span', {}, 'Judge'), h('span', { class: 'ck-jmeta' }, 'not scored')),
        h('p', { class: 'ck-jtext' }, 'A model reads what was asked, the last report and the steps, and scores the job against the rubric.'),
        est,
        h('button', { class: 'btn ghost wide ck-scorebtn', onclick: () => judgeNow(t, reload) }, 'Score this job'),
        thumbs(t, sc, reload))
    }
    if (j.state !== 'done') {
      return h('div', { class: 'card ck-judge' },
        h('div', { class: 'ck-jhead' }, h('span', {}, 'Judge'), h('span', { class: 'ck-jmeta' }, `${judgeName(j.model)} · rubric v${j.rubric}`)),
        h('p', { class: 'ck-jtext' }, j.state === 'running' ? 'Scoring now…' : 'Waiting its turn…'),
        thumbs(t, sc, reload))
    }
    return h('div', { class: 'card ck-judge' },
      h('div', { class: 'ck-jhead' }, h('span', {}, 'Judge'), h('span', { class: 'ck-jmeta' }, `${judgeName(j.model)} · rubric v${j.rubric}`)),
      h('div', { class: 'ck-score' }, h('span', { class: 'ck-big' }, String(j.score)), h('span', { class: 'ck-of' }, 'of 5')),
      h('div', { class: 'ck-crit' }, j.criteria.map((c) => h('div', { class: 'ck-c', title: c.why || '' }, h('span', {}, c.name), h('span', { class: 'ck-cv' }, String(c.score))))),
      j.summary ? h('p', { class: 'ck-sum' }, j.summary) : null,
      thumbs(t, sc, reload))
  }

  async function judgeNow(t, reload) {
    try { await api('POST', `/insights/traces/${encodeURIComponent(t.traceId)}/judge`, {}); reload() } catch (e) { toast(e.message) }
  }

  // ---------- failing checks (26): the failing-checks board's panel ----------

  /** The failing panel's query with the board's chips applied. */
  function panelQuery(p) {
    if (p.chart !== 'failing') return p.query
    const where = { ...(p.query.where || {}) }
    if (IC.filters.role) where.role = IC.filters.role
    if (IC.filters.check) where.check = IC.filters.check
    return { ...p.query, since: IC.filters.since, where }
  }

  /** "17 jobs didn’t pass · 4 checks" */
  function failingSub(result) {
    const rows = result?.rows || []
    const count = (name) => {
      const col = (result.columns || []).findIndex((c) => c.name === name)
      return new Set(rows.map((r) => r[col])).size
    }
    if (!rows.length) return 'Every job passed'
    const jobs = count('traceId')
    return `${jobs}${result.truncated ? '+' : ''} job${jobs === 1 && !result.truncated ? '' : 's'} didn’t pass · ${plural(count('check'), 'check')}`
  }

  function weekday(ms) {
    const d = new Date(ms)
    return Date.now() - ms < 6 * 86400_000 ? d.toLocaleDateString('en-US', { weekday: 'short' }) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }

  function failingPanel(p, result, refresh) {
    const cols = (result?.columns || []).map((c) => c.name)
    const rows = (result?.rows || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])))
    const f = IC.filters
    const chip = (label, on, onclick) => h('button', { class: `chip${on ? ' on' : ''}`, onclick }, h('span', {}, label), svg(ICON.chevD))
    const pick = (title, options, cur, set) => {
      const el = sheet(title, null, h('div', { class: 'ins-boards' }, options.map(([id, label]) =>
        h('button', { class: id === cur ? 'on' : '', onclick: () => { el.close(); set(id); refresh() } }, h('span', {}, label)))))
    }
    const roles = [...new Set(rows.map((r) => r.role).filter(Boolean))].sort()
    const known = new Map((IC.checks || []).map((c) => [c.id, c]))
    const nameOf = (id) => known.get(id)?.name || rows.find((r) => r.check === id)?.name || id
    const failed = [...new Set(rows.map((r) => r.check))].map((id) => [id, nameOf(id)])
    const period = `in the last ${WINDOWS.find(([id]) => id === f.since)?.[1] || f.since}`
    const chips = h('div', { class: 'ck-chips' },
      chip(WINDOWS.find(([id]) => id === f.since)?.[1] || f.since, true, () => pick('Time', WINDOWS, f.since, (v) => { f.since = v })),
      chip(f.role ? cap(f.role) : 'Role', !!f.role, () => pick('Role', [[null, 'Every role'], ...(f.role && !roles.includes(f.role) ? [f.role] : []).concat(roles).map((r) => [r, cap(r)])], f.role, (v) => { f.role = v })),
      chip(f.check ? nameOf(f.check) : 'Check', !!f.check, () => pick('Check', [[null, 'Every check'], ...failed], f.check, (v) => { f.check = v })))
    if (!rows.length) {
      return h('div', { class: 'ck-failing' }, chips,
        h('div', { class: 'ins-panel full ck-allgood' }, svg(MARK.pass), h('p', {}, f.role || f.check ? `No job matching these filters missed a check ${period}.` : `Every finished job passed its automatic checks ${period}.`)))
    }
    const groups = new Map()
    for (const r of rows) groups.set(r.check, [...(groups.get(r.check) || []), r])
    const open = window.insightsTraces?.openTrace
    return h('div', { class: 'ck-failing' },
      h('p', { class: 'ck-intro' }, `Finished jobs that didn’t pass one of Limeade’s automatic checks ${period}.`),
      chips,
      [...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([id, list]) => [
        groupHead(id, nameOf(id), known.get(id), list.length),
        h('div', { class: 'card' }, list.map((r) => h('button', { class: 'cardrow ck-frow', onclick: open ? () => open(r.traceId, null, null, 'checks') : null },
          h('span', { class: 'grow' }, h('div', { class: 'ck-ft' }, r.title || r.traceId), h('div', { class: 'small' }, plainReason(r.reason))),
          h('span', { class: 'ck-when' }, weekday(r.start))))),
      ]),
      result.truncated ? h('div', { class: 'hint' }, `Only the newest ${rows.length} results are here. Pick a shorter time to see them all.`) : null)
  }

  /** Over a check's failing jobs: its name, how many, what it checks, and how much it matters. Opens the check. */
  function groupHead(id, name, check, jobs) {
    const [tone, says] = SEVERITY[check?.severity] || []
    return h('button', { class: 'ck-group', onclick: () => openCheck(id) },
      h('span', { class: 'ck-gname' }, name),
      check?.about ? h('span', { class: 'ck-about' }, check.about) : null,
      h('span', { class: 'ck-gmeta' },
        says ? h('span', { class: 'ck-sev' }, h('span', { class: `dot${tone ? ` ${tone}` : ''}` }), says) : null,
        h('span', {}, `${plural(jobs, 'job')} didn’t pass`)))
  }

  // ---------- a check (27) ----------

  function openCheck(id) {
    openPage(async (page) => {
      page.classList.add('full-page', 'insights-page')
      const sub = h('div', { class: 'sub' }, 'Loading…')
      const bar = pageBar('Check', sub)
      const body = h('div', { class: 'pagebody ck-page' })
      page.append(bar, body)
      const tabs = typeof insightsTabBar === 'function' ? insightsTabBar('boards') : null
      let c
      let failing = null
      async function load() {
        try {
          c = (await checks(true)).find((x) => x.id === id)
          if (!c) throw Object.assign(new Error('This check was removed.'), { status: 404 })
          failing = await api('POST', '/insights/query', { from: 'checks', measures: ['count'], where: { check: id, result: 'fail' }, since: '7d' }).then((r) => r.rows[0]?.[0] ?? 0, () => null)
        } catch (e) {
          sub.textContent = ''
          return put(body, tabs, h('div', { class: 'note' }, e.message))
        }
        paint()
      }
      async function save(changes) {
        try {
          const { builtIn, updated, ...rest } = c
          c = await api('PUT', `/insights/checks/${encodeURIComponent(id)}`, { ...rest, ...changes })
          IC.checks = null
          paint()
        } catch (e) { toast(e.message) }
      }
      function paint() {
        bar.querySelector('h1').textContent = c.name
        sub.textContent = [c.builtIn ? 'Built in' : c.createdBy && c.createdBy !== 'you' ? `Made by ${c.createdBy}` : 'Yours', c.on ? 'on' : 'off'].join(' · ')
        const fact = (k, v) => h('div', { class: 'cardrow' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v))
        const toggle = (label, on, small, onChange) => h('button', { class: 'cardrow', role: 'switch', 'aria-checked': String(!!on), onclick: () => onChange(!on) },
          h('span', { class: 'grow' }, h('div', {}, label), small ? h('div', { class: 'small' }, small) : null), h('span', { class: `switch${on ? ' on' : ''}` }))
        const changed = c.builtIn && c.updated
        put(body, tabs,
          c.about ? h('p', { class: 'ck-intro' }, c.about) : null,
          h('div', { class: 'section' }, 'Check'),
          h('div', { class: 'card facts' },
            fact('Name', c.name),
            fact('Applies to', c.roles.length ? c.roles.map(cap).join(', ') : 'Every role'),
            fact('Passes when', ruleWords(c.rule)),
            fact('Didn’t pass', failing == null ? '–' : `${plural(failing, 'job')} in 7 days`)),
          c.asked ? h('div', { class: 'ins-asked ck-asked' }, h('b', {}, 'You asked: '), `“${c.asked}”`) : null,
          h('div', { class: 'card ck-switches' },
            toggle('Run on every finished job', c.on, null, (v) => save({ on: v })),
            toggle('Tell me when it fails', c.notify, 'A bell notice, never a push', (v) => save({ notify: v }))),
          h('div', { class: 'ck-acts' },
            h('button', { class: 'btn ghost wide', onclick: () => window.insightsAsk?.(`Change my Insights check "${c.name}" (${c.id}): `) }, 'Ask the Assistant to change this check'),
            changed ? h('button', { class: 'btn ghost wide', onclick: () => resetCheck() }, 'Put back as shipped') : null,
            !c.builtIn ? h('button', { class: 'btn danger wide', onclick: () => removeCheck() }, 'Remove this check') : null))
      }
      function resetCheck() {
        dialog({ title: 'Put this check back?', text: 'It goes back to how it shipped, on and silent. Results already saved stay until the next run.', ok: 'Put back', onOk: async () => {
          try { await api('DELETE', `/insights/checks/${encodeURIComponent(id)}`); IC.checks = null; load() } catch (e) { toast(e.message) }
        } })
      }
      function removeCheck() {
        dialog({ title: `Remove “${c.name}”?`, text: 'It stops running on new jobs. Results already saved stay until the next run.', ok: 'Remove', danger: true, onOk: async () => {
          try { await api('DELETE', `/insights/checks/${encodeURIComponent(id)}`); IC.checks = null; closePage() } catch (e) { toast(e.message) }
        } })
      }
      put(body, tabs, h('div', { class: 'card facts' }, h('div', { class: 'cardrow' }, h('span', { class: 'tr-skel', style: 'width:60%' }))))
      load()
    }, { route: ['check', id] })
  }

  // ---------- Settings › Debug › Checks and judge ----------

  function openSettings() {
    openPage((page) => {
      page.classList.add('full-page', 'insights-page')
      const sub = h('div', { class: 'sub' }, 'Loading…')
      const body = h('div', { class: 'pagebody ck-page' })
      page.append(pageBar('Checks and judge', sub), body)
      let list = null
      let info = null
      let est = null
      async function load() {
        try {
          ;[list, info] = await Promise.all([checks(true), api('GET', '/insights/judge')])
        } catch (e) {
          sub.textContent = ''
          return put(body, h('div', { class: 'note' }, e.message))
        }
        paint()
        const recent = await api('GET', '/insights/traces?kind=job&limit=5').catch(() => null)
        const ids = (recent?.traces || []).filter((t) => t.end != null).map((t) => t.traceId)
        est = ids.length ? await api('POST', '/insights/judge/estimate', { traceIds: ids }).catch(() => null) : null
        paint()
      }
      function paint() {
        const on = list.filter((c) => c.on).length
        sub.textContent = `${on} of ${list.length} checks on`
        const s = info.settings
        const model = s.model || info.default
        const who = !s.roles.length ? 'Only when you ask' : s.roles.includes('*') ? 'Every finished job' : s.roles.map(cap).join(', ')
        const perJob = est?.jobs ? { ...est, tokensIn: Math.round(est.tokensIn / est.jobs), tokensOut: Math.round(est.tokensOut / est.jobs), jobs: 1 } : null
        put(body,
          h('div', { class: 'section' }, 'Checks'),
          h('div', { class: 'card' }, list.map((c) => h('button', { class: 'cardrow', onclick: () => openCheck(c.id) },
            h('span', { class: `dot${c.on ? ' on' : ''}` }),
            h('span', { class: 'grow' }, h('div', {}, c.name), h('div', { class: 'small' }, [c.roles.length ? c.roles.map(cap).join(', ') : 'Every role', c.on ? null : 'off', c.notify ? 'tells you' : null, c.builtIn ? null : 'yours'].filter(Boolean).join(' · '))),
            svg(ICON.chevR)))),
          h('div', { class: 'ck-acts' }, h('button', { class: 'btn ghost wide', onclick: () => window.insightsAsk?.('Add an Insights check that ') }, 'Ask the Assistant for a new check')),
          h('div', { class: 'hint' }, 'Checks run on every worker job when it ends. A failing one shows on the job’s Checks tab and the Failing checks board.'),
          h('div', { class: 'section' }, 'Judge'),
          h('div', { class: 'card' },
            h('button', { class: 'cardrow', onclick: () => modelSheet(load) },
              h('span', { class: 'grow' }, h('div', {}, 'Model'), h('div', { class: 'small' }, model ? `${judgeName(model)}${s.model ? '' : ' · the cheapest you have'}` : 'None set up here')), svg(ICON.chevR)),
            h('button', { class: 'cardrow', onclick: () => rolesSheet(info, load) },
              h('span', { class: 'grow' }, h('div', {}, 'Scores by itself'), h('div', { class: 'small' }, who)), svg(ICON.chevR)),
            h('div', { class: 'cardrow' },
              h('span', { class: 'grow' }, h('div', {}, `Rubric v${s.rubric.version}`), h('div', { class: 'small' }, s.rubric.criteria.map((c) => c.name).join(' · '))))),
          h('div', { class: 'hint' }, [perJob ? `${estimateWords(perJob)} a job.` : null, 'The judge reads the brief, the last report and the masked steps; it runs on your own runtime, never on its own unless you pick roles above.'].filter(Boolean).join(' ')),
          info.problem ? h('div', { class: 'hint ck-warn' }, `Last try: ${info.problem.message}.${info.queued ? ` ${plural(info.queued, 'score')} waiting.` : ''}`) : null,
          h('div', { class: 'ck-acts' }, h('button', { class: 'btn ghost wide', onclick: () => window.insightsAsk?.('Change the Insights judge rubric: ') }, 'Ask the Assistant to change the rubric')))
      }
      put(body, h('div', { class: 'card' }, h('div', { class: 'cardrow' }, h('span', { class: 'tr-skel', style: 'width:60%' }))))
      load()
    }, { route: ['check-settings'] })
  }

  /** Pick the judge model (null = the cheapest one here). */
  async function modelSheet(done) {
    let info
    try { info = await api('GET', '/insights/judge') } catch (e) { return toast(e.message) }
    const cur = info.settings.model
    const set = async (model) => {
      el.close()
      try { await api('PUT', '/insights/judge', { model }); done?.() } catch (e) { toast(e.message) }
    }
    const el = sheet('Judge model', 'Runs on your own runtime. A small model is plenty for scoring.',
      h('div', { class: 'ins-boards' },
        h('button', { class: cur ? '' : 'on', onclick: () => set(null) }, h('span', {}, 'The cheapest here'), h('span', { class: 'soft' }, info.default ? ` · ${judgeName(info.default)}` : ' · none set up')),
        info.models.map((m) => h('button', { class: cur === m.id ? 'on' : '', onclick: () => set(m.id) }, h('span', {}, m.label), h('span', { class: 'soft' }, m.local ? ' · this computer' : ' · your plan')))))
  }

  /** Which roles the judge scores by itself. */
  async function rolesSheet(info, done) {
    const roles = await api('POST', '/insights/query', { from: 'jobs', measures: ['count'], by: 'role', since: '30d' }).then((r) => r.rows.map((x) => x[0]).filter(Boolean), () => [])
    let picked = [...info.settings.roles]
    const list = h('div', { class: 'ins-boards' })
    const paint = () => put(list,
      h('button', { class: !picked.length ? 'on' : '', onclick: () => { picked = []; paint() } }, h('span', {}, 'Only when I ask')),
      h('button', { class: picked.includes('*') ? 'on' : '', onclick: () => { picked = ['*']; paint() } }, h('span', {}, 'Every finished job')),
      roles.map((r) => h('button', { class: picked.includes(r) ? 'on' : '', 'aria-pressed': String(picked.includes(r)), onclick: () => {
        picked = picked.filter((x) => x !== '*')
        picked = picked.includes(r) ? picked.filter((x) => x !== r) : [...picked, r]
        paint()
      } }, h('span', {}, cap(r)))))
    paint()
    const el = sheet('Scores by itself', 'The judge scores these roles’ jobs as they finish, on your plan. Others only when you tap Score this job.',
      list,
      h('div', { class: 'acts ins-acts' },
        h('button', { class: 'btn ghost', onclick: () => el.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: async () => {
          el.close()
          try { await api('PUT', '/insights/judge', { roles: picked }); done?.() } catch (e) { toast(e.message) }
        } }, 'Save')))
  }

  window.insightsChecks = { checksTab, scoreLine, scoreDot, failingPanel, failingSub, panelQuery, loadChecks, plainReason, openCheck, openSettings, ruleWords }
})()
