// What's on screen, kept in the URL's hash so a reload (or the installed app reopening) comes back to it.
// The first segment is the page from the sidebar, the rest are the pages stacked over it, each with what it
// shows: "#/assistant/worker:w1/worker-reports:w1" is the Assistant, worker w1's chat open, and its reports over
// that. A segment is a kind plus its arguments, each URI-encoded and joined with ":". The Assistant with nothing open is "".
'use strict'
;(function () {
  const KIND = /^[a-z][a-z-]*$/

  /** Missing arguments at the end are left off ("trace:t1:timeline", not "trace:t1:timeline:"). */
  function segment(parts) {
    const kept = [...parts]
    while (kept.length > 1 && (kept[kept.length - 1] == null || kept[kept.length - 1] === '')) kept.pop()
    return kept.map((p) => encodeURIComponent(String(p ?? ''))).join(':')
  }

  /** { tab, tabArgs, pages } as a hash. A page without a route (an editor) ends it: what's over it can't come back. */
  function format({ tab, tabArgs = [], pages = [] }) {
    const segs = [segment([tab, ...tabArgs])]
    for (const p of pages) {
      if (!p || !p.length) break
      segs.push(segment(p))
    }
    if (segs.length === 1 && segs[0] === 'assistant') return ''
    return `#/${segs.join('/')}`
  }

  /** A hash back to { tab, tabArgs, pages }, or null when it isn't one of ours. */
  function parse(hash) {
    if (!String(hash || '').startsWith('#/')) return null
    const body = String(hash).slice(2)
    const segs = []
    for (const raw of body.split('/')) {
      if (!raw) continue
      let parts
      try { parts = raw.split(':').map(decodeURIComponent) } catch { return null }
      if (!KIND.test(parts[0])) return null
      segs.push(parts)
    }
    if (!segs.length) return null
    const [[tab, ...tabArgs], ...pages] = segs
    return { tab, tabArgs, pages }
  }

  /**
   * The pages to open over what's `shown` to get to `wanted` (both { tab, tabArgs, pages }); null when what's
   * shown isn't what they were open over, so it has to go first. An editor (no route) shown on top is left there.
   */
  function over(shown, wanted) {
    if (segment([shown.tab, ...shown.tabArgs]) !== segment([wanted.tab, ...wanted.tabArgs])) return null
    for (const [i, p] of shown.pages.entries()) {
      if (!p) break
      if (!wanted.pages[i] || segment(p) !== segment(wanted.pages[i])) return null
    }
    return wanted.pages.slice(shown.pages.length)
  }

  /**
   * Where Limeade opens. A notification's link (?item, ?bell, ?chat, ?tab) wins and is handled as before
   * (null here). Else the hash; else, only in the installed app launched bare, the page it was last on.
   */
  function startFrom({ search = '', hash = '', standalone = false, saved = '' }) {
    const q = new URLSearchParams(search)
    if (['item', 'bell', 'chat', 'tab'].some((k) => q.has(k))) return null
    if (hash) return parse(hash)
    return standalone && saved ? parse(saved) : null
  }

  const api = { format, parse, over, startFrom }
  if (typeof window !== 'undefined') window.route = api
  if (typeof module !== 'undefined') module.exports = api
})()
