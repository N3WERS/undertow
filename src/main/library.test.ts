/**
 * Битый `library.json` не должен терять библиотеку: файл остаётся на месте,
 * сырые данные спасаются в `.corrupt`, а сохранение блокируется до первой
 * живой правки. Иначе пустой кэш раньше перезаписывал файл и лайки исчезали.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadLibrary, parseLibraryFile, saveLibrary, type LibraryFile } from './library.ts'
import type { Track } from './providers/types.ts'

function tmpFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-lib-'))
  return { dir, file: path.join(dir, 'library.json') }
}

function track(id: string): Track {
  return { id, title: `Трек ${id}`, artist: 'Артист', provider: 'youtube', durationSec: 180, kind: 'song', playable: true }
}

function sample(): LibraryFile {
  return {
    version: 1,
    likes: [{ track: track('a1'), likedAt: 1 }],
    history: [{ track: track('a1'), playedAt: 2 }]
  }
}

describe('parseLibraryFile', () => {
  it('разбирает корректный файл и отбрасывает записи без трека', () => {
    const parsed = parseLibraryFile(
      JSON.stringify({ version: 1, likes: [{ track: { id: 'x' } }, { track: {} }, null], history: [] })
    )
    assert.ok(parsed)
    assert.equal(parsed.likes.length, 1)
    assert.equal(parsed.likes[0]?.track.id, 'x')
    assert.deepEqual(parsed.history, [])
  })

  it('возвращает null для нечитаемого JSON и для чужой структуры', () => {
    assert.equal(parseLibraryFile('{"likes": [}'), null)
    assert.equal(parseLibraryFile('null'), null)
    assert.equal(parseLibraryFile('[1,2,3]'), null)
    assert.equal(parseLibraryFile('{"version":1}'), null)
  })

  it('не падает на пустом тексте', () => {
    assert.equal(parseLibraryFile(''), null)
  })
})

describe('library: битый файл не теряет данные', () => {
  it('битый JSON: данные остаются в исходном файле и в .corrupt, запись блокируется', () => {
    const { dir, file } = tmpFile()
    const broken = '{"version":1,"likes":[{"track":'
    fs.writeFileSync(file, broken, 'utf8')

    const state = loadLibrary(file)
    assert.equal(state.blocked, true)
    assert.deepEqual(state.data.likes, [])
    // исходный файл не перезаписан пустым кэшем
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
    // сырые данные спасены для ручного восстановления
    assert.equal(fs.readFileSync(`${file}.corrupt`, 'utf8'), broken)
    // писать поверх нельзя, пока нет живой правки
    assert.equal(saveLibrary(file, state), false)
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('битый основной файл восстанавливается из .bak и разрешает запись', () => {
    const { dir, file } = tmpFile()
    fs.writeFileSync(file, 'не json', 'utf8')
    fs.writeFileSync(`${file}.bak`, JSON.stringify(sample()), 'utf8')

    const state = loadLibrary(file)
    assert.equal(state.blocked, false)
    assert.equal(state.data.likes.length, 1)
    assert.equal(fs.readFileSync(`${file}.corrupt`, 'utf8'), 'не json')
    assert.equal(saveLibrary(file, state), true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('первый запуск без файла: пустая библиотека, запись разрешена', () => {
    const { dir, file } = tmpFile()
    const state = loadLibrary(file)
    assert.equal(state.blocked, false)
    assert.deepEqual(state.data, { version: 1, likes: [], history: [] })
    assert.equal(fs.existsSync(`${file}.corrupt`), false)
    assert.equal(saveLibrary(file, state), true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('корректный файл читается без блокировки', () => {
    const { dir, file } = tmpFile()
    fs.writeFileSync(file, JSON.stringify(sample()), 'utf8')
    const state = loadLibrary(file)
    assert.equal(state.blocked, false)
    assert.equal(state.data.history.length, 1)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
