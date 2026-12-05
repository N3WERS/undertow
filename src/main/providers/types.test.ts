/**
 * S24: единый слой «техническая ошибка → понятный русский текст».
 *
 * Проверяем, что пользователь не видит сырой stderr yt-dlp / голые статусы,
 * а получает короткую причину и что разные типы ошибок не склеиваются в одну.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ErrorCodes, ProviderError, userMessage } from './types.ts'

test('S24: ProviderError коды переводятся в понятные сообщения', () => {
  assert.match(userMessage(new ProviderError(ErrorCodes.AUTH, 'raw 401')), /токен/i)
  assert.match(userMessage(new ProviderError(ErrorCodes.RATE_LIMIT, 'raw 429')), /ограничил/i)
  assert.match(userMessage(new ProviderError(ErrorCodes.NETWORK, 'raw network')), /связ|интернет/i)
  assert.match(userMessage(new ProviderError(ErrorCodes.NOT_FOUND, 'raw 404')), /найти/i)
  assert.match(userMessage(new ProviderError(ErrorCodes.YANDEX_PREVIEW, 'raw preview')), /Плюс/i)
})

test('S24: сырые тексты провайдеров маскируются по типу ошибки', () => {
  assert.match(userMessage(new Error('yt-dlp: ERROR: [youtube] abc: Video unavailable')), /звук/i)
  assert.match(userMessage(new Error('fetch failed')), /связ|интернет/i)
  assert.match(userMessage(new Error('Sign in to confirm you are not a bot')), /робот/i)
  assert.match(userMessage(new Error('HTTP 429 Too Many Requests')), /ограничил/i)
  // техническая деталь не должна уходить пользователю как есть
  assert.doesNotMatch(userMessage(new Error('yt-dlp: ERROR: Something odd')), /yt-dlp: ERROR/i)
})

test('S24: пустая/неизвестная ошибка даёт нейтральную фразу, а не пустоту', () => {
  assert.ok(userMessage(undefined).length > 5)
  assert.ok(userMessage('что-то странное').length > 5)
})
