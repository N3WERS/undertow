export const MAX_OFFLINE_BYTES = 512 * 1024 * 1024

export class OfflineLimitError extends Error {
  constructor() {
    super('Локальная копия превышает 512 МиБ')
  }
}

export function checkOfflineSize(bytes: number): void {
  if (bytes > MAX_OFFLINE_BYTES) throw new OfflineLimitError()
}
