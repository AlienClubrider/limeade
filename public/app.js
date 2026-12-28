// Limeade: the user's assistant, its workers and their MCP servers, skills and agents, in the browser. Talks to the hub it's served from
// (on this computer, or behind Cloudflare Access on a server). Claude-app quiet: one muted line per turn, no pills, no diffs.
'use strict'

// ---------- tiny DOM helpers ----------

const $ = (sel, root = document) => root.querySelector(sel)
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'html') el.innerHTML = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'style') el.setAttribute('style', v)
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid))
  return el
}
/** Replace an element's children; lists are flattened and empty slots (null/false) skipped. */
function put(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false))
}
const svg = (path, extra = '') => h('span', { html: `<svg viewBox="0 0 24 24" ${extra}>${path}</svg>`, style: 'display:inline-flex' })
const ICON = {
  chevR: '<path d="M9 6l6 6-6 6"/>',
  chevD: '<path d="M6 9l6 6 6-6"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  speak: '<path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  replyTo: '<path d="M10 8L5 13l5 5"/><path d="M5 13h9a5 5 0 0 0 5-5V6"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4-4"/>',
  photo: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>',
  camera: '<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  chip: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  term: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M7 10l3 2.5L7 15M12.5 15H17"/>',
  route: '<circle cx="6" cy="19" r="2.5"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="2.5"/>',
  person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  trace: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  halt: '<rect x="6" y="6" width="12" height="12" rx="2.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.6v.3"/>',
  more: '<circle cx="5.5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor"/>',
}

const toastEl = $('#toast')
let toastTimer
function toast(text) {
  toastEl.textContent = text
  toastEl.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (toastEl.hidden = true), 2600)
}

// A linked file's name chip in a reply (md.js) copies its whole path.
document.addEventListener('click', (e) => {
  const chip = e.target.closest?.('.pathchip')
  if (chip) navigator.clipboard?.writeText(chip.dataset.path).then(() => toast('Path copied'), () => toast(chip.dataset.path))
})

// ---------- file viewer ----------
// A file link in a reply opens here, over Limeade, instead of a bare page in another tab: Markdown rendered,
// a page previewed in a sandbox, code coloured with line numbers ("Test.java:72" lands on line 72), pictures
// and PDFs as themselves. What decides how a file shows lives in file-view.js.

const viewerRoot = document.body.appendChild(h('div', { id: 'viewer-root' }))
const viewerNav = window.fileView.viewerNav(history, () => viewerRoot.replaceChildren())
const narrow = matchMedia('(max-width: 1023px)')

document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href^="/files/"]')
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  if (!a.closest('.md, #viewer-root')) return
  e.preventDefault()
  openFile(a.getAttribute('href'))
})

/** The viewer's libraries (public/vendor), loaded the first time a file needs them. */
const vendorLoads = {}
function vendor(name) {
  return (vendorLoads[name] ??= new Promise((ok, fail) => {
    document.head.append(h('script', { src: `/vendor/${name}.js`, onload: ok, onerror: () => { delete vendorLoads[name]; fail(new Error('Could not load the viewer. Check your connection and try again.')) } }))
  }))
}

let viewerSeq = 0
async function openFile(url) {
  const fv = window.fileView
  const seq = ++viewerSeq
  const asked = fv.pathOf(url)
  const ref = fv.parseRef(asked)
  // A "path:72" that isn't itself a file is the file at line 72 (the hub sends it on to the file).
  let path = asked
  let line = null
  let fileUrl = url.split('#')[0]
  const name = () => (path.split('/').at(-1) || path) + (line ? `:${line}` : '')

  const body = h('div', { class: 'viewer-body' }, h('div', { class: 'viewer-note' }, 'Opening…'))
  const tools = h('div', { class: 'viewer-tools', hidden: true })
  const title = h('h1', {}, name())
  const sub = h('div', { class: 'sub', title: asked }, h('bdi', {}, asked)) // cut on the left: the file's end shows
  const more = h('button', { class: 'hbtn', 'aria-label': 'File actions', 'aria-haspopup': 'menu', onclick: (e) => { e.stopPropagation(); toggleMenu() } }, svg(ICON.more))
  const menu = h('div', { class: 'viewer-menu', role: 'menu', hidden: true },
    h('button', { role: 'menuitem', onclick: () => { hideMenu(); navigator.clipboard?.writeText(path).then(() => toast('Path copied'), () => toast(path)) } }, svg(ICON.copy), 'Copy path'),
    h('button', { role: 'menuitem', onclick: () => { hideMenu(); download() } }, svg('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'), 'Download'),
    h('button', { role: 'menuitem', onclick: () => { hideMenu(); window.open(fileUrl + (line ? `#L${line}` : ''), '_blank', 'noopener') } }, svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'), 'Open in new tab'))
  const hideMenu = () => { menu.hidden = true }
  const toggleMenu = () => { menu.hidden = !menu.hidden }
  const download = () => h('a', { href: fileUrl, download: path.split('/').at(-1) || 'file' }).click()
  const view = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': name(), onclick: (e) => { if (!menu.contains(e.target)) hideMenu() } },
    h('div', { class: 'viewer-bar' },
      h('button', { class: 'back', 'aria-label': 'Close', title: 'Close (Esc)', onclick: () => viewerNav.close() }, svg(narrow.matches ? ICON.back : ICON.close)),
      h('div', { class: 'titles' }, title, sub),
      more, menu),
    tools, body)
  viewerRoot.replaceChildren(h('div', { class: 'scrim viewer-scrim', onclick: () => viewerNav.close() }), view)
  wentElsewhere()
  viewerNav.opened()

  const stale = () => seq !== viewerSeq || !viewerNav.open
  const show = (...kids) => { if (!stale()) put(body, ...kids) }
  const cannot = (why, offerDownload = true) => show(h('div', { class: 'viewer-note' },
    h('h2', {}, "Can't preview this file"), h('p', {}, why),
    offerDownload ? h('button', { class: 'btn ghost', onclick: download }, 'Download') : null))

  try {
    // Pictures and PDFs load as themselves; everything else is read here.
    const kind = fv.kindOf(ref.line ? ref.path : asked)
    if (kind === 'image' || kind === 'pdf') {
      if (ref.line) { path = ref.path; fileUrl = fileHref(path) }
      title.textContent = name()
      const el = kind === 'image'
        ? h('img', { class: 'viewer-img', src: fileUrl, alt: name(), onerror: () => cannot('That file is not inside your home folder, or does not exist', false) })
        : h('iframe', { class: 'viewer-frame', src: fileUrl, title: name() })
      return show(h('div', { class: `viewer-${kind}` }, el))
    }
    const r = await fetch(url, { credentials: 'same-origin' })
    if (!r.ok) {
      const why = await r.json().then((j) => j.error, () => null)
      return cannot(why || `The hub answered ${r.status}`, false)
    }
    if (r.redirected && ref.line) { path = ref.path; line = ref.line; fileUrl = new URL(r.url).pathname }
    title.textContent = name()
    sub.title = sub.firstChild.textContent = path
    if (+r.headers.get('content-length') > fv.LIMITS.PREVIEW_BYTES) return cannot('It is too big to show here.')
    const bytes = new Uint8Array(await r.arrayBuffer())
    if (stale()) return
    if (!fv.isText(bytes)) return cannot('It is not a text file, a picture or a PDF.')
    const text = new TextDecoder().decode(bytes)
    const fileKind = fv.kindOf(path)
    const lang = fv.languageOf(path)
    let wrap = localStorage.getItem('viewer-wrap') !== 'off'
    const code = () => codeView(text, lang, line, wrap)
    if (fileKind !== 'markdown' && fileKind !== 'html') {
      const toggle = h('button', { class: 'chip', 'aria-pressed': String(wrap), onclick: async () => {
        wrap = !wrap
        localStorage.setItem('viewer-wrap', wrap ? 'on' : 'off')
        toggle.setAttribute('aria-pressed', String(wrap))
        body.querySelector('.code')?.classList.toggle('wrap', wrap)
        body.querySelector('.code .hit')?.scrollIntoView({ block: 'center' }) // the linked line stays in view
      } }, 'Wrap lines')
      put(tools, toggle)
      tools.hidden = false
      return show(await code())
    }
    // Markdown and pages: the rendered view, or their source (where a line link lands).
    const preview = () => fileKind === 'markdown' ? markdownView(text, fileUrl) : Promise.resolve(h('iframe', { class: 'viewer-frame page', src: fileUrl, title: name(), sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads' }))
    const modes = [['preview', 'Preview', preview], ['source', 'Source', code]]
    const pick = async (mode) => {
      for (const b of tools.children) b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
      body.scrollTop = 0
      show(await modes.find((m) => m[0] === mode)[2]())
    }
    put(tools, modes.map(([mode, label]) => h('button', { class: 'chip', 'data-mode': mode, onclick: () => pick(mode) }, label)))
    tools.hidden = false
    await pick(line ? 'source' : 'preview')
  } catch (err) {
    cannot(err.message || 'Something went wrong opening it.', false)
  }

  /** Numbered lines, coloured when the language is known and the file isn't huge; the linked line marked. */
  async function codeView(text, lang, at, wrapOn) {
    const fv = window.fileView
    let lines
    if (lang && text.length <= fv.LIMITS.HIGHLIGHT_BYTES) {
      await vendor('highlight')
      lines = fv.splitLines(window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value)
    } else lines = text.split('\n').map(window.md.esc)
    if (lines.length > 1 && lines.at(-1) === '') lines.pop()
    const rows = (from, to) => lines.slice(from, to).map((l, i) => `<div class="l${from + i + 1 === at ? ' hit' : ''}" id="L${from + i + 1}"><span class="n">${from + i + 1}</span><span class="t">${l || ' '}</span></div>`).join('')
    const shown = Math.max(fv.LIMITS.SHOW_LINES, (at || 0) + 200)
    const el = h('div', { class: `code${wrapOn ? ' wrap' : ''}`, style: `--digits:${String(lines.length).length}ch`, html: rows(0, shown) })
    const out = h('div', {}, el)
    if (lines.length > shown) {
      const rest = h('button', { class: 'btn viewer-more', onclick: () => { el.insertAdjacentHTML('beforeend', rows(shown)); rest.remove() } }, `Show all ${lines.length.toLocaleString()} lines`)
      out.append(rest)
    }
    if (at) requestAnimationFrame(() => el.querySelector('.hit')?.scrollIntoView({ block: 'center' }))
    return out
  }
}

/** A Markdown file rendered (and cleaned), its pictures and links resolved next to it, its code blocks coloured. */
async function markdownView(text, fileUrl) {
  const fv = window.fileView
  await Promise.all([vendor('marked'), vendor('purify'), vendor('highlight')])
  const html = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true }), { FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'] })
  const doc = h('div', { class: 'md doc', html })
  for (const img of doc.querySelectorAll('img')) {
    const src = fv.resolve(fileUrl, img.getAttribute('src'))
    if (src && !src.startsWith('#') && !src.startsWith('mailto:')) img.setAttribute('src', src)
    else img.remove()
  }
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = fv.resolve(fileUrl, a.getAttribute('href'))
    if (!href) { a.replaceWith(...a.childNodes); continue }
    a.setAttribute('href', href)
    if (/^(https?|mailto):/i.test(href)) { a.target = '_blank'; a.rel = 'noopener' }
    else if (href.startsWith('#')) a.onclick = (e) => { e.preventDefault(); doc.querySelector(`[id="fv-${CSS.escape(fv.slug(decodeURIComponent(href.slice(1))))}"]`)?.scrollIntoView({ block: 'start' }) }
  }
  for (const hd of doc.querySelectorAll('h1, h2, h3, h4, h5, h6')) hd.id = 'fv-' + fv.slug(hd.textContent)
  for (const c of doc.querySelectorAll('pre code')) {
    const lang = /language-([\w+-]+)/.exec(c.className)?.[1]
    if (lang && window.hljs.getLanguage(lang)) window.hljs.highlightElement(c)
  }
  for (const input of doc.querySelectorAll('input')) input.disabled = true
  return doc
}

/** Where the hub serves a path (each part encoded), as md.js links it. */
const fileHref = (path) => '/files' + (path.startsWith('~') ? '/' : '') + path.split('/').map(encodeURIComponent).join('/')

// ---------- hub API ----------

class HubError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

async function api(method, path, body) {
  let r
  try {
    r = await fetch(path, {
      method,
      credentials: 'same-origin',
      redirect: 'manual', // Access answers an expired session with a redirect to its sign-in page
      headers: body instanceof Blob ? { 'Content-Type': 'application/octet-stream' } : body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body instanceof Blob ? body : body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new HubError(0, "Can't reach the hub")
  }
  // Access sends its sign-in page (or a redirect) when the session ran out.
  const json = (r.headers.get('content-type') || '').includes('json')
  if (r.type === 'opaqueredirect' || r.status === 401 || (r.status === 403 && !json)) {
    signedOut()
    throw new HubError(401, 'Signed out')
  }
  const j = await r.json().catch(() => null)
  if (!r.ok) {
    const err = new HubError(r.status, (j && (j.error?.message || j.error)) || `The hub said ${r.status}`)
    if (Array.isArray(j?.problems)) err.problems = j.problems // an agent definition's checks
    throw err
  }
  return j
}
let signedOutShown = false
function signedOut() {
  if (signedOutShown) return
  signedOutShown = true
  dialog({ title: 'Signed out', text: 'Your Cloudflare sign-in ran out. Sign in again to carry on.', ok: 'Sign in', onOk: () => location.reload() })
}

// ---------- state ----------

const S = {
  tab: 'assistant',
  /** Wide windows: which list row the side panel shows ("w:<id>" or "<kind>:<id>"), for its highlight. */
  panelFor: null,
  connected: false,
  /** The bell: things waiting on the user. */
  inbox: [],
  models: [],
  assistant: null, // the Assistant's conversation (see convo())
  /** The Chat page: the user's chats (summaries, newest first) and the one open now. */
  chats: null,
  chatsError: null,
  openChat: null,
  /** Machines and recent folders for the "where" chip. */
  places: null,
  /** The hub's own settings: this computer's name, whether it's only on this computer, the Ollama address. */
  hub: null,
  seenAt: Number(localStorage.getItem('assistantSeen') || Date.now()),
  workers: null,
  workersError: null,
  monitors: null,
  monitorsError: null,
  tools: null,
  toolsError: null,
  toolKind: 'skill', // which of the MCP, Skills and Agents pages is showing
  toolQuery: { mcp: '', skill: '', agent: '' }, // each page keeps its own search
}

const MODES = [
  ['ask', 'Ask before running', 'Asks before each command or file change.', 'Ask'],
  ['acceptEdits', 'Auto-accept edits', 'Changes files without asking. Asks before commands.', 'Edits'],
  ['auto', 'Auto', 'Runs without asking. Safety checks still stop risky commands.', 'Auto'],
  ['plan', 'Plan only', 'Reads and makes a plan. Changes nothing.', 'Plan'],
]
/** Local models that can call tools may also just chat: no agent start-up, so it fits a small model. */
const PLAIN_CHAT = ['chat', 'Just chat', 'Answers in the chat only: no files, commands or tools. Fits small models.', 'Chat']
const KIND = { skill: ['Skill', 'Skills'], agent: ['Role', 'Roles'], mcp: ['MCP server', 'MCP'] }

function modelLabel(id) {
  for (const g of S.models) for (const m of g.models) if (m.id === id) return m.label
  if (modelRemoved(id)) return 'Model removed'
  const name = id.slice(id.indexOf(':') + 1)
  return id.startsWith('claude:') ? name[0].toUpperCase() + name.slice(1) : name
}
/** A model the list no longer has (he removed it): the chat needs a new pick before it can send. */
function modelRemoved(id) {
  return S.models.length > 0 && !S.models.some((g) => g.models.some((m) => m.id === id))
}

/** The phone chip's name: no size or machine ("Qwen 3.8 27B · Mac" -> "Qwen 3.8"); the sheet keeps the full one. */
function shortModelLabel(label) {
  return label.replace(/ · .*$/, '').replace(/ \d+(?:\.\d+)?[BMK]$/, '') || label
}

/** Text that differs by width: the full one on a computer, a shorter one on a phone. */
const byWidth = (wide, narrow) => wide === narrow ? wide : [h('span', { class: 'wide-only' }, wide), h('span', { class: 'narrow-only' }, narrow)]
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '')
/** Settings › Debug mode, per device: Insights in the menu, the Trace entry on workers, text in traces. Off: none of it shows. */
const debugOn = () => localStorage.getItem('limeade.debug') === '1'
function paintDebug() { $('#drawer-insights').hidden = !debugOn() || typeof openInsights !== 'function' }

/** A local model that can't call tools: it only chats (no files, commands or folder). */
function isChatOnly(id) {
  for (const g of S.models) for (const m of g.models) if (m.id === id) return !!m.chatOnly
  return false
}

function timeLabel(at) {
  const d = new Date(at)
  const now = new Date()
  const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diff = Math.round((today - day) / 86400000)
  if (diff === 0) return clock
  if (diff === 1) return `Yesterday ${clock}`
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clock}`
}
function ago(at) {
  const s = (Date.now() - new Date(at).getTime()) / 1000
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

/** "Running" / "Ran 2 commands, edited 1 file": one muted line per turn. */
function statusLabel(steps, running) {
  if (running) return 'Running'
  const count = (names) => steps.filter((s) => names.includes(s.tool)).length
  const commands = count(['Bash'])
  const edits = count(['Edit', 'Write', 'NotebookEdit'])
  const reads = count(['Read', 'Grep', 'Glob'])
  const other = steps.length - commands - edits - reads
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`
  const parts = [
    commands && `ran ${n(commands, 'command', 'commands')}`,
    edits && `edited ${n(edits, 'file', 'files')}`,
    reads && `read ${n(reads, 'file', 'files')}`,
    other && `used ${n(other, 'tool', 'tools')}`,
  ].filter(Boolean)
  return cap(parts.join(', '))
}

// ---------- live updates ----------

let es = null
function connect() {
  if (es) es.close()
  es = new EventSource('/stream')
  es.addEventListener('hello', (e) => {
    S.connected = true
    paintConn()
    try { S.chatBusy = Object.fromEntries((JSON.parse(e.data).busy || []).map((id) => [id, true])) } catch {}
    loadAssistant() // catch up on anything missed while away
    // Back after a drop (often a hub restart): newer code, or a model's tool support or name may have changed.
    if (connect.seen) { reloadIfUpdated(); loadModels() }
    connect.seen = true
    openChatView()?.load()
    if (S.chats) loadChats()
    loadWorkers()
    loadRoles()
    if (S.monitors || S.tab === 'monitors') monitorsChanged()
  })
  es.onerror = () => {
    S.connected = false
    paintConn()
    // EventSource retries on its own; if it gave up (e.g. Access signed out), try again later.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 5000)
  }
  for (const name of ['message', 'events_hidden', 'delta', 'live', 'step', 'busy', 'activity', 'approval', 'approval_done', 'notice', 'workers', 'fleet_mode', 'inbox', 'chat', 'pull', 'local_models', 'agents', 'monitors', 'claude_health', 'insights', 'experiment', 'playground']) {
    es.addEventListener(name, (e) => {
      let data = {}
      try { data = JSON.parse(e.data) } catch {}
      onEvent(name, data)
    })
  }
}

function onEvent(name, d) {
  if (name === 'pull' || name === 'local_models') return onLocalEvent(name, d)
  if (name === 'agents') { loadRoles(); return onAgentsEvent() }
  if (name === 'roles') return loadRoles()
  if (name === 'claude_health') { S.claudeHealth = d; for (const refresh of agentWatchers) refresh(); return }
  if (name === 'notice' || name === 'workers') { loadWorkers(); return }
  if (name === 'monitors') return monitorsChanged()
  // Traces or a board changed: the open Insights page and trace pages listen for this.
  if (name === 'insights') return void document.dispatchEvent(new CustomEvent('insights', { detail: d }))
  if (name === 'experiment') return void document.dispatchEvent(new CustomEvent('experiment', { detail: d }))
  // The Playground page and its Assistant panel listen for this (docs/designs/playground-api.md §5).
  if (name === 'playground') return void document.dispatchEvent(new CustomEvent('playground', { detail: d }))
  if (name === 'inbox') { setInbox(d.items || []); return }
  if (name === 'chat') return chatChanged(d)
  if (name === 'activity') {
    if (d.chatId === 'assistant' && S.assistant.chat) { S.assistant.chat.activity = d.steps || []; paintActivity() }
    return
  }
  if (name === 'approval_done') {
    for (const V of [S.assistant, S.openChat]) if (V) { V.approvals = V.approvals.filter((a) => a.id !== d.id); paintConvo(V) }
    return
  }
  // Streamed text and steps only touch the live reply, a frame at a time, so typing never waits on them.
  const streamed = name === 'delta' || name === 'step' || name === 'live'
  if (applyEvent(S.assistant, name, d)) return streamed ? liveSoon(S.assistant) : paintThread()
  if (applyEvent(S.openChat, name, d)) streamed ? liveSoon(S.openChat) : paintConvo(S.openChat)
  // A chat's newest line and busy dot in the list.
  if (d.chatId !== 'assistant' && (name === 'message' || name === 'busy')) chatListActivity(d.chatId, name === 'busy' ? !!d.busy : null)
  // A worker starting or finishing a turn is a worker chat going busy or idle: the workers icon follows at once
  // (worker_start over MCP sends no `workers` event, and the idle poll is 30 s).
  if (name === 'busy' && d.chatId !== 'assistant') loadWorkersSoon()
}

/** One workers reload for a burst of busy events. */
function loadWorkersSoon() {
  clearTimeout(loadWorkersSoon.timer)
  loadWorkersSoon.timer = setTimeout(loadWorkers, 300)
}

/** Friendly model names and tool support arrive with the list: repaint what shows them. */
function loadModels() {
  if (!S.hub) api('GET', '/settings').then((r) => { S.hub = r }).catch(() => {})
  return api('GET', '/models').then((r) => { takeModels(r); paintComposerChips(); paintChats(); if (openChatView()?.chat) paintConvo(S.openChat) }).catch(() => {})
}

/**
 * The hub came back running newer Limeade code (a restart after an update): load it, so an open page
 * doesn't keep showing the old one. Not while he's typing; he gets a note instead.
 */
async function reloadIfUpdated() {
  const mine = document.querySelector('script[src^="/app."]')?.getAttribute('src')
  if (!mine) return
  const html = await fetch('/', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => '')
  if (!/"\/app\.[0-9a-f]{10}\.js"/.test(html) || html.includes(`"${mine}"`)) return
  if ([...document.querySelectorAll('.composer textarea')].some((t) => t.value.trim())) return toast('Limeade was updated. Reload to get the new version.')
  location.reload()
}

function paintConn() {
  // Quiet unless the hub has been out of reach for a few seconds.
  clearTimeout(paintConn.timer)
  if (S.connected) $('#conn').hidden = true
  else paintConn.timer = setTimeout(() => { $('#conn').hidden = S.connected }, 4000)
}

// When the app comes back to the screen, make sure the stream is alive and the thread is current.
document.addEventListener('visibilitychange', () => {
  syncWatching()
  if (document.visibilityState !== 'visible') return
  if (!es || es.readyState === EventSource.CLOSED) connect()
  loadAssistant()
  loadWorkers()
  openChatView()?.load()
  if (S.tab === 'chat') loadChats()
  if (S.tab === 'assistant') { markSeen(); markSeenOnScreen() }
})
// Safety net: while a turn runs, re-read the thread every 15 s, so a lost event never leaves "Running".
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  if (S.assistant.chat?.busy) loadAssistant()
  if (openChatView()?.chat?.busy) S.openChat.load()
}, 15000)
// The Assistant while a job runs (its running line and the top bar's workers icon) stays live.
const workersLive = () => S.tab === 'assistant' && !!S.workers?.some((w) => w.state === 'working')
setInterval(() => { if (document.visibilityState === 'visible' && workersLive()) loadWorkers() }, 4000)
setInterval(() => { if (document.visibilityState === 'visible' && !workersLive()) loadWorkers() }, 30000)
// "Next in 12 min" and "5 min ago" move on by themselves.
setInterval(() => { if (document.visibilityState === 'visible' && S.tab === 'monitors') paintMonitors() }, 30000)

// ---------- Assistant ----------

async function loadAssistant() {
  try {
    const [chat, ap] = await Promise.all([api('GET', '/chats/assistant'), api('GET', '/approvals')])
    S.assistant.chat = chat
    liveTurn.settle(S.assistant)
    S.assistant.approvals = ap.approvals.filter((a) => a.chatId === 'assistant')
    S.assistant.error = null
  } catch (e) {
    S.assistant.error = e.message
  }
  paintThread()
  paintComposerChips()
}

function markSeen() {
  S.seenAt = Date.now()
  localStorage.setItem('assistantSeen', String(S.seenAt))
  paintBadges()
}

function paintBadges() {
  const A = S.assistant
  // Replies that land while the Assistant is on screen count as read straight away.
  if (S.tab === 'assistant' && document.visibilityState === 'visible') { S.seenAt = Date.now(); localStorage.setItem('assistantSeen', String(S.seenAt)) }
  const unread = liveTurn.unread(A.chat?.messages, S.seenAt) + A.approvals.length
  const set = (id, n) => { const b = $(id); if (b) { b.hidden = !n; b.textContent = n } }
  set('#badge-assistant', S.tab === 'assistant' && document.visibilityState === 'visible' ? 0 : unread)
  set('#bell-count', S.inbox.length)
}

// Read aloud. The hub's voice makes MP3 that plays in an <audio> element, as media: it goes wherever the
// phone's media goes (Bluetooth, Android Auto) and shows in the media controls. Without a voice on the hub
// the browser's own speechSynthesis reads (on Android it doesn't play as media, and long text can fail).
let speaking = null
const player = new Audio()
player.preload = 'auto'
player.hidden = true
document.body.append(player) // on the page, so checks (and devtools) can find it
const doneSpeaking = () => { if (speaking === null) return; speaking = null; paintThreads(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none' }
player.addEventListener('ended', doneSpeaking)
player.addEventListener('error', () => { if (player.getAttribute('src')) { toast("Couldn't read that aloud"); stopSpeaking() } })
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => player.play().catch(() => {}))
  navigator.mediaSession.setActionHandler('pause', () => player.pause())
  navigator.mediaSession.setActionHandler('stop', () => stopSpeaking())
}

function stopSpeaking() {
  player.pause()
  player.removeAttribute('src')
  player.load()
  if ('speechSynthesis' in window) speechSynthesis.cancel()
  doneSpeaking()
}

async function speak(m) {
  if (speaking === m.id) return stopSpeaking()
  stopSpeaking()
  const text = window.md.plain(m.text)
  speaking = m.id
  paintThreads()
  let url = null
  try {
    url = (await api('POST', '/speech', { text })).url
  } catch (err) {
    if (err.status !== 503) { toast(err.message); speaking = null; return paintThreads() }
  }
  if (speaking !== m.id) return // tapped again (or another reply) while the hub got ready
  if (!url) return speakInBrowser(m, text)
  player.src = url
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: text.slice(0, 80), artist: 'Limeade', album: S.openChat ? 'Chat' : 'Assistant',
      artwork: [{ src: '/icons/192.png?v=2', sizes: '192x192', type: 'image/png' }, { src: '/icons/512.png?v=2', sizes: '512x512', type: 'image/png' }],
    })
    navigator.mediaSession.playbackState = 'playing'
  }
  player.play().catch((err) => { if (err.name !== 'AbortError') { toast("Couldn't play it: " + err.message); stopSpeaking() } })
}

/** The fallback: the browser's own voice. Chrome drops an utterance spoken right after cancel(), so it waits a tick. */
function speakInBrowser(m, text) {
  if (!('speechSynthesis' in window)) { speaking = null; paintThreads(); return toast("This browser can't read aloud") }
  const u = new SpeechSynthesisUtterance(text.slice(0, 3900)) // Android's voices refuse more than 4000 characters
  u.lang = document.documentElement.lang || 'en-US'
  u.onend = u.onerror = () => { if (speaking === m.id) doneSpeaking() }
  speakInBrowser.last = u // kept, or Chrome can collect it and never call onend
  setTimeout(() => { if (speaking === m.id) speechSynthesis.speak(u) }, 50)
}

/**
 * One conversation on screen (the Assistant, or a chat on the Chat page): its thread box, what's streaming
 * and the approvals waiting in it. `after` runs after each paint.
 */
/** A thread shows its latest this many messages; "Show earlier" adds this many more each tap. */
const THREAD_PAGE = 40

function convo(id, box, { empty, after } = {}) {
  const V = { id, box, chat: null, streaming: {}, liveSteps: {}, approvals: [], error: null, toBottom: false, once: false, shown: THREAD_PAGE, empty, after }
  // Follow the end of the thread unless the user scrolled up to read (only their own scrolling counts).
  V.end = threadEnd.follow(box)
  return V
}

/** Applies a live event to a conversation; false when it isn't about it. */
function applyEvent(V, name, d) {
  if (!V?.chat || d.chatId !== V.id) return false
  if (name === 'message') {
    // A turn's reply goes where it showed while running: above his messages still waiting (d.before).
    const rest = V.chat.messages.filter((m) => m.id !== d.message.id)
    const at = d.before ? rest.findIndex((m) => m.id === d.before) : -1
    V.chat.messages = at < 0 ? [...rest, d.message] : [...rest.slice(0, at), d.message, ...rest.slice(at)]
    delete V.streaming[d.message.id]
    delete V.liveSteps[d.message.id]
  } else if (name === 'events_hidden') {
    for (const m of V.chat.messages) if (d.messageIds.includes(m.id)) m.silent = true
  } else if (name === 'delta') {
    V.streaming[d.messageId] = liveTurn.addPiece(V.streaming[d.messageId], d.text, d.at)
  } else if (name === 'live') {
    // A turn picked up after a hub restart: everything it has said so far, in place of what we had.
    V.streaming[d.messageId] = d.text || ''
    V.liveSteps[d.messageId] = d.steps || []
    if (!d.text) delete V.streaming[d.messageId]
  } else if (name === 'step') {
    ;(V.liveSteps[d.messageId] ||= []).push(d.step)
  } else if (name === 'busy') {
    V.chat.busy = !!d.busy
    if (!V.chat.busy) delete V.chat.activity
    if (d.waiting) V.chat.waiting = d.waiting
    if (!V.chat.busy) liveTurn.settle(V)
  } else if (name === 'approval') {
    V.approvals = [...V.approvals.filter((a) => a.id !== d.id), d]
  } else return false
  return true
}

function paintThread() { paintConvo(S.assistant) }
/** Repaints every conversation on screen (e.g. a read-aloud button changed). */
function paintThreads() { paintThread(); if (S.openChat) paintConvo(S.openChat) }

function paintConvo(V) {
  const box = V.box
  const A = V
  const atBottom = V.end.stuck
  box.replaceChildren()
  if (!A.chat) {
    box.append(h('div', { class: 'empty' }, A.error || 'Connecting…'))
    return V.after?.()
  }
  // Tool-only turns in a row show as one activity row (#24); the chat's own messages stay as they are.
  const msgs = liveTurn.foldActivity(A.chat.messages)
  if (!msgs.length && !A.chat.busy && !A.approvals.length && V.empty) {
    box.append(h('div', { class: 'empty' }, typeof V.empty === 'function' ? V.empty() : V.empty))
  }
  // The running turn sits above his messages still waiting their turn, so what showed first stays first.
  const waiting = A.chat.waiting || []
  const liveAt = liveTurn.slot(msgs, waiting)
  const running = queuedShown(V)
  V.live = h('div', { class: 'live-turn', 'data-queued': String(running) })
  // Only the latest messages: painting hundreds (and their markdown) on every change is what made
  // switching to a long thread freeze. Earlier ones come in a page at a time.
  const from = liveTurn.windowStart(msgs.length, V.shown, liveAt)
  if (from) box.append(h('button', { class: 'status-line show-earlier', onclick: () => showEarlier(V) }, 'Show earlier messages'))
  let last = 0
  for (const [i, m] of msgs.entries()) {
    if (i < from) continue
    if (i === liveAt) box.append(V.live)
    const t = new Date(m.at).getTime()
    if (!last || t - last >= 10 * 60000) box.append(h('div', { class: 'divider' }, timeLabel(m.at)))
    last = t
    if (m.role === 'user') box.append(userMessage(m, V.id, running && waiting.includes(m.id)))
    else if (m.role === 'event') box.append(h('div', { class: 'event-line' }, m.text))
    else if (m.role === 'error') box.append(h('div', { class: 'error-line' }, m.text))
    else box.append(reply(m))
    box.lastChild.dataset.id = m.id
  }
  if (liveAt >= msgs.length) box.append(V.live)
  paintLive(V)
  for (const a of A.approvals) box.append(approvalCard(a, V))
  if (atBottom || V.toBottom || !V.once) V.end.toEnd()
  V.toBottom = false
  V.once = true
  V.after?.()
}

/** The next page of earlier messages above, keeping what he was reading where it was. */
function showEarlier(V) {
  const fromEnd = V.box.scrollHeight - V.box.scrollTop
  V.shown += THREAD_PAGE
  paintConvo(V)
  V.box.scrollTop = V.box.scrollHeight - fromEnd
}

/** How many messages to show so message `id` is among them (a bell item, a monitor run further back). */
function shownWith(V, id) {
  if (!V.chat) return V.shown
  const msgs = liveTurn.foldActivity(V.chat.messages)
  return liveTurn.shownFor(msgs.length, msgs.findIndex((m) => m.id === id), V.shown)
}
/** Paints message `id` if it's further back than what the thread shows. */
function revealMessage(V, id) {
  const shown = shownWith(V, id)
  if (shown !== V.shown) { V.shown = shown; paintConvo(V) }
}

/** His messages waiting behind a turn that has started showing: they say "Queued". */
function queuedShown(V) {
  return !!(V.chat.busy && V.chat.waiting?.length && (Object.keys(V.streaming).length || Object.keys(V.liveSteps).length))
}

/** The running turn at the bottom of a thread: what it's doing and what it has said so far. */
function paintLive(V) {
  const A = V
  if (V === S.assistant) paintActivity()
  if (!V.live) return
  if (!(A.chat.busy || Object.keys(A.streaming).length)) return V.live.replaceChildren()
  if (V.live.dataset.queued !== String(queuedShown(V))) return paintConvo(V) // a waiting message's label changes
  const ids = Object.keys(A.streaming).length ? Object.keys(A.streaming) : Object.keys(A.liveSteps)
  const id = ids[ids.length - 1]
  const steps = A.liveSteps[id] || []
  // What it wrote before its latest step is a note on the way. What it is writing since then may be the
  // reply: held back until the whole reply lands, with "Writing…" in the activity line meanwhile.
  const { notes, reply: now, writing } = liveTurn.liveView(A.streaming[id], steps, A.chat.busy)
  const running = A.chat.busy && !writing ? steps[steps.length - 1] : null
  // The newest update shows whole, as a message like its replies; the ones before it fold behind
  // "N earlier updates". The activity line stays apart below it.
  const { earlier, latest } = liveTurn.liveUpdates(notes)
  put(V.live, updatesFold(id, earlier),
    latest ? h('div', { class: 'reply' }, h('div', { class: 'md reply-card', html: window.md.render(latest.text) })) : null,
    // The Assistant's chat says this once, in the activity line over its composer.
    V === S.assistant && !$('#assistant-activity')?.hidden ? null : progressLine(steps, notes, running, writing),
    now ? h('div', { class: 'reply' }, h('div', { class: 'md reply-card', html: window.md.render(now) })) : null)
  // A step that runs on: repaint now and then so its time keeps counting.
  clearTimeout(V.tick)
  if (running?.since) V.tick = setTimeout(() => liveSoon(V), 15000)
}

/**
 * Over the Assistant's composer while its chat is busy: one line, what the router and the Assistant are doing
 * now. Tapped (or swiped down to close), one row per step on his latest message, newest last. Gone when idle.
 */
const ROUTED_HOLD = 1200
function paintActivity() {
  const box = $('#assistant-activity')
  const A = S.assistant
  if (!box || !A.chat) return
  const ids = Object.keys(A.streaming).length ? Object.keys(A.streaming) : Object.keys(A.liveSteps)
  const id = ids[ids.length - 1]
  const steps = (id && A.liveSteps[id]) || []
  const { writing } = liveTurn.liveView(A.streaming[id], steps, A.chat.busy)
  let rows = window.runningJobs.activity(A.chat.activity, steps, { busy: A.chat.busy, writing, line: stepLine.line })
  // Where the router sent his message ("Router: → Shop codes") stays on the line a moment, even when the hand-off
  // or the Assistant's first step comes at once, so he sees where it went.
  const routed = rows.findLast((r) => r.who === 'Router' && r.text.startsWith('→'))
  if (routed && A.routed?.row.text !== routed.text) A.routed = { row: { ...routed, now: true }, at: performance.now() }
  const left = A.routed ? ROUTED_HOLD - (performance.now() - A.routed.at) : 0
  const held = left > 0 ? A.routed.row : null
  if (!held && !routed) A.routed = null
  clearTimeout(A.routedTimer)
  if (held) A.routedTimer = setTimeout(paintActivity, left + 20)
  if (!rows.length && held) rows = [held]
  box.hidden = !rows.length
  if (!rows.length) { box.classList.remove('open'); return box.replaceChildren() }
  const open = box.classList.contains('open')
  const toggle = () => { box.classList.toggle('open'); paintActivity() }
  const last = held || rows[rows.length - 1]
  const icon = (r) => svg(r.who === 'Router' ? ICON.route : ICON[STEP_ICON[r.kind] || 'chip'])
  put(box,
    h('button', { class: 'status-line live activity-now', 'aria-expanded': String(open), 'aria-label': `${window.runningJobs.now([last])} Show steps`, onclick: toggle },
      icon(last), h('span', { class: 'shimmer' }, h('b', {}, `${last.who}: `), window.runningJobs.now([last]).slice(last.who.length + 2)), svg(ICON[open ? 'chevD' : 'chevR'])),
    open ? h('ol', { class: 'activity-rows', 'aria-label': 'Steps on your latest message' }, rows.map((r) => h('li', { class: r.now ? 'now' : '' },
      icon(r), h('span', { class: 'line' }, h('b', {}, r.who), ' ', r.cmd ? [`${r.verb} `, h('span', { class: 'mono' }, r.cmd)] : r.text, r.why ? h('span', { class: 'why' }, ` · ${r.why}`) : null)))) : null)
}
// Swipe the open list down to close it.
{
  let y0 = null
  const box = $('#assistant-activity')
  box?.addEventListener('touchstart', (e) => { y0 = e.touches[0].clientY }, { passive: true })
  box?.addEventListener('touchend', (e) => {
    if (y0 !== null && e.changedTouches[0].clientY - y0 > 40 && box.classList.contains('open')) { box.classList.remove('open'); paintActivity() }
    y0 = null
  }, { passive: true })
}

/**
 * Streamed text arrives many times a second. Repainting the whole thread (and every message's markdown)
 * for each piece is what froze typing; instead only the live reply is redrawn, at most every 100 ms and
 * in an animation frame, and the composer is never touched.
 */
function liveSoon(V) {
  if (V.liveTimer) return
  const wait = Math.max(0, 100 - (performance.now() - (V.liveAt || 0)))
  V.liveTimer = setTimeout(() => requestAnimationFrame(() => {
    V.liveTimer = null
    V.liveAt = performance.now()
    if (!V.chat) return
    if (!V.live?.isConnected || V.live.parentNode !== V.box) return paintConvo(V)
    paintLive(V)
    V.end.keep()
  }), wait)
}

/** The user's message: their photos as thumbnails and other files as cards, then the text. */
function userMessage(m, chatId, queued) {
  const el = sentMessage(m, chatId)
  return queued ? h('div', { class: 'sent queued' }, el, h('div', { class: 'queued-note' }, 'Queued after the reply above')) : el
}

function sentMessage(m, chatId) {
  const files = m.attachments || []
  if (!files.length) return h('div', { class: 'bubble' }, m.text)
  const url = (a) => `/chats/${encodeURIComponent(chatId)}/attachments/${a.id}`
  return h('div', { class: 'sent' },
    h('div', { class: 'sent-files' }, files.map((a) => isPhoto(a.type)
      ? h('a', { class: 'thumb', href: url(a), target: '_blank', rel: 'noopener', 'aria-label': a.name }, h('img', { src: url(a), alt: a.name, loading: 'lazy' }))
      : h('a', { class: 'file-card', href: url(a), download: a.name }, svg(ICON.file), h('span', {}, h('span', { class: 'fname' }, a.name), h('span', { class: 'fmeta' }, fileMeta(a)))))),
    m.text ? h('div', { class: 'bubble' }, m.text) : null)
}
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
const isPhoto = (type) => PHOTO_TYPES.includes(type)
function fileMeta(a) {
  const ext = (a.name.match(/\.([a-z0-9]+)$/i)?.[1] || 'file').toUpperCase()
  const kb = a.size / 1024
  return `${ext} · ${kb < 1024 ? `${Math.max(1, Math.round(kb))} KB` : `${(kb / 1024).toFixed(1)} MB`}`
}

/**
 * Finished text never changes, but its thread is repainted on every event: its markdown is turned into
 * HTML once and kept (the latest few hundred).
 */
const mdCache = new Map()
function mdHtml(text) {
  let html = mdCache.get(text)
  if (html === undefined) {
    html = window.md.render(text)
    if (mdCache.size >= 400) mdCache.delete(mdCache.keys().next().value)
  } else mdCache.delete(text)
  mdCache.set(text, html)
  return html
}

function reply(m) {
  return h('div', { class: 'reply' },
    updatesFold(m.id, m.notes || []),
    m.steps?.length ? statusLine(m.steps, false) : null,
    m.text ? h('div', { class: 'md reply-card', html: mdHtml(m.text) }) : null,
    // Nothing to copy or read aloud without text: no buttons and no blank space under the activity line.
    m.text ? h('div', { class: 'reply-actions' },
      h('button', { 'aria-label': 'Copy', onclick: () => navigator.clipboard?.writeText(m.text).then(() => toast('Copied')) }, svg(ICON.copy)),
      // A worker's reply in the Assistant chat: his answer to it goes straight to that worker, while it's open.
      m.job && S.workers?.some((w) => w.chatId === m.job) ? h('button', { 'aria-label': 'Reply to this worker', onclick: () => replyToJob(m) }, svg(ICON.replyTo)) : null,
      h('button', { 'aria-label': 'Read aloud', class: speaking === m.id ? 'on' : '', onclick: () => speak(m) }, svg(speaking === m.id ? ICON.stop : ICON.speak)),
    ) : null,
  )
}

/** Replies whose updates on the way are unfolded; kept by id, so a reply that lands stays as it was. */
const openUpdates = new Set()

/**
 * What a turn wrote on the way (between its steps), each update apart and in order, folded behind one
 * line so the reply below stays easy to find.
 */
function updatesFold(id, notes) {
  if (!notes.length) return null
  const open = openUpdates.has(id)
  const count = `${notes.length} earlier ${notes.length === 1 ? 'update' : 'updates'}`
  const box = h('div', { class: 'updates' },
    h('button', {
      class: 'status-line', 'aria-expanded': String(open),
      onclick: () => { open ? openUpdates.delete(id) : openUpdates.add(id); box.replaceWith(updatesFold(id, notes)) },
    }, count, svg(open ? ICON.chevD : ICON.chevR)),
    open ? notes.map((n) => h('div', { class: 'md turn-note update', html: mdHtml(n.text) })) : null)
  return box
}

/**
 * While a turn runs: one line that follows its latest step ("Reading notes.md…", "Starting a worker…"),
 * with the soft light sweep the Claude apps use on in-progress text. When the turn ends the reply shows
 * the usual collapsed "Ran 3 commands ›" line instead.
 */
function progressLine(steps, notes, running, writing) {
  const last = steps[steps.length - 1]
  const line = !writing && last ? stepLine.line(last, false) : null
  const text = line?.mono ? line.text : `${line ? line.text : writing ? 'Writing' : 'Thinking'}…`
  // How long the step it's on has run, so a stuck tool shows (Stop stays in the composer).
  const took = running?.since ? liveTurn.elapsed(Date.now() - new Date(running.since).getTime()) : ''
  return h('button', { class: `status-line live${line ? ' cmdline' : ''}`, onclick: steps.length ? () => stepsSheet(steps, true, notes) : null },
    line ? svg(ICON[STEP_ICON[line.kind]]) : null,
    h('span', { class: `shimmer${line?.mono ? ' mono' : ''}` }, line ? stepLine.short(line).replace(/(?<!…)$/, line.mono ? '' : '…') : text),
    line && steps.length > 1 ? h('span', { class: 'more' }, `+${steps.length - 1}`) : null, took ? h('span', { class: 'took' }, took) : null)
}

function statusLine(steps, running) {
  const text = statusLabel(steps, running)
  if (!text) return null
  if (!steps.length) return h('button', { class: 'status-line' }, text)
  const last = stepLine.line(steps[steps.length - 1], true)
  return h('button', { class: 'status-line cmdline', 'aria-label': `${text}, latest: ${last.text}`, onclick: () => stepsSheet(steps, running) },
    svg(ICON[STEP_ICON[last.kind]]), h('span', { class: `line${last.mono ? ' mono' : ''}` }, stepLine.short(last)),
    steps.length > 1 ? h('span', { class: 'more' }, `+${steps.length - 1}`) : null,
    svg(ICON.chevR))
}

const STEP_ICON = { cmd: 'term', read: 'file', edit: 'pencil', search: 'search', worker: 'person', web: 'globe', other: 'chip' }
const stepLine = window.stepLine

function stepsSheet(steps, running, notes = []) {
  const n = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`
  sheet(running ? `Running · ${n}` : n, stepLine.counts(steps), h('div', { class: 'steps' },
    steps.map((s, i) => {
      const l = stepLine.line(s, !running)
      const more = l.full && l.full !== l.text
      const row = h('button', {
        class: `step k-${l.kind}`, 'aria-expanded': 'false',
        onclick: () => row.setAttribute('aria-expanded', String(row.getAttribute('aria-expanded') !== 'true')),
      }, h('span', { class: 'ico' }, svg(ICON[STEP_ICON[l.kind]])),
        h('span', { class: 'what' },
          h('span', { class: l.mono ? 'code' : 'words' }, l.text),
          more ? h('span', { class: 'code full' }, l.full) : null))
      return [notes.filter((x) => x.before === i).map((x) => h('div', { class: 'note' }, x.text)), row]
    })))
}

function approvalCard(a, V) {
  const card = h('div', { class: 'approval', 'data-approval': a.id })
  const answer = async (decision, message) => {
    card.replaceChildren(h('div', { class: 'working' }, h('span', { class: 'spin' })))
    try {
      await api('POST', `/approvals/${a.id}`, { decision, ...(message ? { message } : {}) })
      V.approvals = V.approvals.filter((x) => x.id !== a.id)
      paintConvo(V)
    } catch (e) { toast(e.message); paintConvo(V) }
  }
  const tellIt = () => {
    const input = h('input', { class: 'grow', placeholder: 'What should it do instead?', style: 'flex:1;height:44px;padding:0 12px;border-radius:12px;border:1px solid var(--line2);background:var(--bg);outline:0' })
    const send = () => answer('no', input.value.trim() || undefined)
    input.addEventListener('keydown', (e) => e.key === 'Enter' && send())
    opts.replaceChildren(h('div', { class: 'instead' }, input, h('button', { class: 'round fill', 'aria-label': 'Send', onclick: send }, svg(ICON.up))))
    input.focus()
  }
  // An added agent's request offers only the choices the agent offered (a.choices); built-ins offer all three.
  const offers = (c) => !a.choices || a.choices.includes(c)
  let n = 0
  const opts = h('div', {},
    offers('yes') ? h('button', { class: 'opt first', onclick: () => answer('yes') }, h('span', { class: 'n' }, String(++n)), 'Yes') : null,
    a.alwaysLabel && offers('always') ? h('button', { class: 'opt', onclick: () => answer('always') }, h('span', { class: 'n' }, String(++n)),
      h('span', {}, "Yes, and don't ask again for ", h('span', { class: 'mono' }, a.alwaysLabel), ' here')) : null,
    offers('no') ? h('button', { class: 'opt', onclick: tellIt }, h('span', { class: 'n' }, String(++n)), 'No, and tell it what to do differently') : null,
  )
  card.append(
    h('div', { class: 'who' }, `${a.chatTitle} wants to ${a.tool === 'Bash' ? 'run' : `use ${a.tool}`}`),
    h('div', { class: 'cmd' }, h('span', { class: 'tool-tag mono' }, a.tool), h('span', { class: 'mono' }, a.text || a.description)),
    opts,
  )
  return card
}

// ---------- composer (Assistant and Toolbox "Change it…") ----------

const MAX_FILE_MB = 20
const MAX_FILES = 5

function composer({ hint, onSend, chips, busy, onStop, upload }) {
  const ta = h('textarea', { rows: 1, placeholder: hint, enterkeyhint: 'enter' })
  const chipsBox = h('div', { class: 'chips' })
  const action = h('button', { class: 'round' })
  // Files (with `upload`): picked with +, uploaded at once, sent with the next message.
  const tray = h('div', { class: 'tray', hidden: true })
  const picker = h('input', { type: 'file', hidden: true, multiple: true })
  const plus = upload ? h('button', { class: 'round plus', 'aria-label': 'Add photos and files', onclick: () => attachSheet() }, svg(ICON.plus)) : null
  const el = h('div', { class: 'composer' }, tray, ta, h('div', { class: 'row' }, plus, chipsBox, action), picker)
  let files = [] // { key, file, preview, done: attachment | null, error }
  let listening = null
  let sending = false
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 220) + 'px'; ta.style.overflowY = ta.scrollHeight > 220 ? 'auto' : 'hidden' }
  const uploading = () => files.some((f) => !f.done)
  const send = async () => {
    const text = ta.value.trim()
    if ((!text && !files.length) || sending) return
    if (uploading()) return toast('Still uploading…')
    sending = true
    // The text leaves the box as it goes, so Enter can't send it twice; anything typed meanwhile is new.
    const sent = files
    ta.value = ''
    grow()
    paint()
    try {
      await onSend(text, sent.map((f) => f.done))
      for (const f of sent) if (f.preview) URL.revokeObjectURL(f.preview)
      files = files.filter((f) => !sent.includes(f))
      paintTray()
    } catch (e) {
      if (text) { ta.value = composerDraft.afterFailedSend(text, ta.value); grow() }
      toast(e.message)
    } finally { sending = false; paint() }
  }
  function attachSheet() {
    // The input is clicked inside the tap itself (phones only open pickers from a tap).
    const pick = (accept, capture) => () => {
      picker.accept = accept
      if (capture) picker.setAttribute('capture', 'environment'); else picker.removeAttribute('capture')
      picker.multiple = !capture
      picker.click()
      el2.close()
    }
    const row = (icon, name, hint2, onclick) => h('button', { class: 'pick attach-pick', onclick }, svg(icon), h('span', {}, h('div', { class: 'name' }, name), h('div', { class: 'hint2' }, hint2)))
    const el2 = sheet('Add to message', `Up to ${MAX_FILES} files, ${MAX_FILE_MB} MB each.`,
      row(ICON.photo, 'Photos', 'Pictures and screenshots from your library', pick('image/*')),
      row(ICON.camera, 'Camera', 'Take a photo now', pick('image/*', true)),
      row(ICON.file, 'Files', 'PDFs, text, spreadsheets, documents', pick('')))
  }
  picker.addEventListener('change', () => {
    const picked = [...picker.files]
    picker.value = ''
    addFiles(picked)
  })
  // Paste: files (a screenshot, a copied image) attach like picked ones; text pastes as text.
  if (upload) ta.addEventListener('paste', (e) => {
    const pasted = clip.filesFrom(e.clipboardData)
    if (!pasted.length) return
    e.preventDefault()
    addFiles(pasted)
  })
  /** Picked, pasted or dropped files: checked, uploaded at once, shown in the tray. */
  function addFiles(list) {
    for (const file of list) {
      if (files.length >= MAX_FILES) { toast(`Up to ${MAX_FILES} files per message`); break }
      if (file.size > MAX_FILE_MB * 1024 * 1024) { toast(`${file.name} is over ${MAX_FILE_MB} MB`); continue }
      const f = { key: Math.random(), file, preview: PHOTO_TYPES.includes(file.type) ? URL.createObjectURL(file) : null, done: null }
      files.push(f)
      upload(file).then((a) => { f.done = a }).catch((e) => {
        toast(`${file.name}: ${e.message}`)
        files = files.filter((x) => x !== f)
      }).finally(() => { paintTray(); paint() })
    }
    paintTray()
    paint()
  }
  function paintTray() {
    tray.hidden = !files.length
    put(tray, files.map((f) => h('div', { class: 'tray-item' + (f.preview ? ' photo' : '') },
      f.preview ? h('img', { src: f.preview, alt: f.file.name }) : h('div', { class: 'tray-file' }, svg(ICON.file), h('span', { class: 'fname' }, f.file.name)),
      f.done ? null : h('div', { class: 'tray-wait' }, h('span', { class: 'spin' })),
      h('button', { class: 'tray-x', 'aria-label': `Remove ${f.file.name}`, onclick: () => {
        if (f.preview) URL.revokeObjectURL(f.preview)
        files = files.filter((x) => x !== f)
        paintTray()
        paint()
      } }, svg(ICON.close)))))
  }
  const mic = () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SR) return toast("This browser can't take dictation")
    if (listening) { listening.stop(); return }
    const r = new SR()
    r.interimResults = true
    r.lang = navigator.language || 'en-US'
    const before = ta.value.trim()
    r.onresult = (e) => {
      const said = [...e.results].map((x) => x[0].transcript).join('')
      ta.value = before ? `${before} ${said}` : said
      grow()
    }
    r.onend = () => { listening = null; paint() }
    r.onerror = () => { listening = null; paint() }
    listening = r
    r.start()
    paint()
  }
  function paint() {
    const hasText = ta.value.trim().length > 0 || files.length > 0
    action.replaceChildren()
    action.onclick = null
    if (hasText) { action.className = 'round fill'; action.append(svg(ICON.up)); action.onclick = send; action.disabled = sending; action.ariaLabel = 'Send' }
    else if (el.busy && onStop) { action.className = 'round'; action.append(svg(ICON.stop)); action.onclick = onStop; action.ariaLabel = 'Stop' }
    else { action.className = 'round' + (listening ? ' live' : ''); action.append(svg(ICON.mic)); action.onclick = mic; action.ariaLabel = 'Speak' }
  }
  ta.addEventListener('input', () => { grow(); paint() })
  // Enter sends on a computer; on phones Enter is a new line (the arrow sends).
  ta.addEventListener('keydown', (e) => {
    if (composerDraft.sendsOnEnter(e, matchMedia('(hover: hover) and (pointer: fine)').matches)) { e.preventDefault(); send() }
  })
  el.setChips = (list) => chipsBox.replaceChildren(...list)
  el.setBusy = (b) => { el.busy = b; paint() }
  el.addFiles = upload ? addFiles : null
  el.busy = !!busy
  if (chips) el.setChips(chips)
  paint()
  return el
}

function chip(label, soft, onclick, icon) {
  return h('button', { class: 'chip', onclick }, icon ? svg(icon) : null, h('span', {}, label),
    soft ? h('span', { class: 'soft' }, soft) : null, svg(ICON.chevD))
}

/**
 * `agent` (chats and the Assistant): the chat's engine, and the sheet lets him switch it. `role`: the role's
 * name when the chat runs as one (the Assistant, a worker), so the chip reads "Role · Engine · Model".
 */
function modelChip(model, effort, onPick, forAssistant, agent, role) {
  const pick = () => modelSheet(model, effort, onPick, forAssistant, agent)
  if (modelRemoved(model)) {
    const el = chip(byWidth('Model removed — pick another', 'Model removed'), null, pick)
    el.classList.add('warn')
    return el
  }
  // A phone shows the role and the model's short name; the engine and effort are in the sheet.
  const line = RV.workerLine({ role, engine: agent ? agentName(agent) : null, model: modelLabel(model) }, shortModelLabel)
  const el = chip(byWidth(line.wide, line.narrow), takesEffort(model) ? cap(effort) : null, pick)
  el.classList.add('model')
  return el
}

/** The model list and which agents this hub has (Codex: installed, signed in). */
function takeModels(r) {
  S.models = r.groups
  S.agents = r.agents || { claude: { installed: true, signedIn: true } }
}

/** Claude's and Codex's own models take an effort level; local ones don't; an added agent's when it says so. */
const takesEffort = (id) => /^(claude|codex):/.test(id || '') || (/^agent:/.test(id || '') && !!S.models?.some((g) => g.models.some((m) => m.id === id && m.efforts)))
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex' }
const RV = window.roleView
/** A role's name for chips and workers ("developer" -> "Developer"). */
const roleName = (id) => RV.roleName(id, S.roles)
const roleWatchers = new Set() // open role pages: each repaints itself when the roles change
/** The roles and their engine + model menus. A hub without them (older, or its own fleet scripts) leaves S.roles null. */
function loadRoles() {
  return api('GET', '/roles').then((r) => {
    S.roles = r.roles
    paintComposerChips()
    S.openChat?.paintChips?.()
    if (S.tools && S.toolKind === 'agent') paintToolbox()
    for (const refresh of roleWatchers) refresh()
  }).catch(() => {})
}
/** Agents added in Settings (by configuration), as /models lists them. */
const customAgents = () => Object.keys(S.agents || {}).filter((a) => S.agents[a]?.custom)
/** Under an agent in the picker when it can't run its own models yet. */
const agentNote = (st) => (!st ? null : !st.installed ? 'not installed' : !st.signedIn ? 'not signed in' : null)
const agentName = (agent) => AGENT_NAMES[agent || 'claude'] || S.agents?.[agent]?.name || agent
/** Which model groups an agent runs: its own, and local models (built-in agents only). */
const agentRuns = (agent, g) => g.agent ? g.agent === agent : ((g.engine === 'local' && !!AGENT_NAMES[agent || 'claude']) || g.engine === (agent || 'claude'))

S.assistant = convo('assistant', $('#thread'), {
  empty: 'Your assistant. Ask it to start work; worker news shows up here.',
  after: () => { paintBadges(); markSeenOnScreen(); paintComposerAction() },
})

const assistantComposer = composer({
  hint: 'Message…',
  upload: (file) => api('POST', `/chats/assistant/attachments?name=${encodeURIComponent(file.name || 'photo.jpg')}`, file),
  onSend: async (text, files = []) => {
    // "/new" starts a fresh agent conversation (the next turn reads the handoff, where there is one).
    if (text === '/new') { await api('POST', '/chats/assistant/new-session'); await loadAssistant(); return toast('Started fresh') }
    S.assistant.toBottom = true // his own message: always follow the thread to the end
    // The activity line shows from the tap, not from when the hub's first event arrives.
    const chat = S.assistant.chat
    const shown = chat && !chat.busy
    if (shown) { chat.busy = true; if (S.hub?.router && !files.length) chat.activity = [{ who: 'Router', text: 'Reading your message' }]; paintActivity() }
    let m
    try {
      const replyTo = S.replyTo?.id
      m = await api('POST', '/chats/assistant/messages', { text, ...(files.length ? { attachments: files.map((a) => a.id) } : {}), ...(replyTo ? { replyTo } : {}) })
      if (replyTo) { S.replyTo = null; paintComposerChips() }
    } catch (e) {
      if (shown && S.assistant.chat === chat) { chat.busy = false; delete chat.activity; paintActivity() }
      throw e
    }
    if (chat && !chat.messages.some((x) => x.id === m.id)) { chat.messages.push(m); chat.busy = true }
    paintThread()
  },
  onStop: () => api('POST', '/chats/assistant/stop').catch((e) => toast(e.message)),
})
$('#assistant-composer').append(assistantComposer)

// Files dragged onto a chat (on a computer) attach like picked ones.
function acceptDrops(view, into) {
  let depth = 0 // dragenter/leave fire for every child crossed
  const lit = (on) => view.classList.toggle('drop', on)
  view.addEventListener('dragenter', (e) => { if (!clip.dragHasFiles(e.dataTransfer)) return; depth++; lit(true) })
  view.addEventListener('dragleave', () => { if (depth && !--depth) lit(false) })
  view.addEventListener('dragover', (e) => { if (clip.dragHasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } })
  view.addEventListener('drop', (e) => {
    depth = 0
    lit(false)
    if (!clip.dragHasFiles(e.dataTransfer)) return
    e.preventDefault()
    into.addFiles(clip.filesFrom(e.dataTransfer))
  })
}
acceptDrops($('#view-assistant'), assistantComposer)

function paintComposerChips() {
  const chat = S.assistant.chat
  if (!chat) return
  const update = (patch) => api('PATCH', '/chats/assistant', patch).then((c) => {
    const was = S.assistant.chat.agent || 'claude'
    Object.assign(S.assistant.chat, { model: c.model, effort: c.effort, mode: c.mode, agent: c.agent })
    if ((c.agent || 'claude') !== was) toast(`${agentName(c.agent)} takes it from here, with the recent conversation`)
    paintComposerChips()
  }).catch((e) => toast(e.message))
  const mode = MODES.find((m) => m[0] === chat.mode) || MODES[2]
  const to = S.replyTo
  assistantComposer.setChips([
    ...(to ? [h('button', { class: 'chip', 'aria-label': 'Stop replying to this worker', onclick: () => { S.replyTo = null; paintComposerChips() } }, svg(ICON.replyTo), h('span', {}, `To ${to.title}`), svg(ICON.close))] : []),
    modelChip(chat.model, chat.effort, (model, effort, agent) => update({ model, effort, agent }), true, chat.agent || 'claude', roleName('assistant')),
    modeChip(mode[3], () => modeSheet(chat.mode, (m) => update({ mode: m }))),
  ])
}
/** Reply to a worker's message: his next message goes to that worker (tap the chip to cancel). */
function replyToJob(m) {
  S.replyTo = { id: m.id, title: (/^\[([^\]]+)\]/.exec(m.text)?.[1] || 'this worker').slice(0, 40) }
  paintComposerChips()
  assistantComposer.querySelector('textarea')?.focus()
}
/** The mode chip: shield and one short word, never cut. */
function modeChip(label, onclick) {
  const el = chip(label, null, onclick, ICON.shield)
  el.classList.add('mode')
  return el
}
function paintComposerAction() { assistantComposer.setBusy(!!S.assistant.chat?.busy) }

// ---------- sheets and dialogs ----------

function sheet(title, subtitle, ...body) {
  const root = $('#sheet-root')
  // Our own step back after closing: the popstate it fires must not also close the page under the sheet.
  const close = () => { root.replaceChildren(); if (history.state?.sheet) { sheetClosing = true; history.back() } }
  const el = h('div', { class: 'sheet', role: 'dialog' }, h('div', { class: 'handle' }), h('h2', {}, title), subtitle ? h('div', { class: 'subtitle' }, subtitle) : null, ...body)
  root.replaceChildren(h('div', { class: 'scrim', onclick: close }), el)
  wentElsewhere()
  history.pushState({ sheet: true }, '')
  el.close = close
  return el
}

function dialog({ title, text, ok, danger, onOk, cancel = true }) {
  const root = $('#sheet-root')
  const close = () => root.replaceChildren()
  root.replaceChildren(
    h('div', { class: 'scrim', onclick: cancel ? close : null }),
    h('div', { class: 'dialog', role: 'alertdialog' }, h('h3', {}, title), h('p', {}, text),
      h('div', { class: 'acts' },
        cancel ? h('button', { onclick: close }, 'Cancel') : null,
        h('button', { class: danger ? 'danger' : '', onclick: () => { close(); onOk() } }, ok))),
  )
}

/**
 * `forAssistant`: true for the Assistant and Chat page, false for Toolbox drafts. `agent` (chats and the
 * Assistant) adds the agent switch: Claude Code or Codex; onPick then gets the agent too.
 */
async function modelSheet(model, effort, onPick, forAssistant, agent) {
  let cur = model
  let eff = effort
  let ag = agent || 'claude'
  // The switch shows once the hub says it has Codex (installed or not); Toolbox drafts never switch.
  const switchable = () => agent !== undefined && (!!S.agents?.codex || customAgents().length > 0)
  const list = h('div')
  const sub = h('div', { class: 'subtitle' })
  const el = sheet(forAssistant ? 'Model' : `Models on ${hubName()}`, null, sub, list)
  const pick = (id) => { cur = id; onPick(cur, eff, ag) }
  // A model this agent runs (its own or local), or none.
  const fits = (id) => S.models.some((g) => agentRuns(ag, g) && g.models.some((m) => m.id === id))
  const paint = () => {
    sub.textContent = !forAssistant ? 'Claude runs on your subscription; the rest run on your machines.'
      : ag === 'codex' ? 'Codex runs its own models on your OpenAI sign-in, or a local model on your machines.'
      : 'Claude runs on your subscription; local models run on your machines.'
    list.replaceChildren()
    if (switchable()) {
      const codex = S.agents.codex || { installed: false, signedIn: false }
      // One row per engine, like the model rows below, so a third or fourth engine fits.
      list.append(h('div', { class: 'section' }, 'Runtime'), ...['claude', ...(S.agents.codex ? ['codex'] : []), ...customAgents()].map((a) =>
        h('button', {
          class: 'pick' + (a === ag ? ' on' : ''), disabled: a !== ag && !S.agents[a]?.installed,
          onclick: () => {
            if (a === ag) return
            ag = a
            // The model stays when the new agent runs it too (a local model); otherwise he picks one.
            if (fits(cur)) onPick(cur, eff, ag)
            paint()
          },
        }, h('span', { class: 'radio' }), h('span', {}, h('div', { class: 'name' }, agentName(a)), agentNote(S.agents[a]) ? h('div', { class: 'hint2' }, agentNote(S.agents[a])) : null))))
      const setUp = (agentId) => h('button', { class: 'linkbtn', onclick: () => {
        addEventListener('popstate', () => setTimeout(() => openAgentSetup(agentId)), { once: true })
        el.close()
      } }, 'Set it up')
      if (S.agents.codex && !codex.installed) list.append(h('div', { class: 'hint picker-foot' }, "Codex isn't installed on this box yet. ", setUp('codex')))
      else if (ag === 'codex' && !codex.signedIn) list.append(h('div', { class: 'hint picker-foot' }, "Codex isn't signed in, so its own models are off. Local models work in it now. ", setUp('codex')))
      if (ag === 'claude' && agentNote(S.agents.claude)) list.append(h('div', { class: 'hint picker-foot' }, `Claude Code is ${agentNote(S.agents.claude)}, so Claude's models are off. Local models still chat. `, setUp('claude')))
      if (S.agents[ag]?.custom && !S.agents[ag].installed) list.append(h('div', { class: 'hint picker-foot' }, `${agentName(ag)} can't run now: check it in Settings.`))
      if (!fits(cur)) list.append(h('div', { class: 'hint picker-foot' }, `Pick a model for ${agentName(ag)}.`))
    }
    for (const g of S.models) {
      if (!agentRuns(ag, g)) continue
      list.append(h('div', { class: 'section' }, g.online || g.engine !== 'local' ? g.title : `${g.title} · offline`))
      for (const m of g.models) {
        list.append(h('button', {
          class: 'pick' + (m.id === cur ? ' on' : ''), disabled: !g.online,
          onclick: () => { pick(m.id); if (takesEffort(m.id)) paint(); else el.close() },
        }, h('span', { class: 'radio' }), h('span', {}, h('div', { class: 'name' }, m.label, forAssistant && m.chatOnly ? h('span', { class: 'default-tag' }, 'Chat only') : null), m.hint ? h('div', { class: 'hint2' }, m.hint) : null)))
      }
      if (g.engine !== 'local' && cur.startsWith(g.agent ? `agent:${g.agent}:` : `${g.engine}:`) && takesEffort(cur)) {
        list.append(h('div', { class: 'efforts' }, ['low', 'medium', 'high'].map((e) =>
          h('button', { class: e === eff ? 'on' : '', onclick: () => { eff = e; onPick(cur, eff, ag); paint() } }, cap(e)))))
      }
    }
    if (!S.models.length) list.append(h('div', { class: 'working' }, h('span', { class: 'spin' })))
    if (forAssistant) {
      list.append(h('div', { class: 'hint picker-foot' }, 'Add more in ', h('button', { class: 'linkbtn', onclick: () => {
        // Open the page once the sheet's own step back has happened, so back closes the page, not the sheet.
        addEventListener('popstate', () => setTimeout(openLocalModels), { once: true })
        el.close()
      } }, 'Local Models')))
    }
  }
  paint()
  try { takeModels(await api('GET', '/models')); paint() } catch (e) { toast(e.message) }
}

/** plain: whether "Just chat" is picked, for a local model that offers it; undefined when it isn't offered. */
function modeSheet(mode, onPick, plain) {
  const rows = plain === undefined ? MODES : [...MODES, PLAIN_CHAT]
  if (plain) mode = PLAIN_CHAT[0]
  const el = sheet('When to ask you', 'For this conversation.', rows.map(([id, name, desc]) =>
    h('button', { class: 'pick' + (id === mode ? ' on' : ''), onclick: () => { onPick(id); el.close() } },
      h('span', { class: 'radio' }),
      h('span', {}, h('div', { class: 'name' }, name, id === 'auto' ? h('span', { class: 'default-tag' }, 'Default') : null), h('div', { class: 'hint2' }, desc)))))
}

// ---------- local models: add and remove Ollama models on the user's machines ----------

/** Machines with their installed models and pulls; the library and each model's tags (read by the hub). */
S.local = { machines: null, error: null, library: null, tags: {} }
const localViews = new Set() // repaint functions of the open local-model pages

async function loadLocalMachines() {
  try { S.local.machines = (await api('GET', '/local-models')).machines; S.local.error = null } catch (e) { S.local.error = e.message }
  for (const paint of localViews) paint()
}

function onLocalEvent(name, d) {
  if (name === 'pull' && S.local.machines) {
    const m = S.local.machines.find((x) => x.id === d.machine)
    if (m) m.pull = d
    if (d.state === 'done') toast(isEmbeddingRef(d.tag) ? `${d.tag} is ready` : `${d.tag} is ready to pick`)
    if (d.state === 'failed') toast(`${d.tag} didn't download: ${d.error || 'failed'}`)
  }
  if (name === 'local_models' || (name === 'pull' && d.state !== 'pulling')) {
    api('GET', '/models').then((r) => { takeModels(r); paintComposerChips() }).catch(() => {})
    if (localViews.size) return loadLocalMachines()
  }
  for (const paint of localViews) paint()
}

/** Opens a page whose paint runs again on every local-model change while it's open.
 *  Wide windows: a whole page in the main area, like Settings, with Local models lit in the sidebar. */
function localPage(build, route = null) {
  openPage((page) => {
    page.classList.add('full-page', 'models-page')
    const paint = build(page)
    localViews.add(paint)
    new MutationObserver((_, obs) => { if (!page.isConnected) { localViews.delete(paint); obs.disconnect() } }).observe($('#pages'), { childList: true })
    paint()
  }, { route })
}

/** Whether the library says this model (or tag) is an embedding model. */
const isEmbeddingRef = (ref) => !!S.local.library?.models?.some((x) => x.name === ref.split(':')[0] && x.capabilities.includes('embedding'))

const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`)

function pullRow(m) {
  const p = m.pull
  if (!p) return null
  if (p.state === 'pulling') {
    return h('div', { class: 'cardrow pullrow' },
      h('div', { class: 'grow' },
        h('div', { class: 'mono' }, `Downloading ${p.tag}`),
        h('div', { class: 'progress' }, h('span', { style: `width:${p.percent}%` })),
        h('div', { class: 'small' }, p.total ? `${gb(p.completed)} of ${gb(p.total)} · ${p.percent}%` : cap(p.status || 'starting'))),
      h('button', { class: 'linkbtn', onclick: () => api('POST', `/local-models/${m.id}/cancel`).catch((e) => toast(e.message)) }, 'Cancel'))
  }
  if (p.state === 'failed') return h('div', { class: 'cardrow' }, h('div', { class: 'grow small' }, `${p.tag} didn't download: ${p.error || 'failed'}`))
  if (p.state === 'cancelled') return h('div', { class: 'cardrow' }, h('div', { class: 'grow small' }, `Stopped downloading ${p.tag}.`))
  return null
}

function openLocalModels() {
  panelClosed()
  localPage((page) => {
    const body = h('div', { class: 'pagebody flush' })
    page.append(pageBar('Local Models', 'Ollama on your machines'), body)
    loadLocalMachines()
    return () => {
      // Where Limeade finds Ollama, when it talks to one directly (no LiteLLM): fixable even when it isn't answering.
      const address = S.hub?.ollamaUrl !== undefined ? [
        h('div', { class: 'section' }, 'Ollama address'),
        h('div', { class: 'card' }, h('button', { class: 'cardrow', onclick: () => editOllama(S.hub.ollamaUrl, (r) => { S.hub = r; loadLocalMachines() }) },
          h('span', { class: 'grow' }, h('div', { class: 'mono' }, S.hub.ollamaUrl), h('div', { class: 'small' }, 'Where Limeade finds Ollama')), svg(ICON.chevR))),
      ] : null
      if (S.local.error && !S.local.machines) return put(body, h('div', { class: 'note' }, S.local.error), address)
      if (!S.local.machines) return put(body, h('div', { class: 'working' }, h('span', { class: 'spin' })))
      put(body, S.local.machines.map((m) => [
        h('div', { class: 'section machine-head' }, h('span', { class: 'dot' + (m.online ? ' on' : '') }),
          [m.label, m.online ? 'online' : 'offline', m.memoryGb ? `${m.memoryGb} GB GPU memory` : '', m.installedLabel && `${m.installedLabel} installed`].filter(Boolean).join(' · ')),
        h('div', { class: 'card' },
          !m.online ? h('div', { class: 'cardrow' }, h('div', { class: 'grow small' }, `${m.label} isn't answering. It may be asleep or off the network; its models stay in the picker.`)) : null,
          pullRow(m),
          m.models.map((x) => h('div', { class: 'cardrow' },
            h('div', { class: 'grow' },
              h('div', { class: 'line1' }, h('span', { class: 'mono' }, x.tag),
                h('span', { class: 'plugin-tag' }, x.kind === 'embedding' ? 'Embedding' : x.tools ? 'tools' : 'Chat only')),
              x.goodFor ? h('div', { class: 'good-for' }, x.goodFor) : null,
              h('div', { class: 'small' }, [x.parameterSize, x.sizeLabel, x.fit.startsWith('Fits') ? null : x.fit,
                x.usedBy?.length ? `Used by ${x.usedBy.join(', ')}` : null].filter(Boolean).join(' · '))),
            h('button', { class: 'iconbtn', 'aria-label': `Remove ${x.tag}`, onclick: () => removeModel(m, x) }, svg(ICON.trash)))),
          m.online && !m.models.length ? h('div', { class: 'cardrow' }, h('div', { class: 'grow small' }, 'No chat models yet.')) : null,
          m.online ? h('button', { class: 'cardrow', disabled: m.pull?.state === 'pulling', onclick: () => openAddModel(m.id) },
            svg(ICON.plus), h('div', { class: 'grow' }, 'Add a model'), svg(ICON.chevR)) : null),
      ]), h('div', { class: 'hint' }, 'Models that can use tools work in Claude Code with your files; the rest are marked Chat only. Embedding models power search tools and stay out of the model picker.'), address)
    }
  }, ['models'])
}

function removeModel(m, x) {
  const frees = `This deletes it from ${m.label}${x.sizeLabel ? ` and frees ${x.sizeLabel}` : ''}`
  const users = x.usedBy?.join(' and ')
  dialog({
    title: `Remove ${x.tag}?`,
    text: x.kind !== 'embedding' ? `${frees}, and takes ${x.name} out of the model picker. Chats that use it will need another model.`
      : users ? `${users} uses this. ${frees}; ${x.usedBy.length === 1 ? 'its' : 'their'} search will stop working until ${x.usedBy.length === 1 ? "it's" : "they're"} switched to another embedding model.`
      : `${frees}. Nothing on this list uses it, but anything else that embeds with it will stop working.`,
    ok: 'Remove', danger: true,
    onOk: async () => {
      try { await api('DELETE', `/local-models/${m.id}/models/${encodeURIComponent(x.tag)}`); toast(`Removed ${x.tag}`) } catch (e) { toast(e.message) }
      loadLocalMachines()
    },
  })
}

function fitClass(f) { return f ? `fit-${f.fit}` : '' }

function openAddModel(machineId) {
  let query = ''
  localPage((page) => {
    const m0 = S.local.machines.find((x) => x.id === machineId)
    const input = h('input', { type: 'search', placeholder: 'Search models', oninput: (e) => { query = e.target.value.trim().toLowerCase(); paint() } })
    const list = h('div')
    const sub = h('div', { class: 'sub' }, 'From the Ollama library')
    page.append(pageBar(`Add to ${m0.label}`, sub), h('div', { class: 'pagebody flush' }, h('div', { class: 'search' }, svg(ICON.search), input), list))
    if (!S.local.library) {
      api('GET', '/local-models/library').then((r) => { S.local.library = r; paint() }).catch((e) => { S.local.library = { error: e.message, models: [] }; paint() })
    }
    function paint() {
      const m = S.local.machines?.find((x) => x.id === machineId) || m0
      const lib = S.local.library
      if (lib?.fallback) sub.textContent = "ollama.com couldn't be read; a short built-in list"
      if (!lib) return put(list, h('div', { class: 'working' }, h('span', { class: 'spin' })))
      if (lib.error) return put(list, h('div', { class: 'note' }, lib.error))
      const models = lib.models.filter((x) => !query || x.name.includes(query) || x.description.toLowerCase().includes(query))
      const byName = /^[a-z0-9][a-z0-9._/-]*(:[a-z0-9][a-z0-9._-]*)?$/i.test(query) && !lib.models.some((x) => x.name === query)
      put(list,
        m.pull?.state === 'pulling' ? h('div', { class: 'card' }, pullRow(m)) : null,
        models.slice(0, 80).map((x) => h('button', { class: 'row-item', onclick: () => modelTagsSheet(m, x) },
          h('div', { class: 'body' },
            h('div', { class: 'line1' }, h('span', { class: 't mono', style: 'flex:initial' }, x.name),
              h('span', { class: 'plugin-tag' }, x.capabilities.includes('embedding') ? 'Embedding' : x.capabilities.includes('tools') ? 'tools' : 'Chat only'),
              x.capabilities.includes('vision') ? h('span', { class: 'plugin-tag' }, 'vision') : null),
            x.goodFor ? h('div', { class: 'good-for' }, x.goodFor) : null,
            x.description ? h('div', { class: 's' }, x.description) : null,
            x.sizes.length ? h('div', { class: 'sizes' }, x.sizes.map((s) => h('span', { class: `size ${fitClass(s.fits[m.id])}`, title: s.fits[m.id]?.label || '' }, s.size))) : null))),
        models.length > 80 ? h('div', { class: 'hint' }, `${models.length - 80} more: search to narrow it down.`) : null,
        byName ? h('button', { class: 'row-item', onclick: () => confirmPull(m, query, null) },
          h('div', { class: 'body' }, h('div', { class: 'line1' }, h('span', { class: 't' }, `Add “${query}” by name`)), h('div', { class: 's' }, 'Any model or tag from ollama.com, as you would type it after ollama pull.'))) : null,
        !models.length && !byName ? h('div', { class: 'note' }, 'No models match.') : null,
        h('div', { class: 'hint' }, `Green sizes fit the ${m.short}, amber ones are tight, grey ones are too big (they run, slowly).`),
      )
    }
    return paint
  })
}

/** One library model: its tags with download sizes and fit on this machine; tap one to add it. */
async function modelTagsSheet(m, x) {
  const list = h('div', {}, h('div', { class: 'working' }, h('span', { class: 'spin' })))
  const el = sheet(x.name, x.description, list)
  let tags
  try { tags = S.local.tags[x.name] ||= (await api('GET', `/local-models/library/${encodeURIComponent(x.name)}`)).tags } catch (e) { return put(list, h('div', { class: 'note' }, e.message)) }
  const have = new Set(m.models.map((i) => i.tag))
  if (!tags.length) return put(list, h('div', { class: 'note' }, 'No downloadable tags found for this model.'))
  put(list, tags.map((t) => {
    const fit = t.fits[m.id]
    const on = have.has(t.tag)
    return h('button', { class: 'pick', disabled: on, onclick: () => { el.close(); setTimeout(() => confirmPull(m, t.tag, t), 0) } },
      h('span', { class: `size big ${fitClass(fit)}` }, t.tag.split(':')[1]),
      h('span', { style: 'flex:1;min-width:0' },
        h('div', { class: 'name mono' }, t.tag, on ? h('span', { class: 'default-tag' }, 'Installed') : null),
        h('div', { class: 'hint2' }, [t.sizeLabel, t.context && `${t.context} context`, fit?.label].filter(Boolean).join(' · '))))
  }), h('div', { class: 'hint' }, x.capabilities.includes('embedding') ? "Embedding model: for search tools. It won't show in the model picker."
    : x.capabilities.includes('tools') ? 'Can use tools: it works in Claude Code with your files.' : "Can't use tools: it will be Chat only."))
}

function confirmPull(m, tag, t) {
  const fit = t?.fits?.[m.id]
  dialog({
    title: `Download ${tag}?`,
    text: `To ${m.label}${t?.sizeLabel ? `, ${t.sizeLabel}` : ''}.${fit && fit.fit !== 'fits' ? ` ${fit.label}: it will run slowly.` : ''} ${isEmbeddingRef(tag) ? "It's an embedding model, so it shows on this page but not in the model picker" : "It shows in the model picker when it's done"}; you can cancel while it downloads.`,
    ok: 'Download',
    onOk: async () => {
      try {
        const p = await api('POST', `/local-models/${m.id}/pull`, { name: tag })
        const mm = S.local.machines?.find((x) => x.id === m.id)
        if (mm) mm.pull = p
        for (const paint of localViews) paint()
      } catch (e) { toast(e.message) }
    },
  })
}

// ---------- pages (pushed over the tabs; the phone's back gesture closes them) ----------

// Wide windows (desktop): the drawer is a fixed sidebar and pages open in a panel beside the list.
const wide = matchMedia('(min-width: 1024px)')
wide.addEventListener('change', () => { if (wide.matches) closeDrawer() })

const pageStack = []
// A reload, the installed app opening or Forward is bringing pages back: { hash, start }, `hash` the whole of it
// and `start` false for Forward. The URL and the saved route say `hash` until it's done, so a brief error or a
// second reload meanwhile loses nothing. null as soon as he goes somewhere himself: that wins.
let comingBack = null
let puttingBack = null // set to that while it opens one of its own pages
function wentElsewhere() {
  if (!comingBack || puttingBack) return
  comingBack = null
  syncRoute()
}
/**
 * `fromList`: opened from a row in a list; on a wide window it takes the panel's place instead of stacking.
 * `route`: what the page shows, as [kind, ...args] (route.js), so a reload comes back to it; none for editors.
 */
function openPage(build, { fromList = false, route = null } = {}) {
  wentElsewhere()
  const under = screenHash()
  const el = h('div', { class: 'page' })
  el.route = route
  if (fromList && wide.matches && pageStack.length) {
    const extra = pageStack.length - 1
    for (const p of pageStack.splice(0)) p.remove()
    pageStack.push(el)
    $('#pages').append(el)
    // It takes the first page's entry too, or closing it would land on (and reopen) a page it replaced.
    if (extra) { pagesClosing = true; history.go(-extra) } else history.replaceState({ page: 1 }, '')
  } else {
    pageStack.push(el)
    $('#pages').append(el)
    // Forward: the page's history entry is there already. Coming back on start-up: it isn't (the app opened
    // straight onto it), so it gets one, and Back has what's under it to return to.
    if (puttingBack && !puttingBack.start) history.replaceState({ page: pageStack.length }, '')
    else {
      if (puttingBack) history.replaceState(null, '', location.pathname + under)
      history.pushState({ page: pageStack.length }, '')
    }
  }
  syncRoute()
  build(el)
  return el
}
/** A page's tab changed (Insights' Boards/Traces, a job's Timeline/Checks): the URL says so. */
function setPageRoute(el, route) {
  el.route = route
  wentElsewhere()
  syncRoute()
}
/** What's on screen, in route.js's terms. */
const onScreenRoute = () => ({ tab: S.tab, tabArgs: S.tab === 'playground' ? [window.playgroundTestShown?.()] : [], pages: pageStack.map((p) => p.route) })
const screenHash = () => route.format(onScreenRoute())
/** The URL's hash follows what's on screen, on the current history entry, so Back, Forward and reload agree. */
function syncRoute() {
  const hash = comingBack ? comingBack.hash : screenHash()
  // A notification's ?tab= or ?item= has been read by now; left in, it would win over the hash on a reload.
  if (hash !== location.hash || location.search) history.replaceState(history.state, '', location.pathname + hash)
  try { localStorage.setItem('limeade.route', hash) } catch {}
}
function closePage() { if (pageStack.length) history.back() }
/** Closes the pages stacked over `el` (Insights' tabs close the trace pages over them), keeping `el` open. */
let pagesClosing = false
function closePagesAbove(el) {
  const at = pageStack.indexOf(el)
  if (at < 0 || at === pageStack.length - 1) return
  wentElsewhere()
  const gone = pageStack.splice(at + 1)
  for (const p of gone) p.remove()
  pagesClosing = true
  history.go(-gone.length)
  syncRoute()
}
/** Wide: switching pages in the sidebar closes the panel, which belonged to the old list. */
function closeAllPages() {
  const n = pageStack.length
  if (!n) return
  wentElsewhere()
  for (const p of pageStack.splice(0)) p.remove()
  history.go(-n)
  panelClosed()
  syncRoute()
}
/** The panel emptied: no list row is the open one any more. */
function panelClosed() {
  if (!S.panelFor) return
  S.panelFor = null
  paintMonitors()
  paintChats()
  if (S.tools) paintToolbox()
}
let drawerClosing = false
let sheetClosing = false
window.addEventListener('popstate', () => {
  if (viewerNav.popped()) return // the file viewer was on top: Back closed it, nothing under it
  if (window.playgroundAssistant?.popped()) return // the Playground's skill editor or Assistant sheet, likewise
  if (drawerClosing) { drawerClosing = false; return } // our own step back after closing the drawer
  if (sheetClosing) { sheetClosing = false; return } // likewise after closing a sheet
  if (pagesClosing) { pagesClosing = false; return } // likewise after closePagesAbove
  comingBack = null // Back or Forward while pages were coming back: they stay closed
  if (!drawerRoot.hidden) { drawerRoot.hidden = true; $('#menu').setAttribute('aria-expanded', 'false'); return }
  if ($('#sheet-root').children.length) { $('#sheet-root').replaceChildren(); return }
  // Forward, onto a page or a Playground test that was open: put it back from the URL rather than closing one.
  const r = route.parse(location.hash)
  if (history.state?.page > pageStack.length) return goForward(r)
  const otherTest = r?.tab === 'playground' && r.tabArgs[0] && r.tabArgs[0] !== onScreenRoute().tabArgs[0]
  if (history.state?.viewer && otherTest) return goForward(r)
  if (history.state?.coming && (otherTest || r?.pages.length > pageStack.length)) return goForward(r, true)
  if (!pageStack.length && window.playgroundTestPopped?.()) return // an open Playground test: Back returns to its list
  if (pageStack.length && history.state?.page === pageStack.length) return // Back from a page that never came: the one here stays
  const top = pageStack.pop()
  if (top) top.remove()
  if (!pageStack.length) panelClosed()
})
// Whatever that step did (or skipped), the URL now says what's on screen.
window.addEventListener('popstate', () => syncRoute())
// Wide: Esc closes a sheet or dialog, else the side panel (not while typing in it).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && viewerNav.open) return viewerNav.close()
  if (e.key !== 'Escape' || !wide.matches || !drawerRoot.hidden) return
  const root = $('#sheet-root')
  if (root.children.length) { if (history.state?.sheet) history.back(); else root.replaceChildren(); return }
  if (pageStack.length && !/^(TEXTAREA|INPUT)$/.test(document.activeElement?.tagName)) closePage()
})

function pageBar(title, sub, ...actions) {
  return h('div', { class: 'pagebar' },
    h('button', { class: 'back', 'aria-label': 'Back', onclick: closePage }, svg(ICON.back)),
    h('div', { class: 'titles' }, h('h1', {}, title), sub ? h('div', { class: 'sub' }, sub) : null),
    ...actions)
}

// ---------- Chat: any model, on a machine and in a folder the user picks ----------

const LOCAL_NOTE = 'Chat only: it can\'t use files or commands, so nothing is written to the folder.'

async function loadChats() {
  try {
    S.chats = (await api('GET', '/chats')).chats
    S.chatsError = null
  } catch (e) { S.chatsError = e.message }
  paintChats()
}

async function loadPlaces() {
  try { S.places = await api('GET', '/places') } catch {}
  return S.places
}

/** "/home/me/dev/x" -> "~/dev/x". */
function shortFolder(path) {
  const home = S.places?.home
  if (home && path === home) return '~'
  if (home && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`
  return path.replace(/^\/home\/[^/]+(?=\/|$)/, '~')
}

/** This computer's name, as the hub is set up ("This computer", or a server's own name). */
const hubName = () => S.hub?.machine || S.places?.machines[0]?.label || 'This computer'

function machineLabel(id) {
  return S.places?.machines.find((m) => m.id === id)?.label || (id === 'homelab' ? hubName() : id)
}

/** The folder chip: "~" or the last folder ("dev", "notes-app"); the header and picker show the whole path. */
function folderName(where) {
  const path = shortFolder(where?.folder || '~/dev')
  return path.split('/').filter(Boolean).pop() || path
}

/** "This computer · ~/dev/notes-app" */
function whereLabel(where) {
  return where ? `${machineLabel(where.machine)} · ${shortFolder(where.folder)}` : hubName()
}

function paintChats() {
  const box = $('#chats')
  if (!box) return
  if (!S.chats) return put(box, S.chatsError ? h('div', { class: 'note' }, S.chatsError) : h('div', { class: 'working' }, h('span', { class: 'spin' })))
  if (!S.chats.length) return put(box, h('div', { class: 'note' }, 'No chats yet. Tap + to talk to any of your models.'))
  put(box, S.chats.map(chatRow))
}

function chatRow(c) {
  const on = S.panelFor === `c:${c.id}`
  return h('div', { class: 'chat-row' + (on ? ' on' : '') },
    h('button', { class: 'row-item' + (on ? ' on' : ''), onclick: () => openChat(c.id, true) },
      h('div', { class: 'body' },
        h('div', { class: 'line1' },
          S.chatBusy?.[c.id] ? h('span', { class: 'state-dot st-working pulse', style: 'margin-top:0' }) : null,
          h('span', { class: 't' }, c.title), h('span', { class: 'ago' }, ago(c.updatedAt))),
        h('div', { class: 'now' }, `${c.agent && c.agent !== 'claude' ? `${agentName(c.agent)} · ` : ''}${modelLabel(c.model)} · ${whereLabel(c.where)}`),
        c.preview ? h('div', { class: 's one' }, c.preview) : null)),
    h('button', { class: 'row-more', 'aria-label': `Rename or delete ${c.title}`, onclick: () => chatActions(c) }, svg(ICON.more)))
}

/** A chat was made, renamed or deleted (here or on another device). */
function chatChanged(d) {
  if (!d?.id) return
  if (S.chats) {
    S.chats = S.chats.filter((c) => c.id !== d.id)
    if (!d.deleted) S.chats = [d, ...S.chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  const V = openChatView()
  if (V?.id === d.id) {
    if (d.deleted) { toast('That chat was deleted'); closePage() }
    else if (V.chat) { V.chat.title = d.title; V.paintHead() }
  }
  paintChats()
}

/** Messages and busy changes in chats: the list's preview line and working dot. */
let chatsReload = null
function chatListActivity(id, busy) {
  if (busy !== null) { (S.chatBusy ||= {})[id] = busy; paintChats() }
  clearTimeout(chatsReload)
  if (S.chats) chatsReload = setTimeout(loadChats, 500)
}

function openChatView() {
  return S.openChat?.box.isConnected ? S.openChat : null
}

async function newChat() {
  // An untouched new chat on top: open that rather than piling up empty ones.
  const top = S.chats?.[0]
  if (top && !top.preview && top.title === 'New chat') return openChat(top.id, true)
  try {
    // The model (and agent) of the latest chat; the hub puts it in ~/dev on the Homelab.
    const last = S.chats?.[0]
    const chat = await api('POST', '/chats', last ? { model: last.model, ...(last.agent ? { agent: last.agent } : {}) } : {})
    chatChanged({ id: chat.id, title: chat.title, model: chat.model, ...(chat.agent ? { agent: chat.agent } : {}), updatedAt: chat.updatedAt, preview: '', where: chat.where })
    openChat(chat.id, true)
  } catch (e) { toast(e.message) }
}

/**
 * Rename and delete; `extra` rows (the chat page's "When to ask you") go first, `after` rows (a worker's
 * "Stop worker") after Rename, and Delete (red) last. A row is [icon, name, hint2, then, danger]. `sub` replaces the folder line under the title.
 */
function chatActions(c, extra = [], { after = [], sub = null } = {}) {
  const row = ([icon, name, hint2, then, danger]) => h('button', { class: 'pick attach-pick' + (danger ? ' danger' : ''), onclick: () => { el.close(); setTimeout(then, 50) } },
    svg(icon), h('span', {}, h('div', { class: 'name' }, name), hint2 ? h('div', { class: 'hint2' }, hint2) : null))
  const el = sheet(c.title, sub ?? whereLabel(c.where),
    extra.map(row),
    row([ICON.pencil, 'Rename', null, () => renameChat(c)]),
    after.map(row),
    row([ICON.trash, 'Delete', null, () => deleteChat(c), true]))
  return el
}

function renameChat(c) {
  const input = h('input', { value: c.title, maxlength: 80, 'aria-label': 'Chat name' })
  const save = async () => {
    const title = input.value.trim()
    if (!title) return
    try {
      chatChanged(await api('PATCH', `/chats/${c.id}`, { title }).then((x) => ({ ...c, title: x.title, updatedAt: x.updatedAt })))
      el.close()
    } catch (e) { toast(e.message) }
  }
  input.addEventListener('keydown', (e) => e.key === 'Enter' && save())
  const el = sheet('Rename chat', null, h('div', { class: 'field', style: 'margin:6px 16px 12px' }, input),
    h('div', { style: 'padding:0 16px' }, h('button', { class: 'btn primary wide', onclick: save }, 'Save')))
  input.focus()
  input.select()
}

function deleteChat(c) {
  dialog({
    title: 'Delete this chat?', text: 'The conversation goes for good. Files it wrote in the folder stay.', ok: 'Delete', danger: true,
    onOk: async () => {
      try {
        await api('DELETE', `/chats/${c.id}`)
        if (openChatView()?.id === c.id) closePage()
        chatChanged({ ...c, deleted: true })
      } catch (e) { toast(e.message) }
    },
  })
}

/** A chat from a link (a notification): a worker's opens over the Assistant, never on the Chat list. */
async function openChatLink(id) {
  const chat = await api('GET', `/chats/${id}`).catch(() => null)
  if (chat?.worker) { setTab('assistant'); openChat(id) } else { setTab('chat'); openChat(id, true) }
}

/**
 * One chat, as a page: the thread, then the composer with its model, where and mode chips. `worker`: the
 * worker's id when tapping a worker opened it (its chat is the worker's page, so the URL names the worker).
 */
function openChat(id, fromList = false, worker = null) {
  // A worker's chat leaves the Chat list's highlight as it was.
  if (fromList && !worker) { S.panelFor = `c:${id}`; paintChats() }
  if (!S.places) loadPlaces().then(() => S.openChat?.paintHead())
  openPage((el) => {
    el.classList.add('chat-page')
    if (!fromList || worker) el.classList.add('full-page') // a worker's conversation covers the main area, list and all
    // On a phone the ask mode lives here, not on the composer row (it's rarely changed). A worker's chat adds
    // its reports, trace and stop.
    const more = h('button', { class: 'hbtn', 'aria-label': 'Chat options', onclick: () => {
      if (!V.chat) return
      const mode = canUseTools() ? [modeRow()] : []
      if (V.chat.worker) workerChatActions(V, mode)
      else chatActions(V.chat, mode)
    } }, svg(ICON.more))
    const bar = pageBar('Chat', ' ', more)
    const box = h('div', { class: 'scroll thread' })
    const host = h('div', { class: 'chat-composer' })
    el.append(listResizer(), bar, box, host)
    // Claude, Codex and local models alike run in an agent (Claude Code or Codex), in this folder; only a chat-only model doesn't.
    const canUseTools = () => !isChatOnly(V.chat?.model)
    // A local model's chat can be set to just chat ("Just chat" in the mode sheet).
    const plainChat = () => !!V.chat?.plainChat && String(V.chat?.model).startsWith('local:')
    const usesTools = () => canUseTools() && !plainChat()
    const V = convo(id, box, {
      empty: () => modelRemoved(V.chat.model)
        ? 'Model removed — pick another. The model this chat used is no longer on your machines.'
        : usesTools()
        ? `${takesEffort(V.chat.model) ? agentName(V.chat.agent) : `${modelLabel(V.chat.model)} in ${agentName(V.chat.agent)}`} works in ${shortFolder(V.chat.where?.folder || '~/dev')} on the ${machineLabel(V.chat.where?.machine || 'homelab')}. Files it writes land there.`
        : `${modelLabel(V.chat.model)} runs on your machines. ${LOCAL_NOTE}`,
      after: () => { comp.setBusy(!!V.chat?.busy); paintChips(); V.paintHead() },
    })
    V.paintHead = () => {
      if (!V.chat) return
      bar.querySelector('h1').textContent = V.chat.title
      bar.querySelector('.sub').textContent = whereLabel(V.chat.where) + (usesTools() ? '' : ' · chat only')
    }
    const update = (patch) => api('PATCH', `/chats/${id}`, patch).then((c) => {
      const was = V.chat.agent || 'claude'
      Object.assign(V.chat, { model: c.model, agent: c.agent, effort: c.effort, mode: c.mode, plainChat: c.plainChat, where: c.where, title: c.title, claudeSession: c.claudeSession, sessionAgent: c.sessionAgent })
      if ((c.agent || 'claude') !== was) {
        // A worker's chat stays off the Chat list: it opens from the top bar's workers icon and links.
        if (!V.chat.worker) chatChanged({ ...(S.chats || []).find((x) => x.id === id), id, title: c.title, model: c.model, agent: c.agent, updatedAt: c.updatedAt, where: c.where })
        if (V.chat.messages.length) toast(`${agentName(c.agent)} takes it from here, with the conversation so far`)
      }
      paintConvo(V)
      return c
    })
    const comp = composer({
      hint: 'Message…',
      upload: (file) => api('POST', `/chats/${id}/attachments?name=${encodeURIComponent(file.name || 'photo.jpg')}`, file),
      onSend: async (text, files = []) => {
        if (V.chat && modelRemoved(V.chat.model)) {
          modelSheet(V.chat.model, V.chat.effort, (model, effort, agent) => update({ model, effort, agent }).catch((e) => toast(e.message)), true, V.chat.agent || 'claude')
          throw new Error('Model removed — pick another')
        }
        V.toBottom = true
        const m = await api('POST', `/chats/${id}/messages`, { text, ...(files.length ? { attachments: files.map((a) => a.id) } : {}) })
        if (V.chat && !V.chat.messages.some((x) => x.id === m.id)) { V.chat.messages.push(m); V.chat.busy = true }
        paintConvo(V)
      },
      onStop: () => api('POST', `/chats/${id}/stop`).catch((e) => toast(e.message)),
    })
    host.append(comp)
    acceptDrops(el, comp)
    const fail = (e) => toast(e.message)
    const offersPlain = () => String(V.chat.model).startsWith('local:') && canUseTools()
    const pickMode = () => modeSheet(V.chat.mode, (m) => update(m === PLAIN_CHAT[0] ? { plainChat: true } : { mode: m, plainChat: false }).catch(fail), offersPlain() ? plainChat() : undefined)
    const modeOf = (chat) => (plainChat() ? PLAIN_CHAT : MODES.find((m) => m[0] === chat.mode) || MODES[2])
    const modeRow = () => [ICON.shield, 'When to ask you', modeOf(V.chat)[1], pickMode]
    const paintChips = () => {
      const chat = V.chat
      if (!chat) return
      const tools = usesTools()
      const mode = canUseTools() ? modeChip(modeOf(chat)[3], pickMode) : null
      mode?.classList.add('wide-only') // phones: in the "…" menu
      const whereChip = chip(folderName(chat.where), tools ? null : 'no files written', () => whereSheet(V, update), ICON.folder)
      whereChip.classList.add('where') // the first to give way when the row is tight
      comp.setChips([
        modelChip(chat.model, chat.effort, (model, effort, agent) => update({ model, effort, agent }).catch(fail), true, chat.agent || 'claude', roleName(chat.worker?.persona)),
        whereChip,
        mode,
      ].filter(Boolean))
    }
    V.paintChips = paintChips
    S.openChat = V
    V.load = async () => {
      try {
        const [chat, ap] = await Promise.all([api('GET', `/chats/${id}`), api('GET', '/approvals')])
        V.chat = chat
        liveTurn.settle(V)
        V.approvals = ap.approvals.filter((a) => a.chatId === id)
        V.error = null
      } catch (e) { V.error = e.message }
      paintConvo(V)
    }
    paintConvo(V)
    V.load()
  }, { fromList, route: worker ? ['worker', worker] : ['chat', id] })
}

/** Machine and folder for a chat. Recent folders first; browse from the current one, or search by name. */
async function whereSheet(V, update) {
  const places = S.places || (await loadPlaces())
  const tools = !isChatOnly(V.chat.model)
  let machine = V.chat.where?.machine || 'homelab'
  let at = null // the folder being browsed: { path, display, parent, folders }
  let query = ''
  let hidden = false
  let found = null
  const machinesBox = h('div')
  const list = h('div')
  const search = h('input', { type: 'search', placeholder: 'Search folders', 'aria-label': 'Search folders', enterkeyhint: 'search' })
  const useBtn = h('button', { class: 'btn primary wide' })
  const el = sheet('Where it works',
    tools ? `${agentName(V.chat.agent)} works in this folder. Files it writes land here.` : 'This model only chats: nothing is written to the folder.',
    machinesBox,
    h('div', { class: 'section' }, 'Folder'),
    h('label', { class: 'search', style: 'display:block;margin:4px 14px 8px' }, svg(ICON.search), search),
    list,
    h('div', { style: 'padding:12px 16px 0' }, useBtn))

  const choose = async (path) => {
    const had = !!V.chat.claudeSession && tools && path !== V.chat.where?.folder
    try {
      const c = await update({ where: { machine, folder: path } })
      el.close()
      toast(`Working in ${shortFolder(c.where.folder)}${had ? '; the conversation starts fresh there' : ''}`)
      S.places = null // recent folders changed
    } catch (e) { toast(e.message) }
  }
  const row = (f, onclick, extra) => h('button', { class: 'pick folder-pick', onclick },
    svg(ICON.folder), h('span', { class: 'grow' }, h('div', { class: 'name mono' }, f.name || f.display), f.name ? h('div', { class: 'hint2 mono' }, f.display) : null), extra || null)

  // Only one machine (Homelab) today: no choice to show. A second one brings the section back.
  const paintMachines = () => (places?.machines || []).length < 2 ? put(machinesBox) : put(machinesBox, h('div', { class: 'section' }, 'Machine'), places.machines.map((m) =>
    h('button', { class: 'pick' + (m.id === machine ? ' on' : ''), disabled: !m.online, onclick: () => { machine = m.id; paintMachines() } },
      h('span', { class: 'radio' }),
      h('span', {}, h('div', { class: 'name' }, m.label), h('div', { class: 'hint2' }, m.online ? (m.kind === 'this-box' ? 'This server' : 'Online') : m.note || 'Offline')))))

  const paintList = () => {
    useBtn.textContent = at ? `Use ${at.display}` : 'Use this folder'
    useBtn.disabled = !at
    useBtn.onclick = () => at && choose(at.path)
    if (query) {
      if (!found) return put(list, h('div', { class: 'working' }, h('span', { class: 'spin' })))
      return put(list, found.length
        ? found.map((f) => row({ display: f.display }, () => { search.value = ''; query = ''; browse(f.path) }))
        : h('div', { class: 'hint', style: 'padding-bottom:8px' }, 'No folders match.'))
    }
    const recent = (places?.recent || []).filter((f) => f.path !== at?.path)
    put(list,
      recent.length ? [h('div', { class: 'hint' }, 'Recent'), recent.map((f) => row({ display: f.display }, () => choose(f.path)))] : null,
      at ? [
        h('div', { class: 'hint', style: 'display:flex;gap:8px;align-items:center' },
          h('span', { class: 'grow mono', style: 'flex:1;color:var(--muted)' }, at.display),
          h('button', { class: 'linkbtn', style: 'font-size:13.5px', onclick: () => { hidden = !hidden; browse(at.path) } }, hidden ? 'Hide hidden folders' : 'Show hidden folders')),
        at.parent ? h('button', { class: 'pick folder-pick', onclick: () => browse(at.parent.path) }, svg(ICON.back), h('span', {}, h('div', { class: 'name' }, 'Up'), h('div', { class: 'hint2 mono' }, at.parent.display))) : null,
        at.folders.length ? at.folders.map((f) => row(f, () => browse(f.path), svg(ICON.chevR))) : h('div', { class: 'hint', style: 'padding-bottom:8px' }, 'No folders inside.'),
      ] : h('div', { class: 'working' }, h('span', { class: 'spin' })))
  }

  async function browse(path) {
    try {
      at = await api('GET', `/folders?path=${encodeURIComponent(path)}${hidden ? '&hidden=1' : ''}`)
    } catch (e) {
      // The chat's folder may be gone: start from the default instead.
      const fallback = places?.defaultFolder?.path
      if (fallback && path !== fallback) return browse(fallback)
      toast(e.message)
    }
    paintList()
  }

  let timer = null
  search.addEventListener('input', () => {
    clearTimeout(timer)
    query = search.value.trim()
    found = null
    paintList()
    if (!query) return
    const q = query
    timer = setTimeout(async () => {
      try {
        const r = await api('GET', `/folders?q=${encodeURIComponent(q)}`)
        if (q === query) { found = r.folders; paintList() }
      } catch (e) { toast(e.message) }
    }, 250)
  })

  paintMachines()
  paintList()
  browse(V.chat.where?.folder || places?.defaultFolder?.path || '~/dev')
}

// ---------- Workers ----------

async function loadWorkers() {
  try {
    S.workers = (await api('GET', '/workers')).workers
    S.workersError = null
  } catch (e) { S.workersError = e.message }
  paintRunning()
  paintBadges()
}

/** The top bar's person icon, left of the bell: accent with a count while workers run, dimmed when none do. */
function workersButton() {
  return h('button', { class: 'workers-btn idle', id: 'workers-btn', 'aria-haspopup': 'dialog', onclick: openRunning },
    svg(ICON.person), h('b', { class: 'badge', hidden: true }))
}

function paintRunning() {
  const rs = window.runningJobs.rows(S.workers, roleName)
  const btn = document.getElementById('workers-btn')
  if (btn) {
    btn.classList.toggle('idle', !rs.length)
    btn.setAttribute('aria-label', window.runningJobs.label(rs))
    btn.title = window.runningJobs.label(rs)
    const badge = btn.querySelector('.badge')
    badge.hidden = !rs.length
    badge.textContent = rs.length > 9 ? '9+' : String(rs.length)
  }
  const list = document.getElementById('running-list')
  if (list) put(list, rs.length ? rs.map((r) => h('button', {
    class: 'worker-run', onclick: () => openFromRunning(S.workers.find((w) => w.id === r.id)),
  }, h('span', { class: 'state-dot st-working pulse' }),
  h('span', { class: 'line' }, h('span', { class: 't' }, r.title), h('span', { class: 'd' }, window.runningJobs.detail(r))),
  svg(ICON.chevR))) : h('div', { class: 'note' }, 'Nothing running right now.'))
}

/** Tapped: one row per running worker (title, role, current step); a row opens that worker. */
let runningSheet = null
function openRunning() {
  runningSheet = sheet('Running', null, h('div', { id: 'running-list' }))
  paintRunning()
}

/** The sheet steps back in history as it closes: the worker opens after that, so Back from it returns here. */
function openFromRunning(w) {
  if (history.state?.sheet) addEventListener('popstate', () => setTimeout(() => openWorker(w)), { once: true })
  else setTimeout(() => openWorker(w))
  runningSheet?.close()
}

const STATE = { working: 'Working', needs: 'Needs you', idle: 'Idle', done: 'Done' }

/** A worker's "Role · Engine · Model" (wide and narrow), or null for a plain session on a server that doesn't say. */
function workerCombo(w) {
  const line = RV.workerLine({ role: roleName(w.role ?? w.agent), engine: w.engineLabel, model: w.modelLabel }, shortModelLabel)
  return line.wide ? line : null
}

/** Tapping a worker opens its chat; a fleet-script session, which has none, opens its reports instead. */
function openWorker(summary) {
  if (summary.chatId) openChat(summary.chatId, false, summary.id)
  else openWorkerReports(summary)
}

/** "Started 9:41 · Homelab · Designer · Claude Code · Opus 5.5": the worker's line in its chat's menu. */
const workerInfo = (w) => [w.startedAt && `Started ${timeLabel(w.startedAt)}`, w.machine, workerCombo({ ...w, modelLabel: w.modelLabel || w.model })?.wide].filter(Boolean).join(' · ')

function stopWorker(w, then) {
  dialog({
    title: `Stop ${w.title}?`, text: "It stops now and won't come back after a restart. Its work so far stays where it is.",
    ok: 'Stop worker', danger: true,
    onOk: async () => {
      try { await api('POST', `/workers/${encodeURIComponent(w.id)}/stop`); toast(`Stopped ${w.title}`); then?.(); loadWorkers() } catch (e) { toast(e.message) }
    },
  })
}

/** A worker's chat menu: its info line, then reports, trace and the chat's own rows, with Stop worker just above Delete. */
async function workerChatActions(V, extra) {
  const slug = V.chat.worker.slug
  const el = chatActions(V.chat, [...extra,
    [ICON.list, 'Reports and proof', 'What it reported, and the proof on its done', () => openWorkerReports({ id: slug, title: V.chat.title, state: 'idle' })],
    ...(debugOn() ? [[ICON.trace, 'Trace', 'Its steps, timings and checks', () => insightsTraces.openTrace(`job:${slug}`, { kind: 'job', title: V.chat.title })]] : []),
  ], {
    after: V.chat.worker.stopped ? [] : [[ICON.halt, 'Stop worker', null, () => stopWorker({ id: slug, title: V.chat.title }, closePage)]],
    sub: ' ',
  })
  const w = await api('GET', `/workers/${encodeURIComponent(slug)}`).catch(() => null)
  const line = el.querySelector('.subtitle')
  if (line) line.textContent = w ? workerInfo(w) : whereLabel(V.chat.where)
}

/** A worker's reports, newest first, each done with its proof. A fleet-script session's page also has Trace and Stop. */
function openWorkerReports(summary, fromList = false) {
  // Wide windows: it takes the whole main area over the list; Back, Esc or the browser's back return to it.
  openPage(async (page) => {
    page.classList.add('full-page')
    const body = h('div', { class: 'pagebody' }, h('div', { class: 'working' }, h('span', { class: 'spin' })))
    const sub = h('div', { class: 'sub' }, h('span', { class: `dot st-${summary.state}` }), STATE[summary.state])
    page.append(pageBar(summary.title, sub), body)
    let w
    try { w = await api('GET', `/workers/${encodeURIComponent(summary.id)}`) } catch (e) { body.replaceChildren(h('div', { class: 'error-line' }, e.message)); return }
    sub.replaceChildren(h('span', { class: `dot st-${w.state}` }), STATE[w.state])
    const own = !w.chatId // no chat to hold Trace and Stop in its menu
    put(body,
      w.job ? h('div', { class: 'job' }, w.job) : null,
      h('div', { class: 'meta' }, workerInfo(w)),
      h('div', { style: 'height:22px' }),
      w.lines.length ? [...w.lines].reverse().map((l) => h('div', { class: 'report' },
        h('div', { class: 'when' }, `${{ working: 'Working', paused: 'Paused', 'needs-decision': 'Needs you', blocked: 'Blocked', done: 'Done', failed: 'Failed' }[l.state] || l.state} · ${ago(l.at)}`),
        h('div', { class: 'what' }, l.text),
        proofLink(w, l))) : h('div', { class: 'meta' }, 'No reports yet.'),
      h('div', { style: 'height:10px' }),
      own && debugOn() ? [h('button', { class: 'btn ghost wide', onclick: () => insightsTraces.openTrace(`job:${w.id}`, { kind: 'job', title: w.title }) }, 'Trace'), h('div', { style: 'height:10px' })] : null,
      own ? h('button', { class: 'btn danger wide', onclick: () => stopWorker(w, closePage) }, 'Stop worker') : null,
    )
  }, { fromList, route: ['worker-reports', summary.id] })
}

// ---------- Proof on done: what a worker's done carried (checks, files, what it didn't check) ----------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Under a done report: a quiet way into its proof, or a quiet "No proof" when it was written without any. */
function proofLink(w, l) {
  if (l.state !== 'done' || l.proof === undefined) return null
  if (!l.proof) return h('div', { class: 'proof-none' }, 'No proof (reported with fleet status)')
  const p = l.proof
  const failed = p.checks.filter((c) => c.result !== 'pass').length
  const text = [plural(p.checks.length, 'check') + (failed ? ` (${failed} failed)` : ''), plural(p.files.length, 'file')].join(' · ')
  return h('button', { class: 'proof-link', onclick: () => openProof(w, l) }, h('span', {}, `Proof · ${text}`), svg(ICON.chevR))
}

/** A done's proof, one click under the worker: each check (the hub's own re-run said), the files, what wasn't checked. */
function openProof(w, l) {
  const p = l.proof
  openPage((page) => {
    page.classList.add('full-page')
    page.append(pageBar('Proof', h('span', {}, `${w.title} · ${timeLabel(l.at)}`)),
      h('div', { class: 'pagebody proof' },
        h('div', { class: 'what' }, p.summary),
        h('h3', {}, 'Checks'),
        p.checks.map((c) => h('div', { class: 'proof-check' },
          h('div', { class: 'line1' }, h('span', { class: `dot ${c.result === 'pass' ? 'on' : 'bad'}` }), h('span', { class: 't' }, c.what),
            h('span', { class: 'res' }, c.result === 'pass' ? 'Pass' : 'Fail')),
          c.command ? h('code', {}, c.command) : null,
          c.rerunResult ? h('div', { class: 'meta' }, `Re-run by Limeade: ${c.rerunResult.ok ? 'passed' : c.rerunResult.timedOut ? 'timed out' : `exit ${c.rerunResult.exit}`} in ${Math.max(1, Math.round(c.rerunResult.ms / 1000))} s`) : null,
          c.for ? h('div', { class: 'meta' }, `For item ${c.for}`) : null,
          c.output ? h('pre', {}, c.output) : null)),
        h('h3', {}, 'Files'),
        p.files.length
          ? p.files.map((f) => h('a', { class: 'proof-file', href: fileHref(f.path), onclick: (e) => { e.preventDefault(); openFile(fileHref(f.path)) } },
            h('span', { class: 'name' }, f.path.split('/').at(-1)), h('span', { class: 'meta' }, f.path)))
          : h('div', { class: 'meta' }, 'None; the checks\' output is the proof.'),
        h('h3', {}, 'Not checked'),
        h('ul', {}, p.notChecked.map((n) => h('li', {}, n)))))
  }, { route: ['proof', w.id, l.at] })
}

// ---------- Monitors: recurring jobs the Assistant set up; each one a thread of its runs he can reply in ----------

const MV = window.monitorView
/** Open monitor and run pages: each repaints itself when the hub says a monitor or run changed. */
const monitorPages = new Set()

async function loadMonitors() {
  try {
    S.monitors = MV.listFrom(await api('GET', '/monitors'))
    S.monitorsError = null
  } catch (e) { S.monitorsError = e.message }
  paintMonitors()
}

function monitorsChanged() {
  loadMonitors()
  for (const p of [...monitorPages]) p.isConnected ? p.refresh() : monitorPages.delete(p)
}

function paintMonitors() {
  const box = $('#monitors')
  box.replaceChildren()
  if (S.monitorsError) return box.append(h('div', { class: 'note' }, S.monitorsError))
  if (!S.monitors) return box.append(h('div', { class: 'working' }, h('span', { class: 'spin' })))
  if (!S.monitors.length) box.append(h('div', { class: 'note' }, 'No monitors yet. Ask the Assistant to create one.'))
  S.monitors.forEach((m) => box.append(monitorRow(m)))
}

function monitorRow(m) {
  const run = m.lastRun
  const running = MV.isRunning(m)
  return h('button', { class: 'row-item monitor-row' + (m.enabled ? '' : ' paused') + (S.panelFor === `m:${m.id}` ? ' on' : ''), onclick: () => openMonitor(m, true) },
    h('span', { class: `state-dot ${MV.dotClass(run?.status)}${running ? ' pulse' : ''}` }),
    h('div', { class: 'body' },
      h('div', { class: 'line1' }, h('span', { class: 't' }, m.name), run?.startedAt ? h('span', { class: 'ago' }, ago(run.startedAt)) : null),
      m.description ? h('div', { class: 'desc one' }, m.description) : null,
      h('div', { class: 's one' }, `${MV.triggerLine(m.trigger)} · ${MV.nextLabel(m)}`),
      running
        ? h('div', { class: 'now' }, m.agent ? h('span', { class: 'agent' }, `${m.agent} · `) : null, h('span', { class: 'shimmer' }, `${MV.runLine(run)}…`))
        : h('div', { class: 'now quiet' }, [m.agent, MV.runLine(run)].filter(Boolean).join(' · '))))
}

/** "Every 30 min · Next in 12 min" under the name, with the last run's dot. */
function monitorSub(m) {
  return [h('span', { class: `dot ${MV.dotClass(m.lastRun?.status)}` }), `${MV.triggerLine(m.trigger)} · ${MV.nextLabel(m)}`]
}

/**
 * A monitor's thread: every run in order and his replies, like a worker's chat. A reply carries on in the
 * latest run's session; it never reaches the Assistant. `runId` (from the bell) opens it at that run.
 */
function openMonitor(summary, fromList = false, runId = null) {
  if (fromList) { S.panelFor = `m:${summary.id}`; paintMonitors() }
  openPage(async (page) => {
    page.classList.add('chat-page', 'monitor-thread')
    if (!fromList) page.classList.add('full-page')
    const path = `/monitors/${encodeURIComponent(summary.id)}`
    let m = summary
    const sub = h('div', { class: 'sub' }, monitorSub(m))
    const more = h('button', { class: 'hbtn', 'aria-label': 'Monitor options', onclick: () => monitorActions(m, refresh) }, svg(ICON.more))
    const bar = pageBar(m.name, sub, more)
    const box = h('div', { class: 'scroll thread' }, h('div', { class: 'working' }, h('span', { class: 'spin' })))
    const host = h('div', { class: 'chat-composer' })
    page.append(listResizer(), bar, box, host)
    let chatId
    try { chatId = (await api('POST', `${path}/thread`)).chatId } catch (e) {
      box.replaceChildren(h('div', { class: 'error-line' }, e.status === 404 ? 'That monitor was deleted' : e.message))
      return
    }
    // A run going now: one line at the end of the thread that opens it as it runs.
    const runningLine = () => {
      const r = m.lastRun || m.runs?.[0]
      if (r?.status !== 'running') return null
      return h('button', { class: 'event-line monitor-running', onclick: () => openRun(m, r) },
        h('span', { class: 'state-dot st-working pulse' }), h('span', { class: 'shimmer' }, 'Running now'), ' · Watch')
    }
    const V = convo(chatId, box, {
      empty: () => `No runs yet. ${MV.nextLabel(m)}. You can still ask it something about its job.`,
      after: () => {
        comp.setBusy(!!V.chat?.busy)
        const line = runningLine()
        if (line) box.append(line)
      },
    })
    const comp = composer({
      hint: 'Reply to this monitor…',
      upload: (file) => api('POST', `/chats/${chatId}/attachments?name=${encodeURIComponent(file.name || 'photo.jpg')}`, file),
      onSend: async (text, files = []) => {
        V.toBottom = true
        const msg = await api('POST', `/chats/${chatId}/messages`, { text, ...(files.length ? { attachments: files.map((a) => a.id) } : {}) })
        if (V.chat && !V.chat.messages.some((x) => x.id === msg.id)) { V.chat.messages.push(msg); V.chat.busy = true }
        paintConvo(V)
      },
      onStop: () => api('POST', `/chats/${chatId}/stop`).catch((e) => toast(e.message)),
    })
    host.append(comp)
    acceptDrops(page, comp)
    S.openChat = V
    let first = true
    V.load = async () => {
      try {
        const [chat, ap] = await Promise.all([api('GET', `/chats/${chatId}`), api('GET', '/approvals')])
        V.chat = chat
        liveTurn.settle(V)
        V.approvals = ap.approvals.filter((a) => a.chatId === chatId)
        V.error = null
      } catch (e) { V.error = e.message }
      if (first && runId) V.shown = shownWith(V, `run-${runId}`)
      paintConvo(V)
      // From the bell: the run it was about at the top, not the end of the thread.
      const at = first && runId ? box.querySelector(`[data-id="run-${CSS.escape(runId)}"]`) : null
      if (at) { V.end.letGo(); box.scrollTop = Math.max(0, at.offsetTop - box.offsetTop - 8) }
      first = false
    }
    async function refresh() {
      try { m = await api('GET', path) } catch (e) {
        if (e.status === 404) { monitorPages.delete(page); if (page.isConnected) { toast(`${summary.name} was deleted`); closePage() } }
        return
      }
      bar.querySelector('h1').textContent = m.name
      put(sub, monitorSub(m))
      if (V.chat) paintConvo(V)
    }
    page.refresh = refresh
    monitorPages.add(page)
    paintConvo(V)
    await V.load()
    refresh()
  }, { fromList, route: ['monitor', summary.id] })
}

/** Run now, pause or resume, and the details (instructions, folder, every run, delete). */
function monitorActions(m, done) {
  const running = MV.isRunning(m)
  const act = async (fn, said) => {
    try { await fn(); toast(said) } catch (e) { toast(e.status === 409 ? `${m.name} is already running` : e.message) }
    await done()
    loadMonitors()
  }
  const row = (icon, name, hint2, then, disabled = false) => h('button', { class: 'pick attach-pick', disabled, onclick: () => { el.close(); setTimeout(then, 50) } },
    svg(icon), h('span', {}, h('div', { class: 'name' }, name), hint2 ? h('div', { class: 'hint2' }, hint2) : null))
  const el = sheet(m.name, `${MV.triggerLine(m.trigger)} · ${MV.nextLabel(m)}`,
    row(ICON.play, running ? 'Running…' : 'Run now', 'A fresh run, like a scheduled one', () => act(() => api('POST', `/monitors/${encodeURIComponent(m.id)}/run`), 'Running now'), running),
    row(ICON.pause, m.enabled ? 'Pause' : 'Resume', m.enabled ? 'No scheduled runs until you resume it' : 'Runs on its schedule again', () => act(() => api('PATCH', `/monitors/${encodeURIComponent(m.id)}`, { enabled: !m.enabled }), m.enabled ? 'Paused' : 'Resumed')),
    row(ICON.info, 'Details', 'Instructions, folder, every run, delete', () => openMonitorDetails(m)))
}

/** The monitor's details: what it does, where, its runs one by one, and delete. */
function openMonitorDetails(summary) {
  openPage(async (page) => {
    page.classList.add('full-page', 'monitor-page')
    const body = h('div', { class: 'pagebody' }, h('div', { class: 'working' }, h('span', { class: 'spin' })))
    const sub = h('div', { class: 'sub' }, monitorSub(summary))
    const bar = pageBar(summary.name, sub)
    const title = bar.querySelector('h1')
    page.append(bar, body)
    const path = `/monitors/${encodeURIComponent(summary.id)}`
    let m = null
    let acting = false
    // The Details disclosure stays as he left it while the page repaints (runs come and go).
    let detailsOpen = false

    async function refresh() {
      try { m = await api('GET', path) } catch (e) {
        if (e.status === 404) { monitorPages.delete(page); if (page.isConnected) { toast(`${summary.name} was deleted`); closePage() } return }
        if (!m) body.replaceChildren(h('div', { class: 'error-line' }, e.message))
        return
      }
      paint()
    }
    async function act(fn, done) {
      if (acting) return
      acting = true
      paint()
      try { await fn(); if (done) toast(done) } catch (e) { toast(e.status === 409 ? `${m.name} is already running` : e.message) }
      acting = false
      await refresh()
      loadMonitors()
    }
    const runNow = () => act(() => api('POST', `${path}/run`), 'Running now')
    const toggle = () => act(() => api('PATCH', path, { enabled: !m.enabled }), m.enabled ? 'Paused' : 'Resumed')
    const remove = () => dialog({
      title: `Delete ${m.name}?`, text: 'It stops running and its run history goes with it. Ask the Assistant if you want it back.',
      ok: 'Delete', danger: true,
      onOk: async () => {
        try { await api('DELETE', path); monitorPages.delete(page); toast(`Deleted ${m.name}`); closePage(); loadMonitors() } catch (e) { toast(e.message) }
      },
    })

    function paint() {
      title.textContent = m.name
      put(sub, monitorSub(m))
      const running = MV.isRunning(m)
      const details = h('details', { class: 'monitor-details', ontoggle: () => { detailsOpen = details.open } },
        h('summary', {}, 'Details', svg(ICON.chevR)),
        h('div', { class: 'section flush' }, 'Instructions'),
        h('div', { class: 'codebox instructions' }, m.instructions),
        m.trigger?.kind === 'check' && m.trigger.spec?.command ? [h('div', { class: 'section flush' }, 'Check'), h('div', { class: 'codebox mono' }, m.trigger.spec.command)] : null,
        h('div', { class: 'card facts' },
          MV.facts(m, shortFolder, timeLabel).map(([k, v]) => h('div', { class: 'cardrow' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)))),
        h('button', { class: 'btn danger wide', onclick: remove }, 'Delete monitor'))
      details.open = detailsOpen
      put(body,
        m.description ? h('div', { class: 'desc' }, m.description) : null,
        h('div', { class: 'monitor-acts' },
          h('button', { class: 'btn primary', disabled: running || acting, onclick: runNow }, running ? 'Running…' : 'Run now'),
          h('button', { class: 'btn ghost', disabled: acting, onclick: toggle }, m.enabled ? 'Pause' : 'Resume')),
        details,
        h('div', { class: 'section flush' }, 'Runs'),
        m.runs?.length
          ? h('div', { class: 'card runs' }, m.runs.map((r) => runRow(m, r)))
          : h('div', { class: 'meta' }, m.enabled ? `No runs yet. ${MV.nextLabel(m)}.` : 'No runs yet.'),
      )
    }

    page.refresh = refresh
    monitorPages.add(page)
    await refresh()
  }, { route: ['monitor-details', summary.id] })
}

/** Straight to one run (from the bell or a notification): the Monitors page, then the monitor's thread at that run. */
async function openMonitorRun(monitorId, runId) {
  setTab('monitors')
  let m
  try { m = await api('GET', `/monitors/${encodeURIComponent(monitorId)}`) } catch (e) { return toast(e.status === 404 ? 'That monitor was deleted' : e.message) }
  openMonitor(m, true, runId)
}

function runRow(m, r) {
  const running = r.status === 'running'
  return h('button', { class: 'cardrow run-row', onclick: () => openRun(m, r) },
    h('span', { class: `state-dot ${MV.dotClass(r.status)}${running ? ' pulse' : ''}` }),
    h('div', { class: 'grow' },
      h('div', { class: 'when' }, [MV.statusWord(r.status), timeLabel(r.startedAt), MV.took(r)].filter(Boolean).join(' · ')),
      r.summary ? h('div', { class: 'what' }, r.summary) : null),
    svg(ICON.chevR))
}

/** A run as a conversation, like a worker's chat: the brief it got, what it did on the way, its reply. */
function openRun(m, summary) {
  openPage(async (page) => {
    page.classList.add('full-page', 'run-page')
    const sub = h('div', { class: 'sub' })
    const box = h('div', { class: 'scroll thread' }, h('div', { class: 'working' }, h('span', { class: 'spin' })))
    page.append(pageBar(m.name, sub), box)
    const path = `/monitors/${encodeURIComponent(m.id)}/runs/${encodeURIComponent(summary.id)}`
    let r = null
    function paint() {
      const first = !box.querySelector('[data-id]')
      const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 40
      put(sub, h('span', { class: `dot ${MV.dotClass(r.status)}` }), [MV.statusWord(r.status), timeLabel(r.startedAt), MV.took(r)].filter(Boolean).join(' · '))
      put(box, runThread(r))
      // Opened: the reply's start in view (the brief is above it). Running: follow it as it goes.
      const reply = box.querySelector('.reply, .live-turn')
      if (first && reply && r.status !== 'running') box.scrollTop = Math.max(0, reply.offsetTop - box.offsetTop - 12)
      else if (r.status === 'running' && (first || atEnd)) box.scrollTop = box.scrollHeight
    }
    page.refresh = async () => {
      // A finished run never changes: only a running one is read again.
      if (r && r.status !== 'running') return
      try { r = await api('GET', path) } catch (e) { if (!r) box.replaceChildren(h('div', { class: 'error-line' }, e.message)); return }
      paint()
    }
    monitorPages.add(page)
    await page.refresh()
  }, { route: ['run', m.id, summary.id] })
}

/** The run's messages as the chat shows them; a running reply shows its updates and what it's doing now. */
function runThread(r) {
  const msgs = r.messages || []
  if (!msgs.length) return h('div', { class: 'event-line' }, r.status === 'running' ? 'Starting…' : r.summary || 'This run left nothing to show.')
  return [h('div', { class: 'divider' }, timeLabel(r.startedAt)), msgs.map((m) => {
    let el
    if (m.role === 'user') el = h('div', { class: 'bubble' }, m.text)
    else if (m.role === 'error') el = h('div', { class: 'error-line' }, m.text)
    else if (r.status !== 'running') el = reply(m)
    else {
      // The text since its latest step may be the reply: held back until it lands, "Writing…" meanwhile (#19).
      const steps = m.steps || []
      const all = m.notes || []
      const writing = all.length > 0 && all[all.length - 1].before >= steps.length
      const notes = writing ? all.slice(0, -1) : all
      const { earlier, latest } = liveTurn.liveUpdates(notes)
      el = h('div', { class: 'live-turn' }, updatesFold(m.id, earlier),
        latest ? h('div', { class: 'reply' }, h('div', { class: 'md reply-card', html: window.md.render(latest.text) })) : null,
        progressLine(steps, notes, null, writing))
    }
    el.dataset.id = m.id
    return el
  })]
}

// ---------- Toolbox ----------

async function loadTools() {
  try { S.tools = await api('GET', '/toolbox/items'); S.toolsError = null } catch (e) { S.toolsError = e.message }
  // The router, a built-in role with no file (a hub with the router off has none).
  S.routerRole = await api('GET', '/router-role').catch(() => null)
  paintToolbox()
  // What mirroring would do (hubs without shared config don't have it: no banner).
  try { S.mirror = S.tools?.installed ? (await api('GET', '/toolbox/mirror')).steps : null } catch { S.mirror = null }
  paintToolbox()
}

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' }

/** Who has an item, for its row and page: both agents, one, and whether the two differ. */
function hasLabel(i) {
  if (i.plugin) return 'plugin · read-only'
  if (i.differs) return 'Claude · Codex · differ'
  if (i.has === 'both') return 'Claude · Codex'
  if (i.notLoaded) return 'Codex · not loaded'
  if (!i.has) return null
  return `${i.has === 'claude' ? 'Claude' : 'Codex'} only`
}

/** Mirror steps that would change something on the page showing, and how many need a choice. */
function mirrorCounts(kind) {
  const steps = (S.mirror || []).filter((x) => (!kind || x.kind === kind))
  return { copy: steps.filter((x) => x.step.action === 'copy').length, choose: steps.filter((x) => x.step.action === 'choose').length }
}

let searchInput
function paintToolbox() {
  const box = $('#toolbox')
  const keep = document.activeElement === searchInput
  box.replaceChildren()
  const all = S.tools || {}
  searchInput ||= h('input', { type: 'search', oninput: (e) => { S.toolQuery[S.toolKind] = e.target.value; paintToolbox() } })
  if (searchInput.value !== S.toolQuery[S.toolKind]) searchInput.value = S.toolQuery[S.toolKind]
  searchInput.placeholder = `Search ${S.toolKind === 'mcp' ? 'MCP servers' : KIND[S.toolKind][1].toLowerCase()}`
  box.append(h('div', { class: 'search' }, svg(ICON.search), searchInput))
  if (keep) searchInput.focus()
  if (S.toolsError) return box.append(h('div', { class: 'note' }, S.toolsError))
  if (!S.tools) return box.append(h('div', { class: 'working' }, h('span', { class: 'spin' })))
  // An agent's MCP list that can't be read shows as empty: say why, and don't offer to copy across.
  const unread = S.toolKind === 'mcp' ? all.problems || [] : []
  for (const p of unread) box.append(h('div', { class: 'note' }, p))
  const n = mirrorCounts(S.toolKind)
  if ((n.copy || n.choose) && !unread.length) {
    const words = [n.copy ? `${n.copy} only in one runtime` : '', n.choose ? `${n.choose} differ` : ''].filter(Boolean).join(' · ')
    box.append(h('button', { class: 'row-item mirror-banner', onclick: openMirror },
      h('div', { class: 'body' },
        h('div', { class: 'line1' }, h('span', { class: 't' }, 'Claude Code and Codex differ'), h('span', { class: 'ago' }, svg(ICON.chevR))),
        h('div', { class: 's' }, `${words}. Review and copy across`))))
  }
  const q = S.toolQuery[S.toolKind].toLowerCase()
  const router = S.toolKind === 'agent' && S.routerRole && !(all.agent || []).some((i) => i.id === 'router')
    ? [{ ...S.routerRole, builtin: true, now: [S.routerRole.model?.engineLabel, S.routerRole.model?.modelLabel].filter(Boolean).join(' · ') }] : []
  const listed = [...router, ...(all[S.toolKind] || [])]
  // Limeade's own roles (the Assistant, the router) first, marked built in.
  const builtin = (i) => S.toolKind === 'agent' && (i.builtin || i.id === 'assistant')
  const ordered = [...listed.filter((i) => builtin(i) && i.id === 'assistant'), ...listed.filter((i) => builtin(i) && i.id !== 'assistant'), ...listed.filter((i) => !builtin(i))]
  const items = ordered.filter((i) => !q || i.name.toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q))
  if (!items.length) box.append(h('div', { class: 'note' }, 'Nothing here.'))
  for (const i of items) {
    if (i.id === 'router' && i.builtin) {
      box.append(h('button', { class: 'row-item' + (S.panelFor === 'router-role' ? ' on' : ''), onclick: () => openRouterRole(true) },
        h('div', { class: 'body' },
          h('div', { class: 'line1' }, h('span', { class: 't', style: 'flex:initial' }, i.name), h('span', { class: 'plugin-tag', title: BUILTIN_TAG }, BUILTIN_ROW_TAG)),
          h('div', { class: 's', style: '-webkit-line-clamp:1' }, i.description),
          i.now ? h('div', { class: 'now quiet' }, i.now) : null)))
      continue
    }
    box.append(h('button', { class: 'row-item' + (S.panelFor === `${S.toolKind}:${i.id}` ? ' on' : ''), onclick: () => openTool({ ...i, kind: S.toolKind }, S.toolKind, true) },
      h('div', { class: 'body' },
        h('div', { class: 'line1' }, h('span', { class: 't', style: 'flex:initial' }, i.name),
          builtin(i) ? h('span', { class: 'plugin-tag', title: BUILTIN_TAG }, BUILTIN_ROW_TAG) : null,
          hasLabel(i) ? h('span', { class: 'plugin-tag' + (i.differs ? ' warn' : '') }, hasLabel(i)) : null),
        i.description ? h('div', { class: 's', style: '-webkit-line-clamp:1' }, i.description) : null,
        // A role's default engine and model, and how many more it may use.
        S.toolKind === 'agent' && RV.roleSummary(S.roles?.find((r) => r.id === i.id)) ? h('div', { class: 'now quiet' }, RV.roleSummary(S.roles.find((r) => r.id === i.id))) : null)))
  }
}

/** A skill or agent file split into its description and body (no YAML on screen). */
function splitItem(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content)
  if (!m) return { description: '', body: content.trim() }
  const lines = m[1].split(/\r?\n/)
  let description = ''
  for (let i = 0; i < lines.length; i++) {
    const kv = /^description:\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let v = kv[1].trim()
    if (/^[|>][-+]?$/.test(v)) {
      const block = []
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) block.push(lines[++i].trim())
      v = block.join(' ').trim()
    }
    description = v.replace(/^["']|["']$/g, '')
  }
  return { description, body: content.slice(m[0].length).trim() }
}

function itemView(kind, content) {
  if (kind === 'mcp') return h('div', { class: 'codebox mono' }, content)
  const p = splitItem(content)
  return [p.description ? h('div', { class: 'desc' }, p.description) : null, h('div', { class: 'md', html: window.md.render(p.body) })]
}

/** View an item, "Change it…" with a chosen model, or edit by hand. Without an item: + New. */
function openTool(item, kind = item?.kind, fromList = false) {
  if (fromList) { S.panelFor = `${kind}:${item.id}`; paintToolbox() } else if (!item) panelClosed()
  // Wide windows: a whole page in the main area over the list, like a worker.
  openPage(async (page) => {
    page.classList.add('full-page')
    const isNew = !item
    let content = null
    let draft = null
    let working = false
    let keys = null // an MCP server's keys: [{ name, set }]
    let inConfig = null // its values still written in a config (shown hidden)
    let codexNote = null
    let model = S.assistant.chat?.model || 'claude:opus'
    let effort = S.assistant.chat?.effort || 'medium'
    const readOnly = !!item?.plugin
    // A role with engines on its list says how many in its subtitle instead of where its file lives.
    let engineCount = null
    const menu = kind === 'agent' && item && !readOnly ? roleMenu(page, item.id, (r) => {
      const next = RV.engineCount(r)
      if (next !== engineCount) { engineCount = next; paint() }
    }) : null
    const titleEl = h('h1')
    const subEl = h('div', { class: 'sub' })
    const pencil = h('button', { class: 'hbtn', 'aria-label': 'Edit by hand', onclick: () => handEdit() }, svg(ICON.pencil))
    const body = h('div', { class: 'pagebody' })
    const foot = h('div', { class: 'pagefoot' })
    const bar = h('div', { class: 'pagebar' }, h('button', { class: 'back', 'aria-label': 'Back', onclick: closePage }, svg(ICON.back)),
      h('div', { class: 'titles' }, titleEl, subEl), pencil)
    page.append(bar, body, foot)

    const change = composer({
      hint: isNew ? 'Describe it…' : 'Change it…',
      onSend: async (request) => {
        working = true
        paint()
        try {
          draft = await api('POST', '/toolbox/draft', {
            kind, request, model, effort,
            ...(draft || item ? { id: draft?.id ?? item.id } : {}),
            ...((draft?.content ?? content) ? { current: draft?.content ?? content } : {}),
          })
        } finally { working = false; paint() }
      },
    })
    const paintChip = () => change.setChips([modelChip(model, effort, (m, e) => { model = m; effort = e; paintChip() }, false)])
    paintChip()

    const save = async () => {
      working = true
      paint()
      try {
        const r = await api('POST', '/toolbox/save', { kind, id: isNew ? draft.id : item.id, content: draft.content, isNew })
        toast(r?.note || 'Saved')
        loadTools()
        if (isNew) return closePage()
        content = draft.content
        draft = null
      } catch (e) { toast(e.message) } finally { working = false; paint() }
    }

    function paint() {
      titleEl.textContent = draft?.id ?? item?.name ?? `New ${KIND[kind][0].toLowerCase()}`
      subEl.textContent = draft ? `${KIND[kind][0]} · not saved yet` : [KIND[kind][0], kind === 'agent' && item?.id === 'assistant' ? BUILTIN_TAG : null, engineCount ?? (item && hasLabel(item))].filter(Boolean).join(' · ')
      pencil.hidden = isNew || readOnly || content == null
      body.replaceChildren()
      const shown = draft?.content ?? content
      if (shown != null) body.append(...[itemView(kind, shown)].flat().filter(Boolean))
      // A role (agent) the hub has: the engines and models its workers may run on, above its instructions.
      if (menu && !draft && shown != null) { const d = body.querySelector('.desc'); if (d) d.after(menu); else body.prepend(menu) }
      else if (isNew) body.append(h('div', { class: 'empty' }, `Say what the new ${KIND[kind][0].toLowerCase()} should do, and the model you pick writes it.`))
      else body.append(h('div', { class: 'working' }, h('span', { class: 'spin' })))
      if (!draft && item?.notLoaded) body.append(h('div', { class: 'desc' }, `Codex doesn't load this one: ${item.notLoaded}. Copying it across in the review makes it Codex's own.`))
      if (!draft && codexNote) body.append(h('div', { class: 'desc' }, `Claude Code only: ${codexNote}.`))
      if (!draft && inConfig) body.append(h('div', { class: 'desc' }, `Still written in the config: ${inConfig.join(', ')}. Saving it here moves ${inConfig.length > 1 ? 'them' : 'it'} to the key store.`))
      if (!draft && keys?.length) body.append(...keysCard(keys, () => reload()))
      foot.replaceChildren()
      if (working) foot.append(h('div', { class: 'working' }, h('span', { class: 'spin' }), draft ? 'Working…' : 'Writing it…'))
      else if (draft) foot.append(h('div', { class: 'bar' },
        h('button', { class: 'btn ghost', onclick: () => { draft = null; paint() } }, 'Discard'),
        h('button', { class: 'btn primary', onclick: save }, 'Save')))
      else if (!readOnly && (isNew || content != null)) foot.append(change)
    }

    function handEdit() {
      openPage((p2) => {
        p2.classList.add('full-page')
        const ta = h('textarea', { class: 'handedit', spellcheck: 'false' })
        ta.value = draft?.content ?? content ?? ''
        const doSave = async () => {
          try {
            const r = await api('POST', '/toolbox/save', { kind, id: item.id, content: ta.value })
            content = ta.value
            draft = null
            toast(r?.note || 'Saved')
            loadTools()
            closePage()
            reload()
          } catch (e) { toast(e.message) }
        }
        const del = () => dialog({
          title: `Delete ${item.name}?`, text: S.tools?.installed ? 'It goes from both Claude Code and Codex, into Limeade\'s bin on this computer, so it can be brought back by hand.' : 'It goes to the Toolbox bin on the server, so it can be brought back by hand.', ok: 'Delete', danger: true,
          onOk: async () => {
            try {
              await api('POST', '/toolbox/delete', { kind, id: item.id })
              toast('Deleted')
              loadTools()
              history.go(-2)
            } catch (e) { toast(e.message) }
          },
        })
        p2.append(pageBar(item.name, null,
          h('button', { class: 'hbtn', style: 'color:var(--danger)', 'aria-label': 'Delete', onclick: del }, svg(ICON.trash)),
          h('button', { class: 'linkbtn', style: 'padding:0 10px', onclick: doSave }, 'Save')), ta)
      })
    }

    async function reload() {
      try {
        const r = await api('GET', `/toolbox/item?kind=${kind}&id=${encodeURIComponent(item.id)}`)
        content = r.content
        keys = r.keys || null
        inConfig = r.inConfig?.length ? r.inConfig : null
        codexNote = r.codexCannot || null
      } catch (e) { body.replaceChildren(h('div', { class: 'error-line' }, e.message)); return }
      paint()
    }

    paint()
    if (!isNew) await reload()
  }, { fromList: fromList || !item, route: item ? ['tool', kind, item.id] : null })
}

// ---------- Agents › a role's engines and models: the menu its workers may run on, first = default ----------

/**
 * The "Runs on" card on a role's page: each engine + model in order, with its "good for" note and, when it
 * can't run now, why. Reorder, make default, remove and add save at once. Nothing shows on a hub without roles.
 */
function roleMenu(page, roleId, onRole = () => {}) {
  const el = h('div', { class: 'role-menu' })
  let role = null
  let engines = null
  let busy = false
  const save = async (combos) => {
    if (busy) return
    busy = true
    try {
      role = await api('PUT', `/roles/${encodeURIComponent(roleId)}/combos`, RV.toPayload(combos))
      return true
    } catch (e) { toast(e.message) } finally { busy = false; paint() }
  }
  const iconBtn = (label, icon, onclick, disabled, extra = '') =>
    h('button', { class: 'iconbtn', 'aria-label': label, title: label, disabled, onclick }, svg(icon, extra))
  function row(c, i, list) {
    const dot = RV.comboDot(c, engines)
    return h('div', { class: 'cardrow combo' },
      h('span', { class: `dot${dot ? ` ${dot}` : ''}` }),
      h('span', { class: 'grow' },
        h('div', { class: 'line1' }, h('span', { class: 'name' }, RV.comboLine(c)), i === 0 ? h('span', { class: 'default-tag' }, 'Default') : null),
        c.note ? h('div', { class: 'small' }, c.note) : null,
        c.problem ? h('div', { class: `small problem${dot === 'bad' ? ' bad' : ''}` }, c.problem) : null),
      h('span', { class: 'acts' },
        iconBtn(`Move ${RV.comboLine(c)} up`, ICON.up, () => save(RV.move(list, i, -1)), i === 0),
        iconBtn(`Move ${RV.comboLine(c)} down`, ICON.up, () => save(RV.move(list, i, 1)), i === list.length - 1, 'style="transform:rotate(180deg)"'),
        iconBtn(`Remove ${RV.comboLine(c)}`, ICON.close, () => save(RV.remove(list, i)))))
  }
  function paint() {
    onRole(role)
    if (!role) return el.replaceChildren()
    const list = role.combos || []
    put(el,
      h('div', { class: 'section flush' }, 'Runtimes and models'),
      h('div', { class: 'card role-menu-card' },
        list.map((c, i) => row(c, i, list)),
        list.length < RV.MAX_COMBOS ? h('button', { class: 'cardrow', onclick: () => addComboSheet(role, engines, save) },
          h('span', { class: 'grow linkbtn' }, 'Add a runtime and model'), svg(ICON.plus)) : null),
      h('div', { class: 'hint flush' }, RV.menuHint(list)))
  }
  async function load() {
    const [r, e] = await Promise.all([api('GET', `/roles/${encodeURIComponent(roleId)}`).catch(() => null), api('GET', '/runtimes').catch(() => null)])
    role = r
    engines = e?.engines || engines
    paint()
  }
  roleWatchers.add(load)
  new MutationObserver((_, obs) => { if (!page.isConnected) { roleWatchers.delete(load); obs.disconnect() } }).observe($('#pages'), { childList: true })
  load()
  return el
}

/** Pick an engine, one of its models and an optional "good for" note; added at the end of the role's menu. */
function addComboSheet(role, engines, save) {
  const choices = RV.engineChoices(engines)
  let engine = choices.find((c) => !c.note)?.id || choices[0]?.id || null
  let model = null
  const list = h('div')
  const note = h('input', { maxlength: RV.MAX_NOTE, placeholder: 'Good for… (optional), like "Small edits"', 'aria-label': 'Good for' })
  const add = async () => {
    const r = RV.add(role.combos || [], { engine, model, note: note.value })
    if (r.error) return toast(r.error)
    if (await save(r.list)) el.close()
  }
  const paint = () => {
    list.replaceChildren()
    if (!choices.length) return list.append(h('div', { class: 'hint picker-foot' }, 'No runtimes yet: add one in Settings.'))
    list.append(h('div', { class: 'section' }, 'Runtime'), h('div', { class: 'efforts agents' }, choices.map((c) =>
      h('button', { class: c.id === engine ? 'on' : '', onclick: () => { if (c.id !== engine) { engine = c.id; model = null; paint() } } },
        c.label, c.note ? h('span', { class: 'agent-note' }, c.note) : null))))
    const taken = new Set((role.combos || []).filter((c) => c.engine === engine).map((c) => c.model))
    const groups = RV.modelChoices(engines, engine)
    if (!groups.length) list.append(h('div', { class: 'hint picker-foot' }, 'This runtime has no models to pick yet.'))
    for (const g of groups) {
      if (g.title) list.append(h('div', { class: 'section' }, g.title))
      for (const m of g.models) {
        const why = taken.has(m.id) ? 'On the list already' : [m.why, m.chatOnly ? 'Chat only: no files or commands' : null, m.ok ? m.hint : null].filter(Boolean).join(' · ')
        list.append(h('button', { class: 'pick' + (m.id === model ? ' on' : ''), disabled: taken.has(m.id), onclick: () => { model = m.id; paint() } },
          h('span', { class: 'radio' }), h('span', {}, h('div', { class: 'name' }, m.label), why ? h('div', { class: 'hint2' }, why) : null)))
      }
    }
  }
  const el = sheet(`Add to ${RV.roleName(role.id, [role])}`, 'Its workers may run on this runtime and model. One that\'s offline now can still be added.',
    list,
    h('div', { class: 'field plain', style: 'margin:12px 16px' }, note),
    h('div', { style: 'padding:0 16px' }, h('button', { class: 'btn primary wide', onclick: add }, 'Add')))
  note.addEventListener('keydown', (e) => e.key === 'Enter' && add())
  paint()
}

/**
 * Settings › Assistant › Routing: the runtime and model that reads each message and picks its job. Like a
 * role's combo (a runtime, then one of its models); a pick saves at once. "Use the default" goes back to the
 * Assistant's runtime on its fastest model.
 */
async function routerSheet(router, done) {
  let engines = null
  let engine = router?.engine || 'claude'
  const list = h('div')
  const save = async (pick) => {
    try {
      const r = await api('PUT', '/router-model', { router: pick })
      done(r)
      el.close()
    } catch (e) { toast(e.message) }
  }
  const paint = () => {
    list.replaceChildren()
    if (router?.source === 'env') list.append(h('div', { class: 'hint picker-foot' }, 'ROUTER_MODEL is set on this hub, so it wins over a pick here until it\'s removed.'))
    if (!engines) return list.append(h('div', { class: 'working' }, h('span', { class: 'spin' })))
    const choices = RV.engineChoices(engines)
    list.append(h('div', { class: 'section' }, 'Runtime'), h('div', { class: 'efforts agents' }, choices.map((c) =>
      h('button', { class: c.id === engine ? 'on' : '', onclick: () => { if (c.id !== engine) { engine = c.id; paint() } } },
        c.label, c.note ? h('span', { class: 'agent-note' }, c.note) : null))))
    const groups = RV.modelChoices(engines, engine)
    if (!groups.length) list.append(h('div', { class: 'hint picker-foot' }, 'This runtime has no models to pick yet.'))
    for (const g of groups) {
      if (g.title) list.append(h('div', { class: 'section' }, g.title))
      for (const m of g.models) {
        const on = router?.source !== 'default' && router?.engine === engine && router?.model === m.id
        list.append(h('button', { class: 'pick' + (on ? ' on' : ''), onclick: () => save({ engine, model: m.id }) },
          h('span', { class: 'radio' }), h('span', {}, h('div', { class: 'name' }, m.label), m.why || m.hint ? h('div', { class: 'hint2' }, m.why || m.hint) : null)))
      }
    }
    list.append(h('div', { class: 'hint picker-foot' }, router?.source === 'default' ? 'Now: the default, the Assistant\'s runtime on its fastest model.' : '',
      router?.source === 'set' ? h('button', { class: 'linkbtn', onclick: () => save(null) }, 'Use the default') : null))
  }
  const el = sheet('Routing model', 'Reads each message you send the Assistant and passes it to its job. A small, fast model keeps replies quick.', list)
  paint()
  engines = (await api('GET', '/runtimes').catch(() => null))?.engines || []
  paint()
}

/** The tag on Limeade's own roles (the Assistant, the router): they come with it and just work. */
const BUILTIN_TAG = 'Limeade · built in'
/** The same mark on a row, kept short so the role's name still fits beside its other tag on a phone. */
const BUILTIN_ROW_TAG = 'Limeade'

/**
 * Roles › router: Limeade's own role that reads each message to the Assistant and passes it on. Shown for
 * what it does; its runtime and model are Settings' routing model (one setting, two places). His notes add to
 * the shipped instructions and never replace them; "Reset to default" clears them.
 */
function openRouterRole(fromList = false) {
  if (fromList) { S.panelFor = 'router-role'; paintToolbox() }
  openPage((page) => {
    page.classList.add('full-page')
    let v = S.routerRole
    let open = false
    const body = h('div', { class: 'pagebody' })
    const pencil = h('button', { class: 'hbtn', 'aria-label': 'Edit routing notes', onclick: () => editNotes() }, svg(ICON.pencil))
    page.append(pageBar('router', `Role · ${BUILTIN_TAG}`, pencil), body)
    const changed = (r) => { v = r; S.routerRole = r; paint(); paintToolbox() }
    const setNotes = async (notes) => {
      try { changed(await api('PUT', '/router-role', { notes })); return true } catch (e) { toast(e.message) }
    }
    const reset = () => dialog({
      title: 'Reset the router to its default?', text: 'Your routing notes are removed. It routes as Limeade ships it.', ok: 'Reset',
      onOk: async () => { if (await setNotes(null)) toast('Back to the default') },
    })
    function editNotes() {
      openPage((p2) => {
        p2.classList.add('full-page')
        const ta = h('textarea', { class: 'handedit', spellcheck: 'true', maxlength: 2000, placeholder: 'Your own routing notes, one per line. For example: Questions about the garden are new work for the designer.' })
        ta.value = v?.notes || ''
        const doSave = async () => { if (await setNotes(ta.value)) { toast('Saved'); closePage() } }
        p2.append(pageBar('Routing notes', 'Added to the router\'s own instructions', h('button', { class: 'linkbtn', style: 'padding:0 10px', onclick: doSave }, 'Save')), ta)
      })
    }
    function paint() {
      if (!v) return put(body, h('div', { class: 'working' }, h('span', { class: 'spin' })))
      const m = v.model || {}
      const from = { env: 'Set by ROUTER_MODEL', set: 'Picked in Settings or here', default: 'Default: fastest on the Assistant\'s runtime' }
      const details = h('details', { class: 'monitor-details', ontoggle: () => { open = details.open } },
        h('summary', {}, 'What the routing model is told', svg(ICON.chevR)),
        h('div', { class: 'codebox instructions' }, v.instructions + (v.notes ? `\n\nThe user's own routing notes:\n${v.notes}` : '')))
      details.open = open
      put(body,
        h('div', { class: 'desc' }, v.description),
        h('div', { class: 'section flush' }, 'Runtime and model'),
        h('div', { class: 'card' },
          h('button', { class: 'cardrow', onclick: () => routerSheet(m, (r) => changed({ ...v, model: r })) },
            h('span', { class: `dot${m.problem ? ' bad' : m.lastMs != null ? ' on' : ''}` }),
            h('span', { class: 'grow' },
              h('div', {}, [m.engineLabel, m.modelLabel].filter(Boolean).join(' · ') || 'No model'),
              h('div', { class: 'small one' }, [from[m.source], m.lastMs != null ? `last answer ${(m.lastMs / 1000).toFixed(1)} s` : null].filter(Boolean).join(' · ')),
              m.problem ? h('div', { class: 'small problem' }, m.problem) : null),
            svg(ICON.chevR))),
        h('div', { class: 'hint flush' }, 'The same setting as Settings › Assistant › Routing. A small, fast model keeps replies quick.'),
        h('div', { class: 'section flush' }, 'How it routes'),
        h('ol', { class: 'md router-rules' }, v.rules.map((r) => h('li', {}, r))),
        h('div', { class: 'section flush' }, 'Your routing notes'),
        v.notes
          ? h('div', { class: 'codebox instructions' }, v.notes)
          : h('div', { class: 'hint flush' }, 'None: it routes as Limeade ships it, and needs no changes. Notes you add go on top of its own instructions; if they ever confuse it, it routes without them.'),
        h('div', { class: 'router-acts' },
          h('button', { class: 'btn ghost', onclick: editNotes }, v.notes ? 'Edit notes' : 'Add notes'),
          v.notes ? h('button', { class: 'btn ghost', onclick: reset }, 'Reset to default') : null),
        details)
    }
    paint()
    api('GET', '/router-role').then(changed, (e) => { if (!v) put(body, h('div', { class: 'error-line' }, e.message)) })
  }, { fromList, route: ['router-role'] })
}

/** An MCP server's keys: which are set (never their values), and a way to set or replace one. */
function keysCard(keys, done) {
  return [
    h('div', { class: 'section', style: 'padding-left:6px' }, 'Keys'),
    h('div', { class: 'card', style: 'margin:0 0 8px' },
      keys.map((k) => h('button', { class: 'cardrow', onclick: () => keyDialog(k, done) },
        h('div', { class: 'grow' }, h('div', { class: 'mono', style: 'font-size:14.5px' }, k.name),
          h('div', { class: 'small' }, k.set ? 'Set · kept outside the config' : 'Not set: the server won\'t get it')),
        h('span', { class: 'small', style: 'color:var(--accent2)' }, k.set ? 'Replace' : 'Set')))),
    h('div', { class: 'small', style: 'color:var(--faint);font-size:13.5px;padding:0 6px 10px' }, 'Keys stay in this computer\'s key store. Claude Code and Codex get them when Limeade starts them.'),
  ]
}

function keyDialog(k, done) {
  const root = $('#sheet-root')
  const close = () => root.replaceChildren()
  const input = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'Paste the key', style: 'width:100%;height:44px;padding:0 12px;border-radius:12px;border:1px solid var(--line2);background:var(--bg);outline:0;margin-top:4px' })
  const save = async (value) => {
    try {
      await api('POST', '/toolbox/key', { name: k.name, value })
      close()
      toast(value ? 'Key saved' : 'Key removed')
      done()
    } catch (e) { toast(e.message) }
  }
  root.replaceChildren(
    h('div', { class: 'scrim', onclick: close }),
    h('div', { class: 'dialog', role: 'dialog' }, h('h3', {}, k.name), h('p', {}, 'Kept in the key store, never in a config file.'), input,
      h('div', { class: 'acts' },
        k.set ? h('button', { class: 'danger', onclick: () => save('') }, 'Remove') : null,
        h('button', { onclick: close }, 'Cancel'),
        h('button', { onclick: () => input.value && save(input.value) }, 'Save'))),
  )
  input.focus()
}

/** What only one agent has gets copied to the other; where the two differ, the user picks which to keep. */
function openMirror() {
  openPage((page) => {
    page.classList.add('full-page')
    const choices = {}
    let working = false
    const body = h('div', { class: 'pagebody flush', style: 'padding-top:0;padding-bottom:28px' })
    const foot = h('div', { class: 'pagefoot' })
    page.append(pageBar('Claude Code and Codex', 'Copy what only one has'), body, foot)
    const arrow = (from) => `${AGENT_NAME[from]} → ${AGENT_NAME[from === 'claude' ? 'codex' : 'claude']}`
    function paint() {
      body.replaceChildren()
      const steps = (S.mirror || []).filter((x) => x.step.action !== 'same')
      if (!steps.length) body.append(h('div', { class: 'empty' }, 'Both agents have the same skills, agents and MCP servers.'))
      for (const kind of ['skill', 'agent', 'mcp']) {
        const mine = steps.filter((x) => x.kind === kind)
        if (!mine.length) continue
        body.append(h('div', { class: 'section' }, KIND[kind][1]), h('div', { class: 'card' }, mine.map((x) => {
          const key = `${x.kind}:${x.id}`
          const keyNote = x.keys?.length ? `${x.keys.join(', ')} goes in the key store for the other agent` : ''
          if (x.step.action === 'copy') {
            return h('div', { class: 'cardrow' }, h('div', { class: 'grow' }, h('div', {}, x.name), h('div', { class: 'small' }, [arrow(x.step.from), keyNote].filter(Boolean).join(' · '))))
          }
          if (x.step.action === 'cannot') {
            return h('div', { class: 'cardrow' }, h('div', { class: 'grow' }, h('div', {}, x.name), h('div', { class: 'small' }, `Stays ${x.has === 'codex' ? 'in Codex' : 'in Claude Code'}: ${x.step.why}`)))
          }
          const pick = (side) => h('button', { class: 'chip' + (choices[key] === side ? ' on' : ''), 'aria-pressed': String(choices[key] === side), onclick: () => { choices[key] = choices[key] === side ? undefined : side; paint() } }, `Keep ${side === 'claude' ? 'Claude' : 'Codex'}'s`)
          return h('div', { class: 'cardrow', style: 'flex-wrap:wrap' },
            h('div', { class: 'grow' }, h('div', {}, x.name), h('div', { class: 'small' }, ['They differ. Pick one or leave both as they are', keyNote].filter(Boolean).join(' · '))),
            h('div', { style: 'display:flex;gap:8px;flex-basis:100%' }, pick('claude'), pick('codex')))
        })))
      }
      const n = steps.filter((x) => x.step.action === 'copy').length + Object.values(choices).filter(Boolean).length
      foot.replaceChildren()
      if (working) foot.append(h('div', { class: 'working' }, h('span', { class: 'spin' }), 'Copying…'))
      else if (n) foot.append(h('div', { class: 'bar' }, h('button', { class: 'btn primary', onclick: apply }, `Copy ${n} across`)))
    }
    async function apply() {
      working = true
      paint()
      try {
        const r = await api('POST', '/toolbox/mirror', { choices })
        toast(r.failed.length ? `${r.done.length} copied, ${r.failed.length} failed: ${r.failed[0].error}` : `${r.done.length} copied`)
        await loadTools()
        for (const k of Object.keys(choices)) delete choices[k]
      } catch (e) { toast(e.message) } finally { working = false; paint() }
    }
    paint()
  }, { route: ['mirror'] })
}

// ---------- Settings ----------

function urlKey(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4)
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

function openSettings() {
  panelClosed()
  // Wide windows: Settings takes the whole main area, like Assistant or Chat (not the side panel).
  openPage(async (page) => {
    page.classList.add('full-page', 'settings-page')
    const body = h('div', { class: 'pagebody flush', style: 'padding-top:0;padding-bottom:28px' })
    page.append(pageBar('Settings', null), body)
    let push = { supported: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window, sub: null, kinds: { done: true, needs: true, approval: true } }
    let fleetMode = null
    let fleetFixed = false
    let hubSettings = null
    let agentList = null
    let registry = null // agents added by configuration, and their plugins
    let agentsError = null // why the runtimes couldn't be read, shown with a Retry
    async function readAgents() {
      await Promise.all([
        api('GET', '/agents').then((r) => { agentList = r.agents; agentsError = null }, (e) => { agentsError = e.message || 'No answer from the hub' }),
        api('GET', '/registry/agents').then((r) => { registry = r }).catch(() => {}),
      ])
      paint()
    }
    let health = S.claudeHealth || null
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone
    const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent)

    async function readPush() {
      if (!push.supported) return
      const reg = await navigator.serviceWorker.ready
      push.sub = await reg.pushManager.getSubscription()
      if (push.sub) {
        const st = await api('POST', '/push/status', { endpoint: push.sub.endpoint }).catch(() => null)
        if (st?.subscribed) push.kinds = st.kinds
        else push.sub = null // the hub forgot it; offer to turn on again
      }
    }
    async function turnOn() {
      try {
        if ((await Notification.requestPermission()) !== 'granted') return toast('Notifications are blocked for this site')
        const { publicKey } = await api('GET', '/push/key')
        const reg = await navigator.serviceWorker.ready
        const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlKey(publicKey) }))
        const label = `${isApple ? 'Apple' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer'} ${standalone ? 'app' : 'browser'}`
        await api('POST', '/push/subscribe', { subscription: sub.toJSON(), kinds: push.kinds, label })
        push.sub = sub
        toast('Notifications on')
      } catch (e) { toast(e.message || 'Could not turn notifications on') }
      paint()
    }
    async function turnOff() {
      try { await api('POST', '/push/unsubscribe', { endpoint: push.sub.endpoint }); await push.sub.unsubscribe() } catch {}
      push.sub = null
      paint()
    }
    async function setKind(k, v) {
      push.kinds = { ...push.kinds, [k]: v }
      paint()
      if (push.sub) await api('POST', '/push/subscribe', { subscription: push.sub.toJSON(), kinds: push.kinds, label: '' }).catch((e) => toast(e.message))
    }
    async function test() {
      try {
        const r = await api('POST', '/push/test', { endpoint: push.sub.endpoint })
        toast(r.sent ? 'Sent. It should arrive in a few seconds.' : 'Nothing sent: turn notifications off and on again.')
      } catch (e) { toast(e.message) }
    }

    const toggle = (label, on, onChange, small) => h('button', { class: 'cardrow', role: 'switch', 'aria-checked': String(!!on), onclick: () => onChange(!on) },
      h('span', { class: 'grow' }, h('div', {}, label), small ? h('div', { class: 'small' }, small) : null), h('span', { class: 'switch' + (on ? ' on' : '') }))

    /** Claude Code and Codex once they're installed, then the agents added by configuration, then "Add an agent". */
    function agentsCard() {
      if (!agentList && agentsError) {
        return h('div', { class: 'card' }, h('button', { class: 'cardrow', onclick: () => { agentsError = null; paint(); readAgents() } },
          h('span', { class: 'dot bad' }),
          h('span', { class: 'grow' }, h('div', {}, "Couldn't load the runtimes"), h('div', { class: 'small one' }, agentsError)),
          h('span', { class: 'linkbtn' }, 'Retry')))
      }
      if (!agentList) return h('div', { class: 'hint', style: 'padding-top:0' }, '…')
      const here = agentList.filter((v) => v.status.installed || v.install?.running)
      return [
        h('div', { class: 'card' },
          here.map((v) => {
            const state = builtInState(v, v.agent === 'claude' ? health : null)
            return h('button', { class: 'cardrow', onclick: () => openAgentSetup(v.agent) },
              h('span', { class: `dot${state.dot ? ` ${state.dot}` : ''}` }),
              h('span', { class: 'grow' }, h('div', {}, v.name), h('div', { class: 'small one' }, state.line)),
              svg(ICON.chevR))
          }),
          registryRows(registry),
          h('button', { class: 'cardrow', onclick: () => openAddAgent(agentList, registry) },
            h('span', { class: 'grow linkbtn' }, 'Add a runtime'), svg(ICON.plus))),
        h('div', { class: 'hint' }, 'Runtimes run your roles (the Roles page) on a model. Green is on and in use, grey is off or not signed in yet, red needs fixing. Tap one for its sign-in, models and MCP servers. Your Assistant can add, test and remove runtimes for you too: just ask it.'),
        registryPlugins(registry),
      ]
    }

    /** On or off for this device; while on, what to be told about and a test. */
    function notificationsCard() {
      if (!push.supported) {
        return h('div', { class: 'hint', style: 'padding-top:0' }, isApple && !standalone
          ? 'On iPhone, notifications work once Limeade is on your Home Screen: Share › Add to Home Screen, then open it from there.'
          : "This browser can't show notifications.")
      }
      return [
        h('div', { class: 'card' },
          toggle('On this device', !!push.sub, (v) => (v ? turnOn() : turnOff()), push.sub ? null : 'Worker news and approvals, answered from the notification'),
          push.sub ? [
            toggle('Work is done', push.kinds.done, (v) => setKind('done', v)),
            toggle('A worker needs me', push.kinds.needs, (v) => setKind('needs', v)),
            toggle('A command needs approval', push.kinds.approval, (v) => setKind('approval', v)),
            h('button', { class: 'cardrow', onclick: test }, h('span', { class: 'grow linkbtn' }, 'Send a test')),
          ] : null),
        // Only where there's another assistant to choose (a server with its own fleet scripts).
        fleetFixed ? null : [
          h('div', { class: 'subsection' }, 'Worker updates go to'),
          fleetMode ? h('div', { class: 'seg2' }, [['claude-app', 'Claude app'], ['app', 'Limeade']].map(([v, label]) =>
            h('button', { class: fleetMode === v ? 'on' : '', onclick: async () => {
              try { await api('PUT', '/fleet-mode', { mode: v }); fleetMode = v; paint() } catch (e) { toast(e.message) }
            } }, label))) : h('div', { class: 'hint', style: 'padding-top:0' }, '…'),
          h('div', { class: 'hint' }, 'One assistant handles worker news at a time.'),
        ],
      ]
    }

    /** Debug mode (this device) and, while it's on, the hub's trace recording and how long traces are kept. */
    function debugCard() {
      const on = debugOn()
      const recording = hubSettings?.traces
      const days = hubSettings?.tracesKeepDays
      return [
        h('div', { class: 'card' },
          toggle('Debug mode', on, (v) => {
            if (v) localStorage.setItem('limeade.debug', '1')
            else localStorage.removeItem('limeade.debug')
            paintDebug()
            if (v && !insightsStatus) readInsights()
            paint()
          }, 'Insights in the menu, Trace on workers, text in traces'),
          on && recording !== undefined ? toggle('Record traces', recording, async (v) => {
            try { hubSettings = S.hub = { ...hubSettings, ...(await api('PUT', '/settings', { traces: v })) } } catch (e) { toast(e.message) }
            paint()
          }, 'Numbers and names, also while Debug mode is off') : null,
          on && days !== undefined ? h('button', { class: 'cardrow', onclick: () => insightsTraces.keepDaysSheet(days, (r) => { hubSettings = S.hub = { ...hubSettings, ...r }; readInsights() }) },
            h('span', { class: 'grow' }, h('div', {}, 'Keep traces'),
              h('div', { class: 'small' }, [`${days} days`, insightsStatus?.bytes != null ? `${gb(insightsStatus.bytes)} now` : null].filter(Boolean).join(' · '))),
            svg(ICON.chevR)) : null,
          on && window.insightsChecks ? h('button', { class: 'cardrow', onclick: () => window.insightsChecks.openSettings() },
            h('span', { class: 'grow' }, h('div', {}, 'Checks and judge'), h('div', { class: 'small' }, 'Rules every finished job is checked against, and the judge')),
            svg(ICON.chevR)) : null),
        h('div', { class: 'hint' }, 'Per device. Traces stay on this computer; text is looked up only while Debug mode is on.'),
      ]
    }
    /** The Assistant's own runtime and model, and the one that routes his messages (null: the router is off). */
    let router = undefined
    function assistantCard() {
      const chat = S.assistant.chat
      if (!chat && router === undefined) return h('div', { class: 'hint', style: 'padding-top:0' }, '…')
      if (!chat && !router) return null
      const pickAssistant = () => modelSheet(chat.model, chat.effort, (model, effort, agent) => api('PATCH', '/chats/assistant', { model, effort, agent }).then((c) => {
        Object.assign(S.assistant.chat, { model: c.model, effort: c.effort, mode: c.mode, agent: c.agent })
        paintComposerChips()
        paint()
      }).catch((e) => toast(e.message)), true, chat.agent || 'claude')
      const from = { env: 'Set by ROUTER_MODEL', set: 'Picked here', default: 'Default: fastest on the Assistant\'s runtime' }
      return [
        h('div', { class: 'card' },
          chat ? h('button', { class: 'cardrow', onclick: pickAssistant },
            h('span', { class: 'grow' }, h('div', {}, 'Assistant'), h('div', { class: 'small one' }, `${agentName(chat.agent)} · ${modelLabel(chat.model)}`)),
            svg(ICON.chevR)) : null,
          router ? h('button', { class: 'cardrow', onclick: () => routerSheet(router, (r) => { router = r; paint() }) },
            h('span', { class: `dot${router.problem ? ' bad' : router.lastMs != null ? ' on' : ''}` }),
            h('span', { class: 'grow' }, h('div', {}, 'Routing'),
              h('div', { class: 'small one' }, [router.engineLabel, router.modelLabel].filter(Boolean).join(' · ') || 'No model'),
              h('div', { class: 'small one' }, [from[router.source], router.lastMs != null ? `last answer ${(router.lastMs / 1000).toFixed(1)} s` : null].filter(Boolean).join(' · ')),
              router.problem ? h('div', { class: 'small problem' }, router.problem) : null),
            svg(ICON.chevR)) : null),
        router ? h('div', { class: 'hint' }, 'Routing passes each message to the job it\'s about, or starts one. If it fails, the Assistant answers.') : null,
      ]
    }
    let insightsStatus = null
    async function readInsights() {
      insightsStatus = await api('GET', '/insights/status').catch(() => null)
      paint()
    }

    function paint() {
      const dark = document.documentElement.dataset.theme !== 'light'
      put(body,
        // "Runtimes": the programs that run the roles on the drawer's Roles page.
        h('div', { class: 'section' }, 'Runtimes'),
        agentsCard(),
        h('div', { class: 'section' }, 'Assistant'),
        assistantCard(),
        h('div', { class: 'section' }, 'Notifications'),
        notificationsCard(),
        h('div', { class: 'section' }, 'Appearance'),
        h('div', { class: 'card' }, toggle('Dark theme', dark, (v) => {
          document.documentElement.dataset.theme = v ? 'dark' : 'light'
          localStorage.setItem('theme', v ? 'dark' : 'light')
          document.querySelector('meta[name=theme-color]').content = v ? '#0C1326' : '#FFFFFF'
          paint()
        })),
        h('div', { class: 'section' }, 'Debug'),
        debugCard(),
        h('div', { class: 'section' }, 'Connection'),
        h('div', { class: 'card' }, h('div', { class: 'cardrow' }, h('span', { class: `dot${S.connected ? ' on' : ''}` }),
          h('span', { class: 'grow' }, h('div', {}, hubName()), h('div', { class: 'small' }, `${S.connected ? 'Online' : 'Offline'} · ${location.host}`))),
          hubSettings?.localOnly ? h('button', { class: 'cardrow', onclick: phoneHowTo },
            h('span', { class: 'grow' }, h('div', {}, 'Use it from your phone'), h('div', { class: 'small' }, 'Optional, with Tailscale')), svg(ICON.chevR)) : null),
        versionLine(hubSettings?.build),
      )
    }
    paint()
    // Each part paints as it arrives: one slow or stuck read (a service worker that never gets ready, a slow
    // health check) never leaves the rest on "…".
    readPush().catch(() => {}).then(paint)
    api('GET', '/fleet-mode').then((r) => { fleetMode = r.mode; fleetFixed = !!r.fixed }).catch(() => {}).then(paint)
    api('GET', '/settings').then((r) => { hubSettings = r; S.hub = r }).catch(() => {}).then(paint)
    api('GET', '/router-model').then((r) => { router = r }, () => { router = null }).then(paint)
    if (debugOn()) readInsights()
    readAgents()
    // Checks again in the background when the last check is over a minute old; the answer comes as an event.
    api('GET', '/claude-health?check=1').then((r) => { health = S.claudeHealth = r }).catch(() => {}).then(paint)
    // Back from an agent's page (or an install finishing): its line here follows.
    watchAgents(page, async () => {
      agentList = (await api('GET', '/agents').catch(() => null))?.agents ?? agentList
      registry = (await api('GET', '/registry/agents').catch(() => null)) ?? registry
      health = S.claudeHealth || health
      paint()
    })
  }, { fromList: true, route: ['settings'] })
}

/**
 * Settings' last line: which build runs, e.g. "Limeade 1.3.0 · 14 Dec 2026 · 9e115f2", so two computers can
 * be compared. The code is a fingerprint of the running code (same code, same fingerprint); the date is its
 * commit's, when known. Tap copies it (for a bug report).
 */
function versionLine(build) {
  if (!build?.version) return null
  const date = build.committedAt ? new Date(build.committedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null
  const line = [`Limeade ${build.version}`, date, build.code].filter(Boolean).join(' · ')
  return h('button', { class: 'hint version', title: 'Copy', onclick: () => navigator.clipboard?.writeText(line).then(() => toast('Copied'), () => toast(line)) }, line)
}

/** Local models › Ollama address: where Ollama is (this computer's by default). */
function editOllama(current, done) {
  const input = h('input', { value: current, maxlength: 300, inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'Ollama address' })
  const save = async () => {
    try {
      done(await api('PUT', '/settings', { ollamaUrl: input.value }))
      el.close()
      toast('Saved. Models show in a few seconds.')
      setTimeout(loadModels, 3000)
    } catch (e) { toast(e.message) }
  }
  input.addEventListener('keydown', (e) => e.key === 'Enter' && save())
  const el = sheet('Ollama address', 'Usually http://localhost:11434 (Ollama on this computer). Another computer\'s works too, if Ollama there listens on the network.',
    h('div', { class: 'field', style: 'margin:6px 16px 12px' }, input),
    h('div', { style: 'padding:0 16px' }, h('button', { class: 'btn primary wide', onclick: save }, 'Save')))
  input.focus()
}

/** Settings › Connection: reaching Limeade on this computer from a phone. Not built in: Tailscale does it. */
function phoneHowTo() {
  const port = location.port || '80'
  const step = (n, text, code) => h('div', { style: 'display:flex;gap:10px;padding:8px 16px' }, h('b', {}, `${n}.`),
    h('div', {}, text, code ? h('div', { style: 'margin-top:6px' }, h('code', {}, code)) : null))
  sheet('Use it from your phone', 'Limeade only listens on this computer. Tailscale gives your phone a private, encrypted way in.',
    step(1, 'Install Tailscale on this computer and your phone, and sign in to both with the same account.'),
    step(2, 'On this computer, in Terminal:', `tailscale serve --bg ${port}`),
    step(3, 'It prints an address like https://my-mac.tail1234.ts.net. Let Limeade answer to that name:', 'limeade phone my-mac.tail1234.ts.net'),
    step(4, 'On your phone, open that address and add it to the Home Screen. Turn on notifications there too.'),
    h('div', { class: 'hint' }, 'Anyone on your Tailscale network can open it, so keep that network to your own devices.'))
}

// ---------- Settings › Agents: install, sign in, API key ----------

const agentWatchers = new Set() // refreshers of the open Settings and agent pages
/** Runs `refresh` on every agent change while `page` is open. */
function watchAgents(page, refresh) {
  agentWatchers.add(refresh)
  new MutationObserver((_, obs) => { if (!page.isConnected) { agentWatchers.delete(refresh); obs.disconnect() } }).observe($('#pages'), { childList: true })
}
function onAgentsEvent() {
  loadModels() // the picker's notes
  for (const refresh of agentWatchers) refresh()
}

const SIGN_IN_HOW = { subscription: 'Claude subscription', console: 'Anthropic Console', 'api-key': 'API key', chatgpt: 'ChatGPT' }

/** One line about an agent: installing, not installed, or its version and how it's signed in. */
function agentLine(v) {
  const st = v.status
  if (v.install?.running) return `Installing ${v.install.version}…`
  if (!st.installed) return 'Not installed'
  const ver = st.version ? `${st.version} · ` : ''
  if (!st.signedIn) return `${ver}Not signed in`
  return `${ver}${SIGN_IN_HOW[st.how] || 'Signed in'}${st.account ? ` · ${st.account}` : ''}`
}

const HEALTH_WORD = { ok: 'OK', 'needs-you': 'Needs you', unknown: 'Not checked yet', none: 'Not set up' }

/** "6 Sep 2027" */
function longDate(day) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** The background token in a few words: OK until when, or what's wrong. */
function tokenWord(t) {
  if (t.state === 'none') return 'Not set up'
  if (t.state === 'needs-you') return 'Needs renewing'
  if (t.daysLeft !== null && t.daysLeft <= 30) return t.daysLeft <= 0 ? 'Ran out' : `Runs out ${longDate(t.endsOn)}`
  return t.endsOn ? `OK until about ${longDate(t.endsOn)}` : HEALTH_WORD[t.state]
}

/**
 * Claude Code's or Codex's row in Settings, by the same rule as added agents: green when it's in use (installed
 * and signed in), red when something's wrong (Claude's sign-in or background token stopped working), grey when
 * it isn't in use yet (installing, or never signed in).
 */
function builtInState(v, health) {
  const st = v.status
  if (v.install?.running || !st.installed) return { dot: '', line: agentLine(v) }
  if (!st.signedIn) return { dot: '', line: `${st.version ? `${st.version} · ` : ''}Not in use: sign in to turn it on` }
  if (health?.login.state === 'needs-you') return { dot: 'bad', line: 'Sign-in stopped working · tap to sign in again' }
  const t = health?.token
  if (t && (t.state === 'needs-you' || (t.daysLeft !== null && t.daysLeft <= 30))) return { dot: 'bad', line: `Background token: ${tokenWord(t)} · tap to renew` }
  return { dot: 'on', line: agentLine(v) }
}

function openAgentSetup(agentId) {
  openPage((page) => {
    // Wide windows: a whole page over Settings (back returns to it), not a panel half over it.
    page.classList.add('full-page', 'settings-page')
    const sub = h('div', { class: 'sub' })
    const body = h('div', { class: 'pagebody flush', style: 'padding-top:0;padding-bottom:28px' })
    page.append(pageBar(AGENT_NAMES[agentId], sub), body)
    let v = null
    let busy = false
    let error = null
    let code = ''
    let key = ''
    let health = agentId === 'claude' ? S.claudeHealth || null : null

    async function act(fn) {
      if (busy) return
      busy = true
      error = null
      paint()
      try { v = await fn() } catch (e) { error = e.message }
      busy = false
      paint()
    }
    const post = (path, b, m = 'POST') => () => api(m, `/agents/${agentId}${path}`, b)
    const row = (...kids) => h('div', { class: 'cardrow' }, ...kids)
    const textRow = (title, small) => row(h('span', { class: 'grow' }, h('div', {}, title), small ? h('div', { class: 'small' }, small) : null))
    const actionRow = (title, small, onclick, disabled) => h('button', { class: 'cardrow', onclick, disabled: disabled || busy },
      h('span', { class: 'grow' }, h('div', { class: 'linkbtn' }, title), small ? h('div', { class: 'small' }, small) : null))

    function installCard() {
      const st = v.status
      const run = v.install
      const rows = []
      if (st.installed) rows.push(textRow(`Version ${st.version || 'unknown'}`, null))
      if (run?.running) rows.push(row(h('span', { class: 'spin' }), h('span', { class: 'grow' }, h('div', {}, `Installing ${run.version}…`), h('div', { class: 'small' }, 'This takes a minute or two.'))))
      else if (!st.installed) rows.push(actionRow(`Install ${v.name} ${v.pinned}`, 'Into your own folder, no admin password. Telemetry and update checks off.', () => act(post('/install'))))
      else if (v.update) rows.push(actionRow(`Update to ${v.update}`, null, () => act(post('/install'))))
      return [
        h('div', { class: 'section' }, 'Install'),
        h('div', { class: 'card' }, rows),
        run?.error && !run.running ? h('div', { class: 'hint', style: 'color:var(--danger)' }, "The install didn't finish. Check the internet connection and try again.") : null,
        st.installed && !st.managed ? h('div', { class: 'hint' }, 'Installed outside Limeade, so it updates the way you installed it.') : null,
      ]
    }

    function flowRows(run) {
      if (run.state === 'checking') return [row(h('span', { class: 'spin' }), h('span', { class: 'grow' }, 'Checking the code…'))]
      if (run.state === 'done') return [textRow('Signed in', null)]
      if (run.state === 'failed') return [textRow("That didn't work", run.error)]
      const link = run.link
      if (!link) return [row(h('span', { class: 'spin' }), h('span', { class: 'grow' }, 'Getting the sign-in link…'))]
      const rows = [h('a', { class: 'cardrow', href: link.url, target: '_blank', rel: 'noopener noreferrer' },
        h('span', { class: 'grow' }, h('div', { class: 'linkbtn' }, '1. Open the sign-in page'), h('div', { class: 'small' }, new URL(link.url).host)))]
      if (link.userCode) {
        rows.push(row(h('span', { class: 'grow' }, h('div', { class: 'small' }, '2. Enter this code there'), h('div', { class: 'mono agent-code' }, link.userCode)),
          h('button', { class: 'iconbtn', 'aria-label': 'Copy code', onclick: () => navigator.clipboard?.writeText(link.userCode).then(() => toast('Copied')) }, svg(ICON.copy))))
        rows.push(row(h('span', { class: 'spin' }), h('span', { class: 'grow small' }, 'Waiting for you to finish there…')))
      }
      if (link.wantsCode) {
        const input = h('input', { type: 'text', placeholder: 'Paste the code here', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value: code,
          oninput: (e) => { code = e.target.value } })
        rows.push(h('div', { class: 'cardrow agent-form' }, h('div', { class: 'small' }, '2. Sign in, then paste the code the page shows'),
          h('div', { class: 'agent-input' }, input, h('button', { class: 'btn primary', disabled: busy, onclick: () => { const c = code; code = ''; act(post('/sign-in/code', { code: c })) } }, 'Send'))))
      }
      return rows
    }

    function signInCard() {
      const st = v.status
      const run = v.signIn?.how === 'token' ? null : v.signIn
      const broken = health?.login.state === 'needs-you'
      const ways = agentId === 'claude'
        ? [['subscription', broken ? 'Sign in to Claude again' : 'Sign in with your Claude subscription', 'Pro or Max, through claude.ai'], ['console', 'Sign in with an Anthropic Console account', 'Billed by usage, for work accounts']]
        : [['chatgpt', 'Sign in with ChatGPT', 'Your ChatGPT plan, with a one-time code']]
      const active = run && run.state !== 'done'
      const checked = health && !broken && health.login.checkedAt ? ` · works, checked ${ago(health.login.checkedAt)}` : ''
      return [
        h('div', { class: 'section' }, 'Sign in'),
        h('div', { class: 'card' },
          broken && !active ? h('div', { class: 'cardrow' }, h('span', { class: 'dot bad' }), h('span', { class: 'grow' },
            h('div', {}, 'Claude’s sign-in stopped working'),
            h('div', { class: 'small' }, health.login.failed.length ? `Stopped: ${health.login.failed.join('; ')}` : 'Chats, workers and monitors can’t reach Claude until you sign in again.'))) : null,
          textRow(st.signedIn ? `Signed in with ${SIGN_IN_HOW[st.how] || 'an account'}` : 'Not signed in', st.signedIn ? `${st.account || ''}${checked}`.replace(/^ · /, '') : st.installed ? null : `Install ${v.name} first.`),
          active ? flowRows(run) : ways.map(([how, title, small]) => actionRow(title, small, () => act(post('/sign-in', { how })), !st.installed)),
          active ? actionRow(run.state === 'failed' ? 'Start again' : 'Cancel', null, () => act(post('/sign-in', undefined, 'DELETE'))) : null),
        h('div', { class: 'hint' }, `The sign-in is ${v.name}'s own and stays where ${v.name} keeps it. Limeade never sees or copies it.`),
      ]
    }

    /** Claude only: the long-lived token monitors and other unattended runs use (`claude setup-token`). */
    function tokenCard() {
      if (agentId !== 'claude' || !health || !v.status.installed) return null
      const t = health.token
      const run = v.signIn?.how === 'token' ? v.signIn : null
      const active = run && run.state !== 'done'
      const bad = t.state === 'needs-you' || (t.daysLeft !== null && t.daysLeft <= 30)
      return [
        h('div', { class: 'section' }, 'Background token'),
        h('div', { class: 'card' },
          h('div', { class: 'cardrow' }, h('span', { class: `dot${t.state === 'ok' && !bad ? ' on' : bad ? ' bad' : ''}` }),
            h('span', { class: 'grow' }, h('div', {}, tokenWord(t)), t.failed.length ? h('div', { class: 'small' }, `Stopped: ${t.failed.join('; ')}`) : t.checkedAt && t.state === 'ok' ? h('div', { class: 'small' }, `Works, checked ${ago(t.checkedAt)}`) : null)),
          active ? flowRows(run) : actionRow(t.state === 'none' ? 'Set up a background token' : 'Renew the background token', 'One sign-in, good for a year', () => act(post('/sign-in', { how: 'token' }))),
          active ? actionRow(run.state === 'failed' ? 'Start again' : 'Cancel', null, () => act(post('/sign-in', undefined, 'DELETE'))) : null),
        h('div', { class: 'hint' }, 'Monitors run on this token, so they keep working when the sign-in above needs renewing. It can only reach the model: no Remote Control, no connectors. Limeade keeps it in one private file that other apps on this computer can use too.'),
      ]
    }

    function keyCard() {
      const placeholder = agentId === 'claude' ? 'sk-ant-…' : 'sk-…'
      const input = h('input', { type: 'password', placeholder, autocomplete: 'off', value: key, oninput: (e) => { key = e.target.value } })
      return [
        h('div', { class: 'section' }, 'API key'),
        h('div', { class: 'card' }, v.keySaved
          ? [textRow('API key saved', 'Used instead of the sign-in above.'), actionRow('Remove the key', null, () => act(post('/key', undefined, 'DELETE')))]
          : h('div', { class: 'cardrow agent-form' }, h('div', { class: 'small' }, agentId === 'claude' ? 'An Anthropic API key, e.g. from work' : 'An OpenAI API key, e.g. from work'),
            h('div', { class: 'agent-input' }, input, h('button', { class: 'btn primary', disabled: busy, onclick: () => { const k = key; key = ''; act(post('/key', { key: k }, 'PUT')) } }, 'Save')))),
        h('div', { class: 'hint' }, `Kept by Limeade (in the Keychain on a Mac), never in a config file. ${v.name} gets it each time it starts.`),
      ]
    }

    function paint() {
      if (!v) { put(body, error ? h('div', { class: 'hint', style: 'color:var(--danger)' }, error) : h('div', { class: 'working' }, h('span', { class: 'spin' }))); return }
      sub.textContent = agentLine(v)
      // Keep what's being typed (and the caret) across a repaint.
      const focused = document.activeElement && body.contains(document.activeElement) ? document.activeElement.type : null
      put(body,
        error ? h('div', { class: 'hint', style: 'color:var(--danger)' }, error) : null,
        installCard(), signInCard(), tokenCard(), keyCard(),
        h('div', { class: 'section' }, 'MCP servers'),
        h('div', { class: 'card' }, h('button', { class: 'cardrow', onclick: () => { closeAllPages(); setTab('mcp') } },
          h('span', { class: 'grow' }, h('div', {}, 'Uses the MCP page'), h('div', { class: 'small' }, `${v.name} gets every server there, with its keys`)), svg(ICON.chevR))))
      if (focused) body.querySelector(`input[type=${focused}]`)?.focus()
    }
    const refresh = async () => {
      try { v = await api('GET', `/agents/${agentId}`) } catch (e) { error = e.message }
      if (agentId === 'claude') health = S.claudeHealth = (await api('GET', '/claude-health').catch(() => null)) || health
      paint()
    }
    watchAgents(page, refresh)
    paint()
    refresh()
  }, { route: ['agent-setup', agentId] })
}

// ---------- Settings › Agents: agents added by configuration (the agent registry) ----------

const AR = window.agentRegistryView

/** Settings: one row per added agent (the built-ins have their own rows above). */
function registryRows(registry) {
  if (!registry) return null
  return [
    registry.agents.filter((e) => !e.builtIn).map((e) =>
      h('button', { class: 'cardrow', onclick: () => openRegistryAgent(e.id) },
        h('span', { class: `dot${AR.entryDot(e) ? ` ${AR.entryDot(e)}` : ''}` }),
        h('span', { class: 'grow' }, h('div', {}, e.name), h('div', { class: 'small one' }, AR.entryLine(e))),
        svg(ICON.chevR))),
  ]
}

/** Agents Limeade knows how to add in one step: its definition, filled into the form. */
const AGENT_PRESETS = [
  { id: 'gemini', name: 'Gemini CLI', hint: 'Google\'s coding agent. Install it and sign in to it first.', definition: { id: 'gemini', name: 'Gemini CLI', transport: 'acp', command: 'gemini', args: ['--acp'] } },
]

/** Settings › Add an agent: Claude Code or Codex while they aren't installed, a known agent, or any other. */
function openAddAgent(agentList, registry) {
  const added = new Set((registry?.agents || []).map((e) => e.id))
  const go = (fn) => () => { el.close(); setTimeout(fn, 0) }
  const option = (name, hint, onclick) => h('button', { class: 'pick', onclick },
    h('span', {}, h('div', { class: 'name' }, name), h('div', { class: 'hint2' }, hint)))
  const el = sheet('Add a runtime', 'Limeade runs each one the same way: chats, approvals, models and MCP servers.',
    // One that's installed is already a row in Settings, signed in or not.
    (agentList || []).filter((v) => !v.status.installed && !v.install?.running).map((v) =>
      option(v.name, 'Install and sign in, in one tap each', go(() => openAgentSetup(v.agent)))),
    AGENT_PRESETS.filter((p) => !added.has(p.id)).map((p) => option(p.name, p.hint, go(() => openAgentEditor(null, registry?.adapters || [], p.definition)))),
    option('Another runtime', 'Any agent program that speaks ACP, or one through a plugin', go(() => openAgentEditor(null, registry?.adapters || []))),
    h('div', { class: 'hint picker-foot' }, 'Or ask your Assistant: "add Gemini to Limeade".'))
}

/** Settings: the adapter plugins found in agent-adapters/, with any that failed to load and why. */
function registryPlugins(registry) {
  if (!registry?.adapters?.length) return null
  return [
    h('div', { class: 'subsection' }, 'Agent plugins'),
    h('div', { class: 'card' }, registry.adapters.map((p) => h('div', { class: 'cardrow' },
      h('span', { class: `dot${p.ok ? ' on' : ' bad'}` }),
      h('span', { class: 'grow' }, h('div', {}, p.name),
        h('div', { class: 'small' }, p.ok ? (p.usedBy.length ? `Used by ${p.usedBy.join(', ')}` : 'Not used by any agent') : (p.error ? cap(p.error) : "Doesn't load")),
        h('div', { class: 'small mono one' }, p.file))))),
    h('div', { class: 'hint' }, 'A plugin runs inside Limeade with its permissions, so install only ones you trust.'),
  ]
}

/** A problem from the agent's checks: red for errors, amber for warnings. */
const problemRow = (p, withPath) => h('div', { class: `reg-problem${p.level === 'warning' ? ' warn' : ''}` }, AR.problemLine(p, withPath))

/** An added agent's page: on/off, the connection test, what it can do, its definition, remove. */
function openRegistryAgent(id, { autoTest = false } = {}) {
  openPage((page) => {
    page.classList.add('full-page', 'settings-page')
    const sub = h('div', { class: 'sub' })
    const pencil = h('button', { class: 'hbtn', 'aria-label': 'Edit', hidden: true, onclick: () => e && openAgentEditor(e, adapters) }, svg(ICON.pencil))
    const bar = pageBar(id, sub, pencil)
    const titleEl = bar.querySelector('h1')
    const body = h('div', { class: 'pagebody flush', style: 'padding-top:0;padding-bottom:28px' })
    page.append(bar, body)
    let e = null
    let adapters = []
    let error = null
    let testing = null // 'plain' | 'prompt' while a test runs
    let result = null
    let mcp = null // GET /registry/agents/:id/mcp (ACP agents only)
    let mcpError = null
    let mcpBusy = null // 'save' | 'check'

    const row = (...kids) => h('div', { class: 'cardrow' }, ...kids)
    const actionRow = (title, small, onclick) => h('button', { class: 'cardrow', onclick, disabled: !!testing },
      h('span', { class: 'grow' }, h('div', { class: 'linkbtn' }, title), small ? h('div', { class: 'small' }, small) : null))

    async function setEnabled(on) {
      try { e = await api('PATCH', `/registry/agents/${encodeURIComponent(id)}`, { enabled: on }); onAgentsEvent() } catch (x) { toast(x.message) }
      paint()
    }
    async function runTest(prompt) {
      if (testing) return
      testing = prompt ? 'prompt' : 'plain'
      result = null
      paint()
      try {
        result = await api('POST', `/registry/agents/${encodeURIComponent(id)}/test`, { prompt })
        e = result.entry
        loadModels()
        await loadMcp() // the test finds which kinds of MCP server it takes
      } catch (x) { result = { ok: false, steps: [], error: x.message } }
      testing = null
      paint()
    }
    function remove() {
      dialog({
        title: `Remove ${e.name}?`, text: "Its definition goes to Limeade's bin on this computer, so it can be brought back by hand. Chats that used it stay, but can't send to it.", ok: 'Remove', danger: true,
        onOk: async () => {
          try {
            await api('DELETE', `/registry/agents/${encodeURIComponent(id)}`)
            toast('Removed')
            onAgentsEvent()
            closePage()
          } catch (x) { toast(x.message) }
        },
      })
    }

    function testCard() {
      const rows = []
      if (testing) rows.push(row(h('span', { class: 'spin' }), h('span', { class: 'grow' }, h('div', {}, 'Testing…'), h('div', { class: 'small' }, 'Up to 30 seconds'))))
      else if (result) {
        rows.push(row(h('span', { class: `dot ${result.ok ? 'on' : 'bad'}` }), h('span', { class: 'grow' }, h('div', {}, result.ok ? 'It works' : "It didn't work"),
          result.error ? h('div', { class: 'small' }, result.error) : null)))
        for (const s of result.steps) rows.push(row(h('span', { class: `dot ${s.ok ? 'on' : 'bad'}` }),
          h('span', { class: 'grow' }, h('div', {}, AR.stepLabel(s.step)), s.detail ? h('div', { class: 'small reg-detail' }, AR.sentence(s.detail)) : null),
          h('span', { class: 'small reg-ms' }, AR.ms(s.ms))))
      }
      rows.push(actionRow(result ? 'Test again' : 'Test the connection', e.transport === 'adapter' ? "Runs the plugin's own check. Spends nothing." : 'Starts it, opens a session and stops it. Spends nothing.', () => runTest(false)))
      rows.push(actionRow('Test with a short reply', 'Also asks it to reply "ok". Spends a little.', () => runTest(true)))
      return [h('div', { class: 'section' }, 'Connection test'), h('div', { class: 'card' }, rows)]
    }

    const mcpPath = () => `/registry/agents/${encodeURIComponent(id)}/mcp`
    async function loadMcp() {
      if (e?.transport !== 'acp') { mcp = null; return }
      try { mcp = await api('GET', mcpPath()); mcpError = null } catch (x) { mcpError = x.message }
    }
    async function pickMcp(serverId, on) {
      if (mcpBusy || !mcp) return
      mcpBusy = 'save'
      const servers = AR.mcpToggle(mcp.selected, serverId, on)
      mcp = { ...mcp, servers: mcp.servers.map((s) => (s.id === serverId ? { ...s, selected: on } : s)) }
      paint()
      try { mcp = await api('PUT', mcpPath(), { servers }); mcpError = null; onAgentsEvent() } catch (x) { toast(x.message); await loadMcp() }
      mcpBusy = null
      paint()
    }
    async function checkMcp() {
      if (mcpBusy) return
      mcpBusy = 'check'
      paint()
      try { mcp = await api('POST', `${mcpPath()}/check`); mcpError = null } catch (x) { toast(x.message) }
      mcpBusy = null
      paint()
    }
    const toMcpPage = () => { closeAllPages(); setTab('mcp') }

    /** Which of Limeade's MCP servers it gets, each with what stands in the way. */
    function mcpCard() {
      if (e.transport === 'adapter') return [h('div', { class: 'section' }, 'MCP servers'), h('div', { class: 'hint', style: 'padding-top:0' }, "Plugin agents don't take MCP servers from Limeade.")]
      if (!mcp) return [h('div', { class: 'section' }, 'MCP servers'), mcpError ? h('div', { class: 'hint', style: 'padding-top:0;color:var(--danger)' }, mcpError) : h('div', { class: 'hint', style: 'padding-top:0' }, '…')]
      const blocking = AR.mcpBlocking(mcp)
      const rows = AR.mcpRows(mcp).map((r) => h('button', {
        class: `cardrow reg-mcp${r.canPick ? '' : ' fixed'}`, role: 'switch', 'aria-checked': String(r.selected), 'aria-disabled': String(!r.canPick), disabled: !!mcpBusy,
        onclick: () => r.canPick && pickMcp(r.id, !r.selected),
      },
        h('span', { class: 'grow' },
          h('div', { class: 'reg-mcp-name' }, h('span', { class: 'mono' }, r.id), r.word ? h('span', { class: `reg-cap ${r.tone || 'unknown'}` }, r.word) : null),
          r.line ? h('div', { class: 'small mono one' }, r.line) : null,
          r.notes.map((n) => h('div', { class: `reg-problem${r.selected && (r.tone === 'bad' || r.tone === 'warn') ? '' : ' warn'}` }, n)),
          r.checked ? h('div', { class: 'small', style: 'color:var(--good)' }, r.checked) : null),
        h('span', { class: 'switch' + (r.selected ? ' on' : '') })))
      const picked = mcp.selected.length
      return [
        h('div', { class: 'section' }, 'MCP servers'),
        blocking.length ? h('div', { class: 'hint reg-problem', style: 'padding-top:0' }, `Chats with ${e.name} won't start until ${blocking.length === 1 ? `${blocking[0].id} is fixed or turned off` : `${blocking.length} servers are fixed or turned off`}.`) : null,
        h('div', { class: 'card' },
          rows.length ? rows : h('div', { class: 'cardrow' }, h('span', { class: 'grow small' }, 'No MCP servers yet.')),
          mcpBusy === 'check'
            ? h('div', { class: 'cardrow' }, h('span', { class: 'spin' }), h('span', { class: 'grow' }, h('div', {}, 'Checking…'), h('div', { class: 'small' }, 'Up to 15 seconds')))
            : h('button', { class: 'cardrow', disabled: !!mcpBusy || !picked, onclick: checkMcp },
              h('span', { class: 'grow' }, h('div', { class: 'linkbtn' }, 'Check connections'), h('div', { class: 'small' }, picked ? `Connects to ${picked === 1 ? 'the server' : `each of the ${picked}`} it gets. Spends nothing.` : 'Turn a server on first.'))),
          h('button', { class: 'cardrow', onclick: toMcpPage },
            h('span', { class: 'grow' }, h('div', {}, 'Add servers or keys'), h('div', { class: 'small' }, 'On the MCP page, shared with Claude Code and Codex')), svg(ICON.chevR))),
        h('div', { class: 'hint' }, `${AR.mcpTransportsLine(mcp.transports)} These are added to ${e.name}'s own MCP setup; if a name is in both, ${e.name} decides which wins. Tool approvals work as before.`),
      ]
    }

    function capsCard() {
      const rows = AR.capRows(e.capabilities).map((c) => row(
        h('span', { class: `dot${c.state === 'yes' ? ' on' : c.state === 'no' ? ' warn' : ''}` }),
        h('span', { class: 'grow' }, h('div', {}, c.label), c.note ? h('div', { class: 'small' }, c.note) : null),
        h('span', { class: `reg-cap ${c.state}` }, c.word)))
      const found = [
        e.modes?.length ? row(h('span', { class: 'grow' }, h('div', { class: 'small' }, 'Its own modes'), h('div', { class: 'mono reg-list' }, e.modes.join(', ')))) : null,
        e.models?.length ? row(h('span', { class: 'grow' }, h('div', { class: 'small' }, 'Models it reports'), h('div', { class: 'mono reg-list' }, e.models.map((m) => m.id).join(', ')))) : null,
        e.configOptions?.length ? row(h('span', { class: 'grow' }, h('div', { class: 'small' }, 'Its settings (set per mode in Edit › Modes)'), AR.optionLines(e.configOptions).map((l) => h('div', { class: 'mono reg-list' }, l)))) : null,
      ].filter(Boolean)
      return [
        h('div', { class: 'section' }, 'What it can do'),
        h('div', { class: 'card' }, rows),
        h('div', { class: 'hint' }, e.discoveredAt ? `Found by asking the agent ${ago(e.discoveredAt)}. “Not supported” means Limeade works around it, as the note says; it never assumes.` : 'Not asked yet: run the connection test to find out what it supports.'),
        found.length ? [h('div', { class: 'section' }, 'Found on the agent'), h('div', { class: 'card' }, found)] : null,
      ]
    }

    function paint() {
      if (!e) { put(body, error ? h('div', { class: 'hint', style: 'color:var(--danger)' }, error) : h('div', { class: 'working' }, h('span', { class: 'spin' }))); return }
      titleEl.textContent = e.name
      sub.textContent = e.transport === 'adapter' ? 'Added runtime · plugin' : 'Added runtime · ACP'
      pencil.hidden = !e.definition
      put(body,
        e.problems.length ? [h('div', { class: 'section' }, AR.errorsIn(e.problems).length ? 'Needs fixing' : 'Warnings'),
          h('div', { class: 'card reg-problems-card' }, e.problems.map((p) => problemRow(p, true)))] : null,
        h('div', { class: 'section' }, 'Runtime'),
        h('div', { class: 'card' },
          h('button', { class: 'cardrow', onclick: () => setEnabled(!e.enabled) },
            h('span', { class: 'grow' }, h('div', {}, 'On'), h('div', { class: 'small' }, e.enabled ? (e.usable ? 'In the model picker' : "In the picker, but it can't start yet") : 'Listed here only: not in the picker, never started')),
            h('span', { class: 'switch' + (e.enabled ? ' on' : '') }))),
        testCard(),
        mcpCard(),
        capsCard(),
        h('div', { class: 'section' }, 'Definition'),
        h('div', { class: 'card' },
          e.definition ? h('button', { class: 'cardrow', onclick: () => openAgentEditor(e, adapters) },
            h('span', { class: 'grow' }, h('div', { class: 'linkbtn' }, 'Edit'), h('div', { class: 'small mono one' }, e.file || '')), svg(ICON.chevR))
            : row(h('span', { class: 'grow' }, h('div', {}, "The file isn't valid JSON"), h('div', { class: 'small mono one' }, e.file || ''))),
          h('button', { class: 'cardrow', onclick: remove }, h('span', { class: 'grow', style: 'color:var(--danger)' }, 'Remove this agent'))),
        e.definition ? null : h('div', { class: 'hint' }, 'Fix the file by hand, or remove it and add the agent again.'),
      )
    }
    const refresh = async () => {
      try {
        const r = await api('GET', '/registry/agents')
        adapters = r.adapters
        e = r.agents.find((a) => a.id === id) || null
        if (!e) error = 'This runtime was removed.'
      } catch (x) { error = x.message }
      paint()
      if (e && !mcpBusy) { await loadMcp(); paint() }
    }
    watchAgents(page, refresh)
    paint()
    refresh().then(() => { if (autoTest && e?.usable) runTest(false) })
  }, { route: ['registry-agent', id] })
}

/** Add or change an agent: a form for the common fields, or the whole definition as JSON. Checked as you type. */
function openAgentEditor(entry, adapters = [], preset = null) {
  openPage((page) => {
    page.classList.add('full-page', 'settings-page')
    const isNew = !entry
    let def = structuredClone(entry?.definition || preset || { transport: 'acp' })
    let mode = 'form'
    let idTouched = !isNew || !!preset
    let problems = []
    let jsonError = null
    let saving = false
    const saveBtn = h('button', { class: 'linkbtn', style: 'padding:0 10px', onclick: () => save() }, 'Save')
    const body = h('div', { class: 'pagebody flush', style: 'padding-top:0;padding-bottom:28px' })
    page.append(pageBar(isNew ? 'Add a runtime' : `Edit ${entry.name}`, isNew ? 'Speaks ACP, or through a plugin' : entry.file, saveBtn), body)

    const slots = {} // field -> where its problems show
    const general = h('div', { class: 'reg-general' }) // problems that aren't about a form field (or, in JSON, all of them)
    let form = AR.formFrom(def)
    let jsonArea = null

    /** The definition as it stands in the editor, or null when the JSON doesn't parse. */
    function current() {
      if (mode === 'json') {
        try { jsonError = null; return JSON.parse(jsonArea.value) } catch (x) { jsonError = x.message; return null }
      }
      return AR.applyForm(def, form)
    }

    function showProblems() {
      for (const k of Object.keys(slots)) put(slots[k], problems.filter((p) => AR.fieldOf(p.path) === k).map((p) => problemRow(p, false)))
      const rest = mode === 'json' ? problems : problems.filter((p) => !slots[AR.fieldOf(p.path)])
      put(general, jsonError ? problemRow({ level: 'error', message: `Not valid JSON yet: ${jsonError}` }) : null,
        rest.length && !jsonError ? h('div', { class: 'card reg-problems-card' }, rest.map((p) => problemRow(p, true))) : null)
    }

    let timer = null
    let asked = 0
    function check() {
      clearTimeout(timer)
      timer = setTimeout(async () => {
        const d = current()
        if (!d) { problems = []; showProblems(); return }
        const n = ++asked
        try {
          const r = await api('POST', '/registry/agents/validate', { definition: d })
          if (n === asked) { problems = r.problems; showProblems() }
        } catch {}
      }, 350)
      if (mode === 'json') showProblems()
    }

    const field = (key, label, input, hint, tag = 'label') => {
      slots[key] = h('div', { class: 'reg-slot' })
      return h(tag, { class: 'cardrow reg-field' }, h('div', { class: 'small' }, label), input, hint ? h('div', { class: 'small reg-hint' }, hint) : null, slots[key])
    }
    const text = (key, attrs = {}) => h('input', {
      type: 'text', value: form[key], autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...attrs,
      oninput: (ev) => {
        form[key] = ev.target.value
        if (key === 'name' && isNew && !idTouched) { form.id = AR.idFromName(form.name); idInput.value = form.id }
        if (key === 'id') idTouched = true
        check()
      },
    })
    const area = (key, placeholder) => h('textarea', { rows: 3, placeholder, spellcheck: 'false', autocapitalize: 'off',
      oninput: (ev) => { form[key] = ev.target.value; check() } }, form[key])
    let idInput = null

    function paintForm() {
      for (const k of Object.keys(slots)) delete slots[k]
      idInput = text('id', { placeholder: 'gemini', maxlength: 32 })
      const transport = h('div', { class: 'seg2 reg-seg' }, [['acp', 'ACP command'], ['adapter', 'Plugin']].map(([v, label]) =>
        h('button', { type: 'button', class: form.transport === v ? 'on' : '', onclick: () => { form.transport = v; paintForm(); check() } }, label)))
      const plugins = h('datalist', { id: 'reg-plugins' }, adapters.map((p) => h('option', { value: p.name })))
      const modeInputs = AR.APP_MODES.map(([k, label]) => h('div', { class: 'reg-mode' }, h('span', { class: 'small' }, label),
        h('input', { type: 'text', value: form.modes[k], placeholder: 'Mode id', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': `Agent mode for ${label}`,
          list: 'reg-agent-modes', oninput: (ev) => { form.modes[k] = ev.target.value; check() } }),
        h('input', { type: 'text', value: form.modeConfig[k], placeholder: 'Settings: option=value …', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': `Agent settings for ${label}`,
          oninput: (ev) => { form.modeConfig[k] = ev.target.value; check() } })))
      const agentModes = h('datalist', { id: 'reg-agent-modes' }, (entry?.modes || []).map((m) => h('option', { value: m })))
      const offered = AR.optionLines(entry?.configOptions)
      const modesHint = ['The agent\'s own mode id for each of the app\'s modes, and any of its settings (like approval or access) that go with it, as option=value. A mode left empty can\'t run on an agent that has modes, and a setting one mode sets must be set in every mode, so nothing gets more access than you picked.',
        entry?.modes?.length ? ` Its modes: ${entry.modes.join(', ')}.` : '',
        offered.length ? ` Its settings: ${offered.join('; ')}.` : entry && !entry.discoveredAt ? ' Test the connection to see its modes and settings.' : ''].join('')
      put(body,
        segMode(),
        h('div', { class: 'section' }, 'Runtime'),
        h('div', { class: 'card' },
          field('name', 'Name', text('name', { placeholder: 'Gemini CLI', maxlength: 40 }), 'What the model picker shows.'),
          isNew ? field('id', 'Id', idInput, 'Lowercase letters, digits and dashes. It names the file and can\'t change later.')
            : h('div', { class: 'cardrow reg-field' }, h('div', { class: 'small' }, 'Id'), h('div', { class: 'mono' }, form.id))),
        h('div', { class: 'section' }, 'How to start it'),
        transport,
        h('div', { class: 'card', style: 'margin-top:10px' },
          form.transport === 'acp' ? [
            field('command', 'Command', text('command', { placeholder: 'gemini' }), 'The program that speaks ACP on stdio: a name on the PATH, or a full path.'),
            field('args', 'Arguments', text('args', { placeholder: '--acp' }), 'Separated by spaces; quote one that has spaces.'),
          ] : [
            field('adapter', 'Plugin', text('adapter', { placeholder: adapters[0]?.name || 'my-adapter', list: 'reg-plugins' }), adapters.length ? `Its folder name under agent-adapters/. Found: ${adapters.map((p) => p.name).join(', ')}.` : 'Its folder name under agent-adapters/ in Limeade\'s settings folder. None found yet.'),
            plugins,
          ],
          field('cwd', 'Folder', text('cwd', { placeholder: "The chat's folder" }), 'Leave empty to work in each chat\'s folder, or give one folder starting with ~/ or /.')),
        h('div', { class: 'section' }, 'Keys and settings'),
        h('div', { class: 'card' },
          field('env', 'Environment', area('env', 'GEMINI_API_KEY=${GEMINI_API_KEY}'), 'One NAME=value a line. Never a key itself: save the key in Limeade\'s keys (or limeade.env) and write ${NAME} here.')),
        h('div', { class: 'section' }, 'Models and modes'),
        h('div', { class: 'card' },
          field('models', 'Models', area('models', 'gemini-2.5-pro | Gemini 2.5 Pro'), 'One a line: its id, then | and a label if you like. Empty: the agent\'s own default.'),
          field('modes', 'Modes', h('div', { class: 'reg-modes' }, modeInputs, agentModes), modesHint, 'div')),
        general,
        h('div', { class: 'hint' }, 'Other settings (instructions, config, sessionMeta, capabilities, plugin options) are in JSON. They stay as they are when you use the form.'),
      )
      showProblems()
    }

    function paintJson() {
      for (const k of Object.keys(slots)) delete slots[k]
      jsonArea = h('textarea', { class: 'reg-json mono', spellcheck: 'false', autocapitalize: 'off', oninput: check })
      jsonArea.value = JSON.stringify(def, null, 2)
      put(body, segMode(), h('div', { class: 'card', style: 'margin-top:14px' }, jsonArea), general,
        h('div', { class: 'hint' }, 'The whole definition, as saved in its file. `limeade agents help` lists every field.'))
      showProblems()
    }
    function segMode() {
      return h('div', { class: 'seg2 reg-seg', style: 'margin-top:14px' }, [['form', 'Form'], ['json', 'JSON']].map(([v, label]) =>
        h('button', { type: 'button', class: mode === v ? 'on' : '', onclick: () => switchTo(v) }, label)))
    }
    function switchTo(next) {
      if (next === mode) return
      if (next === 'json') {
        def = AR.applyForm(def, form)
        mode = 'json'
        paintJson()
      } else {
        const d = current()
        if (!d || typeof d !== 'object' || Array.isArray(d)) return toast('Fix the JSON first: it doesn\'t parse')
        def = d
        form = AR.formFrom(def)
        mode = 'form'
        paintForm()
      }
      check()
    }

    async function save() {
      if (saving) return
      const d = current()
      if (!d) { showProblems(); return toast('The JSON doesn\'t parse yet') }
      saving = true
      saveBtn.disabled = true
      try {
        const saved = isNew
          ? await api('POST', '/registry/agents', { definition: d })
          : await api('PUT', `/registry/agents/${encodeURIComponent(entry.id)}`, { definition: d })
        toast('Saved')
        onAgentsEvent()
        if (isNew) {
          // Replace this editor with the new agent's page, which runs the connection test straight away.
          addEventListener('popstate', () => setTimeout(() => openRegistryAgent(saved.id, { autoTest: true })), { once: true })
        }
        closePage()
      } catch (x) {
        if (x.problems) { problems = x.problems; showProblems() }
        toast(x.problems ? 'Not saved: fix what\'s marked in red' : x.message)
      }
      saving = false
      saveBtn.disabled = false
    }

    paintForm()
    if (!isNew) check()
  })
}

// ---------- tabs and top bar ----------

function setTab(tab) {
  wentElsewhere()
  if (tab === 'toolbox') tab = 'skill' // old links to the single Toolbox page
  if (tab === 'workers') tab = 'assistant' // old links to the Workers page: its workers open from the top bar now
  if (!['assistant', 'chat', 'playground', 'monitors', ...Object.keys(KIND)].includes(tab)) tab = 'assistant'
  if (wide.matches && tab !== S.tab) closeAllPages()
  // Leaving the Assistant while it was on screen: whatever arrived there has been seen.
  if (S.tab === 'assistant' && tab !== 'assistant' && document.visibilityState === 'visible') markSeen()
  S.tab = tab
  const isTool = tab in KIND // MCP, Skills and Agents share one view, showing one kind each
  if (isTool) S.toolKind = tab
  for (const b of document.querySelectorAll('#drawer [data-tab]')) b.classList.toggle('on', b.dataset.tab === tab)
  if (tab === 'chat' || tab === 'playground') sideOpenOnChat = false // Chat and Playground have their own columns: fold the sidebar
  document.body.classList.toggle('on-playground', tab === 'playground') // its panels have their own headers
  paintSide()
  $('#title').textContent = isTool ? KIND[tab][1] : { assistant: 'Assistant', chat: 'Chat', playground: 'Playground', monitors: 'Monitors' }[tab]
  for (const v of ['assistant', 'chat', 'playground', 'monitors']) $(`#view-${v}`).hidden = v !== tab
  $('#view-toolbox').hidden = !isTool
  const actions = $('#top-actions')
  actions.replaceChildren()
  // Running workers: on every page but Playground (its own tests).
  if (tab !== 'playground') { actions.append(workersButton()); paintRunning() }
  if (isTool) actions.append(h('button', { class: 'hbtn accent', 'aria-label': 'New', onclick: () => openTool(null, S.toolKind) }, svg(ICON.plus)))
  if (tab === 'chat') actions.append(h('button', { class: 'hbtn accent', 'aria-label': 'New chat', onclick: newChat }, svg(ICON.plus)))
  if (tab === 'playground') actions.append(h('button', { class: 'hbtn accent', 'aria-label': 'New test', onclick: () => window.newPlaygroundTest?.() }, svg(ICON.plus)))
  if (tab === 'assistant') actions.append(h('button', { class: 'bell', 'aria-label': 'Needs you', onclick: openBell }, svg(ICON.bell), h('b', { class: 'badge', id: 'bell-count', hidden: true })))
  if (tab === 'assistant') {
    markSeen()
    // Back to the Assistant: its latest page again, not every earlier one he opened last time.
    if (S.assistant.shown > THREAD_PAGE) { S.assistant.shown = THREAD_PAGE; paintThread() }
    S.assistant.end.toEnd()
  }
  if (tab === 'monitors') loadMonitors()
  if (tab === 'playground') openPlayground()
  if (tab === 'chat') { paintChats(); loadChats(); if (!S.places) loadPlaces().then(paintChats) }
  if (isTool) { if (S.tools) paintToolbox(); else loadTools() }
  paintBadges()
  syncRoute()
}

// ---------- the bell: things that need the user ----------

async function loadInbox() {
  try { setInbox((await api('GET', '/inbox')).items) } catch {}
}

let bellSheet = null
function openBell() {
  bellSheet = sheet('Needs you', null, h('div', { id: 'bell-list' }))
  paintBellSheet()
}

const KIND_WORD = { approval: 'Approval', question: 'Question', look: 'Take a look', 'sign-in': 'Sign in', monitor: 'Monitor' }

function paintBellSheet() {
  const list = document.getElementById('bell-list')
  if (!list) return
  put(list, S.inbox.length ? [...S.inbox].reverse().map(bellRow) : h('div', { class: 'note', style: 'padding:6px 20px 16px' }, 'Nothing needs you right now.'))
}

function bellRow(item) {
  const row = h('div', { class: 'bell-row' },
    h('button', { class: 'bell-main', onclick: () => { bellSheet?.close(); openItem(item) } },
      h('div', { class: 'bell-kind' }, `${KIND_WORD[item.kind]} · ${ago(item.at)}`),
      h('div', { class: 'bell-title' }, item.title),
      item.body && item.body !== item.title ? h('div', { class: 'bell-body' }, item.body) : null),
    item.kind === 'approval' ? null : h('button', { class: 'bell-x', 'aria-label': 'Dismiss', onclick: () => dismissItem(item) }, svg(ICON.close)))
  // Swipe sideways to dismiss (not approvals: those need an answer).
  if (item.kind !== 'approval') {
    let x0 = null
    let dx = 0
    row.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; dx = 0 }, { passive: true })
    row.addEventListener('touchmove', (e) => { if (x0 == null) return; dx = e.touches[0].clientX - x0; row.style.transform = `translateX(${dx}px)`; row.style.opacity = String(1 - Math.min(Math.abs(dx) / 240, .7)) }, { passive: true })
    row.addEventListener('touchend', () => { if (Math.abs(dx) > 90) dismissItem(item); else { row.style.transform = ''; row.style.opacity = '' } x0 = null })
  }
  return row
}

async function dismissItem(item) {
  closeNotifications(item)
  S.inbox = S.inbox.filter((i) => i.id !== item.id)
  paintBellSheet()
  paintBadges()
  try { await api('DELETE', `/inbox/${item.id}`) } catch (e) { toast(e.message); loadInbox() }
}

/**
 * Recent and on screen: scroll to it and light it up briefly. Old (or no longer loaded): the assistant
 * asks it again at the bottom with context, so the user can answer right there.
 */
async function openItem(item) {
  // Claude's sign-in: its page, where one tap starts the sign-in. The item goes when the sign-in works again.
  if (item.kind === 'sign-in') { closeNotifications(item); bellSheet?.close(); return openAgentSetup('claude') }
  // A monitor run: its conversation on the Monitors page. Seen once opened.
  if (item.kind === 'monitor') { bellSheet?.close(); dismissItem(item); return openMonitorRun(item.monitorId, item.runId) }
  // A failing Insights check: the job's Checks tab. Seen once opened.
  if (item.kind === 'check') { bellSheet?.close(); dismissItem(item); return window.insightsTraces?.openTrace(item.traceId, null, null, 'checks') }
  setTab('assistant')
  closeNotifications(item)
  if (item.messageId) revealMessage(S.assistant, item.messageId)
  const box = $('#thread')
  const selector = item.kind === 'approval' ? `[data-approval="${item.approvalId}"]` : `[data-id="${item.messageId}"]`
  const el = box.querySelector(selector)
  const recent = Date.now() - new Date(item.at).getTime() < 12 * 3600 * 1000
  if (el && (recent || item.kind === 'approval')) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el.classList.remove('flash')
    void el.offsetWidth
    el.classList.add('flash')
    // Seen: out of the bell. An approval stays until it's answered Yes or No.
    if (item.kind !== 'approval') dismissItem(item)
    return
  }
  if (item.kind === 'approval') return toast('That approval has expired')
  // Not tied to a message (e.g. a test): seeing it is enough.
  if (!item.messageId) { dismissItem(item); return toast(item.body || item.title) }
  // Old or not in the thread any more: the assistant asks it again (the hub takes it out of the bell).
  S.inbox = S.inbox.filter((i) => i.id !== item.id)
  paintBadges()
  paintBellSheet()
  try {
    await api('POST', `/inbox/${item.id}/reask`)
    toast('Asking it again…')
  } catch (e) { toast(e.message); loadInbox() }
}

/** Takes the item off the phone's one Limeade notification too (keys: inbox-<id>, approval-<approvalId>). */
function closeNotifications(item) {
  clearNotice({ keys: [`inbox-${item.id}`, item.approvalId ? `approval-${item.approvalId}` : null].filter(Boolean) })
}

/** Asks the service worker (it owns the notification) to drop some items, or all of them. */
async function clearNotice(what) {
  if (!('serviceWorker' in navigator)) return
  try {
    const reg = await navigator.serviceWorker.ready
    reg.active?.postMessage({ type: 'clear-notice', ...what })
  } catch {}
}

/** The bell changed on the hub: anything that left it (answered, dismissed elsewhere) leaves the phone too. */
function setInbox(items) {
  const now = new Set(items.map((i) => i.id))
  for (const old of S.inbox) if (!now.has(old.id)) closeNotifications(old)
  // The bell just emptied: nothing on the phone needs him either.
  if (S.inbox.length && !items.length) clearNotice({ all: true })
  S.inbox = items
  paintBadges()
  paintBellSheet()
  markSeenOnScreen()
}

/** The user is looking at the chat right now (visible, Assistant page, nothing pushed over it). */
function lookingAtChat() {
  return onScreen.assistantInFront({
    visible: document.visibilityState === 'visible', tab: S.tab, wide: wide.matches, drawerOpen: !$('#drawer-root').hidden,
    pages: pageStack.map((p) => ({ full: p.classList.contains('full-page') })),
  })
}

/** The chat in front of the user right now: 'assistant', a Chat page chat (its page on top), or null. */
function chatInFront() {
  if (lookingAtChat()) return 'assistant'
  const V = openChatView()
  const onTop = V && pageStack[pageStack.length - 1]?.contains(V.box)
  return onTop && document.visibilityState === 'visible' && ($('#drawer-root').hidden || wide.matches) ? V.id : null
}

/**
 * Tells the hub while this device shows the chat (every 20 s; it forgets after 45 s), so it doesn't buzz
 * this phone for Assistant replies, questions or approvals. Says so at once when he leaves or hides it.
 */
let watchSent = { on: false, at: 0 }
async function syncWatching() {
  const chatId = document.querySelector('#sheet-root > *') ? null : chatInFront()
  // On a computer the window must also have focus: Limeade left open behind other apps doesn't count.
  const on = !!chatId && document.hasFocus()
  if (on === watchSent.on && chatId === watchSent.chatId && (!on || Date.now() - watchSent.at < 20000)) return
  // Just came to the Assistant: the replies on the phone's notification are on screen now (bell items stay).
  if (chatId === 'assistant' && watchSent.chatId !== 'assistant') clearNotice({ replies: true })
  watchSent = { on, chatId, at: Date.now() }
  try {
    if (!('serviceWorker' in navigator)) return
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription()
    if (!sub) return
    await fetch('/push/watching', {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint, watching: on, ...(chatId ? { chatId } : {}) }),
    })
  } catch { watchSent.at = 0 } // try again on the next tick
}
setInterval(syncWatching, 2000)
addEventListener('pagehide', syncWatching)
addEventListener('focus', syncWatching)
addEventListener('blur', syncWatching)

/** A question or "take a look" whose message is on screen while he's looking: already seen. */
function markSeenOnScreen() {
  if (!lookingAtChat()) return
  const box = $('#thread')
  const view = box.getBoundingClientRect()
  for (const item of S.inbox) {
    if (item.kind === 'approval' || !item.messageId) continue
    const el = box.querySelector(`[data-id="${item.messageId}"]`)
    if (!el) continue
    const r = el.getBoundingClientRect()
    if (r.bottom > view.top && r.top < view.bottom) dismissItem(item)
  }
}

// A tap on a notification while Limeade is already open: the service worker hands us the item.
navigator.serviceWorker?.addEventListener('message', (e) => {
  // The service worker asks before showing a phone notification: is the chat in front of him?
  // Same as syncWatching: a window behind other apps doesn't count.
  if (e.data?.type === 'looking-at-chat?') { e.ports[0]?.postMessage(chatInFront() === (e.data.chatId || 'assistant') && !document.querySelector('#sheet-root > *') && document.hasFocus()); return }
  // A tap on a chat's reply notification: open that chat.
  if (e.data?.type === 'open-chat') { openChatLink(e.data.chatId); return }
  // A push that arrived while the chat was in front of him: no phone notification; the thread already has it.
  if (e.data?.type === 'push-inline') { loadInbox(); return }
  // A tap on the notification that stood for several items: show them all.
  if (e.data?.type === 'open-bell') { setTab('assistant'); loadInbox().then(openBell); return }
  if (e.data?.type !== 'open-item') return
  const item = S.inbox.find((i) => i.id === e.data.itemId)
  if (item) openItem(item)
  else loadInbox().then(() => { const again = S.inbox.find((i) => i.id === e.data.itemId); again ? openItem(again) : toast('That one is already done') })
})

// ---------- the left drawer (Claude-app style) ----------

const drawerRoot = $('#drawer-root')
const drawer = $('#drawer')
function openDrawer() {
  drawerRoot.hidden = false
  drawer.style.transform = ''
  $('#menu').setAttribute('aria-expanded', 'true')
  wentElsewhere()
  history.pushState({ drawer: true }, '')
}
/** Closes it; `then` runs after the history step so a following page push isn't undone. */
function closeDrawer(then) {
  if (drawerRoot.hidden) return then?.()
  drawerRoot.hidden = true
  $('#menu').setAttribute('aria-expanded', 'false')
  if (history.state?.drawer) {
    drawerClosing = true
    if (then) window.addEventListener('popstate', () => setTimeout(then), { once: true })
    history.back()
  } else then?.()
}
$('#menu').addEventListener('click', openDrawer)
$('#drawer-scrim').addEventListener('click', () => closeDrawer())
for (const b of document.querySelectorAll('#drawer [data-tab]')) b.addEventListener('click', () => {
  if (wide.matches && $('#pages > .page.full-page')) closeAllPages() // leaving Settings, a worker or an item, even for the same tab
  setTab(b.dataset.tab)
  closeDrawer()
})
/** Wide: a sidebar page (Settings, Local models) replaces whatever page is open, so only it is lit. */
function openFromSide(open) {
  if (!wide.matches || !pageStack.length) return closeDrawer(open)
  addEventListener('popstate', () => setTimeout(open), { once: true })
  closeAllPages()
}
$('#drawer-settings').addEventListener('click', () => openFromSide(openSettings))
$('#drawer-models').addEventListener('click', () => { if (!$('#pages > .page.models-page')) openFromSide(openLocalModels) })
$('#drawer-insights').addEventListener('click', () => { if (typeof openInsights === 'function' && !$('#pages > .page.insights-page')) openFromSide(() => openInsights()) })
paintDebug()
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !drawerRoot.hidden) closeDrawer() })

// Wide windows: the sidebar folds to an icon rail. The choice is kept on this device; the Chat page
// always opens folded (the toggle still unfolds it there, just for that visit).
let sideOpenOnChat = false
const sideFolded = () => (S.tab === 'chat' || S.tab === 'playground' ? !sideOpenOnChat : localStorage.getItem('sidebar') === 'slim')
function paintSide() {
  const slim = sideFolded()
  document.body.classList.toggle('side-slim', slim)
  const t = $('#side-toggle')
  const label = `${slim ? 'Expand' : 'Collapse'} sidebar (${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'}B)`
  t.setAttribute('aria-expanded', String(!slim))
  t.setAttribute('aria-label', label.replace(/ \(.*/, ''))
  t.title = label
}
function toggleSide() {
  if (S.tab === 'chat' || S.tab === 'playground') sideOpenOnChat = !sideOpenOnChat
  else localStorage.setItem('sidebar', sideFolded() ? 'full' : 'slim')
  paintSide()
  paintListWidth()
}
$('#side-toggle').addEventListener('click', toggleSide)
document.addEventListener('keydown', (e) => {
  if (wide.matches && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleSide() }
})
// Wide windows, a chat open: the list beside it is as wide as the user last dragged it on this device.
// The handle on the chat's left edge drags it, arrow keys step it, a double-click puts it back.
const sideWidth = () => parseFloat(getComputedStyle(document.body).getPropertyValue('--side')) || 0 // the target, not mid-fold
let listWant = listWidth.parse(localStorage.getItem('chatListWidth'))
function paintListWidth() {
  const w = listWidth.fit(listWant, innerWidth, sideWidth())
  document.body.style.setProperty('--list', `${w}px`)
  for (const r of document.querySelectorAll('.list-resizer')) {
    r.setAttribute('aria-valuenow', String(w))
    r.setAttribute('aria-valuemax', String(listWidth.maxFor(innerWidth, sideWidth())))
  }
}
function setListWidth(want, keep = true) {
  listWant = listWidth.fit(want, innerWidth, sideWidth())
  if (keep) localStorage.setItem('chatListWidth', String(listWant))
  paintListWidth()
}
function listResizer() {
  const r = h('div', { class: 'list-resizer', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': 'Resize chat list', 'aria-valuemin': String(listWidth.MIN), title: 'Drag to resize, double-click to reset' })
  r.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    r.setPointerCapture(e.pointerId)
    document.body.classList.add('list-resizing')
    const move = (ev) => setListWidth(ev.clientX - sideWidth(), false)
    const end = () => {
      r.removeEventListener('pointermove', move)
      document.body.classList.remove('list-resizing')
      setListWidth(listWant)
    }
    r.addEventListener('pointermove', move)
    r.addEventListener('pointerup', end, { once: true })
    r.addEventListener('pointercancel', end, { once: true })
  })
  r.addEventListener('dblclick', () => { localStorage.removeItem('chatListWidth'); listWant = listWidth.DEFAULT; paintListWidth() })
  r.addEventListener('keydown', (e) => {
    const want = listWidth.afterKey(listWant, e.key, e.shiftKey)
    if (want === null) return
    e.preventDefault()
    setListWidth(want)
  })
  queueMicrotask(paintListWidth)
  return r
}
addEventListener('resize', paintListWidth)
// Folded, each icon says what it is.
for (const b of document.querySelectorAll('#drawer [data-tab], #drawer-settings, #drawer-models, #drawer-insights')) b.title = b.querySelector('span').textContent
// Swipe left to close: the drawer follows the finger, then snaps shut or back.
let swipe = null
drawer.addEventListener('touchstart', (e) => { swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0 } }, { passive: true })
drawer.addEventListener('touchmove', (e) => {
  if (!swipe) return
  swipe.dx = Math.min(0, e.touches[0].clientX - swipe.x)
  if (Math.abs(e.touches[0].clientY - swipe.y) > Math.abs(swipe.dx) && !swipe.moving) return
  swipe.moving = true
  drawer.style.transition = 'none'
  drawer.style.transform = `translateX(${swipe.dx}px)`
}, { passive: true })
drawer.addEventListener('touchend', () => {
  if (!swipe) return
  drawer.style.transition = ''
  if (swipe.dx < -60) closeDrawer()
  drawer.style.transform = ''
  swipe = null
})

// ---------- coming back to the page a reload left (route.js keeps it in the URL) ----------

/** What the hub has there, or null when it's gone. No answer, or an error that may pass, throws: ask again later. */
const found = (p) => p.then((x) => x || null, (e) => { if (isGone(e)) return null; throw e })
const isGone = (e) => !(e instanceof HubError) || (e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status))
/**
 * Each page kind: what opens that page again, or null when what it showed is gone (a deleted worker).
 * `first`: it's the first page over the list, so on a wide window it opens as the list's panel.
 */
const REOPEN = {
  async worker([id]) { const w = await found(api('GET', `/workers/${encodeURIComponent(id)}`)); return w && (() => openWorker(w)) },
  async 'worker-reports'([id]) { const w = await found(api('GET', `/workers/${encodeURIComponent(id)}`)); return w && (() => openWorkerReports(w)) },
  async proof([id, at]) {
    const w = await found(api('GET', `/workers/${encodeURIComponent(id)}`))
    const l = w?.lines.find((x) => x.at === at && x.proof)
    return l && (() => openProof(w, l))
  },
  async chat([id], first) {
    // An older link ("worker:w1/chat:c9"): the worker already opened as this chat.
    if (pageStack.at(-1)?.route?.[0] === 'worker' && openChatView()?.id === id) return () => {}
    const c = await found(api('GET', `/chats/${encodeURIComponent(id)}`)); return c && (() => openChat(id, first && S.tab === 'chat')) },
  async monitor([id], first) { const m = await found(api('GET', `/monitors/${encodeURIComponent(id)}`)); return m && (() => openMonitor(m, first && S.tab === 'monitors')) },
  async 'monitor-details'([id]) { const m = await found(api('GET', `/monitors/${encodeURIComponent(id)}`)); return m && (() => openMonitorDetails(m)) },
  async run([id, runId]) {
    const m = await found(api('GET', `/monitors/${encodeURIComponent(id)}`))
    return m && (await found(api('GET', `/monitors/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`))) && (() => openRun(m, { id: runId }))
  },
  async tool([kind, id], first) {
    if (!(kind in KIND)) return null
    await toolsLoaded()
    const item = S.tools[kind]?.find((i) => i.id === id)
    return item && (() => openTool({ ...item, kind }, kind, first && S.tab === kind))
  },
  'router-role': async (_, first) => {
    await toolsLoaded()
    S.routerRole ||= await found(api('GET', '/router-role'))
    return S.routerRole && (() => openRouterRole(first && S.tab === 'agent'))
  },
  settings: () => openSettings,
  models: () => openLocalModels,
  mirror: () => openMirror,
  'agent-setup': ([id]) => id in AGENT_NAMES && (() => openAgentSetup(id)),
  'registry-agent': ([id]) => !!id && (() => openRegistryAgent(id)),
  insights: ([tab]) => () => openInsights(tab),
  // Not looked up first: the page itself says when there's no trace yet, or offers a retry.
  trace: ([id, tab, focus]) => !!id && (() => window.insightsTraces.openTrace(id, null, focus || null, tab || 'timeline')),
  check: ([id]) => !!id && (() => window.insightsChecks.openCheck(id)),
  'check-settings': () => () => window.insightsChecks.openSettings(),
  async experiment([id]) { return (await found(api('GET', `/insights/experiments/${encodeURIComponent(id)}`))) && (() => window.insightsExperiments.openExperiment(id)) },
}
/** loadTools() keeps its error for the page to show; here it counts as "ask again". */
async function toolsLoaded() {
  if (!S.tools) await loadTools()
  if (!S.tools) throw new HubError(0, S.toolsError)
}
const ASK_AGAIN_MS = [1000, 2000, 4000, 8000, 15000]
/**
 * Puts these pages of `r` back in order, with its Playground test under them, asking again while the hub
 * doesn't answer. False as soon as one is gone. Stops when he goes somewhere else; if the hub never answers,
 * the URL keeps the page for the next reload.
 */
async function comeBack(run, r, pages) {
  const steps = pages.map(([kind, ...args]) => () => REOPEN[kind]?.(args, !pageStack.length))
  const testId = r.tab === 'playground' && r.tabArgs[0]
  if (testId && testId !== onScreenRoute().tabArgs[0]) steps.unshift(() => found(window.reopenPlaygroundTest(testId, !run.start)))
  for (const find of steps) {
    let open = null
    for (let tries = 0; ; tries++) {
      try { open = await find(); break } catch (e) {
        if (isGone(e)) break
        if (tries === ASK_AGAIN_MS.length) return true
      }
      if (comingBack === run) await new Promise((again) => setTimeout(again, ASK_AGAIN_MS[tries]))
      if (comingBack !== run) return true
    }
    if (comingBack !== run) return true
    if (!open) return false
    puttingBack = run
    try { open() } catch (e) { console.error(e); return false } finally { puttingBack = null }
  }
  comingBack = null
  syncRoute()
  return true
}
/** The page a reload came back to, with what was open over it; the Assistant, quietly, if any of it is gone. */
async function restoreRoute(run, r) {
  // A drawer or sheet that was open isn't any more. Back before it's done, then Forward, starts it over.
  history.replaceState({ coming: true }, '')
  // Old links: the Toolbox page is Skills now; the Workers page is gone, its workers open over the Assistant.
  const ok = S.tab === r.tab || (r.tab === 'toolbox' && S.tab === 'skill') || (r.tab === 'workers' && S.tab === 'assistant')
  if (ok && await comeBack(run, r, r.pages)) return
  comingBack = null
  for (const p of pageStack.splice(0)) p.remove()
  panelClosed()
  setTab('assistant')
}
/**
 * Forward onto an entry whose page isn't open: back to what its URL says, the sidebar page under it included.
 * `start`: that entry is where a start-up was still bringing pages back, so they have no entries of their own.
 */
async function goForward(r, start = false) {
  r ||= { tab: 'assistant', tabArgs: [], pages: [] }
  const run = comingBack = { hash: route.format(r), start }
  let pages = route.over(onScreenRoute(), r)
  if (!pages) {
    for (const p of pageStack.splice(0)) p.remove()
    panelClosed()
    puttingBack = run
    try { if (S.tab !== r.tab) setTab(r.tab) } finally { puttingBack = null }
    pages = r.pages
  }
  if (await comeBack(run, r, pages)) return
  comingBack = null
  syncRoute()
}
// Typing counts as going on with something: no page comes back over it.
document.addEventListener('input', wentElsewhere)

// Opened from a notification (sw.js navigates to /?open=assistant), from a reload, or fresh.
const startItem = new URLSearchParams(location.search).get('item')
const startBell = new URLSearchParams(location.search).has('bell')
const startChat = new URLSearchParams(location.search).get('chat')
const startRoute = route.startFrom({
  search: location.search,
  hash: location.hash,
  standalone: matchMedia('(display-mode: standalone)').matches,
  saved: (() => { try { return localStorage.getItem('limeade.route') } catch { return '' } })(),
})
if (startRoute) comingBack = puttingBack = { hash: route.format(startRoute), start: true }
setTab(startRoute?.tab || new URLSearchParams(location.search).get('tab') || 'assistant')
puttingBack = null
if (startRoute) restoreRoute(comingBack, startRoute)
if (startChat) { history.replaceState(null, '', '/'); openChatLink(startChat) }
loadAssistant().then(() => loadInbox()).then(() => {
  if (startBell) { history.replaceState(null, '', '/'); return openBell() }
  if (!startItem) return
  history.replaceState(null, '', '/')
  const item = S.inbox.find((i) => i.id === startItem)
  if (item) openItem(item)
  else toast('That one is already done')
})
loadWorkers()
// Friendly model names arrive with the list: repaint what shows them.
loadModels()
loadRoles()
connect()
