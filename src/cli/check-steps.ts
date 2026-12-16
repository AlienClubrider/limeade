// `limeade check`'s rules, with no browser: its options, its steps, which requests it lets through and which
// of a checkout's files it serves. The browser side is src/cli/check.ts.

import { extname, join, resolve, sep } from 'node:path'

export class UsageError extends Error {}

/** The pages `open` knows (the map of how to reach each is in check.ts). */
export const PAGES = [
  'assistant', 'workers', 'worker', 'worker-chat', 'monitors', 'monitor', 'playground', 'test',
  'insights', 'traces', 'experiments', 'trace', 'trace-timeline', 'trace-checks', 'trace-details',
  'settings', 'models', 'mcp', 'skills', 'agents',
] as const
export type PageName = (typeof PAGES)[number]

export type Step =
  | { op: 'open'; page: PageName; text?: string }
  | { op: 'tap'; text?: string; css?: string }
  | { op: 'reload' | 'back' | 'forward' }
  | { op: 'goto'; to: string }
  | { op: 'expect'; text?: string; url?: string; not?: boolean }
  | { op: 'playing' }
  | { op: 'shot'; name: string }
  | { op: 'wait'; ms: number }

export interface Options {
  hub: string
  public?: string
  phone: boolean
  themes: ('light' | 'dark')[]
  debug: boolean
  out?: string
  timeout: number
  steps: Step[]
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2')

/** One step as written: `open worker "Refresh keeps"`, `tap Checks`, `expect url #/monitors`, `shot workers`. */
export function parseStep(line: string): Step {
  const s = line.trim()
  const m = /^(\S+)\s*(.*)$/.exec(s)
  if (!m) throw new UsageError('an empty step')
  const op = m[1]!.toLowerCase()
  const rest = m[2]!.trim()
  switch (op) {
    case 'open': {
      const [page, ...more] = rest.split(/\s+/)
      const p = (page === 'overview' || page === 'boards' ? 'insights' : page === 'playground-test' ? 'test' : page) as PageName
      if (!PAGES.includes(p)) throw new UsageError(`open: no page "${page ?? ''}" (pages: ${PAGES.join(', ')})`)
      const text = unquote(more.join(' '))
      return text ? { op, page: p, text } : { op, page: p }
    }
    case 'tap':
      if (!rest) throw new UsageError('tap needs the text to tap (or css=<selector>)')
      return rest.startsWith('css=') ? { op, css: rest.slice(4) } : { op, text: unquote(rest) }
    case 'reload':
    case 'back':
    case 'forward':
      if (rest) throw new UsageError(`${op} takes nothing after it`)
      return { op }
    case 'goto':
      if (!rest) throw new UsageError('goto needs a hash (#/monitors) or a path (/?tab=monitors)')
      return { op, to: rest }
    case 'expect': {
      if (rest === 'playing') return { op: 'playing' }
      const not = /^not\s/.test(rest)
      const what = not ? rest.slice(4).trim() : rest
      if (/^url\s/.test(what)) return { op, url: unquote(what.slice(4)), ...(not ? { not } : {}) }
      if (!what) throw new UsageError('expect needs text, or url <part of the URL>')
      return { op, text: unquote(what), ...(not ? { not } : {}) }
    }
    case 'shot': {
      const name = unquote(rest).replace(/\.png$/, '')
      if (!/^[\w.-]+$/.test(name)) throw new UsageError('shot needs a file name (letters, digits, - _ .)')
      return { op, name }
    }
    case 'wait': {
      const ms = Number(rest)
      if (!(ms > 0 && ms <= 30000)) throw new UsageError('wait needs milliseconds (1-30000)')
      return { op, ms }
    }
    default:
      throw new UsageError(`no step "${op}" (steps: open, tap, reload, back, forward, goto, expect, shot, wait)`)
  }
}

/** The command line: options, then steps (each argument one step), plus any from --steps (a JSON list of them). */
export function parseOptions(args: string[], env: Record<string, string | undefined>, readFile: (f: string) => string): Options {
  const o: Options = { hub: env.LIMEADE_HUB || 'http://127.0.0.1:8797', phone: true, themes: [], debug: true, timeout: 5000, steps: [] }
  const lines: string[] = []
  const value = (i: number, a: string) => {
    if (i + 1 >= args.length) throw new UsageError(`${a} needs a value`)
    return args[i + 1]!
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) { lines.push(a); continue }
    switch (a) {
      case '--phone': o.phone = true; break
      case '--desktop': o.phone = false; break
      case '--light': if (!o.themes.includes('light')) o.themes.push('light'); break
      case '--dark': if (!o.themes.includes('dark')) o.themes.push('dark'); break
      case '--no-debug': o.debug = false; break
      case '--hub': o.hub = value(i, a).replace(/\/+$/, ''); i++; break
      case '--public': o.public = resolve(value(i, a)); i++; break
      case '--out': o.out = resolve(value(i, a)); i++; break
      case '--timeout': {
        o.timeout = Number(value(i, a)); i++
        if (!(o.timeout > 0)) throw new UsageError('--timeout needs milliseconds')
        break
      }
      case '--steps': {
        const f = value(i, a); i++
        let list: unknown
        try { list = JSON.parse(readFile(f)) } catch (err) { throw new UsageError(`can't read ${f} as a JSON list of steps: ${(err as Error).message}`) }
        if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) throw new UsageError(`${f} must be a JSON list of step strings`)
        lines.push(...list)
        break
      }
      default:
        throw new UsageError(`unknown option ${a}`)
    }
  }
  if (!o.themes.length) o.themes.push('dark')
  o.steps = lines.map(parseStep)
  if (!o.steps.length) throw new UsageError('no steps given')
  return o
}

/** A step as one short line for the report. */
export function stepText(s: Step): string {
  switch (s.op) {
    case 'open': return `open ${s.page}${s.text ? ` "${s.text}"` : ''}`
    case 'tap': return s.css ? `tap css=${s.css}` : `tap "${s.text}"`
    case 'goto': return `goto ${s.to}`
    case 'expect': return `expect ${s.not ? 'not ' : ''}${s.url !== undefined ? `url ${s.url}` : `"${s.text}"`}`
    case 'shot': return `shot ${s.name}`
    case 'wait': return `wait ${s.ms}`
    case 'playing': return 'expect playing'
    default: return s.op
  }
}

/**
 * Whether a request to the hub may go through: reads only, so a check never changes anything. Three POSTs
 * may: a query over traces (it only reads), a reply's text to read aloud (the hub only makes its audio), and
 * opening a monitor's thread, which hands back the thread's id.
 * The first time, the hub makes that thread from the runs it keeps (it makes it after the next run anyway);
 * it sends nothing and starts nothing. A stub couldn't do: the page then reads the thread by that id.
 */
export function allowRequest(method: string, pathname: string): boolean {
  if (method === 'GET' || method === 'HEAD') return true
  if (method !== 'POST') return false
  return pathname === '/insights/query' || pathname === '/speech' || /^\/monitors\/[^/]+\/thread$/.test(pathname)
}

const SERVED = new Set(['.js', '.css', '.html', '.png', '.svg', '.ico', '.woff2', '.ttf', '.webmanifest', '.json'])

/** The checkout's file for a request path, when it serves one (inside its folder, a web file type), else null. */
export function publicFile(dir: string, pathname: string): string | null {
  const rel = pathname === '/' ? '/index.html' : pathname
  if (!SERVED.has(extname(rel))) return null
  let decoded: string
  try { decoded = decodeURIComponent(rel) } catch { return null }
  const f = resolve(join(dir, decoded))
  return f.startsWith(resolve(dir) + sep) ? f : null
}

export const MIME: Record<string, string> = {
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
}
