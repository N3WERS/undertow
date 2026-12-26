import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseByteRange, parseStreamIdentity, streamMismatchReason } from './audioProxy.ts'

describe('parseStreamIdentity (A-03)', () => {
  it('читает itag и clen из googlevideo-ссылки', () => {
    const id = parseStreamIdentity(
      'https://rr1---sn-x.googlevideo.com/videoplayback?itag=140&clen=1234567&mime=audio%2Fmp4'
    )
    assert.deepEqual(id, { itag: 140, clen: 1234567 })
  })

  it('не падает на мусоре и ссылке без параметров', () => {
    assert.deepEqual(parseStreamIdentity('не url'), { itag: null, clen: null })
    assert.deepEqual(parseStreamIdentity('https://host/x'), { itag: null, clen: null })
  })
})

describe('streamMismatchReason (A-03)', () => {
  it('совпадающие форматы склеивать можно', () => {
    assert.equal(streamMismatchReason({ itag: 140, clen: 1000 }, { itag: 140, clen: 1000 }), null)
  })

  it('разные itag — склейка запрещена', () => {
    const reason = streamMismatchReason({ itag: 140, clen: null }, { itag: 251, clen: null })
    assert.ok(reason !== null && reason.includes('itag'))
  })

  it('одинаковый itag, но разный размер файла — склейка запрещена', () => {
    const reason = streamMismatchReason({ itag: 140, clen: 1000 }, { itag: 140, clen: 2000 })
    assert.ok(reason !== null && reason.includes('clen'))
  })

  it('если данных нет хотя бы с одной стороны — не хуже прежнего поведения', () => {
    assert.equal(streamMismatchReason({ itag: null, clen: null }, { itag: 140, clen: 1000 }), null)
    assert.equal(streamMismatchReason({ itag: 140, clen: 1000 }, { itag: null, clen: null }), null)
  })
})

describe('parseByteRange (B14)', () => {
  it('обычный диапазон и открытый хвост', () => {
    assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 })
    assert.deepEqual(parseByteRange('bytes=250-', 1000), { start: 250, end: 999 })
    assert.deepEqual(parseByteRange('bytes=900-5000', 1000), { start: 900, end: 999 })
  })

  it('suffix-range возвращает последние N байт', () => {
    assert.deepEqual(parseByteRange('bytes=-500', 1000), { start: 500, end: 999 })
    assert.deepEqual(parseByteRange('bytes=-5000', 1000), { start: 0, end: 999 })
  })

  it('невалидный или неудовлетворимый диапазон — null (416)', () => {
    assert.equal(parseByteRange('bytes=500-100', 1000), null)
    assert.equal(parseByteRange('bytes=1000-', 1000), null)
    assert.equal(parseByteRange('bytes=-0', 1000), null)
    assert.equal(parseByteRange('bytes=-', 1000), null)
    assert.equal(parseByteRange('items=0-10', 1000), null)
    assert.equal(parseByteRange('bytes=0-10', 0), null)
  })
})
