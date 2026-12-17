// The Slack bridge: the Assistant chat, mirrored into one Slack channel. His messages there go into the chat
// exactly as if typed in Limeade (same router, steering and queue), marked "from Slack"; everything that lands
// in the chat is posted there. 👀 on his Slack message while it's handled, ⚠️ when it failed. Plain code: no
// model calls. Survives restarts: the event cursor, what was posted and what still wears 👀 are kept on disk.

import { realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Attachment, StoredAttachment } from '../domain/attachments.ts'
import type { Message } from '../domain/chat.ts'
import {
  chosenBlocks, eventBlocks, eventKind, fileLink, fromSlackText, mayUpload, optionBlocks, outgoing, slackProblem,
  type FileLink, type Persona, type SlackEvent, type SlackSettings,
} from '../domain/slack.ts'
import type { SlackApi } from '../ports.ts'
import { ASSISTANT_ID } from '../domain/chat.ts'
import type { Conversations } from './conversations.ts'

/** What the bridge needs of the Assistant chat (app/conversations.ts, for the chat with id "assistant"). */
export interface BridgedChat {
  /** 'message' { message }, 'busy' { busy }, 'failed' {}, 'silent' {}: the Assistant chat's events only. */
  on(event: 'message', fn: (message: Message) => void): void
  on(event: 'busy', fn: (busy: boolean) => void): void
  on(event: 'failed', fn: () => void): void
  /** A turn ended with a [silent] reply: handled, nothing to mirror. */
  on(event: 'silent', fn: () => void): void
  busy(): boolean
  send(text: string, attachmentIds: string[]): Promise<Message>
  upload(name: string, content: Buffer): Promise<Attachment>
  file(fileId: string): Promise<StoredAttachment>
}

/** Kept between restarts. */
export interface BridgeState {
  cursor: string | null
  /** Limeade message id -> the Slack ts of its (first) post, newest last. */
  posted: [string, string][]
  /** Slack event ids already handled. */
  seen: string[]
  /** His Slack messages wearing 👀: their ts, and whether a reply has landed since. */
  pending: { ts: string; replied: boolean }[]
  /** Posts with option buttons: ts -> their text, to redraw once he picks. */
  buttons: [string, string][]
  /** The ts of his Limeade-typed messages the bridge posted as him: Slack sends them back as his, and they're
   * not taken again. */
  mine: string[]
}

export interface BridgeDeps {
  chat: BridgedChat
  store: StateStore
  /** Slack for these settings. */
  slack: (s: SlackSettings) => SlackApi
  home: string
  now?: () => number
  log?: (line: string) => void
  /** Waits between failed polls (tests: 0). */
  backoffMs?: (failures: number) => number
}

export interface StateStore {
  read(): BridgeState | null
  write(s: BridgeState): void
}

const EYES = 'eyes'
const WARN = 'warning'
const MAX_FILES = 5
const MAX_FILE_BYTES = 20 * 1024 * 1024
const empty = (): BridgeState => ({ cursor: null, posted: [], seen: [], pending: [], buttons: [], mine: [] })

export class SlackBridge {
  private s: SlackSettings | null = null
  private api: SlackApi | null = null
  private state: BridgeState
  private run: AbortController | null = null
  private loop: Promise<void> = Promise.resolve()
  /** Posts go out one at a time, in the chat's order. */
  private out: Promise<unknown> = Promise.resolve()
  /** Message ids being posted right now (an event can come twice before the first post returns). */
  private posting = new Set<string>()
  /** His name and picture for his Limeade messages, once looked up; null when the bot can't post as him. */
  private him: Promise<Persona | null> | null = null
  /** A post as him that hasn't got its ts back yet (Slack may send it back before then). */
  private postingAsHim: Promise<unknown> = Promise.resolve()
  private problem: string | null = null
  private lastOk: string | null = null
  private startedAt = 0

  private d: BridgeDeps
  constructor(d: BridgeDeps) {
    this.d = d
    this.state = { ...empty(), ...(d.store.read() ?? {}) }
    d.chat.on('message', (m) => this.mirror(m))
    d.chat.on('busy', (busy) => {
      if (!busy) void this.settle()
    })
    d.chat.on('failed', () => void this.failed())
    // A [silent] reply counts as the answer: what was waiting loses its 👀 once the chat is idle.
    d.chat.on('silent', () => {
      this.state.pending = this.state.pending.map((p) => ({ ...p, replied: true }))
      this.save()
    })
  }

  /** Starts, restarts or stops the bridge for these settings (at boot, and when Settings › Slack changes). */
  async apply(s: SlackSettings): Promise<void> {
    await this.stop()
    this.s = s
    this.problem = s.on ? slackProblem(s) : null
    if (!s.on || this.problem) return
    this.api = this.d.slack(s)
    this.him = null
    this.run = new AbortController()
    this.startedAt = (this.d.now ?? Date.now)()
    this.loop = this.poll(this.run.signal)
  }

  async stop(): Promise<void> {
    this.run?.abort()
    this.run = null
    this.api?.close()
    await this.loop
    await this.out.catch(() => undefined)
    this.api = null
    this.lastOk = null
  }

  /** For Settings: on, and why not working when it isn't. */
  status(): { on: boolean; problem: string | null; lastOk: string | null } {
    return { on: !!this.s?.on, problem: this.problem, lastOk: this.lastOk }
  }

  /** Posts have all gone out (tests). */
  async idle(): Promise<void> {
    await this.out.catch(() => undefined)
  }

  // ---------- Slack -> the Assistant chat ----------

  private async poll(signal: AbortSignal) {
    let failures = 0
    while (!signal.aborted) {
      try {
        // The first wait is short, so Settings says it's connected straight away.
        const r = await this.api!.events(this.state.cursor, this.lastOk ? 30 : 1, signal)
        for (const e of r.events) await this.take(e)
        this.state.cursor = r.cursor ?? this.state.cursor
        this.save()
        failures = 0
        this.problem = null
        this.lastOk = new Date((this.d.now ?? Date.now)()).toISOString()
      } catch (err) {
        if (signal.aborted) return
        failures++
        this.problem = `Can't reach Slack: ${(err as Error).message}`
        if (failures === 1 || failures % 20 === 0) this.d.log?.(`slack bridge: ${this.problem}`)
        const wait = this.d.backoffMs?.(failures) ?? Math.min(60_000, 1000 * 2 ** Math.min(failures, 6))
        await new Promise((r) => {
          const t = setTimeout(r, wait)
          signal.addEventListener('abort', () => { clearTimeout(t); r(null) }, { once: true })
        })
      }
    }
  }

  private async take(e: SlackEvent) {
    const s = this.s!
    if (this.state.seen.includes(e.id)) return
    this.state.seen = [...this.state.seen, e.id].slice(-300)
    const kind = eventKind(e, s)
    if (!kind) return
    if (kind === 'choice') return this.choose(e)
    // His Limeade-typed message, posted as him by the bridge: already in the chat.
    await this.postingAsHim
    if (this.state.mine.includes(e.ts)) return
    // First start (no cursor yet): what was said before the bridge was turned on isn't his message to it.
    if (this.state.cursor === null && Number(e.ts) * 1000 < this.startedAt - 60_000) return
    await this.react(e.ts, EYES)
    this.state.pending = [...this.state.pending, { ts: e.ts, replied: false }]
    this.save()
    try {
      const ids: string[] = []
      for (const f of (e.files ?? []).slice(0, MAX_FILES)) {
        if (f.size > MAX_FILE_BYTES) throw new Error(`${f.name} is over 20 MB`)
        const got = await this.api!.file(f.id)
        ids.push((await this.d.chat.upload(f.name || got.name, got.content)).id)
      }
      const message = await this.d.chat.send(fromSlackText(e.text ?? ''), ids)
      this.remember(message.id, e.ts)
    } catch (err) {
      await this.fail([e.ts], `Couldn't take that: ${(err as Error).message}`)
    }
  }

  /** He tapped an option: the buttons give way to his answer, and the answer goes in as his message. */
  private async choose(e: SlackEvent) {
    const ts = e.item_ts || e.ts
    const text = new Map(this.state.buttons).get(ts)
    if (text === undefined) return // already answered, or not ours
    this.state.buttons = this.state.buttons.filter(([t]) => t !== ts)
    this.save()
    await this.api!.update(this.s!.channel, ts, text || e.value!, chosenBlocks(text, e.value!)).catch((err: Error) => this.d.log?.(`slack bridge: ${err.message}`))
    await this.react(ts, EYES)
    this.state.pending = [...this.state.pending, { ts, replied: false }]
    this.save()
    try {
      const message = await this.d.chat.send(e.value!, [])
      this.remember(message.id, ts)
    } catch (err) {
      await this.fail([ts], `Couldn't take that: ${(err as Error).message}`)
    }
  }

  // ---------- the Assistant chat -> Slack ----------

  private mirror(m: Message) {
    if (!this.api || !this.s || this.posting.has(m.id) || this.state.posted.some(([id]) => id === m.id)) return
    this.posting.add(m.id)
    const api = this.api
    const s = this.s
    this.out = this.out.then(async () => {
      try {
        await this.post(api, s, m)
      } catch (err) {
        this.d.log?.(`slack bridge: couldn't post a message: ${(err as Error).message}`)
      } finally {
        this.posting.delete(m.id)
      }
      if (m.role === 'assistant' || m.role === 'error') {
        this.state.pending = this.state.pending.map((p) => ({ ...p, replied: true }))
        this.save()
        if (!this.d.chat.busy()) await this.settle()
      }
    })
  }

  private async post(api: SlackApi, s: SlackSettings, m: Message) {
    if (m.role === 'user' && m.via !== 'slack' && s.users[0]) {
      const p = this.postAsHim(api, s, m, s.users[0])
      this.postingAsHim = p.catch(() => undefined)
      if (await p) return
    }
    const him = m.role === 'user' && m.via !== 'slack' ? await this.persona(api, s) : null
    const attach: string[] = []
    const link: FileLink = (path) => {
      const l = fileLink(path, s, this.d.home)
      if (l !== path || m.role !== 'assistant') return l
      const full = this.uploadable(path)
      if (!full || (!attach.includes(full) && attach.length >= MAX_FILES)) return l
      if (!attach.includes(full)) attach.push(full)
      return null
    }
    const o = outgoing(m, s, link, !!him)
    if (!o) return
    let first: string | null = null
    for (const [i, part] of o.parts.entries()) {
      const last = i === o.parts.length - 1
      const ts = last && o.options.length ? await api.post(s.channel, part, optionBlocks(part, o.options))
        : o.from === 'event' ? await api.post(s.channel, part, eventBlocks(part))
        : o.from === 'him' ? await api.post(s.channel, part, undefined, him!)
        : await api.post(s.channel, part)
      first ??= ts
      if (last && o.options.length) this.state.buttons = [...this.state.buttons, [ts, part] as [string, string]].slice(-50)
    }
    for (const id of o.files) {
      const f = await this.d.chat.file(id)
      first ??= ''
      await api.upload(s.channel, f.name, await readFile(f.path))
    }
    for (const full of attach) {
      await api.upload(s.channel, full.split('/').pop()!, await readFile(full))
        .catch((err: Error) => this.d.log?.(`slack bridge: couldn't upload ${full}: ${err.message}`))
    }
    this.remember(m.id, first ?? '')
  }

  /** A local file a reply mentions, as its real path, when it may go along as an upload; else null. */
  private uploadable(path: string): string | null {
    try {
      const home = this.d.home
      const asked = resolve(path.startsWith('~/') ? `${home}${path.slice(1)}` : path)
      const full = realpathSync(asked)
      const st = statSync(full)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
      // Both the path as written and where it really leads must pass (a link can't smuggle out a key).
      return mayUpload(asked, home) && mayUpload(full, realpathSync(home)) ? full : null
    } catch {
      return null
    }
  }

  /**
   * His Limeade-typed message as his own Slack message, with his signed-in session, so Slack doesn't notify
   * him of it. False when that can't be done (no session, refused): the bot posts it instead.
   */
  private async postAsHim(api: SlackApi, s: SlackSettings, m: Message, user: string): Promise<boolean> {
    const o = outgoing(m, s, (path) => fileLink(path, s, this.d.home), true)
    if (!o || !o.parts.length) return false
    let first: string | null = null
    for (const part of o.parts) {
      let ts = await api.postAsUser(s.channel, part, user)
      if (ts === null && first === null) return false
      if (ts) this.state.mine = [...this.state.mine, ts].slice(-300)
      else ts = await api.post(s.channel, part) // the session went away halfway: the bot posts the rest
      first ??= ts
    }
    this.save()
    for (const id of o.files) {
      const f = await this.d.chat.file(id)
      await api.upload(s.channel, f.name, await readFile(f.path))
    }
    this.remember(m.id, first ?? '')
    return true
  }

  /** His name and picture, when the bot token may post under them (looked up once per start). */
  private persona(api: SlackApi, s: SlackSettings): Promise<Persona | null> {
    this.him ??= (async () => {
      if (!s.users[0] || !(await api.canPostAs())) return null
      const p = await api.person(s.users[0]).catch(() => ({ name: '', image: '' }))
      const username = s.name !== 'You' ? s.name : p.name || s.name
      return { username, ...(p.image ? { iconUrl: p.image } : {}) }
    })().catch((err: Error) => {
      this.d.log?.(`slack bridge: can't post as him: ${err.message}`)
      this.him = null // try again on his next message
      return null
    })
    return this.him
  }

  // ---------- 👀 and ⚠️ ----------

  /** The chat is idle: his messages that got a reply lose their 👀. */
  private async settle() {
    const done = this.state.pending.filter((p) => p.replied)
    if (!done.length || !this.api) return
    this.state.pending = this.state.pending.filter((p) => !p.replied)
    this.save()
    for (const p of done) await this.unreact(p.ts, EYES)
  }

  /** A turn failed: what was waiting gets ⚠️ instead of 👀 (the chat's own error line is mirrored as usual). */
  private async failed() {
    const all = this.state.pending.map((p) => p.ts)
    if (all.length) await this.fail(all)
  }

  private async fail(ts: string[], line?: string) {
    this.state.pending = this.state.pending.filter((p) => !ts.includes(p.ts))
    this.save()
    for (const t of ts) {
      await this.unreact(t, EYES)
      await this.react(t, WARN)
    }
    if (line && this.api && this.s) await this.api.post(this.s.channel, `:warning: ${line.replace(/\s+/g, ' ').slice(0, 300)}`).catch(() => undefined)
  }

  private async react(ts: string, emoji: string) {
    await this.api?.react(this.s!.channel, ts, emoji).catch((err: Error) => this.d.log?.(`slack bridge: ${err.message}`))
  }

  private async unreact(ts: string, emoji: string) {
    await this.api?.unreact(this.s!.channel, ts, emoji).catch((err: Error) => this.d.log?.(`slack bridge: ${err.message}`))
  }

  private remember(messageId: string, ts: string) {
    this.state.posted = [...this.state.posted.filter(([id]) => id !== messageId), [messageId, ts] as [string, string]].slice(-1000)
    this.save()
  }

  private save() {
    try {
      this.d.store.write(this.state)
    } catch (err) {
      this.d.log?.(`slack bridge: couldn't save its state: ${(err as Error).message}`)
    }
  }
}

/** The Assistant chat of these conversations, as the bridge sees it. */
export function bridgedAssistant(c: Conversations): BridgedChat {
  return {
    on(event: 'message' | 'busy' | 'failed' | 'silent', fn: (x: any) => void) {
      if (event === 'message') c.on('message', (e: { chatId: string; message: Message }) => e.chatId === ASSISTANT_ID && fn(e.message))
      if (event === 'busy') c.on('busy', (e: { chatId: string; busy: boolean }) => e.chatId === ASSISTANT_ID && fn(e.busy))
      if (event === 'failed') c.on('turn_failed', (e: { chatId: string }) => e.chatId === ASSISTANT_ID && fn(undefined))
      if (event === 'silent') c.on('silent', (e: { chatId: string }) => e.chatId === ASSISTANT_ID && fn(undefined))
    },
    busy: () => c.get(ASSISTANT_ID).busy,
    send: (text, ids) => c.send(ASSISTANT_ID, text, ids, 'slack'),
    upload: (name, content) => c.upload(ASSISTANT_ID, name, (async function* () { yield content })()),
    file: (id) => c.attachment(ASSISTANT_ID, id),
  }
}
