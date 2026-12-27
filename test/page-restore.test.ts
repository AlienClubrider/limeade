// Coming back to the page that was open (a reload, the installed app opening), Forward, and a tapped
// notification, in a real headless browser: history and slow answers can't be faked well enough without one.
// A small server here serves public/ with made-up data. Skipped where Playwright isn't installed (see
// `limeade check`). LIMEADE_TEST_HUB=<url> LIMEADE_TEST_KEY=<key> runs it on a throwaway hub instead, one that
// has a chat, a monitor, a Playground test and an experiment; LIMEADE_TEST_PUBLIC serves another public/.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isWebFile, sendWebFile } from '../src/adapters/web-files.ts'
import { payloadFor } from '../src/domain/push.ts'

async function findChromium(): Promise<any> {
  for (const base of [process.env.LIMEADE_PLAYWRIGHT, process.cwd(), homedir()]) {
    if (!base) continue
    try {
      const mod: any = await import(pathToFileURL(createRequire(join(base, 'noop.js')).resolve('playwright')).href)
      return await (mod.chromium ?? mod.default.chromium).launch()
    } catch {}
  }
  return null
}

const browser = await findChromium()
const skip = browser ? false : 'needs Playwright with Chromium'
const PUBLIC = process.env.LIMEADE_TEST_PUBLIC || fileURLToPath(new URL('../public', import.meta.url))
const headers: Record<string, string> = process.env.LIMEADE_TEST_KEY ? { authorization: `Bearer ${process.env.LIMEADE_TEST_KEY}` } : {}

// ---- the made-up hub ----

const AT = '2026-01-02T03:04:05.000Z'
const where = { machine: 'homelab', folder: '~/dev' }
const chat = (id: string) => ({ id, kind: id === 'assistant' ? 'assistant' : 'chat', title: `Chat ${id}`, model: 'claude:opus', effort: 'medium', mode: 'auto', where, updatedAt: AT, busy: false, messages: [] })
const monitor = { id: 'm1', name: 'Made-up monitor', description: '', agent: null, instructions: 'x', cwd: '/', trigger: { kind: 'schedule', text: 'Daily at 03:00', spec: { at: '03:00', days: [0] } }, enabled: false, nextRunAt: null, lastRun: null, runs: [] }
const pgTest = { id: 't1', title: 'Made-up test', agent: 'designer', engine: 'claude', model: 'claude:opus', effort: 'high', updatedAt: AT, preview: '' }
const context = { window: null, used: 0, percent: null, parts: { always: 0, mcps: 0, skills: 0, chat: 0, rest: 0 }, measured: false, pending: false, rows: [] }
const experiment = {
  id: 'x1', title: 'Made-up experiment', asked: null, setups: [], runs: [], runsPer: 1, judge: false, judgeModel: null, created: 1, ended: 2, status: 'done', verdict: null, verdictError: null, applied: [],
  from: { traceId: 'job:w1', title: 'Job', folder: '/', role: null, engine: 'claude', model: 'claude:opus', start: 1, durationMs: 1, llmCalls: 1, tokensOut: 1, startCommit: null, commitGuess: false, ref: null, effort: 'medium' },
}
const DATA: Record<string, unknown> = {
  '/chats': { chats: [chat('c1')] }, '/chats/assistant': chat('assistant'), '/chats/c1': chat('c1'),
  '/monitors': [monitor], '/monitors/m1': monitor, '/workers': { workers: [] }, '/inbox': { items: [] }, '/models': { groups: [] }, '/roles': { roles: [] },
  '/playground/options': { agents: [], engines: [], skills: [], mcps: [], defaults: { agent: 'designer', engine: 'claude', model: 'claude:opus', effort: 'high' } },
  '/playground/tests': { tests: [pgTest] }, '/playground/tests/t1': { ...pgTest, running: false, messages: [], skills: [], mcps: [], context },
  '/insights/experiments': { experiments: [experiment] }, '/insights/experiments/x1': { experiment, rows: [], scored: false },
}

let server: Server | null = null
let hub = process.env.LIMEADE_TEST_HUB || ''
let ids = { chat: '', monitor: '', test: '', experiment: '' }

before(async () => {
  if (skip) return
  if (!hub) {
    server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname)
      if (isWebFile(path)) return void sendWebFile(res, PUBLIC, path)
      const body = DATA[path]
      res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body ?? { error: 'Not found' }))
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    hub = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }
  const get = async (path: string): Promise<any> => (await fetch(hub + path, { headers })).json()
  ids = {
    chat: (await get('/chats')).chats[0].id, monitor: (await get('/monitors'))[0].id,
    test: (await get('/playground/tests')).tests[0].id, experiment: (await get('/insights/experiments')).experiments[0].id,
  }
})
after(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
})

// ---- driving the page ----

/** `faults`: set up before the page loads. */
interface Opts { wide?: boolean; installed?: boolean; saved?: string; faults?: (p: any) => Promise<unknown> }

async function visit(path: string, use: (p: any) => Promise<void>, { wide = false, installed = false, saved, faults }: Opts = {}) {
  const ctx = await browser.newContext({ viewport: wide ? { width: 1440, height: 900 } : { width: 412, height: 915 }, hasTouch: !wide, serviceWorkers: 'block', extraHTTPHeaders: headers })
  try {
    await ctx.addInitScript(({ installed, saved }: Opts) => {
      localStorage.setItem('limeade.debug', '1')
      if (saved && !sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('limeade.route', saved) }
      const real = window.matchMedia.bind(window)
      // Headless Chromium can't run as an installed app; this is the one thing the page asks about it.
      if (installed) window.matchMedia = (q: string) => (q.includes('standalone') ? { matches: true, addEventListener() {} } as unknown as MediaQueryList : real(q))
    }, { installed, saved })
    const page = await ctx.newPage()
    page.setDefaultTimeout(5000)
    await faults?.(page)
    await page.goto(hub + path, { waitUntil: 'load' })
    await use(page)
  } finally { await ctx.close() }
}

interface Shown { tab: string; pages: string[]; hash: string }
/** What's on screen: the sidebar page, the kinds of the pages over it (from app.js's own stack), and the URL. */
const shown = (p: any): Promise<Shown> => p.evaluate(`({ tab: S.tab, pages: pageStack.map((x) => (x.route || ['?'])[0]), hash: location.hash })`)

/** Waits until the screen shows this and is still showing it a moment later. */
async function shows(p: any, tab: string, pages: string[], note: string, steady = 400) {
  const want = JSON.stringify([tab, pages])
  const end = Date.now() + 5000
  let now = await shown(p)
  let since = 0
  while (Date.now() < end) {
    now = await shown(p)
    if (JSON.stringify([now.tab, now.pages]) !== want) since = 0
    else if (!since) since = Date.now()
    else if (Date.now() - since >= steady) return now
    await p.waitForTimeout(40)
  }
  assert.fail(`${note}: wanted ${want}, shows ${JSON.stringify(now)}`)
}

const saved = (p: any): Promise<string> => p.evaluate(`localStorage.getItem('limeade.route')`)
const step = async (p: any, way: 'back' | 'forward') => { await p.evaluate(`history.${way}()`); await p.waitForTimeout(150) }
const tapSide = (p: any, tab: string) => p.click(`#drawer [data-tab=${tab}]`)

/** Holds the hub's answers to a path until let go. `asked` resolves when the page has asked for it. */
async function hold(p: any, path: string, answer?: { status: number }) {
  let letGo = () => {}
  const gate = new Promise<void>((r) => { letGo = r })
  let saw = () => {}
  const asked = new Promise<void>((r, no) => { saw = r; setTimeout(() => no(new Error(`the page never asked for ${path}`)), 5000).unref() })
  asked.catch(() => {})
  await p.route((u: URL) => u.pathname === path, async (route: any) => {
    saw()
    await gate
    await (answer ? route.fulfill({ status: answer.status, json: { error: 'x' } }) : route.continue()).catch(() => {})
  })
  return { asked, letGo }
}

// ---- 1: a tapped Assistant notification ----

test('a reply notification from the Assistant opens the Assistant in the installed app, not the last page', { skip }, async () => {
  const { url } = payloadFor({ kind: 'reply', title: 'Assistant', body: 'Done', chatId: 'assistant', seq: 1, at: AT })
  await visit(url, async (p) => {
    await shows(p, 'assistant', [], 'after the tap')
    assert.equal(await p.evaluate('location.search'), '', 'a reload comes back to what is on screen')
  }, { installed: true, saved: '#/monitors/settings' })
  // Opened from its icon, it still goes back to the last page.
  await visit('/', async (p) => { await shows(p, 'monitors', ['settings'], 'from the icon') }, { installed: true, saved: '#/monitors/settings' })
})

// ---- 2: a brief error, or a second reload, while the page is coming back ----

for (const [what, fail] of [['a network error', (r: any) => r.abort()], ['a hub error', (r: any) => r.fulfill({ status: 502, body: 'bad gateway' })]] as const) {
  test(`${what} while the open page comes back doesn't lose it`, { skip }, async () => {
    await visit(`/#/chat/chat:${ids.chat}/settings`, async (p) => {
      await shows(p, 'chat', ['chat', 'settings'], 'opened')
      let failing = true
      await p.route((u: URL) => u.pathname === `/chats/${ids.chat}`, (r: any) => (failing ? fail(r) : r.continue()))
      await p.reload({ waitUntil: 'load' })
      await p.waitForTimeout(300)
      assert.equal((await shown(p)).hash, `#/chat/chat:${ids.chat}/settings`, 'the URL keeps the page meanwhile')
      assert.equal(await saved(p), `#/chat/chat:${ids.chat}/settings`, 'so does the installed app')
      failing = false
      const now = await shows(p, 'chat', ['chat', 'settings'], 'once the hub answers')
      assert.equal(now.hash, `#/chat/chat:${ids.chat}/settings`)
      await step(p, 'back')
      await shows(p, 'chat', ['chat'], 'Back closes only the top page')
      assert.equal((await shown(p)).hash, `#/chat/chat:${ids.chat}`)
    })
  })
}

test("a brief error doesn't lose an open Playground test", { skip }, async () => {
  let failing = true
  await visit(`/#/playground:${ids.test}`, async (p) => {
    await p.waitForTimeout(300)
    failing = false
    const now = await shows(p, 'playground', [], 'after the reload', 1500)
    assert.equal(now.hash, `#/playground:${ids.test}`)
    assert.equal(await p.evaluate('playgroundTestShown()'), ids.test)
  }, { faults: (p) => p.route((u: URL) => u.pathname === `/playground/tests/${ids.test}`, (r: any) => (failing ? r.abort() : r.continue())) })
})

test('a second reload while the page is still coming back keeps it', { skip }, async () => {
  await visit(`/#/chat/chat:${ids.chat}`, async (p) => {
    await shows(p, 'chat', ['chat'], 'opened')
    const slow = await hold(p, `/chats/${ids.chat}`)
    await p.reload({ waitUntil: 'load' })
    await slow.asked
    assert.equal(await saved(p), `#/chat/chat:${ids.chat}`)
    await p.unrouteAll({ behavior: 'ignoreErrors' })
    await p.reload({ waitUntil: 'load' })
    slow.letGo()
    await shows(p, 'chat', ['chat'], 'after the second reload')
  })
})

test('a page that really is gone still falls back to the Assistant', { skip }, async () => {
  await visit('/#/monitors/monitor:deleted', async (p) => {
    const now = await shows(p, 'assistant', [], 'deleted monitor')
    assert.equal(now.hash, '')
    assert.equal(await saved(p), '')
  })
})

// ---- 3: he goes somewhere else while the page is coming back ----

test('a slow page that comes back late stays closed when he went somewhere else', { skip }, async () => {
  let slow: any
  await visit(`/#/assistant/chat:${ids.chat}`, async (p) => {
    await slow.asked
    await tapSide(p, 'monitors')
    slow.letGo()
    const now = await shows(p, 'monitors', [], 'on Monitors', 800)
    assert.equal(now.hash, '#/monitors')
    assert.equal(await saved(p), '#/monitors')
  }, { wide: true, faults: async (p) => { slow = await hold(p, `/chats/${ids.chat}`) } })
})

test('a slow page that turns out to be gone leaves what he opened meanwhile', { skip }, async () => {
  let slow: any
  await visit('/#/monitors/monitor:deleted', async (p) => {
    await slow.asked
    await p.click('#menu')
    await p.click('#drawer-settings')
    slow.letGo()
    await shows(p, 'monitors', ['settings'], 'Settings stays', 800)
    await step(p, 'back')
    await shows(p, 'monitors', [], 'Back closes Settings')
  }, { faults: async (p) => { slow = await hold(p, '/monitors/deleted', { status: 404 }) } })
})

test('Back before a slow Forward has loaded leaves the page he is on', { skip }, async () => {
  await visit('/#/chat/settings', async (p) => {
    await shows(p, 'chat', ['settings'], 'opened')
    await p.evaluate(`openChat(${JSON.stringify(ids.chat)})`)
    await shows(p, 'chat', ['settings', 'chat'], 'a chat over Settings')
    await step(p, 'back')
    await shows(p, 'chat', ['settings'], 'back on Settings')
    const slow = await hold(p, `/chats/${ids.chat}`)
    await step(p, 'forward')
    await slow.asked
    await step(p, 'back')
    slow.letGo()
    await shows(p, 'chat', ['settings'], 'still on Settings', 800)
  })
})

// ---- 4: Forward ----

test('Forward goes back to the sidebar page its page was open over', { skip }, async () => {
  await visit('/', async (p) => {
    await p.click('#drawer-settings')
    await shows(p, 'assistant', ['settings'], 'Settings over the Assistant')
    await step(p, 'back')
    await tapSide(p, 'monitors')
    await shows(p, 'monitors', [], 'on Monitors')
    await step(p, 'forward')
    const now = await shows(p, 'assistant', ['settings'], 'Forward')
    assert.equal(now.hash, '#/assistant/settings')
    await step(p, 'back')
    await shows(p, 'assistant', [], 'Back closes it')
  }, { wide: true })
})

test('Forward brings a Playground test back, and Back leaves it again', { skip }, async () => {
  await visit('/#/playground', async (p) => {
    const open = () => p.evaluate('playgroundTestShown()')
    await p.click('.pg-list .row-item')
    await p.waitForFunction('playgroundTestShown()')
    await step(p, 'back')
    assert.equal(await open(), null, 'Back returns to the list')
    const steps = await p.evaluate('history.length')
    await step(p, 'forward')
    await p.waitForTimeout(400)
    assert.equal(await open(), ids.test, 'Forward opens the test again')
    assert.equal((await shown(p)).hash, `#/playground:${ids.test}`)
    assert.equal(await p.evaluate('history.length'), steps, 'on the entry it had')
    // A page over the test, too.
    await p.evaluate('openSettings()')
    await step(p, 'back')
    await step(p, 'forward')
    await shows(p, 'playground', ['settings'], 'Forward from the test')
    assert.equal(await open(), ids.test)
    await step(p, 'back')
    await step(p, 'back')
    assert.equal(await open(), null)
    assert.equal((await shown(p)).hash, '#/playground')
  })
})

test('Back while a reload is still bringing its page back, then Forward, brings it back', { skip }, async () => {
  await visit('/#/playground', async (p) => {
    await p.click('.pg-list .row-item')
    await p.waitForFunction('playgroundTestShown()')
    const slow = await hold(p, `/playground/tests/${ids.test}`)
    await p.reload({ waitUntil: 'load' })
    await slow.asked
    await step(p, 'back')
    slow.letGo()
    await shows(p, 'playground', [], 'the list')
    assert.equal(await p.evaluate('playgroundTestShown()'), null)
    await step(p, 'forward')
    await p.waitForFunction('playgroundTestShown()')
    await step(p, 'back')
    assert.equal(await p.evaluate('playgroundTestShown()'), null)
    assert.equal((await shown(p)).hash, '#/playground')
  })
  await visit('/', async (p) => {
    await p.evaluate(`openChat(${JSON.stringify(ids.chat)})`)
    const slow = await hold(p, `/chats/${ids.chat}`)
    await p.reload({ waitUntil: 'load' })
    await slow.asked
    await step(p, 'back')
    slow.letGo()
    await shows(p, 'assistant', [], 'the Assistant')
    await step(p, 'forward')
    await shows(p, 'assistant', ['chat'], 'the chat again')
    await step(p, 'back')
    await shows(p, 'assistant', [], 'Back closes it')
  })
})

// ---- 5: wide windows, Settings opened from an experiment ----

for (const [how, leave, tab] of [
  ['by the sidebar', (p: any) => tapSide(p, 'monitors'), 'monitors'],
  ['by its back button', (p: any) => p.click('.settings-page .back'), 'assistant'],
] as const) {
  test(`wide: leaving Settings ${how} doesn't reopen the Insights pages it replaced`, { skip }, async () => {
    await visit('/', async (p) => {
      await p.click('#drawer-insights')
      await p.click('[data-ins-tab=experiments]')
      await p.evaluate(`insightsExperiments.openExperiment(${JSON.stringify(ids.experiment)})`)
      await shows(p, 'assistant', ['insights', 'experiment'], 'the experiment')
      await p.evaluate('openSettings()') // the failed run's "Open Settings"
      const now = await shows(p, 'assistant', ['settings'], 'Settings')
      assert.equal(now.hash, '#/assistant/settings')
      await leave(p)
      await shows(p, tab, [], 'after leaving', 800)
    }, { wide: true })
  })
}

// ---- 6: a job without a trace ----

test('a reload on "No trace for this yet" stays there', { skip }, async () => {
  await visit('/', async (p) => {
    await p.evaluate(`insightsTraces.openTrace('job:none')`)
    await p.getByText('No trace for this yet').waitFor()
    await p.reload({ waitUntil: 'load' })
    const now = await shows(p, 'assistant', ['trace'], 'after the reload', 800)
    assert.match(now.hash, /^#\/assistant\/trace:job%3Anone/)
    await p.getByText('No trace for this yet').waitFor()
  })
})
