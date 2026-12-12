// Limeade's own OS sandbox for an experiment run on an added ACP agent (Gemini CLI, OpenCode, …). Unlike
// Claude Code, these agents can't be told per turn to fence their own commands in, so the hub wraps the
// whole agent process: bubblewrap on Linux, sandbox-exec (Seatbelt) on macOS. Inside: no network but one
// proxy that reaches only the model hosts the agent's definition names, a read-only system, writes only in
// the throwaway copy and a temporary HOME seeded with just the sign-in and config files it names (MCP
// servers and hooks taken out). Pure: the rules, the bubblewrap arguments and the Seatbelt profile.
// DESIGN-experiments.md §2.2.

import { SECRET_PATHS } from './experiments.ts'

/** A definition's "sandbox": what the agent needs inside an experiment's sandbox. */
export interface AgentSandboxSpec {
  /** The model hosts it must reach, "host:port" (or "host" for 80 and 443, or "*.example.com"). */
  hosts: string[]
  /** Files or folders under home it needs (its sign-in, its model settings), relative: ".gemini/oauth_creds.json". */
  home?: string[]
  /**
   * Folders under the real home the agent writes no matter what HOME says (Tirion's ".local/share/Tirion"):
   * each gets an empty, throwaway folder of the run's at that path. Nothing of the real folder goes in or
   * comes back. Linux only: Seatbelt can't put a folder in another's place.
   */
  scratch?: string[]
}

const HOST = /^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+(:\d{1,5})?$/i
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/
const SEED_MAX = 20
/** Config keys that start MCP servers or hooks; taken out of every seeded JSON file. */
export const STRIPPED_KEYS = ['mcp', 'mcpServers', 'mcp_servers', 'context_servers', 'hooks', 'allowedMcpServerNames']

/** Problems in a definition's "sandbox", as [path, message] (agent-registry.ts reports them). */
export function sandboxSpecProblems(raw: unknown): [string, string][] {
  const out: [string, string][] = []
  const example = '{"hosts": ["generativelanguage.googleapis.com"], "home": [".gemini/oauth_creds.json"]}'
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [['sandbox', `sandbox is an object, like ${example}`]]
  const r = raw as Record<string, unknown>
  for (const k of Object.keys(r)) if (k !== 'hosts' && k !== 'home' && k !== 'scratch') out.push([`sandbox.${k}`, `unknown field '${k}': sandbox has "hosts" (the model hosts it reaches), "home" (files it needs from home) and "scratch" (folders under home it must write)`])
  if (!Array.isArray(r.hosts) || !r.hosts.length) out.push(['sandbox.hosts', `hosts is required: the model hosts the agent must reach, like ["generativelanguage.googleapis.com"] or ["127.0.0.1:4000"]`])
  else r.hosts.forEach((h, i) => {
    if (typeof h !== 'string' || !(HOST.test(h) || IPV4.test(h)) || h === '*' || /^\*\.[^.]+$/.test(h)) out.push([`sandbox.hosts.${i}`, `'${String(h)}' isn't a host: write "host", "host:port" or "*.example.com" (no scheme, no path)`])
  })
  if (r.home !== undefined) {
    if (!Array.isArray(r.home)) out.push(['sandbox.home', 'home is a list of paths under your home folder, like [".gemini/settings.json"]'])
    else {
      if (r.home.length > SEED_MAX) out.push(['sandbox.home', `at most ${SEED_MAX} paths`])
      r.home.forEach((p, i) => {
        const why = seedPathProblem(p)
        if (why) out.push([`sandbox.home.${i}`, why])
      })
    }
  }
  if (r.scratch !== undefined) {
    if (!Array.isArray(r.scratch)) out.push(['sandbox.scratch', 'scratch is a list of folders under your home folder the agent writes, like [".local/share/Tirion"]'])
    else {
      if (r.scratch.length > SEED_MAX) out.push(['sandbox.scratch', `at most ${SEED_MAX} folders`])
      r.scratch.forEach((p, i) => {
        const why = seedPathProblem(p)
        if (why) out.push([`sandbox.scratch.${i}`, why])
      })
    }
  }
  return out
}

/** Why a "home" entry can't be copied in, or null. Keys and sign-ins of other tools never go in. */
export function seedPathProblem(p: unknown): string | null {
  if (typeof p !== 'string' || !p.trim()) return 'a path under your home folder, as text'
  const rel = p.replace(/^~\//, '')
  if (rel.startsWith('/') || rel.split('/').some((s) => s === '..' || s === '') ) return `'${p}' must be a plain path inside your home folder, like ".gemini/settings.json"`
  const hit = SECRET_PATHS.find((s) => rel === s || rel.startsWith(`${s}/`) || s.startsWith(`${rel}/`))
  if (hit) return `'${p}' holds keys or sign-ins of other tools (~/${hit}): it never goes into a sandbox`
  return null
}

/** Home-relative seed paths, "~/" taken off. */
export const seedPaths = (spec: AgentSandboxSpec): string[] => (spec.home ?? []).map((p) => p.replace(/^~\//, ''))

/** Home-relative scratch folders, "~/" taken off. */
export const scratchPaths = (spec: AgentSandboxSpec): string[] => (spec.scratch ?? []).map((p) => p.replace(/^~\//, ''))

/** Whether the proxy may connect to host:port. */
export function hostAllowed(host: string, port: number, hosts: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h || !Number.isInteger(port) || port < 1 || port > 65535) return false
  return hosts.some((entry) => {
    const m = /^(.*?)(?::(\d+))?$/.exec(entry.toLowerCase())!
    const name = m[1]!
    const ok = m[2] ? port === Number(m[2]) : port === 443 || port === 80
    if (!ok) return false
    return name.startsWith('*.') ? h.endsWith(name.slice(1)) && h.length > name.length - 1 : h === name
  })
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[?::1\]?):(\d+)$/i

/**
 * Allowed hosts on this computer's loopback ("127.0.0.1:4000", a local model's server): reached directly
 * on the same port inside (loopback isn't proxied, so the agent's own local servers work), forwarded to
 * exactly that port outside.
 */
export function loopbackPorts(hosts: readonly string[]): number[] {
  return [...new Set(hosts.map((h) => LOOPBACK.exec(h)).filter((m) => !!m).map((m) => Number(m![2])))]
}

/** A seeded JSON config without its MCP servers and hooks (at any depth). */
export function stripConfig(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripConfig)
  if (typeof v !== 'object' || v === null) return v
  return Object.fromEntries(Object.entries(v).filter(([k]) => !STRIPPED_KEYS.includes(k)).map(([k, x]) => [k, stripConfig(x)]))
}

/** Where a run's sandbox lives (all real paths). */
export interface SandboxLayout {
  /** The run's folder: the copy, the temporary HOME and TMPDIR are inside it; the only writable place. */
  runDir: string
  /** The copy, the agent's working folder. */
  work: string
  /** The temporary HOME. */
  home: string
  tmp: string
  /** The real home: hidden on Linux, unreadable on macOS (but for readOnly paths inside it). */
  realHome: string
  /** Read-only extras: the agent's install folder(s), and PATH folders outside the system. */
  readOnly: string[]
  /** Scratch folders: an empty folder in the run folder (`from`) put at a real-home path (`at`). Linux only. */
  scratch?: { from: string; at: string }[]
  /** The command, inside. */
  bin: string
  args: string[]
}

/** System folders bound read-only on Linux; a symlink (merged /usr) is made as the same symlink. */
export const LINUX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc']

/** The port socat listens on inside the network namespace; the proxy behind it is the hub's. */
export const INSIDE_PROXY_PORT = 3128

/**
 * bubblewrap's arguments: new namespaces for everything (no network but loopback), the system read-only,
 * an empty, read-only /home, /tmp, /run and /var, the run folder the only writable place, then a shell that starts socat (loopback port → the
 * hub's proxy socket) and becomes the agent. `system` says which system paths are symlinks.
 */
export function bwrapArgs(l: SandboxLayout, o: { socket: string; system: { path: string; link?: string }[]; socat: string; forwards?: { port: number; socket: string }[] }): string[] {
  // The environment is the keeper's, which the hub gave only sandboxEnv(): nothing to clear here.
  const a = ['--unshare-all', '--die-with-parent', '--new-session']
  for (const s of o.system) a.push(...(s.link ? ['--symlink', s.link, s.path] : ['--ro-bind-try', s.path, s.path]))
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--tmpfs', '/run', '--tmpfs', '/var')
  // Scratch folders first: an install folder inside one still goes in read-only on top.
  for (const s of l.scratch ?? []) a.push('--bind', s.from, s.at)
  for (const p of l.readOnly) a.push('--ro-bind-try', p, p)
  a.push('--bind', l.runDir, l.runDir)
  // The empty folders read-only too, once the binds inside them are made: the run folder is the only place to write.
  a.push('--remount-ro', '/tmp', '--remount-ro', '/home', '--remount-ro', '/run', '--remount-ro', '/var', '--chdir', l.work)
  const wait = `i=0; while [ $i -lt 40 ] && ! ${o.socat} -u OPEN:/dev/null TCP:127.0.0.1:${INSIDE_PROXY_PORT} 2>/dev/null; do i=$((i+1)); sleep 0.05; done`
  const listen = (port: number, socket: string) => `${o.socat} TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${socket} & `
  const script = `${listen(INSIDE_PROXY_PORT, o.socket)}${(o.forwards ?? []).map((f) => listen(f.port, f.socket)).join('')}${wait}; exec "$@"`
  return [...a, '--', '/bin/sh', '-c', script, 'agent', l.bin, ...l.args]
}

const sb = (p: string) => JSON.stringify(p)

/**
 * The Seatbelt profile (macOS): everything else as usual, but no network except the proxy's port on
 * 127.0.0.1, no writes outside the run folder (and the terminal devices), no reads of the real home but
 * the agent's install folder, and no keychain.
 */
export function seatbeltProfile(l: SandboxLayout, proxyPort: number, loopback: readonly number[] = []): string {
  const ro = l.readOnly.filter((p) => p === l.realHome || p.startsWith(`${l.realHome}/`))
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    `(allow network-outbound (remote ip "localhost:${proxyPort}")${loopback.map((p) => ` (remote ip "localhost:${p}")`).join('')})`,
    '(deny file-write*)',
    `(allow file-write* (subpath ${sb(l.runDir)}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys[0-9]+$"))`,
    `(deny file-read* (subpath ${sb(l.realHome)}))`,
    `(allow file-read* (subpath ${sb(l.runDir)})${ro.map((p) => ` (subpath ${sb(p)})`).join('')}${l.realHome.includes('/') ? ` (literal ${sb(l.realHome)})` : ''})`,
    // No keychain, and no name lookups through mDNSResponder (a way out without the network).
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.dnssd.service"))',
    '',
  ].join('\n')
}

/** Variables an agent keeps from the hub's environment inside the sandbox. */
const KEEP = /^(PATH|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TERM|TZ)$/

/**
 * The agent's whole environment inside: a few plain variables, its definition's own (its key, if it uses
 * one), HOME and the XDG folders in the temporary home, the proxy, telemetry and update checks off.
 */
export function sandboxEnv(hubEnv: Readonly<Record<string, string | undefined>>, agentEnv: Record<string, string>, l: Pick<SandboxLayout, 'home' | 'tmp'>, proxy: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(hubEnv)) if (v !== undefined && KEEP.test(k)) out[k] = v
  return {
    ...out,
    ...agentEnv,
    HOME: l.home,
    TMPDIR: l.tmp,
    XDG_CONFIG_HOME: `${l.home}/.config`,
    XDG_DATA_HOME: `${l.home}/.local/share`,
    XDG_STATE_HOME: `${l.home}/.local/state`,
    XDG_CACHE_HOME: `${l.home}/.cache`,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    // Loopback isn't proxied: on Linux it is the sandbox's own (the agent's local servers, forwarded model ports).
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    NODE_USE_ENV_PROXY: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    DO_NOT_TRACK: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    GEMINI_TELEMETRY_ENABLED: 'false',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_SHARE: '1',
  }
}

/** Never bound from PATH: homes, temp and runtime folders, mounts. */
const NOT_FROM_PATH = ['/home', '/root', '/Users', '/tmp', '/var', '/run', '/mnt', '/media', '/srv', '/proc', '/sys', '/dev', '/private']

/**
 * Read-only folders an agent needs besides the system: where its command lives (and, for an npm package,
 * the node_modules it runs from and the prefix whose bin has its node), and the PATH folders outside any
 * home, temp or mount folder, each as itself. `real` is the command's resolved path.
 */
export function installFolders(bin: string, real: string, pathVar: string, home: string): string[] {
  const out = new Set<string>()
  const under = (p: string, d: string) => p === d || p.startsWith(`${d}/`)
  const parent = (p: string) => p.slice(0, Math.max(1, p.lastIndexOf('/')))
  const nm = real.indexOf('/node_modules/')
  out.add(nm > 0 ? real.slice(0, nm + '/node_modules'.length) : parent(real))
  // npm puts its bin links in <prefix>/bin and the packages in <prefix>/lib/node_modules: the prefix.
  if (nm > 0 && /\/lib$/.test(real.slice(0, nm))) out.add(real.slice(0, nm - '/lib'.length))
  out.add(parent(bin))
  for (const d of pathVar.split(':')) {
    if (!d.startsWith('/') || d === '/' || under(d, home) || NOT_FROM_PATH.some((x) => under(d, x))) continue
    out.add(d)
  }
  // Not the system (already there), never a whole home, and not a folder inside another one on the list.
  const all = [...out].filter((p) => p !== '/' && p !== home && !NOT_FROM_PATH.includes(p) && !/^\/(home|Users)\/[^/]+$/.test(p) && !LINUX_SYSTEM.some((s) => under(p, s)))
  return all.filter((p) => !all.some((q) => q !== p && under(p, q)))
}

/** What the screens say when an added agent can't run experiments, or null when it can. */
export function agentSandboxProblem(name: string, def: { transport?: string; sandbox?: unknown; enabled?: boolean } | null, installed: boolean): string | null {
  if (!def) return 'That agent is no longer added to Limeade'
  if (def.enabled === false) return `${name} is turned off in Settings › Runtimes`
  if (def.transport !== 'acp') return `${name} runs through an adapter plugin inside Limeade, which can't be fenced in by the OS sandbox`
  if (!installed) return `${name} isn't installed on this computer`
  if (!def.sandbox) return `${name} can't run experiments yet: its definition needs a "sandbox" saying which model hosts it reaches. Ask the Assistant to add one.`
  return null
}
