// HTTP edge, the phone's one front door: key check and limits, chats, the Assistant, approvals,
// the live stream (SSE) and the Toolbox proxy.

import { createReadStream, promises as fs } from 'node:fs'
import { extname } from 'node:path'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { ASSISTANT_ID } from '../domain/chat.ts'
import { isFleetMode } from '../domain/fleet.ts'
import { owedLine } from '../domain/owed.ts'
import { FailedAuthBan, SlidingWindowLimit, keyMatches } from '../domain/limits.ts'
import { HubError, type Conversations } from '../app/conversations.ts'
import type { AgentSetup, FleetModeStore, HomeFiles, HomeFolders, KeyValue, LocalModels, NoticeLog, OneShot, Voice, WorkerSource } from '../ports.ts'
import { displayFolder, machines, recentFolders, sourceRef } from '../domain/places.ts'
import { fileProblemPage, isText, sourcePage } from './file-pages.ts'
import { draftPrompt, isToolKind, parseDraft } from '../domain/toolbox-draft.ts'
import type { AccessCheck } from '../domain/access.ts'
import { ollamaUrl } from '../domain/local-models.ts'
import { isSubscription, kindsFrom } from '../domain/push.ts'
import type { PushOut } from '../app/push.ts'
import type { BuildInfo } from './build-info.ts'
import type { ChatWatchers } from '../domain/chat-watch.ts'
import type { SubscriberFile } from './web-push.ts'
import { isWebFile, sendWebFile } from './web-files.ts'
import { isEffort } from '../domain/chat.ts'
import { parseModelId } from '../domain/models.ts'
import { modelList } from '../app/model-list.ts'
import type { Roles } from '../app/roles.ts'
import type { RouterModel } from '../app/router-model.ts'
import type { RouterRole } from '../app/router-role.ts'
import { ExperimentError } from '../domain/experiments.ts'
import type { Experiments } from '../app/experiments.ts'
import { MAX_FILE_BYTES, isPreviewableImage, type StoredAttachment } from '../domain/attachments.ts'
import type { MachineModels } from '../app/machine-models.ts'
import type { Agents } from '../app/agents.ts'
import type { AgentEntry, AgentRegistry } from '../app/agent-registry.ts'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { SpeechTexts } from '../domain/speech.ts'
import type { ClaudeHealth } from '../app/claude-health.ts'
import type { SharedConfig } from '../app/shared-config.ts'
import type { Monitors } from '../app/monitors.ts'
import type { ControlPlane } from '../app/control-plane.ts'
import { InsightsUnavailable, type Insights } from '../app/insights.ts'
import type { RoutingMisses } from '../app/routing-misses.ts'
import { traceBatch } from '../domain/trace-batch.ts'
import { QueryError, VIEWS, VIEW_NAMES, MEASURE_FNS, groupByFields, parseSince } from '../domain/traces.ts'
import { spawnedHops, turnTiming } from '../domain/turn-timing.ts'
import type { InsightsBoards } from '../app/insights-boards.ts'
import type { Scorecards } from '../app/insights-scores.ts'
import { claudeOnAcp } from './engine-choice.ts'
import { parseTextRef } from '../domain/trace-text.ts'
import { InsightsText } from '../app/insights-text.ts'
import { PlaygroundError, type Playground } from '../app/playground.ts'
import { slackSettingsPatch, slackSettingsShown } from '../domain/slack.ts'

export interface HttpOptions {
  key: string
  conversations: Conversations
  notices: NoticeLog
  fleetMode: FleetModeStore
  localModels: LocalModels
  /** Add and remove models on the Ollama machines. */
  machineModels?: MachineModels | null
  claudeVersions: KeyValue
  /** Codex, when this hub can run it: whether it's installed and signed in (for the agent picker). */
  codex?: AgentSetup | null
  /** Claude Code: whether it's installed and signed in. Without it the hub takes Claude as ready. */
  claude?: AgentSetup | null
  /** Settings › Agents: install, sign in, API keys. */
  agents?: Agents | null
  /** Agents added by configuration (issue #20). */
  registry?: AgentRegistry | null
  /** Hub settings (claudeAcp: 'off' runs Claude through the CLI instead of ACP; no longer in the app). */
  settings?: KeyValue | null
  /** Settings › Slack: the Slack bridge's settings, whether it works, and a change to them (stored, then the bridge restarts). */
  slack?: {
    settings(): import('../domain/slack.ts').SlackSettings
    status(): { on: boolean; problem: string | null; lastOk: string | null }
    change(patch: { settings: Record<string, string>; secrets: Record<string, string> }): Promise<void>
  } | null
  /** The router's classifier model (Settings › Assistant); null when the router is off. */
  router?: Pick<RouterModel, 'view' | 'set'> | null
  /** The router as a built-in role on the Roles page (its notes); null when the router is off. */
  routerRole?: Pick<RouterRole, 'view' | 'setNotes'> | null
  toolbox: { url: string; key: string } | null
  /** Skills, agents and MCP servers for Claude Code and Codex together; served here instead of by Toolbox. */
  shared?: SharedConfig | null
  workers: WorkerSource
  /** The control-plane MCP (POST /mcp), for the sessions the hub starts. */
  control?: Pick<ControlPlane, 'caller' | 'rpc'> | null
  /** Roles' engine+model menus and the run log (built-in workers). */
  roles?: Roles | null
  /** Recurring, unattended agent jobs (the Monitors page). */
  monitors?: Monitors | null
  /** Traces, boards and queries behind Debug mode (DESIGN-insights.md). */
  insights?: Insights | null
  /** Routing misses: tagged from the router log, their cases and the replay (docs/designs/routing-misses.md). */
  routingMisses?: RoutingMisses | null
  /** Checks, judge scores and thumbs (DESIGN-insights.md §12). */
  scores?: Scorecards | null
  /** Insights › Experiments (DESIGN-experiments.md). */
  experiments?: Experiments | null
  /** The Playground: test chats with an agent, and its Assistant panel (docs/designs/playground-api.md). */
  playground?: Playground | null
  /** The text traces point at (defaults to chats and home files; the hub adds worker reports). */
  text?: InsightsText | null
  /** Insights boards (the Insights page, `limeade insights board`). */
  boards?: InsightsBoards | null
  /** Whether Claude's sign-in and background token work (Settings, the bell). */
  claudeHealth?: ClaudeHealth | null
  /** Folders a plain chat can work in (under home on this box). */
  folders?: HomeFolders | null
  /** Files under home that a reply links to (a diagram, a page), opened from the link. */
  files?: HomeFiles | null
  defaultFolder?: string
  /** Browser sign-in through Cloudflare Access (Limeade). Scripts keep using the bearer key. */
  access?: AccessCheck | null
  /** Local development only: requests from this machine (not through the tunnel) count as the owner. */
  devLogin?: boolean
  /** Straight to one Ollama (no LiteLLM): its address, changed in Settings. */
  ollama?: { url(): string; setUrl(url: string): Promise<void> } | null
  /** This computer's name (Settings, the chat's "where"). */
  machineName?: string
  /** Names besides localhost this computer's page is reached by (a Tailscale name), when there's no Access. */
  trustedHosts?: readonly string[]
  /** Limeade's static files. */
  webDir?: string | null
  /** Web Push for Limeade. */
  push?: { publicKey: string; subscribers: SubscriberFile; out: PushOut; watchers?: ChatWatchers } | null
  /** Reads replies aloud as audio the page plays (the speaker button); without it the browser's own voice reads. */
  voice?: Voice | null
  /** Models for Toolbox drafts with a chosen model. */
  oneShot: { claude: OneShot; local: OneShot }
  version: string
  /** The running build (version, and commit and date from a git checkout), shown at the bottom of Settings. */
  build?: BuildInfo
  now?: () => number
  log?: (line: string) => void
  heartbeatMs?: number
  maxStreams?: number
  turnsPerHour?: number
  uploadsPerHour?: number
}

const SMALL = 64 * 1024
/** POST /insights/spans: up to 1000 small items. */
const SPANS_BODY_MAX = 2 * 1024 * 1024
/** An eval run's row and full record (its transcript can be long). */
const EVAL_BODY_MAX = 4 * 1024 * 1024
const TOOLBOX_BODY_MAX = 2 * 1024 * 1024

function givenKey(req: IncomingMessage): string | undefined {
  return /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]
}

export function createHub(o: HttpOptions): Server {
  const now = o.now ?? Date.now
  const log = o.log ?? ((l: string) => console.log(l))
  const heartbeatMs = o.heartbeatMs ?? 20_000
  const bans = new FailedAuthBan({ maxFails: 5, windowMs: 60_000, banMs: 15 * 60_000, now })
  const turns = new SlidingWindowLimit({ max: o.turnsPerHour ?? 200, windowMs: 3_600_000, now })
  const uploads = new SlidingWindowLimit({ max: o.uploadsPerHour ?? 120, windowMs: 3_600_000, now })
  const streams = new Set<ServerResponse>()
  const speech = new SpeechTexts({ newId: randomUUID, now })
  const readAloud = new SlidingWindowLimit({ max: 300, windowMs: 3_600_000, now })
  let speaking = 0
  const c = o.conversations
  const text = o.text ?? new InsightsText({ chat: (id) => c.get(id), files: o.files })

  for (const ev of ['message', 'delta', 'live', 'step', 'busy', 'activity', 'approval', 'approval_done', 'notice', 'chat', 'inbox']) {
    c.on(ev, (data) => broadcast(ev, data))
  }
  for (const ev of ['pull', 'local_models']) o.machineModels?.on(ev, (data) => broadcast(ev, data))
  o.agents?.on('agents', (data) => broadcast('agents', data))
  o.monitors?.on('monitors', (data) => broadcast('monitors', data))
  o.roles?.on('roles', (data) => broadcast('roles', data))
  o.claudeHealth?.on('claude_health', (data) => broadcast('claude_health', data))
  o.insights?.on('insights', (data) => broadcast('insights', data))
  o.experiments?.on('experiment', (data) => broadcast('experiment', data))
  o.playground?.on('playground', (data) => broadcast('playground', data))

  /** What Settings shows besides notifications: this computer's name, the Ollama address (when it's used directly). */
  function hubSettings() {
    return {
      claudeAcp: claudeOnAcp(o.settings?.get() ?? {}),
      machine: o.machineName ?? 'This computer',
      // No Cloudflare Access: Limeade is only on this computer, and phone access is the user's own setup.
      localOnly: !o.access,
      // His messages to the Assistant go through the router first (the app shows it reading one at once).
      router: !!o.router,
      build: o.build ?? { version: o.version },
      ...(o.ollama ? { ollamaUrl: o.ollama.url() } : {}),
      ...(o.insights ? traceFields(o.insights) : {}),
      // Whether each Slack token is set, never the token.
      ...(o.slack ? { slack: { ...slackSettingsShown(o.slack.settings()), ...o.slack.status() } } : {}),
    }
  }

  return createServer(async (req, res) => {
    const started = now()
    const url = new URL(req.url ?? '/', 'http://hub')
    const route = url.pathname
    // Routes and timings only; never bodies, headers or keys.
    res.on('close', () => log(`${req.method} ${redact(route)} ${res.statusCode} ${now() - started}ms`))
    try {
      if (req.method === 'GET' && route === '/health' && !req.headers['cf-connecting-ip']) return json(res, 200, { ok: true })
      // Limeade's page and files hold nothing private.
      if (req.method === 'GET' && o.webDir && isWebFile(route)) return await sendWebFile(res, o.webDir, route)
      const client = String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '?')
      // Scripts and the old app: the bearer key. The right key always gets in (a home network shares one
      // IP with stale clients); wrong keys are counted, and a client with too many gets 429 while banned.
      // Browsers: a valid Cloudflare Access token for the user's email.
      const bearer = givenKey(req)
      // The control-plane MCP: a session's own token (never the app key) says who is calling.
      if (route === '/mcp' && o.control) {
        if (req.method !== 'POST') return json(res, 405, { error: 'POST JSON-RPC here' })
        const caller = bearer !== undefined ? o.control.caller(bearer) : null
        if (!caller) {
          if (bans.isBanned(client)) throw new HubError(429, 'Too many failed attempts; try later')
          bans.recordFailure(client)
          throw new HubError(401, 'Bad or missing control-plane token')
        }
        const out = await o.control.rpc(caller, await readJson(req, SMALL))
        if (out === null) {
          res.writeHead(202).end()
          return
        }
        return json(res, 200, out)
      }
      if (bearer !== undefined) {
        if (!keyMatches(bearer, o.key)) {
          if (bans.isBanned(client)) throw new HubError(429, 'Too many failed attempts; try later')
          bans.recordFailure(client)
          throw new HubError(401, 'Bad or missing key')
        }
      } else if ((o.devLogin || !o.access) && isLocalDevRequest(req, o.access ? [] : o.trustedHosts)) {
        // The browser on this computer (no Cloudflare Access in front): the page is only on 127.0.0.1.
        if (req.method !== 'GET' && req.headers.origin && !sameOrigin(req)) throw new HubError(403, 'Wrong origin')
      } else {
        const email = o.access ? await o.access.emailFor(req.headers) : null
        if (!email) throw new HubError(401, o.access ? 'Sign in through Cloudflare Access' : 'Open Limeade on the computer it runs on')
        // Cookie-authenticated changes must come from this site's own pages.
        if (req.method !== 'GET' && req.headers.origin && !sameOrigin(req)) throw new HubError(403, 'Wrong origin')
      }
      const parts = route.split('/').filter(Boolean)
      const m = req.method

      if (m === 'GET' && route === '/health') return json(res, 200, { ok: true })
      if (m === 'GET' && route === '/status') {
        return json(res, 200, { version: o.version, fleetMode: await o.fleetMode.get(), busy: c.busyChats() })
      }
      if (m === 'GET' && route === '/models') return json(res, 200, await modelList(o))
      // Roles (markdown agents), the runtimes that run them and the models in each: a role's combos menu.
      // /engines is the older name of /runtimes; the reply keeps its "engines" key so old clients still read it.
      if (m === 'GET' && (route === '/runtimes' || route === '/engines')) return json(res, 200, { engines: await need(o.roles).engines() })
      if (parts[0] === 'roles') {
        const r = need(o.roles)
        if (parts.length === 1 && m === 'GET') return json(res, 200, { roles: await r.list() })
        const id = parts[1] ? pathPart(parts[1]) : ''
        if (parts.length === 2 && m === 'GET') return json(res, 200, await r.get(id))
        if (parts.length === 3 && parts[2] === 'combos' && m === 'PUT') {
          return json(res, 200, await r.setCombos(id, (await readJson(req, SMALL)).combos))
        }
      }
      // The run log: which combo did which job, and how it went.
      if (parts[0] === 'runs') {
        const r = need(o.roles)
        if (parts.length === 1 && m === 'GET') {
          const q = url.searchParams
          const f = (k: string) => q.get(k) || undefined
          return json(res, 200, r.runs({ role: f('role'), engine: f('runtime') ?? f('engine'), model: f('model'), outcome: f('outcome'), limit: Number(q.get('limit')) || undefined }))
        }
        if (parts.length === 2 && m === 'PATCH') return json(res, 200, r.verdict(pathPart(parts[1]!), (await readJson(req, SMALL)).outcome))
        if (parts.length === 2 && m === 'GET') {
          const run = r.run(pathPart(parts[1]!))
          if (!run) throw new HubError(404, 'No such run')
          return json(res, 200, run)
        }
      }
      if (parts[0] === 'agents') {
        const a = o.agents
        if (!a) throw new HubError(503, 'Agent setup is not on this hub')
        const agent = parts[1] ? pathPart(parts[1]) : undefined
        if (parts.length === 1 && m === 'GET') return json(res, 200, { agents: await a.list() })
        if (parts.length === 2 && m === 'GET') return json(res, 200, await a.get(agent))
        if (parts.length === 3 && parts[2] === 'install' && m === 'POST') return json(res, 202, await a.install(agent))
        if (parts.length === 3 && parts[2] === 'sign-in' && m === 'POST') return json(res, 200, await a.startSignIn(agent, (await readJson(req, 1024)).how))
        if (parts.length === 3 && parts[2] === 'sign-in' && m === 'DELETE') return json(res, 200, await a.cancelSignIn(agent))
        if (parts.length === 4 && parts[2] === 'sign-in' && parts[3] === 'code' && m === 'POST') return json(res, 200, await a.sendCode(agent, (await readJson(req, 4096)).code))
        if (parts.length === 3 && parts[2] === 'key' && m === 'PUT') return json(res, 200, await a.saveKey(agent, (await readJson(req, 4096)).key))
        if (parts.length === 3 && parts[2] === 'key' && m === 'DELETE') return json(res, 200, await a.removeKey(agent))
      }

      if (parts[0] === 'registry' && parts[1] === 'agents') return await registryRoute(parts.slice(2).map(pathPart), m ?? '', req, res)

      if (parts[0] === 'local-models') return await localModels(parts.slice(1).map(pathPart), m ?? '', req, res)

      if (m === 'GET' && route === '/places') return json(res, 200, places())
      if (m === 'GET' && route === '/folders') return json(res, 200, await folders(url))
      if (m === 'GET' && route.startsWith('/files/')) return await sendHomeFile(req, res, route)

      // Chats and the Assistant ("assistant" is just a chat id with its own rules).
      if (parts[0] === 'chats') {
        if (parts.length === 1 && m === 'GET') return json(res, 200, { chats: c.list() })
        if (parts.length === 1 && m === 'POST') return json(res, 201, await c.create(await readJson(req, SMALL)))
        const id = parts[1]!
        if (parts.length === 2 && m === 'GET') return json(res, 200, c.get(id))
        if (parts.length === 2 && m === 'PATCH') return json(res, 200, await c.update(id, await readJson(req, SMALL)))
        if (parts.length === 2 && m === 'DELETE') {
          await c.remove(id)
          return json(res, 200, { ok: true })
        }
        if (parts[2] === 'messages' && m === 'POST') {
          const { text, attachments, replyTo } = await readJson(req, SMALL)
          if (!turns.tryTake()) throw new HubError(429, 'Too many messages this hour')
          return json(res, 202, await c.send(id, text, attachments, undefined, typeof replyTo === 'string' ? replyTo : undefined))
        }
        // A file for the next message: the raw bytes as the body, its name in ?name=.
        if (parts[2] === 'attachments' && parts.length === 3 && m === 'POST') {
          if (Number(req.headers['content-length'] ?? 0) > MAX_FILE_BYTES) {
            throw new HubError(413, `Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB`)
          }
          if (!uploads.tryTake()) throw new HubError(429, 'Too many files this hour')
          return json(res, 201, await c.upload(id, url.searchParams.get('name'), req))
        }
        if (parts[2] === 'attachments' && parts.length === 4 && m === 'GET') {
          return sendAttachment(res, await c.attachment(id, parts[3]!))
        }
        if (parts[2] === 'stop' && m === 'POST') return json(res, 200, { stopped: c.stop(id) })
        if (parts[2] === 'new-session' && m === 'POST' && id === ASSISTANT_ID) {
          await c.newAssistantSession()
          return json(res, 200, { ok: true })
        }
      }
      // Read aloud: the page posts a reply's plain text, then plays /speech/<id>.mp3 in an <audio> element, so it
      // goes wherever the phone's media goes (Bluetooth, the car). 503 when there's no voice: the browser reads.
      if (parts[0] === 'speech') return await speechRoute(parts, m ?? '', req, res)
      if (parts[0] === 'inbox') {
        if (parts.length === 1 && m === 'GET') return json(res, 200, { items: c.inboxItems() })
        if (parts[1] === 'test' && m === 'POST') return json(res, 201, await c.testInboxItem())
        if (parts.length === 2 && m === 'DELETE') {
          await c.dismiss(parts[1]!)
          return json(res, 200, { ok: true })
        }
        if (parts[2] === 'reask' && m === 'POST') {
          await c.reask(parts[1]!)
          return json(res, 202, { ok: true })
        }
      }
      if (m === 'GET' && route === '/approvals') return json(res, 200, { approvals: c.pendingApprovals() })
      if (parts[0] === 'approvals' && parts.length === 2 && m === 'POST') {
        const { decision, message } = await readJson(req, SMALL)
        c.answer(parts[1]!, decision, message)
        return json(res, 200, { ok: true })
      }
      if (m === 'GET' && route === '/notices') {
        return json(res, 200, { notices: o.notices.since(Number(url.searchParams.get('since') ?? 0) || 0) })
      }
      if (route === '/fleet-mode' && m === 'GET') return json(res, 200, { mode: await o.fleetMode.get(), ...(o.fleetMode.fixed ? { fixed: true } : {}) })
      if (route === '/fleet-mode' && m === 'PUT') {
        const { mode } = await readJson(req, 1024)
        if (!isFleetMode(mode)) throw new HubError(400, 'mode must be "claude-app" or "app"')
        if (o.fleetMode.fixed) throw new HubError(400, 'Worker news always goes to this Assistant here')
        await o.fleetMode.set(mode)
        broadcast('fleet_mode', { mode })
        return json(res, 200, { mode })
      }
      if (route === '/insights/text' && m === 'GET') return json(res, 200, await insightsText(url))
      if (route === '/router-role' && o.routerRole) {
        if (m === 'GET') return json(res, 200, await o.routerRole.view())
        if (m === 'PUT') {
          const body = await readJson(req, SMALL)
          try {
            return json(res, 200, await o.routerRole.setNotes(body.notes ?? null))
          } catch (err) {
            throw new HubError(400, (err as Error).message)
          }
        }
      }
      if (route === '/router-model' && o.router) {
        if (m === 'GET') return json(res, 200, await o.router.view())
        if (m === 'PUT') {
          const body = await readJson(req, SMALL)
          try {
            return json(res, 200, await o.router.set(body.router ?? null))
          } catch (err) {
            throw new HubError(400, (err as Error).message)
          }
        }
      }
      if (route === '/settings' && m === 'GET') return json(res, 200, hubSettings())
      if (route === '/settings' && m === 'PUT') {
        const body = await readJson(req, 4096)
        if (body.ollamaUrl !== undefined) {
          if (!o.ollama) throw new HubError(400, 'Local models here go through LiteLLM; its machines are set on the server')
          const url = ollamaUrl(body.ollamaUrl)
          if (!url) throw new HubError(400, 'That is not an address like http://localhost:11434')
          await o.ollama.setUrl(url)
          broadcast('local_models', {})
          return json(res, 200, hubSettings())
        }
        if (o.insights && ['traces', 'tracesKeepDays', 'tracesDailyDays'].some((k) => body[k] !== undefined)) {
          try {
            await o.insights.change(body)
          } catch (err) {
            throw new HubError(400, (err as Error).message)
          }
          return json(res, 200, hubSettings())
        }
        if (body.slack !== undefined && o.slack) {
          let patch: ReturnType<typeof slackSettingsPatch>
          try {
            patch = slackSettingsPatch(body.slack)
          } catch (err) {
            throw new HubError(400, (err as Error).message)
          }
          await o.slack.change(patch)
          return json(res, 200, hubSettings())
        }
        const { claudeAcp } = body
        if (typeof claudeAcp !== 'boolean' || !o.settings) throw new HubError(400, 'claudeAcp must be true or false')
        await o.settings.set('claudeAcp', claudeAcp ? 'on' : 'off')
        return json(res, 200, { claudeAcp })
      }
      // What the Assistant owes its workers (`fleet owed`).
      if (parts[0] === 'owed' && parts.length === 1 && m === 'GET' && o.workers.owed) {
        const now = Date.now()
        return json(res, 200, { owed: (await o.workers.owed()).map((i) => ({ ...i, line: owedLine(i, now) })) })
      }
      if (parts[0] === 'workers') {
        if (parts.length === 1 && m === 'GET') return json(res, 200, { workers: await o.workers.list() })
        if (parts.length === 1 && m === 'POST' && o.workers.start) {
          const b = await readJson(req, SMALL)
          const w = await o.workers.start({
            persona: String(b.persona ?? ''), role: b.role, title: b.title, folder: b.folder, brief: b.brief,
            agent: b.agent, engine: b.runtime ?? b.engine, model: b.model, pickedBy: b.pickedBy, escalates: b.escalates,
          })
          broadcast('workers', {})
          return json(res, 201, w)
        }
        // Takes over a Claude Code session started elsewhere (`fleet import-scripts`).
        if (parts.length === 2 && parts[1] === 'adopt' && m === 'POST' && o.workers.adopt) {
          const b = await readJson(req, SMALL)
          const w = await o.workers.adopt({ slug: b.slug, title: b.title, role: b.role, folder: b.folder, session: b.session })
          broadcast('workers', {})
          return json(res, 201, w)
        }
        const w = parts[1] ? await o.workers.get(parts[1]) : null
        if (!w) throw new HubError(404, 'No such worker')
        if (parts.length === 2 && m === 'GET') return json(res, 200, w)
        if (parts[2] === 'messages' && m === 'POST' && o.workers.send) {
          await o.workers.send(w.id, (await readJson(req, SMALL)).text)
          return json(res, 202, { ok: true })
        }
        if (parts[2] === 'restart' && m === 'POST' && o.workers.restart) {
          await o.workers.restart(w.id, (await readJson(req, SMALL)).text)
          return json(res, 202, { ok: true })
        }
        if (parts[2] === 'stop' && m === 'POST') {
          await o.workers.stop(w.id)
          broadcast('workers', {})
          return json(res, 200, { ok: true })
        }
      }
      // Monitors: recurring agent jobs (the Monitors page, `limeade monitor`).
      if (o.monitors && parts[0] === 'monitors') {
        const mon = o.monitors
        const p = parts.slice(1).map(pathPart)
        if (p.length === 0 && m === 'GET') return json(res, 200, mon.list())
        if (p.length === 0 && m === 'POST') return json(res, 201, await mon.create(await readJson(req, SMALL)))
        if (p.length === 1 && m === 'GET') return json(res, 200, mon.get(p[0]!))
        if (p.length === 1 && m === 'PATCH') return json(res, 200, await mon.update(p[0]!, await readJson(req, SMALL)))
        if (p.length === 1 && m === 'DELETE') {
          await mon.remove(p[0]!)
          return json(res, 200, { ok: true })
        }
        if (p.length === 2 && p[1] === 'run' && m === 'POST') return json(res, 202, await mon.runNow(p[0]!))
        // Its thread: a chat of its own (made the first time), read and replied to through /chats/<id>.
        if (p.length === 2 && p[1] === 'thread' && m === 'POST') return json(res, 200, { chatId: await mon.thread(p[0]!) })
        if (p.length === 3 && p[1] === 'runs' && m === 'GET') return json(res, 200, await mon.runLog(p[0]!, p[2]!))
      }
      // Insights boards: panels of charts over the traces. A change tells open boards to re-fetch.
      if (o.boards && parts[0] === 'insights' && parts[1] === 'boards') {
        const b = o.boards
        const p = parts.slice(2).map(pathPart)
        if (p.length === 0 && m === 'GET') return json(res, 200, { boards: b.list() })
        if (p.length === 1 && m === 'GET') return json(res, 200, b.get(p[0]!))
        if (p.length === 1 && m === 'PUT') {
          const saved = b.put(p[0]!, await readJson(req, SMALL))
          broadcast('insights', { at: now(), traces: [] })
          return json(res, 200, saved)
        }
        if (p.length === 1 && m === 'DELETE') {
          b.remove(p[0]!)
          broadcast('insights', { at: now(), traces: [] })
          return json(res, 200, { ok: true })
        }
      }
      // Claude's sign-in check (Settings; `limeade claude-sign-in` for workers and other apps).
      if (o.claudeHealth && parts[0] === 'claude-health') {
        const ch = o.claudeHealth
        if (parts.length === 1 && m === 'GET') {
          if (url.searchParams.get('check') === '1') void ch.check(true)
          return json(res, 200, ch.view())
        }
        if (parts.length === 2 && parts[1] === 'check' && m === 'POST') {
          await ch.check()
          return json(res, 200, ch.view())
        }
        if (parts.length === 2 && parts[1] === 'failed' && m === 'POST') {
          const b = await readJson(req, 4096)
          const what = typeof b.what === 'string' ? b.what.replace(/\s+/g, ' ').trim().slice(0, 160) : ''
          if (!what) throw new HubError(400, 'Say what failed')
          const cred = b.credential === 'token' || b.credential === 'login' ? b.credential : 'login'
          await ch.reported(cred, { what })
          return json(res, 200, ch.view())
        }
      }
      if (parts[0] === 'playground' && o.playground) return await playgroundRoute(o.playground, parts.slice(1).map(pathPart), m ?? '', url, req, res)
      if (parts[0] === 'insights' && parts[1] === 'experiments' && o.experiments) return await experimentsRoute(o.experiments, parts.slice(2).map(pathPart), m ?? '', url, req, res)
      // Routing misses (docs/designs/routing-misses.md): scan (POST {since}), the cases, and their replay.
      if (parts[0] === 'insights' && parts[1] === 'routing' && o.routingMisses && parts.length === 3) {
        const rm = o.routingMisses
        if (parts[2] === 'scan' && m === 'POST') {
          const b = await readJson(req, SMALL) as { since?: unknown }
          const since = parseSince(typeof b.since === 'string' ? b.since : '2d', Date.now())
          if (since == null) throw new HubError(400, 'since is like "14d" or an ISO time')
          return json(res, 200, await rm.scan(since))
        }
        if (parts[2] === 'cases' && m === 'GET') return json(res, 200, { cases: await rm.cases() })
        if (parts[2] === 'replay' && m === 'POST') {
          const b = await readJson(req, SMALL) as { cases?: unknown; notes?: unknown }
          const only = Array.isArray(b.cases) ? b.cases.filter((x): x is string => typeof x === 'string') : undefined
          if (b.notes !== undefined && typeof b.notes !== 'string') throw new HubError(400, 'notes is text: the routing notes to try instead of the saved ones')
          try {
            const results = await rm.replay(only, b.notes as string | undefined)
            return json(res, 200, { results, passed: results.filter((r) => r.pass).length, total: results.length })
          } catch (err) {
            throw new HubError(409, (err as Error).message)
          }
        }
      }
      if (parts[0] === 'insights' && o.insights) {
        const done = await insightsRoute(o.insights, parts.slice(1).map(pathPart), m ?? '', url, req, res, bearer !== undefined)
        if (done !== false) return
      }
      if (parts[0] === 'push' && o.push) return await pushRoute(parts[1] ?? '', m ?? '', req, res)
      if (m === 'GET' && route === '/stream') return liveStream(url, res)
      if (route === '/toolbox/draft' && m === 'POST') {
        const raw = await readRaw(req, TOOLBOX_BODY_MAX)
        let b: any
        try {
          b = JSON.parse(raw || '{}')
        } catch {
          throw new HubError(400, 'Body must be JSON')
        }
        // With a model: draft here with that model. Without one: Toolbox drafts as it always has.
        if (b?.model) return json(res, 200, await draftWith(b))
        return await toolboxProxy(req, res, url, raw)
      }
      if (o.shared && parts[0] === 'toolbox') {
        const done = await sharedRoute(o.shared, parts[1] ?? '', m ?? '', url, req, res)
        if (done !== false) return
      }
      if (route.startsWith('/toolbox/')) return await toolboxProxy(req, res, url)
      throw new HubError(404, 'Not found')
    } catch (err) {
      const status = err instanceof HubError ? err.status : 500
      const error = err instanceof HubError ? err.message : 'Internal error'
      const problems = err instanceof HubError ? (err as HubError & { problems?: unknown }).problems : undefined
      // A linked file opened in the browser gets a page with a way back, not raw JSON.
      if (!res.headersSent && route.startsWith('/files/') && opensAsPage(req)) sendPage(res, status, fileProblemPage(error), "default-src 'none'; style-src 'unsafe-inline'")
      else if (!res.headersSent) json(res, status, problems ? { error, problems } : { error })
      else res.end()
      if (!(err instanceof HubError)) log(`error on ${redact(route)}: ${(err as Error).message}`)
    }
  })

  /** The Playground's routes (docs/designs/playground-api.md §2). */
  async function playgroundRoute(pg: Playground, p: string[], m: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (p[0] === 'options' && p.length === 1 && m === 'GET') return json(res, 200, await pg.options())
      if (p[0] === 'preview' && p.length === 1 && m === 'POST') return json(res, 200, await pg.preview(await readJson(req, SMALL)))
      if (p[0] === 'tests') {
        if (p.length === 1 && m === 'GET') return json(res, 200, pg.list())
        if (p.length === 1 && m === 'POST') return json(res, 201, await pg.create(await readJson(req, SMALL)))
        const id = p[1]!
        if (p.length === 2 && m === 'GET') return json(res, 200, await pg.get(id))
        if (p.length === 2 && m === 'PATCH') {
          const r = await pg.update(id, await readJson(req, SMALL))
          return json(res, r.created ? 201 : 200, r.test)
        }
        if (p.length === 2 && m === 'DELETE') {
          await pg.delete(id)
          return json(res, 200, { ok: true })
        }
        if (p.length === 3 && p[2] === 'messages' && m === 'POST') {
          if (!turns.tryTake()) throw new HubError(429, 'Too many messages this hour')
          return json(res, 202, pg.send(id, (await readJson(req, 256 * 1024)).text))
        }
        if (p.length === 3 && p[2] === 'stop' && m === 'POST') return json(res, 200, { stopped: pg.stop(id) })
      }
      if (p[0] === 'skills') {
        if (p.length === 1 && m === 'POST') {
          const b = await readJson(req, TOOLBOX_BODY_MAX)
          if (typeof b.id !== 'string') throw new HubError(400, 'Need an id')
          return json(res, 201, await pg.saveSkill(b.id, b.content, { isNew: true, test: b.test }))
        }
        if (p.length === 2 && m === 'GET') return json(res, 200, await pg.skill(p[1]!))
        if (p.length === 2 && m === 'PUT') {
          const b = await readJson(req, TOOLBOX_BODY_MAX)
          return json(res, 200, await pg.saveSkill(p[1]!, b.content, { isNew: false, test: b.test }))
        }
      }
      if (p[0] === 'mcps' && p.length === 2 && m === 'GET') return json(res, 200, await pg.mcp(p[1]!))
      if (p[0] === 'helper') {
        if (p.length === 1 && m === 'GET') return json(res, 200, pg.helper(url.searchParams.get('test')))
        if (p.length === 2 && p[1] === 'messages' && m === 'POST') {
          if (!turns.tryTake()) throw new HubError(429, 'Too many messages this hour')
          return json(res, 202, pg.sendHelper(await readJson(req, 64 * 1024)))
        }
        if (p.length === 2 && p[1] === 'stop' && m === 'POST') return json(res, 200, { stopped: pg.stopHelper(await readJson(req, SMALL)) })
      }
      throw new HubError(404, 'Not found')
    } catch (err) {
      if (err instanceof PlaygroundError) throw new HubError(err.status, err.message)
      throw err
    }
  }

  /** Insights reads (DESIGN-insights.md §6). False when it's not one of these routes. */
  /** Insights › Experiments: list, set up, start, stop, retry, compare, apply a line to a role and undo it. */
  async function experimentsRoute(x: Experiments, p: string[], m: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const q = url.searchParams
      if (p.length === 0 && m === 'GET') return json(res, 200, { experiments: x.list(), sandbox: await x.sandboxProblem() })
      if (p.length === 0 && m === 'POST') return json(res, 201, await x.create(await readJson(req, SMALL)))
      if (p.length === 1 && p[0] === 'jobs' && m === 'GET') return json(res, 200, { jobs: await x.jobs(q.get('q') || undefined) })
      if (p.length === 1 && p[0] === 'options' && m === 'GET') return json(res, 200, await x.options(q.get('trace') ?? ''))
      if (p.length === 1 && p[0] === 'estimate' && m === 'GET') {
        return json(res, 200, await x.estimate(q.get('trace') ?? '', Math.max(1, Math.min(9, Number(q.get('runs')) || 1)), q.get('judge') === '1'))
      }
      const id = p[0]!
      if (p.length === 1 && m === 'GET') return json(res, 200, await x.detail(id))
      if (p.length === 2 && p[1] === 'stop' && m === 'POST') return json(res, 200, x.stop(id))
      if (p.length === 4 && p[1] === 'runs' && p[3] === 'retry' && m === 'POST') return json(res, 200, x.retry(id, p[2]!))
      if (p.length === 2 && p[1] === 'apply' && m === 'GET') return json(res, 200, await x.preview(id, q.get('setup')))
      if (p.length === 2 && p[1] === 'apply' && m === 'POST') {
        const b = await readJson(req, SMALL)
        return json(res, 200, await x.apply(id, b.setup, b.hash))
      }
      if (p.length === 2 && p[1] === 'undo' && m === 'POST') return json(res, 200, await x.undo(id))
      throw new HubError(404, 'Not found')
    } catch (err) {
      if (err instanceof ExperimentError) throw new HubError(err.status, err.message)
      throw err
    }
  }

  async function insightsRoute(ins: Insights, p: string[], m: string, url: URL, req: IncomingMessage, res: ServerResponse, viaKey: boolean): Promise<void | false> {
    try {
      // Spans from outside the hub (a server's fleet scripts): the bearer key only.
      if (p.length === 1 && p[0] === 'spans' && m === 'POST') {
        if (!viaKey) throw new HubError(403, 'Spans are sent with the bearer key')
        let batch: ReturnType<typeof traceBatch>
        try {
          batch = traceBatch(await readJson(req, SPANS_BODY_MAX))
        } catch (err) {
          if (err instanceof HubError) throw err
          throw new HubError(400, (err as Error).message)
        }
        for (const t of batch.traces) ins.sink.trace(t)
        for (const s of batch.spans) ins.sink.span(s)
        for (const l of batch.links) ins.sink.link(l)
        return json(res, 202, { ok: true })
      }
      // An orchestration eval run from `limeade evals run` (docs/designs/orchestration-evals.md).
      if (p.length === 1 && p[0] === 'evals' && m === 'POST') {
        if (!viaKey) throw new HubError(403, 'Eval runs are sent with the bearer key')
        try {
          return json(res, 201, ins.keepEval(await readJson(req, EVAL_BODY_MAX)))
        } catch (err) {
          if (err instanceof HubError || err instanceof InsightsUnavailable) throw err
          throw new HubError(400, (err as Error).message)
        }
      }
      if (p.length === 1 && p[0] === 'status' && m === 'GET') return json(res, 200, ins.status())
      if (p.length === 1 && p[0] === 'fields' && m === 'GET') {
        const views = Object.fromEntries(VIEW_NAMES.map((v) => [v, {
          fields: Object.entries(VIEWS[v]).map(([name, type]) => ({ name, type })),
          groupBy: groupByFields(v),
        }]))
        return json(res, 200, { views, measures: ['count', ...MEASURE_FNS.map((f) => `${f}:<field>`)] })
      }
      if (p.length === 1 && p[0] === 'query' && m === 'POST') return json(res, 200, ins.store().query(await readJson(req, SMALL)))
      if (p[0] === 'traces' && p.length === 1 && m === 'GET') {
        const q = url.searchParams
        const f = (k: string) => q.get(k) || undefined
        const time = (k: string) => {
          const v = f(k)
          if (v === undefined) return undefined
          const t = parseSince(v, now())
          if (t == null) throw new HubError(400, `${k} is like "24h", "7d" or an ISO time`)
          return t
        }
        return json(res, 200, ins.store().traces({
          kind: f('kind'), role: f('role'), engine: f('runtime') ?? f('engine'), model: f('model'), project: f('project'), skill: f('skill'),
          status: f('status'), q: f('q'), before: f('before'), since: time('since'), until: time('until'), limit: Number(q.get('limit')) || undefined,
        }))
      }
      if (p[0] === 'traces' && p.length === 2 && m === 'GET') {
        const text = url.searchParams.get('text') === '1'
        const t = ins.store().traceDetail(p[1]!, { text })
        if (!t) throw new HubError(404, 'No such trace')
        const scorecard = o.scores && t.trace.kind === 'job' ? o.scores.scorecard(p[1]!, { text }) : null
        // An Assistant turn's hops (router, model calls, tools, the workers it started), for its timing line.
        const timing = t.trace.kind === 'turn' ? turnTiming(t.spans, spawnedHops(t.links, p[1]!, (id) => ins.store().traceDetail(id)?.spans ?? null)) : null
        return json(res, 200, o.scores ? { ...t, scorecard, timing } : { ...t, timing })
      }
      // Phase 2 (§12): checks, the judge and thumbs.
      const sc = o.scores
      if (!sc) return false
      if (p[0] === 'traces' && p.length === 3 && p[2] === 'thumbs' && m === 'PUT') return json(res, 200, sc.thumbs(p[1]!, await readJson(req, 4096)))
      if (p[0] === 'traces' && p.length === 3 && p[2] === 'judge' && m === 'POST') {
        const b = await readJson(req, 4096)
        return json(res, 202, { judge: await sc.judge(p[1]!, { model: b.model }) })
      }
      if (p[0] === 'checks') {
        if (p.length === 1 && m === 'GET') return json(res, 200, { checks: sc.list() })
        if (p.length === 2 && p[1] === 'run' && m === 'POST') return json(res, 200, await sc.run(await readJson(req, SMALL)))
        if (p.length === 2 && m === 'GET') return json(res, 200, sc.get(p[1]!))
        if (p.length === 2 && m === 'PUT') return json(res, 200, await sc.put(p[1]!, await readJson(req, SMALL)))
        if (p.length === 2 && m === 'DELETE') {
          sc.remove(p[1]!)
          return json(res, 200, { ok: true })
        }
      }
      if (p[0] === 'judge') {
        if (p.length === 1 && m === 'GET') return json(res, 200, await sc.judgeInfo())
        if (p.length === 1 && m === 'PUT') return json(res, 200, await sc.changeJudge(await readJson(req, SMALL)))
        if (p.length === 2 && p[1] === 'estimate' && m === 'POST') {
          const b = await readJson(req, SMALL)
          if (b.model !== undefined && b.model !== null && typeof b.model !== 'string') throw new HubError(400, '"model" is "<engine>:<model>"')
          return json(res, 200, await sc.estimate(b.traceIds as string[], b.model as string | undefined))
        }
      }
      return false
    } catch (err) {
      if (err instanceof QueryError) throw new HubError(400, err.message)
      if (err instanceof InsightsUnavailable) throw new HubError(503, err.message)
      throw err
    }
  }

  /** The agent registry (schema.md §6): list, check, add, change, turn on or off, remove, test, and its MCP servers. */
  async function registryRoute(p: string[], m: string, req: IncomingMessage, res: ServerResponse) {
    const r = o.registry
    if (!r) throw new HubError(503, 'The agent registry is not on this hub')
    const home = homedir()
    const shown = (e: AgentEntry): AgentEntry => (e.file ? { ...e, file: displayFolder(home, e.file) } : e)
    const definition = async () => {
      const body = await readJson(req, SMALL)
      return body && typeof body === 'object' && 'definition' in body ? body.definition : undefined
    }
    if (p.length === 0 && m === 'GET') {
      const [agents, adapters] = await Promise.all([r.list(), r.plugins()])
      return json(res, 200, { agents: agents.map(shown), adapters: adapters.map((a) => ({ ...a, file: displayFolder(home, a.file) })) })
    }
    if (p.length === 1 && p[0] === 'validate' && m === 'POST') return json(res, 200, { problems: r.validate(await definition()) })
    if (p.length === 0 && m === 'POST') return json(res, 201, shown(await r.create(await definition())))
    const id = p[0]
    if (!id) throw new HubError(404, 'Not found')
    if (p.length === 1 && m === 'GET') return json(res, 200, shown(await r.get(id)))
    if (p.length === 1 && m === 'PUT') return json(res, 200, shown(await r.replace(id, await definition())))
    if (p.length === 1 && m === 'PATCH') return json(res, 200, shown(await r.setEnabled(id, (await readJson(req, SMALL))?.enabled)))
    if (p.length === 1 && m === 'DELETE') {
      await r.remove(id)
      return json(res, 200, { removed: true })
    }
    // Its MCP servers from Limeade's list (issue #23).
    if (p.length === 2 && p[1] === 'mcp' && m === 'GET') return json(res, 200, await r.mcp(id))
    if (p.length === 2 && p[1] === 'mcp' && m === 'PUT') return json(res, 200, await r.setMcp(id, (await readJson(req, SMALL))?.servers))
    if (p.length === 3 && p[1] === 'mcp' && p[2] === 'check' && m === 'POST') return json(res, 200, await r.checkMcp(id))
    if (p.length === 2 && p[1] === 'test' && m === 'POST') {
      const t = await r.test(id, { prompt: (await readJson(req, SMALL).catch(() => ({})))?.prompt })
      return json(res, 200, { ...t, entry: shown(t.entry) })
    }
    throw new HubError(404, 'Not found')
  }

  /** Web Push: the public key, subscribe with toggles, status, unsubscribe, test, and "showing the chat". */
  async function speechRoute(p: string[], m: string, req: IncomingMessage, res: ServerResponse) {
    if (!o.voice?.ready()) throw new HubError(503, 'No voice on this computer (limeade voice installs one)')
    if (p.length === 1 && m === 'POST') {
      if (!readAloud.tryTake()) throw new HubError(429, 'Too much read aloud this hour')
      const id = speech.add(String((await readJson(req, SMALL * 2)).text ?? ''))
      if (!id) throw new HubError(400, 'Nothing to read')
      return json(res, 201, { id, url: `/speech/${id}.mp3` })
    }
    const lines = p.length === 2 && m === 'GET' ? speech.get(p[1]!.replace(/\.mp3$/, '')) : null
    if (!lines) throw new HubError(404, 'Nothing to read here (it may have expired)')
    // A couple at once at most: each runs its own voice process.
    if (speaking >= 2) throw new HubError(429, 'Already reading aloud')
    speaking++
    const stop = new AbortController()
    res.on('close', () => stop.abort())
    try {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' })
      for await (const chunk of o.voice.speak(lines, stop.signal)) {
        if (stop.signal.aborted) break
        if (!res.write(chunk)) await new Promise((r) => res.once('drain', r).once('close', r))
      }
      res.end()
    } finally {
      speaking--
    }
  }

  async function pushRoute(what: string, m: string, req: IncomingMessage, res: ServerResponse) {
    const p = o.push!
    if (what === 'key' && m === 'GET') return json(res, 200, { publicKey: p.publicKey })
    if (m !== 'POST') throw new HubError(404, 'Not found')
    const b = await readJson(req, SMALL)
    if (what === 'subscribe') {
      if (!isSubscription(b.subscription)) throw new HubError(400, 'Not a push subscription')
      const label = typeof b.label === 'string' ? b.label.slice(0, 80) : ''
      await p.subscribers.put({ subscription: b.subscription, kinds: kindsFrom(b.kinds), label, at: new Date(now()).toISOString() })
      return json(res, 200, { subscribed: true, kinds: kindsFrom(b.kinds) })
    }
    const endpoint = typeof b.endpoint === 'string' ? b.endpoint : ''
    const found = p.subscribers.find(endpoint)
    if (what === 'watching') {
      // The page has a chat in front of the user (or just stopped): no buzz for that chat on this device meanwhile.
      const chatId = typeof b.chatId === 'string' && /^[a-z0-9-]{1,64}$/i.test(b.chatId) ? b.chatId : undefined
      if (found) p.watchers?.report(endpoint, b.watching === true, now(), chatId)
      return json(res, 200, { watching: !!found && b.watching === true })
    }
    if (what === 'status') return json(res, 200, { subscribed: !!found, kinds: found?.kinds ?? kindsFrom({}) })
    if (what === 'unsubscribe') {
      await p.subscribers.remove(endpoint)
      return json(res, 200, { subscribed: false })
    }
    if (what === 'test') {
      if (!found) return json(res, 200, { sent: 0 })
      const sent = await p.out.notice({ seq: 0, at: new Date(now()).toISOString(), kind: 'done', title: 'Limeade', body: 'Test notification: this device will get your updates.', chatId: 'assistant', test: true }, endpoint)
      return json(res, 200, { sent })
    }
    throw new HubError(404, 'Not found')
  }

  /**
   * Local models: GET / (machines, installed, pulls) · GET /library · GET /library/:name (tags) ·
   * POST /:machine/pull {name} · POST /:machine/cancel · DELETE /:machine/models/:tag
   */
  async function localModels(p: string[], m: string, req: IncomingMessage, res: ServerResponse) {
    const mm = o.machineModels
    if (!mm) throw new HubError(503, 'Local models are not set up on this hub')
    if (m === 'GET' && p.length === 0) return json(res, 200, await mm.overview())
    if (m === 'GET' && p[0] === 'library' && p.length === 1) return json(res, 200, await mm.library())
    if (m === 'GET' && p[0] === 'library' && p.length === 2) return json(res, 200, await mm.tags(p[1]))
    if (m === 'POST' && p[1] === 'pull' && p.length === 2) {
      const { name } = await readJson(req, SMALL)
      return json(res, 202, mm.pull(p[0], name))
    }
    if (m === 'POST' && p[1] === 'cancel' && p.length === 2) return json(res, 200, { cancelled: mm.cancel(p[0]) })
    if (m === 'DELETE' && p[1] === 'models' && p.length === 3) {
      await mm.remove(p[0], p[2])
      return json(res, 200, { ok: true })
    }
    throw new HubError(404, 'Not found')
  }

  /** Machines a chat can run on, the default folder and the folders of recent chats. */
  function places() {
    const f = o.folders
    const show = (path: string) => ({ path, display: f ? displayFolder(f.home, path) : path })
    const def = o.defaultFolder ?? f?.home
    return {
      home: f?.home ?? null,
      machines: machines(o.machineName),
      defaultFolder: def ? show(def) : null,
      recent: recentFolders(c.list()).map(show),
    }
  }

  /** One folder's folders (?path=, &hidden=1 for hidden ones too), or a search below home (?q=). */
  async function folders(url: URL) {
    const f = o.folders
    if (!f) throw new HubError(503, 'Folders are not set up on this hub')
    const show = (path: string) => ({ path, display: displayFolder(f.home, path), name: path.split('/').at(-1) ?? path })
    const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100)
    if (q) return { query: q, folders: (await f.search(q)).map(show) }
    const dir = await f.resolve(url.searchParams.get('path') || '~')
    if (!dir) throw new HubError(404, 'That folder is not inside your home folder, or does not exist')
    const parent = dir === f.home ? null : await f.resolve(dir.slice(0, dir.lastIndexOf('/')) || '/')
    return {
      ...show(dir),
      parent: parent ? show(parent) : null,
      folders: (await f.list(dir, { hidden: url.searchParams.get('hidden') === '1' })).map(show),
    }
  }

  /** Insights: the text a trace points at (a chat message, one step's command, a brief file under home). */
  async function insightsText(url: URL): Promise<{ text: string; truncated: boolean }> {
    const ref = parseTextRef(url.searchParams.get('ref'))
    if (!ref) throw new HubError(400, 'ref must be a text pointer: {"kind":"message"|"step"|"file"|"report",…}')
    return text.get(ref)
  }

  /**
   * A file under home that a reply links to: /files/<absolute path> or /files/~/<path>, so its own relative
   * links work too. "<path>:72" or "<path>:72:5" that isn't itself a file goes to the file at line 72.
   */
  async function sendHomeFile(req: IncomingMessage, res: ServerResponse, route: string) {
    if (!o.files) throw new HubError(503, 'Files are not set up on this hub')
    let asked: string
    try {
      asked = route.slice('/files/'.length).split('/').map(decodeURIComponent).join('/')
    } catch {
      throw new HubError(400, 'Bad path')
    }
    const path = await o.files.resolveFile(asked.startsWith('~') ? asked : `/${asked}`)
    if (!path) {
      const ref = sourceRef(asked)
      if (ref && (await o.files.resolveFile(ref.path.startsWith('~') ? ref.path : `/${ref.path}`))) {
        res.writeHead(302, { Location: `/files/${ref.path.split('/').map(encodeURIComponent).join('/')}#L${ref.line}`, 'Cache-Control': 'no-store' })
        return res.end()
      }
      throw new HubError(404, 'That file is not inside your home folder, or does not exist')
    }
    const size = (await fs.stat(path)).size
    if (size > MAX_FILE_BYTES) throw new HubError(413, 'That file is too big to open here')
    if (opensAsPage(req) && size <= SOURCE_PAGE_BYTES && !OPENS_AS_ITSELF.test(OPENS_AS[extname(path).toLowerCase()] ?? '')) {
      const bytes = await fs.readFile(path)
      if (isText(bytes)) return sendPage(res, 200, sourcePage(path, bytes.toString('utf8')), "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    }
    sendHomeFileBody(res, path, size)
  }

  /** Live events for the app and its notification service. ?since=<notice seq> replays missed notices. */
  function liveStream(url: URL, res: ServerResponse) {
    sseHead(res)
    if (streams.size >= (o.maxStreams ?? 6)) {
      const oldest = streams.values().next().value
      if (oldest) {
        streams.delete(oldest)
        oldest.end()
      }
    }
    streams.add(res)
    const since = url.searchParams.get('since')
    if (since !== null) for (const n of o.notices.since(Number(since) || 0)) send(res, 'notice', n)
    for (const a of c.pendingApprovals()) send(res, 'approval', a)
    send(res, 'inbox', { items: c.inboxItems() })
    send(res, 'hello', { busy: c.busyChats() })
    const beat = setInterval(() => res.write(': keep-alive\n\n'), heartbeatMs)
    res.on('close', () => {
      clearInterval(beat)
      streams.delete(res)
    })
  }

  function broadcast(event: string, data: unknown) {
    for (const s of streams) send(s, event, data)
  }

  /** The Skills, Agents and MCP pages, for both agents. False when it's not one of these routes. */
  async function sharedRoute(sc: SharedConfig, what: string, m: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void | false> {
    const kindOf = (v: unknown) => {
      if (!isToolKind(v)) throw new HubError(400, 'Bad kind')
      return v
    }
    const plain = async <T>(f: () => Promise<T>): Promise<T> => {
      try {
        return await f()
      } catch (err) {
        if (err instanceof HubError) throw err
        throw new HubError(400, String((err as any).stderr ?? '').trim() || (err as Error).message)
      }
    }
    if (m === 'GET' && what === 'items') return json(res, 200, { ...(await plain(() => sc.items())), installed: sc.installed() })
    if (m === 'GET' && what === 'item') {
      const kind = kindOf(url.searchParams.get('kind'))
      return json(res, 200, await plain(() => sc.read(kind, url.searchParams.get('id') ?? '')))
    }
    if (m === 'GET' && what === 'mirror') return json(res, 200, { steps: await plain(() => sc.plan()), installed: sc.installed() })
    if (m !== 'POST' || !['save', 'delete', 'mirror', 'key'].includes(what)) return false
    const b = await readJson(req, TOOLBOX_BODY_MAX)
    if (what === 'save') {
      const kind = kindOf(b.kind)
      if (typeof b.id !== 'string' || typeof b.content !== 'string') throw new HubError(400, 'Need an id and content')
      return json(res, 200, { ok: true, ...(await plain(() => sc.save(kind, b.id, b.content, b.isNew === true))) })
    }
    if (what === 'delete') {
      const kind = kindOf(b.kind)
      await plain(() => sc.remove(kind, String(b.id ?? '')))
      return json(res, 200, { ok: true })
    }
    if (what === 'mirror') {
      const choices: Record<string, 'claude' | 'codex' | 'skip'> = {}
      for (const [k, v] of Object.entries(b.choices ?? {})) if (v === 'claude' || v === 'codex' || v === 'skip') choices[k] = v
      return json(res, 200, await plain(() => sc.mirror(choices)))
    }
    if (typeof b.name !== 'string' || typeof b.value !== 'string') throw new HubError(400, 'Need a name and value')
    await plain(() => sc.setKey(b.name, b.value))
    return json(res, 200, { ok: true })
  }

  /** /toolbox/<x> -> Toolbox /api/<x>, with Toolbox's own key added here so the phone needs one key. */
  /** "Change it…" with the model the user picked (Claude via the CLI, local via LiteLLM). */
  async function draftWith(b: any) {
    const parsed = typeof b.model === 'string' ? parseModelId(b.model) : null
    if (!parsed || parsed.engine === 'codex') throw new HubError(400, 'Unknown model')
    if (!isToolKind(b.kind)) throw new HubError(400, 'Bad kind')
    if (typeof b.request !== 'string' || !b.request.trim()) throw new HubError(400, 'Say what you want')
    if (String(b.id ?? '').includes(':')) throw new HubError(400, "This comes from a plugin, so it can't be changed here")
    const current = typeof b.current === 'string' ? b.current : undefined
    const id = typeof b.id === 'string' ? b.id : undefined
    const { system, prompt } = draftPrompt({ kind: b.kind, current, request: b.request.trim(), id })
    try {
      const text = await o.oneShot[parsed.engine as 'claude' | 'local'].complete({
        model: parsed.name,
        effort: isEffort(b.effort) ? b.effort : 'medium',
        system,
        prompt,
        json: true,
      })
      return parseDraft(text, b.kind, id)
    } catch (err) {
      throw new HubError(502, (err as Error).message)
    }
  }

  async function toolboxProxy(req: IncomingMessage, res: ServerResponse, url: URL, rawBody?: string) {
    if (!o.toolbox) throw new HubError(503, 'Toolbox is not set up on this hub')
    const body = req.method === 'GET' ? undefined : rawBody ?? (await readRaw(req, TOOLBOX_BODY_MAX))
    const target = new URL(url.pathname.replace(/^\/toolbox\//, '/api/') + url.search, o.toolbox.url)
    await new Promise<void>((resolve, reject) => {
      const up = httpRequest(target, {
        method: req.method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: `tb=${encodeURIComponent(o.toolbox!.key)}`,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      }, (r) => {
        res.writeHead(r.statusCode ?? 502, { 'Content-Type': r.headers['content-type'] ?? 'application/json', 'Cache-Control': 'no-store' })
        r.pipe(res)
        r.on('end', resolve)
        r.on('error', reject)
      })
      up.on('error', () => reject(new HubError(502, 'Toolbox is not answering')))
      up.end(body)
    })
  }
}

/**
 * A sent file. Only photos open in the page; everything else downloads, typed as plain bytes and boxed
 * in a sandbox, so an uploaded HTML or SVG file can never run as part of Limeade.
 */
function sendAttachment(res: ServerResponse, file: StoredAttachment) {
  const inline = isPreviewableImage(file.type)
  res.writeHead(200, {
    'Content-Type': inline ? file.type : 'application/octet-stream',
    'Content-Length': file.size,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    // The bytes behind an upload id never change; private keeps them out of Cloudflare's cache.
    'Cache-Control': 'private, max-age=604800, immutable',
  })
  createReadStream(file.path).on('error', () => res.destroy()).pipe(res)
}

/** Text files up to this size open as numbered lines when the browser goes to them. */
const SOURCE_PAGE_BYTES = 2 * 1024 * 1024
/** Linked files the browser shows as they are (pages, pictures, PDFs); other text opens as numbered lines. */
const OPENS_AS_ITSELF = /^(text\/html|image\/|application\/pdf)/

/**
 * The browser itself going to the address (a tapped link), not a page's script, style or fetch, which
 * must get the file as it is. Without Sec-Fetch-Dest, an Accept that asks for HTML.
 */
function opensAsPage(req: IncomingMessage): boolean {
  const dest = req.headers['sec-fetch-dest']
  return dest ? dest === 'document' : /text\/html/.test(String(req.headers.accept ?? ''))
}

function sendPage(res: ServerResponse, status: number, html: string, csp: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
  })
  res.end(html)
}

/** What a linked file opens as in the browser; anything else downloads. */
const OPENS_AS: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
}

/**
 * A linked file. A page may run its own scripts (diagrams usually do), but in a sandbox with no origin of
 * its own, so it can never act as Limeade or read anything of the hub's.
 */
function sendHomeFileBody(res: ServerResponse, path: string, size: number) {
  const type = OPENS_AS[extname(path).toLowerCase()]
  const name = path.split('/').at(-1) ?? 'file'
  res.writeHead(200, {
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Length': size,
    'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads',
    'Cache-Control': 'no-store',
  })
  createReadStream(path).on('error', () => res.destroy()).pipe(res)
}

/**
 * cloudflared also connects from 127.0.0.1, so a loopback address alone proves nothing: tunnel traffic
 * always carries Cf-* headers, and the Host must be a local name too.
 */
/**
 * A request from a browser on this computer: over loopback, not through Cloudflare, and addressed to
 * localhost (or a name listed as this computer's), so a web page can't reach it through a DNS trick.
 */
export function isLocalDevRequest(req: IncomingMessage, trustedHosts: readonly string[] = []): boolean {
  const addr = req.socket?.remoteAddress ?? ''
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
  const viaCloudflare = Object.keys(req.headers).some((k) => k.startsWith('cf-'))
  return loopback && !viaCloudflare && (host === 'localhost' || host === '127.0.0.1' || trustedHosts.includes(host))
}

/** Changes made with the browser's sign-in must come from this site's own pages. */
function sameOrigin(req: IncomingMessage): boolean {
  try {
    return new URL(String(req.headers.origin)).host === req.headers.host
  } catch {
    return false
  }
}

function traceFields(ins: Insights) {
  const s = ins.settings()
  return { traces: s.recording, tracesKeepDays: s.keepDays, tracesDailyDays: s.dailyDays }
}

function pathPart(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    throw new HubError(400, 'Bad path')
  }
}

/** Chat and approval ids are not secret, but keep logs short. */
function redact(route: string): string {
  if (route.startsWith('/files/')) return '/files/…'
  return route.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id')
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sseHead(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
}

function send(res: ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

async function readRaw(req: IncomingMessage, max: number): Promise<string> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > max) throw new HubError(413, 'Too big')
  }
  return raw
}

async function readJson(req: IncomingMessage, max: number): Promise<any> {
  const raw = await readRaw(req, max)
  try {
    const v = raw ? JSON.parse(raw) : {}
    return v && typeof v === 'object' ? v : {}
  } catch {
    throw new HubError(400, 'Body must be JSON')
  }
}

/** Roles and runs come with built-in workers; a server whose workers are its own scripts has none. */
function need(r: Roles | null | undefined): Roles {
  if (!r) throw new HubError(503, "Roles and runs are for Limeade's built-in workers; this hub's workers are its own scripts")
  return r
}
