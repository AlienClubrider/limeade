// A running turn's text and steps, shown at the bottom of a thread until its reply lands.
'use strict'
;(function () {
  /**
   * After a fresh read of the thread (or when it stops being busy): drop the live text and steps of turns
   * whose reply has landed, and all of them when nothing is running, so a missed event or a hub restart
   * never leaves a finished turn stuck at the bottom.
   */
  function settle(V) {
    const landed = new Set(V.chat.messages.map((m) => m.id))
    for (const live of [V.streaming, V.liveSteps]) {
      for (const id of Object.keys(live)) if (!V.chat.busy || landed.has(id)) delete live[id]
    }
    // The hub's copy of the running turn wins, unless we already have more of it (pieces that came after).
    const now = V.chat.busy && V.chat.live
    if (now && !landed.has(now.messageId)) {
      const mine = V.streaming[now.messageId] || ''
      if (!mine.startsWith(now.text)) V.streaming[now.messageId] = now.text
      if (!V.streaming[now.messageId]) delete V.streaming[now.messageId]
      if ((V.liveSteps[now.messageId] || []).length < now.steps.length) V.liveSteps[now.messageId] = now.steps
    }
  }

  /**
   * One streamed piece: `at` is where it goes in the reply so far, so a piece we already have (a page that
   * loaded the reply mid-way) lines up instead of doubling. Older hubs send no `at`: just append.
   */
  function addPiece(have, text, at) {
    have = have || ''
    return typeof at === 'number' && at <= have.length ? have.slice(0, at) + text : have + text
  }

  /**
   * A running turn's text, split where its steps came: what it wrote before its latest step is narration
   * on the way ("Now move the other five lectures…"), never the reply. Each note sits before the step it
   * led into; `now` is the text since the latest step, which may yet be the reply. Steps from older hubs
   * have no `at`, so all the text stays `now`, as before.
   */
  function split(text, steps) {
    text = text || ''
    const notes = []
    let from = 0
    for (let i = 0; i < (steps || []).length; i++) {
      const at = steps[i].at
      if (typeof at !== 'number' || at < from) continue
      const note = untag(text.slice(from, Math.min(at, text.length)))
      if (note) notes.push({ before: i, text: note })
      from = Math.min(at, text.length)
    }
    return { notes, now: untag(text.slice(from)) }
  }

  /**
   * The assistant's "[quiet]" / "[needs you]" tags where a paragraph starts, as the hub drops them from a
   * finished reply (readQuiet, readNeeds, dropTags); the live text keeps them, since steps point into it
   * by position. Later updates in one turn may carry them too. Code blocks and tags inside a sentence stay.
   * A tag still arriving in pieces ("…\n\n[qui") shows as nothing until it is whole.
   */
  const TAG = /^([ \t]*)(\[(?:quiet|silent|needs you)\][ \t]*)+/i
  const TAG_NAMES = ['[quiet]', '[silent]', '[needs you]']
  /**
   * An engine's control directives at the start of a line (#27), as the hub drops them (dropDirectives):
   * only these names; a line of its own goes, prose after one stays. One still arriving in pieces
   * ("::brow", '::browser-complete{title="Sto') shows as nothing until it is whole.
   */
  const DIRECTIVE = /^([ \t]*)::browser-complete(?:\{(?:"[^"\n]*"|[^}"\n])*\})[ \t]*/
  const DIRECTIVE_NAMES = ['::browser-complete']
  const partDirective = (line) => {
    const t = line.trimStart()
    if (!t) return false
    return DIRECTIVE_NAMES.some((d) => d.startsWith(t) || (t.startsWith(`${d}{`) && !DIRECTIVE.test(t)))
  }
  const untag = (s) => {
    const out = []
    let fenced = false
    let starts = true
    for (const line of s.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      const plain = fenced ? line : line.replace(DIRECTIVE, '$1')
      if (plain !== line && !plain.trim()) continue
      const bare = !fenced && starts ? plain.replace(TAG, '$1') : plain
      if (bare !== line && !bare.trim()) continue
      out.push(bare)
      starts = !line.trim()
    }
    if (!fenced && out.length && partDirective(out[out.length - 1])) out.pop()
    const rest = out.join('\n').trim()
    if (fenced) return rest
    const para = rest.split(/\n[ \t]*\n/)
    const last = para[para.length - 1].trim().toLowerCase()
    if (last && TAG_NAMES.some((t) => t.startsWith(last))) return para.slice(0, -1).join('\n\n').trim()
    return rest
  }

  /**
   * Where the running turn shows in the thread: above his messages still waiting their turn (sent while
   * it ran), so what was already on screen keeps its order. The hub lands the reply in the same place.
   */
  function slot(messages, waiting) {
    const i = (messages || []).findIndex((m) => (waiting || []).includes(m.id))
    return i < 0 ? (messages || []).length : i
  }

  /** How long a step has run, said short ("45 s", "4 min", "1 h 5 min"); '' under half a minute. */
  function elapsed(ms) {
    const s = Math.floor(ms / 1000)
    if (!(s >= 30)) return ''
    if (s < 60) return `${s} s`
    const m = Math.floor(s / 60)
    if (m < 60) return `${m} min`
    return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`
  }

  /**
   * A running turn's updates as the page shows them: the newest whole, as a message like its replies
   * (never cut to one line behind a fold), and the ones before it folded behind "N earlier updates",
   * the same row a finished reply's updates sit behind.
   */
  function liveUpdates(notes) {
    const all = notes || []
    return { earlier: all.slice(0, -1), latest: all.length ? all[all.length - 1] : null }
  }

  /**
   * What a running turn shows (#19): its updates on the way, never the text since its latest step. That
   * text may be the reply, and a reply cut off mid-sentence reads as ready when it isn't, so it waits
   * until the whole reply lands as a message, shown once; meanwhile `writing` says it is being written.
   * Once nothing runs (a turn that ended without landing a reply), whatever it said shows.
   */
  function liveView(text, steps, busy) {
    const { notes, now } = split(text, steps)
    return { notes, reply: busy ? '' : now, writing: !!(busy && now) }
  }

  /**
   * The thread as it shows (#24): turns that only used tools, with no text for him to read (routine
   * background work), make one activity row per run instead of a "Ran 1 command" row and an empty bubble
   * each. Background event lines in between stay, in order, and the row sits where the run's last turn
   * was; a reply with text that ends the run takes the run's steps into its own activity line. His
   * messages, errors and replies with updates on the way end a run. A turn that did and said nothing
   * shows nothing, nor does the line of an event the Assistant handled with [silent]. Every step stays, for the steps sheet. The messages themselves are not changed.
   */
  function foldActivity(messages) {
    const out = []
    let run = null // { at: index of its row in out, steps }
    const said = (m) => !!(m.text && m.text.trim())
    for (const m of messages || []) {
      if (m.silent) continue
      const reply = m.role === 'assistant'
      if (reply && !said(m) && !m.notes?.length) {
        if (!m.steps?.length) continue
        if (run) out.splice(run.at, 1)
        const steps = [...(run ? run.steps : []), ...m.steps]
        out.push({ ...m, steps })
        run = { at: out.length - 1, steps }
      } else if (m.role === 'event') {
        out.push(m)
      } else if (reply && said(m) && run) {
        out.splice(run.at, 1)
        out.push({ ...m, steps: [...run.steps, ...(m.steps || [])] })
        run = null
      } else {
        out.push(m)
        run = null
      }
    }
    return out
  }

  /**
   * Replies since `since` (ms) with something for him to read: text, or updates on the way. Turns that
   * only used tools are routine background work and don't count (#24).
   */
  function unread(messages, since) {
    return (messages || []).filter((m) => m.role === 'assistant' && (m.text?.trim() || m.notes?.length) && new Date(m.at).getTime() > since).length
  }

  /**
   * A long thread shows only its latest `shown` messages (with "Show earlier" above them), so painting it
   * stays quick however long it gets. The first one shown; never after `keep` (the running turn's slot).
   */
  function windowStart(total, shown, keep = total) {
    return Math.max(0, Math.min(total - shown, keep))
  }

  /** How many to show so the message at `index` is among them (at least `shown`; -1: not there). */
  function shownFor(total, index, shown) {
    return index < 0 ? shown : Math.max(shown, total - index)
  }

  const api = { settle, addPiece, split, slot, elapsed, liveUpdates, liveView, foldActivity, unread, windowStart, shownFor }
  if (typeof window !== 'undefined') window.liveTurn = api
  if (typeof module !== 'undefined') module.exports = api
})()
