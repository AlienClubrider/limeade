// Slack itself, for the Slack bridge: its Web API over fetch with the bot token, and Socket Mode (one WebSocket,
// opened with the app token) for the events. No Slack SDK. Every event is acked at once; after a restart the
// channel's history since the last message seen fills in what came while the hub was down.

import { readFile } from 'node:fs/promises'
import type { SlackApi } from '../ports.ts'
import type { Persona, SlackEvent } from '../domain/slack.ts'

/** What the adapter needs of a WebSocket (Node's built-in one; tests give a fake). */
export interface SocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (e: { data?: unknown }) => void): void
}

const MAX_FILE_BYTES = 20 * 1024 * 1024

export class SlackWeb implements SlackApi {
  private o: {
    botToken: string
    appToken: string
    /** The bridged channel, for catching up on its history. */
    channel: string
    api?: string
    /** His own Slack session file ({ token: xoxc-…, cookie: xoxd-…, user_id }), read on each post as him. */
    sessionFile?: string
    socket?: (url: string) => SocketLike
    log?: (line: string) => void
  }
  private ws: SocketLike | null = null
  private queue: SlackEvent[] = []
  private wake: (() => void) | null = null
  private cursor: string | null = null
  private closed = false

  constructor(o: SlackWeb['o']) {
    this.o = o
  }

  async events(cursor: string | null, timeoutS: number, signal: AbortSignal) {
    if (this.closed) throw new Error('closed')
    if (!this.ws) {
      this.cursor = this.cursor ?? cursor
      await this.connect()
      if (this.cursor) await this.catchUp(this.cursor)
    }
    if (!this.queue.length) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          this.wake = null
          resolve()
        }
        const timer = setTimeout(done, timeoutS * 1000)
        signal.addEventListener('abort', done, { once: true })
        this.wake = done
      })
    }
    const events = this.queue.splice(0)
    for (const e of events) if (e.type === 'message' && (!this.cursor || Number(e.ts) > Number(this.cursor))) this.cursor = e.ts
    return { cursor: this.cursor, events }
  }

  close(): void {
    this.closed = true
    this.ws?.close()
    this.ws = null
    this.wake?.()
  }

  async post(channel: string, text: string, blocks?: unknown[], as?: Persona) {
    const r = await this.web('chat.postMessage', {
      channel, text,
      ...(blocks ? { blocks: JSON.stringify(blocks) } : {}),
      ...(as ? { username: as.username, ...(as.iconUrl ? { icon_url: as.iconUrl } : {}) } : {}),
    })
    return String(r.ts)
  }

  async postAsUser(channel: string, text: string, userId: string) {
    let session: Record<string, unknown>
    try {
      session = JSON.parse(await readFile(this.o.sessionFile ?? '', 'utf8')) as Record<string, unknown>
    } catch {
      return null // no session here: the bot posts instead
    }
    const { token, cookie } = session
    if (session.user_id !== userId || typeof token !== 'string' || !token.startsWith('xoxc-') || typeof cookie !== 'string' || !cookie) return null
    try {
      const res = await fetch(`${this.o.api ?? 'https://slack.com/api'}/chat.postMessage`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Cookie: `d=${cookie}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ channel, text }),
        signal: AbortSignal.timeout(30_000),
      })
      const r = (await res.json().catch(() => ({}))) as Record<string, any>
      if (r.ok && r.ts) return String(r.ts)
      this.o.log?.(`slack bridge: his session couldn't post (${String(r.error ?? `HTTP ${res.status}`)}); the bot posts instead`)
    } catch (err) {
      this.o.log?.(`slack bridge: his session couldn't post (${(err as Error).message}); the bot posts instead`)
    }
    return null
  }

  async canPostAs() {
    return (await this.scopes()).includes('chat:write.customize')
  }

  async person(userId: string) {
    const u = (await this.web('users.info', { user: userId })).user as Record<string, any>
    const p = (u?.profile ?? {}) as Record<string, any>
    return { name: String(p.display_name || p.real_name || u?.name || ''), image: String(p.image_192 || p.image_72 || '') }
  }

  /** The bot token's scopes, as Slack lists them on auth.test. */
  private async scopes(): Promise<string[]> {
    const res = await fetch(`${this.o.api ?? 'https://slack.com/api'}/auth.test`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.o.botToken}` }, signal: AbortSignal.timeout(30_000),
    })
    return (res.headers.get('x-oauth-scopes') ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  }

  async update(channel: string, ts: string, text: string, blocks?: unknown[]) {
    await this.web('chat.update', { channel, ts, text, ...(blocks ? { blocks: JSON.stringify(blocks) } : {}) })
  }

  async react(channel: string, ts: string, emoji: string) {
    await this.web('reactions.add', { channel, timestamp: ts, name: emoji }).catch((err: Error) => {
      if (!/already_reacted/.test(err.message)) throw err
    })
  }

  async unreact(channel: string, ts: string, emoji: string) {
    await this.web('reactions.remove', { channel, timestamp: ts, name: emoji }).catch((err: Error) => {
      if (!/no_reaction/.test(err.message)) throw err
    })
  }

  async upload(channel: string, filename: string, content: Buffer) {
    const slot = await this.web('files.getUploadURLExternal', { filename, length: String(content.length) })
    const put = await fetch(String(slot.upload_url), { method: 'POST', body: new Uint8Array(content), signal: AbortSignal.timeout(120_000) })
    if (!put.ok) throw new Error(`Slack refused the file (HTTP ${put.status})`)
    await this.web('files.completeUploadExternal', { files: JSON.stringify([{ id: slot.file_id, title: filename }]), channel_id: channel })
  }

  async file(fileId: string) {
    const info = (await this.web('files.info', { file: fileId })).file as Record<string, any>
    if (Number(info.size) > MAX_FILE_BYTES) throw new Error(`${info.name} is over 20 MB`)
    const res = await fetch(String(info.url_private_download ?? info.url_private), {
      headers: { Authorization: `Bearer ${this.o.botToken}` }, signal: AbortSignal.timeout(120_000),
    })
    // A sign-in page instead of the file: the token can't read files.
    if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('text/html')) throw new Error(`couldn't download ${info.name} from Slack`)
    return { name: String(info.name ?? 'file'), mimetype: String(info.mimetype ?? 'application/octet-stream'), content: Buffer.from(await res.arrayBuffer()) }
  }

  // ---------- Socket Mode ----------

  /** Opens the WebSocket and waits for Slack's hello. */
  private async connect() {
    const { url } = await this.web('apps.connections.open', {}, this.o.appToken)
    const ws = (this.o.socket ?? ((u) => new WebSocket(u) as unknown as SocketLike))(String(url))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Slack's Socket Mode didn't say hello")), 15_000)
      ws.addEventListener('message', (e) => {
        let env: Record<string, any>
        try {
          env = JSON.parse(String(e.data))
        } catch {
          return
        }
        if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }))
        if (env.type === 'hello') {
          clearTimeout(timer)
          resolve()
        } else if (env.type === 'disconnect') {
          ws.close()
        } else {
          this.take(slackEvents(env))
        }
      })
      ws.addEventListener('close', () => {
        clearTimeout(timer)
        reject(new Error('Slack closed the connection'))
        if (this.ws === ws) this.ws = null
        this.wake?.()
      })
      ws.addEventListener('error', () => undefined)
    })
    this.ws = ws
  }

  /** Messages in the channel since `oldest` that came while nobody listened. */
  private async catchUp(oldest: string) {
    const r = await this.web('conversations.history', { channel: this.o.channel, oldest, limit: '100' })
    const messages = (r.messages as Record<string, any>[] | undefined) ?? []
    this.take(messages.reverse().map((m) => messageEvent({ ...m, channel: this.o.channel })).filter((e): e is SlackEvent => !!e))
  }

  private take(events: SlackEvent[]) {
    if (!events.length) return
    this.queue.push(...events)
    this.wake?.()
  }

  /** One Web API method (form-encoded); its answer, or an error with Slack's reason ("not_in_channel"). */
  private async web(method: string, args: Record<string, string>, token = this.o.botToken): Promise<Record<string, any>> {
    const res = await fetch(`${this.o.api ?? 'https://slack.com/api'}/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(args),
      signal: AbortSignal.timeout(30_000),
    })
    if (res.status === 429) throw new Error(`Slack ${method}: rate limited`)
    const r = (await res.json().catch(() => ({}))) as Record<string, any>
    if (!r.ok) throw new Error(`Slack ${method}: ${String(r.error ?? `HTTP ${res.status}`)}`)
    return r
  }
}

/** The events in one Socket Mode envelope that the bridge may act on: people's messages, and button taps. */
export function slackEvents(env: Record<string, any>): SlackEvent[] {
  if (env.type === 'events_api') {
    const e = messageEvent(env.payload?.event ?? {})
    return e ? [e] : []
  }
  if (env.type === 'interactive' && env.payload?.type === 'block_actions') {
    const p = env.payload
    const ts = String(p.container?.message_ts ?? p.message?.ts ?? '')
    return (p.actions ?? []).map((a: Record<string, any>) => ({
      id: `tap:${ts}:${a.action_ts}`, type: 'interaction', channel: String(p.channel?.id ?? p.container?.channel_id ?? ''),
      user: String(p.user?.id ?? ''), ts, item_ts: ts, action_id: String(a.action_id ?? ''), value: String(a.value ?? ''),
    }))
  }
  return []
}

/** A person's message (not a bot's, an edit or a join line); its id is the same live and from history. */
export function messageEvent(e: Record<string, any>): SlackEvent | null {
  if (e.type !== 'message' || e.bot_id || !e.user || (e.subtype && e.subtype !== 'file_share')) return null
  return {
    id: `msg:${e.channel}:${e.ts}`, type: 'message', channel: String(e.channel), user: String(e.user), ts: String(e.ts),
    ...(e.thread_ts && e.thread_ts !== e.ts ? { thread_ts: String(e.thread_ts) } : {}),
    text: String(e.text ?? ''),
    ...(Array.isArray(e.files) && e.files.length
      ? { files: e.files.map((f: Record<string, any>) => ({ id: String(f.id), name: String(f.name ?? 'file'), mimetype: String(f.mimetype ?? ''), size: Number(f.size ?? 0) })) }
      : {}),
  }
}
