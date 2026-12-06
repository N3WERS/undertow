/**
 * F1-4: контекст «Течения» — время суток и длина сессии.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyModeWeights, contextNovelty, dayPart, longSessionWeights, normalizeMode } from './flow-context'

test('dayPart: границы суток', () => {
  assert.equal(dayPart(0), 'night')
  assert.equal(dayPart(5), 'night')
  assert.equal(dayPart(6), 'morning')
  assert.equal(dayPart(10), 'morning')
  assert.equal(dayPart(11), 'day')
  assert.equal(dayPart(16), 'day')
  assert.equal(dayPart(17), 'evening')
  assert.equal(dayPart(21), 'evening')
  assert.equal(dayPart(22), 'night')
  assert.equal(dayPart(23), 'night')
})

test('dayPart: нормализует часы вне диапазона', () => {
  assert.equal(dayPart(-1), 'night')
  assert.equal(dayPart(24), 'night')
  assert.equal(dayPart(25), 'night')
  assert.equal(dayPart(30), 'morning')
})

test('contextNovelty: вечером знакомее, ночью новее', () => {
  assert.equal(contextNovelty(40, 20), 34)
  assert.equal(contextNovelty(40, 3), 48)
  assert.equal(contextNovelty(40, 8), 44)
  assert.equal(contextNovelty(40, 13), 40)
})

test('contextNovelty: не выходит за 0..100', () => {
  assert.equal(contextNovelty(0, 3), 8)
  assert.equal(contextNovelty(100, 20), 94)
  assert.equal(contextNovelty(95, 3), 100)
  assert.equal(contextNovelty(5, 20), 0)
})

test('longSessionWeights: короткая сессия не меняет веса', () => {
  const weights = { hit: 0.4, recent: 0.4, deep: 0.2 }
  assert.deepEqual(longSessionWeights(weights, 0), weights)
  assert.deepEqual(longSessionWeights(weights, 119), weights)
})

test('longSessionWeights: длинная сессия уходит в глубину и держит сумму', () => {
  const weights = { hit: 0.4, recent: 0.4, deep: 0.2 }
  const long = longSessionWeights(weights, 220)
  assert.ok(long.deep > weights.deep)
  assert.ok(long.hit < weights.hit)
  assert.ok(Math.abs(long.hit + long.recent + long.deep - 1) < 1e-9)
})

test('longSessionWeights: не вырождается на очень длинной сессии', () => {
  const weights = { hit: 0.4, recent: 0.4, deep: 0.2 }
  const veryLong = longSessionWeights(weights, 10_000)
  assert.ok(veryLong.deep <= 0.6)
  assert.ok(veryLong.hit >= 0.1)
  assert.ok(Math.abs(veryLong.hit + veryLong.recent + veryLong.deep - 1) < 1e-9)
})

test('normalizeMode: неизвестные режимы превращаются в auto', () => {
  assert.equal(normalizeMode('calm'), 'calm')
  assert.equal(normalizeMode('familiar'), 'familiar')
  assert.equal(normalizeMode('что-то'), 'auto')
  assert.equal(normalizeMode(undefined), 'auto')
  assert.equal(normalizeMode(42), 'auto')
})

test('applyModeWeights: режим меняет наклон и сохраняет сумму 1', () => {
  const base = { hit: 0.4, recent: 0.4, deep: 0.2 }
  const energetic = applyModeWeights(base, 'energetic')
  assert.ok(energetic.hit > base.hit)
  assert.ok(energetic.deep < base.deep)
  const discovery = applyModeWeights(base, 'discovery')
  assert.ok(discovery.deep > base.deep)
  for (const mode of ['auto', 'calm', 'energetic', 'discovery', 'familiar'] as const) {
    const weights = applyModeWeights(base, mode)
    assert.ok(Math.abs(weights.hit + weights.recent + weights.deep - 1) < 1e-9, mode)
  }
})

test('applyModeWeights: auto не меняет веса', () => {
  const base = { hit: 0.33, recent: 0.33, deep: 0.34 }
  assert.deepEqual(applyModeWeights(base, 'auto'), base)
})
