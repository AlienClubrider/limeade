// The top bar's running-workers icon: since routing says nothing, it shows that his asks are being worked on.
// A count while workers run; tapped, a sheet with one line per worker with its role and latest step.
'use strict'
;(function () {
  /** Workers that are working now, as rows: job title, role name, and what it's doing right now. */
  function rows(workers, roleName) {
    return (workers || []).filter((w) => w.state === 'working').map((w) => ({
      id: w.id,
      title: w.title,
      role: roleName(w.role ?? w.agent) || null,
      now: w.activity || 'Working',
    }))
  }

  /** The icon's spoken label: "2 workers running", "1 worker running", "Nothing running". */
  function label(rs) {
    if (!rs.length) return 'Nothing running'
    return `${rs.length} worker${rs.length === 1 ? '' : 's'} running`
  }

  /** One worker's row when unfolded: "Developer · Running npm test" under its title. */
  function detail(r) {
    return [r.role, r.now].filter(Boolean).join(' · ')
  }

  /**
   * The Assistant chat's activity line: the router's steps on his latest message, then the Assistant turn's
   * steps, newest last. Each row: who, what (the newest one as it happens, "…"), why. Empty when idle.
   * `line` is stepLine.line; `writing`: the turn is writing its reply.
   */
  function activity(routerSteps, steps, { busy, writing, line }) {
    if (!busy) return []
    const out = (routerSteps || []).map((s) => ({ who: s.who || 'Router', text: s.text, why: s.why || '' }))
    const sent = out.at(-1)?.text || ''
    ;(steps || []).forEach((s, i) => {
      const last = i === steps.length - 1 && !writing
      const l = line(s, !last)
      const verb = l.kind === 'cmd' ? (last ? 'Running' : 'Ran') : ''
      out.push({ who: 'Assistant', text: verb ? `${verb} ${l.text}` : l.text, why: '', kind: l.kind, ...(verb ? { verb, cmd: l.text } : {}) })
    })
    // A turn of the Assistant's own with no step yet is thinking; one the router sent to a job isn't the Assistant's.
    if (writing) out.push({ who: 'Assistant', text: 'Writing reply', why: '' })
    else if (!(steps || []).length && (!out.length || sent === '→ Assistant')) out.push({ who: 'Assistant', text: 'Thinking', why: '' })
    if (out.length) out[out.length - 1].now = true
    return out
  }

  /** The collapsed line: the newest step, "Router: → Shop codes", "Assistant: Running npm test…". */
  function now(rows) {
    const r = rows.at(-1)
    return r ? `${r.who}: ${r.text}${r.now && !r.text.startsWith('→') ? '…' : ''}` : ''
  }

  const api = { rows, label, detail, activity, now }
  if (typeof window !== 'undefined') window.runningJobs = api
  if (typeof module !== 'undefined') module.exports = api
})()
