// A fleet event the Assistant handles with [silent] leaves nothing in its chat: no grey line, no time divider.
// The hub side runs on fakes; what the page draws is checked in a real headless browser on a real hub server
// (skipped where Playwright isn't installed, like page-restore.test.ts).
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AddressInfo } from 'node:net'
import { Conversations } from '../src/app/conversations.ts'
import { createHub } from '../src/adapters/http.ts'
import { oldSilentMarkers } from '../src/domain/silent-events.ts'
import type { Chat, Message } from '../src/domain/chat.ts'
import type { Steer, TurnRequest, TurnResult } from '../src/ports.ts'
const liveTurn = createRequire(import.meta.url)('../public/live-turn.js')

const EVENTS = {
  monitor: 'monitor-weekly-marketing-review reported: done: Weekly review written',
  owed: 'owed reminder: still owed after 2h+: shop-codes · done, not stopped',
  worker: 'shop-codes reported: done: Codes are in',
}
const LINES = { monitor: 'Monitor weekly marketing review · done', owed: 'Owed · reminder', worker: 'Shop codes · done' }
const KEY = 'k'.repeat(40)
let n = 0
const msg = (role: Message['role'], minutes: number, extra: Partial<Message> = {}): Message =>
  ({ id: `m${++n}`, at: new Date(Date.UTC(2026, 11, 1, 9, minutes)).toISOString(), role, source: 'fleet', text: `${role} ${n}`, ...extra })

function setup(messages: Message[] = [], extra: Partial<Chat> = {}) {
  const chats = new Map<string, Chat>()
  if (messages.length) {
    const at = messages[0]!.at
    chats.set('assistant', { id: 'assistant', kind: 'assistant', title: 'Assistant', model: 'claude:opus', effort: 'medium', mode: 'auto', claudeSession: null, createdAt: at, updatedAt: at, messages, ...extra })
  }
  const lines: string[] = []
  let lastWake = 0
  const turns: { req: TurnRequest; end: (text: string) => void }[] = []
  const notices = { since: () => [], append: async (x: any) => ({ ...x, seq: 1, at: 'now' }) }
  const fleetMode = { get: async () => 'app' as const, set: async () => {} }
  const claudeVersions = { get: () => ({}), set: async () => {} }
  const c = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (x) => { chats.set(x.id, structuredClone(x)) }, remove: async () => {} },
    notices, fleetMode, claudeVersions,
    engines: {
      claude: { run: (req) => new Promise<TurnResult>((done) => turns.push({ req, end: (text) => done({ text, sessionId: 's' }) })) },
      local: { run: async () => ({ text: '', sessionId: null }) },
    },
    fleet: { lines: async () => lines, cursor: async () => 0, lastWake: async () => lastWake, setLastWake: async (s) => { lastWake = s } },
    defaultChatModel: 'local:m',
  })
  const wait = async (ok: () => boolean) => { while (!ok()) await new Promise((r) => setTimeout(r, 5)) }
  return {
    c, turns, notices, fleetMode, claudeVersions,
    record: () => c.get('assistant').messages,
    shown: () => liveTurn.foldActivity(c.get('assistant').messages).map((m: Message) => m.text) as string[],
    idle: () => wait(() => !c.get('assistant').busy),
    /** News arrives; back once `turn` turns have started. */
    async news(text: string, turn: number) {
      lines.push(`${lines.length + 1} 2026-12-28T10:00:00Z ${text}`)
      await c.checkFleet()
      await wait(() => turns.length >= turn)
    },
  }
}

for (const [kind, text] of Object.entries(EVENTS) as [keyof typeof EVENTS, string][]) {
  test(`${kind} event answered [silent]: its line leaves the chat when the turn ends, and stays in the record`, async () => {
    const h = setup()
    const hidden: string[][] = []
    h.c.on('events_hidden', (e) => hidden.push(e.messageIds))
    await h.news(text, 1)
    assert.deepEqual(h.shown(), [LINES[kind]], 'shows while the turn runs, as before')
    h.turns[0]!.end('[silent]')
    await h.idle()
    assert.deepEqual(h.shown(), [])
    const [line] = h.record()
    assert.deepEqual([line!.text, line!.silent], [LINES[kind], true])
    assert.deepEqual(hidden, [[line!.id]])
  })

  test(`${kind} event answered with words, quiet or not: its line and the reply show`, async () => {
    for (const reply of ['Here is what came in.', '[quiet] Here is what came in.', '[silent] Here is what came in.']) {
      const h = setup()
      await h.news(text, 1)
      h.turns[0]!.end(reply)
      await h.idle()
      assert.deepEqual(h.shown(), [LINES[kind], 'Here is what came in.'])
    }
  })
}

test('news queued behind a turn: each line follows its own turn', async () => {
  const h = setup()
  await h.news(EVENTS.worker, 1)
  await h.news(EVENTS.monitor, 1)
  h.turns[0]!.end('Codes are in.')
  await h.news(EVENTS.owed, 2)
  h.turns[1]!.end('[silent]')
  while (h.turns.length < 3) await new Promise((r) => setTimeout(r, 5))
  assert.ok(!h.shown().includes(LINES.monitor))
  assert.ok(h.shown().includes(LINES.worker) && h.shown().includes(LINES.owed), 'an answered line and one still running stay')
  h.turns[2]!.end('[silent]')
  await h.idle()
  assert.deepEqual(h.shown().sort(), ['Codes are in.', LINES.worker].sort())
})

test('he writes into the turn: its line stays only when words of the turn landed above his message', async () => {
  for (const [said, stays] of [['Looking at the codes now.', true], ['', false]] as const) {
    const h = setup()
    await h.news(EVENTS.worker, 1)
    const steer: Steer = async () => true
    h.turns[0]!.req.onSteerable?.(steer)
    if (said) {
      h.turns[0]!.req.onEvent({ type: 'text', text: said })
      h.turns[0]!.req.onEvent({ type: 'step', step: { tool: 'Bash', text: 'ls' } })
    }
    await h.c.send('assistant', 'thanks')
    h.turns[0]!.req.onEvent({ type: 'text', text: '[silent]' })
    h.turns[0]!.end('[silent]')
    await h.idle()
    assert.equal(h.shown().includes(LINES.worker), stays)
    assert.ok(h.shown().includes('thanks'))
  }
})

test('old lines: hidden at start when nothing was said under them, kept when something may have been', async () => {
  const silentThenOther = msg('event', 0) // the next line's turn is the one that replied
  const answered = msg('event', 10)
  const batch = [msg('event', 30), msg('event', 30)]
  const midTurn = [msg('event', 50), msg('event', 55)] // the second came while the first one's turn ran: unclear, so both stay
  const workerReply = msg('event', 70)
  const failed = msg('event', 80)
  const beforeHis = msg('event', 90)
  const last = msg('event', 120)
  const system = msg('event', 121, { source: 'system' })
  const thread = [
    silentThenOther, answered, msg('assistant', 11), ...batch, msg('assistant', 31),
    ...midTurn, msg('assistant', 56, { steps: [{ tool: 'Bash', text: 'ls', since: msg('event', 51).at }] }),
    workerReply, msg('assistant', 70, { source: 'system', job: 'w1' }),
    failed, msg('error', 81), beforeHis, msg('user', 100, { source: 'chat' }), msg('assistant', 101, { source: 'chat' }), last, system,
  ]
  const want = [silentThenOther.id, beforeHis.id, last.id]
  assert.deepEqual(oldSilentMarkers(thread), want)
  const h = setup(thread)
  assert.deepEqual(h.record().filter((m) => m.silent).map((m) => m.id), want)
  assert.equal(h.record().length, thread.length)
  // A turn still to come may answer the last one: nothing is decided yet.
  const busy = setup(thread, { queuedTurns: [{ id: 'q', source: 'fleet', prompt: 'x' }] })
  assert.equal(busy.record().some((m) => m.silent), false)
})

// ---- on the page ----

const browser = await (async (): Promise<any> => {
  for (const base of [process.env.LIMEADE_PLAYWRIGHT, process.cwd(), homedir()]) {
    if (!base) continue
    try {
      const mod: any = await import(pathToFileURL(createRequire(join(base, 'noop.js')).resolve('playwright')).href)
      return await (mod.chromium ?? mod.default.chromium).launch()
    } catch {}
  }
  return null
})()
after(() => browser?.close())

test('the open page drops the line and its time divider when the turn ends [silent], with no reload', { skip: browser ? false : 'needs Playwright with Chromium' }, async () => {
  const h = setup([msg('user', 0, { source: 'chat', text: 'Morning' }), msg('assistant', 1, { source: 'chat', text: 'Good morning.' })])
  const hub = createHub({
    key: KEY, conversations: h.c, notices: h.notices, fleetMode: h.fleetMode, claudeVersions: h.claudeVersions,
    localModels: { groups: async () => [] }, toolbox: { url: 'http://127.0.0.1:9', key: 'x' }, oneShot: {} as any,
    workers: { list: async () => [], get: async () => null, stop: async () => {} }, version: 'test', log: () => {},
    webDir: fileURLToPath(new URL('../public', import.meta.url)),
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, serviceWorkers: 'block', extraHTTPHeaders: { authorization: `Bearer ${KEY}` } })
  try {
    const page = await ctx.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(`http://127.0.0.1:${(hub.address() as AddressInfo).port}/`)
    await page.getByText('Good morning.').waitFor()
    await page.waitForFunction('S.connected')
    let turn = 0
    const dividers = () => page.locator('.divider').count()
    for (const kind of Object.keys(EVENTS) as (keyof typeof EVENTS)[]) {
      await h.news(EVENTS[kind], ++turn)
      await page.getByText(LINES[kind], { exact: true }).waitFor()
      assert.equal(await dividers(), 2)
      h.turns[turn - 1]!.end('[silent]')
      await page.locator('.event-line').waitFor({ state: 'detached' })
      assert.equal(await dividers(), 1, `${kind}: only the divider over "Morning"`)
    }
    await h.news(EVENTS.monitor, ++turn)
    h.turns[turn - 1]!.end('The review is in.')
    await page.getByText('The review is in.').waitFor()
    assert.deepEqual(await page.locator('.event-line').allTextContents(), [LINES.monitor])
    assert.equal(await dividers(), 2)
  } finally {
    await ctx.close()
    hub.close()
    hub.closeAllConnections()
  }
})
