// User docs stay readable: README.md and every docs/*.md (top level; design records in subfolders are
// exempt) are at most 4,000 characters. Too long: cut detail and point to `limeade <cmd> help`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const LIMIT = 4000
const docs = ['README.md', ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => join('docs', f))]

test('docs: README.md and docs/*.md are each at most 4,000 characters', () => {
  const long = docs
    .map((f) => ({ f, n: [...readFileSync(join(root, f), 'utf8')].length }))
    .filter((d) => d.n > LIMIT)
    .map((d) => `${d.f}: ${d.n} characters (limit ${LIMIT})`)
  assert.deepEqual(long, [])
})

test('docs: every docs/*.md page is linked from README.md', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const unlinked = docs.filter((f) => f !== 'README.md' && !readme.includes(`(${f})`))
  assert.deepEqual(unlinked, [])
})
