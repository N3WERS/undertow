/**
 * S3: классификатор повторов HTTP Яндекса.
 *
 * Повторяем только 429/408/5xx; 401/403/404 повторять бессмысленно (и 401
 * ещё должен гасить токен, а не тратить попытки).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isRetryableStatus } from './yandex.ts'

test('S3: 429 и 5xx повторяются', () => {
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(500), true)
  assert.equal(isRetryableStatus(503), true)
  assert.equal(isRetryableStatus(408), true)
})

test('S3: 401/403/404 не повторяются', () => {
  assert.equal(isRetryableStatus(401), false)
  assert.equal(isRetryableStatus(403), false)
  assert.equal(isRetryableStatus(404), false)
  assert.equal(isRetryableStatus(200), false)
})
