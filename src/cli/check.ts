// `limeade check`: proves a change to Limeade's web app in a real (headless) browser in seconds, with no
// browser code to write. Steps like `open worker`, `reload`, `back`, `expect url #/monitors`, `shot name`;
// PASS/FAIL per step, page errors, exit 1 on any failure. Read-only: the hub gets reads only (check-steps.ts).
// $LIMEADE_HUB (default http://127.0.0.1:8797); key in $LIMEADE_CONFIG/key. Needs Playwright with Chromium
// installed somewhere Node can find it (this folder, your home folder, or $LIMEADE_PLAYWRIGHT).

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { allowRequest, MIME, parseOptions, publicFile, stepText, UsageError, type Options, type PageName, type Step } from './check-steps.ts'

const env = process.env
const say = (line = '') => process.stdout.write(`${line}\n`)
const HERE = dirname(fileURLToPath(import.meta.url))

const USAGE = `limeade check: drive Limeade's web app in a headless browser and check what it shows (read-only)
  limeade check [options] <step> [<step>…]        each argument is one step
  limeade check [options] --steps steps.json      a JSON list of step strings (can be mixed with the above)
  limeade check map                               where things live in Limeade's front end (public/)
Steps:
  open <page> [text]     ${'assistant workers worker worker-chat monitors monitor playground test insights traces'}
                         experiments trace trace-timeline trace-checks trace-details settings models mcp skills agents
                         ([text] picks the row with that text: open worker "Refresh keeps")
  tap <text>|css=<sel>   tap a button, tab, row or link by its text
  reload                 reload, and check the same page (URL and open pages) comes back
  back | forward         the browser's Back / Forward
  goto <#hash|/path>     load that address fresh (e.g. goto #/monitors/monitor:gone)
  expect <text>          that text shows;   expect not <text>;   expect url <part>;   expect not url <part>
  shot <name>            a screenshot, <out>/<name>.png
  wait <ms>
Options:
  --phone (412x915, the default) | --desktop (1440x900)     --light | --dark (both: runs twice; default dark)
  --public <dir>   serve the web app from this checkout's public/ folder (a worktree) over the live hub's data
  --hub <url>      default $LIMEADE_HUB or http://127.0.0.1:8797      --out <dir>   screenshots (default a temp folder)
  --timeout <ms>   how long a step waits for what it needs (default 5000)      --no-debug   Debug mode off
Exit codes: 0 all passed, 1 a step failed or the page threw, 2 bad usage.`

// ---- Playwright, from wherever it's installed (Limeade doesn't ship it) ----

async function loadChromium(): Promise<any> {
  const bases = [env.LIMEADE_PLAYWRIGHT, process.cwd(), homedir(), join(HERE, '..', '..')].filter(Boolean) as string[]
  for (const base of bases) {
    try {
      const file = createRequire(join(base, 'noop.js')).resolve('playwright')
      const mod: any = await import(pathToFileURL(file).href)
      return mod.chromium ?? mod.default?.chromium
    } catch {}
  }
  throw new UsageError("Playwright isn't installed where limeade check can find it. Install it once: cd ~ && npm i playwright && npx playwright install chromium (or set LIMEADE_PLAYWRIGHT to the folder that has it).")
}

// ---- the page map: how to reach each page, and what says it's there ----

interface Run {
  page: any
  o: Options
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** What's on screen: the URL's hash, the lit drawer item and the titles of the pages stacked over it. */
function state(r: Run): Promise<{ hash: string; tab: string; pages: string[] }> {
  return r.page.evaluate(() => ({
    hash: location.hash,
    tab: (document.querySelector('#drawer [data-tab].on') as HTMLElement | null)?.dataset.tab || '',
    pages: [...document.querySelectorAll('#pages > .page')].map((p) => p.querySelector('.pagebar h1')?.textContent || '?'),
  }))
}

async function waitHash(r: Run, re: RegExp, what: string) {
  try {
    await r.page.waitForFunction((src: string) => new RegExp(src).test(location.hash), re.source, { timeout: r.o.timeout })
  } catch {
    throw new Error(`${what} didn't open (URL ${await r.page.evaluate(() => location.hash || '(no hash)')})`)
  }
}

/** Waits until the hash stops changing (a page opening, a Back), up to the timeout. */
async function settle(r: Run, quiet = 300) {
  let last = await r.page.evaluate(() => location.hash + '|' + document.querySelectorAll('#pages > .page').length)
  let since = Date.now()
  const end = Date.now() + r.o.timeout
  while (Date.now() < end) {
    await sleep(80)
    const now = await r.page.evaluate(() => location.hash + '|' + document.querySelectorAll('#pages > .page').length)
    if (now !== last) { last = now; since = Date.now() } else if (Date.now() - since >= quiet) return
  }
}

/** The app has run: its title is painted. */
const appReady = (r: Run) => r.page.waitForFunction(() => !!document.querySelector('#title')?.textContent, null, { timeout: r.o.timeout * 2 })

/** After a load: until the page stack the hash names is back (or the app gave up on it and moved on). */
async function restored(r: Run, hash: string) {
  const want = hash.startsWith('#/') ? hash.slice(2).split('/').filter(Boolean).length - 1 : 0
  const end = Date.now() + r.o.timeout
  let last = ''
  let since = Date.now()
  while (Date.now() < end) {
    const s = await r.page.evaluate(() => [location.hash, document.querySelectorAll('#pages > .page').length] as const)
    const key = s.join('|')
    if (key !== last) { last = key; since = Date.now() }
    // Back and still for a moment (a page that can't come back falls back to the Assistant a beat later).
    if (s[0] === hash && s[1] === want && Date.now() - since >= 500) break
    if (s[0] !== hash && Date.now() - since >= 1200) break
    await sleep(80)
  }
}

/** A drawer item: on a phone the menu opens first and the drawer closes after. Pages open over it close first. */
async function drawer(r: Run, sel: string, what: string) {
  if (await r.page.locator('#pages > .page').count()) {
    await r.page.evaluate(() => (window as any).closeAllPages?.())
    await r.page.waitForFunction(() => !document.querySelector('#pages > .page'), null, { timeout: r.o.timeout })
    await sleep(100)
  }
  const menu = r.page.locator('#menu')
  if (await menu.isVisible()) {
    await menu.click()
    await r.page.waitForSelector('#drawer-root:not([hidden])', { state: 'attached', timeout: r.o.timeout })
  }
  const item = r.page.locator(sel)
  if (!(await item.isVisible())) throw new Error(`${what} isn't in the drawer${sel === '#drawer-insights' ? ' (it shows only with Debug on: leave out --no-debug)' : ''}`)
  await item.click()
  if (await menu.isVisible()) await r.page.waitForSelector('#drawer-root[hidden]', { state: 'attached', timeout: r.o.timeout })
}

async function tab(r: Run, dataTab: string, view: string, title: string) {
  await drawer(r, `#drawer [data-tab=${dataTab}]`, title)
  await r.page.waitForSelector(`#view-${view}:not([hidden])`, { timeout: r.o.timeout })
}

/** A row in a list: the first one, or the first with this text. */
async function pickRow(r: Run, sel: string, text: string | undefined, what: string, skip?: RegExp) {
  try {
    await r.page.waitForSelector(sel, { timeout: r.o.timeout })
  } catch {
    throw new Error(`no ${what} to open (the list is empty)`)
  }
  let rows = r.page.locator(sel).filter({ visible: true })
  if (text) rows = rows.filter({ hasText: text })
  if (skip) rows = rows.filter({ hasNotText: skip })
  if (!(await rows.count())) throw new Error(`no ${what}${text ? ` with "${text}"` : ''} in the list`)
  await rows.first().click()
}

async function insightsTab(r: Run, id: 'traces' | 'experiments') {
  await openPage(r, 'insights')
  await r.page.locator(`.insights-page [data-ins-tab=${id}]`).last().click()
  await waitHash(r, new RegExp(`insights:${id}`), `Insights › ${id}`)
}

async function traceTab(r: Run, text: string | undefined, label: string) {
  await openPage(r, 'trace', text)
  try {
    await r.page.waitForSelector('.tr-jobtabs', { timeout: r.o.timeout })
  } catch {
    throw new Error("that trace isn't a worker job's, so it has no Timeline / Checks / Details tabs")
  }
  await r.page.locator('.tr-jobtabs button', { hasText: label }).click()
  await r.page.waitForSelector(`.tr-jobtabs button.on:text-is("${label}")`, { timeout: r.o.timeout })
}

/** How to reach each page from anywhere. Selectors live here and nowhere else. */
const MAP: Record<PageName, (r: Run, text?: string) => Promise<void>> = {
  assistant: (r) => tab(r, 'assistant', 'assistant', 'Assistant'),
  // The Assistant's top-bar workers icon: its sheet lists the running workers.
  async workers(r) {
    if (await r.page.locator('#running-list').isVisible()) return // already open
    await MAP.assistant(r)
    await r.page.locator('#workers-btn').click()
    await r.page.waitForSelector('#running-list', { timeout: r.o.timeout })
  },
  async worker(r, text) {
    await MAP.workers(r)
    await pickRow(r, '#running-list .worker-run', text, 'running worker')
    await waitHash(r, /\/worker:/, 'the worker')
  },
  // Tapping a worker opens its chat; this one also waits for the chat to be on screen.
  async 'worker-chat'(r, text) {
    await MAP.worker(r, text)
    const c = r.page.locator('#pages > .page.chat-page').last()
    try { await c.waitFor({ timeout: r.o.timeout }) } catch { throw new Error('this worker has no conversation to open') }
  },
  monitors: (r) => tab(r, 'monitors', 'monitors', 'Monitors'),
  async monitor(r, text) {
    await MAP.monitors(r)
    await pickRow(r, '#view-monitors .monitor-row', text, 'monitor')
    await waitHash(r, /\/monitor:/, 'the monitor')
  },
  playground: (r) => tab(r, 'playground', 'playground', 'Playground'),
  async test(r, text) {
    await MAP.playground(r)
    await pickRow(r, '.pg-list .row-item', text, 'Playground test')
    await waitHash(r, /^#\/playground:/, 'the test')
  },
  async insights(r) {
    await drawer(r, '#drawer-insights', 'Insights')
    await waitHash(r, /insights:/, 'Insights')
    await r.page.waitForSelector('.insights-page', { timeout: r.o.timeout })
  },
  traces: (r) => insightsTab(r, 'traces'),
  experiments: (r) => insightsTab(r, 'experiments'),
  async trace(r, text) {
    await MAP.traces(r)
    // With no text, a worker job's trace (it has the Timeline / Checks / Details tabs), not a turn's.
    await pickRow(r, '.insights-page .tr-row', text, 'trace', text ? undefined : /^(Assistant turn|Monitor run)/)
    await waitHash(r, /\/trace:/, 'the trace')
  },
  'trace-timeline': (r, text) => traceTab(r, text, 'Timeline'),
  'trace-checks': (r, text) => traceTab(r, text, 'Checks'),
  'trace-details': (r, text) => traceTab(r, text, 'Details'),
  async settings(r) {
    await drawer(r, '#drawer-settings', 'Settings')
    await waitHash(r, /\/settings$/, 'Settings')
  },
  async models(r) {
    await drawer(r, '#drawer-models', 'Local Models')
    await waitHash(r, /\/models$/, 'Local Models')
  },
  mcp: (r) => tab(r, 'mcp', 'toolbox', 'MCP'),
  skills: (r) => tab(r, 'skill', 'toolbox', 'Skills'),
  agents: (r) => tab(r, 'agent', 'toolbox', 'Agents'),
}

async function openPage(r: Run, page: PageName, text?: string) {
  await MAP[page](r, text)
}

// ---- the steps ----

/** Taps the control with this text: an exact match first, else one that contains it. */
async function tap(r: Run, text: string) {
  const controls = r.page.locator('button, a, [role=tab], [role=button], [role=switch], [role=menuitem], summary, label, .row-item, .tr-row').filter({ visible: true })
  const esc = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const end = Date.now() + r.o.timeout
  while (Date.now() < end) {
    for (const l of [controls.filter({ hasText: new RegExp(`^\\s*${esc}\\s*$`) }), r.page.getByRole('button', { name: text, exact: true }).filter({ visible: true }), controls.filter({ hasText: text }), r.page.getByText(text).filter({ visible: true })]) {
      if (await l.count()) return l.first().click()
    }
    await sleep(100)
  }
  throw new Error(`nothing to tap with "${text}"`)
}

/** Runs one step; returns a note for its line, throws with why it failed. */
async function step(r: Run, s: Step, shots: (name: string) => string): Promise<string> {
  const p = r.page
  switch (s.op) {
    case 'open':
      await openPage(r, s.page, s.text)
      await settle(r)
      return (await state(r)).hash || '(Assistant)'
    case 'tap':
      if (s.css) await p.locator(s.css).first().click({ timeout: r.o.timeout })
      else await tap(r, s.text!)
      await settle(r)
      return (await state(r)).hash
    case 'reload': {
      const before = await state(r)
      await p.reload({ waitUntil: 'domcontentloaded' })
      await appReady(r)
      await restored(r, before.hash)
      const after = await state(r)
      const same = after.hash === before.hash && after.tab === before.tab && after.pages.length === before.pages.length
      if (!same) throw new Error(`came back to ${after.hash || '(Assistant)'} [${after.pages.join(' › ')}], was ${before.hash || '(Assistant)'} [${before.pages.join(' › ')}]`)
      return `kept ${after.hash || '(Assistant)'}${after.pages.length ? ` [${after.pages.join(' › ')}]` : ''}`
    }
    case 'back':
    case 'forward': {
      await p.evaluate((dir: string) => new Promise<void>((done) => {
        addEventListener('popstate', () => setTimeout(done, 30), { once: true })
        setTimeout(done, 1500)
        if (dir === 'back') history.back()
        else history.forward()
      }), s.op)
      await settle(r)
      const st = await state(r)
      return `now ${st.hash || '(Assistant)'}${st.pages.length ? ` [${st.pages.join(' › ')}]` : ''}`
    }
    case 'goto': {
      const base = r.o.hub + '/'
      const to = s.to.startsWith('#') ? base + s.to : r.o.hub + (s.to.startsWith('/') ? s.to : `/${s.to}`)
      await p.goto('about:blank')
      await p.goto(to, { waitUntil: 'domcontentloaded' })
      await appReady(r)
      await restored(r, new URL(to).hash)
      const st = await state(r)
      return `now ${st.hash || '(Assistant)'}${st.pages.length ? ` [${st.pages.join(' › ')}]` : ''}`
    }
    case 'expect': {
      if (s.url !== undefined) {
        const has = (u: string) => p.waitForFunction((x: string) => location.href.includes(x), u, { timeout: s.not ? 400 : r.o.timeout }).then(() => true, () => false)
        const found = await has(s.url)
        const href = await p.evaluate(() => location.pathname + location.search + location.hash)
        if (found === !!s.not) throw new Error(`URL is ${href}`)
        return href
      }
      const l = p.getByText(s.text!).filter({ visible: true }).first()
      if (s.not) {
        await sleep(400)
        if (await l.count()) throw new Error('it shows')
        return ''
      }
      try { await l.waitFor({ state: 'visible', timeout: r.o.timeout }) } catch { throw new Error(`not on screen after ${r.o.timeout} ms`) }
      return ''
    }
    case 'playing': {
      // Read aloud: an <audio> on the page has started playing (headless Chromium plays to a silent output).
      const t0 = Date.now()
      try {
        await p.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0), undefined, { timeout: r.o.timeout })
      } catch { throw new Error(`no audio playing after ${r.o.timeout} ms`) }
      const a = await p.evaluate(() => { const x = [...document.querySelectorAll('audio')].find((a) => !a.paused)!; return { src: new URL(x.currentSrc).pathname, at: x.currentTime } })
      return `${a.src} playing (${a.at.toFixed(2)} s in) ${Date.now() - t0} ms after this step began`
    }
    case 'shot': {
      const f = shots(s.name)
      await p.screenshot({ path: f })
      return f
    }
    case 'wait':
      await sleep(s.ms)
      return ''
  }
}

// ---- a run: one browser per theme, the hub's reads only ----

const MOCK_TEST = 'limeade-check-test'

async function runTheme(browser: any, o: Options, theme: 'light' | 'dark', key: string, out: string): Promise<{ failed: number; seconds: number }> {
  const t0 = Date.now()
  const hubOrigin = new URL(o.hub).origin
  const ctx = await browser.newContext({
    viewport: o.phone ? { width: 412, height: 915 } : { width: 1440, height: 900 },
    deviceScaleFactor: o.phone ? 2 : 1, isMobile: false, hasTouch: o.phone, colorScheme: theme, serviceWorkers: 'block',
  })
  await ctx.addInitScript(({ theme, debug }: { theme: string; debug: boolean }) => {
    try {
      localStorage.setItem('theme', theme)
      if (debug) localStorage.setItem('limeade.debug', '1')
      else localStorage.removeItem('limeade.debug')
    } catch {}
  }, { theme, debug: o.debug })
  const auth: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {}
  const blocked = new Set<string>()
  await ctx.route((u: URL) => u.origin === hubOrigin, async (route: any) => {
    const req = route.request()
    const u = new URL(req.url())
    if (!allowRequest(req.method(), u.pathname)) {
      blocked.add(`${req.method()} ${u.pathname}`)
      return route.fulfill({ status: 403, json: { error: 'limeade check is read-only: nothing was changed' } })
    }
    // No Playground tests on this hub: one made up, in this browser only, so a test page can be checked.
    if (u.pathname === '/playground/tests') {
      const res = await route.fetch({ headers: { ...req.headers(), ...auth } })
      const body = await res.json().catch(() => null)
      if (!res.ok() || body?.tests?.length) return route.fulfill({ response: res, json: body ?? undefined })
      return route.fulfill({ json: { tests: [await mockTest(ctx, o.hub, auth, false)] } })
    }
    if (u.pathname === `/playground/tests/${MOCK_TEST}`) return route.fulfill({ json: await mockTest(ctx, o.hub, auth, true) })
    if (o.public && req.method() === 'GET') {
      const f = publicFile(o.public, u.pathname)
      if (f && existsSync(f)) return route.fulfill({ body: readFileSync(f), contentType: MIME[extname(f)] })
    }
    return route.continue({ headers: { ...req.headers(), ...auth } })
  })
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', (e: Error) => errors.push(String(e)))
  const r: Run = { page, o }
  const suffix = o.themes.length > 1 ? `-${theme}` : ''
  const shots = (name: string) => join(out, `${name}${suffix}.png`)

  if (o.themes.length > 1) say(`— ${theme}`)
  let failed = 0
  try {
    await page.goto(o.hub + '/', { waitUntil: 'domcontentloaded' })
    await appReady(r)
    await settle(r)
  } catch (err) {
    say(`FAIL load ${o.hub}: ${(err as Error).message.split('\n')[0]}`)
    await ctx.close()
    return { failed: 1, seconds: (Date.now() - t0) / 1000 }
  }
  for (let i = 0; i < o.steps.length; i++) {
    const s = o.steps[i]!
    const st = Date.now()
    const seenErrors = errors.length
    try {
      const note = await step(r, s, shots)
      const threw = errors.slice(seenErrors)
      if (threw.length) throw new Error(`the page threw: ${threw.join(' | ')}`)
      say(`PASS ${stepText(s)}${note ? `  ${note}` : ''}  (${((Date.now() - st) / 1000).toFixed(1)}s)`)
    } catch (err) {
      failed++
      const f = shots(`FAIL-${i + 1}`)
      await page.screenshot({ path: f }).catch(() => {})
      say(`FAIL ${stepText(s)}  ${(err as Error).message.split('\n')[0]}  (screenshot ${f})`)
      for (const rest of o.steps.slice(i + 1)) say(`SKIP ${stepText(rest)}`)
      break
    }
  }
  const late = errors.length && failed === 0 ? errors : []
  for (const e of late) say(`page error: ${e}`)
  failed += late.length
  if (blocked.size) say(`blocked (read-only): ${[...blocked].join(', ')}`)
  await ctx.close()
  return { failed, seconds: (Date.now() - t0) / 1000 }
}

/** A made-up Playground test in the hub's own defaults, for a hub that has none. */
async function mockTest(ctx: any, hub: string, auth: Record<string, string>, full: boolean) {
  const opts = await (await ctx.request.get(`${hub}/playground/options`, { headers: auth })).json().catch(() => ({}))
  const d = opts.defaults || {}
  const summary = { id: MOCK_TEST, title: 'Made-up test (limeade check)', agent: d.agent, engine: d.engine, model: d.model, effort: d.effort, updatedAt: Date.now(), preview: 'hello' }
  if (!full) return summary
  return { ...summary, running: false, messages: [{ id: 'm1', role: 'user', text: 'hello', at: Date.now() }], skills: [], mcps: [],
    context: { window: null, used: 0, percent: null, parts: { always: 0, mcps: 0, skills: 0, chat: 0, rest: 0 }, measured: false, pending: false, rows: [] } }
}

export async function main(args: string[]): Promise<number> {
  if (!args.length || args[0] === 'help' || args[0] === '--help') {
    say(USAGE)
    return args.length ? 0 : 2
  }
  if (args[0] === 'map') {
    say(readFileSync(join(HERE, '..', '..', 'defaults', 'skills', 'limeade-check', 'frontend-map.md'), 'utf8'))
    return 0
  }
  const o = parseOptions(args, env, (f) => readFileSync(f, 'utf8'))
  if (o.public && !existsSync(join(o.public, 'index.html'))) throw new UsageError(`${o.public} has no index.html (give the checkout's public/ folder)`)
  let key = ''
  try {
    key = readFileSync(join(env.LIMEADE_CONFIG || join(homedir(), '.config/limeade'), 'key'), 'utf8').trim()
  } catch {}
  try {
    await fetch(o.hub + '/', { signal: AbortSignal.timeout(3000) })
  } catch {
    say(`Limeade isn't answering at ${o.hub}.`)
    return 1
  }
  const chromium = await loadChromium()
  const out = o.out ?? join(tmpdir(), `limeade-check-${Date.now()}`)
  mkdirSync(out, { recursive: true })
  const t0 = Date.now()
  const browser = await chromium.launch()
  let failed = 0
  try {
    for (const theme of o.themes) {
      const res = await runTheme(browser, o, theme, key, out)
      failed += res.failed
      if (o.themes.length > 1) say(`  ${theme}: ${res.seconds.toFixed(1)}s`)
    }
  } finally {
    await browser.close()
  }
  say(`${failed ? `${failed} failed` : 'all passed'} in ${((Date.now() - t0) / 1000).toFixed(1)}s${o.public ? ` (web app from ${o.public})` : ''}; screenshots in ${out}`)
  return failed ? 1 : 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    process.stderr.write(`limeade check: ${err.message}\n`)
    process.exitCode = 2
  }
}
