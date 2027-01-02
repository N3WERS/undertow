/**
 * Защитные преобразования аргументов IPC.
 *
 * Контракт preload — не граница доверия: если рендерер скомпрометирован XSS-ом
 * (или к окну когда-нибудь добавится второе представление), обработчики
 * `ipcMain` получают произвольные значения. Здесь недоверенный `unknown`
 * превращается в безопасный тип main-процесса либо в `null` — без исключений и
 * без `any`.
 *
 * Правило: нормальные вызовы рендерера не должны отваливаться. Поэтому
 * валидаторы либо мягко санитайзят (лишние поля отбрасываются, строки
 * обрезаются), либо возвращают `null`, а канал уже сам решает, что безопасно
 * вернуть вызывающему.
 */
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowsePage, ChartScope, Track } from './providers/types'

const MAX_ID = 300
const MAX_TEXT = 2000
const MAX_TRACK_TEXT = 300
const MAX_TRACKS = 500
const MAX_ARTISTS = 12

/** Строка с ограничением длины; `null` — если это не строка. */
export function asString(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== 'string') return null
  return value.length > max ? value.slice(0, max) : value
}

/**
 * Строковый идентификатор (трека, альбома, плейлиста, артиста).
 * Пустые строки и управляющие символы не пропускаем: id участвует в путях,
 * логах и сетевых запросах.
 */
export function asId(value: unknown, max = MAX_ID): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (!id || id.length > max) return null
  // eslint-disable-next-line no-control-regex -- проверяем именно управляющие байты
  if (/[\u0000-\u001F\u007F]/.test(id)) return null
  return id
}

/** Целое число в диапазоне [min, max]; `null` — не число или вне диапазона. */
export function asInt(value: unknown, min: number, max: number): number | null {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(num) || !Number.isInteger(num)) return null
  return num < min || num > max ? null : num
}

/** Конечное число в диапазоне [min, max]. */
export function asNumber(value: unknown, min: number, max: number): number | null {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(num)) return null
  return num < min || num > max ? null : num
}

/** Булево из IPC. Только значение `true` считается истинным. */
export function asBoolean(value: unknown): boolean {
  return value === true
}

export function asScope(value: unknown): ChartScope | null {
  return value === 'ru' || value === 'us' || value === 'world' ? value : null
}

function asArtists(value: unknown): { id?: string; name: string }[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: { id?: string; name: string }[] = []
  for (const raw of value.slice(0, MAX_ARTISTS)) {
    const item = raw as { id?: unknown; name?: unknown } | null
    if (!item || typeof item !== 'object') continue
    const name = asString(item.name, MAX_TRACK_TEXT)?.trim() ?? ''
    if (!name) continue
    const entry: { id?: string; name: string } = { name }
    const id = asId(item.id)
    if (id) entry.id = id
    out.push(entry)
  }
  return out.length ? out : undefined
}

/**
 * Один трек из недоверенного источника. Используется и как «схема» для
 * аргументов IPC, и как санитайзер перед записью в индексы offline/downloads.
 * `null` — это не трек.
 */
export function asTrack(value: unknown): Track | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Partial<Track> & { catalogRank?: unknown }
  const id = asId(raw.id)
  const title = asString(raw.title, MAX_TRACK_TEXT)?.trim() ?? ''
  if (!id || !title) return null
  const provider =
    id.startsWith('sc:') || raw.provider === 'soundcloud' ? 'soundcloud' : raw.provider === 'yandex' ? 'yandex' : 'youtube'
  const kind =
    raw.kind === 'video' || raw.kind === 'album' || raw.kind === 'playlist' || raw.kind === 'artist'
      ? raw.kind
      : 'song'
  const durationSec =
    typeof raw.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec >= 0
      ? raw.durationSec
      : null
  const track: Track = {
    id,
    provider,
    title,
    artist: asString(raw.artist, MAX_TRACK_TEXT) ?? '',
    durationSec,
    kind,
    playable: raw.playable !== false
  }
  const artistId = asId(raw.artistId)
  if (artistId) track.artistId = artistId
  const artists = asArtists(raw.artists)
  if (artists) track.artists = artists
  const album = asString(raw.album, MAX_TRACK_TEXT)
  if (album) track.album = album
  const year = asString(raw.year, 4)
  if (year) track.year = year
  if(raw.yearSource==='row'||raw.yearSource==='album'||raw.yearSource==='conflict') track.yearSource=raw.yearSource
  const albumId = asId(raw.albumId)
  if (albumId) track.albumId = albumId
  if (typeof raw.coverUrl === 'string' && raw.coverUrl) track.coverUrl = raw.coverUrl.slice(0, MAX_TEXT)
  const subtitle = asString(raw.subtitle, MAX_TRACK_TEXT)
  if (subtitle) track.subtitle = subtitle
  const plays = asNumber(raw.plays,0,Number.MAX_SAFE_INTEGER)
  if (plays !== null) track.plays = plays
  if (raw.official === true) track.official = true
  if (raw.catalog === true) track.catalog = true
  if (typeof raw.catalogRank === 'number' && Number.isFinite(raw.catalogRank)) {
    track.catalogRank = raw.catalogRank
  }
  if (raw.verified === true) track.verified = true
  return track
}

/** Массив треков: невалидные элементы отбрасываются, длина ограничивается. */
export function asTracks(value: unknown, limit = MAX_TRACKS): Track[] {
  if (!Array.isArray(value)) return []
  const out: Track[] = []
  for (const raw of value.slice(0, Math.max(0, limit))) {
    const track = asTrack(raw)
    if (track) out.push(track)
  }
  return out
}

/** Страница каталога (`albums:save`): минимальная схема, нужная savedAlbums. */
export function asBrowsePage(value: unknown): BrowsePage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Partial<BrowsePage>
  const kind = raw.kind === 'artist' || raw.kind === 'playlist' || raw.kind === 'album' ? raw.kind : null
  const id = asId(raw.id)
  const title = asString(raw.title, 500)?.trim() ?? ''
  if (!kind || !id || !title) return null
  const tracks = asTracks(raw.tracks, 3000)
  if (Array.isArray(raw.tracks) && tracks.length !== raw.tracks.length) return null
  const page: BrowsePage = {
    kind,
    id,
    title,
    subtitle: asString(raw.subtitle, 500) ?? '',
    tracks
  }
  if (typeof raw.coverUrl === 'string' && raw.coverUrl) page.coverUrl = raw.coverUrl.slice(0, MAX_TEXT)
  if (Array.isArray(raw.albums)) {
    const albums = raw.albums
      .slice(0, 200)
      .map((album) => {
        const a = album as { id?: unknown; title?: unknown; year?: unknown; coverUrl?: unknown } | null
        const albumId = asId(a?.id)
        const albumTitle = asString(a?.title, 500)?.trim() ?? ''
        if (!a || !albumId || !albumTitle) return null
        const entry: { id: string; title: string; year?: string; coverUrl?: string } = {
          id: albumId,
          title: albumTitle
        }
        const year = asString(a.year, 4)
        if (year) entry.year = year
        if (typeof a.coverUrl === 'string' && a.coverUrl) entry.coverUrl = a.coverUrl.slice(0, MAX_TEXT)
        return entry
      })
      .filter((album): album is { id: string; title: string; year?: string; coverUrl?: string } => album !== null)
    if (albums.length) page.albums = albums
  }
  if (Array.isArray(raw.related)) {
    const related = raw.related
      .slice(0, 200)
      .map((artist) => {
        const a = artist as { id?: unknown; name?: unknown; coverUrl?: unknown } | null
        const artistId = asId(a?.id)
        const name = asString(a?.name, 500)?.trim() ?? ''
        if (!a || !artistId || !name) return null
        const entry: { id: string; name: string; coverUrl?: string } = { id: artistId, name }
        if (typeof a.coverUrl === 'string' && a.coverUrl) entry.coverUrl = a.coverUrl.slice(0, MAX_TEXT)
        return entry
      })
      .filter((artist): artist is { id: string; name: string; coverUrl?: string } => artist !== null)
    if (related.length) page.related = related
  }
  return page
}

/** Индекс в списке: обрезается в [0, length - 1]. */
export function asSortIndex(value: unknown, length: number): number {
  const max = Math.max(0, Math.floor(length) - 1)
  const num = asInt(value, 0, max)
  return num ?? 0
}

let cachedRendererIndex: string | null = null

/** Путь к `renderer/index.html` рядом с main-бандлом (out/main → out/renderer). */
function rendererIndexPath(): string {
  if (!cachedRendererIndex) {
    cachedRendererIndex = resolve(join(import.meta.dirname, '..', 'renderer', 'index.html'))
  }
  return cachedRendererIndex
}

function normalizePath(file: string): string {
  const normalized = resolve(file)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * «Свой» ли URL у окна приложения (MC-05).
 *
 * Раньше пропускался любой `file://` — окно можно было увести на скачанный
 * локальный HTML, и он получал доступ к `window.undertow`. Теперь сравниваем
 * точный путь собранного `renderer/index.html`; в dev разрешаем только origin
 * dev-сервера.
 */
export function isAppUrl(target: string): boolean {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return false
  }

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    try {
      if (url.origin === new URL(devUrl).origin) return true
    } catch {
      // некорректный dev-URL не должен валить навигацию приложения
    }
  }

  if (url.protocol !== 'file:') return false
  let file: string
  try {
    file = fileURLToPath(url)
  } catch {
    return false
  }
  return normalizePath(file) === normalizePath(rendererIndexPath())
}

/**
 * Проверка отправителя IPC: запрос пришёл из окна приложения, а не из
 * вложенного фрейма/чужого документа. Используется в каналах, которые пишут
 * файлы или запускают привилегированные действия.
 */
export function assertSender(event: unknown): boolean {
  try {
    const frame = (event as { senderFrame?: { url?: string } | null } | null)?.senderFrame
    const url = frame?.url
    return typeof url === 'string' && url.length > 0 && isAppUrl(url)
  } catch {
    // senderFrame уже уничтожен (окно закрывается) — доверять нечему
    return false
  }
}

/**
 * Безопасная сериализация данных для лога из рендерера (MC-04):
 * циклы, глубокая вложенность и гигантские объекты не должны ронять main
 * и не должны раздувать запись.
 */
export function safeLogData(value: unknown, max = 2000, maxDepth = 3): string {
  if (value === undefined) return ''
  const seen = new WeakSet<object>()
  const walk = (item: unknown, depth: number): unknown => {
    if (item === null) return null
    if (typeof item === 'string') return item.length > max ? `${item.slice(0, max)}…` : item
    if (typeof item === 'number' || typeof item === 'boolean') return item
    if (typeof item === 'bigint') return `${item.toString()}n`
    if (typeof item === 'undefined') return null
    if (typeof item === 'function' || typeof item === 'symbol') return `[${typeof item}]`
    if (!item || typeof item !== 'object') return String(item)
    if (seen.has(item)) return '[circular]'
    if (depth >= maxDepth) return '[…]'
    seen.add(item)
    if (Array.isArray(item)) {
      return item.slice(0, 50).map((entry) => walk(entry, depth + 1))
    }
    const source = item as Record<string, unknown>
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, entry] of Object.entries(source)) {
      if (count >= 30) {
        out['…'] = '[…]'
        break
      }
      // ключи тоже режем: иначе огромное имя поля раздувает строку
      out[key.slice(0, 100)] = walk(entry, depth + 1)
      count += 1
    }
    return out
  }
  let text: string
  try {
    text = JSON.stringify(walk(value, 0)) ?? String(value)
  } catch {
    return '[unserializable]'
  }
  return text.length > max ? `${text.slice(0, max)}…` : text
}
