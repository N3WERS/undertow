import { app } from 'electron'
import path from 'node:path'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'

/**
 * Что пользователь попросил не показывать на главной. Хранится отдельно от
 * библиотеки: это настройка ленты, а не музыка, и сбросить её можно одной
 * кнопкой, не трогая лайки.
 */

interface Prefs {
  version: 1
  hidden: string[]
  /** последний жанр «Течения»: только чтобы подсветить чип при следующем запуске */
  flowGenre?: string
}

const FILE_VERSION = 1 as const

let cache: Prefs | null = null

function file(): string {
  return path.join(app.getPath('userData'), 'rec-prefs.json')
}

function load(): Prefs {
  if (cache) return cache
  const result = readJson<Partial<Prefs>>(file(), {
    fallback: { version: FILE_VERSION, hidden: [] },
    validate: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(file(), result.corruptRaw)
  const parsed: Partial<Prefs> = result.value
  cache = {
    version: FILE_VERSION,
    hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter((x) => typeof x === 'string') : [],
    flowGenre: typeof parsed.flowGenre === 'string' && parsed.flowGenre ? parsed.flowGenre : undefined
  }
  return cache
}

function save(next: Prefs): void {
  cache = next
  // jsonStore: очередь записей, уникальный tmp, fsync и `.bak`
  void writeJson(file(), next)
}

export function hidden(): string[] {
  return [...load().hidden]
}

/* ------------------------------ жанр течения ------------------------------ */

export function flowGenre(): string | undefined {
  return load().flowGenre
}

/** `null`/пустая строка — сбросить («всё»). */
export function setFlowGenre(id?: string | null): void {
  const next = typeof id === 'string' && id ? id : undefined
  const current = load()
  if (current.flowGenre === next) return
  save({ ...current, flowGenre: next })
}

export function hide(sectionId: string): string[] {
  const id = String(sectionId ?? '')
  if (!id) return hidden()
  const current = load()
  if (current.hidden.includes(id)) return [...current.hidden]
  const next: Prefs = { ...current, version: FILE_VERSION, hidden: [...current.hidden, id] }
  save(next)
  return [...next.hidden]
}

export function unhide(sectionId: string): string[] {
  const current = load()
  // жанр течения не трогаем: правка скрытых секций не должна его сбрасывать
  const next: Prefs = { ...current, version: FILE_VERSION, hidden: current.hidden.filter((x) => x !== String(sectionId)) }
  save(next)
  return [...next.hidden]
}

/** Вернуть все скрытые секции. */
export function clearHidden(): string[] {
  save({ ...load(), version: FILE_VERSION, hidden: [] })
  return []
}
