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
