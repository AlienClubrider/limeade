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

  const api = { rows, label, detail }
  if (typeof window !== 'undefined') window.runningJobs = api
  if (typeof module !== 'undefined') module.exports = api
})()
