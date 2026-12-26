// `limeade insights` (agent access, DESIGN-insights.md §7): the pure board/panel edits and text output, then the
// real command against a hub loaded with the made-up fixture, and the shipped limeade-insights skill.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { TraceStore } from '../src/adapters/trace-store.ts'
import { Insights } from '../src/app/insights.ts'
import { Conversations } from '../src/app/conversations.ts'
import { createHub } from '../src/adapters/http.ts'
import { Scorecards } from '../src/app/insights-scores.ts'
import { planQuery } from '../src/domain/traces.ts'
import { KEPT_UP_TO_DATE } from '../src/domain/bundled-skills.ts'
import { addPanel, cell, changedPanels, count, duration, editPanel, jsonArg, parseArgs, queryText, removePanel, UsageError } from '../src/cli/insights.ts'
import { loadInsightsFixture } from './fixtures/load-insights.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const CLI = fileURLToPath(new URL('../src/cli/insights.ts', import.meta.url))
const SKILL = fileURLToPath(new URL('../defaults/skills/limeade-insights/SKILL.md', import.meta.url))
const KEY = 'k'.repeat(40)

// ---- pure ----

test('arguments: words in order, value flags, --json and --text; unknown options are refused', () => {
  assert.deepEqual(parseArgs(['job:w1', '--text', '--json']), { words: ['job:w1'], flags: { text: '1', json: '1' } })
  assert.deepEqual(parseArgs(['--role', 'developer', '--since', '30d']).flags, { role: 'developer', since: '30d' })
  // --runtime is the new name; --engine still works.
  assert.deepEqual(parseArgs(['--runtime', 'codex']).flags, { engine: 'codex' })
  assert.deepEqual(parseArgs(['--engine', 'codex']).flags, { engine: 'codex' })
  assert.throws(() => parseArgs(['--since']), /--since needs a value/)
  assert.throws(() => parseArgs(['--nope']), UsageError)
  assert.deepEqual(jsonArg('{"a":1}', 'x'), { a: 1 })
  assert.deepEqual(jsonArg('@q.json', 'x', (p) => (p === 'q.json' ? '{"b":2}' : '')), { b: 2 })
  assert.throws(() => jsonArg('{ nope', 'the query'), /the query isn't valid JSON/)
  assert.throws(() => jsonArg(undefined, 'the board'), /the board is missing/)
})

test('panels: add at a place, edit merging the query, remove; ids must exist or be new', () => {
  const b = { id: 'speed', title: 'Speed', panels: [{ id: 'a', title: 'A', chart: 'number', query: { from: 'jobs', measures: ['count'], since: '7d' } }], updated: 5 }
  const added = addPanel(b, { id: 'b', title: 'B', chart: 'bar', query: { from: 'jobs', measures: ['count'], by: 'role' } }, 1)
  assert.deepEqual(added.panels.map((p) => p.id), ['b', 'a'])
  assert.equal('updated' in added, false) // the hub sets it
  assert.throws(() => addPanel(b, { id: 'a' }), /already has a panel "a"/)
  const edited = editPanel(b, 'a', { title: 'Jobs', note: 'last 30 days', query: { since: '30d', by: 'engine' } })
  assert.deepEqual(edited.panels[0], { id: 'a', title: 'Jobs', chart: 'number', note: 'last 30 days', query: { from: 'jobs', measures: ['count'], since: '30d', by: 'engine' } })
  assert.equal('note' in editPanel(edited, 'a', { note: null }).panels[0]!, false)
  assert.equal('by' in editPanel(edited, 'a', { query: { by: null } }).panels[0]!.query, false)
  assert.throws(() => editPanel(b, 'zz', {}), /has no panel "zz" \(a\)/)
  assert.deepEqual(removePanel(added, 'b').panels.map((p) => p.id), ['a'])
  assert.throws(() => removePanel(b, 'zz'), UsageError)
  // Only new or changed queries are tried before saving.
  assert.deepEqual(changedPanels(edited.panels, b).map((p) => p.id), ['a'])
  assert.deepEqual(changedPanels(added.panels, b).map((p) => p.id), ['b'])
  assert.deepEqual(changedPanels(editPanel(b, 'a', { title: 'x' }).panels, b), [])
  assert.equal(changedPanels(b.panels).length, 1)
})

test('text output: durations, token counts, times and query tables', () => {
  assert.deepEqual([duration(850), duration(12_340), duration(245_000), duration(7_620_000), duration(null)], ['850ms', '12.3s', '4m 05s', '2h 07m', '-'])
  assert.deepEqual([count(950), count(1234), count(798_892), count(1_400_000)], ['950', '1.2k', '799k', '1.4M'])
  assert.equal(cell(1_371_640, { name: 'p50:durationMs', type: 'number' }), '22m 52s')
  assert.equal(cell(['run', 'frontend-design'], { name: 'skills', type: 'list' }), 'run, frontend-design')
  assert.equal(cell(null, { name: 'role', type: 'text' }), '-')
  const t = queryText({ columns: [{ name: 'role', type: 'text' }, { name: 'count', type: 'number' }, { name: 'p50:durationMs', type: 'number' }], rows: [['developer', 6, 1_371_640], ['writer', 2, 464_543]], truncated: true })
  assert.equal(t, 'role       count  p50:durationMs\ndeveloper  6      22m 52s\nwriter     2      7m 45s\n(more rows: raise "limit", up to 500)')
  assert.match(queryText({ columns: [], rows: [], truncated: false }), /no rows/)
})

// ---- the command against a hub ----

function run(env: Record<string, string>, args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } }, (err, out, errOut) => {
      resolve({ code: err ? ((err as any).code ?? 1) : 0, out, err: errOut })
    })
    if (stdin !== undefined) child.stdin!.end(stdin)
  })
}

/** A hub with the trace core and the fixture, plus boards kept in memory as the contract's §6 routes describe. */
async function hubWithFixture() {
  const root = tempDir('insights-cli-')
  const config = join(root, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'key'), KEY)
  const store = new TraceStore({ file: join(root, 'traces.db'), now: () => Date.now(), log: () => {} })
  loadInsightsFixture(store, Date.now())
  let data: Record<string, string> = {}
  const settings = { get: () => data, set: async (k: string, v: string) => { data = { ...data, [k]: v } } }
  const insights = new Insights({ store, settings, log: () => {} })
  const notices = { since: () => [], append: async (n: any) => ({ ...n, seq: 1, at: 'now' }) }
  let checksDoc: any = null
  const scores = new Scorecards({
    store: () => insights.store(), doc: { read: () => checksDoc, write: (v) => { checksDoc = v } }, text: { find: async () => 'Done. Left open: none' },
    oneShot: { claude: { complete: async () => '{"scores":{"did-what-was-asked":4,"right-tools":4,"no-waste":4,"checked-claims":4}}' }, local: { complete: async () => '' } },
    judgeModels: async () => [{ id: 'claude:haiku', label: 'Haiku', local: false }], bell: async () => {}, changed: () => {}, log: () => {},
  })
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} },
    notices,
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
  })
  const hub = createHub({
    key: KEY, conversations, notices,
    fleetMode: { get: async () => 'app' as const, set: async () => {} }, localModels: { groups: async () => [] },
    claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} },
    settings, insights, scores, version: 'test', log: () => {},
  })
  // Boards (row 4) answer here as the contract says until they share the hub in this test: same routes and shapes.
  const boards = new Map<string, any>([['overview', { id: 'overview', title: 'Overview', panels: [{ id: 'jobs', title: 'Jobs', chart: 'number', query: { from: 'jobs', measures: ['count'] } }] }]])
  const puts: any[] = []
  const front = createServer(async (req, res) => {
    const m = /^\/insights\/boards(?:\/([^/?]+))?$/.exec(req.url ?? '')
    if (!m || req.headers.authorization !== `Bearer ${KEY}`) {
      const body = await new Promise<Buffer>((r) => { const c: Buffer[] = []; req.on('data', (d) => c.push(d)).on('end', () => r(Buffer.concat(c))) })
      const up = await fetch(`http://127.0.0.1:${(hub.address() as AddressInfo).port}${req.url}`, { method: req.method, headers: req.headers as any, ...(body.length ? { body: new Uint8Array(body) } : {}) })
      res.writeHead(up.status, { 'Content-Type': 'application/json' }).end(await up.text())
      return
    }
    const send = (s: number, o: unknown) => res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify(o))
    const id = m[1] && decodeURIComponent(m[1])
    if (!id) return send(200, { boards: [...boards.values()] })
    if (req.method === 'GET') return boards.has(id) ? send(200, boards.get(id)) : send(404, { error: 'No such board' })
    if (req.method === 'DELETE') return boards.delete(id) ? send(200, { ok: true }) : send(404, { error: 'No such board' })
    let body = ''
    for await (const c of req) body += c
    const b = { ...JSON.parse(body), id, updated: Date.now() }
    puts.push(b)
    boards.set(id, b)
    send(200, b)
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
  const env = { LIMEADE_HUB: `http://127.0.0.1:${(front.address() as AddressInfo).port}`, LIMEADE_CONFIG: config }
  const close = () => {
    for (const s of [hub, front] as Server[]) {
      s.close()
      s.closeAllConnections()
    }
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
  return { env, boards, puts, close }
}

test('the command reads status, traces, one trace, fields and queries; text only with --text', async () => {
  const h = await hubWithFixture()
  try {
    const status = await run(h.env, ['status'])
    assert.equal(status.code, 0, status.err)
    assert.match(status.out, /Recording traces: on/)
    assert.match(status.out, /made-up test data/)

    const traces = await run(h.env, ['traces', '--kind', 'job', '--role', 'developer', '--limit', '3'])
    assert.equal(traces.code, 0, traces.err)
    assert.match(traces.out, /^start\s+state\s+took\s+kind\s+title\s+who\s+id/)
    assert.equal(traces.out.trim().split('\n').filter((l) => / job /.test(l)).length, 3)
    assert.match(traces.out, /\(older: --before \S+\)/)
    const asJson = JSON.parse((await run(h.env, ['traces', '--kind', 'job', '--json'])).out)
    assert.ok(asJson.traces.every((t: any) => t.kind === 'job'))

    const one = await run(h.env, ['trace', 'job:w1'])
    assert.equal(one.code, 0, one.err)
    assert.match(one.out, /\[job:w1\]/)
    assert.match(one.out, /^ +\+0ms +[\dhms. ]+? {2}job /m)
    assert.match(one.out, /^ +\+\S+ +[\dhms. ]+? {4}(spawn|turn) /m) // children indented under the job
    assert.doesNotMatch(one.out, / \$ /)
    const withText = await run(h.env, ['trace', 'job:w1', '--text'])
    assert.match(withText.out, / \$ /)
    assert.equal((await run(h.env, ['trace', 'nope'])).code, 1)

    const fields = await run(h.env, ['fields'])
    assert.match(fields.out, /^jobs\n {2}fields: traceId, title, .*durationMs \(number\)/m)
    assert.match(fields.out, /measures: count, sum:<field>/)

    const q = await run(h.env, ['query', '{"from":"jobs","measures":["count","p50:durationMs"],"by":"role"}'])
    assert.equal(q.code, 0, q.err)
    assert.match(q.out, /^role\s+count\s+p50:durationMs\ndeveloper\s+6\s+\d+m \d\ds/)
    const fromStdin = await run(h.env, ['query', '-', '--json'], '{"from":"turns","measures":["p90:durationMs"],"where":{"chat":"assistant"}}')
    assert.equal(JSON.parse(fromStdin.out).columns[0].name, 'p90:durationMs')
    const bad = await run(h.env, ['query', '{"from":"jobs","measures":["p50:nope"]}'])
    assert.equal(bad.code, 1)
    assert.match(bad.err, /nope/)
    assert.equal((await run(h.env, ['query', '{ not json'])).code, 2)
    assert.equal((await run(h.env, ['traces', '--bogus'])).code, 2)
  } finally {
    h.close()
  }
})

test('the command makes and changes boards, trying each panel query before it saves', async () => {
  const h = await hubWithFixture()
  try {
    const board = { title: 'Worker speed', panels: [{ id: 'by-role', title: 'Job time by role', chart: 'bar', query: { from: 'jobs', measures: ['p50:activeMs'], by: 'role', since: '30d' } }] }
    const set = await run(h.env, ['board', 'set', 'speed', JSON.stringify(board), '--by', 'assistant', '--asked', 'how long do jobs take per role?'])
    assert.equal(set.code, 0, set.err)
    assert.match(set.out, /Worker speed {2}\[speed\]/)
    assert.match(set.out, /made by assistant\n {2}asked: how long do jobs take per role\?/)
    assert.deepEqual([h.boards.get('speed').createdBy, h.boards.get('speed').asked], ['assistant', 'how long do jobs take per role?'])
    assert.equal(h.boards.get('speed').panels[0].id, 'by-role')

    const add = await run(h.env, ['panel', 'add', 'speed', '-', '--at', '1'], JSON.stringify({ id: 'spawn', title: 'Message to worker working', chart: 'number', query: { from: 'jobs', measures: ['p50:spawnMs'] } }))
    assert.equal(add.code, 0, add.err)
    assert.deepEqual(h.boards.get('speed').panels.map((p: any) => p.id), ['spawn', 'by-role'])
    assert.equal(h.boards.get('speed').asked, 'how long do jobs take per role?') // kept when a change doesn't say

    const edit = await run(h.env, ['panel', 'edit', 'speed', 'by-role', '{"chart":"table","query":{"by":"engine"}}'])
    assert.equal(edit.code, 0, edit.err)
    assert.deepEqual(h.boards.get('speed').panels[1].query, { from: 'jobs', measures: ['p50:activeMs'], by: 'engine', since: '30d' })

    // A panel whose query the store refuses is never saved, and the message names the panel.
    const puts = h.puts.length
    const broken = await run(h.env, ['panel', 'add', 'speed', '{"id":"oops","title":"x","chart":"number","query":{"from":"jobs","measures":["sum:nope"]}}'])
    assert.equal(broken.code, 1)
    assert.match(broken.err, /^panel oops: .*nope/)
    assert.equal(h.puts.length, puts)
    assert.equal((await run(h.env, ['panel', 'edit', 'speed', 'zz', '{}'])).code, 2)
    // A broken panel already on the board doesn't block changes to the others.
    h.boards.get('speed').panels.push({ id: 'old', title: 'Old', chart: 'number', query: { from: 'jobs', measures: ['sum:gone'] } })
    const other = await run(h.env, ['panel', 'edit', 'speed', 'spawn', '{"note":"p50"}'])
    assert.equal(other.code, 0, other.err)
    assert.equal((await run(h.env, ['panel', 'remove', 'speed', 'old'])).code, 0)

    // The Overview takes changes like any board (the hub keeps them as its own copy).
    assert.equal((await run(h.env, ['panel', 'remove', 'overview', 'jobs'])).code, 0)
    assert.equal(h.boards.get('overview').panels.length, 0)

    const list = await run(h.env, ['boards'])
    assert.match(list.out, /^id\s+title\s+panels\s+changed\noverview\s+Overview\s+0/)
    assert.match(list.out, /speed\s+Worker speed\s+2/)
    assert.match((await run(h.env, ['board', 'show', 'speed'])).out, /1\. spawn {2}\[number\] Message to worker working — p50\n {5}\{"from":"jobs"/)
    assert.equal((await run(h.env, ['board', 'rm', 'speed'])).code, 0)
    assert.equal(h.boards.has('speed'), false)
    assert.equal((await run(h.env, ['board', 'show', 'speed'])).code, 1)
  } finally {
    h.close()
  }
})

test('the command lists, tries, sets and removes checks, runs them, and shows scores and the judge (§12)', async () => {
  const h = await hubWithFixture()
  try {
    const list = await run(h.env, ['checks'])
    assert.equal(list.code, 0, list.err)
    assert.match(list.out, /^on {3}left-open {2}Say what’s left to do {2}\(built in\)\n {5}The final report should say .*\n {5}for every role · \{"type":"report"/)
    const draft = '{"name":"Never pushes","roles":["writer"],"rule":{"type":"count","match":{"category":"publish"},"max":0}}'
    const tried = await run(h.env, ['check', 'try', draft, '--since', '7d'])
    assert.equal(tried.code, 0, tried.err)
    assert.match(tried.out, /\d+ jobs? · \d+ results · \d+ failed$/m)
    const set = await run(h.env, ['check', 'set', 'no-push', draft, '--by', 'assistant', '--asked', 'writers must never push'])
    assert.equal(set.code, 0, set.err)
    assert.match(set.out, /Never pushes {2}\[no-push\] · on\n {2}for writer\n {2}rule: .*\n {2}made by assistant\n {2}asked: writers must never push/)
    const broken = await run(h.env, ['check', 'set', 'bad', '{"name":"Bad","rule":{"type":"report","text":"("}}'])
    assert.equal(broken.code, 1)
    assert.match(broken.err, /rule.text/)
    const ran = await run(h.env, ['checks', 'run', '--trace', 'job:w5'])
    assert.equal(ran.code, 0, ran.err)
    assert.match(ran.out, /^pass {2}job:w5 {2}left-open: Its final report says what’s left to do$/m)
    assert.match(ran.out, /no-push: Found 0 steps like “publish”; the goal is none/)
    const sc = await run(h.env, ['scores', 'job:w1'])
    assert.equal(sc.code, 0, sc.err)
    assert.match(sc.out, /^checks: \d of 6 pass/)
    assert.match(sc.out, /^judge: 4\.6 of 5 · claude:haiku · rubric v1 · Fixed and verified/m)
    assert.match(sc.out, /^thumbs: up$/m)
    assert.match((await run(h.env, ['trace', 'job:w1'])).out, /\n\nchecks: \d of 6 pass/)
    const judge = await run(h.env, ['judge'])
    assert.match(judge.out, /^model: default \(claude:haiku\)\njudges by itself: no role \(only when asked\)\nrubric v1: Did what was asked/)
    const est = await run(h.env, ['judge', 'estimate', 'job:w1', 'job:w2'])
    assert.match(est.out, /^2 jobs on claude:haiku: about [\d.k]+ tokens in, \d+ out \(from your plan\)$/m)
    assert.match((await run(h.env, ['judge', 'run', 'job:w5'])).out, /^queued: job:w5 on claude:haiku/)
    assert.equal((await run(h.env, ['check', 'remove', 'no-push'])).code, 0)
    assert.equal((await run(h.env, ['check', 'show', 'no-push'])).code, 1)
  } finally {
    h.close()
  }
})

// ---- the skill ----

test('the shipped limeade-insights skill: kept up to date, uses the command, and its example queries run', () => {
  const text = readFileSync(SKILL, 'utf8')
  assert.match(text, /^---\nname: limeade-insights\ndescription: .+\n---\n/)
  assert.ok(text.includes(KEPT_UP_TO_DATE))
  assert.ok(text.includes('{{limeade}} insights'))
  // Generic: nothing about the computer it was written on (its user, home folder or paths).
  assert.ok(!text.toLowerCase().includes(userInfo().username.toLowerCase()), 'names this computer\'s user')
  assert.doesNotMatch(text, /\/home\/|\/Users\//)
  // Every query in the skill is a valid query, and every board in it is well formed.
  const blocks = [...text.matchAll(/'(\{"(?:from|title|id)".*?\})'/g)].map((m) => JSON.parse(m[1]!))
  assert.ok(blocks.length >= 6, `found ${blocks.length} JSON examples`)
  const queries = blocks.flatMap((b) => (b.from ? [b] : b.query ? [b.query] : (b.panels ?? []).map((p: any) => p.query))).filter((q) => q.from) // not a panel edit's changes
  assert.ok(queries.length >= 9)
  for (const q of queries) assert.doesNotThrow(() => planQuery(q, Date.now()), JSON.stringify(q))
})
