// Limeade's own OS sandbox around an added ACP agent's process for one experiment run (domain/acp-sandbox.ts
// has the rules): the check that it can be set up here, the temporary HOME seeded with only the files the
// agent's definition names (MCP servers and hooks taken out), the proxy that is the run's only way out (to
// the model hosts the definition names, nothing else), and the wrapped command. DESIGN-experiments.md §2.2.

import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import {
  INSIDE_PROXY_PORT, LINUX_SYSTEM, bwrapArgs, loopbackPorts, hostAllowed, installFolders, sandboxEnv, scratchPaths, seatbeltProfile, seedPathProblem, seedPaths, stripConfig,
  type AgentSandboxSpec, type SandboxLayout,
} from '../domain/acp-sandbox.ts'
import { onPath } from './acp-turns.ts'

const run = promisify(execFile)
const SEED_MAX_BYTES = 50 << 20
const HEAD_MAX = 64 << 10

/**
 * The run's only way out: an HTTP proxy (CONNECT for HTTPS, absolute URLs for plain HTTP) that connects
 * only to the allowed hosts and answers 403 to everything else. Listens on a Unix socket (Linux: socat
 * inside the sandbox forwards to it) or a loopback port (macOS: the profile lets only that port out).
 */
export class EgressProxy {
  readonly blocked: string[] = []
  private server: Server
  private sockets = new Set<Socket>()
  private hosts: readonly string[]
  private log?: (line: string) => void
  constructor(hosts: readonly string[], log?: (line: string) => void) {
    this.hosts = hosts
    if (log) this.log = log
    this.server = createServer((c) => this.serve(c))
  }

  listen(where: { socket: string } | { port: 0 }): Promise<{ port: number | null }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      const done = () => {
        const a = this.server.address()
        resolve({ port: a && typeof a === 'object' ? a.port : null })
      }
      if ('socket' in where) this.server.listen(where.socket, done)
      else this.server.listen(0, '127.0.0.1', done)
    })
  }

  close(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    return new Promise((r) => this.server.close(() => r()))
  }

  private track(s: Socket) {
    this.sockets.add(s)
    s.on('close', () => this.sockets.delete(s))
    s.on('error', () => {})
  }

  private serve(c: Socket) {
    this.track(c)
    let head = Buffer.alloc(0)
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) {
        if (head.length > HEAD_MAX) c.destroy()
        return
      }
      c.off('data', onData)
      c.pause()
      this.forward(c, head.subarray(0, end).toString('latin1'), head.subarray(end + 4))
    }
    c.on('data', onData)
  }

  private refuse(c: Socket, target: string) {
    if (this.blocked.length < 50) this.blocked.push(target)
    this.log?.(`experiment sandbox: blocked ${target}`)
    c.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by Limeade: experiment runs only reach their model.\n')
  }

  private forward(c: Socket, head: string, rest: Buffer) {
    const [line = '', ...headers] = head.split('\r\n')
    const [method = '', target = ''] = line.split(' ')
    let host: string, port: number, first: Buffer | null
    if (method === 'CONNECT') {
      const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(target)
      if (!m) return this.refuse(c, target)
      host = m[1]!
      port = Number(m[2])
      first = null
    } else {
      let u: URL
      try {
        u = new URL(target)
      } catch {
        return this.refuse(c, target.slice(0, 200))
      }
      if (u.protocol !== 'http:') return this.refuse(c, target.slice(0, 200))
      host = u.hostname
      port = Number(u.port || 80)
      // One request per connection: whatever else the client sends still only goes to this host.
      const kept = headers.filter((h) => !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(h))
      first = Buffer.concat([Buffer.from([`${method} ${u.pathname}${u.search} HTTP/1.1`, ...kept, 'Connection: close', '', ''].join('\r\n'), 'latin1'), rest])
    }
    if (!hostAllowed(host, port, this.hosts)) return this.refuse(c, `${host}:${port}`)
    const up = createConnection({ host: host.replace(/^\[|\]$/g, ''), port })
    this.track(up)
    up.once('connect', () => {
      if (first) up.write(first)
      else {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n')
        if (rest.length) up.write(rest)
      }
      c.pipe(up)
      up.pipe(c)
      c.resume()
    })
    up.once('error', () => c.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'))
    c.once('close', () => up.destroy())
    up.once('close', () => c.destroy())
  }
}

/** Forwards a Unix socket to one port on this computer's loopback (an allowed local model server). */
export class LoopbackForward {
  private server: Server
  private sockets = new Set<Socket>()
  constructor(port: number) {
    this.server = createServer((c) => {
      const up = createConnection({ host: '127.0.0.1', port })
      for (const s of [c, up]) {
        this.sockets.add(s)
        s.on('close', () => this.sockets.delete(s))
        s.on('error', () => {})
      }
      c.pipe(up)
      up.pipe(c)
      c.once('close', () => up.destroy())
      up.once('close', () => c.destroy())
    })
  }
  listen(socket: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(socket, () => resolve())
    })
  }
  close(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    return new Promise((r) => this.server.close(() => r()))
  }
}

/** Copies the definition's home files into the temporary home: only inside home, no other tool's keys, MCP and hooks out. */
export async function seedHome(realHome: string, into: string, spec: AgentSandboxSpec): Promise<void> {
  let bytes = 0
  const copyFile = async (src: string, dest: string) => {
    const st = await fs.stat(src)
    bytes += st.size
    if (bytes > SEED_MAX_BYTES) throw new Error('the sandbox\'s "home" files are over 50 MB: name only the sign-in and config files')
    await fs.mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const buf = await fs.readFile(src)
    const text = buf.toString('utf8')
    if (/\.json$/i.test(src)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        if (/mcp|hooks/i.test(text)) throw new Error(`~/${relative(realHome, src)} isn't plain JSON, so its MCP servers and hooks can't be taken out: leave it out of "home"`)
        return fs.writeFile(dest, buf, { mode: 0o600 })
      }
      return fs.writeFile(dest, JSON.stringify(stripConfig(parsed), null, 2), { mode: 0o600 })
    }
    if (/\bmcp/i.test(text) && !buf.includes(0)) throw new Error(`~/${relative(realHome, src)} may start MCP servers and isn't JSON, so they can't be taken out: leave it out of "home"`)
    await fs.writeFile(dest, buf, { mode: 0o600 })
  }
  const walk = async (src: string, dest: string): Promise<void> => {
    // Whatever a link points at must itself be a path that may go in.
    const real = await fs.realpath(src)
    const rel = relative(realHome, real)
    if (rel.startsWith('..') || rel === '' || seedPathProblem(rel)) throw new Error(`~/${relative(realHome, src)} points at ${real}, which can't go into a sandbox`)
    const st = await fs.stat(real)
    if (st.isDirectory()) {
      await fs.mkdir(dest, { recursive: true, mode: 0o700 })
      for (const name of await fs.readdir(real)) await walk(join(real, name), join(dest, name))
    } else if (st.isFile()) await copyFile(real, dest)
  }
  await fs.mkdir(into, { recursive: true, mode: 0o700 })
  for (const rel of seedPaths(spec)) {
    const why = seedPathProblem(rel)
    if (why) throw new Error(why)
    const src = join(realHome, rel)
    if (!existsSync(src)) continue
    await walk(src, join(into, rel))
  }
}

async function which(bin: string): Promise<string | null> {
  const p = onPath(bin, process.env.PATH ?? '')
  return p.includes('/') && existsSync(p) ? p : null
}

/** A run's sandbox, open: the command the keeper starts, its whole environment, and close (stops the proxy). */
export interface OpenSandbox {
  bin: string
  args: string[]
  env: Record<string, string>
  blocked: readonly string[]
  close(): Promise<void>
}

export interface AcpSandboxOptions {
  platform?: NodeJS.Platform
  home: string
  /** The hub's environment (PATH, LANG…); only plain variables go in. */
  env: Readonly<Record<string, string | undefined>>
  log?: (line: string) => void
}

/** Limeade's OS sandbox for added agents' experiment runs: bubblewrap on Linux, Seatbelt on macOS. */
export class AcpSandbox {
  private ready = false
  private o: AcpSandboxOptions
  constructor(o: AcpSandboxOptions) {
    this.o = o
  }

  private get platform() {
    return this.o.platform ?? process.platform
  }

  /** Null when runs can be fenced in here; else why not. Checked again each time until it works. */
  async problem(): Promise<string | null> {
    if (this.ready) return null
    const why = await this.look()
    this.ready = why === null
    return why
  }

  private async look(): Promise<string | null> {
    if (this.platform === 'darwin') {
      if (!existsSync('/usr/bin/sandbox-exec')) return "macOS's sandbox (sandbox-exec) isn't on this computer, so added agents' re-runs can't be fenced in."
      try {
        await run('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'], { timeout: 10_000 })
        return null
      } catch (err) {
        return `macOS's sandbox didn't start (${(err as Error).message.slice(0, 120)}), so added agents' re-runs can't be fenced in.`
      }
    }
    if (this.platform !== 'linux') return `Added agents' re-runs need an OS sandbox, and there isn't one Limeade can use on ${this.platform}.`
    const [bwrap, socat] = await Promise.all([which('bwrap'), which('socat')])
    const missing = [!bwrap && 'bubblewrap', !socat && 'socat'].filter(Boolean)
    if (missing.length) return `Install ${missing.join(' and ')} to re-run added agents: each run is fenced in with them.`
    try {
      await run(bwrap!, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true'], { timeout: 10_000 })
    } catch {
      return "bubblewrap is installed but can't make its sandbox here (user namespaces are off), so added agents' re-runs can't be fenced in."
    }
    return null
  }

  /**
   * Sets up one run's sandbox in runDir (the copy is runDir/work): the temporary home and tmp, the proxy,
   * and the command that starts the agent inside. Throws when it can't; nothing runs then.
   */
  async open(o: { runDir: string; bin: string; args: readonly string[]; spec: AgentSandboxSpec; agentEnv: Record<string, string> }): Promise<OpenSandbox> {
    const why = await this.problem()
    if (why) throw new Error(why)
    const runDir = await fs.realpath(o.runDir)
    const l: SandboxLayout = {
      runDir, work: join(runDir, 'work'), home: join(runDir, 'home'), tmp: join(runDir, 'tmp'),
      realHome: this.o.home, readOnly: [], bin: o.bin, args: [...o.args],
    }
    if (!existsSync(l.work)) throw new Error("the run's copy isn't there")
    await fs.mkdir(l.tmp, { recursive: true, mode: 0o700 })
    await seedHome(this.o.home, l.home, o.spec)
    const scratch = scratchPaths(o.spec)
    if (scratch.length && this.platform === 'darwin') throw new Error(`this agent writes ~/${scratch[0]} whatever its HOME, and macOS's sandbox can't give it a throwaway folder there`)
    l.scratch = []
    for (const [i, rel] of scratch.entries()) {
      const from = join(runDir, 'scratch', String(i))
      await fs.mkdir(from, { recursive: true, mode: 0o700 })
      l.scratch.push({ from, at: join(this.o.home, rel) })
    }
    const real = await fs.realpath(o.bin)
    l.readOnly = installFolders(o.bin, real, this.o.env.PATH ?? '', this.o.home)
    const proxy = new EgressProxy(o.spec.hosts, this.o.log)
    const loopback = loopbackPorts(o.spec.hosts)
    const forwards: LoopbackForward[] = []
    const closeAll = async () => {
      await Promise.all([proxy.close(), ...forwards.map((f) => f.close())].map((p) => p.catch(() => undefined)))
    }
    try {
      if (this.platform === 'darwin') {
        const { port } = await proxy.listen({ port: 0 })
        const profile = join(runDir, 'sandbox.sb')
        await fs.writeFile(profile, seatbeltProfile(l, port!, loopback), { mode: 0o600 })
        return {
          bin: '/usr/bin/sandbox-exec', args: ['-f', profile, l.bin, ...l.args],
          env: sandboxEnv(this.o.env, o.agentEnv, l, `http://127.0.0.1:${port}`),
          blocked: proxy.blocked, close: closeAll,
        }
      }
      const socket = join(runDir, 'net.sock')
      await proxy.listen({ socket })
      const fwd = []
      for (const port of loopback) {
        const f = new LoopbackForward(port)
        forwards.push(f)
        const s = join(runDir, `fwd-${port}.sock`)
        await f.listen(s)
        fwd.push({ port, socket: s })
      }
      const system = []
      for (const p of LINUX_SYSTEM) {
        try {
          const st = await fs.lstat(p)
          system.push(st.isSymbolicLink() ? { path: p, link: await fs.readlink(p) } : { path: p })
        } catch {}
      }
      return {
        bin: (await which('bwrap'))!,
        args: bwrapArgs(l, { socket, system, socat: (await which('socat'))!, forwards: fwd }),
        env: sandboxEnv(this.o.env, o.agentEnv, l, `http://127.0.0.1:${INSIDE_PROXY_PORT}`),
        blocked: proxy.blocked, close: closeAll,
      }
    } catch (err) {
      await closeAll()
      throw err
    }
  }
}
