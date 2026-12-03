import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as radio from './radio.ts'

test('4.9: модуль radio поднимается без электрона и отдаёт счётчик сессий', () => {
  assert.equal(typeof radio.sessionCount, 'function')
  assert.ok(radio.sessionCount() >= 0)
})

test('4.9: stop по несуществующему ref не падает и не плодит сессии', () => {
  const before = radio.sessionCount()
  radio.stop({ id: 'no-such-artist' })
  radio.stop({ name: 'Нет такого артиста' })
  assert.equal(radio.sessionCount(), before)
})

test('4.9: isActive на пустом реестре — false', () => {
  assert.equal(radio.isActive({ id: 'nobody-here' }), false)
})
