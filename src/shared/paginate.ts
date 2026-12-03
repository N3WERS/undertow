/**
 * Чистая логика пагинации поисковой выдачи (4.2).
 *
 * Проблема, из-за которой она появилась: `searchMore` резал `slice(offset,
 * offset+size)` из результата, который провайдер заведомо отдавал коротким
 * (не больше 40 записей), поэтому при offset >= 40 страница всегда была пустой.
 *
 * Здесь нет ни electron, ни сети — только арифметика «достаточно ли глубины»
 * и разбор страницы с честным признаком `hasMore`.
 */

export interface SearchPage<T> {
  /** элементы запрошенной страницы */
  items: T[]
  /** есть ли за текущей страницей что-то ещё */
  hasMore: boolean
  /** до какой глубины нужно дозапросить источник, чтобы страница была полной */
  depth: number
}

/** Сколько записей надо у источника для запроса `limit` (с запасом на фильтры). */
export function searchDepth(limit: number, max = 120): number {
  const want = Math.max(1, Math.floor(limit) || 1)
  return Math.min(max, Math.max(want + 8, want * 2))
}

/**
 * Глубина, которой хватит и на саму страницу, и на запас под фильтры
 * (живые трансляции и слишком длинные видео отсеиваются уже после запроса).
 */
export function depthFor(offset: number, size: number, limit: number, max = 120): number {
  const start = Math.max(0, Math.floor(offset) || 0)
  const want = Math.max(0, Math.floor(size) || 0)
  const need = start + want
  return Math.min(max, Math.max(need + 8, searchDepth(want, limit)))
}

/**
 * Вырезает страницу из выдачи, которая могла прийти короче запрошенной
 * глубины. `hasMore` считается по фактическому числу уникальных записей и по
 * тому, упёрлись ли мы в собственный потолок глубины.
 */
export function paginate<T>(
  items: T[],
  offset: number,
  size: number,
  depth: number
): SearchPage<T> {
  const start = Math.max(0, Math.floor(offset) || 0)
  const want = Math.max(0, Math.floor(size) || 0)
  const page = items.slice(start, start + want)
  const hasMore = items.length > start + want || items.length >= depth
  return { items: page, hasMore, depth }
}

/** Убирает дубли по ключу, сохраняя порядок источника. */
export function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    const k = key(item)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}
