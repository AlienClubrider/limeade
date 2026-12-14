// The model provider the user set up for Claude Code (a gateway, Bedrock, Vertex, Foundry, an API key), for
// sandboxed runs, whose environment is filtered and whose user settings don't load (Playground tests and its
// Assistant panel). A regular chat gets it from the hub's environment and ~/.claude/settings.json as is.
//
// A sandboxed run's shell commands inherit Claude Code's environment, so a key never goes there: it goes to
// Claude Code through a key helper that reads it from a file the sandbox can't read (adapters/claude-cli.ts).
// A secret that can't be moved off the environment that way makes the run refuse, naming it.

/** What a sandboxed Claude Code run needs to reach the user's provider. */
export interface ClaudeProvider {
  /** Plain variables for Claude Code's environment: where to send requests, which models, which cloud. */
  env: Record<string, string>
  /** The key or token, for the key helper; null when there's none (a sign-in, a cloud's own login, the user's own helper). */
  key: string | null
  /** The user's own commands from their settings that get or refresh credentials (apiKeyHelper, awsAuthRefresh, gcpAuthRefresh). */
  settings: Record<string, string>
  /** Credential files the provider names that the run's tools must not read. */
  denyRead: string[]
}

export type ProviderSetup = { ok: true; provider: ClaudeProvider } | { ok: false; problem: string }

/** The parts of Claude Code's user settings (~/.claude/settings.json) that say how it reaches its model. */
export interface ClaudeUserSettings {
  env?: Record<string, unknown>
  apiKeyHelper?: unknown
  awsAuthRefresh?: unknown
  gcpAuthRefresh?: unknown
  awsCredentialExport?: unknown
}

/** Variables that say where and how to reach the model, with no secret in them. */
const PLAIN = new RegExp(
  '^(' +
    [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION',
      'ANTHROPIC_DEFAULT_(OPUS|SONNET|HAIKU)_MODEL(_NAME|_DESCRIPTION)?', 'CLAUDE_CODE_SUBAGENT_MODEL',
      'ANTHROPIC_(BEDROCK|VERTEX|FOUNDRY)_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_VERTEX_PROJECT_ID',
      'CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)', 'CLAUDE_CODE_SKIP_(BEDROCK|VERTEX|FOUNDRY)_AUTH',
      'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
      'CLOUD_ML_REGION', 'VERTEX_REGION_[A-Z0-9_]+', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS',
      'API_TIMEOUT_MS', 'DISABLE_PROMPT_CACHING', 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
      'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
    ].join('|') +
    ')$',
)

/** Variables that name a credential file: passed on, and fenced off from the run's tools. */
const CREDENTIAL_FILES = ['GOOGLE_APPLICATION_CREDENTIALS', 'AWS_SHARED_CREDENTIALS_FILE']

const on = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim())

/**
 * The user's provider for a sandboxed run, from the hub's environment and Claude Code's user settings (whose
 * `env` wins, as in Claude Code). Not ok, with the reason in words, when a secret it needs could only reach
 * Claude Code through its environment.
 */
export function claudeProvider(env: Readonly<Record<string, string | undefined>>, settings: ClaudeUserSettings | null): ProviderSetup {
  const all: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) all[k] = v
  for (const [k, v] of Object.entries(settings?.env ?? {})) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') all[k] = String(v)
  const has = (k: string) => (all[k] ?? '') !== ''
  const bedrock = on(all.CLAUDE_CODE_USE_BEDROCK)
  const foundry = on(all.CLAUDE_CODE_USE_FOUNDRY)

  const refuse = (what: string, instead: string): ProviderSetup => ({
    ok: false,
    problem: `Claude Code is set up with ${what}, which the Playground can't pass on without its sandboxed tools being able to read it. ${instead}`,
  })
  if (has('ANTHROPIC_CUSTOM_HEADERS')) return refuse('custom request headers (ANTHROPIC_CUSTOM_HEADERS)', 'Send the key with ANTHROPIC_AUTH_TOKEN or an apiKeyHelper instead, or use a regular chat.')
  if (has('CLAUDE_CODE_OAUTH_TOKEN')) return refuse('a sign-in token in its environment (CLAUDE_CODE_OAUTH_TOKEN)', 'Sign in with `claude` and /login instead, or use a regular chat.')
  if (bedrock) {
    const secret = ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_ACCESS_KEY_ID'].find(has)
    if (secret) return refuse(`Amazon Bedrock keys in its environment (${secret})`, 'Use an AWS profile (AWS_PROFILE) instead, or a regular chat.')
    if (typeof settings?.awsCredentialExport === 'string' && settings.awsCredentialExport) return refuse('Amazon Bedrock keys from awsCredentialExport', 'Use an AWS profile (AWS_PROFILE) or awsAuthRefresh instead, or a regular chat.')
  }
  if (foundry && has('ANTHROPIC_FOUNDRY_API_KEY')) return refuse('a Microsoft Foundry key in its environment (ANTHROPIC_FOUNDRY_API_KEY)', 'Sign in with the Azure CLI instead, or use a regular chat.')
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
    if (/\/\/[^/@]*:[^/@]*@/.test(all[k] ?? '')) return refuse(`a proxy password in ${k}`, 'Use a proxy without a password in its address, or a regular chat.')
  }
  const token = all.ANTHROPIC_AUTH_TOKEN || null
  const apiKey = all.ANTHROPIC_API_KEY || null
  if (token && apiKey && token !== apiKey) return refuse('both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY, set to different keys', 'Keep just the one your provider needs.')

  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(all)) if (PLAIN.test(k) && v !== '') out[k] = v
  const own: Record<string, string> = {}
  for (const k of ['apiKeyHelper', 'awsAuthRefresh', 'gcpAuthRefresh'] as const) {
    const v = settings?.[k]
    if (typeof v === 'string' && v.trim()) own[k] = v
  }
  return {
    ok: true,
    provider: { env: out, key: token ?? apiKey, settings: own, denyRead: CREDENTIAL_FILES.flatMap((k) => (out[k]?.startsWith('/') ? [out[k]!] : [])) },
  }
}
