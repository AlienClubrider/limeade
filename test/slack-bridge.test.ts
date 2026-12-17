import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Conversations } from '../src/app/conversations.ts'
import { SlackBridge, bridgedAssistant, type BridgeState, type BridgedChat } from '../src/app/slack-bridge.ts'
import { SlackWeb, messageEvent, slackEvents, type SocketLike } from '../src/adapters/slack-web.ts'
import { UploadFiles } from '../src/adapters/upload-files.ts'
import {
  chosenBlocks, eventBlocks, eventKind, fileLink, fromSlackText, mayUpload, optionBlocks, outgoing, readOptions, slackProblem, slackSettings,
  slackSettingsPatch, slackSettingsShown, splitText, toMrkdwn, SLACK_SECRETS, type Persona, type SlackEvent, type SlackSettings,
} from '../src/domain/slack.ts'
import type { Chat, Message } from '../src/domain/chat.ts'
import type { SlackApi } from '../src/ports.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const ME = 'U0ME'
const CH = 'C0CHAN'
const settings = (over: Partial<SlackSettings> = {}): SlackSettings => ({
  on: true, botToken: 'xoxb-1', appToken: 'xapp-1', channel: CH, users: [ME], name: 'Sam',
  filesDir: '/Users/me/share', filesUrl: 'https://files.example.com', sessionFile: '', ...over,
})
const msg = (over: Partial<Message>): Message => ({ id: 'm1', at: '', role: 'assistant', source: 'chat', text: 'hi', ...over })
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 200 && !cond(); i++) await wait(5)
  assert.ok(cond(), `timed out waiting for ${what}`)
}

// ---------- rules ----------

test('markdown reads as Slack mrkdwn: bold, italics, links, headings, lists; code untouched', () => {
  const link = (p: string) => p
  assert.equal(toMrkdwn('**Done** and *quick*', link), '*Done* and _quick_')
  assert.equal(toMrkdwn('# Title', link), '*Title*')
  assert.equal(toMrkdwn('- one\n- two', link), '• one\n• two')
  assert.equal(toMrkdwn('see [the PR](https://x.io/1) now', link), 'see <https://x.io/1|the PR> now')
  assert.equal(toMrkdwn('a < b & c', link), 'a &lt; b &amp; c')
  assert.equal(toMrkdwn('`**x**` stays', link), '`**x**` stays')
  assert.equal(toMrkdwn('```ts\nconst a = 1 < 2\n```', link), '```\nconst a = 1 &lt; 2\n```')
  assert.equal(toMrkdwn('~~old~~', link), '~old~')
})

test('local files link to the shared folder on the web when they are in it, else stay a plain path', () => {
  const s = settings()
  const link = (p: string) => fileLink(p, s, '/Users/me')
  assert.equal(link('/Users/me/share/a b.png'), '<https://files.example.com/a%20b.png|a b.png>')
  assert.equal(link('~/share/x/y.html'), '<https://files.example.com/x/y.html|y.html>')
  assert.equal(link('/Users/me/dev/z.ts'), '/Users/me/dev/z.ts')
  assert.equal(toMrkdwn('Shot: /Users/me/share/s.png.', link), 'Shot: <https://files.example.com/s.png|s.png>.')
  assert.equal(toMrkdwn('[the mockup](~/share/m.png)', link), '<https://files.example.com/m.png|the mockup>')
  assert.equal(toMrkdwn('[notes](/Users/me/notes.md)', link), 'notes (/Users/me/notes.md)')
  assert.equal(fileLink('/Users/me/share/a.png', { filesDir: '', filesUrl: '' }, '/Users/me'), '/Users/me/share/a.png')
})

test('a local file that goes along as an upload shows only its link text or name, never the path', () => {
  const link = (p: string) => (p.endsWith('.md') ? null : p)
  assert.equal(toMrkdwn('[Open the summary](/Users/me/notes/s.md)', link), 'Open the summary')
  assert.equal(toMrkdwn('Saved to ~/notes/s.md.', link), 'Saved to s.md.')
  assert.equal(toMrkdwn('[log](/Users/me/x.log)', link), 'log (/Users/me/x.log)')
})

test('only files under his home or /tmp may be uploaded, never settings, keys or secret-named files', () => {
  const h = '/Users/me'
  for (const ok of ['/Users/me/personal/videos/a.md', '/tmp/x/shot.png', '/Users/me/.claude/notes.md']) assert.equal(mayUpload(ok, h), true, ok)
  for (const no of ['/etc/passwd', '/Users/other/a.md', '/Users/me/.config/op-token', '/Users/me/.ssh/id_ed25519.pub',
    '/Users/me/.claude/settings.json', '/Users/me/.claude/x/.credentials.json', '/Users/me/dev/app/.env', '/Users/me/dev/app/.env.local',
    '/tmp/api-key.txt', '/Users/me/TOKEN.md', '/Users/me/client_secret.json', '/Users/mex/a.md']) assert.equal(mayUpload(no, h), false, no)
})

test('long messages split under Slack\'s limit at paragraph ends, code blocks closed and reopened', () => {
  const para = 'word '.repeat(300).trim()
  const parts = splitText([para, para, para, para].join('\n\n'))
  assert.ok(parts.length >= 2)
  assert.ok(parts.every((p) => p.length <= 3900))
  assert.equal(parts.join('\n\n').replace(/\s+/g, ' '), [para, para, para, para].join(' '))
  const code = splitText('```\n' + 'line\n'.repeat(1500) + '```')
  assert.ok(code.length >= 2)
  for (const p of code) assert.equal((p.match(/```/g) ?? []).length % 2, 0, 'each piece has whole code blocks')
  assert.deepEqual(splitText('short'), ['short'])
})

test('a worker\'s ask with options becomes the question and buttons', () => {
  assert.deepEqual(readOptions('[deploy] Ship it now? Options: Yes | Wait till Monday'), { text: '[deploy] Ship it now?', options: ['Yes', 'Wait till Monday'] })
  assert.deepEqual(readOptions('No options here'), { text: 'No options here', options: [] })
  assert.deepEqual(readOptions('Options: only one').options, [])
  const blocks = optionBlocks('Ship?', ['Yes', 'No']) as any[]
  assert.equal(blocks[0].text.text, 'Ship?')
  assert.deepEqual(blocks[1].elements.map((b: any) => [b.action_id, b.value]), [['limeade_option_0', 'Yes'], ['limeade_option_1', 'No']])
  const chosen = chosenBlocks('Ship?', 'Yes') as any[]
  assert.equal(chosen.length, 2)
  assert.match(chosen[1].elements[0].text, /Answered: \*Yes\*/)
})

test('what each chat message posts: his Limeade messages labelled, buzzing replies mention him, quiet ones and his Slack ones not', () => {
  const s = settings()
  const link = (p: string) => p
  assert.deepEqual(outgoing(msg({ role: 'user', text: 'hello' }), s, link)?.parts, ['*Sam (in Limeade):* hello'])
  assert.equal(outgoing(msg({ role: 'user', text: 'from slack', via: 'slack' }), s, link), null)
  assert.deepEqual(outgoing(msg({ text: 'Done: **live**' }), s, link)?.parts, [`<@${ME}> Done: *live*`])
  assert.deepEqual(outgoing(msg({ text: 'Started it', quiet: true }), s, link)?.parts, ['Started it'])
  assert.deepEqual(outgoing(msg({ text: 'Done: **live**' }), { ...s, channel: 'D0DM' }, link)?.parts, ['Done: *live*'])
  assert.deepEqual(outgoing(msg({ role: 'error', text: 'That didn\'t work: x' }), s, link)?.parts, [':warning: That didn\'t work: x'])
  assert.equal(outgoing(msg({ text: '  ' }), s, link), null)
  const files = outgoing(msg({ role: 'user', text: '', attachments: [{ id: 'f1', name: 'a.png', type: 'image/png', size: 3 }] }), s, link)
  assert.deepEqual(files?.files, ['f1'])
  assert.deepEqual(outgoing(msg({ text: 'Pick? Options: A | B' }), s, link)?.options, ['A', 'B'])
})

test('his Limeade messages post as him when they can (no label), and event lines as grey context blocks', () => {
  const s = settings()
  const link = (p: string) => p
  const his = outgoing(msg({ role: 'user', text: 'hello' }), s, link, true)
  assert.deepEqual([his?.parts, his?.from], [['hello'], 'him'])
  assert.equal(outgoing(msg({ role: 'user', text: 'hello' }), s, link)?.from, 'assistant')
  const ev = outgoing(msg({ role: 'event', text: 'worker · fix started: **done**' }), s, link)
  assert.deepEqual([ev?.parts, ev?.from], [['worker · fix started: *done*'], 'event'])
  assert.deepEqual(eventBlocks('x'), [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'x' }] }])
  assert.equal(outgoing(msg({ text: 'hi', quiet: true }), s, link)?.from, 'assistant')
})

test('only his messages in the bridged channel count; threads, other channels and other people are ignored', () => {
  const s = settings()
  const e = (over: Partial<SlackEvent>): SlackEvent => ({ id: 'e', type: 'message', channel: CH, user: ME, ts: '1.1', text: 'hi', ...over })
  assert.equal(eventKind(e({}), s), 'message')
  assert.equal(eventKind(e({ user: 'U0OTHER' }), s), null)
  assert.equal(eventKind(e({ channel: 'C0ELSE' }), s), null)
  assert.equal(eventKind(e({ thread_ts: '1.0' }), s), null)
  assert.equal(eventKind(e({ text: '', files: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 1 }] }), s), 'message')
  assert.equal(eventKind(e({ type: 'interaction', action_id: 'limeade_option_0', value: 'Yes' }), s), 'choice')
  assert.equal(eventKind(e({ type: 'interaction', action_id: 'other_app', value: 'Yes' }), s), null)
  assert.equal(eventKind(e({ type: 'reaction_added' }), s), null)
})

test('Slack text comes back as he typed it', () => {
  assert.equal(fromSlackText('see <https://x.io|x.io> &amp; <https://y.io/a|this> &lt;3'), 'see x.io & this (https://y.io/a) <3')
  assert.equal(fromSlackText('hey <@U123> in <#C1|general>'), 'hey @U123 in #general')
})

test('settings: off by default, tokens go to the secret store and are never shown, ids are checked', () => {
  const s = slackSettings({}, {})
  assert.equal(s.on, false)
  assert.match(slackProblem(s)!, /bot token, app token, channel, your Slack user id/)
  const p = slackSettingsPatch({ on: true, botToken: 'xoxb-1-2', appToken: 'xapp-1-a', channel: CH, users: 'U0ME, U0TWO' })
  assert.deepEqual(p.secrets, { [SLACK_SECRETS.botToken]: 'xoxb-1-2', [SLACK_SECRETS.appToken]: 'xapp-1-a' })
  assert.equal(p.settings.slackUsers, 'U0ME,U0TWO')
  const back = slackSettings(p.settings, p.secrets)
  assert.equal(slackProblem(back), null)
  const shown = slackSettingsShown(back)
  assert.equal(shown.botToken, true)
  assert.ok(!JSON.stringify(shown).includes('xoxb'))
  assert.throws(() => slackSettingsPatch({ botToken: 'xapp-wrong' }), /xoxb-/)
  assert.throws(() => slackSettingsPatch({ channel: '#limeade' }), /channel id/)
  assert.throws(() => slackSettingsPatch({ users: ['sam'] }), /user ids/)
  assert.deepEqual(slackSettingsPatch({ botToken: '' }).secrets, { [SLACK_SECRETS.botToken]: '' })
})

test('Socket Mode envelopes: people\'s messages and button taps; bots, edits and joins left out', () => {
  const ev = (event: object) => slackEvents({ type: 'events_api', payload: { event } })
  assert.deepEqual(ev({ type: 'message', channel: CH, user: ME, ts: '5.1', text: 'hi' }), [{ id: `msg:${CH}:5.1`, type: 'message', channel: CH, user: ME, ts: '5.1', text: 'hi' }])
  assert.deepEqual(ev({ type: 'message', channel: CH, bot_id: 'B1', ts: '5.2', text: 'mine' }), [])
  assert.deepEqual(ev({ type: 'message', subtype: 'message_changed', channel: CH, ts: '5.3' }), [])
  assert.deepEqual(ev({ type: 'message', subtype: 'channel_join', channel: CH, user: ME, ts: '5.4' }), [])
  const withFile = ev({ type: 'message', subtype: 'file_share', channel: CH, user: ME, ts: '5.5', text: '', files: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 9 }] })
  assert.deepEqual(withFile[0]!.files, [{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 9 }])
  const tap = slackEvents({ type: 'interactive', payload: { type: 'block_actions', user: { id: ME }, channel: { id: CH }, container: { message_ts: '7.1' }, actions: [{ action_id: 'limeade_option_1', value: 'No', action_ts: '8.0' }] } })
  assert.deepEqual(tap, [{ id: 'tap:7.1:8.0', type: 'interaction', channel: CH, user: ME, ts: '7.1', item_ts: '7.1', action_id: 'limeade_option_1', value: 'No' }])
  assert.equal(messageEvent({ type: 'message', channel: CH, user: ME, ts: '1', thread_ts: '0.5' })!.thread_ts, '0.5')
})

// ---------- the bridge, with a fake Slack and a fake chat ----------

class FakeSlack implements SlackApi {
  calls: [string, ...unknown[]][] = []
  incoming: SlackEvent[] = []
  files = new Map<string, { name: string; mimetype: string; content: Buffer }>()
  failPost = false
  private n = 100
  async events(cursor: string | null, _t: number, signal: AbortSignal) {
    for (let i = 0; i < 20 && !this.incoming.length && !signal.aborted; i++) await wait(2)
    const events = this.incoming.splice(0)
    return { cursor: events.length ? events.at(-1)!.ts : cursor, events }
  }
  customize = false
  /** His session: null for none; else posts as him get ts from here. `hold` delays the answer (Slack's echo first). */
  session: { user: string } | null = null
  hold: Promise<void> | null = null
  async postAsUser(channel: string, text: string, userId: string) {
    if (!this.session || this.session.user !== userId) return null
    const ts = `${++this.n}.0`
    this.calls.push(['postAsUser', channel, text, ts])
    await this.hold
    return ts
  }
  async post(channel: string, text: string, blocks?: unknown[], as?: Persona) {
    if (this.failPost) throw new Error('down')
    const ts = `${++this.n}.0`
    this.calls.push(['post', channel, text, blocks, ts, as])
    return ts
  }
  async canPostAs() { return this.customize }
  async person(id: string) { return { name: `name-${id}`, image: 'https://img/him.png' } }
  async update(channel: string, ts: string, text: string, blocks?: unknown[]) { this.calls.push(['update', channel, ts, text, blocks]) }
  async react(channel: string, ts: string, emoji: string) { this.calls.push(['react', ts, emoji]) }
  async unreact(channel: string, ts: string, emoji: string) { this.calls.push(['unreact', ts, emoji]) }
  async upload(channel: string, filename: string, content: Buffer) { this.calls.push(['upload', filename, content.toString()]) }
  async file(id: string) {
    const f = this.files.get(id)
    if (!f) throw new Error('no such file')
    return f
  }
  close() {}
  posts() { return this.calls.filter((c) => c[0] === 'post').map((c) => c[2] as string) }
  of(kind: string) { return this.calls.filter((c) => c[0] === kind) }
}

class FakeChat implements BridgedChat {
  private fns: Record<string, ((x: any) => void)[]> = {}
  isBusy = false
  sent: { text: string; ids: string[] }[] = []
  uploads: { name: string; content: string }[] = []
  failSend: string | null = null
  dir = tempDir('limeade-slack-chat-')
  on(event: string, fn: (x: any) => void) { (this.fns[event] ??= []).push(fn) }
  emit(event: string, x?: unknown) { for (const fn of this.fns[event] ?? []) fn(x) }
  busy() { return this.isBusy }
  async send(text: string, ids: string[]) {
    if (this.failSend) throw new Error(this.failSend)
    this.sent.push({ text, ids })
    const m = msg({ id: `u${this.sent.length}`, role: 'user', text, via: 'slack' })
    this.isBusy = true
    this.emit('message', m)
    return m
  }
  async upload(name: string, content: Buffer) {
    this.uploads.push({ name, content: content.toString() })
    return { id: `up${this.uploads.length}`, name, type: 'image/png', size: content.length }
  }
  async file(id: string) {
    const path = join(this.dir, id)
    writeFileSync(path, `bytes of ${id}`)
    return { id, name: `${id}.pdf`, type: 'application/pdf', size: 3, path }
  }
  /** A reply lands, and the chat goes idle. */
  reply(m: Partial<Message>) {
    this.emit('message', msg(m))
    this.isBusy = false
    this.emit('busy', false)
  }
}

function memoryStore() {
  let state: BridgeState | null = null
  return { read: () => (state ? structuredClone(state) : null), write: (s: BridgeState) => { state = structuredClone(s) } }
}

async function bridge(o: { slack?: FakeSlack; chat?: FakeChat; store?: ReturnType<typeof memoryStore>; s?: Partial<SlackSettings>; home?: string } = {}) {
  const slack = o.slack ?? new FakeSlack()
  const chat = o.chat ?? new FakeChat()
  const store = o.store ?? memoryStore()
  const b = new SlackBridge({ chat, store, slack: () => slack, home: o.home ?? '/Users/me', backoffMs: () => 5, now: () => 1e12 })
  await b.apply(settings(o.s))
  return { b, slack, chat, store }
}
const said = (text: string, over: Partial<SlackEvent> = {}): SlackEvent => ({ id: `msg:${CH}:${over.ts ?? '1000000000.1'}`, type: 'message', channel: CH, user: ME, ts: '1000000000.1', text, ...over })

test('his Slack message goes into the chat as typed, 👀 at once, and off when the reply has landed', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.incoming.push(said('what is up &amp; running?'))
    await until(() => chat.sent.length === 1, 'the message in the chat')
    assert.equal(chat.sent[0]!.text, 'what is up & running?')
    assert.deepEqual(slack.of('react'), [['react', '1000000000.1', 'eyes']])
    assert.deepEqual(slack.posts(), [], 'his own message is not echoed back')
    chat.reply({ id: 'r1', text: 'All **good**' })
    await b.idle()
    await until(() => slack.of('unreact').length === 1, '👀 off')
    assert.deepEqual(slack.of('unreact'), [['unreact', '1000000000.1', 'eyes']])
    assert.deepEqual(slack.posts(), [`<@${ME}> All *good*`])
  } finally {
    await b.stop()
  }
})

test('a [silent] turn posts nothing to Slack and still takes the 👀 off', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.incoming.push(said('anything new?'))
    await until(() => chat.sent.length === 1, 'the message in the chat')
    chat.emit('silent')
    chat.isBusy = false
    chat.emit('busy', false)
    await until(() => slack.of('unreact').length === 1, '👀 off')
    await b.idle()
    assert.deepEqual(slack.posts(), [])
  } finally {
    await b.stop()
  }
})

test('👀 stays while the chat is still busy after a reply (a queued turn), and goes when it is idle', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.incoming.push(said('do it'))
    await until(() => chat.sent.length === 1, 'sent')
    chat.emit('message', msg({ id: 'ack', text: 'On it', quiet: true }))
    await b.idle()
    assert.equal(slack.of('unreact').length, 0)
    chat.isBusy = false
    chat.emit('busy', false)
    await until(() => slack.of('unreact').length === 1, '👀 off')
    assert.deepEqual(slack.posts(), ['On it'], 'quiet: no mention')
  } finally {
    await b.stop()
  }
})

test('other people, other channels and threads are ignored', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.incoming.push(said('not him', { id: 'a', user: 'U0OTHER' }), said('elsewhere', { id: 'b', channel: 'C0ELSE' }), said('in a thread', { id: 'c', thread_ts: '9.9' }))
    await wait(60)
    assert.deepEqual(chat.sent, [])
    assert.deepEqual(slack.calls, [])
  } finally {
    await b.stop()
  }
})

test('everything landing in the chat is posted: his Limeade messages, replies, events, errors, his files', async () => {
  const { b, slack, chat } = await bridge()
  try {
    chat.emit('message', msg({ id: 'u1', role: 'user', text: 'typed in Limeade', attachments: [{ id: 'f1', name: 'f1.pdf', type: 'application/pdf', size: 3 }] }))
    chat.emit('message', msg({ id: 'e1', role: 'event', text: 'dark-theme finished' }))
    chat.emit('message', msg({ id: 'x1', role: 'error', text: "That didn't work: boom" }))
    await b.idle()
    assert.deepEqual(slack.posts(), ['*Sam (in Limeade):* typed in Limeade', 'dark-theme finished', ":warning: That didn't work: boom"])
    assert.deepEqual(slack.of('post')[1]![3], [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'dark-theme finished' }] }])
    assert.deepEqual(slack.of('upload'), [['upload', 'f1.pdf', 'bytes of f1']])
  } finally {
    await b.stop()
  }
})

test('a reply linking a local file outside the shared folder uploads it, with no raw path in the text', async () => {
  const home = tempDir('limeade-slack-home-')
  mkdirSync(join(home, 'notes'))
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, 'notes', 'sum.md'), '# summary')
  writeFileSync(join(home, 'notes', 'api-token.txt'), 'xoxb')
  writeFileSync(join(home, '.ssh', 'id'), 'private')
  symlinkSync(join(home, '.ssh', 'id'), join(home, 'notes', 'id.txt'))
  const { b, slack, chat } = await bridge({ home, s: { channel: 'D0DM' } })
  try {
    chat.reply({ id: 'r1', text: `[Open the summary](${home}/notes/sum.md), again ~/notes/sum.md; not ${home}/notes/api-token.txt, ${home}/.ssh/id, ~/notes/id.txt or ~/missing.md` })
    await b.idle()
    assert.deepEqual(slack.of('upload'), [['upload', 'sum.md', '# summary']])
    const text = slack.posts()[0]!
    assert.ok(text.startsWith('Open the summary, again sum.md; not '), text)
    assert.ok(!text.includes(`${home}/notes/sum.md`), text)
    // Messages that aren't the Assistant's don't send files along.
    chat.emit('message', msg({ id: 'e1', role: 'event', text: `see ${home}/notes/sum.md` }))
    await b.idle()
    assert.equal(slack.of('upload').length, 1)
  } finally {
    await b.stop()
  }
})

test('at most five files go along with one reply', async () => {
  const home = tempDir('limeade-slack-home-')
  const paths = [1, 2, 3, 4, 5, 6].map((i) => { writeFileSync(join(home, `f${i}.md`), `${i}`); return `${home}/f${i}.md` })
  const { b, slack, chat } = await bridge({ home })
  try {
    chat.reply({ id: 'r1', text: paths.join(' ') })
    await b.idle()
    assert.equal(slack.of('upload').length, 5)
    assert.ok(slack.posts()[0]!.endsWith(`f5.md ${home}/f6.md`))
  } finally {
    await b.stop()
  }
})

test('when the bot may post as him, his Limeade messages go out under his name and picture, unlabelled', async () => {
  const { b, slack, chat } = await bridge()
  slack.customize = true
  try {
    chat.emit('message', msg({ id: 'u1', role: 'user', text: 'typed in Limeade' }))
    chat.emit('message', msg({ id: 'a1', text: 'On it', quiet: true }))
    await b.idle()
    assert.deepEqual(slack.posts(), ['typed in Limeade', 'On it'])
    const [his, reply] = slack.of('post')
    assert.deepEqual(his![5], { username: 'Sam', iconUrl: 'https://img/him.png' })
    assert.equal(reply![5], undefined)
  } finally {
    await b.stop()
  }
})

test('with his session, his Limeade messages post as him; Slack sending them back is not taken again (no 👀, no duplicate)', async () => {
  const slack = new FakeSlack()
  slack.session = { user: ME }
  let release = () => {}
  slack.hold = new Promise<void>((r) => { release = r })
  const store = memoryStore()
  store.write({ cursor: '1.0', posted: [], seen: [], pending: [], buttons: [], mine: [] }) // running a while: events count
  const { b, chat } = await bridge({ slack, store })
  try {
    chat.emit('message', msg({ id: 'u1', role: 'user', text: 'typed in **Limeade**' }))
    await until(() => slack.of('postAsUser').length === 1, 'posted as him')
    const ts = slack.of('postAsUser')[0]![3] as string
    // Socket Mode delivers it as his message before the post has even returned.
    slack.incoming.push(said('typed in *Limeade*', { id: `msg:${CH}:${ts}`, ts }))
    await wait(30)
    release()
    await b.idle()
    await wait(60)
    assert.deepEqual(slack.of('postAsUser').map((c) => c[2]), ['typed in *Limeade*'], 'unlabelled, as he typed it')
    assert.deepEqual(chat.sent, [], 'not fed back into the chat')
    assert.deepEqual(slack.of('react'), [], 'no 👀')
    assert.deepEqual(slack.posts(), [], 'the bot posted nothing')
    assert.ok(store.read()!.mine.includes(ts))
    // The Assistant's reply still comes from the bot (so it notifies).
    chat.emit('message', msg({ id: 'a1', text: 'On it' }))
    await b.idle()
    assert.deepEqual(slack.posts(), [`<@${ME}> On it`])
    // After a restart, history catch-up brings it back once more: still not taken.
    await b.stop()
    const again = await bridge({ slack, chat, store })
    slack.incoming.push(said('typed in *Limeade*', { id: `msg:${CH}:${ts}:again`, ts }))
    await wait(60)
    assert.deepEqual(chat.sent, [])
    await again.b.stop()
  } finally {
    await b.stop()
  }
})

test('without a session for him, his Limeade messages fall back to the bot under his name', async () => {
  const slack = new FakeSlack()
  slack.session = { user: 'U0OTHER' }
  slack.customize = true
  const { b, chat } = await bridge({ slack })
  try {
    chat.emit('message', msg({ id: 'u1', role: 'user', text: 'typed in Limeade' }))
    await b.idle()
    assert.deepEqual(slack.of('postAsUser'), [])
    assert.deepEqual(slack.posts(), ['typed in Limeade'])
    assert.deepEqual(slack.of('post')[0]![5], { username: 'Sam', iconUrl: 'https://img/him.png' })
  } finally {
    await b.stop()
  }
})

test('a long reply goes out in pieces, mention on the first only', async () => {
  const { b, slack, chat } = await bridge()
  try {
    chat.emit('message', msg({ text: ('word '.repeat(500) + '\n\n').repeat(4) }))
    await b.idle()
    const posts = slack.posts()
    assert.ok(posts.length >= 2)
    assert.ok(posts[0]!.startsWith(`<@${ME}> `))
    assert.ok(posts.slice(1).every((p) => !p.includes('<@')))
    assert.ok(posts.every((p) => p.length <= 4000))
  } finally {
    await b.stop()
  }
})

test('options post as buttons; his tap answers, the buttons give way to the answer, a second tap does nothing', async () => {
  const { b, slack, chat } = await bridge()
  try {
    chat.emit('message', msg({ id: 'ask', text: '[deploy] Ship now? Options: Yes | Later' }))
    await b.idle()
    const [post] = slack.of('post')
    const blocks = post![3] as any[]
    assert.equal(blocks.at(-1).type, 'actions')
    const ts = post![4] as string
    const tap: SlackEvent = { id: 'tap:1', type: 'interaction', channel: CH, user: ME, ts, item_ts: ts, action_id: 'limeade_option_1', value: 'Later' }
    slack.incoming.push(tap, { ...tap, id: 'tap:2', value: 'Yes' })
    await until(() => chat.sent.length === 1, 'his answer')
    await wait(30)
    assert.deepEqual(chat.sent, [{ text: 'Later', ids: [] }])
    const [update] = slack.of('update')
    assert.equal(update![2], ts)
    assert.deepEqual(update![4], chosenBlocks(`<@${ME}> [deploy] Ship now?`, 'Later'))
    assert.deepEqual(slack.of('react'), [['react', ts, 'eyes']])
  } finally {
    await b.stop()
  }
})

test('a tap from someone else is ignored', async () => {
  const { b, slack, chat } = await bridge()
  try {
    chat.emit('message', msg({ text: 'Pick? Options: A | B' }))
    await b.idle()
    const ts = slack.of('post')[0]![4] as string
    slack.incoming.push({ id: 't', type: 'interaction', channel: CH, user: 'U0OTHER', ts, item_ts: ts, action_id: 'limeade_option_0', value: 'A' })
    await wait(60)
    assert.deepEqual(chat.sent, [])
    assert.deepEqual(slack.of('update'), [])
  } finally {
    await b.stop()
  }
})

test('his photos are downloaded from Slack and attached like Limeade uploads', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.files.set('F1', { name: 'cat.png', mimetype: 'image/png', content: Buffer.from('png') })
    slack.incoming.push(said('look', { files: [{ id: 'F1', name: 'cat.png', mimetype: 'image/png', size: 3 }] }))
    await until(() => chat.sent.length === 1, 'sent')
    assert.deepEqual(chat.uploads, [{ name: 'cat.png', content: 'png' }])
    assert.deepEqual(chat.sent[0], { text: 'look', ids: ['up1'] })
  } finally {
    await b.stop()
  }
})

test('when his message can\'t go in, 👀 becomes ⚠️ with a one-line reason; a failed turn does the same', async () => {
  const { b, slack, chat } = await bridge()
  try {
    chat.failSend = 'Say something'
    slack.incoming.push(said('x', { id: 'one', ts: '1000000000.5' }))
    await until(() => slack.of('react').length === 2, '⚠️')
    assert.deepEqual(slack.calls.filter((c) => c[0] !== 'post'), [['react', '1000000000.5', 'eyes'], ['unreact', '1000000000.5', 'eyes'], ['react', '1000000000.5', 'warning']])
    assert.deepEqual(slack.posts(), [":warning: Couldn't take that: Say something"])
    chat.failSend = null
    slack.calls = []
    slack.incoming.push(said('y', { id: 'two', ts: '1000000000.6' }))
    await until(() => chat.sent.length === 1, 'sent')
    chat.emit('failed')
    await until(() => slack.of('react').length === 2, '⚠️ on failure')
    assert.deepEqual(slack.of('react').at(-1), ['react', '1000000000.6', 'warning'])
  } finally {
    await b.stop()
  }
})

test('off, or missing a setting: nothing is posted and Settings says what is missing', async () => {
  const { b, slack, chat } = await bridge({ s: { on: false } })
  chat.emit('message', msg({ text: 'hi' }))
  await b.idle()
  assert.deepEqual(slack.calls, [])
  assert.equal(b.status().on, false)
  await b.apply(settings({ botToken: '' }))
  assert.match(b.status().problem!, /bot token/)
  await b.stop()
})

test('a hub restart posts nothing twice, takes no Slack message twice, and keeps 👀 until the reply', async () => {
  const store = memoryStore()
  const slack = new FakeSlack()
  const first = await bridge({ store, slack })
  first.chat.emit('message', msg({ id: 'r1', text: 'before restart', quiet: true }))
  slack.incoming.push(said('are you there?'))
  await until(() => first.chat.sent.length === 1, 'sent')
  await first.b.stop()
  assert.equal(slack.posts().length, 1)

  const chat = new FakeChat()
  const second = await bridge({ store, slack, chat })
  try {
    // The same chat message again (a steered message re-emitted), and Slack giving the same message again.
    chat.emit('message', msg({ id: 'r1', text: 'before restart', quiet: true }))
    slack.incoming.push(said('are you there?'))
    await wait(60)
    await second.b.idle()
    assert.equal(slack.posts().length, 1, 'no double post')
    assert.deepEqual(chat.sent, [], 'no double message')
    chat.reply({ id: 'r2', text: 'yes', quiet: true })
    await until(() => slack.of('unreact').length === 1, '👀 kept over the restart, then off')
    assert.equal(store.read()!.cursor, '1000000000.1')
  } finally {
    await second.b.stop()
  }
})

test('first start: Slack messages from before the bridge was on are not taken', async () => {
  const { b, slack, chat } = await bridge()
  try {
    slack.incoming.push(said('old', { ts: String(1e9 - 3600) }))
    await wait(60)
    assert.deepEqual(chat.sent, [])
  } finally {
    await b.stop()
  }
})

// ---------- Slack's Web API and Socket Mode (adapters/slack-web.ts) against a fake Slack ----------

class FakeSocket implements SocketLike {
  sent: string[] = []
  private fns: Record<string, ((e: { data?: unknown }) => void)[]> = {}
  send(d: string) { this.sent.push(d) }
  close() { for (const fn of this.fns.close ?? []) fn({}) }
  addEventListener(t: string, fn: (e: { data?: unknown }) => void) { (this.fns[t] ??= []).push(fn) }
  deliver(env: object) { for (const fn of this.fns.message ?? []) fn({ data: JSON.stringify(env) }) }
}

async function fakeSlackWeb(history: object[] = []) {
  const calls: { method: string; auth: string; cookie: string; body: Record<string, string> }[] = []
  const uploads: string[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const method = req.url!.replace(/^\/api\//, '')
    if (req.url === '/upload') {
      uploads.push(raw)
      return res.end('ok')
    }
    if (req.url === '/files/F1') {
      res.setHeader('content-type', 'image/png')
      return res.end(req.headers.authorization === 'Bearer xoxb-1' ? 'png-bytes' : '')
    }
    const body = Object.fromEntries(new URLSearchParams(raw))
    calls.push({ method, auth: String(req.headers.authorization), cookie: String(req.headers.cookie ?? ''), body })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const answers: Record<string, object> = {
      'apps.connections.open': { ok: true, url: 'wss://fake' },
      'chat.postMessage': req.headers.authorization === 'Bearer xoxc-gone' ? { ok: false, error: 'invalid_auth' } : { ok: true, ts: '2.0' },
      'reactions.add': { ok: false, error: 'already_reacted' },
      'conversations.history': { ok: true, messages: history },
      'files.getUploadURLExternal': { ok: true, upload_url: `${base}/upload`, file_id: 'F9' },
      'files.completeUploadExternal': { ok: true },
      'users.info': { ok: true, user: { name: 'sam', profile: { display_name: 'Sam', image_192: 'https://img/192.png' } } },
      'auth.test': { ok: true },
      'files.info': { ok: true, file: { name: 'cat.png', mimetype: 'image/png', size: 9, url_private_download: `${base}/files/F1` } },
    }
    res.setHeader('content-type', 'application/json')
    res.setHeader('x-oauth-scopes', 'chat:write,chat:write.customize,users:read')
    res.end(JSON.stringify(answers[method] ?? { ok: false, error: 'unknown_method' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, calls, uploads, close: () => server.close() }
}

test('Slack Web API: bot token on calls, app token only to open Socket Mode; uploads and downloads', async () => {
  const web = await fakeSlackWeb()
  const sock = new FakeSocket()
  const slack = new SlackWeb({ botToken: 'xoxb-1', appToken: 'xapp-1', channel: CH, api: web.api, socket: () => sock })
  try {
    assert.equal(await slack.post(CH, 'hi', [{ type: 'section' }]), '2.0')
    await slack.react(CH, '2.0', 'eyes') // already there: fine
    await slack.upload(CH, 'a.txt', Buffer.from('abc'))
    const f = await slack.file('F1')
    assert.equal(f.content.toString(), 'png-bytes')
    assert.deepEqual(web.uploads, ['abc'])
    const post = web.calls.find((c) => c.method === 'chat.postMessage')!
    assert.equal(post.auth, 'Bearer xoxb-1')
    assert.deepEqual(JSON.parse(post.body.blocks!), [{ type: 'section' }])
    await slack.post(CH, 'as him', undefined, { username: 'Sam', iconUrl: 'https://img/s.png' })
    const asHim = web.calls.filter((c) => c.method === 'chat.postMessage').at(-1)!
    assert.deepEqual([asHim.body.username, asHim.body.icon_url], ['Sam', 'https://img/s.png'])
    assert.equal(await slack.canPostAs(), true)
    assert.deepEqual(await slack.person(ME), { name: 'Sam', image: 'https://img/192.png' })
    assert.deepEqual(JSON.parse(web.calls.find((c) => c.method === 'files.completeUploadExternal')!.body.files!), [{ id: 'F9', title: 'a.txt' }])
    // Socket Mode: hello, then an event, acked at once.
    const ac = new AbortController()
    const got = slack.events(null, 1, ac.signal)
    await until(() => web.calls.some((c) => c.method === 'apps.connections.open'), 'connect')
    assert.equal(web.calls.find((c) => c.method === 'apps.connections.open')!.auth, 'Bearer xapp-1')
    await wait(5)
    sock.deliver({ type: 'hello' })
    await wait(5)
    sock.deliver({ envelope_id: 'env1', type: 'events_api', payload: { event: { type: 'message', channel: CH, user: ME, ts: '3.0', text: 'yo' } } })
    const r = await got
    assert.deepEqual(r.events.map((e) => e.text), ['yo'])
    assert.equal(r.cursor, '3.0')
    assert.deepEqual(sock.sent, [JSON.stringify({ envelope_id: 'env1' })])
  } finally {
    slack.close()
    web.close()
  }
})

test('posting as him: his own session file and cookie, read on each post; none, someone else\'s or refused gives null', async () => {
  const web = await fakeSlackWeb()
  const dir = tempDir('limeade-slack-session-')
  const file = join(dir, 'session.json')
  const lines: string[] = []
  const slack = new SlackWeb({ botToken: 'xoxb-1', appToken: 'xapp-1', channel: CH, api: web.api, sessionFile: file, log: (l) => lines.push(l) })
  try {
    assert.equal(await slack.postAsUser(CH, 'hi', ME), null, 'no session file')
    writeFileSync(file, JSON.stringify({ token: 'xoxc-1', cookie: 'xoxd-a%2Fb', user_id: ME }))
    assert.equal(await slack.postAsUser(CH, 'typed in Limeade', ME), '2.0')
    const post = web.calls.at(-1)!
    assert.deepEqual([post.method, post.auth, post.cookie, post.body.channel, post.body.text], ['chat.postMessage', 'Bearer xoxc-1', 'd=xoxd-a%2Fb', CH, 'typed in Limeade'])
    assert.equal(post.body.username, undefined)
    assert.equal(await slack.postAsUser(CH, 'hi', 'U0OTHER'), null, 'the session is someone else\'s')
    writeFileSync(file, JSON.stringify({ token: 'xoxc-gone', cookie: 'xoxd-a', user_id: ME }))
    assert.equal(await slack.postAsUser(CH, 'hi', ME), null, 'refused')
    assert.match(lines.join('\n'), /invalid_auth/)
    assert.ok(!lines.join('\n').includes('xoxc') && !lines.join('\n').includes('xoxd'), 'never logs the session')
  } finally {
    web.close()
  }
})

test('after a restart Socket Mode catches up on the channel\'s history since the last message seen', async () => {
  const web = await fakeSlackWeb([
    { type: 'message', user: ME, ts: '6.0', text: 'second' },
    { type: 'message', bot_id: 'B1', ts: '5.5', text: 'a reply' },
    { type: 'message', user: ME, ts: '5.0', text: 'first' },
  ])
  const sock = new FakeSocket()
  const slack = new SlackWeb({ botToken: 'xoxb-1', appToken: 'xapp-1', channel: CH, api: web.api, socket: () => sock })
  try {
    const got = slack.events('4.0', 1, new AbortController().signal)
    await until(() => web.calls.some((c) => c.method === 'apps.connections.open'), 'connect')
    await wait(5)
    sock.deliver({ type: 'hello' })
    const r = await got
    assert.deepEqual(r.events.map((e) => [e.id, e.text]), [[`msg:${CH}:5.0`, 'first'], [`msg:${CH}:6.0`, 'second']])
    assert.equal(web.calls.find((c) => c.method === 'conversations.history')!.body.oldest, '4.0')
    assert.equal(r.cursor, '6.0')
  } finally {
    slack.close()
    web.close()
  }
})

// ---------- the real Assistant chat, through the bridge, against a fake Slack ----------

test('end to end: a Slack message runs an Assistant turn, the reply is posted with a mention, 👀 on then off', async () => {
  const chats = new Map<string, Chat>()
  const conversations = new Conversations({
    store: { list: () => [...chats.values()], get: (id) => chats.get(id) ?? null, save: async (c) => { chats.set(c.id, c) }, remove: async (id) => { chats.delete(id) } },
    notices: { since: () => [], append: async (n) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: { run: async (r) => ({ text: `You said: ${r.prompt.split('\n')[0]}`, sessionId: 's' }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
    uploads: new UploadFiles(tempDir('limeade-slack-up-')),
  })
  const slack = new FakeSlack()
  const b = new SlackBridge({ chat: bridgedAssistant(conversations), store: memoryStore(), slack: () => slack, home: '/Users/me', now: () => 1e12 })
  await b.apply(settings())
  try {
    slack.incoming.push(said('hello from slack'))
    await until(() => slack.of('unreact').length === 1, 'the reply and 👀 off')
    await b.idle()
    const thread = conversations.get('assistant').messages
    assert.deepEqual(thread.map((m) => [m.role, m.via ?? null]), [['user', 'slack'], ['assistant', null]])
    assert.equal(thread[0]!.text, 'hello from slack')
    assert.deepEqual(slack.posts(), [`<@${ME}> You said: hello from slack`])
    assert.deepEqual(slack.of('react'), [['react', '1000000000.1', 'eyes']])
    // Typed in Limeade: mirrored, labelled.
    await conversations.send('assistant', 'and from Limeade')
    await until(() => slack.posts().length === 3, 'mirror and reply')
    assert.equal(slack.posts()[1], '*Sam (in Limeade):* and from Limeade')
  } finally {
    await b.stop()
    await conversations.close()
  }
})

// ---------- Settings › Slack bridge over HTTP ----------

test('PUT /settings { slack } stores settings and tokens apart, restarts the bridge, and never sends a token back', async () => {
  const { createHub } = await import('../src/adapters/http.ts')
  const kv: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  let applied = 0
  const conversations = new Conversations({
    store: { list: () => [], get: () => null, save: async () => {}, remove: async () => {} },
    notices: { since: () => [], append: async (n) => ({ ...n, seq: 1, at: 'now' }) },
    engines: { claude: { run: async () => ({ text: '', sessionId: null }) }, local: { run: async () => ({ text: '', sessionId: null }) } },
    fleet: { lines: async () => [], cursor: async () => 0, lastWake: async () => 0, setLastWake: async () => {} },
    fleetMode: { get: async () => 'claude-app' as const, set: async () => {} },
    claudeVersions: { get: () => ({}), set: async () => {} },
    defaultChatModel: 'local:m',
  })
  const KEY = 'k'.repeat(40)
  const hub = createHub({
    key: KEY, conversations, notices: { since: () => [], append: async (n: any) => n } as any, fleetMode: { get: async () => 'claude-app' as const, set: async () => {} },
    localModels: { groups: async () => [] }, claudeVersions: { get: () => ({}), set: async () => {} }, toolbox: null,
    oneShot: { claude: { complete: async () => '' }, local: { complete: async () => '' } },
    workers: { list: async () => [], get: async () => null, stop: async () => {} }, version: 'test', log: () => {},
    slack: {
      settings: () => slackSettings(kv, secrets),
      status: () => ({ on: kv.slackOn === 'on', problem: null, lastOk: null }),
      change: async (p) => { Object.assign(kv, p.settings); Object.assign(secrets, p.secrets); applied++ },
    },
  })
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  const put = (body: object) => fetch(`${base}/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const r = await put({ slack: { on: true, botToken: 'xoxb-secret-1', appToken: 'xapp-secret-2', channel: CH, users: ME } })
    assert.equal(r.status, 200)
    const text = await r.text()
    assert.ok(!text.includes('secret'), 'no token in the answer')
    const shown = JSON.parse(text).slack
    assert.deepEqual([shown.on, shown.botToken, shown.appToken, shown.channel, shown.users], [true, true, true, CH, [ME]])
    assert.equal(secrets[SLACK_SECRETS.botToken], 'xoxb-secret-1')
    assert.ok(!Object.values(kv).some((v) => v.includes('secret')), 'tokens not in the settings file')
    assert.equal(applied, 1)
    assert.equal((await put({ slack: { channel: '#limeade' } })).status, 400)
    const got = await (await fetch(`${base}/settings`, { headers: { Authorization: `Bearer ${KEY}` } })).text()
    assert.ok(!got.includes('secret'))
  } finally {
    hub.close()
    hub.closeAllConnections()
    await conversations.close()
  }
})
