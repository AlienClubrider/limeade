// The routing miss of 2026-12-24 04:37Z: a plan whose first line said to only keep it was split by
// the dispatcher, and three workers started. A message to keep for later is the Assistant's to save; nothing starts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routeAssistantFirst, savesForLater, type RouterJob } from '../src/domain/router.ts'
import { dispatchSystem } from '../src/domain/dispatcher.ts'
import { AssistantRouter } from '../src/app/assistant-router.ts'

const PLAN = 'The shop app needs a tidy-up of its old pages. It also needs tests for the cart. The images should move to a CDN too.'
const MISS = `Okay, hold this as a note for now\n\nhttps://example.com/guide/\n\n${PLAN}`

const SAVES = [
  MISS,
  MISS.replace(/\s+/g, ' '),
  'Okay, hold this as a note for now',
  'keep this as info for now',
  `Save this for later: ${PLAN}`,
  `${PLAN} Don't start any of this yet`,
  `${PLAN}\nDon’t start on this yet, just remember it`,
  `${PLAN} Please note this down for later.`,
  'remember these ideas for later. new logo, faster search',
  "don't do anything yet. build the shop page, then write its tests",
]

const WORK = [
  'For now just add a dark mode toggle to the settings page, we can do the other themes later',
  'Fix the upload timeout on the shop site, the redesign can come later',
  'Add a save for later button to the product page',
  'Build a page where people save this for later',
  'Put the blog redesign on the backlog for later, and fix the broken image upload',
  "Write the migration plan. Don't start the server yet.",
  'Save this file as a PDF',
  'keep it for now',
]

const three = JSON.stringify({ parts: [
  { to: 'assistant', text: 'Okay, hold this as a note for now' },
  { to: 'new', text: 'a tidy-up of its old pages', title: 'Tidy pages' },
  { to: 'new', text: 'tests for the cart', title: 'Cart tests' },
  { to: 'new', text: 'The images should move to a CDN', title: 'Image CDN' },
] })

function hub(answer: string) {
  const got = { started: [] as string[], assistant: [] as string[], calls: 0 }
  const router = new AssistantRouter({
    workerChats: () => [], sendTo: async () => {}, say: async () => {},
    startWorker: async (o: { title: string }) => { got.started.push(o.title); return { slug: 'w', chatId: 'w' } },
    toAssistant: async (t: string) => { got.assistant.push(t) }, dispatch: () => true, assistantLast: () => '',
    classify: async () => { got.calls++; return answer },
    roles: async () => ['developer'], folder: () => '/tmp', logFile: null,
  } as unknown as ConstructorParameters<typeof AssistantRouter>[0])
  return { router, got }
}

test('save for later: the whole message goes to the Assistant and no worker starts, whatever the model would say', async () => {
  for (const text of SAVES) {
    assert.deepEqual(routeAssistantFirst(text, []), { route: { kind: 'assistant' }, reason: 'rule:save-for-later' }, text)
    const { router, got } = hub(three)
    await router.handle(text)
    assert.deepEqual(got, { started: [], assistant: [text], calls: 0 }, text)
  }
})

test('save for later: a real request with "for now", "later" or "save" in it still starts a worker', async () => {
  for (const text of WORK) {
    assert.equal(savesForLater(text), false, text)
    const { router, got } = hub(JSON.stringify({ parts: [{ to: 'new', text, title: 'The job' }] }))
    await router.handle(text)
    assert.deepEqual([got.started, got.assistant], [['The job'], []], text)
  }
})

test('save for later: a few words that may answer a waiting job stay the model\'s; the dispatcher is told the rest', () => {
  const waiting: RouterJob = { chatId: 'c1', title: 'Old drafts', said: ['clean up the drafts'], busy: false, lastReply: 'Delete the old draft or keep it?' }
  assert.notEqual(routeAssistantFirst('keep it for later', [waiting])?.reason, 'rule:save-for-later')
  assert.equal(routeAssistantFirst(MISS, [waiting])?.reason, 'rule:save-for-later')
  assert.match(dispatchSystem([], "jot these down, we'll get to them another day. new logo, faster search"), /only wants things kept for later/)
  // Any other message gets the instructions exactly as they were.
  assert.equal(dispatchSystem(['writer'], 'write a haiku into rain.md'), dispatchSystem(['writer']))
  assert.doesNotMatch(dispatchSystem([]), /only wants things kept for later/)
})
