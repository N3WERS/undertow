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

test('MC-19: alias-ключи не удваивают число сессий', () => {
  radio.stop({ id: 'mc19-alias' })
  const before = radio.sessionCount()
  radio.__testRegisterSession(['yandex:mc19-alias', 'local:mc19-alias', 'local:артист'])
  assert.equal(radio.sessionCount(), before + 1)
  assert.equal(radio.sessionAliasCount() >= 3, true)
  assert.equal(radio.isActive({ id: 'mc19-alias' }), true)
  // удаление по любому alias снимает всю сессию, а не один ключ
  radio.stop({ name: 'Артист' })
  assert.equal(radio.sessionCount(), before)
})

test('MC-19: общий touchedAt — TTL считается по сессии', () => {
  radio.stop({ id: 'mc19-ttl' })
  radio.__testRegisterSession(['local:mc19-ttl'])
  assert.equal(radio.isActive({ id: 'mc19-ttl' }), true)
  radio.__testSweepSessions(Date.now() + 31 * 60_000)
  assert.equal(radio.isActive({ id: 'mc19-ttl' }), false)
})

test('MC-19: лимит считается по числу сессий', () => {
  for (let i = 0; i < 20; i += 1) radio.__testRegisterSession([`local:mc19-limit-${i}`])
  assert.equal(radio.sessionCount() <= 12, true)
})
