// File-backed stores: chats (one JSON file each), notices, Claude versions, and the fleet records.
// Everything is private to the user the hub runs as (0600).

import { promises as fs, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Chat } from '../domain/chat.ts'
import { ackWorker, parseEventLine, parseFleetMode, type FleetMode } from '../domain/fleet.ts'
import { parseStatus, type StatusLine } from '../domain/workers.ts'
import type { ChatStore, ControlRecords, FleetLog, FleetModeStore, FleetRecords, InboxStore, KeyValue, Notice, NoticeLog } from '../ports.ts'
import type { InboxItem } from '../domain/inbox.ts'
import type { ProofRecord } from '../domain/proof.ts'

async function writeAtomic(path: string, data: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await fs.writeFile(tmp, data, { mode: 0o600 })
  await fs.rename(tmp, path)
}

async function readText(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}

const readInt = async (path: string) => Number.parseInt((await readText(path))?.trim() ?? '', 10) || 0
const SAFE_ID = /^[a-z0-9-]{1,64}$/i

/** Chats in memory, each written to <dir>/<id>.json on change. */
export class ChatFiles implements ChatStore {
  private dir: string
  private chats = new Map<string, Chat>()
  private writes = new Map<string, Promise<unknown>>()

  constructor(dir: string) {
    this.dir = dir
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {}
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const chat = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Chat
        if (chat?.id) this.chats.set(chat.id, chat)
      } catch {}
    }
  }

  list(): Chat[] {
    return [...this.chats.values()]
  }

  get(id: string): Chat | null {
    return this.chats.get(id) ?? null
  }

  save(chat: Chat): Promise<void> {
    if (!SAFE_ID.test(chat.id)) throw new Error('Bad chat id')
    this.chats.set(chat.id, chat)
    return this.serial(chat.id, () => writeAtomic(join(this.dir, `${chat.id}.json`), JSON.stringify(chat)))
  }

  remove(id: string): Promise<void> {
    if (!SAFE_ID.test(id)) throw new Error('Bad chat id')
    this.chats.delete(id)
    return this.serial(id, () => fs.rm(join(this.dir, `${id}.json`), { force: true }))
  }

  private serial(id: string, work: () => Promise<unknown>): Promise<void> {
    const next = (this.writes.get(id) ?? Promise.resolve()).then(work, work)
    this.writes.set(id, next.catch(() => undefined))
    return next.then(() => undefined)
  }
}

/** The last few hundred notices, as JSONL. */
export class NoticeFile implements NoticeLog {
  private path: string
  private items: Notice[] = []
  private keep: number
  private writing: Promise<unknown> = Promise.resolve()

  constructor(path: string, keep = 300) {
    this.path = path
    this.keep = keep
    try {
      this.items = readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l) as Notice]
        } catch {
          return []
        }
      })
    } catch {}
  }

  since(seq: number): Notice[] {
    return this.items.filter((n) => n.seq > seq)
  }

  async append(n: Omit<Notice, 'seq' | 'at'>): Promise<Notice> {
    const saved: Notice = { seq: (this.items.at(-1)?.seq ?? 0) + 1, at: new Date().toISOString(), ...n }
    this.items.push(saved)
    if (this.items.length > this.keep) this.items = this.items.slice(-this.keep)
    const data = this.items.map((i) => JSON.stringify(i)).join('\n') + '\n'
    this.writing = this.writing.then(() => writeAtomic(this.path, data)).catch(() => undefined)
    await this.writing
    return saved
  }
}

export class JsonKeyValue implements KeyValue {
  private path: string
  private data: Record<string, string> = {}
  constructor(path: string) {
    this.path = path
    try {
      this.data = JSON.parse(readFileSync(path, 'utf8'))
    } catch {}
  }
  get() {
    return this.data
  }
  async set(key: string, value: string) {
    this.data = { ...this.data, [key]: value }
    await writeAtomic(this.path, JSON.stringify(this.data))
  }
}

/** One small JSON document (the Claude sign-in check's state), read and written whole. */
export class JsonDoc<T> {
  private path: string
  constructor(path: string) {
    this.path = path
  }
  read(): T | null {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as T
    } catch {
      return null
    }
  }
  write(v: T): void {
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

/** ~/.claude/fleet: events.log (fleet-watch), cursor (fleet ack), rewake-seq (shared with fleet-rewake), assistant-mode. */
export class FleetDir implements FleetLog, FleetModeStore, FleetRecords, ControlRecords {
  private dir: string
  private appending: Promise<unknown> = Promise.resolve()
  /** Called after each event is written (the hub hands it to the Assistant now, not at the next tick). */
  onEvent: (() => void) | null = null
  constructor(dir: string) {
    this.dir = dir
  }

  // Built-in workers: the hub is the only writer of events.log.

  async statusLines(slug: string): Promise<StatusLine[]> {
    if (!SAFE_ID.test(slug)) return []
    return parseStatus((await readText(join(this.dir, 'status', `${slug}.status`))) ?? '')
  }

  async backlog(): Promise<string> {
    return (await readText(join(this.dir, 'backlog.tsv'))) ?? ''
  }

  /** One event line, "<seq> <UTC time> <slug> <kind>: <text>", as fleet-watch writes them. */
  addEvent(slug: string, kind: string, text: string): Promise<void> {
    const run = this.appending.then(async () => {
      const last = parseEventLine((await this.lines()).at(-1) ?? '')?.seq ?? 0
      const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 })
      await fs.appendFile(join(this.dir, 'events.log'), `${last + 1} ${at} ${slug} ${kind}: ${text.replace(/\s+/g, ' ').trim()}\n`, { mode: 0o600 })
      this.onEvent?.()
    })
    this.appending = run.catch(() => undefined)
    return run
  }

  /** One status line, as `fleet status` writes it (the control plane's report tools). */
  async appendStatus(slug: string, state: string, text: string): Promise<StatusLine> {
    if (!SAFE_ID.test(slug)) throw new Error('bad worker name')
    const line = { at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), state, text: text.replace(/\s+/g, ' ').trim() }
    await fs.mkdir(join(this.dir, 'status'), { recursive: true, mode: 0o700 })
    await fs.appendFile(join(this.dir, 'status', `${slug}.status`), `${line.at} ${line.state}: ${line.text}\n`, { mode: 0o600 })
    return line
  }

  /** proof/<slug>.jsonl: one line per done that carried proof. */
  async addProof(slug: string, r: ProofRecord): Promise<void> {
    if (!SAFE_ID.test(slug)) throw new Error('bad worker name')
    await fs.mkdir(join(this.dir, 'proof'), { recursive: true, mode: 0o700 })
    await fs.appendFile(join(this.dir, 'proof', `${slug}.jsonl`), `${JSON.stringify(r)}\n`, { mode: 0o600 })
  }

  async proofs(slug: string): Promise<ProofRecord[]> {
    if (!SAFE_ID.test(slug)) return []
    return ((await readText(join(this.dir, 'proof', `${slug}.jsonl`))) ?? '').split('\n').flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l) as ProofRecord] : []
      } catch {
        return []
      }
    })
  }

  async setCursor(seq: number): Promise<void> {
    await writeAtomic(join(this.dir, 'cursor'), `${seq}\n`)
  }

  async setBacklog(text: string): Promise<void> {
    await writeAtomic(join(this.dir, 'backlog.tsv'), text)
  }

  async seen(slug: string): Promise<number> {
    return readInt(join(this.dir, 'watch', `${slug}.lines`))
  }

  async setSeen(slug: string, lines: number): Promise<void> {
    await writeAtomic(join(this.dir, 'watch', `${slug}.lines`), `${lines}\n`)
  }

  /** `quiet`: one worker name per line, the ones the user drives himself. */
  async quiet(): Promise<Set<string>> {
    return new Set(((await readText(join(this.dir, 'quiet'))) ?? '').split('\n').map((l) => l.trim()).filter(Boolean))
  }

  async lines() {
    return ((await readText(join(this.dir, 'events.log'))) ?? '').split('\n').filter(Boolean)
  }
  cursor() {
    return readInt(join(this.dir, 'cursor'))
  }
  lastWake() {
    return readInt(join(this.dir, 'rewake-seq'))
  }
  async setLastWake(seq: number) {
    await fs.writeFile(join(this.dir, 'rewake-seq'), `${seq}\n`)
  }
  /** `delivered-seq`: only ever moves forward. */
  async setDelivered(seq: number) {
    if (seq > (await readInt(join(this.dir, 'delivered-seq')))) await writeAtomic(join(this.dir, 'delivered-seq'), `${seq}\n`)
  }
  /** `handled`: event numbers past the cursor already handled, one per line. */
  async handled(): Promise<Set<number>> {
    const cursor = await this.cursor()
    return new Set(((await readText(join(this.dir, 'handled'))) ?? '').split('\n').map((l) => Number.parseInt(l, 10)).filter((n) => n > cursor))
  }
  ackWorker(slug: string): Promise<void> {
    const run = this.appending.then(async () => {
      const cursor = await this.cursor()
      const delivered = await readInt(join(this.dir, 'delivered-seq'))
      const next = ackWorker(await this.lines(), slug, cursor, delivered, await this.handled())
      await writeAtomic(join(this.dir, 'handled'), next.handled.map((n) => `${n}\n`).join(''))
      if (next.cursor > cursor) await writeAtomic(join(this.dir, 'cursor'), `${next.cursor}\n`)
    })
    this.appending = run.catch(() => undefined)
    return run
  }
  async get(): Promise<FleetMode> {
    return parseFleetMode(await readText(join(this.dir, 'assistant-mode')))
  }
  async set(mode: FleetMode) {
    await fs.writeFile(join(this.dir, 'assistant-mode'), `${mode}\n`)
  }
}

/** Built-in workers: their news always goes to this hub's Assistant (there's no other one to choose). */
export class HubFleetMode implements FleetModeStore {
  readonly fixed = true
  async get(): Promise<FleetMode> {
    return 'app'
  }
  async set(): Promise<void> {}
}

/** The bell's open items (a handful at most), as one JSON file. */
export class InboxFile implements InboxStore {
  private path: string
  private items: InboxItem[] = []
  constructor(path: string) {
    this.path = path
    try {
      this.items = JSON.parse(readFileSync(path, 'utf8'))
    } catch {}
  }
  all() {
    return this.items
  }
  async put(item: InboxItem) {
    this.items = [...this.items.filter((i) => i.id !== item.id), item]
    await writeAtomic(this.path, JSON.stringify(this.items))
  }
  async remove(id: string) {
    this.items = this.items.filter((i) => i.id !== id)
    await writeAtomic(this.path, JSON.stringify(this.items))
  }
}
