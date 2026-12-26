import test from 'node:test'
import assert from 'node:assert/strict'
import { samePerformance, sameSong, songIdentity, versionDisplayLabel } from './songCard'

const base = {
  title: 'Группа крови',
  artist: 'Кино',
  durationSec: 240
}

test('Song card 6: same song across four sources, service marks do not create versions', () => {
  const yt = { ...base, id: 'yt:1', provider: 'youtube', title: 'Группа крови (Official Video)' }
  const ym = { ...base, id: 'ym:2', provider: 'yandex', title: 'Кино - Группа крови (Remastered 2011)' }
  const sc = { id: 'sc:3', provider: 'soundcloud', title: 'Gruppa Krovi (Audio)', artist: 'Kino', durationSec: 242 }
  const local = { id: 'local:4', provider: 'youtube', title: 'Группа крови', artist: 'КИНО', durationSec: 239 }
  assert.equal(sameSong(yt, ym), true)
  assert.equal(sameSong(yt, sc), true)
  assert.equal(sameSong(ym, local), true)
  assert.equal(samePerformance(yt, sc), true)
  assert.equal(songIdentity(yt).version.kind, 'studio')
  assert.equal(versionDisplayLabel(songIdentity(yt).version), 'Студийная версия')
})

test('Song card 6: live, acoustic, cover, remixes and different named remixes stay separate', () => {
  const studio = songIdentity({ id: 'a', title: 'Песня', artist: 'Артист' })
  const live = songIdentity({ id: 'b', title: 'Песня (Live at Концерт)', artist: 'Артист' })
  const acoustic = songIdentity({ id: 'c', title: 'Песня (Acoustic)', artist: 'Артист' })
  const cover = songIdentity({ id: 'd', title: 'Песня (Cover)', artist: 'Артист' })
  const remix1 = songIdentity({ id: 'e', title: 'Песня (DJ One Remix)', artist: 'Артист' })
  const remix2 = songIdentity({ id: 'f', title: 'Песня (DJ Two Remix)', artist: 'Артист' })
  for (const v of [live, acoustic, cover, remix1, remix2]) assert.equal(v.songId, studio.songId)
  assert.notEqual(live.versionId, studio.versionId)
  assert.notEqual(acoustic.versionId, studio.versionId)
  assert.notEqual(cover.versionId, studio.versionId)
  assert.notEqual(remix1.versionId, remix2.versionId)
  assert.equal(samePerformance({ title: 'Песня', artist: 'Артист' }, { title: 'Песня (Live)', artist: 'Артист' }), false)
  assert.equal(samePerformance({ title: 'Песня (DJ One Remix)', artist: 'Артист' }, { title: 'Песня (DJ Two Remix)', artist: 'Артист' }), false)
})

test('Song card 6: homonyms, empty metadata and distant durations never merge', () => {
  const a = { id: 'a', title: 'Home', artist: 'Artist A' }
  const b = { id: 'b', title: 'Home', artist: 'Artist B' }
  assert.equal(sameSong(a, b), false)
  const empty1 = { id: 'x1', title: '', artist: '' }
  const empty2 = { id: 'x2', title: '', artist: '' }
  assert.equal(sameSong(empty1, empty2), false)
  assert.equal(songIdentity(empty1).weak, true)
  const generic1 = { id: 'g1', title: 'Song', artist: 'Unknown' }
  const generic2 = { id: 'g2', title: 'Song', artist: 'Unknown' }
  assert.equal(sameSong(generic1, generic2), false)
  assert.equal(
    samePerformance({ title: 'Песня', artist: 'Артист', durationSec: 200 }, { title: 'Песня', artist: 'Артист', durationSec: 260 }),
    false
  )
  assert.equal(
    samePerformance({ title: 'Песня', artist: 'Артист', durationSec: null }, { title: 'Песня', artist: 'Артист', durationSec: 260 }),
    true
  )
})

test('Song card 6: Cyrillic markers, named lives, remixes, AC/DC and X stay correct', async () => {
  const song = { title: 'Песня', artist: 'Артист' }
  const live1 = songIdentity({ ...song, id: 'l1', title: 'Песня (Концерт в Москве)' })
  const live2 = songIdentity({ ...song, id: 'l2', title: 'Песня - Live at O2' })
  assert.equal(live1.version.kind, 'live')
  assert.equal(live2.version.kind, 'live')
  assert.notEqual(live1.versionId, live2.versionId)
  const remix = songIdentity({ ...song, id: 'r', title: 'Песня (DJ One Remix)' })
  assert.equal(remix.version.kind, 'remix')
  assert.equal(remix.version.label, 'DJ One Remix')
  assert.ok(!remix.version.slug.includes('песня'))
  assert.equal(songIdentity({ id: 'lf', title: 'Live Forever', artist: 'Oasis' }).version.kind, 'studio')
  assert.equal(songIdentity({ id: 'al', title: 'At Last', artist: 'Etta James' }).version.kind, 'studio')
  const acdc = songIdentity({ id: 'a1', title: 'Back in Black', artist: 'AC/DC' })
  const x = songIdentity({ id: 'x1', title: 'Песня', artist: 'X' })
  assert.equal(acdc.weak, false)
  assert.equal(x.weak, false)
  assert.equal(sameSong({ id: 'a2', title: 'Back in Black', artist: 'AC/DC' }, { id: 'a1', title: 'Back in Black', artist: 'AC/DC' }), true)
  const unknown = songIdentity({ id: 'u1', title: 'Песня', artist: 'Неизвестный исполнитель' })
  assert.equal(unknown.weak, true)
})

test('Song card: Russian inflections, service suffixes and artist names are significant', () => {
  const song = { artist: 'Линия', title: 'Волна' }
  for (const [marker, kind] of [['Акустика', 'acoustic'], ['Концертная версия', 'live'], ['Ремикс', 'remix'], ['Минусовка', 'instrumental']]) {
    const variant = { ...song, title: song.title + ' — ' + marker }
    assert.ok(sameSong(song, variant))
    assert.equal(songIdentity(variant).version.kind, kind)
    assert.ok(!samePerformance(song, variant))
  }
  assert.ok(sameSong(song, { artist: 'Линия - Topic', title: 'Волна — Official Music Video' }))
  assert.ok(!sameSong(song, { ...song, artist: 'Линия & Луч' }))
  assert.ok(!sameSong(song, { ...song, title: 'Волна (Часть 2)' }))
})

test('Song card: generic markers match across languages but different concerts and titles do not', () => {
  const a = { title: 'Волна (Live)', artist: 'Линия' }
  assert.ok(samePerformance(a, { ...a, title: 'Волна — Концертная версия' }))
  assert.ok(!samePerformance(a, { ...a, title: 'Волна (Live at Echo)' }))
  assert.ok(!sameSong(a, { ...a, title: 'Волна (Without You)' }))
  assert.ok(!sameSong({ ...a, artist: 'Jay' }, { ...a, artist: 'Yay' }))
})
