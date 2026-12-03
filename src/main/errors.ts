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
  YANDEX_NO_TOKEN: 'YANDEX_NO_TOKEN'
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

export class ProviderError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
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
