/**
 * Вкусы «Течения» (F0-1/F0-5): оценка с затуханием вместо вечных счётчиков.
 *
 * Здесь только чистая арифметика — файл и электрон не трогаем, поэтому тесты
 * детерминированы: «сейчас» всегда передаётся явно.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyTaste,
  asTasteEntry,
  decayTaste,
  tasteOf,
  ARTIST_BLOCK_SCORE,
  TASTE_DECAY_PER_DAY,
  TRACK_BLOCK_SCORE,
  type TasteEntry
} from './flow'

const DAY = 86_400_000
const NOW = 1_700_000_000_000

test('asTasteEntry принимает корректную запись', () => {
  assert.deepEqual(asTasteEntry({ score: -2.4, at: NOW }, NOW), { score: -2.4, at: NOW })
})

test('asTasteEntry чинит отсутствующее время и отбрасывает мусор', () => {
  assert.deepEqual(asTasteEntry({ score: 1.5 }, NOW), { score: 1.5, at: NOW })
  assert.equal(asTasteEntry(null, NOW), null)
  assert.equal(asTasteEntry('x', NOW), null)
  assert.equal(asTasteEntry({ score: 'много' }, NOW), null)
  assert.equal(asTasteEntry({ score: 0 }, NOW), null)
  assert.equal(asTasteEntry({ score: Number.NaN }, NOW), null)
})

test('applyTaste накапливает, ограничивает и убирает ноль', () => {
  const map = new Map<string, TasteEntry>()
  applyTaste(map, 'a', -1.2, NOW)
  applyTaste(map, 'a', -0.8, NOW)
  assert.equal(tasteOf(map, 'a'), -2)
  applyTaste(map, 'a', -100, NOW)
  assert.equal(tasteOf(map, 'a'), -30)
  applyTaste(map, 'b', 0.4, NOW)
  applyTaste(map, 'b', -0.4, NOW)
  assert.equal(map.has('b'), false)
})

test('applyTaste игнорирует пустой ключ и NaN', () => {
  const map = new Map<string, TasteEntry>()
  applyTaste(map, '', -5, NOW)
  applyTaste(map, 'x', Number.NaN, NOW)
  assert.equal(map.size, 0)
})

test('затухание снимает старый бан трека', () => {
  const map = new Map<string, TasteEntry>()
  map.set('t', { score: -2, at: NOW - 30 * DAY })
  decayTaste(map, NOW)
  const score = tasteOf(map, 't')
  assert.ok(score > TRACK_BLOCK_SCORE, 'через месяц оценка выше порога бана')
  assert.ok(score < -0.9, 'но ещё заметно отрицательная')
})

test('очень старые оценки исчезают совсем', () => {
  const map = new Map<string, TasteEntry>()
  map.set('t', { score: -2, at: NOW - 365 * DAY })
  decayTaste(map, NOW)
  assert.equal(map.has('t'), false)
})

test('положительный вкус артиста тоже затухает', () => {
  const map = new Map<string, TasteEntry>()
  map.set('artist', { score: 3, at: NOW - 60 * DAY })
  decayTaste(map, NOW)
  const expected = 3 * Math.pow(TASTE_DECAY_PER_DAY, 60)
  assert.ok(Math.abs(tasteOf(map, 'artist') - expected) < 1e-9)
})

test('порог бана артиста — мягкий, но заметный', () => {
  assert.equal(ARTIST_BLOCK_SCORE, -8)
  assert.ok(ARTIST_BLOCK_SCORE < TRACK_BLOCK_SCORE)
})
