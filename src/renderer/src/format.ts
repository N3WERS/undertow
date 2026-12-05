/**
 * Общие форматтеры интерфейса.
 *
 * Раньше `fmtTime` жил в `TrackList`, длительность собиралась руками ещё в
 * двух местах, даты — в четырёх, а склонения писались строками в компонентах.
 * Один модуль держит форматы консистентными и не тянет React.
 */

/** Длительность `m:ss` или `h:mm:ss`; `—`, если время неизвестно. */
export function fmtTime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '—'
  const total = Math.max(0, sec)
  const m = Math.floor(total / 60)
  const s = Math.floor(total % 60)
  if (m >= 60) {
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * Русское склонение: `plural(2, 'трек', 'трека', 'треков')` → «трека».
 * Отдельная функция, чтобы не тащить i18n-библиотеку ради трёх форм.
 */
export function plural(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n))
  const mod10 = abs % 10
  const mod100 = abs % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

/** «1 трек», «2 трека», «5 треков» — для счётчиков в списках. */
export function tracksCount(n: number): string {
  return `${n} ${plural(n, 'трек', 'трека', 'треков')}`
}

/** Дата обновления: «5 декабря». */
export function fmtDayLong(ts: number): string {
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
}

/** Короткая дата: «5 дек.» — для названий и меток. */
export function fmtDayShort(ts: number): string {
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
}

/** Дата и время: «5 декабря, 14:03». */
export function fmtDateTime(ts: number): string {
  return new Date(ts).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit'
  })
}
