import test from 'node:test'
import assert from 'node:assert/strict'
import { artistReleases } from './releases'
import type { YmArtistProfile } from './providers/youtube'

const now = Date.parse('2026-02-11T12:00:00Z')
const artist: YmArtistProfile = {
  id: 'UC-test',
  name: 'Север',
  tracks: [],
  related: [],
  albums: [
    { id: 'a', title: 'Волны', year: '2026', type: 'album' },
    { id: 'b', title: 'Мы', year: '2026', type: 'single' },
    { id: 'c', title: 'Снег', year: '2025' },
    { id: 'd', title: 'Новый год', year: '2025' }
  ]
}
const album = (collectionName: string, releaseDate: string, artistName = 'Север') => ({
  artistName,
  collectionName,
  releaseDate
})

test('Новинки учитывают все релизы, короткие названия и границу года', () => {
  const results = artistReleases(
    artist,
    [
      album('Волны', '2026-01-03'),
      album('Мы - Single', '2026-02-09'),
      album('Снег - EP', '2025-12-07'),
      album('Новый год', '2025-01-01')
    ],
    now
  )
  assert.deepEqual(
    results.map((r) => [r.title, r.type, r.date]),
    [
      ['Мы', 'single', '2026-02-09'],
      ['Волны', 'album', '2026-01-03'],
      ['Снег', 'ep', '2025-12-07']
    ]
  )
})

test('Новинки исключают будущие даты и не подставляют дату другой версии или одноимённого артиста', () => {
  const rows = artistReleases(
    artist,
    [
      album('Волны (Live)', '2026-01-01'),
      album('Волны', '2026-01-02', 'Север Плюс'),
      album('Мы', '2026-03-01'),
      album('Снег', '2026-01-15')
    ],
    now
  )
  assert.deepEqual(
    rows.map((r) => [r.title, r.date, r.source]),
    [['Волны', '2026', 'youtube']]
  )
})

test('Новинки без Apple Music сохраняют год, сомнительные даты не становятся точными', () => {
  const rows = artistReleases(artist, [], now)
  assert.deepEqual(
    rows.map((r) => r.date),
    ['2026', '2026']
  )
  const ambiguous = artistReleases(artist, [album('Мы', '2026-02-01'), album('Мы', '2026-02-08')], now)
  assert.equal(ambiguous.find((r) => r.title === 'Мы')?.date, '2026')
})
