// Drives Infinitary (github.com/infinitary-labs/infinitary-apps) headless for one eval run: boots its core
// (startCore, the way its own benchmark driver scripts/bench/attempt.ts does) on a fresh state folder, adds the
// work folder as a project, says each message to the first mate, plays a captain who's away (answers a card
// with its default choice, never signs in), and prints one JSON line with what it said, what it asked and its
// token use. Limeade's eval runner starts it (src/adapters/eval-rivals.ts); it isn't part of the hub.
//
//   node evals/rivals/infinitary.ts --infinitary <checkout> --state <new dir> --work <git repo>
//        --messages <json file> --deadline <epoch ms> [--pin anthropic-claude/<model>] [--quiet-secs 30]
//        [--gaps <json file: seconds before each message, busy-day tasks; message i is said that long after i-1>]
//
// Run it with HOME set to a throwaway home whose ~/.claude holds the sign-in to use, and nothing else of
// yours: Infinitary runs the installed `claude` on that home's login. Written against Infinitary 0.1.30.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: a } = parseArgs({
  options: {
    infinitary: { type: 'string' }, state: { type: 'string' }, work: { type: 'string' }, messages: { type: 'string' },
    deadline: { type: 'string' }, gaps: { type: 'string' }, pin: { type: 'string' }, 'quiet-secs': { type: 'string' }, 'list-models': { type: 'boolean' },
  },
})
const out = (o: unknown) => process.stdout.write(`\n@@RESULT ${JSON.stringify(o)}\n`)
const log = (line: string) => process.stderr.write(`[drive] ${line}\n`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const CLAUDE = 'anthropic-claude'
const ACCOUNT = 'acct_eval0001'

async function main() {
  const root = resolve(a.infinitary ?? '')
  const state = resolve(a.state ?? '')
  const work = resolve(a.work ?? '')
  if (!existsSync(join(root, 'src', 'core', 'index.ts'))) throw new Error('--infinitary is an Infinitary checkout with node_modules')
  const messages: string[] = a['list-models'] ? [] : JSON.parse(readFileSync(a.messages ?? '', 'utf8'))
  const deadline = Number(a.deadline ?? Date.now() + 10 * 60_000)
  const quietMs = Number(a['quiet-secs'] ?? 30) * 1000

  // One Claude account on the home's own login (no folder of its own: the "Terminal's" ~/.claude, which is
  // the throwaway home's). Written before boot, so nothing ever runs a sign-in.
  mkdirSync(join(state, 'accounts', CLAUDE, ACCOUNT), { recursive: true, mode: 0o700 })
  const now = Date.now()
  writeFileSync(join(state, 'accounts', 'registry.json'), JSON.stringify({
    version: 1,
    accounts: [{ id: ACCOUNT, providerId: CLAUDE, kind: 'subscription_oauth', label: 'Eval', enabled: true, createdAt: now, lastConnectedAt: now }],
    pins: {},
  }, null, 2), { mode: 0o600 })

  const { openModuleRunner } = await import(join(root, 'scripts', 'moduleRunner.ts'))
  const runner = await openModuleRunner()
  const imp = (p: string) => runner.import(join(root, p))
  const { startCore } = await imp('src/core/index.ts')
  const { absentKeychain } = await imp('src/core/host.ts')
  const { captainMove } = await imp('scripts/bench/policy.ts')
  const { forkChildProcess } = await imp('src/core/sql/forkChildProcess.ts')
  const { applyToolArm } = await imp('scripts/evals/toolArm.ts')
  const { bundleAxiProcess } = await imp('tests/helpers/axiProcessBundle.ts')
  applyToolArm('tools')
  const axiEntry = await bundleAxiProcess()

  const core = await startCore({
    axiProcess: forkChildProcess(axiEntry),
    app: { version: '0.0.0-eval', platform: process.platform, packaged: false, userDataDir: state, appDir: root, resourcesDir: join(root, 'resources') },
    openExternal: async () => {},
    notifications: { supported: () => false, focused: () => true, show: () => {} },
    presence: { getStartAtLogin: () => false, setStartAtLogin: () => {}, setShowInDock: () => {} },
    keychain: absentKeychain,
  })
  const models = core.services.availableModels().map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`)
  log(`models: ${models.join(', ')}`)
  if (a['list-models']) {
    out({ models })
    await core.dispose()
    await runner.close()
    return
  }

  const gaps: (number | null)[] | null = a.gaps ? JSON.parse(readFileSync(a.gaps, 'utf8')) : null
  const replies: string[] = []
  const replyAt: number[] = []
  const sentAt: number[] = []
  const asked: string[] = []
  let end = 'settled'
  let error: string | undefined
  try {
    if (!models.length) throw new Error('no model is available (is the home signed in to Claude?)')
    const setup = await core.services.repos.setup({ kind: 'adopt', path: work })
    // Lands finished work itself: the user gave the job and isn't there to click Merge.
    await core.dispatch('inf:repos:configure', [setup.repo.id, { delivery: 'local-only', autonomy: true }])
    const pin = a.pin ? [{ provider: a.pin.slice(0, a.pin.indexOf('/')), id: a.pin.slice(a.pin.indexOf('/') + 1) }] : []
    await core.dispatch('inf:settings:routing:set', [{ dynamicRouting: true, pins: pin }])
    // The same model for the first mate as for its crew.
    if (pin.length) await core.dispatch('inf:settings:firstmate-model:set', [pin[0]])

    // Wakes the first mate hasn't had yet (Infinitary's own benchmark waits on these too).
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(state, 'firstmate.db'), { readOnly: true })
    const inboxRows = () => Number((db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE escalated_at IS NULL').get() as any).n)
    const seenCards = new Map<string, string>()
    const answered = new Set<string>()
    for (const [i, text] of messages.entries()) {
      sentAt.push(Date.now())
      await core.dispatch('inf:converse', [text])
      // On a clock (busy-day): only until the next message is due, whatever is going on.
      const due = gaps && i + 1 < messages.length ? sentAt[i]! + (gaps[i + 1] ?? 0) * 1000 : null
      log(`said: ${text.slice(0, 80)}`)
      let quietSince: number | null = null
      let sig = ''
      let sigSince = Date.now()
      for (;;) {
        await sleep(1000)
        if (Date.now() > deadline) {
          end = 'capped'
          error = 'hit its time cap'
          break
        }
        for (const card of core.services.supervisor.cards.snapshot()) {
          if (card.status !== 'ready') continue
          const words = `${card.title}\n${card.body}`.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').trim()
          if (card.author !== 'host' && seenCards.get(card.id) !== words) {
            seenCards.set(card.id, words)
            replies.push(words)
            replyAt.push(Date.now())
          }
          const move = captainMove(card)
          const key = `${card.id}:${card.createdAt}`
          if (answered.has(key) || move.kind === 'none' || move.kind === 'host') continue
          answered.add(key)
          // A card waiting on the user is a question to them, whatever its button says.
          asked.push(card.title)
          const action = move.kind === 'ready' ? card.actions.find((x: any) => x.effect?.kind === 'merge') : card.actions.find((x: any) => x.id === move.actionId)
          log(`card "${card.title}" -> ${action?.label}`)
          if (action) await core.dispatch('inf:cards:act', [card.id, action.id, 'chrome']).catch((e: Error) => log(`act failed: ${e.message}`))
          quietSince = null
        }
        if (due !== null) {
          if (Date.now() >= due) break
          continue
        }
        const work = core.services.tasks.list().filter((t: any) => t.kind === 'work')
        const running = core.services.firstmate.isBusy() ||
          work.some((t: any) => t.activity === 'starting' || t.activity === 'running' || core.services.jobs.hasRunningJobs(t.id))
        // Work planned but not started yet, or a wake the first mate hasn't had, is still to come; but if
        // nothing about the tasks has changed for 5 minutes, it isn't coming.
        const now = core.services.tasks.list().map((t: any) => `${t.key}:${t.status}:${t.activity}`).join(',')
        if (now !== sig) {
          sig = now
          sigSince = Date.now()
        }
        const pending = (work.some((t: any) => t.status === 'open') || inboxRows() > 0) && Date.now() - sigSince < 300_000
        if (running || pending) {
          quietSince = null
          continue
        }
        quietSince ??= Date.now()
        if (Date.now() - quietSince >= quietMs) break
      }
      if (end !== 'settled') break
    }
    // The first mate's reply lines, oldest first, ahead of its cards' words.
    const page = await core.dispatch('inf:conversation:thread', [{ limit: 100 }])
    const rounds = (page.rounds ?? []).slice().reverse().filter((r: any) => r.reply?.text)
    replies.unshift(...rounds.map((r: any) => r.reply.text))
    const when = (r: any) => {
      const v = r.reply.at ?? r.at
      return typeof v === 'number' ? v : Date.parse(v ?? '') || 0
    }
    replyAt.unshift(...rounds.map(when))
    if (rounds[0]) log(`round at: ${JSON.stringify(rounds[0].at)}`)
    // For the record: where the work and the cards stood at the end.
    for (const t of core.services.tasks.list()) log(`task ${t.key} ${t.kind} ${t.status} ${t.activity ?? ''} ${t.closedReason ?? ''}`)
    for (const c of core.services.supervisor.cards.snapshot()) log(`card "${c.title}" ${c.status} by ${c.author}${c.awaiting ? ' awaiting' : ''} [${c.actions.map((x: any) => x.label).join(', ')}]`)
  } catch (err) {
    end = 'error'
    error = (err as Error).message
  }

  await core.dispose()
  // Usage, read after the core stops so every turn's has landed.
  let totals = { tokensIn: 0, tokensOut: 0, llmCalls: 0 }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(state, 'firstmate.db'), { readOnly: true })
    const u = db.prepare('SELECT COUNT(*) n, SUM(input) i, SUM(output) o, SUM(cache_read) cr, SUM(cache_write) cw FROM v_usage_v1').get() as any
    totals = { tokensIn: (u.i ?? 0) + (u.cr ?? 0) + (u.cw ?? 0), tokensOut: u.o ?? 0, llmCalls: u.n ?? 0 }
    db.close()
  } catch (err) {
    log(`no usage: ${(err as Error).message}`)
  }
  await runner.close().catch(() => {})
  out({ replies, asked, end, ...(error ? { error } : {}), totals, models, ...(gaps ? { sentAt, replyAt } : {}) })
}

main().then(() => process.exit(0), (err) => {
  out({ replies: [], asked: [], end: 'error', error: (err as Error).message, totals: { tokensIn: 0, tokensOut: 0, llmCalls: 0 } })
  process.exit(1)
})
