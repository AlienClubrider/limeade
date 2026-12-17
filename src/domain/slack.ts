// The Slack bridge's rules: which Slack events count as his, and how an Assistant-chat message reads in Slack
// (mrkdwn, split to Slack's size, options as buttons). Plain code, no model calls. Pure: no I/O.

import type { Message } from './chat.ts'

/** Settings › Slack. Off until he turns it on. The tokens live in the hub's secret store, the rest in its settings. */
export interface SlackSettings {
  on: boolean
  /** The Slack app's bot token (xoxb-…): posts, reactions, files. */
  botToken: string
  /** Its app-level token (xapp-…, connections:write): Socket Mode, how Slack's events reach the hub. */
  appToken: string
  /** The channel the Assistant chat is mirrored into. */
  channel: string
  /** Slack user ids whose messages there count as his; everyone else is ignored. */
  users: string[]
  /** How his Limeade-typed messages are labelled in Slack ("<name> (in Limeade): …"). */
  name: string
  /** Local files under `filesDir` are linked as `filesUrl` + the rest of the path (a folder served on the web). */
  filesDir: string
  filesUrl: string
  /** His own signed-in Slack session (slack-session-mcp's session.json). When it's there, his Limeade-typed
   * messages post as him, so Slack doesn't notify him of his own words; else the bot posts them. */
  sessionFile: string
}

/** Where slack-session-mcp keeps his session, unless Settings says otherwise. */
export const SLACK_SESSION_FILE = '~/.config/slack-session-mcp/session.json'

const KEYS = {
  on: 'slackOn', channel: 'slackChannel', users: 'slackUsers', name: 'slackName', filesDir: 'slackFilesDir', filesUrl: 'slackFilesUrl', sessionFile: 'slackSessionFile',
} as const
/** The tokens' names in the secret store. */
export const SLACK_SECRETS = { botToken: 'LIMEADE_SLACK_BOT_TOKEN', appToken: 'LIMEADE_SLACK_APP_TOKEN' } as const

export function slackSettings(kv: Readonly<Record<string, string>>, secrets: Readonly<Record<string, string | null | undefined>>): SlackSettings {
  return {
    on: kv[KEYS.on] === 'on',
    botToken: secrets[SLACK_SECRETS.botToken] ?? '',
    appToken: secrets[SLACK_SECRETS.appToken] ?? '',
    channel: kv[KEYS.channel] ?? '',
    users: (kv[KEYS.users] ?? '').split(',').map((u) => u.trim()).filter(Boolean),
    name: kv[KEYS.name] || 'You',
    filesDir: kv[KEYS.filesDir] ?? '',
    filesUrl: kv[KEYS.filesUrl] ?? '',
    sessionFile: kv[KEYS.sessionFile] || SLACK_SESSION_FILE,
  }
}

/** The settings as Settings shows them: whether each token is set, never the token. */
export function slackSettingsShown(s: SlackSettings) {
  const { botToken, appToken, ...rest } = s
  return { ...rest, botToken: !!botToken, appToken: !!appToken }
}

/**
 * A Settings change (PUT /settings { slack: {...} }): the settings to store, and the tokens for the secret store
 * ('' removes one). Throws a plain reason when it's wrong.
 */
export function slackSettingsPatch(body: unknown): { settings: Record<string, string>; secrets: Record<string, string> } {
  if (!body || typeof body !== 'object') throw new Error('slack must be an object')
  const b = body as Record<string, unknown>
  const out: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  const text = (k: string, max = 300) => {
    const v = b[k]
    if (v === undefined) return undefined
    if (typeof v !== 'string' || v.length > max) throw new Error(`${k} must be text of at most ${max} characters`)
    return v.trim()
  }
  if (b.on !== undefined) {
    if (typeof b.on !== 'boolean') throw new Error('on must be true or false')
    out[KEYS.on] = b.on ? 'on' : 'off'
  }
  for (const k of ['channel', 'name', 'filesDir', 'filesUrl', 'sessionFile'] as const) {
    const v = text(k)
    if (v !== undefined) out[KEYS[k]] = v
  }
  if (b.users !== undefined) {
    const list = Array.isArray(b.users) ? b.users : typeof b.users === 'string' ? b.users.split(',') : null
    if (!list || list.some((u) => typeof u !== 'string')) throw new Error('users must be Slack user ids')
    const ids = list.map((u) => (u as string).trim()).filter(Boolean)
    if (ids.some((u) => !/^[UW][A-Z0-9]{2,30}$/.test(u))) throw new Error('users must be Slack user ids like U0123ABCD')
    out[KEYS.users] = ids.join(',')
  }
  if (out[KEYS.channel] && !/^[CGD][A-Z0-9]{2,30}$/.test(out[KEYS.channel]!)) throw new Error('channel must be a Slack channel id like C0123ABCD')
  if (out[KEYS.filesUrl] && !/^https?:\/\/\S+$/.test(out[KEYS.filesUrl]!)) throw new Error('filesUrl must be a web address')
  const bot = text('botToken', 500)
  if (bot !== undefined) {
    if (bot && !/^xoxb-[\w-]+$/.test(bot)) throw new Error('The bot token starts with xoxb-')
    secrets[SLACK_SECRETS.botToken] = bot
  }
  const app = text('appToken', 500)
  if (app !== undefined) {
    if (app && !/^xapp-[\w-]+$/.test(app)) throw new Error('The app token starts with xapp-')
    secrets[SLACK_SECRETS.appToken] = app
  }
  return { settings: out, secrets }
}

/** What's missing before the bridge can run, or null. */
export function slackProblem(s: SlackSettings): string | null {
  const missing = [!s.botToken && 'bot token', !s.appToken && 'app token', !s.channel && 'channel', !s.users.length && 'your Slack user id'].filter(Boolean)
  return missing.length ? `Needs ${missing.join(', ')}` : null
}

// ---------- Slack -> Limeade ----------

/** One Slack event the bridge may act on (adapters/slack-web.ts makes them from Socket Mode and channel history). */
export interface SlackEvent {
  id: string
  type: 'message' | 'reaction_added' | 'reaction_removed' | 'interaction' | string
  channel: string
  user: string
  ts: string
  thread_ts?: string
  text?: string
  files?: { id: string; name: string; mimetype: string; url_private?: string; size: number }[]
  reaction?: string
  item_ts?: string
  action_id?: string
  value?: string
  response_url?: string
}

/** Option buttons the bridge posts carry this action id prefix; other apps' buttons are ignored. */
export const OPTION_ACTION = 'limeade_option_'

/** What an event is to the bridge: his message, his tap on an option, or nothing (not his, not here, not ours). */
export function eventKind(e: SlackEvent, s: SlackSettings): 'message' | 'choice' | null {
  if (e.channel !== s.channel || !s.users.includes(e.user)) return null
  if (e.type === 'message' && !e.thread_ts && ((e.text ?? '').trim() || e.files?.length)) return 'message'
  if (e.type === 'interaction' && e.action_id?.startsWith(OPTION_ACTION) && e.value) return 'choice'
  return null
}

/** Slack's message text as he typed it: links, mentions and entities back to plain text. */
export function fromSlackText(text: string): string {
  return text
    .replace(/<([^<>|]+)\|([^<>]+)>/g, (_, target: string, label: string) => (target.startsWith('@') || target.startsWith('#') ? `${target[0]}${label}` : label === target.replace(/^(mailto:|https?:\/\/)/, '') || label === target ? label : `${label} (${target})`))
    .replace(/<(https?:[^<>]+|mailto:[^<>]+)>/g, (_, url: string) => url.replace(/^mailto:/, ''))
    .replace(/<([@#])([A-Z0-9]+)>/g, '$1$2')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .trim()
}

// ---------- Limeade -> Slack ----------

/** Slack's limit for one message is 4,000 characters; a little under it leaves room for a mention. */
export const SLACK_MAX = 3900
/** A section block's text holds at most 3,000. */
const SECTION_MAX = 3000

/** A local path as Slack shows it: a web link when it's under the shared folder, else the path itself. */
export function fileLink(path: string, s: Pick<SlackSettings, 'filesDir' | 'filesUrl'>, home: string): string {
  const full = path.startsWith('~/') ? `${home}${path.slice(1)}` : path
  const dir = (s.filesDir.startsWith('~/') ? `${home}${s.filesDir.slice(1)}` : s.filesDir).replace(/\/+$/, '')
  if (!dir || !s.filesUrl || !full.startsWith(`${dir}/`)) return path
  const rest = full.slice(dir.length + 1).split('/').map(encodeURIComponent).join('/')
  return `<${s.filesUrl.replace(/\/+$/, '')}/${rest}|${path.split('/').pop()}>`
}

/** How a local path shows in Slack: a Slack link or plain text, or null when the file goes along as an upload
 * (then only its link text, or its name, shows). */
export type FileLink = (path: string) => string | null

/** Never sent along: settings, keys and anything named like a secret. */
const SECRET_NAME = /key|token|secret|\.env/i

/**
 * Whether a local file (its real, absolute path) may be uploaded into Slack with a reply: under his home or
 * /tmp, and not his settings, keys or anything named like a secret.
 */
export function mayUpload(full: string, home: string): boolean {
  const h = home.replace(/\/+$/, '')
  if (!full.startsWith(`${h}/`) && !full.startsWith('/tmp/')) return false
  if ([`${h}/.config/`, `${h}/.ssh/`].some((d) => full.startsWith(d))) return false
  if (full.startsWith(`${h}/.claude/`) && full.endsWith('.json')) return false
  return !SECRET_NAME.test(full.split('/').pop() ?? '')
}

const escape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const LOCAL_PATH = /(^|[\s(])((?:~|\/home|\/Users|\/tmp)\/[^\s)<>`'"]+[^\s)<>`'".,;:!?])/g

/** Markdown (as the Assistant writes it) as Slack mrkdwn. Code stays as it is; local file paths become links. */
export function toMrkdwn(md: string, link: FileLink): string {
  const out: string[] = []
  let fence = false
  for (const raw of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence
      out.push('```')
      continue
    }
    if (fence) {
      out.push(escape(raw))
      continue
    }
    out.push(mrkdwnLine(raw, link))
  }
  if (fence) out.push('```')
  return out.join('\n')
}

function mrkdwnLine(line: string, link: FileLink): string {
  // Inline code is kept apart so nothing inside it changes.
  const codes: string[] = []
  const keep = (s: string) => `\u0000${codes.push(s) - 1}\u0000`
  let t = line.replace(/`([^`\n]+)`/g, (_, c: string) => keep(`\`${escape(c)}\``))
  // Markdown links: web links as Slack links, local files through `link`.
  t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label: string, target: string) => {
    if (/^(https?:|mailto:)/.test(target)) return keep(`<${target}|${escape(label)}>`)
    const l = link(target)
    if (l === null) return keep(escape(label))
    return keep(l.startsWith('<') ? l.replace(/\|[^>]*>$/, `|${escape(label)}>`) : `${escape(label)} (${escape(target)})`)
  })
  t = t.replace(/https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g, (url) => keep(`<${url}>`))
  t = t.replace(LOCAL_PATH, (_, pre: string, path: string) => {
    const l = link(path)
    return `${pre}${keep(l === null ? escape(path.split('/').pop()!) : l.startsWith('<') ? l : escape(path))}`
  })
  t = escape(t)
  const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(t)
  if (heading) t = `\u0001${heading[1]!.replace(/\*\*/g, '')}\u0001`
  t = t.replace(/^(\s*)[-*+]\s+/, '$1• ')
  t = t.replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, (_, _m, inner: string) => `\u0001${inner}\u0001`)
  t = t.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1_$2_')
  t = t.replace(/~~(?=\S)([^\n]*?\S)~~/g, '~$1~')
  t = t.replace(/\u0001/g, '*')
  return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)]!)
}

/** Text cut into pieces Slack takes, at paragraph, line or word ends; a code block cut in two is closed and reopened. */
export function splitText(text: string, max = SLACK_MAX): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > max) {
    const room = max - 4 // for a closing ```
    const window = rest.slice(0, room)
    let at = Math.max(window.lastIndexOf('\n\n'), -1)
    if (at < room / 2) at = window.lastIndexOf('\n')
    if (at < room / 2) at = window.lastIndexOf(' ')
    if (at < room / 2) at = room
    let head = rest.slice(0, at).trimEnd()
    rest = rest.slice(at).replace(/^\s+/, '')
    if ((head.match(/^```/gm)?.length ?? 0) % 2 === 1) {
      head += '\n```'
      rest = `\`\`\`\n${rest}`
    }
    parts.push(head)
  }
  if (rest.trim()) parts.push(rest)
  return parts
}

/** A worker's ask ("Question? Options: A | B"): the question, and the options to show as buttons. */
export function readOptions(text: string): { text: string; options: string[] } {
  const m = /(^|\s)Options:\s*([^\n]+?)\s*$/.exec(text)
  if (!m) return { text, options: [] }
  const options = m[2]!.split(' | ').map((o) => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > 10 || options.some((o) => o.length > 150)) return { text, options: [] }
  return { text: text.slice(0, m.index).trimEnd(), options }
}

/** What one Assistant-chat message posts in Slack: its pieces, the options on the last one, and files to upload. */
export interface Outgoing {
  parts: string[]
  options: string[]
  /** His Limeade uploads, by id, to send along. */
  files: string[]
  /** Who it's from in Slack: him (posted under his name and picture, so it isn't folded into the Assistant's
   * posts), an event line (a small grey context block, like Limeade's), or the Assistant. */
  from: 'him' | 'event' | 'assistant'
}

/** How his Limeade-typed messages can look in Slack: under his own name and picture when the bot may do that. */
export interface Persona {
  username: string
  iconUrl?: string
}

/**
 * An Assistant-chat message as Slack messages, or null when it isn't mirrored (his own message from Slack,
 * an empty one). Replies that would buzz in Limeade (not [quiet]) @mention him, so Slack notifies him.
 * His Limeade messages carry the "<name> (in Limeade):" label only when they can't be posted under his name.
 */
export function outgoing(m: Message, s: SlackSettings, link: FileLink, asHim = false): Outgoing | null {
  if (m.via === 'slack') return null
  const files = m.role === 'user' ? (m.attachments ?? []).map((a) => a.id) : []
  let text = m.text.trim()
  if (!text && !files.length) return null
  let options: string[] = []
  if (m.role === 'assistant' || m.role === 'event') ({ text, options } = readOptions(text))
  let body = text ? toMrkdwn(text, link) : ''
  if (m.role === 'user' && !asHim) body = `*${escape(s.name)} (in Limeade):* ${body}`.trimEnd()
  if (m.role === 'error') body = `:warning: ${body}`
  const parts = splitText(body, m.role === 'event' ? SECTION_MAX : SLACK_MAX)
  if (m.role === 'assistant' && !m.quiet && s.users[0] && !s.channel.startsWith('D')) parts[0] = `<@${s.users[0]}> ${parts[0] ?? ''}`.trimEnd()
  const from = m.role === 'user' ? (asHim ? 'him' : 'assistant') : m.role === 'event' ? 'event' : 'assistant'
  return { parts, options, files, from }
}

/** An event line as Slack shows it: a small grey context block, like Limeade's event line. */
export function eventBlocks(text: string): unknown[] {
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }]
}

/** A message with option buttons: its text in sections, then one button per option. */
export function optionBlocks(text: string, options: readonly string[]): unknown[] {
  return [
    ...sections(text),
    { type: 'actions', elements: options.map((o, i) => ({ type: 'button', text: { type: 'plain_text', text: o.slice(0, 75) }, action_id: `${OPTION_ACTION}${i}`, value: o.slice(0, 2000) })) },
  ]
}

/** The same message once he has picked: the buttons give way to his answer. */
export function chosenBlocks(text: string, choice: string): unknown[] {
  return [...sections(text), { type: 'context', elements: [{ type: 'mrkdwn', text: `Answered: *${escape(choice)}*` }] }]
}

function sections(text: string): unknown[] {
  return text ? splitText(text, SECTION_MAX).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } })) : []
}
