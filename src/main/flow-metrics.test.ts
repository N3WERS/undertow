/**
 * F2-2: календарные ключи локальной статистики «Течения».
 *
 * Проверяем только чистую функцию: сам отчёт читает файл через Electron,
 * а логика группировки по дням должна быть предсказуемой.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dayKey } from './flow-metrics'

const date = (y: number, m: number, d: number, h = 12): number =>
  new Date(y, m - 1, d, h, 0, 0, 0).getTime()

test('dayKey: локальная дата с ведущими нулями', () => {
  assert.equal(dayKey(date(2026, 12, 6)), '2026-12-06')
  assert.equal(dayKey(date(2026, 1, 5)), '2026-01-05')
  assert.equal(dayKey(date(2026, 9, 30, 23)), '2026-09-30')
})

test('dayKey: время суток не влияет на дату', () => {
  assert.equal(dayKey(date(2026, 7, 1, 0)), '2026-07-01')
  assert.equal(dayKey(date(2026, 7, 1, 23)), '2026-07-01')
})

test('dayKey: всегда 10 символов и совпадает с локальным календарём', () => {
  for (const [y, m, d] of [
    [2025, 12, 31],
    [2026, 2, 28],
    [2026, 3, 1]
  ] as const) {
    const now = date(y, m, d)
    const local = new Date(now)
    const expected = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`
    assert.equal(dayKey(now), expected)
    assert.equal(dayKey(now).length, 10)
  }
})
