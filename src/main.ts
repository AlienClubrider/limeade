// Wires the hub together from environment settings and starts it.

import { AssistantRouter } from './app/assistant-router.ts'
import type { Message } from './domain/chat.ts'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir, totalmem } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEnvFiles, expandHome, hubConfig } from './config.ts'
import { PiperVoice } from './adapters/piper-voice.ts'
import { KokoroVoice } from './adapters/kokoro-voice.ts'
import { FirstReadyVoice } from './domain/speech.ts'
import { Conversations, engineOf } from './app/conversations.ts'
import { RouterModel } from './app/router-model.ts'
import { catalogFrom } from './domain/roles.ts'
import { ClaudeCli, type LocalEndpoint } from './adapters/claude-cli.ts'
import { ClaudeAcp, adapterEntry } from './adapters/claude-acp.ts'
import { ChosenEngine, claudeOnAcp } from './adapters/engine-choice.ts'
import { CodexAcp, codexAdapterEntry, codexModels, codexWindows } from './adapters/codex-acp.ts'
import { CodexExec } from './adapters/codex-exec.ts'
import { AgentDefinitionFiles, AgentPlugins, DiscoveryFiles } from './adapters/agent-definitions.ts'
import { RegistryAcp, probeAcp, registryHandlePrefix } from './adapters/registry-acp.ts'
import { AgentRegistry } from './app/agent-registry.ts'
import { AgentMcp } from './app/agent-mcp.ts'
import { checkMcpServer } from './adapters/mcp-check.ts'
import { AgentCli, findAgentBin } from './adapters/agent-cli.ts'
import { NpmInstall, quietCodex } from './adapters/agent-install.ts'
import { GuardedTurns, claudeToolName } from './adapters/guarded-turns.ts'
import { leanHookOf, mcpToolNamer } from './domain/lean-runtimes.ts'
import { roleToolSet } from './domain/role-tools.ts'
import { CliSignIn } from './adapters/agent-sign-in.ts'
import { KeyFile, Keychain } from './adapters/agent-keys.ts'
import { Agents } from './app/agents.ts'
import { SlackWeb } from './adapters/slack-web.ts'
import { SlackBridge, bridgedAssistant, type BridgeState } from './app/slack-bridge.ts'
import { SLACK_SECRETS, slackSettings } from './domain/slack.ts'
import { ChatFiles, FleetDir, HubFleetMode, InboxFile, JsonDoc, JsonKeyValue, NoticeFile } from './adapters/files.ts'
import { UploadFiles } from './adapters/upload-files.ts'
import { HomeFolderTree } from './adapters/home-folders.ts'
import { createHub } from './adapters/http.ts'
import { LiteLlm } from './adapters/litellm.ts'
import { LocalTurns } from './adapters/local-turns.ts'
import { CodexContext } from './adapters/codex-context.ts'
import { LocalContextFit } from './app/local-context.ts'
import { FleetWorkers } from './adapters/fleet-workers.ts'
import { SubscriberFile, vapidKeys, webPushSender } from './adapters/web-push.ts'
import { PushOut } from './app/push.ts'
import { ChatWatchers } from './domain/chat-watch.ts'
import { createAccessCheck } from './domain/access.ts'
import { RestartGate } from './domain/restart-gate.ts'
import { OllamaHttp } from './adapters/ollama.ts'
import { OllamaLibrary } from './adapters/ollama-library.ts'
import { LiteLlmModelsYaml } from './adapters/litellm-models-file.ts'
import { MachineModels } from './app/machine-models.ts'
import { Bin, ClaudeShelf, CodexShelf } from './adapters/agent-shelves.ts'
import { McpKeys } from './adapters/mcp-keys.ts'
import { SharedConfig } from './app/shared-config.ts'
import { ASSISTANT_ID } from './domain/chat.ts'
import { DEFAULT_ASSISTANT_MODEL, parseModelId } from './domain/models.ts'
import { displayFolder } from './domain/places.ts'
import { launcherScript, renderSkill, shellWord } from './domain/bundled-skills.ts'
import { SHIPPED_ROLE_COMBOS } from './domain/shipped-roles.ts'
import { fleetDirProblem, parseOwnerMark, sharedOwner } from './domain/shared-owner.ts'
import type { OllamaMachine } from './domain/local-models.ts'
import { OllamaDirect } from './adapters/ollama-direct.ts'
import { HubWorkers, CLOSES } from './app/workers.ts'
import { forAssistantOnly, sawAsReply, showsToHim } from './domain/router.ts'
import { owedHeader } from './domain/owed.ts'
import { openItemLines } from './domain/carry-over.ts'
import { parseBacklog } from './domain/backlog.ts'
import { ControlPlane, ControlTokens } from './app/control-plane.ts'
import { ProofChecker } from './app/proof.ts'
import { runCheck } from './adapters/check-runner.ts'
import type { LimeadeServerFor, SecretStore, TurnRequest } from './ports.ts'
import { Roles } from './app/roles.ts'
import { RouterRole } from './app/router-role.ts'
import { modelList } from './app/model-list.ts'
import { Monitors } from './app/monitors.ts'
import { AgentMonitorTurns } from './app/monitor-turns.ts'
import { MonitorFiles, ShellCheck } from './adapters/monitor-files.ts'
import { InsightsBoards } from './app/insights-boards.ts'
import { ClaudeHealth } from './app/claude-health.ts'
import { ClaudeProbe } from './adapters/claude-probe.ts'
import { ClaudeTokenFile } from './adapters/claude-token-file.ts'
import { EvalRecords } from './adapters/eval-records.ts'
import { isAuthFailure } from './domain/claude-health.ts'
import { TraceStore } from './adapters/trace-store.ts'
import { Insights } from './app/insights.ts'
import { RoutingMisses, type RouteReplay } from './app/routing-misses.ts'
import { cleanNotes } from './domain/router-role.ts'
import { Experiments } from './app/experiments.ts'
import { Playground } from './app/playground.ts'
import { keysUsed } from './domain/shared-config.ts'
import { fillKeys, toAcpMcp, type AcpMcpServer } from './domain/agent-mcp.ts'
import { PlaygroundFolderFiles } from './adapters/playground-folders.ts'
import { listMcpTools } from './adapters/mcp-check.ts'
import { GitRunWorkspace, OsSandboxCheck } from './adapters/run-workspace.ts'
import { AcpSandbox } from './adapters/acp-sandbox.ts'
import { InsightsText } from './app/insights-text.ts'
import { Scorecards } from './app/insights-scores.ts'
import { TraceCollector } from './app/trace-collector.ts'
import { SessionFiles } from './adapters/session-records.ts'
import { readBuildInfo } from './adapters/build-info.ts'

// limeade.env wins over a variable the service or shell already had (a stale provider key, say).
applyEnvFiles(process.env, process.execArgv, (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
})
const env = process.env
// The unit this hub runs under (limeade.service, or a renamed one), so `limeade restart` from its agents reaches it.
// Only when systemd started it directly: a hub started by something else in that unit (an eval's throwaway hub) isn't it.
if (!env.LIMEADE_SERVICE) {
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  const unit = /\/([\w@.-]+\.service)\s*$/m.exec(read('/proc/self/cgroup'))?.[1]
  if (unit && read(`/proc/${process.ppid}/comm`).trim() === 'systemd') env.LIMEADE_SERVICE = unit
}
const home = homedir()
const appDir = fileURLToPath(new URL('..', import.meta.url))
// All wiring comes from the environment (src/config.ts): defaults for a fresh computer, a server's own setup in its unit.
const cfg = hubConfig(env, home, appDir)
const { stateDir, configDir, port } = cfg
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '1'
mkdirSync(stateDir, { recursive: true, mode: 0o700 })
mkdirSync(configDir, { recursive: true, mode: 0o700 })

function secret(path: string, required: boolean): string | null {
  let value = ''
  try {
    value = readFileSync(path, 'utf8').trim()
  } catch {}
  if (required && value.length < 32) {
    console.error(`Refusing to start: ${path} must hold a key of at least 32 characters.`)
    process.exit(1)
  }
  return value || null
}

// The key scripts (and the bundled `fleet`) use; a fresh install makes its own.
const keyFile = join(configDir, 'key')
if (!existsSync(keyFile)) writeFileSync(keyFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' })
const key = secret(keyFile, true)!
const toolboxKey = secret(join(configDir, 'toolbox-key'), false)
const settings = new JsonKeyValue(join(stateDir, 'settings.json'))
const litellmGate = new RestartGate()

// Local models: through LiteLLM to the Ollama machines in its machines file (a server's setup), or straight
// to one Ollama at the address in Settings (default http://localhost:11434).
const lm = cfg.localModels
const ollamaAt = () => (lm.kind === 'ollama' ? (settings.get().ollamaUrl || lm.url) : '')
const thisComputer = (): OllamaMachine => {
  // Ollama can use most of the memory (Apple silicon shares it with the GPU). Only this computer's is known;
  // Ollama elsewhere is judged by it too, and named by its address.
  const gb = totalmem() / 1e9
  const host = (() => {
    try {
      return new URL(ollamaAt()).hostname
    } catch {
      return 'localhost'
    }
  })()
  const here = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)
  const label = here ? cfg.machineName : `Ollama on ${host}`
  // Another computer's memory isn't known: no fit judged (0).
  return { id: 'local', label, short: here && label === 'This computer' ? 'computer' : label, url: ollamaAt(), prefix: '', fitsGb: here ? Math.round(gb * 0.65) : 0, maxGb: here ? Math.round(gb * 0.75) : 0 }
}
const localSetup = lm.kind === 'litellm' ? JSON.parse(readFileSync(lm.machinesFile, 'utf8')) : { machines: [], notes: {} }
const litellmKey = lm.kind === 'litellm' ? secret(join(configDir, 'litellm-key'), false) : null
const direct = lm.kind === 'ollama' ? new OllamaDirect({ file: join(stateDir, 'local-models.json') }) : null
const litellm = lm.kind === 'litellm' ? new LiteLlm({ url: lm.url, key: litellmKey }) : null
const localModels = (litellm ?? direct)!
const ollamaApi = new OllamaHttp()
const machineModels = new MachineModels({
  get machines() {
    return lm.kind === 'litellm' ? localSetup.machines : [thisComputer()]
  },
  notes: localSetup.notes ?? {},
  ollama: ollamaApi,
  library: new OllamaLibrary({ file: join(stateDir, 'ollama-library.json') }),
  file: lm.kind === 'litellm' ? new LiteLlmModelsYaml({ file: lm.modelsFile, url: lm.url }) : direct!,
  gate: litellmGate,
  reloaded: () => localModels.forget(),
  log: console.log,
  users: (localSetup.modelUsers ?? []).map((u: { files: string[] }) => ({ ...u, files: u.files.map((f) => expandHome(f, home)) })),
  readText: (path) => readFile(path, 'utf8').catch(() => null),
})
// Claude Code on a local model: LiteLLM's Anthropic-style API, or Ollama's own (which wants Ollama's tag).
// The window a local model really runs with (its LiteLLM entry's num_ctx, else what Ollama says), kept 10 min.
const windows = new Map<string, { at: number; tokens: number | null }>()
const localWindow = async (name: string): Promise<number | null> => {
  const had = windows.get(name)
  if (had && Date.now() - had.at < 10 * 60_000) return had.tokens
  let tokens = (await litellm?.numCtx(name)) ?? null
  if (!tokens) {
    const m = await localModels.ollamaModel(name)
    tokens = m ? await ollamaApi.contextWindow(m.url, m.tag) : null
  }
  windows.set(name, { at: Date.now(), tokens })
  return tokens
}
const localEndpoint: LocalEndpoint = lm.kind === 'litellm'
  ? { url: lm.url, key: litellmKey, window: localWindow }
  : { get url() { return ollamaAt() }, key: null, model: (name) => direct!.tagFor(name), window: localWindow }

// Workers: the hub's own (a chat each, the bundled `fleet` command), or a server's fleet scripts.
const fl = cfg.fleet
// The fleet folder is the Assistant's inbox: one hub's only. A test hub that inherited the live FLEET_HOME stops here.
{
  const markFile = join(fl.dir, 'hub-owner.json')
  const mark = parseOwnerMark(existsSync(markFile) ? readFileSync(markFile, 'utf8') : null)
  const take = env.LIMEADE_FLEET === 'take'
  const problem = fleetDirProblem(resolve(fl.dir), resolve(configDir), resolve(stateDir), { tmp: resolve(tmpdir()), mark, exists: (dir) => existsSync(dir), take })
  if (problem) {
    console.error(`Limeade won't start: ${problem}`)
    process.exit(1)
  }
  if (sharedOwner(mark, resolve(configDir), { exists: (dir) => existsSync(dir), take }).claim) {
    mkdirSync(fl.dir, { recursive: true, mode: 0o700 })
    writeFileSync(markFile, JSON.stringify({ configDir: resolve(configDir), at: new Date().toISOString() }), { mode: 0o600 })
  }
}
const fleet = new FleetDir(fl.dir)
const fleetMode = fl.kind === 'scripts' ? fleet : new HubFleetMode()
const notices = new NoticeFile(join(stateDir, 'notices.jsonl'))
const claudeVersions = new JsonKeyValue(join(stateDir, 'claude-models.json'))
// Files the user sends; outside the state folder on a server so the Assistant (and they) can find them later.
const uploadsDir = cfg.uploadsDir
mkdirSync(uploadsDir, { recursive: true, mode: 0o700 })

const workDir = cfg.workDir
// What every agent Limeade runs is given for built-in workers: the bundled `fleet` and where it writes.
const fleetEnv: Record<string, string> = fl.kind === 'builtin'
  ? { PATH: `${join(appDir, 'bin')}${delimiter}${env.PATH ?? ''}`, FLEET_HOME: fl.dir, LIMEADE_HUB: `http://127.0.0.1:${port}`, LIMEADE_CONFIG: configDir, LIMEADE_NODE: process.execPath }
  : {}
const agentDirs = [...(fl.kind === 'builtin' ? [uploadsDir, fl.dir] : [uploadsDir]), ...cfg.agentAddDirs]
if (fl.kind === 'builtin') mkdirSync(join(fl.dir, 'status'), { recursive: true, mode: 0o700 })

// The agents: whatever is installed already (Limeade's own install folder first, then PATH), else where a
// one-tap install from Settings › Agents puts them. API keys saved there go into each agent's environment.
const agentsPrefix = cfg.agentsPrefix
const claudeBin = findAgentBin(cfg.claudeBin, agentsPrefix) ?? join(agentsPrefix, 'bin', 'claude')
const codexBin = findAgentBin(cfg.codexBin, agentsPrefix) ?? join(agentsPrefix, 'bin', 'codex')
const quiet = { DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DO_NOT_TRACK: '1', DISABLE_AUTOUPDATER: '1' }
const claudeEnv: Record<string, string | undefined> = { ...quiet, ...fleetEnv }
const claudeAcpEnv: Record<string, string | undefined> = { ...quiet, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...fleetEnv }
const codexEnv: Record<string, string | undefined> = { ...fleetEnv }
// Chats on the Chat page work in a folder the user picks, always under home.
const homeFolders = new HomeFolderTree(cfg.chatHome)

// Keys MCP servers need: the macOS Keychain, else a private file here. Every agent gets them as
// environment variables when it starts; the agents' configs only name them.
const keyStore = await new McpKeys({
  store: process.platform === 'darwin' ? new Keychain() : new KeyFile(join(configDir, 'mcp-keys.json')),
  namesFile: join(configDir, 'mcp-key-names.json'),
}).load()
const keys = () => keyStore.values()

// Running Claude Code turns keep their output here, so they outlive a hub restart (see turn-keeper.ts).
const turnsDir = join(stateDir, 'turns')
mkdirSync(turnsDir, { recursive: true, mode: 0o700 })
// A role's Claude agent file: a turn as a role whose own tool list leaves out Limeade's tools gets them added.
const claudeRole = async (id: string): Promise<string | null> => (await claudeShelf.agents()).find((a) => a.id === id && !a.plugin)?.markdown ?? null
// What a turn's role may use, for runtimes that don't take Claude's role files themselves (domain/role-tools.ts).
const toolSet = async (req: TurnRequest) =>
  roleToolSet(req.agent ? await claudeRole(req.agent).catch(() => null) : null, { noSubagents: !!req.noSubagents, ...(req.controlPlane ? { controlPlane: req.controlPlane.name } : {}) })
const claudeCli = new ClaudeCli({
  bin: claudeBin,
  role: claudeRole,
  cwd: workDir,
  turnsDir,
  turnTimeoutMs: cfg.turnTimeoutMs,
  env: claudeEnv,
  keys,
  addDirs: agentDirs,
})
// Local models get the same Claude Code (tools, folder, approvals), pointed at LiteLLM's or Ollama's /v1/messages.
const localCli = new ClaudeCli({
  bin: claudeBin,
  role: claudeRole,
  cwd: workDir,
  turnsDir,
  turnTimeoutMs: cfg.turnTimeoutMs,
  env: { ...quiet, ...fleetEnv },
  keys,
  addDirs: agentDirs,
  endpoint: localEndpoint,
})

claudeCli.sweep()

// The same turns through ACP (the Claude ACP adapter driving the same Claude Code): the default. The CLI path
// stays for turns a keeper started on it and for an install that set `claudeAcp: off` (PUT /settings); the
// sessions are the same either way.
const acpOptions = {
  adapter: { bin: process.execPath, args: [adapterEntry()] },
  claudeBin,
  role: claudeRole,
  cwd: workDir,
  turnsDir,
  turnTimeoutMs: cfg.turnTimeoutMs,
  env: claudeAcpEnv,
  keys,
  addDirs: agentDirs,
}
const useAcp = () => claudeOnAcp(settings.get())
// Every runtime's agent turns get the tool-call guard (short names, calls written as text, loops: guarded-turns.ts).
const claudeTurns = new GuardedTurns(new ChosenEngine({ cli: claudeCli, acp: new ClaudeAcp(acpOptions), useAcp }), { toolName: claudeToolName })
// Local models never get a saved Anthropic key: their own environment, not Claude's.
const localWithTools = new ChosenEngine({ cli: localCli, acp: new ClaudeAcp({ ...acpOptions, env: { ...quiet, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...fleetEnv }, endpoint: localEndpoint }), useAcp })

// Codex through its ACP adapter, the same way: on its own models (with its own sign-in) or a local model,
// which it reaches on the Ollama machine directly. Shows in the agent picker when the Codex CLI is installed.
const codexSetup = new AgentCli({ agent: 'codex', find: () => findAgentBin(codexBin, agentsPrefix), prefix: agentsPrefix, env: () => ({ ...process.env, ...codexEnv }) })
const claudeSetup = new AgentCli({ agent: 'claude', find: () => findAgentBin(claudeBin, agentsPrefix), prefix: agentsPrefix, env: () => ({ ...process.env, ...claudeEnv }) })
// Claude's long-lived token for background runs (monitors), in one private file other apps can load too.
const claudeToken = new ClaudeTokenFile(cfg.claudeTokenFile)
const agents = new Agents({
  setups: { claude: claudeSetup, codex: codexSetup },
  installer: new NpmInstall({ prefix: agentsPrefix }),
  // A finished `claude setup-token`: its token goes to the token file before the sign-in counts as done.
  signIn: new CliSignIn({ keep: async (_agent, how, output) => { if (how === 'token') claudeHealth.saveToken(output) } }),
  keys: process.platform === 'darwin' ? new Keychain() : new KeyFile(join(configDir, 'agent-keys.json')),
  keyEnv: { claude: [claudeEnv, claudeAcpEnv], codex: [codexEnv] },
  installed: (agent) => {
    if (agent === 'codex' && ownsShared) quietCodex(cfg.codexHome ?? join(home, '.codex'))
    defaultAssistant()
    bundledSkills()
    shippedRoles()
  },
})
await agents.load()
const codexOptions = {
  adapter: { bin: process.execPath, args: [codexAdapterEntry()] },
  codexBin,
  // Its own MCP servers, cut per turn to the role's (codexRoleConfig).
  mcpServerNames: () => codexContext.mcpServers(),
  env: codexEnv,
  cwd: workDir,
  turnsDir,
  turnTimeoutMs: cfg.turnTimeoutMs,
  keys,
  addDirs: agentDirs,
  // The Assistant on Codex: its persona, from Codex's agents (or Claude Code's until it's mirrored).
  persona: (id: string) => shared.instructions(id),
}
// Codex: its name for an MCP tool isn't pinned down here, so short names aren't rewritten; text calls and loops are caught.
const codexTurns = new GuardedTurns(new CodexAcp(codexOptions), { toolSet })
const trash = new Bin(join(stateDir, 'bin'))
const codexShelf = new CodexShelf({ home, ...(cfg.codexHome ? { codexHome: cfg.codexHome } : {}), bin: codexBin, trash })
const codexContext = new CodexContext({ codexHome: cfg.codexHome ?? join(home, '.codex'), cwd: workDir, skills: () => codexShelf.skills(), persona: (id) => shared.instructions(id) })
const codexLocal = new LocalTurns({
  withTools: new CodexAcp({ ...codexOptions, local: (name) => localModels.ollamaModel(name) }),
  chatOnly: localModels,
  usesTools: (m) => localModels.usesTools(m),
  gate: litellmGate,
  // A small model's window can't hold Codex's whole start-up: start lean, or say what took the room (issue #25).
  fit: new LocalContextFit({
    window: async (name) => {
      const m = await localModels.ollamaModel(name)
      return m ? ollamaApi.contextWindow(m.url, m.tag) : null
    },
    startup: (req) => codexContext.startup(req),
  }),
})

// Skills, agents and MCP servers for both agents (the Skills, Agents and MCP pages).

// Agents added by configuration (issue #20): <config>/agents/<id>.json, through ACP or an adapter plugin in
// <config>/agent-adapters/. Built-in Claude Code and Codex stay as they are and are listed alongside.
const registryEnv: Record<string, string | undefined> = { ...quiet, ...fleetEnv }
const registryPath = () => `${fleetEnv.PATH ?? env.PATH ?? ''}`
const whichCommand = (command: string) => {
  const p = findAgentBin(expandHome(command, home), agentsPrefix, registryPath())
  try {
    if (p) accessSync(p, fsConstants.X_OK)
    return p
  } catch {
    return null
  }
}
const keyValue = (name: string) => keys()[name] ?? process.env[name]
const registry = new AgentRegistry({
  files: new AgentDefinitionFiles({ dir: join(configDir, 'agents'), trash }),
  discovery: new DiscoveryFiles(join(stateDir, 'agent-registry')),
  plugins: new AgentPlugins(join(configDir, 'agent-adapters')),
  which: whichCommand,
  envValue: keyValue,
  // Servers from the MCP list (the MCP page) picked per agent (issue #23).
  mcp: new AgentMcp({
    servers: () => shared.mcpServers(),
    keyValue,
    which: whichCommand,
    probe: (s) => checkMcpServer(s, { baseEnv: { ...process.env, ...registryEnv } }),
  }),
  folder: (path) => {
    const p = resolve(expandHome(path, home))
    try {
      return (p === home || p.startsWith(home + '/')) && statSync(p).isDirectory() ? p : null
    } catch {
      return null
    }
  },
  // Runtimes whose MCP tool names Limeade knows (Gemini CLI, OpenCode: their lean-tools presets) get short names rewritten too.
  guardPlugin: (engine) => new GuardedTurns(engine, { toolSet }),
  acp: (o) => new GuardedTurns(new RegistryAcp({
    def: o.def, bin: o.bin, agentEnv: o.env, ...(o.fixedCwd ? { fixedCwd: o.fixedCwd } : {}), discovered: o.discovered, remember: o.remember, mcp: o.mcp,
    cwd: workDir, turnsDir, turnTimeoutMs: cfg.turnTimeoutMs, env: registryEnv, addDirs: agentDirs,
    // An experiment run gets no keys from Limeade's store: only its own definition's, inside the sandbox.
    ...(o.sandboxed ? { sandboxed: o.sandboxed } : { keys }),
    persona: (id: string) => shared.instructions(id),
    leanDir: join(stateDir, 'runtime-settings'),
  }), { toolName: mcpToolNamer(leanHookOf(o.def, o.discovered())), toolSet }),
  probe: (o) => probeAcp({ ...o, env: { ...process.env, ...registryEnv, ...o.env }, dir: join(stateDir, 'agent-registry') }),
  pluginDir: (id) => {
    const d = join(stateDir, 'agent-registry', 'plugins', id)
    mkdirSync(d, { recursive: true, mode: 0o700 })
    return d
  },
  turnTimeoutMs: cfg.turnTimeoutMs,
  builtIns: async () => [
    { id: 'claude', name: 'Claude Code', installed: !!findAgentBin(claudeBin, agentsPrefix) },
    { id: 'codex', name: 'Codex', installed: !!findAgentBin(codexBin, agentsPrefix) },
  ],
  log: (line) => console.log(line),
})
// Only one hub per home looks after the shared ~/.claude and ~/.codex (the skills name its own `limeade`
// command). A scratch or test hub with its own CONFIG_DIR leaves them alone; give it its own HOME as well.
const ownerFile = join(home, '.config', 'limeade-shared-owner.json')
const owner = sharedOwner(parseOwnerMark(existsSync(ownerFile) ? readFileSync(ownerFile, 'utf8') : null), resolve(configDir), {
  exists: (dir) => existsSync(dir),
  take: env.LIMEADE_SHARED === 'take',
})
const ownsShared = owner.owns
if (owner.claim) {
  mkdirSync(dirname(ownerFile), { recursive: true, mode: 0o700 })
  writeFileSync(ownerFile, JSON.stringify({ configDir: resolve(configDir), at: new Date().toISOString() }), { mode: 0o600 })
}
if (!ownsShared) console.log(`shared skills and agents: another Limeade on this home looks after them (${ownerFile}); this one leaves them alone (LIMEADE_SHARED=take moves them here)`)
const claudeShelf = new ClaudeShelf({ home, bin: acpOptions.claudeBin, trash })
const shared = new SharedConfig({
  claude: claudeShelf,
  codex: codexShelf,
  keys: keyStore,
})

// A fresh install's Assistant (defaults/assistant.md), into every installed agent when none has one yet;
// an Assistant that's there is never replaced. Again after Settings › Agents installs an agent.
const defaultAssistantFile = new URL('../defaults/assistant.md', import.meta.url)
function defaultAssistant() {
  if (!ownsShared) return
  void shared.installDefault(ASSISTANT_ID, readFileSync(defaultAssistantFile, 'utf8'))
    .then((wrote) => wrote.length && console.log(`default Assistant added to ${wrote.join(' and ')}`))
    .catch((err) => console.error(`default Assistant: ${(err as Error).message}`))
}
defaultAssistant()

// This install's `limeade` command (a launcher with its paths and hub filled in), and the skills that
// ship with Limeade (defaults/skills), which tell any agent how to use it. Written on every start, so an
// update brings them up to date; a skill the user changed (and took Limeade's line out of) is kept.
const launcher = join(configDir, 'bin', 'limeade')
mkdirSync(join(configDir, 'bin'), { recursive: true, mode: 0o700 })
writeFileSync(launcher, launcherScript({ node: process.execPath, cli: join(appDir, 'bin', 'limeade.mjs'), hub: `http://127.0.0.1:${port}`, configDir }), { mode: 0o755 })
chmodSync(launcher, 0o755)
const launcherWord = /\s/.test(launcher) ? shellWord(launcher) : displayFolder(home, launcher)
function bundledSkills() {
  if (!ownsShared) return
  const dir = new URL('../defaults/skills/', import.meta.url)
  for (const id of readdirSync(dir)) {
    const text = renderSkill(readFileSync(new URL(`${id}/SKILL.md`, dir), 'utf8'), launcherWord)
    void shared.installSkill(id, text)
      .then((wrote) => wrote && console.log(`skill ${id} added or brought up to date`))
      .catch((err) => console.error(`skill ${id}: ${(err as Error).message}`))
  }
}
bundledSkills()

const localTurns = new LocalTurns({ withTools: localWithTools, chatOnly: localModels, usesTools: (m) => localModels.usesTools(m), gate: litellmGate, toolName: claudeToolName })
// Insights traces (DESIGN-insights.md): one SQLite file here; collectors write through insights.sink.
const insights = (() => {
  let store: TraceStore | null = null
  let problem: string | undefined
  try {
    store = new TraceStore({
      file: join(stateDir, 'traces.db'),
      onFlush: (ids, ended) => {
        insights.flushed(ids)
        if (ended.length) scores.jobsEnded(ended)
      },
    })
  } catch (err) {
    problem = (err as Error).message
    console.error(`traces: can't open traces.db: ${problem}`)
  }
  return new Insights({ store, problem, settings, evalRecords: new EvalRecords(join(stateDir, 'evals')) })
})()
insights.start()
// The text traces point at: chats, brief files and workers' report lines (GET /insights/text, checks, the judge).
const insightsText = new InsightsText({ chat: (id) => conversations.get(id), files: homeFolders, reports: fleet })
// Its collectors: the Assistant's and workers' turns, spawns, reports and monitor runs, plus per-call tokens
// from Claude Code's and Codex's own session files (read only).
const traces = new TraceCollector({
  sink: insights.sink,
  recording: () => insights.settings().recording,
  records: new SessionFiles({ claudeHome: env.CLAUDE_CONFIG_DIR ? expandHome(env.CLAUDE_CONFIG_DIR, home) : join(home, '.claude'), codexHome: cfg.codexHome ?? join(home, '.codex') }),
  log: (line) => console.log(line),
  detail: (id) => {
    // Writes are queued: what this turn just wrote goes in first.
    insights.store().flush()
    return insights.store().traceDetail(id)
  },
})

const conversations = new Conversations({
  // Each session's `limeade` server (the control plane, made below once the workers exist).
  limeadeServer: (c) => limeadeServerFor(c),
  store: new ChatFiles(join(stateDir, 'chats')),
  notices,
  engines: {
    claude: claudeTurns,
    local: localTurns,
    codex: codexTurns,
    codexLocal,
  },
  registry,
  fleet,
  fleetMode,
  claudeVersions,
  defaultChatModel: cfg.defaultChatModel || DEFAULT_ASSISTANT_MODEL,
  inbox: new InboxFile(join(stateDir, 'inbox.json')),
  uploads: new UploadFiles(uploadsDir),
  folders: homeFolders,
  defaultFolder: workDir,
  titler: { claude: claudeCli, local: localModels },
  machineName: cfg.machineName,
  workerTurnTimeoutMs: cfg.workerTurnTimeoutMs,
  ...(cfg.assistantContextCap ? { assistantContextCap: cfg.assistantContextCap } : {}),
  workersNotify: cfg.workersNotify,
  traces,
  monitorPrimer: (id): string | null => monitors.primer(id),
  // What a fresh Assistant session is told besides its recent messages: its handoff note and open items.
  handoffNote: async () => {
    if (!fl.handoff) return null
    const at = statSync(fl.handoff, { throwIfNoEntry: false })?.mtime
    return at ? { path: displayFolder(home, fl.handoff), text: await readFile(fl.handoff, 'utf8'), at: at.toISOString() } : null
  },
  // Jobs and workers, then monitor problems still open (needs the user with its bell item open, or failing
  // again and again), so a fresh session knows them without having been told.
  openItems: async (): Promise<string[]> => [
    ...openItemLines(parseBacklog(await fleet.backlog()), await workers.list()),
    ...monitors.problems((id) => conversations.inboxItems().some((i) => i.kind === 'monitor' && i.monitorId === id)),
  ],
  // How the Assistant reaches its workers, as it's told in its instructions.
  fleetNotes: fl.kind === 'builtin'
    ? { kind: 'builtin', handoff: fl.handoff ? displayFolder(home, fl.handoff) : null }
    : { kind: 'scripts', fleet: displayFolder(home, join(fl.binDir, 'fleet')), fleetDir: displayFolder(home, fl.dir), handoff: fl.handoff && displayFolder(home, fl.handoff) },
})

// Roles (the Agents page's agents), each with a menu of engine+model combos, and the run log of which combo
// did which job. Built-in workers only: a server's own scripts start their workers themselves.
const roles = fl.kind === 'builtin'
  ? new Roles({
      models: () => modelList({ localModels, claudeVersions, codex: codexSetup, claude: claudeSetup, registry }),
      roles: () => shared.agents(),
      menus: new JsonDoc(join(stateDir, 'roles.json')),
      runs: new JsonDoc(join(stateDir, 'runs.json')),
    })
  : null

// Roles that ship with Limeade (defaults/roles), into every installed agent when none has one by that id,
// and kept up to date while they're still Limeade's own; one the user made theirs is never replaced. A role
// that's new here also gets its starting runtime+model combos (src/domain/shipped-roles.ts).
function shippedRoles() {
  if (!ownsShared) return
  const dir = new URL('../defaults/roles/', import.meta.url)
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const id = file.slice(0, -3)
    void shared.installRole(id, readFileSync(new URL(file, dir), 'utf8'))
      .then(async (did) => {
        if (did) console.log(`role ${id} ${did === 'added' ? 'added' : 'brought up to date'}`)
        if (did === 'added' && roles) await roles.seedCombos(id, SHIPPED_ROLE_COMBOS[id] ?? [])
      })
      .catch((err) => console.error(`role ${id}: ${(err as Error).message}`))
  }
}
shippedRoles()

const workers = fl.kind === 'scripts'
  ? new FleetWorkers({ claudeDir: fl.claudeDir, forgetBin: fl.forgetBin, machine: cfg.machineName })
  : new HubWorkers({
      conversations,
      records: fleet,
      machine: cfg.machineName,
      stuckMs: cfg.workerStuckMs,
      hasPersona: async (id, agent) => (agent !== 'claude' ? (await shared.instructions(id)) !== null : shared.hasAgent(id, 'claude')),
      roles,
      engineName: (id) => registry.nameOf(id),
      traces,
      onAssistantModel: cfg.workersOnAssistantModel,
      closeFailed: cfg.routerAssistant,
    })
// The router's classifier model: a runtime + model like a role's combo, set in Settings (ROUTER_MODEL wins).
const routerModel = new RouterModel({
  ...(cfg.routerModel ? { env: cfg.routerModel } : {}),
  settings,
  assistant: () => conversations.get(ASSISTANT_ID),
  catalog: async () => {
    const m = await modelList({ localModels, claudeVersions, codex: codexSetup, claude: claudeSetup, registry })
    return catalogFrom(m.groups, m.agents)
  },
  claude: claudeCli,
  local: localModels,
  engine: (key) => engineOf({ claude: claudeTurns, local: localTurns, codex: codexTurns, codexLocal }, registry, key),
  folder: join(stateDir, 'router-turns'),
})
// The router as a built-in role on the Roles page: its model is routerModel's; his notes go on top of its rules.
const routerRole = new RouterRole({
  settings,
  model: routerModel,
  roles: async () => (await shared.agents()).filter((a) => a.id !== 'assistant').map((a) => a.id),
})
// The live routing as a routing case's replay (docs/designs/routing-misses.md): set when the router is on.
let replayRoute: RouteReplay | null = null
// Every Assistant turn carries what it owes its workers.
if (workers instanceof HubWorkers) {
  const hw = workers
  conversations.setOwed(async () => owedHeader(await hw.owed(), Date.now()))
  // The router Assistant (the default; ROUTER_ASSISTANT=0 turns it off): his messages go straight to the job, no Assistant turn.
  if (cfg.routerAssistant) {
    const router = new AssistantRouter({
      workerChats: () => conversations.workerChats(),
      sendTo: async (chatId, text) => {
        const w = conversations.workerChats().find((c) => c.id === chatId)?.worker
        if (!w) return conversations.send(chatId, text)
        // A finished job he talks to again opens again, in the same conversation; the hub's send keeps it open
        // (a worker the hub was about to close for a passing done stays open for his new message).
        if (w.stopped) await conversations.setWorker(chatId, { ...w, stopped: false })
        return hw.send(w.slug, text)
      },
      lastReport: async (chatId) => {
        const w = conversations.workerChats().find((c) => c.id === chatId)?.worker
        return w ? (await fleet.statusLines(w.slug)).at(-1) ?? null : null
      },
      startWorker: async (o) => {
        const w = await hw.start(o)
        return { slug: w.id, chatId: w.chatId }
      },
      say: (role, text) => conversations.routerSay(role, text),
      reply: (job, text, report, chatId) => conversations.routerReply(job, text, report, chatId),
      toAssistant: (text, note, routerMs) => conversations.routerToAssistant(text, note, routerMs),
      assistantSteerable: () => conversations.assistantSteerable(),
      assistantAsked: (text) => conversations.assistantAskedLast(text),
      home: homedir(),
      listFolder: async (p) => {
        const { readdir, stat } = await import('node:fs/promises')
        return (await stat(p).catch(() => null))?.isDirectory() ? (await readdir(p, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort() : null
      },
      // The Assistant runs on Claude Code: its copy is the one he edits, so its talk rules win over a stale Codex copy.
      assistantRole: () => shared.instructions('assistant', 'claude'),
      // Any runtime + model (app/router-model.ts): ROUTER_MODEL, else Settings, else the Assistant's runtime's smallest.
      classify: (system, prompt) => routerModel.classify(system, prompt),
      dispatch: () => cfg.dispatcher,
      assistantLast: () => conversations.assistantLastReply(),
      routingNotes: () => routerRole.notes(),
      roles: async () => (await shared.agents()).filter((a) => a.id !== 'assistant').map((a) => a.id),
      folder: () => workDir,
      logFile: join(stateDir, 'router-log.jsonl'),
      activity: (s) => conversations.routerStep(s),
    })
    // Worker news the user already saw as its labelled reply (a done whose proof passed, a question, a failure or
    // block it explained) wakes no Assistant turn; stuck, no-proof and approval news still does.
    // (An ask the Assistant started a worker for and must answer itself never showed to him: it still wakes the Assistant.)
    const workerChat = (slug: string) => conversations.workerChats().find((c) => c.worker!.slug === slug)
    await router.restore()
    replayRoute = async (c, notes) => {
      if (c.kind === 'relay') return showsToHim(c.relay?.ownJob ?? false, c.relay?.report ?? null) ? 'user' : 'assistant'
      const jobs = c.jobs.map((j) => ({ chatId: j.id, title: j.title, said: j.said, busy: false, lastReply: j.lastReply, repliedAt: j.repliedAt, ...(j.finished ? { finished: true } : {}), ...(j.assistantJob ? { assistantJob: true } : {}) }))
      // In dispatch mode a message may split: each part's place, joined with " + ".
      const parts = await router.plan(c.message, jobs, null, { assistantAsked: c.assistantAsked, ...(notes !== undefined ? { notes: cleanNotes(notes) } : {}) })
      return parts.map(({ d }) => d.route.kind === 'job' || d.route.kind === 'move' ? `job:${jobs.find((j) => j.chatId === (d.route as { chatId: string }).chatId)?.title ?? '?'}` : d.route.kind).join(' + ')
    }
    conversations.setRouter((text, replyTo) => router.handle(text, { replyTo }), (e) => {
      const chat = workerChat(e.slug)
      return !!chat && sawAsReply(e, router.ownJob(chat), CLOSES)
    }, (e) => {
      const chat = workerChat(e.slug)
      return !!chat && forAssistantOnly(e, router.ownJob(chat))
    })
    conversations.on('message', ({ chatId, message }: { chatId: string; message: Message }) => {
      if (chatId === 'assistant') return
      const chat = conversations.workerChats().find((c) => c.id === chatId)
      if (chat) void router.mirror(chat, message)
    })
  }
}

// Monitors: recurring agent jobs, each run one turn on the Assistant's agent and model (like its workers).
// Failed and needs-you runs become a bell item and notification that open the monitor's thread at the run.
const monitors = new Monitors({
  store: new MonitorFiles(join(stateDir, 'monitors')),
  turns: new AgentMonitorTurns({
    engines: { claude: claudeTurns, local: localTurns, codex: codexTurns, codexLocal },
    registry,
    assistant: () => conversations.get(ASSISTANT_ID),
    claudeEnv: () => claudeToken.env(),
  }),
  // Each monitor's thread (its runs and his replies) is a chat of its own, apart from the Assistant's.
  threads: {
    create: (o) => conversations.createMonitorThread(o),
    addRun: (id, messages, session) => conversations.addMonitorRun(id, messages, session),
    update: (id, o) => conversations.updateMonitorThread(id, o),
    remove: (id) => conversations.remove(id),
    messages: (id) => conversations.monitorThreadMessages(id),
  },
  checks: new ShellCheck({ env: () => ({ ...process.env, ...fleetEnv, ...keys() }) }),
  alert: (id, a) => conversations.monitorAlert(id, a),
  resolveFolder: (path) => homeFolders.resolve(path),
  defaultFolder: workDir,
  hasAgent: async (id) => (await shared.hasAgent(id, 'claude')) || (await shared.instructions(id)) !== null,
  authFailed: (m) => void claudeHealth.reported('background', { what: `Monitor "${m.name}"`, monitorId: m.id }),
  traces,
  // Each run (and its thread) reports with the worker's tools; what needs the Assistant becomes an event.
  controlServer: (id, chatId) => limeadeServerFor({ kind: 'monitor', slug: id, chatId }),
  tell: (slug, kind, text) => fleet.addEvent(slug, kind, text),
  statusLines: (slug) => fleet.statusLines(slug),
  runsOn: () => {
    const a = conversations.get(ASSISTANT_ID)
    return { agent: a.agent ?? 'claude', model: a.model, effort: a.effort }
  },
})

// Claude's sign-in and token: checked now and then, and whenever something fails on them. When one stops
// working, one bell item and notification (straight from the hub); when it's back, failed monitors run again.
const claudeHealth = new ClaudeHealth({
  probe: new ClaudeProbe({ bin: () => findAgentBin(claudeBin, agentsPrefix) ?? claudeBin, env: () => ({ ...process.env, ...claudeEnv }) }),
  tokenFile: claudeToken,
  store: new JsonDoc(join(stateDir, 'claude-health.json')),
  bell: { signIn: (a) => conversations.signInAlert(a), remind: (t, b) => conversations.remind(t, b) },
  retryMonitor: (id) => monitors.retry(id),
  news: (text) => fleet.addEvent('claude-sign-in', 'reported', text),
})
// A chat turn on Claude's own models that failed on the login.
conversations.on('turn_failed', ({ chatId, model, error }: { chatId: string; model: string; error: string }) => {
  if (parseModelId(model)?.engine === 'claude' && isAuthFailure(error)) void claudeHealth.reported('login', { what: chatId === ASSISTANT_ID ? 'The Assistant' : 'A chat' })
})
// Signed in again (or a new token): check now, so the bell clears and failed runs go again.
agents.on('signed-in', ({ agent }: { agent: string }) => {
  if (agent === 'claude') void claudeHealth.check()
})
// Insights checks, the judge and thumbs (DESIGN-insights.md §12): checks run as jobs end; the judge runs on
// the user's own engine, only where asked; failing checks the user wants to hear about go to the bell.
const scores = new Scorecards({
  store: () => insights.store(),
  doc: new JsonDoc(join(stateDir, 'insights-checks.json')),
  text: insightsText,
  oneShot: { claude: claudeCli, local: localModels },
  judgeModels: async () => {
    const list = await modelList({ localModels, claudeVersions, codex: codexSetup, claude: claudeSetup, registry })
    const claudeOk = list.agents.claude?.installed !== false && list.agents.claude?.signedIn !== false
    return list.groups
      .filter((g) => (g.engine === 'claude' && claudeOk) || (g.engine === 'local' && g.online))
      .flatMap((g) => g.models.map((m) => ({ id: m.id, label: g.engine === 'local' ? `${m.label} · ${g.title}` : m.label, local: g.engine === 'local' })))
  },
  // Experiment runs are scored like jobs but never ring the bell: the experiment itself says how they did.
  bell: (traceId, a) => (traceId.startsWith('exp:') ? Promise.resolve() : conversations.checkAlert(traceId, a)),
  authFailed: () => void claudeHealth.reported('login', { what: 'The Insights judge' }),
  changed: (traceId) => insights.flushed([traceId]),
})
scores.start()
// Insights › Experiments: re-runs of a job in a throwaway copy inside the engine's own OS sandbox. Only the CLI
// engines (never an ACP route): Claude Code's, and Codex's started directly, take the sandbox settings.
// An added ACP agent's run has its whole process inside Limeade's own sandbox instead (bubblewrap / Seatbelt).
const acpSandbox = new AcpSandbox({ home, env: { PATH: registryPath(), LANG: env.LANG, TERM: env.TERM, TZ: env.TZ, USER: env.USER, LOGNAME: env.LOGNAME, SHELL: env.SHELL }, log: (line) => console.error(line) })
const codexRun = { codexBin, codexHome: cfg.codexHome ?? join(home, '.codex'), persona: (id: string) => shared.instructions(id), keyEnv: () => codexEnv }
const experiments = new Experiments({
  doc: new JsonDoc(join(stateDir, 'experiments.json')),
  // Outside the state folder (a run can't read that), one folder per hub so two hubs never clean up each other's.
  dir: join(tmpdir(), `limeade-experiments-${createHash('sha256').update(stateDir).digest('hex').slice(0, 10)}`),
  denyRead: [stateDir, configDir],
  home,
  env: process.env,
  trace: (id) => insights.store().traceDetail(id),
  jobs: (q) => insights.store().traces({ kind: 'job', q, limit: 100 }).traces,
  chat: (id) => {
    try {
      const c = conversations.get(id)
      return c.worker && c.where?.folder ? { folder: c.where.folder, agent: c.agent ?? 'claude', model: c.model, effort: c.effort } : null
    } catch {
      return null
    }
  },
  text: (ref) => insightsText.find(ref),
  engines: {
    claude: claudeCli,
    local: localCli,
    codex: new CodexExec(codexRun),
    codexLocal: new CodexExec({ ...codexRun, local: (name) => localModels.ollamaModel(name) }),
  },
  agents: {
    problem: async (id) => (await acpSandbox.problem()) ?? registry.experimentProblem(id),
    engine: (id, runDir) => registry.experimentEngine(id, (o) => acpSandbox.open({ ...o, runDir })),
    kill: async (handle) => {
      const id = (await registry.list()).find((a) => !a.builtIn && handle.startsWith(registryHandlePrefix(a.id)))?.id
      const engine = id ? await registry.engine(id) : null
      const ctl = new AbortController()
      ctl.abort()
      await engine?.reattach?.(handle, { prompt: '', history: [], model: '', effort: 'low', mode: 'acceptEdits', sessionId: null, signal: ctl.signal, onEvent: () => {} })
    },
  },
  hasRole: (id) => shared.hasAgent(id, 'claude'),
  roleFile: {
    read: async (id) => (await shared.read('agent', id)).content,
    write: async (id, text) => void (await shared.save('agent', id, text)),
  },
  workspace: new GitRunWorkspace(),
  sandbox: new OsSandboxCheck(),
  collector: traces,
  scores,
  oneShot: claudeCli,
  judgeModel: async () => {
    const j = await scores.judgeInfo()
    return j.settings.model ?? j.default
  },
  models: async () => {
    const m = await modelList({ localModels, claudeVersions, codex: codexSetup, claude: claudeSetup, registry })
    return m.groups.flatMap((g) => g.models.filter((x) => !x.chatOnly).map((x) => ({ id: x.id, label: x.label, available: g.online })))
  },
  roles: async () => (await shared.agents()).map((a) => ({ id: a.id, name: a.name })),
  skills: async () => (await shared.items()).skill.map((x) => x.id),
  notify: (title, body) => void conversations.remind(title, body).catch(() => undefined),
  log: (line) => console.error(line),
})
void experiments.start().catch((err) => console.error(`experiments: ${(err as Error).message}`))

// The Playground: test chats with one agent, its skills and MCP servers switched per test, each in a scratch
// copy inside the engine's OS sandbox; and its Assistant panel, which makes and changes skills.
const playgroundDir = join(tmpdir(), `limeade-playground-${createHash('sha256').update(stateDir).digest('hex').slice(0, 10)}`)
const playground = new Playground({
  doc: new JsonDoc(join(stateDir, 'playground.json')),
  dir: playgroundDir,
  home,
  env: process.env,
  denyRead: [stateDir, configDir],
  // The provider set up for Claude Code there (a gateway, Bedrock, Vertex) reaches its sandboxed turns too.
  claudeSettings: async () => JSON.parse(await readFile(join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'), 'utf8').catch(() => 'null')),
  engines: async () => (roles ? roles.engines() : []),
  agents: async () => (await claudeShelf.agents()).map((a) => ({ id: a.id, markdown: a.markdown ?? '' })),
  skills: async () => Promise.all((await claudeShelf.skills()).map(async (s) => ({
    id: s.id,
    content: await readFile(join(s.realPath, 'SKILL.md'), 'utf8').catch(() => ''),
    folder: s.realPath,
    editable: !s.plugin,
  }))),
  mcps: async () => (await shared.mcpServers()).map((m) => ({ id: m.id, server: m.server, description: m.description })),
  keyValue,
  measureMcp: async (id, server) => {
    const keys = Object.fromEntries(keysUsed(server).map((k) => [k, keyValue(k)]))
    const filled = fillKeys([toAcpMcp(id, server, whichCommand(String(server.command ?? '')) ?? undefined)], keys)
    if (filled.missing.length) return null
    const tools = await listMcpTools(filled.servers[0] as AcpMcpServer, { baseEnv: { ...process.env, ...registryEnv } })
    return tools ? Math.ceil(JSON.stringify(tools).length / 3) : null
  },
  saveSkill: async (id, content, isNew) => void (await shared.save('skill', id, content, isNew)),
  claudeContext: (req) => claudeCli.contextUsage(req),
  engineWindows: async () => Object.fromEntries(Object.entries(codexWindows(await codexModels(codexBin)({ ...process.env, ...codexEnv }))).map(([slug, w]) => [`codex:${slug}`, w])),
  folders: new PlaygroundFolderFiles(playgroundDir),
  sandbox: new OsSandboxCheck(),
  turnEngines: {
    claude: claudeCli,
    local: localCli,
    codex: new CodexExec(codexRun),
    codexLocal: new CodexExec({ ...codexRun, local: (name) => localModels.ollamaModel(name) }),
  },
  acp: {
    problem: async (id) => (await acpSandbox.problem()) ?? registry.experimentProblem(id),
    engine: (id, runDir) => registry.experimentEngine(id, (o) => acpSandbox.open({ ...o, runDir })),
    takesInstructions: (id) => registry.takesInstructions(id),
  },
  log: (line) => console.error(line),
})
void playground.sweep().catch(() => undefined)
claudeHealth.on('claude_health', (h: { login?: { state?: string } }) => {
  if (h?.login?.state === 'ok') scores.retry()
})
if (cfg.claudeCheckMs > 0) claudeHealth.start(cfg.claudeCheckMs)

// Limeade (browser): Cloudflare Access sign-in when the server has it, else the browser on this computer; Web Push.
const access = cfg.access
  ? createAccessCheck({
      ...cfg.access,
      fetchCerts: async (url) => (await fetch(url, { signal: AbortSignal.timeout(8000) })).json() as Promise<{ keys?: any[] }>,
    })
  : null
const vapid = await vapidKeys(join(configDir, 'vapid.json'))
const subscribers = new SubscriberFile(join(stateDir, 'push-subscribers.json'))
const watchers = new ChatWatchers()
const pushOut = new PushOut(subscribers, webPushSender({ subject: cfg.pushSubject, keys: vapid }), console.log, (chatId) => watchers.anyWatching(chatId, Date.now()))
conversations.on('notice', (n) => void pushOut.notice(n))
conversations.on('approval', (a: { id: string; chatId: string }) => traces.approval(a.chatId, a.id))
conversations.on('approval_done', (a: { id: string; decision: string }) => traces.approvalDone(a.id, a.decision))

// The control-plane MCP (POST /mcp): one `limeade` server for every session the hub starts, the Assistant's
// toolset or a worker's, picked by the token in its server entry. Built-in workers only.
const control = workers instanceof HubWorkers
  ? new ControlPlane({
      tokens: new ControlTokens(join(configDir, 'control-secret')),
      workers,
      records: fleet,
      monitors,
      roles,
      runtimes: registry,
      home,
      verdict: (w, outcome) => void roles?.verdict(w, outcome),
      relay: { node: process.execPath, script: join(appDir, 'bin', 'limeade-mcp.mjs'), hub: `http://127.0.0.1:${port}` },
      assistantChat: ASSISTANT_ID,
      // Proof on done: checked by this code before a done is recorded.
      proof: new ProofChecker({ home, shared: cfg.proofDirs, tmp: [...new Set(['/tmp', tmpdir()])], run: runCheck }),
    })
  : null
/** The `limeade` server entry each runtime adapter adds to a session (null: none). */
const limeadeServerFor: LimeadeServerFor = (c) => control?.serverFor(c) ?? null
// Monitors start once the control plane exists: their runs get its tools.
await monitors.load()
monitors.start()

// The Slack bridge (Settings › Slack, off by default): the Assistant chat mirrored into a Slack channel. Its tokens
// are in a secret store of their own (never handed to agents, unlike the MCP keys).
const slackSecrets: SecretStore = process.platform === 'darwin' ? new Keychain() : new KeyFile(join(configDir, 'slack-keys.json'))
const slackTokens = async () => Object.fromEntries(await Promise.all(Object.values(SLACK_SECRETS).map(async (n) => [n, await slackSecrets.get(n)] as const)))
let slackNow = slackSettings(settings.get(), await slackTokens())
const slackBridge = new SlackBridge({
  chat: bridgedAssistant(conversations),
  store: new JsonDoc<BridgeState>(join(stateDir, 'slack-bridge.json')),
  slack: (s) => new SlackWeb({ botToken: s.botToken, appToken: s.appToken, channel: s.channel, sessionFile: s.sessionFile.replace(/^~(?=\/)/, home), log: (line) => console.log(line) }),
  home,
  log: (line) => console.log(line),
})
await slackBridge.apply(slackNow)

// Routing misses (docs/designs/routing-misses.md): tagged in Insights from the router log and chats every 10 minutes.
const routingMisses = new RoutingMisses({
  logFile: join(stateDir, 'router-log.jsonl'),
  chatsDir: join(stateDir, 'chats'),
  recordsDir: join(stateDir, 'routing-misses'),
  casesDir: join(stateDir, 'evals', 'routing-cases'),
  keep: (r) => {
    try {
      insights.store().addRoutingMiss(r)
      insights.emit('insights', { at: Date.now(), traces: [] })
    } catch {}
  },
  replay: replayRoute,
})
if (cfg.routerAssistant) routingMisses.start()

createHub({
  control,
  slack: {
    settings: () => slackNow,
    status: () => slackBridge.status(),
    change: async (patch) => {
      for (const [k, v] of Object.entries(patch.settings)) await settings.set(k, v)
      for (const [k, v] of Object.entries(patch.secrets)) await (v ? slackSecrets.set(k, v) : slackSecrets.remove(k))
      slackNow = slackSettings(settings.get(), await slackTokens())
      await slackBridge.apply(slackNow)
    },
  },
  access,
  devLogin: cfg.devLogin,
  trustedHosts: cfg.trustedHosts,
  machineName: cfg.machineName,
  ollama: lm.kind === 'ollama'
    ? {
        url: ollamaAt,
        setUrl: async (url) => {
          await settings.set('ollamaUrl', url)
          void machineModels.sync().catch(() => undefined)
        },
      }
    : null,
  webDir: cfg.webDir,
  voice: new FirstReadyVoice([new KokoroVoice({ dir: cfg.voiceDir }), new PiperVoice({ dir: cfg.voiceDir })]),
  push: { publicKey: vapid.publicKey, subscribers, out: pushOut, watchers },
  key,
  conversations,
  notices,
  fleetMode,
  localModels,
  machineModels,
  claudeVersions,
  codex: codexSetup,
  claude: claudeSetup,
  agents,
  registry,
  settings,
  router: cfg.routerAssistant ? routerModel : null,
  routerRole: cfg.routerAssistant ? routerRole : null,
  folders: homeFolders,
  files: homeFolders,
  defaultFolder: workDir,
  oneShot: { claude: claudeCli, local: localModels },
  workers,
  roles,
  monitors,
  boards: new InsightsBoards({ doc: new JsonDoc(join(stateDir, 'insights-boards.json')) }),
  claudeHealth,
  insights,
  routingMisses,
  scores,
  experiments,
  playground,
  text: insightsText,
  shared,
  toolbox: toolboxKey ? { url: cfg.toolboxUrl, key: toolboxKey } : null,
  version,
  build: readBuildInfo(appDir, version),
}).listen(port, '127.0.0.1', () => console.log(`Limeade on http://localhost:${port}`))

// Stopping (a deploy restarts the hub): Claude Code turns run on in their keepers and the next hub picks
// them up (the unit's KillMode=process leaves them alone); anything else saves what it had.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    console.log(`${sig}: handing running turns to the next hub`)
    void Promise.race([slackBridge.stop().then(() => conversations.close()), new Promise((r) => setTimeout(r, 10_000))]).finally(() => {
      scores.stop()
      routingMisses.stop()
      insights.stop()
      process.exit(0)
    })
  })
}

// The local-model list follows what the machines have (e.g. a model added or removed outside Limeade). With
// LiteLLM the server's unit turns this on (a dev copy must not restart the live LiteLLM by just starting);
// straight to Ollama there's nothing to restart, so it looks every minute.
const syncModels = () => void machineModels.sync().catch((err) => console.error(`local models sync failed: ${(err as Error).message}`))
if (lm.kind === 'litellm' ? lm.sync : true) syncModels()
if (lm.kind === 'ollama') setInterval(syncModels, 60_000)

// Fleet events: same 10 s rhythm as fleet-rewake; acts only while the fleet mode is "app". Built-in workers'
// reports become events here first. A new event (a worker's report through its tools, a turn that ended
// without one) is handed over at once instead of up to a tick later; the tick stays as the fallback.
let checking = false
let again = false
const fleetTick = async () => {
  if (checking) {
    again = true
    return
  }
  checking = true
  try {
    do {
      again = false
      if (workers instanceof HubWorkers) await workers.watch()
      await conversations.checkFleet()
    } while (again)
  } catch (err) {
    console.error(`fleet check failed: ${(err as Error).message}`)
  } finally {
    checking = false
  }
}
fleet.onEvent = () => void setTimeout(fleetTick, 100)
setInterval(fleetTick, cfg.fleetPollMs)
