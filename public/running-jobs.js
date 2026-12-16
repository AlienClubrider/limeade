// The Assistant chat's "running jobs" line: since routing says nothing, this shows that his asks are being
// worked on. One line for all running workers; tapped, one line per worker with its role and latest step.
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

  /** The folded line: "Shop codes · Running npm test" for one, "2 jobs running · Shop codes: Running npm test" for more. */
  function line(rs) {
    if (!rs.length) return ''
    const first = rs[0]
    return rs.length === 1 ? `${first.title} · ${first.now}` : `${rs.length} jobs running · ${first.title}: ${first.now}`
  }

  /** One worker's row when unfolded: "Developer · Running npm test" under its title. */
  function detail(r) {
    return [r.role, r.now].filter(Boolean).join(' · ')
  }

  const api = { rows, line, detail }
  if (typeof window !== 'undefined') window.runningJobs = api
  if (typeof module !== 'undefined') module.exports = api
})()
