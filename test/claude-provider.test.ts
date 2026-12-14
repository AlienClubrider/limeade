// The provider the user set up for Claude Code, for sandboxed runs: what passes on, what refuses and why, and
// how the CLI adapter hands the key over (a key helper reading a file, never the environment its tools inherit).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { claudeProvider } from '../src/domain/claude-provider.ts'
import { ClaudeCli, turnSettings } from '../src/adapters/claude-cli.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const ok = (r: ReturnType<typeof claudeProvider>) => {
  if (!r.ok) throw new Error(r.problem)
  return r.provider
}

test('no provider set up: nothing to pass on, so the sign-in Claude Code reads itself is used', () => {
  assert.deepEqual(ok(claudeProvider({ PATH: '/bin', HOME: '/h' }, null)), { env: {}, key: null, settings: {}, denyRead: [] })
})

test('a gateway: its address and models go in the environment, its token only as the key', () => {
  const p = ok(claudeProvider({ PATH: '/bin', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'tok-1', ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus', GITHUB_TOKEN: 'gh' }, null))
  assert.deepEqual(p.env, { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus' })
  assert.equal(p.key, 'tok-1')
  // An API key the same way.
  assert.equal(ok(claudeProvider({ ANTHROPIC_API_KEY: 'sk-1' }, null)).key, 'sk-1')
})

test("Claude Code's settings.json env wins over the hub's, and its own key and refresh commands pass on", () => {
  const p = ok(claudeProvider(
    { ANTHROPIC_BASE_URL: 'https://old.example' },
    { env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_MODEL: 'corp', API_TIMEOUT_MS: 600000 }, apiKeyHelper: '~/bin/gw-key', gcpAuthRefresh: 'gcloud auth login', model: 'x' } as never,
  ))
  assert.deepEqual(p.env, { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_MODEL: 'corp', API_TIMEOUT_MS: '600000' })
  assert.deepEqual(p.settings, { apiKeyHelper: '~/bin/gw-key', gcpAuthRefresh: 'gcloud auth login' })
  assert.equal(p.key, null)
})

test('clouds: Bedrock on a profile and Vertex on a key file pass on, and the key file is fenced off', () => {
  const b = ok(claudeProvider({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'work', AWS_REGION: 'us-east-1' }, { awsAuthRefresh: 'aws sso login' }))
  assert.deepEqual(b.env, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'work', AWS_REGION: 'us-east-1' })
  assert.deepEqual(b.settings, { awsAuthRefresh: 'aws sso login' })
  const v = ok(claudeProvider({ CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'p', CLOUD_ML_REGION: 'us-east5', GOOGLE_APPLICATION_CREDENTIALS: '/keys/sa.json' }, null))
  assert.equal(v.env.GOOGLE_APPLICATION_CREDENTIALS, '/keys/sa.json')
  assert.deepEqual(v.denyRead, ['/keys/sa.json'])
  // AWS keys in the environment mean nothing when Bedrock isn't on.
  assert.equal(claudeProvider({ AWS_SECRET_ACCESS_KEY: 's' }, null).ok, true)
})

test("setups whose secret could only go in Claude Code's environment refuse, naming it", () => {
  const no = (env: Record<string, string>, s: object | null, re: RegExp) => {
    const r = claudeProvider(env, s as never)
    assert.equal(r.ok, false)
    assert.match((r as { problem: string }).problem, re)
  }
  no({ ANTHROPIC_BASE_URL: 'https://gw', ANTHROPIC_CUSTOM_HEADERS: 'x-key: 1' }, null, /ANTHROPIC_CUSTOM_HEADERS/)
  no({}, { env: { ANTHROPIC_CUSTOM_HEADERS: 'x-key: 1' } }, /ANTHROPIC_CUSTOM_HEADERS/)
  no({ CLAUDE_CODE_OAUTH_TOKEN: 't' }, null, /CLAUDE_CODE_OAUTH_TOKEN/)
  no({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 't' }, null, /Bedrock.*AWS_BEARER_TOKEN_BEDROCK.*AWS_PROFILE/)
  no({ CLAUDE_CODE_USE_BEDROCK: 'true', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's' }, null, /AWS_SECRET_ACCESS_KEY/)
  no({ CLAUDE_CODE_USE_BEDROCK: '1' }, { awsCredentialExport: 'get-creds' }, /awsCredentialExport/)
  no({ CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_API_KEY: 'k' }, null, /ANTHROPIC_FOUNDRY_API_KEY/)
  no({ HTTPS_PROXY: 'http://me:pw@proxy:8080' }, null, /proxy password in HTTPS_PROXY/)
  no({ ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b' }, null, /different keys/)
  // Every refusal says the tools would read it and what to do instead.
  const r = claudeProvider({ ANTHROPIC_CUSTOM_HEADERS: 'x' }, null) as { problem: string }
  assert.match(r.problem, /sandboxed tools/)
  assert.match(r.problem, /regular chat/)
})

test("the CLI adapter: a sandboxed turn's key reaches Claude Code through a key helper, never its environment", async () => {
  const sandbox = { settings: { sandbox: { enabled: true } }, env: { FAKE_NODE: process.execPath, PATH: process.env.PATH!, ANTHROPIC_BASE_URL: 'https://gw.example' }, apiKey: "tok-'1" }
  const s = turnSettings({ model: 'opus', sandbox }, undefined, "/t/it's/provider-key") as any
  assert.equal(s.apiKeyHelper, `cat '/t/it'\\''s/provider-key'`)
  // A local endpoint keeps its own (empty) helper; no key file then.
  assert.equal((turnSettings({ model: 'q', sandbox }, { url: 'http://l:4000', key: null }, '/t/k') as any).apiKeyHelper, '')

  const bin = fileURLToPath(new URL('./fixtures/settings-claude.sh', import.meta.url))
  const turnsDir = tempDir('turns-')
  const cli = new ClaudeCli({ bin, cwd: '/tmp', turnsDir, turnTimeoutMs: 10_000 })
  const seen = JSON.parse((await cli.run({ prompt: 'hi', history: [], model: 'opus', effort: 'low', mode: 'acceptEdits', sessionId: null, signal: new AbortController().signal, onEvent: () => {}, sandbox })).text)
  assert.equal(seen.helperKey, "tok-'1")
  assert.deepEqual(seen.env, { ANTHROPIC_BASE_URL: 'https://gw.example' })
  assert.ok(!seen.args.join(' ').includes('tok-'))
  // The turn's folder (and its key file) is gone once it ends.
  assert.ok(!readdirSync(turnsDir).some((d) => existsSync(`${turnsDir}/${d}/provider-key`)))
})
