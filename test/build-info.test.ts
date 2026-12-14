import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { codeFingerprint, readBuildInfo } from '../src/adapters/build-info.ts'
import { tempDir } from './fixtures/temp-dir.ts'

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_COMMITTER_DATE: '2026-12-14T10:00:00Z' },
  }).trim()

/** A tiny Limeade: package.json and a little code. */
function app(dir: string): string {
  writeFileSync(join(dir, 'package.json'), '{"version":"1.3.0"}')
  mkdirSync(join(dir, 'src', 'domain'), { recursive: true })
  writeFileSync(join(dir, 'src', 'domain', 'a.ts'), 'export const a = 1\n')
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'app.js'), 'go()\n')
  return dir
}

function commit(dir: string): void {
  git(dir, 'init', '-q')
  git(dir, 'add', '.')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
}

test('build info: from a git checkout, the version, a code fingerprint and the commit date', () => {
  const dir = app(tempDir('limeade-build-'))
  commit(dir)
  const b = readBuildInfo(dir, '1.3.0')
  assert.equal(b.version, '1.3.0')
  assert.match(b.code ?? '', /^[0-9a-f]{7}$/)
  assert.equal(Date.parse(b.committedAt ?? ''), Date.parse('2026-12-14T10:00:00Z'), b.committedAt)
})

test('build info: without git, the version and fingerprint but no date (nothing made up)', () => {
  const dir = app(tempDir('limeade-build-'))
  assert.deepEqual(readBuildInfo(dir, '1.3.0'), { version: '1.3.0', code: codeFingerprint(dir) })
})

test('fingerprint: same code gives the same one on another computer; any change, or a new file, changes it', () => {
  const a = app(tempDir('limeade-build-'))
  commit(a) // a checkout (.git, docs) and an installed copy (node_modules, build.json) match on code alone
  const b = tempDir('limeade-build-')
  for (const f of ['package.json', 'src', 'public']) cpSync(join(a, f), join(b, f), { recursive: true })
  mkdirSync(join(b, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(b, 'node_modules', 'x', 'i.js'), '1')
  writeFileSync(join(b, 'build.json'), '{}')
  mkdirSync(join(a, 'docs'))
  writeFileSync(join(a, 'docs', 'guide.md'), 'homelab notes')
  assert.equal(codeFingerprint(b), codeFingerprint(a))
  const before = codeFingerprint(b)
  writeFileSync(join(b, 'public', 'app.js'), 'go(2)\n')
  assert.notEqual(codeFingerprint(b), before)
  writeFileSync(join(b, 'public', 'app.js'), 'go()\n')
  writeFileSync(join(b, 'src', 'new.ts'), '')
  assert.notEqual(codeFingerprint(b), before)
})

test('build info: installed inside another repo, that repo’s date is not shown', () => {
  const repo = app(tempDir('limeade-build-'))
  commit(repo)
  const inner = join(repo, 'node_modules', 'limeade')
  mkdirSync(inner, { recursive: true })
  app(inner)
  assert.equal(readBuildInfo(inner, '1.3.0').committedAt, undefined)
})

test('build info: an installed copy (no .git) takes the date from the installer’s build.json, checked', () => {
  const dir = app(tempDir('limeade-build-'))
  writeFileSync(join(dir, 'build.json'), '{"committedAt":"2026-12-14T10:00:00+00:00"}\n')
  assert.equal(readBuildInfo(dir, '1.3.0').committedAt, '2026-12-14T10:00:00+00:00')
  writeFileSync(join(dir, 'build.json'), '{"committedAt":"soon"}\n')
  assert.equal(readBuildInfo(dir, '1.3.0').committedAt, undefined)
})

test('installer stamp: the commit date from a clone; nothing elsewhere', async () => {
  // Plain JavaScript (the installer runs from node_modules), so no types to check here.
  const { buildStamp } = (await import(new URL('../bin/build-stamp.mjs', import.meta.url).href)) as {
    buildStamp(dir: string): { committedAt: string } | null
  }
  const clone = app(tempDir('limeade-build-'))
  commit(clone)
  assert.equal(Date.parse(buildStamp(clone)?.committedAt ?? ''), Date.parse('2026-12-14T10:00:00Z'))
  assert.equal(buildStamp(tempDir('limeade-build-')), null)
})
