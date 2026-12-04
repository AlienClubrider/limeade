// A stand-in for the Codex CLI in tests: `sandbox` exits as the config says, `exec` records what it was
// given (beside its CODEX_HOME) and prints a recorded `codex exec --json` run. Config switches (in the
// run's config.toml): fake_sandbox_exit, fake_refresh (rewrites auth.json), fake_hang, fake_fail.
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const home = process.env.CODEX_HOME
const config = readFileSync(join(home, 'config.toml'), 'utf8')
const flag = (k) => new RegExp(`^${k} = (\\S+)`, 'm').exec(config)?.[1]
if (process.argv[2] === 'sandbox') {
  if (flag('fake_sandbox_exit') && flag('fake_sandbox_exit') !== '0') process.stderr.write('bwrap: No permissions to create new namespace\n')
  process.exit(Number(flag('fake_sandbox_exit') ?? 0))
}
let stdin = ''
process.stdin.on('data', (d) => (stdin += d))
process.stdin.on('end', () => {
  writeFileSync(join(dirname(home), 'seen.json'), JSON.stringify({
    argv: process.argv.slice(2), env: process.env, config, stdin,
    skills: existsSync(join(home, 'skills')) ? readdirSync(join(home, 'skills')).sort() : [],
    auth: existsSync(join(home, 'auth.json')) ? readFileSync(join(home, 'auth.json'), 'utf8') : null,
  }))
  if (flag('fake_refresh') === 'true') writeFileSync(join(home, 'auth.json'), '{"tokens":"refreshed"}')
  if (flag('fake_hang') === 'true') return setInterval(() => {}, 1000)
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
  out({ type: 'thread.started', thread_id: 't-1' })
  out({ type: 'turn.started' })
  out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'npm test'", aggregated_output: '', exit_code: null, status: 'in_progress' } })
  out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'npm test'", aggregated_output: 'ok\n', exit_code: 0, status: 'completed' } })
  out({ type: 'item.completed', item: { id: 'item_2', type: 'reasoning', text: 'thinking' } })
  out({ type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [{ path: 'hello.txt', kind: 'add' }], status: 'completed' } })
  out({ type: 'item.started', item: { id: 'item_4', type: 'command_execution', command: "/bin/bash -lc 'curl -sS https://example.com'", aggregated_output: '', exit_code: null, status: 'in_progress' } })
  out({ type: 'item.completed', item: { id: 'item_4', type: 'command_execution', command: "/bin/bash -lc 'curl -sS https://example.com'", aggregated_output: 'curl: (6) Could not resolve host', exit_code: 6, status: 'failed' } })
  if (flag('fake_fail') === 'true') {
    out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer sk-abcdefghijklmnopqrstuvwxyz123456' } })
    process.exit(1)
  }
  out({ type: 'item.completed', item: { id: 'item_5', type: 'agent_message', text: 'Tests pass; added hello.txt. The network is off, so curl failed.' } })
  out({ type: 'turn.completed', usage: { input_tokens: 44706, cached_input_tokens: 33394, output_tokens: 122, reasoning_output_tokens: 7 } })
})
