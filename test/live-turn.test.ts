import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const liveTurn = createRequire(import.meta.url)('../public/live-turn.js')

const view = (busy: boolean, ids: string[]) => ({
  chat: { busy, messages: ids.map((id) => ({ id })) },
  streaming: { old: 'Both Mac models are in. Checking that:', now: 'Working on it' } as Record<string, string>,
  liveSteps: { old: [{ tool: 'Bash', text: 'cat pull.log' }], now: [] } as Record<string, unknown[]>,
})

test('live turn: a turn the hub never finished (restart) is cleared once nothing runs', () => {
  const V = view(false, [])
  liveTurn.settle(V)
  assert.deepEqual(V.streaming, {})
  assert.deepEqual(V.liveSteps, {})
})

test('live turn: a landed reply (even an empty one) clears its live text; the running turn stays', () => {
  const V = view(true, ['old'])
  liveTurn.settle(V)
  assert.deepEqual(Object.keys(V.streaming), ['now'])
  assert.deepEqual(Object.keys(V.liveSteps), ['now'])
})

test('live turn: every script the page loads is served, tagged by its content', async () => {
  const { readFileSync } = await import('node:fs')
  const { isWebFile } = await import('../src/adapters/web-files.ts')
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const scripts = [...html.matchAll(/<script src="([^"?]+)/g)].map((m) => m[1]!)
  assert.ok(scripts.includes('/live-turn.js'))
  for (const src of scripts) {
    assert.equal(isWebFile(src), true, src)
    if (src !== '/sw.js') assert.equal(isWebFile(src.replace(/\.js$/, '.0123456789.js')), true, src)
  }
})

test('live turn: a page that loads mid-reply (or comes back after a hub restart) takes the hub\'s copy of it', () => {
  const V = view(true, ['old'])
  ;(V.chat as any).live = { messageId: 'now', text: 'Working on it. Restarting the hub now', steps: [{ tool: 'Bash', text: 'systemctl --user restart agent-hub' }] }
  liveTurn.settle(V)
  assert.equal(V.streaming.now, 'Working on it. Restarting the hub now')
  assert.equal(V.liveSteps.now!.length, 1)
  // We already have more than the hub's copy (pieces that came after it): keep ours.
  V.streaming.now = 'Working on it. Restarting the hub now. Back.'
  liveTurn.settle(V)
  assert.equal(V.streaming.now, 'Working on it. Restarting the hub now. Back.')
})

test('live turn: streamed pieces line up by where they go, so none doubles or goes missing', () => {
  assert.equal(liveTurn.addPiece('Hello wor', 'world', 6), 'Hello world') // overlaps what we have
  assert.equal(liveTurn.addPiece('Hello ', 'world', 6), 'Hello world')
  assert.equal(liveTurn.addPiece(undefined, 'Hi', 0), 'Hi')
  assert.equal(liveTurn.addPiece('Hello ', 'world', undefined), 'Hello world') // an older hub
  assert.equal(liveTurn.addPiece('Hel', 'world', 6), 'Helworld') // a gap: the next read of the chat fills it
})

test('live turn: text written before a step is a note on the way; only text since the latest step can be the reply', () => {
  const note = 'Now move the other five lectures into the course folder.'
  const text = `${note}\n\nAll done.`
  const steps = [{ tool: 'obsidian', text: '', at: note.length }]
  assert.deepEqual(liveTurn.split(note, steps), { notes: [{ before: 0, text: note }], now: '' })
  assert.deepEqual(liveTurn.split(text, steps), { notes: [{ before: 0, text: note }], now: 'All done.' })
})

test('live turn: notes land before the step each led into; steps without text between them add none', () => {
  const steps = [{ tool: 'a', text: '', at: 5 }, { tool: 'b', text: '', at: 5 }, { tool: 'c', text: '', at: 16 }]
  assert.deepEqual(liveTurn.split('Look.\n\nNow move.\n\nDone', steps), {
    notes: [{ before: 0, text: 'Look.' }, { before: 2, text: 'Now move.' }],
    now: 'Done',
  })
})

test('live turn: steps from an older hub (no place in the text) leave all the text as the reply', () => {
  assert.deepEqual(liveTurn.split('Checking that: done', [{ tool: 'Bash', text: 'ls' }]), { notes: [], now: 'Checking that: done' })
  assert.deepEqual(liveTurn.split(undefined, []), { notes: [], now: '' })
})

test('live turn: how long a step has run, said short and only once it is worth saying', () => {
  assert.equal(liveTurn.elapsed(12_000), '')
  assert.equal(liveTurn.elapsed(-5_000), '')
  assert.equal(liveTurn.elapsed(45_000), '45 s')
  assert.equal(liveTurn.elapsed(4 * 60_000 + 20_000), '4 min')
  assert.equal(liveTurn.elapsed(25 * 60_000), '25 min')
  assert.equal(liveTurn.elapsed(60 * 60_000), '1 h')
  assert.equal(liveTurn.elapsed(65 * 60_000), '1 h 5 min')
})

test('live turn: the assistant\'s [quiet] and [needs you] tags never show in its notes or the text so far', () => {
  const text = '[quiet] About to wait.\n\n[needs you] [quiet] Pick one?'
  const steps = [{ tool: 'Bash', text: 'sleep', at: 23 }]
  assert.deepEqual(liveTurn.split(text, steps), { notes: [{ before: 0, text: 'About to wait.' }], now: 'Pick one?' })
  assert.deepEqual(liveTurn.split('Not [quiet] here', []), { notes: [], now: 'Not [quiet] here' })
})

test('live turn: a tag still arriving in pieces shows as nothing, and plain text that only looks like one still shows', () => {
  for (const piece of ['[', '[qui', '[QUIET', '[needs y', '[quiet] [nee']) assert.deepEqual(liveTurn.split(piece, []), { notes: [], now: '' })
  assert.deepEqual(liveTurn.split('[quiet] Yes', []), { notes: [], now: 'Yes' })
  assert.deepEqual(liveTurn.split('[quick note]', []), { notes: [], now: '[quick note]' })
  assert.deepEqual(liveTurn.split('[1]', []), { notes: [], now: '[1]' })
})

test('live turn: tags opening later updates in one turn never show, even arriving in pieces, but code keeps them', () => {
  assert.deepEqual(liveTurn.split('Initial update\n\n[quiet] Second update\n\n[quiet] Third update', []), { notes: [], now: 'Initial update\n\nSecond update\n\nThird update' })
  for (const piece of ['[', '[qui', '[quiet', '[needs y']) assert.deepEqual(liveTurn.split(`Initial update\n\n${piece}`, []), { notes: [], now: 'Initial update' })
  const code = 'See:\n\n```\n[quiet] Routine\n```'
  assert.deepEqual(liveTurn.split(code, []), { notes: [], now: code })
  assert.deepEqual(liveTurn.split('Said [quiet] in passing', []), { notes: [], now: 'Said [quiet] in passing' })
  // After a step, too.
  const text = 'Looking.\n\n[quiet] Found it.\n\n[quiet] Fixed.'
  assert.deepEqual(liveTurn.split(text, [{ tool: 'Bash', text: 'x', at: 8 }]), { notes: [{ before: 0, text: 'Looking.' }], now: 'Found it.\n\nFixed.' })
})

test('live turn: the running reply shows above his messages still waiting their turn, else at the end', () => {
  const msgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  assert.equal(liveTurn.slot(msgs, ['b', 'c']), 1)
  assert.equal(liveTurn.slot(msgs, []), 3)
  assert.equal(liveTurn.slot(msgs, undefined), 3)
})

test('live turn: updates stay apart from the reply (#10), history folds (#12), they read as the Assistant talking (#14), and the newest shows whole (#16)', async () => {
  const { readFileSync } = await import('node:fs')
  const first = 'Checked the two failing tests.'
  const latest = 'I’ll use the **feature-verification** skill to separate what the local tests\nalready proved from what you can validate on dev.'
  const text = `${first}\n\n${latest}`
  const steps = [{ tool: 'Bash', at: text.indexOf('\n\n') }, { tool: 'Bash', at: text.length }]
  // #10: each update apart and in order, none of it in the reply.
  const { notes, now } = liveTurn.split(text, steps)
  assert.deepEqual(notes.map((n: { before: number }) => n.before), [0, 1])
  assert.equal(now, '')
  // #16: the newest update is whole, line breaks and markdown kept, not cut to one line.
  const live = liveTurn.liveUpdates(notes)
  assert.equal(live.latest.text, latest)
  // #12: the ones before it fold away, and never repeat the newest; one update alone leaves nothing folded.
  assert.deepEqual(live.earlier.map((n: { text: string }) => n.text), [first])
  assert.deepEqual(liveTurn.liveUpdates(notes.slice(0, 1)), { earlier: [], latest: notes[0] })
  assert.deepEqual(liveTurn.liveUpdates([]), { earlier: [], latest: null })
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  const paint = app.slice(app.indexOf('function paintLive('), app.indexOf('function liveSoon('))
  // #14 + #16: the newest is a message in the same card as a finished reply, rendered whole, with no
  // fold or chevron of its own; the "Running a command…" line stays apart, below it.
  assert.match(paint, /updatesFold\(id, earlier\),\s*latest \? h\('div', \{ class: 'reply' \}, h\('div', \{ class: 'md reply-card', html: window\.md\.render\(latest\.text\) \}\)\) : null,\s*(?:\/\/[^\n]*\n\s*)?(?:V === S\.assistant[^\n]*\? null : )?progressLine\(/)
  // One running line in the Assistant chat: while its activity line over the composer shows, no second one in the thread.
  assert.match(paint, /V === S\.assistant && !\$\('#assistant-activity'\)\?\.hidden \? null : progressLine\(/)
  assert.doesNotMatch(app, /gist-line|update-card|oneLine/)
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /\.gist|\.update-card/) // the one-line card is gone
  const rule = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(/[.-]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ''
  assert.match(rule('.reply-card'), /background:\s*var\(--card\)/) // contained in a bubble, not loose text
  assert.doesNotMatch(rule('.reply-card'), /nowrap|max-height|text-overflow/) // never truncated
})

test('live turn: a reply being written never shows half done; "Writing…" shows until it lands whole (#19)', async () => {
  const { readFileSync } = await import('node:fs')
  const update = 'Checking the logs first.'
  const text = `${update}\n\nThe build failed because the cache`
  const steps = [{ tool: 'Bash', at: update.length }]
  // While it runs: the update shows, the half-written reply does not, and the line says it is writing.
  const running = liveTurn.liveView(text, steps, true)
  assert.deepEqual(running.notes.map((n: { text: string }) => n.text), [update])
  assert.equal(running.reply, '')
  assert.equal(running.writing, true)
  // Still on a step, nothing written since: no "Writing", the step's own line shows.
  assert.equal(liveTurn.liveView(update, steps, true).writing, false)
  // A page loaded mid-reply (or back after a hub restart) holds it back the same way.
  const V = view(true, [])
  ;(V.chat as any).live = { messageId: 'now', text, steps }
  liveTurn.settle(V)
  assert.equal(liveTurn.liveView(V.streaming.now, V.liveSteps.now, V.chat.busy).reply, '')
  // Nothing running any more: whatever it said shows.
  assert.equal(liveTurn.liveView(text, steps, false).reply, 'The build failed because the cache')
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  const paint = app.slice(app.indexOf('function paintLive('), app.indexOf('function liveSoon('))
  assert.match(paint, /liveTurn\.liveView\(A\.streaming\[id\], steps, A\.chat\.busy\)/)
  assert.doesNotMatch(paint, /liveTurn\.split\(/)
  assert.match(app, /writing \? 'Writing' :/)
})

test('live turn: the browser-complete directive never shows, even split across pieces at any point, and code keeps it (#27)', () => {
  const d = '::browser-complete{title="Stopped browser access attempt"}'
  const full = `${d}\nI'll check the available connection and use that route.`
  // Every way the stream could cut it: the text so far never shows any of the directive.
  for (let i = 1; i <= full.length; i++) {
    const so = liveTurn.split(full.slice(0, i), [])
    assert.ok(!so.now.includes('::'), JSON.stringify(full.slice(0, i)))
    assert.ok("I'll check the available connection and use that route.".startsWith(so.now), so.now)
  }
  // Pieces put together by where they go, as the page does.
  let have = ''
  for (const text of ['::brow', 'ser-complete{title="Stopp', 'ed browser access attempt"}\nI\'ll', ' check.']) {
    have = liveTurn.addPiece(have, text, have.length)
    assert.ok(!liveTurn.split(have, []).now.includes('::'))
  }
  assert.deepEqual(liveTurn.split(have, []), { notes: [], now: "I'll check." })
  // Before a step, as an update on the way: a directive-only update leaves no note.
  assert.deepEqual(liveTurn.split(`${d}\nLooking.`, [{ tool: 'Bash', text: 'x', at: d.length + 9 }]), { notes: [{ before: 0, text: 'Looking.' }], now: '' })
  assert.deepEqual(liveTurn.split(`${d}\n`, [{ tool: 'Bash', text: 'x', at: d.length + 1 }]), { notes: [], now: '' })
  const code = `Looks like:\n\n\`\`\`\n${d}\n\`\`\``
  assert.deepEqual(liveTurn.split(code, []), { notes: [], now: code })
  for (const kept of ['std::vector', '::note{x="y"}', `It writes ${d}`, 'Ratio 3:']) assert.deepEqual(liveTurn.split(kept, []), { notes: [], now: kept })
})

test('a long thread shows its latest messages, and widens to take in one asked for', () => {
  // 400 messages, 40 shown: from 360. A short thread shows all of it.
  assert.equal(liveTurn.windowStart(400, 40), 360)
  assert.equal(liveTurn.windowStart(12, 40), 0)
  // The running turn's slot (above his waiting messages) is never left out.
  assert.equal(liveTurn.windowStart(400, 40, 350), 350)
  assert.equal(liveTurn.windowStart(400, 40, 400), 360)
  // A message 100 from the end (a bell item, a monitor run): show 100; one already in view changes nothing.
  assert.equal(liveTurn.shownFor(400, 300, 40), 100)
  assert.equal(liveTurn.shownFor(400, 390, 40), 40)
  assert.equal(liveTurn.shownFor(400, -1, 40), 40)
})
