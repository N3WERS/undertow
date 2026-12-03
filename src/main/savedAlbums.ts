/**
 * Сохранённые альбомы для библиотеки.
 *
 * Это закладки, а не скачанные файлы: храним ссылку и снимок треков, чтобы
 * альбом открывался и играл даже если каталог потом ответит иначе.
 *
 * Запись идёт через jsonStore: уникальный tmp, fsync, `.bak` и очередь
 * записей по файлу — параллельные save/remove больше не теряют друг друга.
 */
import { app } from 'electron'
import { join } from 'node:path'
import { sanitizeTrack } from './library'
import type { BrowsePage, Track } from './providers/types'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'

export interface SavedAlbum {
  id: string
  title: string
  artist: string
  year?: string
  coverUrl?: string
  type?: 'album' | 'single' | 'ep'
  tracks: Track[]
  savedAt: number
}

interface AlbumsFile {
  version: 1
  items: SavedAlbum[]
}

const FILE_VERSION = 1 as const
const MAX_ALBUMS = 500
let cache: AlbumsFile | null = null

function filePath(): string {
  return join(app.getPath('userData'), 'albums.json')
}

function empty(): AlbumsFile {
  return { version: FILE_VERSION, items: [] }
}

/** Разбор файла альбомов без Electron — для тестов и повторного использования. */
export function parseAlbumsFile(text: string): AlbumsFile | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const raw = parsed as Partial<AlbumsFile>
  if (!Array.isArray(raw.items)) return null
  return {
    version: FILE_VERSION,
    items: (raw.items as SavedAlbum[]).filter(
      (a) => Boolean(a) && typeof a.id === 'string' && Boolean(a.title) && Array.isArray(a.tracks)
    )
  }
}

function load(): AlbumsFile {
  if (cache) return cache
  const result = readJson<AlbumsFile>(filePath(), {
    fallback: empty(),
    validate: (value) => {
      const file = value as Partial<AlbumsFile> | null
      return Boolean(file && typeof file === 'object' && Array.isArray(file.items))
    }
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(filePath(), result.corruptRaw)
  cache = {
    version: FILE_VERSION,
    items: Array.isArray(result.value.items)
      ? result.value.items.filter((a) => a?.id && a?.title && Array.isArray(a.tracks))
      : []
  }
  return cache
}

function flush(next?: AlbumsFile): void {
  const data = next ?? load()
  if (next) cache = next
  // jsonStore сам сериализует записи по файлу и держит `.bak` прошлой ревизии
  void writeJson(filePath(), data, true)
}

function pagesTracks(tracks: Track[]): Track[] {
  return tracks.map((t) => sanitizeTrack(t)).filter((t) => t.playable)
}

/** Что считать одним и тем же альбомом: id, а при его отсутствии — название+артист. */
function nameKey(title: string, artist?: string): string {
  return `name:${(artist ?? '').trim().toLowerCase()}|${title.trim().toLowerCase()}`
}

function keyOf(album: { id?: string; title: string; artist?: string }): string {
  // синтетический id поиска по названию нестабилен — храним по названию и артисту
  if (album.id && !album.id.startsWith('yt-album-name:')) return String(album.id)
  return nameKey(album.title, album.artist)
}

export function list(): SavedAlbum[] {
  return load().items
}

export function save(page: BrowsePage): SavedAlbum[] {
  if (page.kind !== 'album') throw new Error('Это не альбом')
  if (!page.tracks.length) throw new Error('В альбоме нет доступных треков')

  const first = page.tracks[0]
  const id = keyOf({ id: page.id, title: page.title, artist: first?.artist })
  const data = load()
  const artist = first?.artist || page.subtitle.split(' · ')[0] || 'Неизвестный исполнитель'
  const duplicate = data.items.some(
    (a) => a.id === id || (a.title.toLowerCase() === page.title.toLowerCase() && a.artist.toLowerCase() === artist.toLowerCase())
  )
  if (!duplicate) {
    const album: SavedAlbum = {
      id,
      title: page.title,
      artist,
      year: first?.year,
      coverUrl: page.coverUrl ?? first?.coverUrl,
      tracks: pagesTracks(page.tracks),
      savedAt: Date.now()
    }
    flush({ version: FILE_VERSION, items: [album, ...data.items].slice(0, MAX_ALBUMS) })
  }
  return load().items
}

export function remove(id: string): SavedAlbum[] {
  const data = load()
  const items = data.items.filter((a) => a.id !== id)
  if (items.length !== data.items.length) flush({ version: FILE_VERSION, items })
  return load().items
}

/** Проверка для кнопки на странице альбома. */
export function has(id: string): boolean {
  return load().items.some((a) => a.id === id)
}
