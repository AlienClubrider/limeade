// Roles, engines and models: the words for a role's menu of engine + model combinations (first = default),
// the edits on that menu, and the "Role · Engine · Model" line on chips and workers. No DOM here.
'use strict'
;(function () {
  const MAX_COMBOS = 12
  const MAX_NOTE = 120

  /** "developer" -> "Developer" when the roles list doesn't have it (yet). */
  function roleName(id, roles) {
    if (!id || id === '-') return null
    const r = (roles || []).find((x) => x.id === id)
    if (r && r.name) return r.name[0].toUpperCase() + r.name.slice(1)
    return id === 'assistant' ? 'Assistant' : id[0].toUpperCase() + id.slice(1)
  }

  /** "Claude Code · Opus 5.5" */
  function comboLine(c) {
    return [c.engineLabel || c.engine, c.modelLabel || c.model].filter(Boolean).join(' · ')
  }

  /**
   * The worker's or chat's "Role · Engine · Model": the whole line on a computer, a short one on a phone
   * (role and the model's short name). Parts it doesn't know are left out.
   */
  function workerLine({ role, engine, model }, short) {
    const shortModel = model && short ? short(model) : model
    return {
      wide: [role, engine, model].filter(Boolean).join(' · '),
      narrow: [role, shortModel].filter(Boolean).join(' · '),
    }
  }

  const same = (a, b) => a.engine === b.engine && a.model === b.model

  /** The menu with one combo moved up (-1) or down (+1); unchanged at either end. */
  function move(list, i, delta) {
    const j = i + delta
    if (i < 0 || i >= list.length || j < 0 || j >= list.length) return list
    const out = list.slice()
    const [c] = out.splice(i, 1)
    out.splice(j, 0, c)
    return out
  }
  /** The menu with one combo made the default (first). */
  function makeDefault(list, i) {
    if (i <= 0 || i >= list.length) return list
    const out = list.slice()
    out.unshift(out.splice(i, 1)[0])
    return out
  }
  function remove(list, i) { return list.filter((_, k) => k !== i) }

  /** A "good for" note as it's saved: one line, trimmed, at most 120 characters. */
  function cleanNote(note) {
    return String(note || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE)
  }

  /** The menu with a combo added at the end, or why it can't be. */
  function add(list, combo) {
    if (!combo.engine || !combo.model) return { error: 'Pick a runtime and a model' }
    if (list.some((c) => same(c, combo))) return { error: 'That one is on the list already' }
    if (list.length >= MAX_COMBOS) return { error: `A role can have up to ${MAX_COMBOS}` }
    const note = cleanNote(combo.note)
    return { list: [...list, { engine: combo.engine, model: combo.model, ...(note ? { note } : {}) }] }
  }

  /** The body for PUT /roles/:id/combos: only what's saved, not the labels or availability. */
  function toPayload(list) {
    return { combos: list.map((c) => ({ engine: c.engine, model: c.model, ...(c.note ? { note: c.note } : {}) })) }
  }

  /** Engines to pick from, with a few words when one can't run now (it can still be picked). */
  function engineChoices(engines) {
    return (engines || []).map((e) => ({
      id: e.id, label: e.label,
      note: !e.installed ? 'not installed' : !e.ready ? 'not ready' : null,
    }))
  }

  /**
   * One engine's models, grouped as the engine lists them. `ok` is "can run now"; one that can't still shows
   * (machines go to sleep) with why. Chat-only models are allowed, with a note that they can't use tools.
   */
  function modelChoices(engines, engineId) {
    const e = (engines || []).find((x) => x.id === engineId)
    if (!e) return []
    const groups = []
    for (const m of e.models || []) {
      let g = groups.find((x) => x.title === (m.group || ''))
      if (!g) groups.push((g = { title: m.group || '', models: [] }))
      const why = !e.installed ? `${e.label} isn't installed` : !m.online ? 'Offline now' : null
      g.models.push({
        id: m.id, label: m.label, hint: m.hint || '', ok: !why, why,
        chatOnly: !!m.chatOnly,
      })
    }
    return groups
  }

  /**
   * A combo's dot, by the Settings rule: green ('on') when it can run now, grey ('') when it's only off for now
   * (machine asleep, engine not installed or signed in), red ('bad') when it needs fixing (engine or model gone).
   */
  function comboDot(c, engines) {
    if (c.available) return 'on'
    const e = (engines || []).find((x) => x.id === c.engine)
    return e && (e.models || []).some((m) => m.id === c.model) ? '' : 'bad'
  }

  /** The line under a role's menu. */
  function menuHint(list) {
    if (!list.length) return 'No list yet: its workers run on the Assistant\'s runtime and model. Add one to choose.'
    return list.length === 1
      ? 'Its workers run on this. Add more for your Assistant to choose from per job.'
      : 'The first is the default. Your Assistant picks one per job and moves up to a bigger one when a result isn\'t good enough.'
  }

  /** The quiet line under a role in the Agents list: its default, and how many more. */
  function roleSummary(role) {
    const list = (role && role.combos) || []
    if (!list.length) return null
    const more = list.length > 1 ? ` +${list.length - 1}` : ''
    return comboLine(list[0]) + more
  }

  /** A role page's subtitle part: how many engines its list uses ("2 engines"), or null with no list. */
  function engineCount(role) {
    const n = new Set(((role && role.combos) || []).map((c) => c.engine)).size
    return n ? `${n} runtime${n === 1 ? '' : 's'}` : null
  }

  const api = { MAX_COMBOS, MAX_NOTE, roleName, comboLine, workerLine, move, makeDefault, remove, add, cleanNote, toPayload, engineChoices, modelChoices, comboDot, menuHint, roleSummary, engineCount }
  if (typeof window !== 'undefined') window.roleView = api
  if (typeof module !== 'undefined') module.exports = api
})()
