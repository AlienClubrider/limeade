import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const jobs = createRequire(import.meta.url)('../public/running-jobs.js')

const roleName = (id?: string) => (id && id !== '-' ? id[0]!.toUpperCase() + id.slice(1) : null)
const workers = [
  { id: 'a', title: 'Shop codes', state: 'working', role: 'developer', activity: 'Running npm test' },
  { id: 'b', title: 'Landlord reply', state: 'needs', role: 'writer', activity: null },
  { id: 'c', title: 'Logo ideas', state: 'working', agent: 'designer', activity: null },
]

test('running jobs: only working workers, each with its role and latest step', () => {
  assert.deepEqual(jobs.rows(workers, roleName), [
    { id: 'a', title: 'Shop codes', role: 'Developer', now: 'Running npm test' },
    { id: 'c', title: 'Logo ideas', role: 'Designer', now: 'Working' },
  ])
  assert.equal(jobs.detail(jobs.rows(workers, roleName)[0]), 'Developer · Running npm test')
  assert.equal(jobs.detail({ title: 'x', role: null, now: 'Working' }), 'Working')
})

test('running jobs: one line, naming the job for one and the count for more; nothing when none run', () => {
  const rs = jobs.rows(workers, roleName)
  assert.equal(jobs.line(rs.slice(0, 1)), 'Shop codes · Running npm test')
  assert.equal(jobs.line(rs), '2 jobs running · Shop codes: Running npm test')
  assert.equal(jobs.line(jobs.rows([workers[1]], roleName)), '')
  assert.deepEqual(jobs.rows(null, roleName), [])
})
