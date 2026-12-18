// Everything the hub is wired with, read from the environment once. The defaults are for a fresh
// computer (Limeade installed with one command); a server with its own setup (other folders, Cloudflare
// Access, LiteLLM, its own worker scripts) says so in its service's environment. Pure: no I/O.

import { join } from 'node:path'
import { parseEnv } from 'node:util'

export interface HubConfig {
  port: number
  stateDir: string
  configDir: string
  uploadsDir: string
  /** Where the Assistant and new chats work. */
  workDir: string
  /** Chats may pick folders under here. */
  chatHome: string
  /** Shown for this computer (Settings, the chat's "where"). */
  machineName: string
  agentsPrefix: string
  claudeBin: string
  /** Claude's long-lived token for background runs (an EnvironmentFile other apps can load too). */
  claudeTokenFile: string
  /** How often the hub checks Claude's sign-in and token work; 0: never on its own. */
  claudeCheckMs: number
  codexBin: string
  codexHome: string | null
  turnTimeoutMs: number
  /** Built-in workers' turn limit (they may work for hours) and when a busy one with nothing new is stuck. */
  workerTurnTimeoutMs: number
  workerStuckMs: number
  /** Whether workers' chats send notifications (replies, approvals); off: their news reaches only the Assistant. */
  workersNotify: boolean
  /** Every worker on the Assistant's own model (WORKERS_ON_ASSISTANT_MODEL=1; local-model eval runs). */
  workersOnAssistantModel: boolean
  /** The Assistant chat routes each message to a worker (app/assistant-router.ts); ROUTER_ASSISTANT=0: the old Assistant, every message a turn. */
  routerAssistant: boolean
  /** The router as the dispatcher (the default; ROUTER_ASSISTANT=1 is the router before it, 0 no router): one call splits his message and each part goes at once. */
  dispatcher: boolean
  /** A fresh Assistant session past this many tokens (ASSISTANT_CONTEXT_CAP; none by default, so the headroom applies). */
  assistantContextCap?: number
  /** A fresh Assistant session this many tokens past its session's starting size (ASSISTANT_CONTEXT_HEADROOM; dispatch mode default 60000, 0 for none). */
  assistantContextHeadroom?: number
  /** The router classifier's model when ROUTER_MODEL is set (it wins over Settings): a model id or Claude alias. */
  routerModel?: string
  /** More folders every agent Limeade runs may use besides its own (Claude Code's --add-dir). */
  agentAddDirs: string[]
  /** Shared folders a worker's done may leave proof in, besides its own folder, worktree and /tmp/<worker> (PROOF_DIRS). */
  proofDirs: string[]
  /** Empty: the first local model, else Claude. */
  defaultChatModel: string
  /** Browser sign-in through Cloudflare Access; null means the browser on this computer is the owner. */
  access: { team: string; aud: string; emails: string[] } | null
  /** Other names this computer's page is reached by (a Tailscale name), for the browser sign-in. */
  trustedHosts: string[]
  devLogin: boolean
  pushSubject: string
  webDir: string | null
  /** The read-aloud voices, Kokoro and the lighter Piper (`limeade voice [piper]` installs them here). */
  voiceDir: string
  /** LiteLLM in front of the Ollama machines (a server setup), or straight to one Ollama (the default). */
  localModels:
    | { kind: 'litellm'; url: string; machinesFile: string; modelsFile: string; sync: boolean }
    | { kind: 'ollama'; url: string }
  /**
   * Workers: built in (the hub runs them as chats; `fleet` is bundled), or a server's own scripts
   * (tmux sessions and a fleet folder they keep).
   */
  fleet:
    | { kind: 'builtin'; dir: string; handoff?: string | null }
    | { kind: 'scripts'; dir: string; claudeDir: string; binDir: string; forgetBin: string; handoff: string | null }
  fleetPollMs: number
  toolboxUrl: string
}

type Env = Readonly<Record<string, string | undefined>>

const DEFAULT_OLLAMA = 'http://localhost:11434'
/** A real-looking contact: Apple's push service refuses VAPID subjects on localhost. */
const DEFAULT_PUSH_SUBJECT = 'mailto:limeade@users.noreply.github.com'

/** "~/x" -> "<home>/x"; anything else as it is. */
export function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)

export function hubConfig(env: Env, home: string, appDir: string): HubConfig {
  const path = (v: string | undefined, fallback: string) => expandHome(v?.trim() || fallback, home)
  const stateDir = path(env.STATE_DIR, join(home, '.local/state/limeade'))
  const configDir = path(env.CONFIG_DIR, join(home, '.config/limeade'))
  const agentsPrefix = path(env.AGENTS_PREFIX, join(home, '.local'))
  const workDir = path(env.WORK_DIR, home)
  const team = env.CF_ACCESS_TEAM?.trim() ?? ''
  const aud = env.CF_ACCESS_AUD?.trim() ?? ''
  const claudeDir = join(home, '.claude')
  const binDir = path(env.FLEET_BIN, join(home, 'bin'))
  return {
    port: Number(env.PORT || 8797),
    stateDir,
    configDir,
    uploadsDir: path(env.UPLOADS_DIR, join(stateDir, 'uploads')),
    workDir,
    chatHome: path(env.CHAT_HOME, home),
    machineName: env.MACHINE_NAME?.trim() || 'This computer',
    agentsPrefix,
    claudeBin: env.CLAUDE_BIN || 'claude',
    claudeTokenFile: path(env.CLAUDE_TOKEN_FILE, join(configDir, 'claude-token.env')),
    claudeCheckMs: Number(env.CLAUDE_CHECK_MS ?? 6 * 60 * 60_000),
    codexBin: env.CODEX_BIN || 'codex',
    codexHome: env.CODEX_HOME ? expandHome(env.CODEX_HOME, home) : null,
    turnTimeoutMs: Number(env.TURN_TIMEOUT_MS || 30 * 60_000),
    workerTurnTimeoutMs: Number(env.WORKER_TURN_TIMEOUT_MS || 8 * 60 * 60_000),
    workerStuckMs: Number(env.FLEET_STUCK_SECS || 30 * 60) * 1000,
    workersNotify: env.WORKERS_NOTIFY === '1',
    workersOnAssistantModel: env.WORKERS_ON_ASSISTANT_MODEL === '1',
    routerAssistant: env.ROUTER_ASSISTANT !== '0',
    // The dispatcher is the default (A/B 2026-12-17: docs/designs/dispatcher.md); ROUTER_ASSISTANT=1: the router before it.
    dispatcher: env.ROUTER_ASSISTANT === undefined || env.ROUTER_ASSISTANT === '' || env.ROUTER_ASSISTANT === 'dispatch',
    ...(() => {
      const dispatch = env.ROUTER_ASSISTANT === undefined || env.ROUTER_ASSISTANT === '' || env.ROUTER_ASSISTANT === 'dispatch'
      const cap = Number(env.ASSISTANT_CONTEXT_CAP || 0)
      const headroom = env.ASSISTANT_CONTEXT_HEADROOM ? Number(env.ASSISTANT_CONTEXT_HEADROOM) : dispatch ? 60_000 : 0
      return { ...(cap > 0 ? { assistantContextCap: cap } : {}), ...(headroom > 0 ? { assistantContextHeadroom: headroom } : {}) }
    })(),
    ...(env.ROUTER_MODEL?.trim() ? { routerModel: env.ROUTER_MODEL.trim() } : {}),
    agentAddDirs: list(env.AGENT_ADD_DIRS).map((d) => expandHome(d, home)),
    proofDirs: list(env.PROOF_DIRS).map((d) => expandHome(d, home)),
    defaultChatModel: env.DEFAULT_CHAT_MODEL?.trim() ?? '',
    access: team && aud ? { team, aud, emails: list(env.ALLOWED_EMAILS) } : null,
    trustedHosts: list(env.TRUSTED_HOSTS).map((h) => h.toLowerCase()),
    devLogin: env.DEV_LOGIN === '1',
    pushSubject: env.PUSH_SUBJECT?.trim() || DEFAULT_PUSH_SUBJECT,
    webDir: path(env.WEB_DIR, join(appDir, 'public')),
    voiceDir: path(env.VOICE_DIR, join(home, '.local/share/limeade/voice')),
    localModels: env.LITELLM_URL
      ? {
          kind: 'litellm',
          url: env.LITELLM_URL,
          machinesFile: path(env.LOCAL_MODELS_CONFIG, join(configDir, 'local-models.json')),
          modelsFile: path(env.LITELLM_MODELS_FILE, join(stateDir, 'local-models.yaml')),
          sync: env.LOCAL_MODELS_SYNC === '1',
        }
      : { kind: 'ollama', url: env.OLLAMA_URL?.trim() || DEFAULT_OLLAMA },
    fleet: env.FLEET === 'scripts'
      ? {
          kind: 'scripts',
          dir: path(env.FLEET_HOME, join(claudeDir, 'fleet')),
          claudeDir,
          binDir,
          forgetBin: path(env.FORGET_BIN, join(binDir, 'agent-session-forget')),
          handoff: env.HANDOFF_FILE ? expandHome(env.HANDOFF_FILE, home) : null,
        }
      : { kind: 'builtin', dir: path(env.FLEET_HOME, join(stateDir, 'fleet')), handoff: env.HANDOFF_FILE ? expandHome(env.HANDOFF_FILE, home) : null },
    fleetPollMs: Number(env.FLEET_POLL_MS || 10_000),
    toolboxUrl: env.TOOLBOX_URL || 'http://127.0.0.1:8787',
  }
}

/** The settings files Node was started with (--env-file / --env-file-if-exists), in the order given. */
export function envFilesOf(execArgv: readonly string[]): string[] {
  const files: string[] = []
  for (let i = 0; i < execArgv.length; i++) {
    const m = /^--env-file(?:-if-exists)?(?:=(.*))?$/.exec(execArgv[i]!)
    if (!m) continue
    const path = m[1] ?? execArgv[++i]
    if (path) files.push(path)
  }
  return files
}

/**
 * Makes Limeade's own settings file win over what the process inherited. Node's --env-file keeps a
 * variable that is already set, so a stale key in launchd's, systemd's or the shell's environment would
 * shadow the one in limeade.env; this puts the file's values back. Only the names the file sets change.
 * `read` returns a file's text, or null when it isn't there.
 */
export function applyEnvFiles(env: Record<string, string | undefined>, execArgv: readonly string[], read: (path: string) => string | null): void {
  for (const path of envFilesOf(execArgv)) {
    const text = read(path)
    if (text !== null) Object.assign(env, parseEnv(text))
  }
}
