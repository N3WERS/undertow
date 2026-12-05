import { useCallback, useRef } from 'react'

export interface LatestRequest {
  /** Начинает новый запрос и возвращает его номер. */
  begin: () => number
  /** true, пока этот запрос остаётся самым свежим. */
  isCurrent: (token: number) => boolean
}

/**
 * Генерация для асинхронных запросов: ответы, пришедшие после более нового
 * клика, отбрасываются. Раньше такие гонки перетирали открытый плейлист,
 * версии трека и страницу артиста/альбома.
 */
export function useLatestRequest(): LatestRequest {
  const seq = useRef(0)
  const begin = useCallback(() => {
    seq.current += 1
    return seq.current
  }, [])
  const isCurrent = useCallback((token: number) => seq.current === token, [])
  return { begin, isCurrent }
}
