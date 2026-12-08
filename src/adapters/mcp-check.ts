// Whether an MCP server answers (issue #23's "check connections"): a stdio server is started and sent MCP's
// initialize; an HTTP server gets initialize as a POST; an SSE server a GET that should open an event stream.
// The server is stopped or the request closed straight after. Keys are already filled in by the caller.

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { AcpMcpServer } from '../domain/agent-mcp.ts'

const INITIALIZE = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'limeade-check', version: '1' } },
}

const refused = (status: number) => `the server refused the key (HTTP ${status}): check its key on the MCP page`

export async function checkMcpServer(s: AcpMcpServer, o: { timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv } = {}): Promise<{ ok: boolean; detail: string }> {
  const ms = o.timeoutMs ?? 10_000
  if ('url' in s) {
    const headers: Record<string, string> = Object.fromEntries(s.headers.map((h) => [h.name, h.value]))
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    const host = (() => {
      try {
        return new URL(s.url).host
      } catch {
        return s.url
      }
    })()
    try {
      const r = s.type === 'sse'
        ? await fetch(s.url, { headers: { Accept: 'text/event-stream', ...headers }, signal: ac.signal })
        : await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(INITIALIZE), signal: ac.signal })
      if (r.status === 401 || r.status === 403) return { ok: false, detail: refused(r.status) }
      if (!r.ok) return { ok: false, detail: `${host} answered HTTP ${r.status}` }
      const type = r.headers.get('content-type') ?? ''
      if (s.type === 'sse') return type.includes('text/event-stream') ? { ok: true, detail: `${host} opened an event stream` } : { ok: false, detail: `${host} didn't open an event stream (${type || 'no content type'}): is it an HTTP server rather than SSE?` }
      const body = await r.text()
      return /"result"/.test(body) ? { ok: true, detail: `${host} answered MCP's initialize${serverName(body)}` } : { ok: false, detail: `${host} answered, but not as an MCP server` }
    } catch (err) {
      return { ok: false, detail: ac.signal.aborted ? `${host} didn't answer in ${Math.round(ms / 1000)} s` : `couldn't reach ${host}: ${(err as Error & { cause?: Error }).cause?.message ?? (err as Error).message}` }
    } finally {
      clearTimeout(timer)
      ac.abort()
    }
  }
  return new Promise((resolve) => {
    const env = { ...(o.baseEnv ?? process.env), ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }
    const child = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let stderr = ''
    let done = false
    const finish = (r: { ok: boolean; detail: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch {}
      resolve(r)
    }
    const timer = setTimeout(() => finish({ ok: false, detail: `it started but didn't answer MCP's initialize in ${Math.round(ms / 1000)} s${lastLine(stderr)}` }), ms)
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)))
    child.stdin.on('error', () => {})
    child.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, detail: e.code === 'ENOENT' ? `${s.command} isn't installed (or isn't on Limeade's PATH)` : `couldn't start it: ${e.message}` }))
    child.on('exit', (code, signal) => finish({ ok: false, detail: `it stopped (${code ?? signal}) before answering${lastLine(stderr)}` }))
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg?.id !== 1) return
      if (msg.error) finish({ ok: false, detail: `it refused MCP's initialize: ${String(msg.error.message ?? 'error')}` })
      else finish({ ok: true, detail: `it answered MCP's initialize${serverName(JSON.stringify(msg))}` })
    })
    child.stdin.write(JSON.stringify(INITIALIZE) + '\n')
  })
}

function serverName(body: string): string {
  const m = /"serverInfo"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]{1,80})"/.exec(body)
  return m ? ` (${m[1]})` : ''
}

function lastLine(s: string): string {
  const l = s.trim().split('\n').at(-1)?.slice(0, 200)
  return l ? `: ${l}` : ''
}

/**
 * A server's tool list (MCP's tools/list after initialize), as the JSON an engine would load: what the server
 * costs in context once it's on. Null when it doesn't answer in time. Keys are already filled in by the caller.
 */
export async function listMcpTools(s: AcpMcpServer, o: { timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv } = {}): Promise<unknown[] | null> {
  const ms = o.timeoutMs ?? 20_000
  const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' }
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
  if ('url' in s) {
    if (s.type === 'sse') return null
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    try {
      const base: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...Object.fromEntries(s.headers.map((h) => [h.name, h.value])) }
      const post = (body: unknown, session?: string | null) => fetch(s.url, { method: 'POST', headers: { ...base, ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify(body), signal: ac.signal })
      const r1 = await post(INITIALIZE)
      if (!r1.ok) return null
      const session = r1.headers.get('mcp-session-id')
      await r1.text()
      await (await post(initialized, session)).text()
      const r3 = await post(list, session)
      if (!r3.ok) return null
      const msg = rpcFrom(await r3.text(), 2)
      return Array.isArray(msg?.result?.tools) ? msg.result.tools : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      ac.abort()
    }
  }
  return new Promise((resolve) => {
    const env = { ...(o.baseEnv ?? process.env), ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }
    const child = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
    let done = false
    const finish = (r: unknown[] | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch {}
      resolve(r)
    }
    const timer = setTimeout(() => finish(null), ms)
    child.stdin.on('error', () => {})
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg?.id === 1) {
        if (msg.error) return finish(null)
        child.stdin.write(JSON.stringify(initialized) + '\n')
        child.stdin.write(JSON.stringify(list) + '\n')
      } else if (msg?.id === 2) finish(Array.isArray(msg.result?.tools) ? msg.result.tools : null)
    })
    child.stdin.write(JSON.stringify(INITIALIZE) + '\n')
  })
}

/** The JSON-RPC answer with this id from a plain JSON body or an event stream's data lines. */
function rpcFrom(body: string, id: number): any {
  const tries = [body, ...body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())]
  for (const t of tries) {
    try {
      const v = JSON.parse(t)
      if (v?.id === id) return v
    } catch {}
  }
  return null
}
