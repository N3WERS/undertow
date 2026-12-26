/** Сохраняем текущий трек и соседей, включая конец длинного плейлиста. */
export function queueWindow<T>(items: readonly T[], index: number, limit = 500): { tracks: T[]; index: number } {
  const at = Math.max(0, Math.min(Math.trunc(index) || 0, items.length - 1))
  const start = Math.max(0, Math.min(at - Math.floor(limit / 2), items.length - limit))
  return { tracks: items.slice(start, start + limit), index: at - start }
}
