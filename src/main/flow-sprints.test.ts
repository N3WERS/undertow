/**
 * Спринт 1: регрессии логики «Течения» — штраф за скип, нормализация
 * YouTube-id, загрузка сохранённых вкусов при resume и перенос heard/discovery
 * на фактическое прослушивание.
 *
 * Файлы flow-* пишутся во временный userData (заглушка electron в run-tests.ts)
 * до первого обращения к хранилищам, затем проверяются после flush.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { flushJsonWrites } from './jsonStore'
import {
  feedback,
  flushFlowStores,
  isYoutubeArtistId,
  notePlayed,
  removeStation,
  resume,
  saveStation,
  skipPenalty,
  stations,
  discoveries,
  tasteList
} from './flow.ts'
import type { Track } from '../shared/types.ts'

const track: Track = {
  id: 'yt:skip-test-1',
  provider: 'youtube',
  title: 'Skip Test Track',
  artist: 'Test Artist One',
  durationSec: 200,
  kind: 'song',
  playable: true
}

test('skipPenalty: ранний скип штрафует сильнее позднего', () => {
  const early = skipPenalty({ durationSec: 200 }, 5)
  const shallow = skipPenalty({ durationSec: 200 }, 40)
  const late = skipPenalty({ durationSec: 200 }, 120)
  assert.deepEqual(early, { trackDelta: -1.2, artistDelta: -0.7 })
  assert.deepEqual(shallow, { trackDelta: -0.8, artistDelta: -0.45 })
  assert.deepEqual(late, { trackDelta: -0.3, artistDelta: -0.2 })
  const unknown = skipPenalty({ durationSec: null }, 100)
  assert.ok(unknown.trackDelta < 0 && unknown.artistDelta < 0)
})

test('isYoutubeArtistId: принимает только канал UC… из 24 символов', () => {
  assert.equal(isYoutubeArtistId('UC' + 'a'.repeat(22)), true)
  assert.equal(isYoutubeArtistId('1234567'), false)
  assert.equal(isYoutubeArtistId('yt-artist:abc'), false)
  assert.equal(isYoutubeArtistId(undefined), false)
  assert.equal(isYoutubeArtistId('UCshort'), false)
})

test('resume загружает вкусы, feedback(less) пишет trackTaste и не теряет старые оценки', async () => {
  const tmp = (process.env.TEMP || process.env.TMPDIR || '.').replace(/[\\/]+$/, '')
  const dir = path.join(tmp, 'undertow-test-stub')
  fs.mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const sessionFile = path.join(dir, 'flow-session.json')
  const files = [
    sessionFile,
    path.join(dir, 'flow-taste.json'),
    path.join(dir, 'flow-blocked.json'),
    path.join(dir, 'flow-heard.json'),
    path.join(dir, 'flow-discoveries.json'),
    path.join(dir, 'flow-learned.json'),
    path.join(dir, 'flow-stations.json')
  ]
  try {
    for (const file of files) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true })
    }
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({
        v: 1,
        at: now,
        s: {
          novelty: 40,
          stream: [track],
          routes: [[track.id, { seed: 'Test', anchorId: 'anchor-1' }]],
          libraryArtists: ['old artist'],
          libraryIds: []
        },
        queue: [track],
        index: 0
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(dir, 'flow-taste.json'),
      JSON.stringify({
        v: 2,
        tracks: {},
        artists: { 'old artist': { score: 3, at: now } },
        manual: [],
        names: { 'old artist': 'Old Artist' }
      }),
      'utf8'
    )
    fs.writeFileSync(path.join(dir, 'flow-blocked.json'), '[]', 'utf8')
    fs.writeFileSync(path.join(dir, 'flow-heard.json'), JSON.stringify({ v: 1, tracks: {} }), 'utf8')

    const restored = resume()
    assert.equal(restored.tracks.length, 1)

    await feedback('less', track, 5, 'other')
    assert.ok(
      tasteList().some((item) => item.key === 'old artist' && item.score >= 2.9),
      'старый вкус артиста не затёрт'
    )

    // notePlayed — единственное место, где трек/артист попадают в heard/discoveries
    const beforeDiscovery = discoveries().some((d) => d.name === track.artist)
    notePlayed(track)
    assert.equal(beforeDiscovery, false)
    assert.ok(discoveries().some((d) => d.name === track.artist))

    flushFlowStores()
    // ждём фактическую запись на диск, а не «примерно достаточно» времени:
    // на медленном раннере фиксированная пауза делает тест плавающим
    await flushJsonWrites()

    const taste = JSON.parse(fs.readFileSync(path.join(dir, 'flow-taste.json'), 'utf8')) as {
      tracks: Record<string, { score: number }>
      artists: Record<string, { score: number }>
    }
    assert.ok(taste.tracks[track.id], 'trackTaste записан в файл')
    assert.ok(taste.tracks[track.id].score <= -1, 'штраф за ранний скип применён')
    assert.ok(taste.artists['old artist'], 'старая оценка артиста пережила saveTaste')

    const heard = JSON.parse(fs.readFileSync(path.join(dir, 'flow-heard.json'), 'utf8')) as {
      tracks: Record<string, number>
    }
    assert.ok(heard.tracks[track.id] > 0, 'heard появился после notePlayed')
  } finally {
    flushFlowStores()
    for (const file of files) {
      try {
        if (fs.existsSync(file)) fs.rmSync(file, { force: true })
      } catch {
        /* временный каталог мог быть уже убран */
      }
    }
  }
})

test('станции: сохранение, замена по имени и удаление', () => {
  const saved = saveStation('Тест-станция', { novelty: 55, mode: 'calm' })
  const station = saved.find((item) => item.name === 'Тест-станция')
  assert.ok(station)
  assert.equal(station?.options.novelty, 55)
  assert.equal(station?.options.mode, 'calm')

  // повторное сохранение с тем же именем обновляет, а не плодит дубли
  const updated = saveStation('Тест-станция', { novelty: 70, mode: 'discovery' })
  const same = updated.filter((item) => item.name === 'Тест-станция')
  assert.equal(same.length, 1)
  assert.equal(same[0].options.novelty, 70)

  const afterRemove = removeStation(station?.id ?? '')
  assert.equal(
    afterRemove.some((item) => item.id === station?.id),
    false
  )
  assert.equal(
    stations().some((item) => item.name === 'Тест-станция'),
    false
  )
})
