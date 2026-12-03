/**
 * Хранилище секретов: %APPDATA%/Undertow/secrets.json
 *
 * Токен Яндекса шифруется через `safeStorage` (на Windows это DPAPI, ключ
 * привязан к учётной записи). Плейнтекстного запасного варианта больше нет:
 * файл лежит в профиле, который читается любым процессом пользователя и
 * попадает в бэкапы. Если шифрование недоступно — токен не сохраняется,
 * и мы честно сообщаем об этом наверх, вместо тихой записи открытым текстом.
 */
import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { log } from './log'

interface SecretsFile {
  /** base64 от safeStorage.encryptString(token) */
  yandexTokenEnc?: string
  /** legacy-поле: раньше сюда писался открытый токен. Читаем, но не пишем. */
  yandexTokenPlain?: string
}

function secretsPath(): string {
  return join(app.getPath('userData'), 'secrets.json')
}

function read(): SecretsFile {
  try {
    const raw = readFileSync(secretsPath(), 'utf8')
    return JSON.parse(raw) as SecretsFile
  } catch {
    return {}
  }
}

function write(data: SecretsFile): void {
  const file = secretsPath()
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  // Без pretty-print: секрет не должен читаться с первого взгляда.
  writeFileSync(file, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
}

export function getYandexToken(): string | null {
  const data = read()
  if (data.yandexTokenEnc) {
    try {
      return safeStorage.decryptString(Buffer.from(data.yandexTokenEnc, 'base64'))
    } catch {
      return null
    }
  }
  if (data.yandexTokenPlain) {
    // Миграция: если старый файл содержал открытый токен, переносим его в
    // зашифрованный вид и перезаписываем файл — при первой же возможности.
    log('secrets: найден незашифрованный токен, мигрирую')
    const plain = data.yandexTokenPlain
    try {
      setYandexToken(plain)
    } catch {
      // шифрование недоступно: продолжаем работать с прочитанным значением
    }
    return plain
  }
  return null
}

/**
 * Сохраняет токен. Возвращает `false`, если безопасное шифрование недоступно:
 * вызывающий код обязан сообщить пользователю, что токен не сохранён.
 */
export function setYandexToken(token: string | null): boolean {
  const data = read()
  delete data.yandexTokenEnc
  delete data.yandexTokenPlain
  if (token) {
    if (!safeStorage.isEncryptionAvailable()) {
      log('secrets: safeStorage недоступен, токен не сохраняю')
      return false
    }
    data.yandexTokenEnc = safeStorage.encryptString(token).toString('base64')
  }
  write(data)
  return true
}
