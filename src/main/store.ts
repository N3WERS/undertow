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
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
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

/**
 * Расшифрованный токен кэшируется в памяти: чтение диска + DPAPI на каждый
 * resolve — лишняя работа и лишние обращения к защищённому хранилищу.
 * Инвалидируется в `setYandexToken` (единственная запись секрета).
 * `undefined` — ещё не читали, `null` — токена нет.
 */
let tokenCache: string | null | undefined

/**
 * Битый `secrets.json` не должен молча превращаться в «пользователя
 * разлогинило»: сохраняем исходные байты в `.corrupt` и пишем в лог, чтобы
 * файл можно было восстановить вручную.
 */
function read(): SecretsFile {
  let raw: string
  try {
    raw = readFileSync(secretsPath(), 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('не объект')
    }
    return parsed as SecretsFile
  } catch (e) {
    const corrupt = `${secretsPath()}.corrupt`
    try {
      writeFileSync(corrupt, raw, 'utf8')
    } catch {
      // не удалось сохранить копию — хотя бы запись в лог ниже
    }
    log('secrets: файл повреждён, сохранён в', corrupt, e instanceof Error ? e.message : String(e))
    return {}
  }
}

/**
 * Атомарная запись секретов: tmp → fsync → `.bak` → rename.
 * Обычный `writeFileSync` в момент обрыва питания/работы антивируса оставлял
 * обрезанный JSON, и токен «исчезал».
 */
function write(data: SecretsFile): void {
  const file = secretsPath()
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  // Без pretty-print: секрет не должен читаться с первого взгляда.
  const text = JSON.stringify(data)
  try {
    const fd = openSync(tmp, 'w', 0o600)
    try {
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (existsSync(file)) {
      try {
        copyFileSync(file, `${file}.bak`)
      } catch {
        // бэкап не критичен
      }
    }
    renameSync(tmp, file)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp мог не создаться */
    }
    throw e
  }
}

export function getYandexToken(): string | null {
  if (tokenCache !== undefined) return tokenCache
  const data = read()
  if (data.yandexTokenEnc) {
    try {
      tokenCache = safeStorage.decryptString(Buffer.from(data.yandexTokenEnc, 'base64'))
    } catch {
      tokenCache = null
    }
    return tokenCache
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
      tokenCache = plain
    }
    return tokenCache ?? plain
  }
  tokenCache = null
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
  try {
    write(data)
  } catch (e) {
    log('secrets: не удалось записать secrets.json', e instanceof Error ? e.message : String(e))
    return false
  }
  tokenCache = token || null
  return true
}
