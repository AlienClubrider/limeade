import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanNotes, MAX_NOTES, readable, ROUTER_ROLE, withNotes } from '../src/domain/router-role.ts'
import { RouterRole, NOTES_KEY } from '../src/app/router-role.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'
import type { RouterView } from '../src/app/router-model.ts'

test('router role notes: trimmed text, none for null, too long or not text refused', () => {
  assert.equal(cleanNotes(null), '')
  assert.equal(cleanNotes('  Garden stuff goes to designer.\r\n'), 'Garden stuff goes to designer.')
  assert.throws(() => cleanNotes(5), /text or null/)
  assert.throws(() => cleanNotes('x'.repeat(MAX_NOTES + 1)), /under/)
})

test('router role notes: added after the shipped instructions, which stay whole; none leaves them as shipped', () => {
  assert.equal(withNotes('SHIPPED', ''), 'SHIPPED')
  const s = withNotes('SHIPPED', 'Recipes go to the writer.')
  assert.ok(s.startsWith('SHIPPED\n\n'))
  assert.match(s, /Recipes go to the writer\.\n\nReply with the JSON only\.$/)
  assert.ok(readable('sure: {"assistant": true}'))
  assert.ok(!readable('I think the writer should take it'))
  assert.ok(!readable('[1]'))
})

function settingsDoc(init: Record<string, string> = {}) {
  const kv = { ...init }
  return { kv, get: () => kv, set: async (k: string, v: string) => void (kv[k] = v) }
}
const modelView: RouterView = { engine: 'claude', model: 'claude:haiku', engineLabel: 'Claude Code', modelLabel: 'Haiku 5.5', source: 'default', problem: null, lastMs: null }

test('router role view: built in, its model is the router model (Settings), the shipped instructions list the roles', async () => {
  const settings = settingsDoc()
  const role = new RouterRole({ settings, model: { view: async () => modelView }, roles: async () => ['developer', 'writer'] })
  const v = await role.view()
  assert.equal(v.id, ROUTER_ROLE.id)
  assert.equal(v.builtin, true)
  assert.deepEqual(v.model, modelView)
  assert.match(v.instructions, /from: developer; writer/)
  assert.match(v.instructions, /\{"job": <n>\}/)
  assert.equal(v.notes, '')
  assert.equal((await role.setNotes('Recipes go to the writer.')).notes, 'Recipes go to the writer.')
  assert.equal(settings.kv[NOTES_KEY], 'Recipes go to the writer.')
  assert.equal((await role.setNotes(null)).notes, '')
  // A saved value that can't be used (edited by hand, too long) routes as shipped.
  settings.kv[NOTES_KEY] = 'x'.repeat(MAX_NOTES + 5)
  assert.equal(role.notes(), '')
})

function routerWith(notes: string, answer: (system: string) => string) {
  const systems: string[] = []
  const started: string[] = []
  const router = new AssistantRouter({
    workerChats: () => [],
    sendTo: async () => {},
    startWorker: async (o) => (started.push(o.title), { slug: 'w1', chatId: 'w1' }),
    say: async () => {},
    lastReport: async () => null,
    toAssistant: async () => {},
    classify: async (system) => (systems.push(system), answer(system)),
    routingNotes: () => notes,
    roles: async () => ['developer'],
    folder: () => '/tmp',
    logFile: null,
  })
  return { router, systems, started }
}

test('routing with no notes is as shipped: one call, the instructions untouched', async () => {
  const h = routerWith('', () => '{"assistant": true}')
  const d = await h.router.decide('hmm, about that thing from before', [])
  assert.equal(d.route.kind, 'assistant')
  assert.equal(h.systems.length, 1)
  assert.doesNotMatch(h.systems[0]!, /routing notes/)
})

test('routing with notes: the model gets them; an answer they spoil is asked again without them', async () => {
  const ok = routerWith('Garden questions are new work for the developer.', () => '{"new": "Garden plan", "role": "developer"}')
  const d = await ok.router.decide('the garden beds need a plan', [])
  assert.deepEqual(d.route, { kind: 'new', title: 'Garden plan' })
  assert.equal(ok.systems.length, 1)
  assert.match(ok.systems[0]!, /Garden questions are new work/)

  const spoilt = routerWith('Answer in a friendly sentence.', (s) => (/routing notes/.test(s) ? 'Sure! I would send that to a new job.' : '{"new": "Garden plan", "role": "developer"}'))
  const d2 = await spoilt.router.decide('the garden beds need a plan', [])
  assert.deepEqual(d2.route, { kind: 'new', title: 'Garden plan' })
  assert.equal(spoilt.systems.length, 2)
  assert.doesNotMatch(spoilt.systems[1]!, /routing notes/)
})
