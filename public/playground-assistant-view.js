// The Playground's Assistant panel, the words and state with no DOM: token sizes, its step lines, the
// card of skills a reply saved, the skill editor's subtitle and checks, and its thread kept from the
// hub's `playground` events that carry `helper`. public/playground-assistant.js draws it.
'use strict'
;(function () {
  /** 1800 -> "1.8K", 600 -> "0.6K", 62000 -> "62K", 40 -> "40" (tokens, as the mock-ups write them). */
  function tokens(n) {
    n = Math.max(0, Math.round(Number(n) || 0))
    if (n < 100) return String(n)
    if (n < 10000) return `${(n / 1000).toFixed(1)}K`
    return `${Math.round(n / 1000)}K`
  }

  /**
   * One step of the Assistant's turn as a line: a skill file it wrote by its path ("Wrote
   * skills/x/SKILL.md"), anything else by the hub's label, else the shared step words.
   */
  function stepRow(s, done, stepLine) {
    const t = String(s.text || '')
    const path = /(?:^|\/)(skills\/[^\s]+)$/.exec(t)
    if ((s.tool === 'Write' || s.tool === 'Edit') && path) {
      const verb = s.tool === 'Write' ? (done ? 'Wrote' : 'Writing') : done ? 'Edited' : 'Editing'
      return { kind: 'edit', text: verb, code: path[1] }
    }
    if (s.label) return { kind: s.kind === 'command' ? 'cmd' : s.kind === 'file' ? 'read' : s.kind || 'other', text: s.label }
    if (stepLine) {
      const l = stepLine.line(s, done)
      return l.mono ? { kind: l.kind, text: done ? 'Ran' : 'Running', code: l.text } : { kind: l.kind, text: l.text }
    }
    return { kind: 'other', text: s.tool || 'Step' }
  }

  /**
   * The rows of the card under a reply that saved skills. `state`: 'on' ("On in your test"), 'off'
   * (a button that turns it on) or 'saved' (no test open). The test's own list wins over the message's
   * note, since he may have switched it since.
   */
  function cardRows(message, test) {
    return (message && Array.isArray(message.skills) ? message.skills : []).map((sk) => {
      const item = test && Array.isArray(test.skills) ? test.skills.find((x) => x.id === sk.id) : null
      const on = item ? !!item.on : !!sk.onInTest
      return { id: sk.id, tokens: tokens(sk.tokens), created: !!sk.created, state: !test ? 'saved' : on ? 'on' : 'off' }
    })
  }

  /** The label on a card row's right side. */
  function cardLabel(state) {
    return state === 'on' ? 'On in your test' : state === 'off' ? 'Turn on in your test' : 'Saved'
  }

  /** "Skill · 1.8K in context · on in this test" under the skill editor's title. */
  function skillSubtitle(skill, test) {
    const item = test && Array.isArray(test.skills) ? test.skills.find((x) => x.id === skill.id) : null
    return ['Skill', `${tokens(skill.tokens)} in context`, item ? (item.on ? 'on in this test' : 'off in this test') : null,
      skill.editable === false ? 'from a plugin, read only' : null].filter(Boolean).join(' · ')
  }

  /**
   * What's wrong with a SKILL.md before it's sent, in words, or null. The hub checks it too; this only
   * saves a round trip for the common slips.
   */
  function checkSkill(content) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(content || ''))
    if (!m) return 'Start with a --- block that has name: and description:'
    const field = (k) => (new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(m[1]) || [])[1]?.trim()
    if (!field('name')) return 'The --- block needs a name:'
    if (!field('description')) return 'The --- block needs a description:'
    return null
  }

  /** A new, empty thread. */
  function emptyThread() {
    return { id: null, messages: [], running: false, live: null }
  }

  /** Is a hub event for this panel's thread (the helper tied to `testId`, or the one tied to none)? */
  function isMine(d, testId) {
    return !!d && d.helper != null && (d.test ?? null) === (testId ?? null)
  }

  /**
   * One `playground` helper event applied to a thread; returns the new thread. `live` is the reply on its
   * way: { replyId, text, steps }.
   */
  function applyEvent(th, d) {
    const t = { ...th, messages: th.messages.slice() }
    if (d.helper && !t.id) t.id = d.helper
    const live = (replyId) => (t.live && t.live.replyId === replyId ? { ...t.live } : { replyId, text: '', steps: [] })
    switch (d.kind) {
      case 'delta': t.live = { ...live(d.replyId), text: String(d.text || '') }; break
      case 'step': { const l = live(d.replyId); l.steps = [...l.steps, d.step]; t.live = l; break }
      case 'busy': t.running = !!d.running; if (!t.running && t.live && !t.live.text && !t.live.steps.length) t.live = null; break
      case 'message': {
        const m = d.message
        if (!m || !m.id) break
        const i = t.messages.findIndex((x) => x.id === m.id)
        if (i >= 0) t.messages[i] = m
        else t.messages.push(m)
        if (t.live && t.live.replyId === m.id) t.live = null
        break
      }
    }
    return t
  }

  /** The thread from GET /playground/helper. */
  function fromHub(r) {
    return { id: r && r.id ? r.id : null, messages: Array.isArray(r && r.messages) ? r.messages : [], running: !!(r && r.running), live: null }
  }

  /** The composer's hint, and the words a "change it" request from the editor starts with. */
  const HINT = 'Ask for a new skill, or a change…'
  function changeHint(id) {
    return `What should change in ${id}?`
  }

  const api = { tokens, stepRow, cardRows, cardLabel, skillSubtitle, checkSkill, emptyThread, isMine, applyEvent, fromHub, HINT, changeHint }
  if (typeof window !== 'undefined') window.pgAssistantView = api
  if (typeof module !== 'undefined') module.exports = api
})()
