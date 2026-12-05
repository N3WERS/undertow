/**
 * Валидаторы IPC: мусор из рендерера не должен доходить до main-процесса,
 * а нормальные значения — не должны отбрасываться.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  asBoolean,
  asBrowsePage,
  asId,
  asInt,
  asScope,
  asSortIndex,
  asString,
  asTrack,
  asTracks,
  assertSender,
  isAppUrl,
  safeLogData
} from './validators.ts'

function track(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'yt:abc',
    provider: 'youtube',
    title: 'Трек',
    artist: 'Артист',
    durationSec: 180,
    kind: 'song',
    playable: true,
    ...overrides
  }
}

describe('validators: примитивы', () => {
  it('asId пропускает нормальные id и режет пустые/нестроки/управляющие', () => {
    assert.equal(asId(' ym:12345 '), 'ym:12345')
    assert.equal(asId(''), null)
    assert.equal(asId('   '), null)
    assert.equal(asId(42), null)
    assert.equal(asId(null), null)
    assert.equal(asId('a\u0000b'), null)
    assert.equal(asId('x'.repeat(301)), null)
  })

  it('asString обрезает длину, но не типы', () => {
    assert.equal(asString('abc'), 'abc')
    assert.equal(asString('x'.repeat(10), 4), 'xxxx')
    assert.equal(asString(5), null)
    assert.equal(asString(undefined), null)
  })

  it('asInt требует целое в диапазоне', () => {
    assert.equal(asInt(3, 0, 10), 3)
    assert.equal(asInt('7', 0, 10), 7)
    assert.equal(asInt(2.5, 0, 10), null)
    assert.equal(asInt(-1, 0, 10), null)
    assert.equal(asInt(11, 0, 10), null)
    assert.equal(asInt(NaN, 0, 10), null)
    assert.equal(asInt('abc', 0, 10), null)
  })

  it('asBoolean включает только строгое true', () => {
    assert.equal(asBoolean(true), true)
    assert.equal(asBoolean(false), false)
    assert.equal(asBoolean('true'), false)
    assert.equal(asBoolean(1), false)
    assert.equal(asBoolean(undefined), false)
  })

  it('asScope принимает только известные чарты', () => {
    assert.equal(asScope('ru'), 'ru')
    assert.equal(asScope('world'), 'world')
    assert.equal(asScope('eu'), null)
    assert.equal(asScope(1), null)
  })

  it('asSortIndex обрезает индекс в границы списка', () => {
    assert.equal(asSortIndex(0, 3), 0)
    assert.equal(asSortIndex(2, 3), 2)
    assert.equal(asSortIndex(9, 3), 0)
    assert.equal(asSortIndex(-1, 3), 0)
    assert.equal(asSortIndex(4, 0), 0)
    assert.equal(asSortIndex('мусор', 5), 0)
  })
})

describe('validators: треки', () => {
  it('принимает нормальный трек и сохраняет значимые поля', () => {
    const parsed = asTrack(
      track({
        artistId: 'ym:42',
        artists: [{ id: 'ym:42', name: 'Артист' }],
        album: 'Альбом',
        year: '2019',
        albumId: 'ym:7',
        coverUrl: 'https://cdn/x.jpg',
        subtitle: 'подпись',
        catalog: true,
        catalogRank: 2,
        provider: 'yandex',
        kind: 'video'
      })
    )
    assert.ok(parsed)
    assert.equal(parsed.id, 'yt:abc')
    assert.equal(parsed.provider, 'yandex')
    assert.equal(parsed.kind, 'video')
    assert.equal(parsed.album, 'Альбом')
    assert.equal(parsed.year, '2019')
    assert.equal(parsed.artists?.length, 1)
    assert.equal(parsed.catalog, true)
    assert.equal(parsed.catalogRank, 2)
  })

  it('отбрасывает не-объекты, треки без id/названия и мусорные поля', () => {
    assert.equal(asTrack(null), null)
    assert.equal(asTrack('track'), null)
    assert.equal(asTrack([]), null)
    assert.equal(asTrack({ title: 'Без id' }), null)
    assert.equal(asTrack({ id: 'x' }), null)
    const parsed = asTrack(
      track({
        provider: 'evil',
        kind: 'nonsense',
        durationSec: 'много',
        artists: [{ name: '' }, 'мусор', { id: 5, name: 'Ок' }],
        playable: false
      })
    )
    assert.ok(parsed)
    assert.equal(parsed.provider, 'youtube')
    assert.equal(parsed.kind, 'song')
    assert.equal(parsed.durationSec, null)
    assert.equal(parsed.playable, false)
    assert.equal(parsed.artists?.length, 1)
  })

  it('asTracks ограничивает длину и отсекает невалидные', () => {
    const list = [track({ id: 'a' }), { id: '' }, track({ id: 'b' }), null, track({ id: 'c' })]
    const parsed = asTracks(list, 3)
    assert.deepEqual(
      parsed.map((t) => t.id),
      ['a', 'b']
    )
    assert.deepEqual(asTracks('not-array'), [])
    assert.deepEqual(asTracks([track({ id: 'only' })], 0), [])
  })

  it('asBrowsePage собирает страницу альбома', () => {
    const page = asBrowsePage({
      kind: 'album',
      id: 'MPREb_1',
      title: 'Альбом',
      subtitle: 'Артист · 2019',
      tracks: [track()],
      albums: [{ id: 'a', title: 'Другой', year: '2019' }],
      related: [{ id: 'r', name: 'Похожий' }]
    })
    assert.ok(page)
    assert.equal(page.kind, 'album')
    assert.equal(page.tracks.length, 1)
    assert.equal(page.albums?.length, 1)
    assert.equal(page.related?.length, 1)
    assert.equal(asBrowsePage({ kind: 'nope', id: 'x', title: 'y', tracks: [] }), null)
    assert.equal(asBrowsePage({ kind: 'album', id: '', title: 'y', tracks: [] }), null)
  })
})

describe('validators: origin окна', () => {
  it('isAppUrl пускает только точный renderer/index.html', () => {
    const expected = pathToFileURL(join(import.meta.dirname, '..', 'renderer', 'index.html')).href
    assert.equal(isAppUrl(expected), true)
    assert.equal(isAppUrl(`${expected}#/library`), true)
    const foreign = pathToFileURL(join(import.meta.dirname, '..', 'renderer', 'evil.html')).href
    assert.equal(isAppUrl(foreign), false)
    assert.equal(isAppUrl('file:///C:/Windows/System32/calc.exe'), false)
    assert.equal(isAppUrl('https://evil.example/index.html'), false)
    assert.equal(isAppUrl('not a url'), false)
  })

  it('isAppUrl в dev пускает только origin dev-сервера', () => {
    const previous = process.env['ELECTRON_RENDERER_URL']
    process.env['ELECTRON_RENDERER_URL'] = 'http://127.0.0.1:5173'
    try {
      assert.equal(isAppUrl('http://127.0.0.1:5173/'), true)
      assert.equal(isAppUrl('http://127.0.0.1:5173/src/main.tsx'), true)
      assert.equal(isAppUrl('http://127.0.0.1:5174/'), false)
      assert.equal(isAppUrl('https://127.0.0.1:5173/'), false)
    } finally {
      if (previous === undefined) delete process.env['ELECTRON_RENDERER_URL']
      else process.env['ELECTRON_RENDERER_URL'] = previous
    }
  })

  it('assertSender отклоняет посторонние и уничтоженные фреймы', () => {
    const url = pathToFileURL(join(import.meta.dirname, '..', 'renderer', 'index.html')).href
    assert.equal(assertSender({ senderFrame: { url } }), true)
    assert.equal(assertSender({ senderFrame: { url: 'https://evil.example/' } }), false)
    assert.equal(assertSender({ senderFrame: null }), false)
    assert.equal(assertSender({}), false)
    assert.equal(assertSender(null), false)
    const destroyed = {
      get senderFrame(): { url: string } {
        throw new Error('Object has been destroyed')
      }
    }
    assert.equal(assertSender(destroyed), false)
  })
})

describe('validators: безопасный лог', () => {
  it('сериализует циклы и ограничивает глубину', () => {
    const circular: Record<string, unknown> = { name: 'x' }
    circular.self = circular
    const text = safeLogData(circular)
    assert.ok(text.includes('[circular]'))
    assert.ok(text.length > 0)

    let deep: Record<string, unknown> = { end: 'x' }
    for (let i = 0; i < 10; i++) deep = { child: deep }
    const deepText = safeLogData(deep)
    assert.ok(deepText.includes('[…]'))
  })

  it('не падает на undefined/bigint/огромных строках', () => {
    assert.equal(safeLogData(undefined), '')
    assert.ok(safeLogData(10n).includes('10n'))
    const long = safeLogData({ s: 'x'.repeat(10_000) }, 100)
    assert.ok(long.length <= 101)
  })
})
