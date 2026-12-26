/**
 * Разбор ссылок YouTube: то, что пользователь вставляет в поиск.
 *
 * Тесты не ходят в сеть — проверяем только чистый разбор строк.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseYoutubeLink } from './links'

const video = (id: string) => ({ kind: 'video', id })

describe('links: разбор ссылок YouTube', () => {
  it('короткая ссылка youtu.be', () => {
    assert.deepEqual(parseYoutubeLink('https://youtu.be/dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
    assert.deepEqual(parseYoutubeLink('youtu.be/dQw4w9WgXcQ?t=42'), video('dQw4w9WgXcQ'))
    assert.deepEqual(parseYoutubeLink('https://www.youtu.be/dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
  })

  it('обычное видео и музыкальное', () => {
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
    assert.deepEqual(
      parseYoutubeLink('https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share'),
      video('dQw4w9WgXcQ')
    )
    assert.deepEqual(parseYoutubeLink('https://m.youtube.com/watch?v=dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
  })

  it('видео в плейлисте — это видео, а не плейлист', () => {
    assert.deepEqual(
      parseYoutubeLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ'),
      video('dQw4w9WgXcQ')
    )
  })

  it('shorts, live, embed', () => {
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/shorts/dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/live/dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/embed/dQw4w9WgXcQ'), video('dQw4w9WgXcQ'))
  })

  it('плейлист', () => {
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'), {
      kind: 'playlist',
      id: 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'
    })
    assert.deepEqual(
      parseYoutubeLink('https://music.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'),
      { kind: 'playlist', id: 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI' }
    )
  })

  it('альбом: ссылка-плейлист и страница browse', () => {
    assert.deepEqual(
      parseYoutubeLink('https://music.youtube.com/playlist?list=OLAK5uy_mSCbilUkPoZV47pSQk8x8uGg4nL_1GBAw'),
      { kind: 'albumPlaylist', id: 'OLAK5uy_mSCbilUkPoZV47pSQk8x8uGg4nL_1GBAw' }
    )
    assert.deepEqual(parseYoutubeLink('https://music.youtube.com/browse/MPREb_9KLJMo91F4b'), {
      kind: 'album',
      id: 'MPREb_9KLJMo91F4b'
    })
    assert.deepEqual(
      parseYoutubeLink('https://music.youtube.com/browse/VLOLAK5uy_mSCbilUkPoZV47pSQk8x8uGg4nL_1GBAw'),
      { kind: 'albumPlaylist', id: 'OLAK5uy_mSCbilUkPoZV47pSQk8x8uGg4nL_1GBAw' }
    )
  })

  it('исполнитель: канал, @handle, /c и /user', () => {
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/channel/UCuAXFkgsw1L7xaCfnd5JJOw'), {
      kind: 'channel',
      id: 'UCuAXFkgsw1L7xaCfnd5JJOw'
    })
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/@RickAstleyYT'), {
      kind: 'channel',
      handle: '@RickAstleyYT',
      name: 'RickAstleyYT'
    })
    assert.deepEqual(parseYoutubeLink('https://www.youtube.com/c/RickAstley'), {
      kind: 'channel',
      handle: 'RickAstley',
      name: 'RickAstley'
    })
  })

  it('радио-микс RD… не считается плейлистом', () => {
    assert.equal(parseYoutubeLink('https://www.youtube.com/playlist?list=RDdQw4w9WgXcQ'), null)
    assert.equal(parseYoutubeLink('https://music.youtube.com/playlist?list=RDCLAK5uy_abc'), null)
  })

  it('не YouTube и не ссылка на контент', () => {
    assert.equal(parseYoutubeLink('never gonna give you up'), null)
    assert.equal(parseYoutubeLink('https://example.com/watch?v=dQw4w9WgXcQ'), null)
    assert.equal(parseYoutubeLink('https://www.youtube.com'), null)
    assert.equal(parseYoutubeLink('https://www.youtube.com/feed/subscriptions'), null)
    assert.equal(parseYoutubeLink(''), null)
    assert.equal(parseYoutubeLink('https://www.youtube.com/watch?v=short'), null)
  })
})
