/**
 * Коды ошибок провайдеров.
 *
 * Раньше решения принимались по подстроке в тексте ошибки
 * (`message.includes('превью')`), из-за чего любая переформулировка
 * сообщения или попадание слова в чужую ошибку меняло поведение плеера.
 * Здесь ошибка — это объект с `code`, а текст остаётся для лога и UI.
 */
export const ErrorCodes = {
  YANDEX_PREVIEW: 'YANDEX_PREVIEW',
  YANDEX_NO_PLUS: 'YANDEX_NO_PLUS',
  YANDEX_NO_TOKEN: 'YANDEX_NO_TOKEN',
  /** Токен не принят (401) или доступ запрещён (403): пора перепроверить вход. */
  AUTH: 'AUTH',
  /** Сервер ответил 403 (например, чужой uid или запрещённый трек). */
  FORBIDDEN: 'FORBIDDEN',
  /** Слишком много запросов (429): повторить позже. */
  RATE_LIMIT: 'RATE_LIMIT',
  /** Сетевая ошибка или таймаут: сервис недоступен. */
  NETWORK: 'NETWORK',
  /** Ответ пришёл, но это HTML-заглушка/не JSON (прокси, captive portal). */
  HTML: 'HTML',
  /** Ничего не найдено — это не сбой, но пользователю нужно объяснить. */
  NOT_FOUND: 'NOT_FOUND',
  /** Встроенный yt-dlp не найден/не запустился. */
  YTDLP: 'YTDLP',
  /** Ответ каталога не распознан: схема источника изменилась. */
  PARSER: 'PARSER',
  /** Операция отменена (AbortSignal/дедлайн). */
  ABORTED: 'ABORTED'
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

export class ProviderError extends Error {
  readonly code: ErrorCode
  /** HTTP-статус, если ошибка пришла от сервера. */
  readonly status?: number

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.status = status
  }
}

/** Ошибка с ожидаемым `code` — сужение для catch-веток. */
export function isProviderError(error: unknown, code: ErrorCode): boolean {
  return error instanceof ProviderError && error.code === code
}

/** Код произвольной ошибки, если он есть (для логов и метрик). */
export function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof ProviderError) return error.code
  return undefined
}

/**
 * Единый признак «эта ошибка значит, что токен/доступ Яндекса больше не годятся».
 * Используется, чтобы гасить `yandexValid`/`yandexPlus` на 401/403 из любого
 * запроса, а не только из проверки старта.
 */
export function isYandexAuthError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.code === ErrorCodes.AUTH || error.code === ErrorCodes.FORBIDDEN
  }
  // Старые места бросают обычные Error с текстом 401 — не теряем совместимость.
  return error instanceof Error && /\b(401|403)\b/.test(error.message)
}
