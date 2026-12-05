import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseStreamIdentity, streamMismatchReason } from './audioProxy.ts'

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
