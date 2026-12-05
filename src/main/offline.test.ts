/**
 * Containment для офлайн-каталога: правка `offline.json` руками не должна
 * давать прочитать или удалить файл за пределами папки `offline/`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveOfflineFile, validateOfflineEntry } from './offline.ts'
import * as offline from './offline.ts'
import type { OfflineEntry } from './providers/types.ts'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-offline-'))
}

function entry(file: unknown): OfflineEntry {
  return {
    track: { id: 't1', title: 'Трек', artist: 'Артист', provider: 'youtube', durationSec: 180, kind: 'song', playable: true },
    file: file as string,
    mime: 'audio/mp4',
    bytes: 10,
    savedAt: 1,
    source: 'youtube'
  }
}

describe('offline: containment файла', () => {
  it('принимает обычное имя файла внутри каталога', () => {
    const root = tmpDir()
    const full = resolveOfflineFile(root, 'abc.m4a')
    assert.equal(full, path.join(path.resolve(root), 'abc.m4a'))
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('не пускает выход из каталога через .. и абсолютные пути', () => {
    const root = tmpDir()
    for (const bad of [
      '../secret.mp3',
      '..\\secret.mp3',
      'a/../../secret.mp3',
      'sub/abc.m4a',
      path.join(root, '..', 'secret.mp3'),
      'C:\\Windows\\System32\\drivers\\etc\\hosts'
    ]) {
      assert.equal(resolveOfflineFile(root, bad), null, `путь ${bad} должен быть отклонён`)
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('не пускает пустые и не-строковые значения', () => {
    const root = tmpDir()
    assert.equal(resolveOfflineFile(root, ''), null)
    assert.equal(resolveOfflineFile(root, '   '), null)
    assert.equal(resolveOfflineFile(root, null), null)
    assert.equal(resolveOfflineFile(root, 42), null)
    assert.equal(resolveOfflineFile(root, {}), null)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('отклоняет симлинк, ведущий за пределы каталога', () => {
    const root = tmpDir()
    const outside = tmpDir()
    const target = path.join(outside, 'secret.mp3')
    fs.writeFileSync(target, 'x')
    let linked = true
    try {
      fs.symlinkSync(target, path.join(root, 'evil.mp3'))
    } catch {
      linked = false
    }
    if (linked) assert.equal(resolveOfflineFile(root, 'evil.mp3'), null)
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
})

describe('offline: валидация записи индекса', () => {
  it('принимает запись с безопасным именем и треком', () => {
    const root = tmpDir()
    assert.equal(validateOfflineEntry(entry('abc.m4a'), root), true)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('отклоняет запись без трека или с небезопасным путём', () => {
    const root = tmpDir()
    assert.equal(validateOfflineEntry(entry('../evil.mp3'), root), false)
    assert.equal(validateOfflineEntry(entry('abc.m4a'), root), true)
    const noTrack = { ...entry('abc.m4a'), track: undefined }
    assert.equal(validateOfflineEntry(noTrack, root), false)
    assert.equal(validateOfflineEntry(null, root), false)
    assert.equal(validateOfflineEntry('строка', root), false)
    fs.rmSync(root, { recursive: true, force: true })
  })
})

describe('offline.save: single-flight и порядок удаления (MC-10/A-18)', () => {
  it('параллельные save одного трека качают файл один раз', async () => {
    const track = {
      id: `sf-${Date.now()}`,
      title: 'Трек',
      artist: 'Артист',
      provider: 'youtube' as const,
      durationSec: 180,
      kind: 'song' as const,
      playable: true
    }
    const stream = {
      url: 'https://example.test/audio.m4a',
      mime: 'audio/mp4',
      ttlMs: 60_000,
      source: 'youtube' as const
    }
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return new Response(Buffer.alloc(30_000), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': '30000' }
      })
    }) as typeof fetch
    try {
      const [first, second] = await Promise.all([offline.save(track, stream), offline.save(track, stream)])
      assert.equal(calls, 1, 'second save должен присоединиться к первому')
      assert.equal(first.file, second.file)
      assert.ok(first.bytes >= 30_000)
      // remove удаляет сначала файл, потом запись индекса
      assert.equal(await offline.remove(track.id), true)
      assert.equal(await offline.entryFor(track.id), null)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('битый (недокачанный) ответ не попадает в индекс', async () => {
    const track = {
      id: `short-${Date.now()}`,
      title: 'Трек',
      artist: 'Артист',
      provider: 'youtube' as const,
      durationSec: 180,
      kind: 'song' as const,
      playable: true
    }
    const stream = {
      url: 'https://example.test/short.m4a',
      mime: 'audio/mp4',
      ttlMs: 60_000,
      source: 'youtube' as const
    }
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(Buffer.alloc(25_000), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': '30000' }
      })) as typeof fetch
    try {
      await assert.rejects(() => offline.save(track, stream))
      assert.equal(await offline.entryFor(track.id), null)
      // незавершённых .part не остаётся
      const leftovers = fs.readdirSync(offline.localRoot()).filter((name) => name.endsWith('.part'))
      assert.deepEqual(leftovers, [])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
