/**
 * Секреты: битый secrets.json не должен молча превращаться в «разлогинило»,
 * а запись — обрывать файл посередине (MC-08).
 *
 * Electron-заглушка тестового раннера не умеет шифровать (`safeStorage`),
 * поэтому проверяем путь без токена: карантин битого файла и атомарную запись.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { getYandexToken, setYandexToken } from './store.ts'

/** userData тестовой electron-заглушки (см. scripts/run-tests.ts). */
function secretsFile(): string {
  const tmp = (process.env.TEMP || process.env.TMPDIR || '.').replace(/[\\/]+$/, '')
  return path.join(tmp, 'undertow-test-stub', 'secrets.json')
}

describe('store: atomic secrets + карантин (MC-08)', () => {
  it('битый JSON уезжает в .corrupt, токена нет', () => {
    const file = secretsFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{"yandexTokenEnc":', 'utf8')
    // первый вызов читает файл: кэш ещё пуст
    assert.equal(getYandexToken(), null)
    assert.equal(fs.readFileSync(`${file}.corrupt`, 'utf8'), '{"yandexTokenEnc":')
  })

  it('запись атомарна и не оставляет .tmp', () => {
    const file = secretsFile()
    assert.equal(setYandexToken(null), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {})
    const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
    assert.equal(getYandexToken(), null)
  })
})
