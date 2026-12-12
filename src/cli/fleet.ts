// `fleet`: the Assistant's and its workers' command for worker records, bundled with Limeade (built-in
// workers). Same files and wording as the fleet scripts some servers have, in $FLEET_HOME:
//   status/<name>.status  one line per report: "<UTC time> <state>: <text>"
//   backlog.tsv           jobs: id state session title note updated
//   events.log            what the hub noticed: "<seq> <UTC time> <name> <kind>: <text>"
//   cursor                the last event the Assistant handled
//   delivered-seq         the last event the hub handed the Assistant in a turn (a bare `ack` stops there)
//   notes.md              short notes for the next Assistant
// Starting, answering and stopping workers goes through the hub ($LIMEADE_HUB, key in $LIMEADE_CONFIG/key).

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { parseEventLine } from '../domain/fleet.ts'
import { ScriptSessions } from '../adapters/script-sessions.ts'

/** Under Claude Code's 2-minute default for a shell command, so a plain `fleet wait` is never cut off. */
const WAIT_SECS = 100

const USAGE = `fleet: workers and their records
  Workers:    fleet status <working|paused|needs-decision|blocked|done|failed> "<one line>"
  Assistant:  fleet start <role|-> "<Title>" <folder> <brief-file> [--runtime <id>] [--model <id>]
                [--picked-by <who>] [--escalates <worker>]   (no runtime/model: the role's first combo)
              fleet list | show <name> | send <name> "<text>" | restart <name> ["<text>"] | stop <name>
              fleet digest | events [--all] | ack [seq] | owed
              fleet task add "<title>" [state] [session] [note] | task set <id> state=… note=… | task list
  A worker that starts workers gets their news itself (not the Assistant):
              fleet wait <name> [--timeout <secs>]   (blocks until <name> reports; default ${WAIT_SECS} s, then run it again)
  Moving:     fleet import-scripts [--dry-run] [--only <name>] [--wait <secs>]   (fleet scripts' sessions -> workers)
              fleet export-scripts [--dry-run] [--force]   (workers -> agent-sessions.tsv, to go back)`

const STATES = ['working', 'paused', 'needs-decision', 'blocked', 'done', 'failed']
const env = process.env
const F = env.FLEET_HOME || join(homedir(), '.local/state/limeade/fleet')
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z')
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
const rows = (p: string) => read(p).split('\n').filter(Boolean)
const BACKLOG = join(F, 'backlog.tsv')

function fail(msg: string, code = 2): never {
  process.stderr.write(`${msg}\n`)
  process.exit(code)
}

function writeRows(p: string, lines: string[]) {
  writeFileSync(`${p}.tmp`, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 })
  renameSync(`${p}.tmp`, p)
}

/** "5m", "3h", "2d" ago. */
function age(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  return s < 3600 ? `${Math.floor(s / 60)}m` : s < 172800 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}

/** Like hub(), but a refusal comes back as { error } instead of ending the command. */
async function hubTry(method: string, path: string, body?: unknown): Promise<any> {
  const base = env.LIMEADE_HUB || 'http://127.0.0.1:8797'
  try {
    const key = readFileSync(join(env.LIMEADE_CONFIG || join(homedir(), '.config/limeade'), 'key'), 'utf8').trim()
    const r = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }), signal: AbortSignal.timeout(60_000) })
    const out: any = await r.json().catch(() => ({}))
    return r.ok ? out : { error: out?.error ?? `Limeade said ${r.status}` }
  } catch (err) {
    return { error: `Limeade isn't answering at ${base} (${(err as Error).message})` }
  }
}

async function hub(method: string, path: string, body?: unknown): Promise<any> {
  const base = env.LIMEADE_HUB || 'http://127.0.0.1:8797'
  const keyFile = join(env.LIMEADE_CONFIG || join(homedir(), '.config/limeade'), 'key')
  let key = ''
  try {
    key = readFileSync(keyFile, 'utf8').trim()
  } catch {
    fail(`can't read Limeade's key (${keyFile})`, 1)
  }
  let r: Response
  try {
    r = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (err) {
    fail(`Limeade isn't answering at ${base} (${(err as Error).message})`, 1)
  }
  const out: any = await r.json().catch(() => ({}))
  if (!r.ok) fail(out?.error ?? `Limeade said ${r.status}`, 1)
  return out
}

function unread(all = false): string[] {
  const cursor = all ? 0 : Number.parseInt(read(join(F, 'cursor')).trim(), 10) || 0
  return rows(join(F, 'events.log')).filter((l) => (parseEventLine(l)?.seq ?? 0) > cursor)
}

async function main(argv: string[]) {
  mkdirSync(join(F, 'status'), { recursive: true, mode: 0o700 })
  const [cmd = 'help', ...a] = argv
  switch (cmd) {
    case 'status': {
      const [st = '', ...words] = a
      const text = words.join(' ').replace(/\s+/g, ' ').trim()
      if (!STATES.includes(st)) fail(`state must be one of: ${STATES.join(' ')}`)
      if (!text) fail('usage: fleet status <state> "<one line>"')
      const slug = env.FLEET_SLUG
      if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return console.log('not a fleet session (no FLEET_SLUG); nothing recorded')
      appendFileSync(join(F, 'status', `${slug}.status`), `${now()} ${st}: ${text}\n`, { mode: 0o600 })
      return console.log(`recorded for ${slug}`)
    }
    case 'task': {
      const [sub = 'list', ...t] = a
      const lines = rows(BACKLOG)
      if (sub === 'add') {
        const [title, st = 'queued', sess = '-', note = '-'] = t
        if (!title) fail('usage: fleet task add "<title>" [state] [session] [note]')
        const id = Math.max(0, ...lines.map((l) => Number(l.split('\t')[0]) || 0)) + 1
        const clean = (v: string) => v.replace(/[\t\n]/g, ' ')
        appendFileSync(BACKLOG, `${[id, st, sess, title, note].map((v) => clean(String(v))).join('\t')}\t${now()}\n`, { mode: 0o600 })
        return console.log(`task ${id} added`)
      }
      if (sub === 'set') {
        const [id, ...kvs] = t
        const col: Record<string, number> = { state: 1, session: 2, title: 3, note: 4 }
        let next = lines.map((l) => l.split('\t'))
        for (const kv of kvs) {
          const k = kv.slice(0, kv.indexOf('='))
          const v = kv.slice(kv.indexOf('=') + 1).replace(/[\t\n]/g, ' ')
          if (!(k in col)) fail(`unknown field ${k}`)
          next = next.map((f) => (f[0] === id ? Object.assign([...f], { [col[k]!]: v, 5: now() }) : f))
        }
        // Keep only the 20 newest done jobs.
        const done = next.filter((f) => f[1] === 'done').sort((x, y) => String(x[5]).localeCompare(String(y[5]))).slice(-20)
        const kept = [...next.filter((f) => f[1] !== 'done'), ...done].sort((x, y) => Number(x[0]) - Number(y[0]))
        writeRows(BACKLOG, kept.map((f) => f.join('\t')))
        return console.log(`task ${id} updated`)
      }
      if (sub === 'list') {
        for (const l of lines) {
          const f = l.split('\t')
          console.log(`#${f[0]} ${(f[1] ?? '').padEnd(7)} ${f[3]} | session: ${f[2]} | ${f[4]} | ${f[5]}`)
        }
        return
      }
      return fail('fleet task add|set|list')
    }
    case 'events':
      return unread(a[0] === '--all').forEach((l) => console.log(l))
    case 'ack': {
      // Bare: only through what a turn has been handed, never past it (events that came in meanwhile stay
      // unread). A hub that never handed one over (no delivered-seq yet) acks the newest, as before.
      const newest = parseEventLine(rows(join(F, 'events.log')).at(-1) ?? '')?.seq ?? 0
      const delivered = existsSync(join(F, 'delivered-seq')) ? Number.parseInt(read(join(F, 'delivered-seq')).trim(), 10) || 0 : newest
      const cursor = Number.parseInt(read(join(F, 'cursor')).trim(), 10) || 0
      const s = a[0] ?? String(Math.max(cursor, Math.min(newest, delivered)))
      writeFileSync(join(F, 'cursor'), `${Number.parseInt(s, 10) || 0}\n`, { mode: 0o600 })
      return console.log(`acked through ${Number.parseInt(s, 10) || 0}`)
    }
    case 'start': {
      const opts: Record<string, string> = {}
      const pos: string[] = []
      for (let i = 0; i < a.length; i++) {
        // --engine, --on and --agent are older names for --runtime.
        const flag = { '--model': 'model', '--runtime': 'engine', '--engine': 'engine', '--on': 'engine', '--agent': 'engine', '--picked-by': 'pickedBy', '--escalates': 'escalates' }[a[i]!]
        if (flag) opts[flag] = a[++i] ?? ''
        else pos.push(a[i]!)
      }
      const [persona, title, folder, briefFile] = pos
      if (!persona || !title || !folder || !briefFile) fail('usage: fleet start <role|-> "<Title>" <folder> <brief-file> [--runtime <id>] [--model <id>] [--picked-by <who>] [--escalates <worker>]')
      if (!existsSync(briefFile)) fail(`no brief file: ${briefFile}`, 1)
      const w = await hub('POST', '/workers', {
        role: persona, title, folder: resolve(folder), brief: readFileSync(briefFile, 'utf8'),
        ...(opts.model ? { model: opts.model } : {}), ...(opts.engine ? { engine: opts.engine } : {}),
        ...(opts.pickedBy ? { pickedBy: opts.pickedBy } : {}), ...(opts.escalates ? { escalates: opts.escalates } : {}),
        // Run by a worker: it becomes the new worker's parent and hears its news.
        ...(env.FLEET_SLUG ? { parent: env.FLEET_SLUG } : {}),
      })
      return console.log(`started ${w.id} (${w.role ? `${w.role} · ` : ''}${w.engineLabel ? `${w.engineLabel} · ` : ''}${w.model}) in ${w.dir}`)
    }
    case 'owed': {
      const { owed } = await hub('GET', '/owed')
      if (!owed.length) return console.log('nothing owed')
      for (const i of owed) console.log(i.line)
      return
    }
    case 'list': {
      const { workers } = await hub('GET', '/workers')
      if (!workers.length) return console.log('no workers')
      for (const w of workers) console.log(`${w.id}  ${w.state}  ${w.title}${w.parent ? ` [started by ${w.parent}]` : ''}: ${w.now}${w.at ? ` (${age(w.at)} ago)` : ''}`)
      return
    }
    case 'wait':
      return waitFor(a)
    case 'show': {
      if (!a[0]) fail('usage: fleet show <name>')
      const w = await hub('GET', `/workers/${encodeURIComponent(a[0])}`)
      console.log(`${w.title} (${w.id}): ${w.state}, ${w.engineLabel ? `${w.engineLabel} · ` : ''}${w.model}${w.agent ? ` as ${w.agent}` : ''}, in ${w.dir}`)
      for (const l of w.lines ?? []) console.log(`  ${l.at} ${l.state}: ${l.text}`)
      if (w.reply) console.log(`\nLast reply:\n${w.reply.length > 4000 ? `…${w.reply.slice(-4000)}` : w.reply}`)
      return
    }
    case 'send': {
      const [name, ...words] = a
      if (!name || !words.length) fail('usage: fleet send <name> "<text>"')
      await hub('POST', `/workers/${encodeURIComponent(name)}/messages`, { text: words.join(' ') })
      return console.log(`sent to ${name}`)
    }
    case 'restart': {
      const [name, ...words] = a
      if (!name) fail('usage: fleet restart <name> ["<text>"]')
      await hub('POST', `/workers/${encodeURIComponent(name)}/restart`, { text: words.join(' ') })
      return console.log(`restarted ${name}`)
    }
    case 'import-scripts':
      return importScripts(a)
    case 'export-scripts':
      return exportScripts(a)
    case 'stop': {
      if (!a[0]) fail('usage: fleet stop <name>')
      await hub('POST', `/workers/${encodeURIComponent(a[0])}/stop`)
      return console.log(`stopped ${a[0]}`)
    }
    case 'digest': {
      console.log(`# Fleet digest ${now()}\n\n## Workers`)
      const { workers } = await hub('GET', '/workers')
      if (!workers.length) console.log('- none')
      const quiet = new Set(rows(join(F, 'quiet')).map((l) => l.trim()))
      for (const w of workers) console.log(`- ${w.title} (${w.id}, ${w.state})${quiet.has(w.id) ? ' [the user drives]' : ''}: ${w.at ? `${w.now} (${age(w.at)} ago)` : 'no status yet'}`)
      const tasks = rows(BACKLOG).map((l) => l.split('\t'))
      for (const [st, head] of [['waiting', 'Waiting on the user'], ['running', 'In progress'], ['queued', 'Not started']] as const) {
        console.log(`\n## ${head}`)
        const these = tasks.filter((f) => f[1] === st)
        if (!these.length) console.log('- none')
        for (const f of these) console.log(`- #${f[0]} ${f[3]}${f[2] && f[2] !== '-' ? ` [${f[2]}]` : ''}${f[4] && f[4] !== '-' ? ` (${f[4]})` : ''}`)
      }
      console.log('\n## Recently done')
      const done = tasks.filter((f) => f[1] === 'done').sort((x, y) => String(x[5]).localeCompare(String(y[5]))).slice(-5)
      console.log(done.length ? done.map((f) => `- #${f[0]} ${f[3]}`).join('\n') : '- none')
      console.log('\n## Unread events')
      const ev = unread()
      console.log(ev.length ? ev.join('\n') : '- none')
      console.log('\n## Notes')
      const notes = read(join(F, 'notes.md')).trim()
      return console.log(notes || '- none')
    }
    default:
      return console.log(USAGE)
  }
}

/**
 * `fleet wait <name>`: a worker waits for a worker it started to report (its news comes to the parent,
 * in children/<parent>/<name>.log). Prints the news and marks it had, so it doesn't also wake the parent.
 */
async function waitFor(a: string[]) {
  const name = a.find((x, i) => !x.startsWith('--') && a[i - 1] !== '--timeout')
  const t = a.includes('--timeout') ? Number(a[a.indexOf('--timeout') + 1]) : WAIT_SECS
  if (!name || !Number.isFinite(t) || t < 0) fail('usage: fleet wait <name> [--timeout <secs>]')
  const me = env.FLEET_SLUG
  if (!me || !/^[a-z0-9-]{1,64}$/.test(me)) fail("fleet wait is for a worker waiting on a worker it started (no FLEET_SLUG); the Assistant gets its workers' news as messages")
  if (!/^[a-z0-9-]{1,64}$/.test(name)) fail(`no worker ${name}`)
  const log = join(F, 'children', me, `${name}.log`)
  const seenFile = join(F, 'children', me, `${name}.seen`)
  const pollMs = Number(env.FLEET_WAIT_POLL_MS) || 3000
  for (const end = Date.now() + t * 1000; ; await sleep(pollMs)) {
    const lines = rows(log)
    const seen = Number.parseInt(read(seenFile).trim(), 10) || 0
    if (lines.length > seen) {
      writeFileSync(`${seenFile}.tmp`, `${lines.length}\n`, { mode: 0o600 })
      renameSync(`${seenFile}.tmp`, seenFile)
      return lines.slice(seen).forEach((l) => console.log(l))
    }
    if (Date.now() >= end) break
  }
  const w = await hubTry('GET', `/workers/${encodeURIComponent(name)}`)
  if (w.error) return console.log(`no news from ${name} (${w.error})`)
  console.log(`no news from ${name} yet (${w.state}: ${w.now}); run \`fleet wait ${name}\` again`)
}

const claudeDir = () => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function flags(a: string[]): { dryRun: boolean; force: boolean; only: string | null; waitSecs: number } {
  const at = (f: string) => (a.includes(f) ? a[a.indexOf(f) + 1] ?? '' : null)
  return { dryRun: a.includes('--dry-run'), force: a.includes('--force'), only: at('--only'), waitSecs: Number(at('--wait') ?? 0) || 0 }
}

/**
 * Moves the fleet scripts' agent sessions to built-in workers: for each one sitting idle, its newest Claude
 * Code session becomes a worker (same name, title, role, folder) that resumes it, its tmux session ends, and
 * its row moves out of agent-sessions.tsv. Busy ones are left alone (run again later, or --wait).
 */
async function importScripts(a: string[]) {
  const o = flags(a)
  const s = new ScriptSessions(claudeDir())
  const all = (await s.list()).filter((r) => !o.only || r.slug === o.only)
  if (!all.length) return console.log(o.only ? `no session ${o.only} in ${s.registry}` : `no sessions in ${s.registry}`)
  let left = 0
  // Idle ones move at once; busy ones are looked at again every 10 s until the wait is over.
  let pending = all
  for (const end = Date.now() + o.waitSecs * 1000; ; await sleep(10_000)) {
    const busy: typeof all = []
    for (const r of pending) if (await moveOne(r)) busy.push(r)
    pending = busy
    if (!pending.length || Date.now() >= end) break
  }
  for (const r of pending) {
    left++
    console.log(`skip ${r.slug}: ${(await s.pane(r.slug)) === 'prompt' ? 'waiting on a prompt' : 'busy'}; run again when it's idle`)
  }
  if (left) process.exitCode = 3

  /** Moves one session; true when it's busy (try again later). */
  async function moveOne(r: (typeof all)[number]): Promise<boolean> {
    const pane = await s.pane(r.slug)
    if (pane === 'busy' || pane === 'prompt') return true
    // Nothing to resume: leave it running as it is.
    if (!(await s.latest(r))) {
      left++
      console.log(`skip ${r.slug}: no transcript for ${r.uuid}`)
      return false
    }
    if (o.dryRun) {
      console.log(`would move ${r.slug} (${r.title}, ${r.agent}, ${pane}) in ${r.dir}, resuming ${await s.latest(r)}`)
      return false
    }
    await s.kill(r.slug)
    await sleep(1500)
    // Read again once it's ended: its last words may have moved to a newer transcript.
    const session = (await s.latest(r))!
    const res = await hubTry('POST', '/workers/adopt', { slug: r.slug, title: r.title, role: r.agent, folder: r.dir, session })
    if ('error' in res) {
      left++
      console.log(`failed ${r.slug}: ${res.error}; its tmux session ended, bring it back with the restore script`)
      return false
    }
    await s.moveOut(r.slug, session)
    console.log(`moved ${r.slug} (${r.title}) -> worker ${res.id}, session ${session}`)
    return false
  }
}

/**
 * The way back: every open worker on Claude Code becomes a row in agent-sessions.tsv (its current session),
 * for the fleet scripts' restore to bring up in tmux, and stops here. Busy ones are left unless --force.
 */
async function exportScripts(a: string[]) {
  const o = flags(a)
  const s = new ScriptSessions(claudeDir())
  const have = new Set((await s.list()).map((r) => r.slug))
  const { workers } = await hub('GET', '/workers')
  const rowsOut = []
  for (const sum of workers) {
    const w = await hub('GET', `/workers/${encodeURIComponent(sum.id)}`)
    if (have.has(w.id)) { console.log(`skip ${w.id}: already in ${s.registry}`); continue }
    if ((w.engine ?? 'claude') !== 'claude' || !w.session) { console.log(`skip ${w.id}: not a Claude Code session; it stays a worker`); continue }
    if (w.state === 'working' && !o.force) { process.exitCode = 3; console.log(`skip ${w.id}: busy; run again when it's idle (or --force)`); continue }
    const row = { uuid: w.session, remoteId: '-', agent: w.agent || 'general', title: w.title, dir: w.dir, slug: w.id }
    if (o.dryRun) { console.log(`would export ${w.id} (${w.title}, ${row.agent}) in ${w.dir}, session ${w.session}`); continue }
    await hub('POST', `/workers/${encodeURIComponent(w.id)}/stop`)
    rowsOut.push(row)
    console.log(`exported ${w.id} (${w.title}), session ${w.session}`)
  }
  if (rowsOut.length) await s.add(rowsOut)
  if (!o.dryRun) console.log(`${rowsOut.length} added to ${s.registry}; the fleet scripts' restore brings them up in tmux`)
}

await main(process.argv.slice(2))
