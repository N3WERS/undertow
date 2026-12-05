/**
 * Проверки самого хелпера: атомарная запись, откат на `.bak`, карантин битого
 * файла и сериализация параллельных записей одного файла.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { enqueue, flushJsonWrites, quarantineCorrupt, readJson, writeJson, writeJsonSync } from './jsonStore.ts'

interface Doc {
  n?: number
  items?: number[]
}

function tmpFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-json-'))
  return { dir, file: path.join(dir, 'state.json') }
}

describe('jsonStore: запись', () => {
  it('пишет файл и сохраняет прошлую ревизию в .bak', async () => {
    const { dir, file } = tmpFile()
    await writeJson(file, { items: [1, 2, 3] })
    await writeJson(file, { items: [4, 5] })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { items: [4, 5] })
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')), { items: [1, 2, 3] })
    // временных файлов не остаётся
    const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('синхронная запись читается обратно', () => {
    const { dir, file } = tmpFile()
    writeJsonSync(file, { items: [7] }, true)
    assert.deepEqual(readJson<Doc>(file, { fallback: {} }).value, { items: [7] })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('сериализует параллельные записи в порядке вызова', async () => {
    const { dir, file } = tmpFile()
    await Promise.all(Array.from({ length: 20 }, (_, n) => writeJson(file, { n })))
    await flushJsonWrites()
    assert.deepEqual(readJson<Doc>(file, { fallback: {} }).value, { n: 19 })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('enqueue сериализует задачи одного файла', async () => {
    const { dir, file } = tmpFile()
    const order: number[] = []
    await enqueue(file, () => {
      order.push(1)
    })
    await enqueue(file, () => {
      order.push(2)
    })
    assert.deepEqual(order, [1, 2])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('ошибка записи доходит до вызывающего (не глотается)', async () => {
    const { dir, file } = tmpFile()
    // путь «внутри» обычного файла: mkdir/rename гарантированно падают
    const impossible = path.join(file, 'nested', 'state.json')
    fs.writeFileSync(file, 'x', 'utf8')
    await assert.rejects(() => writeJson(impossible, { n: 1 }))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('writeJsonSync не перетирает более новую queued-запись', async () => {
    const { dir, file } = tmpFile()
    await writeJson(file, { n: 1 })
    // ставим в очередь «более новую» запись и сразу же зовём синхронную:
    // они должны выполниться в порядке вызова, последняя операция побеждает
    const queued = writeJson(file, { n: 3 })
    writeJsonSync(file, { n: 2 })
    await queued
    await flushJsonWrites()
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n: 2 })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('jsonStore: чтение', () => {
  it('различает «файла нет» и «файл битый»', () => {
    const { dir, file } = tmpFile()
    const missing = readJson<Doc>(file, { fallback: { items: [] } })
    assert.equal(missing.missing, true)
    assert.equal(missing.corrupt, false)

    fs.writeFileSync(file, '{"items":', 'utf8')
    const corrupt = readJson<Doc>(file, { fallback: { items: [] } })
    assert.equal(corrupt.missing, false)
    assert.equal(corrupt.corrupt, true)
    assert.equal(corrupt.corruptRaw, '{"items":')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('откатывается на .bak и сообщает сырые данные битого файла', () => {
    const { dir, file } = tmpFile()
    fs.writeFileSync(file, 'мусор', 'utf8')
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ items: [1] }), 'utf8')
    const result = readJson<Doc>(file, { fallback: { items: [] } })
    assert.equal(result.fromBackup, true)
    assert.deepEqual(result.value, { items: [1] })
    assert.equal(result.corruptRaw, 'мусор')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('уважает validate: не подходящую форму считает битой', () => {
    const { dir, file } = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ n: 'строка' }), 'utf8')
    const result = readJson<Doc>(file, {
      fallback: { n: 0 },
      validate: (value) => {
        const v = value as Doc | null
        return Boolean(v && typeof v.n === 'number')
      }
    })
    assert.equal(result.corrupt, true)
    assert.deepEqual(result.value, { n: 0 })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('карантин пишет .corrupt и не портит исходный файл', () => {
    const { dir, file } = tmpFile()
    fs.writeFileSync(file, 'битый текст', 'utf8')
    const target = quarantineCorrupt(file, 'битый текст')
    assert.equal(target, `${file}.corrupt`)
    assert.equal(fs.readFileSync(`${file}.corrupt`, 'utf8'), 'битый текст')
    assert.equal(fs.readFileSync(file, 'utf8'), 'битый текст')
    assert.equal(quarantineCorrupt(file, null), null)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
