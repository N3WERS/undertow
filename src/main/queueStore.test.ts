/**
 * Очищенная очередь должна переживать перезапуск: пустой список — это
 * состояние, а не «файла нет». Раньше `save([])` молча ничего не писал, и
 * после рестарта очередь «воскресала» из старого файла.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadQueueFile, parseQueueFile, saveQueueFile, type QueueFile } from './queueStore.ts'
import * as queueStore from './queueStore.ts'
import { flushJsonWrites } from './jsonStore.ts'
import type { Track } from './providers/types.ts'

/** userData тестовой electron-заглушки (см. scripts/run-tests.ts). */
function stubUserData(): string {
  const tmp = (process.env.TEMP || process.env.TMPDIR || '.').replace(/[\\/]+$/, '')
  return path.join(tmp, 'undertow-test-stub')
}

function tmpFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-queue-'))
  return { dir, file: path.join(dir, 'queue.json') }
}

function track(id: string): Track {
  return { id, title: `Трек ${id}`, artist: 'Артист', provider: 'youtube', durationSec: 180, kind: 'song', playable: true }
}

function queueFile(tracks: Track[], index = 0, at = Date.now()): QueueFile {
  return { v: 1, at, index, shuffled: false, tracks }
}

describe('queueStore: пустая очередь', () => {
  it('сохраняется и читается как пустая (не null по файлу)', async () => {
    const { dir, file: filePath } = tmpFile()
    await saveQueueFile(filePath, queueFile([]))
    const loaded = loadQueueFile(filePath)
    assert.ok(loaded)
    assert.deepEqual(loaded.tracks, [])
    assert.equal(loaded.index, 0)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('первый запуск без файла даёт null, а не ошибку', () => {
    const { dir, file: filePath } = tmpFile()
    assert.equal(loadQueueFile(filePath), null)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('пустая очередь не подменяется содержимым .bak', async () => {
    const { dir, file: filePath } = tmpFile()
    await saveQueueFile(filePath, queueFile([track('a'), track('b')]))
    await saveQueueFile(filePath, queueFile([]))
    const loaded = loadQueueFile(filePath)
    assert.ok(loaded)
    assert.deepEqual(loaded.tracks, [])
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('parseQueueFile', () => {
  it('отбрасывает мусорные треки и оставляет валидные', () => {    const parsed = parseQueueFile({
      v: 1,
      at: Date.now(),
      index: 0,
      shuffled: false,
      tracks: [
        { id: 'ok', title: 'Норм', provider: 'yandex' },
        { id: '', title: 'Без id', provider: 'youtube' },
        { id: 'no-title', title: '', provider: 'youtube' }
      ]
    })
    assert.ok(parsed)
    assert.equal(parsed.tracks.length, 1)
    assert.equal(parsed.tracks[0]?.id, 'ok')
  })

  it('сохраняет провайдера soundcloud', () => {
    const parsed = parseQueueFile({
      v: 1,
      at: Date.now(),
      index: 0,
      shuffled: false,
      tracks: [
        { id: 'sc:123', title: 'SC трек', provider: 'soundcloud' },
        { id: 'ym:456', title: 'YM трек', provider: 'yandex' }
      ]
    })
    assert.ok(parsed)
    assert.equal(parsed.tracks[0]?.provider, 'soundcloud')
    assert.equal(parsed.tracks[1]?.provider, 'yandex')
  })

  it('чинит индекс за пределами списка', () => {
    const parsed = parseQueueFile(queueFile([track('a'), track('b')], 9))
    assert.ok(parsed)
    assert.equal(parsed.index, 1)
  })

  it('отклоняет чужую версию, не-массив и устаревшую очередь', () => {
    assert.equal(parseQueueFile({ v: 2, at: Date.now(), tracks: [] }), null)
    assert.equal(parseQueueFile({ v: 1, at: Date.now(), tracks: null }), null)
    assert.equal(parseQueueFile(null), null)
    const old = Date.now() - 20 * 24 * 60 * 60 * 1000
    assert.equal(parseQueueFile(queueFile([], 0, old)), null)
  })

  it('принимает пустой список как валидное состояние', () => {
    const parsed = parseQueueFile(queueFile([]))
    assert.ok(parsed)
    assert.deepEqual(parsed.tracks, [])
  })
})

describe('MC-13: clear не «воскрешает» очередь', () => {
  it('удаление выполняется в очереди после уже поставленной записи', async () => {
    const file = path.join(stubUserData(), 'queue.json')
    queueStore.save({ tracks: [track('q1')], index: 0, shuffled: false })
    queueStore.flush()
    await flushJsonWrites()
    assert.equal(fs.existsSync(file), true, 'flush должен создать файл очереди')

    queueStore.clear()
    await flushJsonWrites()
    assert.equal(fs.existsSync(file), false, 'после clear файл не должен существовать')
    assert.equal(fs.existsSync(`${file}.bak`), false)
  })
})
