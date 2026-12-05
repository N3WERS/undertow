/**
 * S2/S9: контекст запуска «Течения» и ключ дедупликации.
 *
 * Сеть здесь не нужна: `startContext` — чистая часть запуска, а `trackKey`
 * используется пулами и обратной связью.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { flowTitle, startContext, trackKey } from './flow.ts'
import type { LibrarySnapshot } from './library.ts'
import type { Track } from '../shared/types.ts'

function track(id: string, title: string, artist: string, extra: Partial<Track> = {}): Track {
  return {
    id,
    provider: 'youtube',
    title,
    artist,
    durationSec: 200,
    kind: 'song',
    playable: true,
    ...extra
  }
}

const lib: LibrarySnapshot = {
  likes: [track('yt:aaaaaaaaaaa', 'Intro', 'Artist One', { artistId: 'UC' + 'a'.repeat(22) })],
  history: [track('yt:bbbbbbbbbbb', 'Другая', 'Artist Two')],
  playedAt: {},
  likedAt: {},
  stats: { likes: 1, history: 1, updatedAt: null }
}

test('S2: sourceTitle попадает в заголовок потока и не ломает ширину строки', () => {
  assert.equal(flowTitle(), 'Течение')
  assert.equal(flowTitle('   '), 'Течение')
  assert.equal(flowTitle('Плейлист дня'), 'Течение: Плейлист дня')
  const long = flowTitle('Очень длинное название альбома, которое явно не влезет в шапку потока')
  assert.ok(long.startsWith('Течение: '))
  assert.ok(long.length <= 'Течение: '.length + 41)
})

test('S2: startArtists из данных становятся якорями, а треки вне библиотеки — manual-якорями', () => {
  const outside = track('yt:ccccccccccc', 'Чужой трек', 'Foreign Artist')
  const ctx = startContext(lib, {
    startArtists: ['Artist One', 'Нет в библиотеке'],
    startTracks: [outside],
    sourceTitle: 'Плейлист дня'
  })
  assert.equal(ctx.title, 'Течение: Плейлист дня')
  // трек вне библиотеки всё равно принят (раньше молча отбрасывался)
  assert.ok(ctx.manualTracks.some((t) => t.id === outside.id))
  // артист из данных — якорь, его трек тоже должен попасть в manual-якоря
  assert.ok(ctx.manualTracks.some((t) => t.artist === 'Artist One'))
  // артиста, которого нет в данных, отправляем в includeSeeds
  assert.deepEqual(ctx.includeSeeds, ['Нет в библиотеке'])
})

test('S9: одинаковое название у разных артистов — разные ключи дедупликации', () => {
  const a = trackKey({ title: 'Intro', artist: 'Artist One' })
  const b = trackKey({ title: 'Intro', artist: 'Artist Two' })
  assert.notEqual(a, b)
  // а один и тот же трек с тем же артистом — одинаковый ключ
  assert.equal(trackKey({ title: 'Intro (feat. X)', artist: 'Artist One' }), a)
})
