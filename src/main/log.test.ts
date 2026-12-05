/**
 * Редакция секретов в логе: токен не должен утекать, даже если попал в лог
 * отдельным аргументом или в схеме `OAuth <token>` (MC-18).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redact, sanitize } from './log.ts'

describe('log: редакция секретов', () => {
  it('вычищает y0_-, Bearer- и query-токены', () => {
    const token = 'y0_AgAAAAABCDEFGHIJKLMNOP'
    assert.ok(!redact(`token: ${token}`).includes(token))
    assert.ok(redact('Authorization: Bearer abcdefghijklmnop').includes('<redacted>'))
    assert.ok(redact('https://x/y?access_token=secretvalue').includes('<redacted>'))
    assert.ok(redact('code=abcdefghijk').includes('<redacted>'))
  })

  it('вычищает схему OAuth и заголовки Authorization/Cookie', () => {
    const token = 'AQAAAAabcdefghijklmnop'
    const oauth = redact(`OAuth ${token}`)
    assert.ok(oauth.includes('<redacted>'), oauth)
    assert.ok(!oauth.includes(token), oauth)

    const auth = redact('Authorization: OAuth anothertokenvalue')
    assert.ok(!auth.includes('anothertokenvalue'), auth)

    const cookie = redact('Cookie: sessionid=abcdef123456; other=1')
    assert.ok(!cookie.includes('abcdef123456'), cookie)
  })

  it('редактирует секрет, склеенный из отдельных аргументов', () => {
    // именно так работает log(): сначала склейка, потом sanitize
    const token = 'AQAAAAxyzxyzxyzxyz'
    const line = sanitize(['Bearer', token].join(' '))
    assert.ok(!line.includes(token), line)
    const authLine = sanitize(['Authorization:', 'OAuth', token].join(' '))
    assert.ok(!authLine.includes(token), authLine)
  })

  it('sanitize убирает переводы строк и управляющие символы', () => {
    assert.ok(!sanitize('a\nb\rc').includes('\n'))
    assert.ok(!sanitize('a\u0000b').includes('\u0000'))
    assert.equal(sanitize('x'.repeat(5000)).length <= 4001, true)
  })
})
