/**
 * F0-15: чистые части движка «Течения» — веса новизны, частота «полки»,
 * детерминированный RNG и сериализация сессии.
 *
 * Тесты не ходят в сеть и не зависят от Electron: seed RNG выставляется явно,
 * а сессия собирается из пустого объекта через restoreSession.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { random, randomInt, seedRandom } from '../shared/rng'
import {
  restoreSession,
  serializeSession,
  shelfTargetGap,
  trackShareFor,
  weightsFor
} from './flow'

test('rng: одинаковый seed даёт одинаковую последовательность', () => {
  seedRandom(42)
  const first = [random(), random(), random()]
  seedRandom(42)
  const second = [random(), random(), random()]
  assert.deepEqual(first, second)
  seedRandom(43)
  assert.notDeepEqual([random(), random()], first.slice(0, 2))
})

test('rng: random() в [0,1), randomInt в [0,n)', () => {
  seedRandom(7)
  for (let i = 0; i < 500; i++) {
    const value = random()
    assert.ok(value >= 0 && value < 1)
    const n = 1 + (i % 12)
    const int = randomInt(n)
    assert.ok(int >= 0 && int < n, `randomInt(${n}) = ${int}`)
  }
  assert.equal(randomInt(0), 0)
  assert.equal(randomInt(1), 0)
})

test('веса tiers: сумма 1, глубина растёт, хиты падают', () => {
  let prevDeep = -1
  let prevHit = 2
  for (const novelty of [0, 20, 40, 60, 80, 100]) {
    const w = weightsFor(novelty)
    const sum = w.hit + w.recent + w.deep
    assert.ok(Math.abs(sum - 1) < 1e-9, `sum=${sum}`)
    assert.ok(w.deep > prevDeep)
    assert.ok(w.hit < prevHit)
    assert.ok(w.recent >= 0)
    prevDeep = w.deep
    prevHit = w.hit
  }
  const clampLow = weightsFor(-50)
  const clampHigh = weightsFor(150)
  assert.deepEqual(clampLow, weightsFor(0))
  assert.deepEqual(clampHigh, weightsFor(100))
})

test('доля трек-графа растёт с новизной и не выходит за границы', () => {
  assert.equal(trackShareFor(0), 0.6)
  assert.ok(Math.abs(trackShareFor(100) - 0.8) < 1e-9)
  assert.equal(trackShareFor(-10), 0.6)
  assert.ok(Math.abs(trackShareFor(200) - 0.8) < 1e-9)
})

test('частота «своих» треков: интервал соответствует shelfChance', () => {
  // Новизна 100 → shelfChance 0.02 → один свой трек на ~50.
  assert.equal(shelfTargetGap(0.02), 50)
  // Обычная новизна 40 (0.068) → ~15 треков между вставками.
  assert.equal(shelfTargetGap(0.068), 15)
  // Минимальный зазор не даёт «своим» идти подряд.
  assert.equal(shelfTargetGap(0.5), 12)
  assert.equal(shelfTargetGap(0.1), 12)
})

test('сериализация сессии переживает круговой обход', () => {
  const blank = restoreSession({})
  assert.equal(blank.stats.partial, 0, 'новые поля имеют дефолт')
  const persisted = serializeSession(blank)
  assert.equal(persisted.v, 1)
  const again = restoreSession(persisted.s as unknown as Record<string, unknown>)
  assert.equal(again.novelty, blank.novelty)
  assert.deepEqual(again.tierWeights, blank.tierWeights)
  assert.deepEqual(again.stats, {
    partial: 0,
    started: 0,
    completed: 0,
    skipped: 0,
    seconds: 0,
    tracks: 0,
    artists: new Set(),
    knownArtists: new Set()
  })
})

test('старая сессия без partial читается с нулём', () => {
  const restored = restoreSession({ stats: { tracks: 3, started: 3, completed: 2 } })
  assert.equal(restored.stats.partial, 0)
  assert.equal(restored.stats.completed, 2)
})
