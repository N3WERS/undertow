import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import * as library from './library'
import * as providers from './providers/index'
import { inspectSelection, startAudioProxy } from './audioProxy'
import { songIdentity } from '../shared/songCard'
import type { Track } from '../shared/types'
import { preferenceFor, setPreferred, setSharedStats, setSongCardFile } from './songCard'
import { flushJsonWrites } from './jsonStore'

const song = (id: string, title: string, artist: string): Track => ({
  id,
  provider: 'youtube',
  title,
  artist,
  durationSec: 200,
  kind: 'song',
  playable: true
})

test('Song card 6: preference and shared mode persist without changing track ids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-card-'))
  const file = path.join(dir, 'song-card.json')
  try {
    setSongCardFile(file)
    const a = song('yt:a', 'Песня', 'Артист')
    const b = song('sc:b', 'Песня (Live)', 'Артист')
    const songId = songIdentity(a).songId
    assert.equal(preferenceFor(songId), null)
    setPreferred(songId, a)
    setSharedStats(songId, false)
    await flushJsonWrites()
    const disk = JSON.parse(fs.readFileSync(file, 'utf8')) as { v: number; songs: Record<string, unknown> }
    assert.equal(disk.v, 1)
    assert.ok(disk.songs[songId])
    setSongCardFile(file)
    const restored = preferenceFor(songId)
    assert.equal(restored?.preferredTrack?.id, 'yt:a')
    assert.equal(restored?.sharedStats, false)
    setPreferred(songId, b)
    assert.equal(preferenceFor(songId)?.preferredTrack?.id, 'sc:b')
    setPreferred(songId, null)
    assert.equal(preferenceFor(songId)?.preferredTrack, undefined)
  } finally {
    await flushJsonWrites()
    setSongCardFile('')
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Song card: real library, memory, separate choices, selected file, missing preference and retry', async () => {
  assert.equal(app.getVersion(), '0.0.0-test')
  const dir = app.getPath('userData')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'card-integration.json')
  const wav = path.join(dir, 'silent-card.wav')
  const a = song('yt:cardA', 'Берег', 'Север')
  const b: Track = { ...song('sc:cardB', 'Bereg (Official Audio)', 'Sever'), provider: 'soundcloud' }
  const live: Track = { ...song('ym:cardC', 'Берег (Концерт в Москве)', 'Север'), provider: 'yandex' }
  const foreign = song('yt:cardD', 'Берег', 'Юг')
  const start = Date.now() - 100000
  try {
    setSongCardFile(file)
    library.setLike(a, true)
    library.setLike(live, true)
    for (const [i, track] of [a, b, live, b, foreign].entries()) {
      if (i === 1) assert.equal((await providers.songCard(a)).stats.plays, 1)
      const sessionId = 'card-start-' + i
      providers.memoryStart({ sessionId, track, startedAt: start + i * 12000 })
      providers.memoryEnd({ sessionId, listenedSeconds: 10, endedAt: start + i * 12000 + 10000 })
    }
    const card = await providers.songCard(a)
    assert.equal(card.variants.length, 3)
    assert.deepEqual([card.stats.plays, card.stats.likes, card.stats.seconds], [4, 2, 40])
    const weak = await providers.songCard({ ...a, id: 'yt:weak', artist: '' })
    assert.deepEqual(weak.variants.map(v => v.id), ['yt:weak'])
    const bytes = Buffer.alloc(64)
    bytes.write('RIFF')
    bytes.write('WAVE', 8)
    fs.writeFileSync(wav, bytes)
    const attached = await providers.songCardAttachLocal(a, wav)
    const local = attached.variants.find(v => v.source === 'local')!.track
    assert.equal((await providers.songCardAttachLocal(a, wav)).variants.length, 4)
    assert.equal(JSON.stringify(attached).includes('silent-card.wav'), false)
    await providers.songCardPreferred(a, local)
    const only = await providers.songCardShared(a, false)
    assert.deepEqual([only.stats.plays, only.stats.likes, only.stats.seconds], [3, 1, 30])
    assert.equal((await providers.songCard(live)).stats.plays, 1)
    await providers.songCardPreferred(a, b)
    await providers.songCardPreferred(live, live)
    await assert.rejects(providers.songCardPreferred(a, foreign))
    await flushJsonWrites()
    setSongCardFile(file)
    assert.equal((await providers.songCard(a)).preferredTrackId, b.id)
    assert.equal((await providers.songCard(live)).preferredTrackId, live.id)
    assert.equal((await providers.songCardShared(live, true)).preferredTrackId, local.id)
    await startAudioProxy()
    const otherFile = path.join(dir, 'other-file.wav')
    fs.writeFileSync(otherFile, bytes)
    const second = (await providers.songCardAttachLocal(live, otherFile)).variants.find(v => v.source === 'local' && v.id !== local.id)!.track
    assert.equal((await providers.resolvePlayback(second.id, false, second, true)).actualTrack?.id, second.id)
    const stream = await providers.resolvePlayback(live.id, false, live)
    assert.equal(stream.actualTrack?.id, local.id)
    assert.equal(stream.source, 'local')
    const result = await fetch(stream.url, { headers: { Range: 'bytes=8-11' } })
    if (result.status !== 206) {
      const issued = new URL(stream.url)
      const key = issued.searchParams.get('selected') ?? ''
      const diag = await inspectSelection(key)
      const plain = await fetch(stream.url).then((r) => r.status, (e: Error) => 'ошибка: ' + e.message)
      assert.fail(
        'локальный поток отклонён: ' +
          `status=${result.status} plain=${plain} ` +
          `diag=${JSON.stringify(diag)} keyLen=${key.length} ` +
          `url=${issued.pathname} sLen=${(issued.searchParams.get('s') ?? '').length}`
      )
    }
    assert.equal(result.status, 206)
    assert.equal(await result.text(), 'WAVE')
    const unissued = new URL(stream.url)
    unissued.searchParams.set('selected', 'unknown')
    assert.equal((await fetch(unissued)).status, 403)
    fs.unlinkSync(wav)
    await assert.rejects(providers.resolvePlayback(a.id, false, a), /song-unavailable/)
    const missing = await providers.songCard(live)
    assert.equal(missing.preferredTrackId, local.id)
    assert.equal(missing.variants.filter(v => v.preferred).length, 1)
    assert.ok([a.id, b.id].includes(missing.suggestion!.id))
    fs.writeFileSync(wav, bytes)
    assert.equal((await providers.resolvePlayback(a.id, true, a)).actualTrack?.id, local.id)
    assert.equal((await providers.songCard(a)).suggestion, null)
    assert.equal((await providers.songCardPreferred(a, null)).preferredTrackId, null)
    providers.clearHistory()
    assert.equal((await providers.songCard(a)).stats.plays, 0)
  } finally {
    providers.closeMemory()
    library.setLike(a, false)
    library.setLike(live, false)
    library.flush()
    await flushJsonWrites()
    setSongCardFile('')
  }
})

test('Song card: corrupted preferences are protected from accidental overwrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-card-'))
  const file = path.join(dir, 'song-card.json')
  try {
    fs.writeFileSync(file, '{broken')
    setSongCardFile(file)
    assert.throws(() => setSharedStats('demo', false), /Не удалось сохранить/)
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken')
  } finally {
    setSongCardFile('')
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})
