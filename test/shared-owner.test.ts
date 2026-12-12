// One hub per home looks after the shared ~/.claude and ~/.codex (bundled skills, the default Assistant). A
// scratch or test hub with its own CONFIG_DIR must not rewrite them to point at itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fleetDirProblem, parseOwnerMark, sharedOwner } from '../src/domain/shared-owner.ts'

test('shared config: the first hub claims it, keeps it, and another hub leaves it alone unless told to take it', () => {
  const live = '/srv/live/config'
  const yes = { exists: () => true }
  assert.deepEqual(sharedOwner(null, live, yes), { owns: true, claim: true })
  assert.deepEqual(sharedOwner({ configDir: live }, live, yes), { owns: true, claim: false })
  assert.deepEqual(sharedOwner({ configDir: live }, '/tmp/scratch/config', yes), { owns: false, claim: false })
  assert.deepEqual(sharedOwner({ configDir: live }, '/tmp/scratch/config', { exists: () => false }), { owns: true, claim: true }, 'the old owner is gone')
  assert.deepEqual(sharedOwner({ configDir: live }, '/new/config', { ...yes, take: true }), { owns: true, claim: true })
  assert.equal(parseOwnerMark('{ nope'), null)
  assert.equal(parseOwnerMark('{"configDir":3}'), null)
  assert.deepEqual(parseOwnerMark('{"configDir":"/a","at":"x"}'), { configDir: '/a', at: 'x' })
})

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url))

/** Starts a real hub on a throwaway home until it's listening, then stops it. Returns what it printed. */
function runHub(home: string, configDir: string): Promise<string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, STATE_DIR: `${configDir}-state`, CONFIG_DIR: configDir, PORT: '0', WORK_DIR: home, CHAT_HOME: home,
    CLAUDE_BIN: '/bin/false', CODEX_BIN: '/bin/false', CLAUDE_CHECK_MS: '0', OLLAMA_URL: 'http://127.0.0.1:9', DO_NOT_TRACK: '1',
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let up = false
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`hub didn't start:\n${out}`)) }, 20_000)
    const on = (d: Buffer) => {
      out += d
      // Skills are written just after start: give them a moment once it's listening, then stop it.
      if (up || !/Limeade on http/.test(out)) return
      up = true
      clearTimeout(timer)
      setTimeout(() => child.kill('SIGKILL'), 1500)
    }
    child.stdout.on('data', on)
    child.stderr.on('data', on)
    child.on('exit', () => resolve(out))
  })
}

test('shared config: a scratch hub on a home another hub looks after writes no skills there; the owner does', async () => {
  const home = mkdtempSync(join(tmpdir(), 'shared-owner-'))
  try {
    const liveConfig = join(home, 'live-config')
    mkdirSync(liveConfig)
    mkdirSync(join(home, '.config'), { recursive: true })
    writeFileSync(join(home, '.config', 'limeade-shared-owner.json'), JSON.stringify({ configDir: liveConfig }))
    mkdirSync(join(home, '.claude'), { recursive: true })
    const scratch = await runHub(home, join(home, 'scratch-config'))
    assert.match(scratch, /another Limeade on this home looks after them/)
    assert.equal(existsSync(join(home, '.claude', 'skills', 'limeade-insights')), false, 'the scratch hub wrote a skill into the shared home')
    assert.equal(existsSync(join(home, '.claude', 'agents', 'assistant.md')), false)
    const owner = await runHub(home, liveConfig)
    assert.doesNotMatch(owner, /another Limeade/)
    const skill = readFileSync(join(home, '.claude', 'skills', 'limeade-insights', 'SKILL.md'), 'utf8')
    assert.match(skill, /live-config\/bin\/limeade/, 'the skill names the owner\'s own command')
    assert.equal(JSON.parse(readFileSync(join(home, '.config', 'limeade-shared-owner.json'), 'utf8')).configDir, liveConfig)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a test hub never writes into a live fleet folder (the Assistant would read its events)', () => {
  const o = { tmp: '/tmp', exists: (d: string) => d === '/h/live/config', mark: null }
  // Temp config/state with the live FLEET_HOME inherited: refused, with what to do.
  assert.match(fleetDirProblem('/h/live/fleet', '/tmp/t/config', '/tmp/t/state', o)!, /isn't: .*Set FLEET_HOME to a folder under \/tmp/)
  assert.match(fleetDirProblem('/h/live/fleet', '/h/.config/x', '/tmp/t/state', o)!, /under \/tmp/)
  assert.equal(fleetDirProblem('/tmp/t/state/fleet', '/tmp/t/config', '/tmp/t/state', o), null)
  // Claimed by the live hub: any other hub is refused, even outside the temp folder; the live one is fine.
  const live = { ...o, mark: { configDir: '/h/live/config' } }
  assert.match(fleetDirProblem('/h/live/fleet', '/h/.config/scratch', '/h/.local/state/scratch', live)!, /belongs to the hub with config \/h\/live\/config/)
  assert.equal(fleetDirProblem('/h/live/fleet', '/h/live/config', '/h/live/state', live), null)
  // Its owner is gone, or told to take it.
  assert.equal(fleetDirProblem('/h/live/fleet', '/h/.config/new', '/h/.local/state/new', { ...live, exists: () => false }), null)
  assert.equal(fleetDirProblem('/h/live/fleet', '/h/.config/new', '/h/.local/state/new', { ...live, take: true }), null)
})
