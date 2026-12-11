import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODEL_PRICES, addTokens, costOf, priceFor, turnCost } from '../src/domain/model-prices.ts'

test('model ids find their price row: exact, CLI alias, provider prefix, date suffix, 1M tag; unknown is null', () => {
  assert.equal(priceFor('claude-opus-5-5')?.input, 4)
  assert.equal(priceFor('opus')?.input, 4)
  assert.equal(priceFor('claude:sonnet')?.output, 10)
  assert.equal(priceFor('claude-opus-5-5[1m]')?.input, 4)
  assert.equal(priceFor('anthropic.claude-haiku-4-5-20251001')?.input, 1)
  assert.equal(priceFor('claude-fable-5-2')?.output, 40)
  assert.equal(priceFor('gpt-6.1-sol')?.cachedInput, 0.1)
  assert.equal(priceFor('codex:gpt-6-astra')?.input, 10)
  assert.equal(priceFor('openai/gpt-6-luna')?.output, 0.5)
  assert.equal(priceFor('GPT-6.1-Terra')?.input, 1)
  assert.equal(priceFor('llama3.1-8b'), null)
  assert.equal(priceFor(''), null)
  assert.equal(priceFor(undefined), null)
})

test('every row says where its price came from and when it was checked, and no id is in two rows', () => {
  const seen = new Set<string>()
  for (const p of MODEL_PRICES) {
    assert.match(p.source, /^https:\/\/(platform\.claude\.com|developers\.openai\.com)\//)
    assert.match(p.checked, /^\d{4}-\d{2}-\d{2}$/)
    for (const id of p.ids) {
      assert.ok(!seen.has(id), id)
      seen.add(id)
    }
  }
})

test('cost: fresh input, cache reads, cache writes and output each at their own rate', () => {
  const opus = priceFor('claude-opus-5-5')!
  // 10K fresh × $4 + 40K read × $0.20 + 2K written × $5 + 15K out × $20, per 1M
  const usd = costOf(opus, { in: 52_000, cached: 40_000, cacheWrite: 2_000, out: 15_000 })
  assert.ok(Math.abs(usd - (0.04 + 0.008 + 0.01 + 0.3)) < 1e-12)
  // reasoning is already part of output: not counted twice
  const sol = priceFor('gpt-6.1-sol')!
  assert.equal(costOf(sol, { in: 0, out: 1_000_000, thinking: 800_000 }), 10)
  // bad numbers never go below zero
  assert.equal(costOf(sol, { in: 10, cached: 50, out: 0 }), 50 * 0.1 / 1e6)
})

test("a turn's cost: local is free, the engine's own figure wins, else tokens × price, else unknown", () => {
  const tokens = { in: 1_000_000, out: 0 }
  assert.equal(turnCost({ local: true, reported: 3, tokens, model: 'opus' }), 0)
  assert.equal(turnCost({ local: false, reported: 0.5, tokens, model: 'gpt-6.1-sol' }), 0.5)
  assert.equal(turnCost({ local: false, tokens, model: 'gpt-6.1-sol' }), 2)
  assert.equal(turnCost({ local: false, tokens, model: 'mystery-model' }), null)
  assert.equal(turnCost({ local: false, model: 'gpt-6.1-sol' }), null)
})

test('tokens from several calls add up', () => {
  const sum = addTokens(addTokens(null, { in: 10, out: 1, cached: 4 }), { in: 5, out: 2, cacheWrite: 3, thinking: 1 })
  assert.deepEqual(sum, { in: 15, out: 3, cached: 4, cacheWrite: 3, thinking: 1 })
})

test('every Codex model in the picker has a price', async () => {
  const { CODEX_MODELS } = await import('../src/domain/models.ts')
  for (const m of CODEX_MODELS) assert.ok(priceFor(m.id), m.id)
})
