import { app } from 'electron'
import { mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Лог приложения: единственная точка записи (файл `app.log` в userData).
 *
 * Всё, что попадает сюда, может быть недоверенным (строки рендерера, ответы
 * провайдеров, аргументы протокол-ссылок), поэтому:
 *  - запись чистится от переводов строк и управляющих символов (одна строка =
 *    одна запись, нельзя «подделать» соседнюю строку лога);
 *  - длина записи ограничена, чтобы одна гигантская строка не съела лог;
 *  - токены/секреты (Яндекс OAuth, `token=`, `Bearer`) редактируются;
 *  - ротация держит два файла: `app.log` и `app.log.1`;
 *  - любые ошибки записи глушатся — логирование не должно ронять приложение.
 */

const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_LINE = 4000
const FLUSH_EVERY = 120
const FLUSH_DELAY_MS = 500

let file: string | null = null
let buffer: string[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let writeChain: Promise<void> = Promise.resolve()

function logFile(): string {
  if (file) return file
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  file = join(dir, 'app.log')
  return file
}

export function logPath(): string {
  return logFile()
}

/** Секреты, которые не должны оседать в логе. */
const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Яндекс OAuth-токены вида y0_AgAAAA...
  [/\by0_[A-Za-z0-9_-]{10,}/g, 'y0_<redacted>'],
  // Authorization: Bearer <token>
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>'],
  // Схема Яндекс-авторизации: `OAuth <token>`. Без этого паттерна токен
  // утекал, если в нём не было y0_-префикса (или он попадал отдельным аргументом).
  [/(\bOAuth\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>'],
  // Authorization/Cookie целиком: заголовок может прийти отдельным аргументом
  [/(Authorization\s*:\s*)[^\r\n,;"']+/gi, '$1<redacted>'],
  [/(Cookie\s*:\s*)[^\r\n]+/gi, '$1<redacted>'],
  // token=..., access_token=..., refresh_token=..., api_key=...
  [/((?:access_|refresh_|session_)?token|api[_-]?key|secret|password)=([^&\s"'#]{3,})/gi, '$1=<redacted>'],
  // "token": "..." в JSON
  [/("(?:access_|refresh_|session_)?token"\s*:\s*")[^"]{3,}"/gi, '$1<redacted>"'],
  // OAuth-код/redirect с параметром code=
  [/((?:oauth[_-]?)?code=)[^&\s"'#]{8,}/gi, '$1<redacted>']
]

export function redact(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

export function sanitize(text: string, limit = MAX_LINE): string {
  // Управляющие символы (кроме табуляции) и переводы строк ломают формат файла.
  // eslint-disable-next-line no-control-regex -- чистим именно управляющие байты
  const clean = text.replace(/[\r\n]+/g, ' ⏎ ').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  const clipped = clean.length > limit ? `${clean.slice(0, limit)}…` : clean
  return redact(clipped)
}

function rotate(path: string): void {
  try {
    if (statSync(path).size <= MAX_FILE_BYTES) return
    const previous = `${path}.1`
    try {
      unlinkSync(previous)
    } catch {
      // предыдущего файла может не быть
    }
    renameSync(path, previous)
  } catch {
    // файла ещё нет или он занят — лог не должен мешать работе приложения
  }
}

function drain(): void {
  if (!buffer.length) return
  const text = buffer.join('')
  buffer = []
  const path = logFile()
  writeChain = writeChain
    .then(async () => {
      rotate(path)
      await appendFile(path, text, 'utf8')
    })
    .catch(() => {
      // молча: логирование не должно ронять приложение
    })
}

function schedule(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    drain()
  }, FLUSH_DELAY_MS)
}

/** Сбросить буфер на диск. Вызывается из обработчика выхода. */
export function flushLog(): Promise<void> {
  try {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    drain()
  } catch {
    // ignore
  }
  return writeChain
}

function partText(part: unknown): string {
  if (typeof part === 'string') return part
  try {
    return JSON.stringify(part) ?? String(part)
  } catch {
    return String(part)
  }
}

export function log(...parts: unknown[]): void {
  try {
    // Сначала склеиваем, потом редактируем: секрет может быть разбит на
    // аргументы (`log('Bearer', token)`, `log('Authorization:', value)`) — при
    // поаргументной редакции такие токены попадали в файл как есть (MC-18).
    const joined = parts.map((part) => partText(part)).join(' ')
    buffer.push(`${new Date().toISOString()} ${sanitize(joined)}\n`)
    if (buffer.length >= FLUSH_EVERY) drain()
    else schedule()
  } catch {
    // молча: логирование не должно ронять приложение
  }
}
