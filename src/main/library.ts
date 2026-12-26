/**
 * Локальная библиотека: лайки и история прослушивания.
 *
 * Простой JSON-файл в %APPDATA%/Undertow/library.json: для личного клиента
 * на тысячи записей этого достаточно, а нативной сборки (better-sqlite3)
 * не требуется — нечему ломаться при обновлении Electron.
 *
 * Запись атомарная (tmp + fsync + `.bak`, см. jsonStore) и с задержкой, чтобы
 * пачка лайков не дёргала диск на каждый клик. Главное правило: битый файл
 * НЕ считается «пустой библиотекой» — данные спасаются в `.corrupt`, а файл
 * не перезаписывается, пока пользователь что-то не поменяет сам.
 */
import { app } from 'electron'
import { join } from 'node:path'
import type { Track } from './providers/types'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import { log } from './log'

export interface LikedEntry {
  track: Track
  likedAt: number
}

export interface HistoryEntry {
  track: Track
  playedAt: number
}

export interface LibraryFile {
  version: 1
  likes: LikedEntry[]
  history: HistoryEntry[]
}

export interface LibrarySnapshot {
  likes: Track[]
  history: Track[]
  /** id трека → когда играл последний раз (мс). Нужно подборкам на главной. */
  playedAt: Record<string, number>
  /** id трека → когда его лайкнули (мс). Нужно якорям «Течения». */
  likedAt: Record<string, number>
  stats: { likes: number; history: number; updatedAt: number | null }
}

const MAX_HISTORY = 2000
const FILE_VERSION = 1 as const

let cache: LibraryFile | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let updatedAt: number | null = null
/** Состояние испорчено и ещё не подтверждено живой правкой: файл не трогаем. */
let blocked = false

function filePath(): string {
  return join(app.getPath('userData'), 'library.json')
}

function empty(): LibraryFile {
  return { version: FILE_VERSION, likes: [], history: [] }
}

function sanitizeArtists(list: unknown): { id?: string; name: string }[] | undefined {
  if (!Array.isArray(list)) return undefined
  const out = list
    .map((a) => {
      const raw = a as { id?: unknown; name?: unknown } | null
      if (!raw || typeof raw !== 'object') return null
      const name = typeof raw.name === 'string' ? raw.name.slice(0, 200) : ''
      if (!name) return null
      const entry: { id?: string; name: string } = { name }
      if (raw.id) entry.id = String(raw.id)
      return entry
    })
    .filter((a): a is { id?: string; name: string } => a !== null)
    .slice(0, 12)
  return out.length ? out : undefined
}

export function sanitizeTrack(t: Track): Track {
  return {
    id: String(t.id),
    provider: t.id?.startsWith('sc:') || t.provider === 'soundcloud' ? 'soundcloud'
      : t.provider === 'yandex' ? 'yandex' : 'youtube',
    title: String(t.title ?? '').slice(0, 300),
    artist: String(t.artist ?? '').slice(0, 300),
    artistId: t.artistId ? String(t.artistId) : undefined,
    artists: sanitizeArtists(t.artists),
    album: t.album ? String(t.album).slice(0, 300) : undefined,
    year: t.year ? String(t.year).slice(0, 4) : undefined,
    albumId: t.albumId ? String(t.albumId) : undefined,
    durationSec: typeof t.durationSec === 'number' && Number.isFinite(t.durationSec) ? t.durationSec : null,
    coverUrl: typeof t.coverUrl === 'string' ? t.coverUrl : undefined,
    kind: t.kind ?? 'song',
    subtitle: t.subtitle ? String(t.subtitle).slice(0, 300) : undefined,
    playable: t.playable !== false
  }
}

/**
 * Разбирает содержимое `library.json` без Electron и файловой системы.
 * `null` — JSON не разобрался или это не объект библиотеки.
 */
export function parseLibraryFile(text: string): LibraryFile | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const data = parsed as Partial<LibraryFile>
  if (!Array.isArray(data.likes) && !Array.isArray(data.history)) return null
  return {
    version: FILE_VERSION,
    likes: Array.isArray(data.likes) ? (data.likes as LikedEntry[]).filter((e) => typeof e?.track?.id === 'string' && e.track.id.trim()) : [],
    history: Array.isArray(data.history) ? (data.history as HistoryEntry[]).filter((e) => typeof e?.track?.id === 'string' && e.track.id.trim()) : []
  }
}

export interface LibraryState {
  data: LibraryFile
  /** Файл испорчен и не восстановился: писать поверх нельзя, пока нет живой правки. */
  blocked: boolean
}

/**
 * Читает библиотеку по конкретному пути. Без Electron и без кэша — чтобы это
 * можно было проверить тестами и не потерять данные при битом файле.
 */
export function loadLibrary(file: string): LibraryState {
  const validEntry = (entry: LikedEntry | HistoryEntry) =>
    typeof entry?.track?.id === 'string' && Boolean(entry.track.id.trim())
  const result = readJson<LibraryFile>(file, {
    fallback: empty(),
    validate: (value) => {
      const v = value as Partial<LibraryFile> | null
      return Boolean(v && Array.isArray(v.likes) && Array.isArray(v.history) &&
        v.likes.every(validEntry) && v.history.every(validEntry))
    },
    // При отсутствии исправной копии сохраняем уцелевшие записи.
    onCorrupt: (_error, raw) => parseLibraryFile(raw) ?? empty()
  })
  for (const entries of [result.value.likes, result.value.history]) {
    for (const entry of entries) {
      if (typeof entry.track.id === 'string' && entry.track.id.startsWith('sc:')) entry.track.provider = 'soundcloud'
    }
  }
  if (result.corruptRaw) quarantineCorrupt(file, result.corruptRaw)
  // файл восстановлен из `.bak` — сохранять можно, иначе первая же правка потеряется
  return { data: result.value, blocked: result.corrupt }
}

/**
 * Пишет библиотеку, если состояние не заблокировано испорченным файлом.
 * `false` — запись пропущена: подменять живой файл пустым кэшем нельзя.
 * Ошибка записи (EPERM/EBUSY после ретраев) доходит до `flush` через
 * отклонённый промис и попадает в лог — молча терять лайки нельзя.
 */
export function saveLibrary(file: string, state: LibraryState): boolean {
  if (state.blocked) return false
  void writeJson(file, state.data).catch((e: unknown) =>
    log('library: не удалось сохранить', e instanceof Error ? e.message : String(e))
  )
  return true
}

function load(): LibraryFile {
  if (cache) return cache
  const result = loadLibrary(filePath())
  blocked = result.blocked
  cache = result.data
  return cache
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    flush()
  }, 250)
}

/**
 * Сохранение на диск: атомарно, через jsonStore (tmp + fsync + `.bak`).
 * Снимок фиксируется на момент вызова, а `updatedAt` выставляется только после
 * успешной записи — раньше он обновлялся до неё, и UI видел «сохранено» при
 * реальной ошибке файловой системы.
 */
export function flush(): void {
  if (!cache) return
  const data = load()
  if (blocked) return
  const snapshot = structuredClone(data)
  void writeJson(filePath(), snapshot).then(
    () => {
      updatedAt = Date.now()
    },
    (e: unknown) => {
      log('library: не удалось сохранить', e instanceof Error ? e.message : String(e))
    }
  )
}

/* --------------------------------- лайки --------------------------------- */

export function likedIds(): string[] {
  return load().likes.map((e) => e.track.id)
}

export function isLiked(trackId: string): boolean {
  return load().likes.some((e) => e.track.id === trackId)
}

/** Ставит или снимает лайк. Возвращает новое состояние. */
export function setLike(track: Track, liked: boolean): boolean {
  const data = load()
  const exists = data.likes.some((e) => e.track.id === track.id)
  if (liked && !exists) {
    data.likes.unshift({ track: sanitizeTrack(track), likedAt: Date.now() })
    blocked = false
  } else if (!liked && exists) {
    data.likes = data.likes.filter((e) => e.track.id !== track.id)
    blocked = false
  }
  scheduleSave()
  return liked
}

/** Массовое добавление (импорт из Яндекса). Возвращает число реально новых. */
export function mergeLikes(entries: { track: Track; likedAt?: number }[]): number {
  const data = load()
  const known = new Set(data.likes.map((e) => e.track.id))
  let added = 0
  for (const e of entries) {
    if (!e?.track?.id || known.has(e.track.id)) continue
    known.add(e.track.id)
    data.likes.push({ track: sanitizeTrack(e.track), likedAt: e.likedAt ?? Date.now() })
    added += 1
  }
  if (added) {
    blocked = false
    // свежие лайки сверху: сортируем по времени проставления
    data.likes.sort((a, b) => b.likedAt - a.likedAt)
    scheduleSave()
    flush()
  }
  return added
}

export function clearLikes(): void {
  const data = load()
  data.likes = []
  blocked = false
  scheduleSave()
  flush()
}

/* -------------------------------- история -------------------------------- */

export function addHistory(track: Track): void {
  const data = load()
  const clean = sanitizeTrack(track)
  data.history = data.history.filter((e) => e.track.id !== clean.id)
  data.history.unshift({ track: clean, playedAt: Date.now() })
  if (data.history.length > MAX_HISTORY) data.history.length = MAX_HISTORY
  blocked = false
  scheduleSave()
}

export function historyEntries(): HistoryEntry[] {
  return load().history.map((e) => ({ track: e.track, playedAt: e.playedAt }))
}

export function clearHistory(): void {
  const data = load()
  data.history = []
  blocked = false
  scheduleSave()
  flush()
}

/* ------------------------------- снимок ---------------------------------- */

export interface TrackPatch {
  durationSec?: number | null
  artistId?: string
  artists?: { id?: string; name: string }[]
  album?: string
  year?: string
  albumId?: string
  coverUrl?: string
}

/**
 * Дозаполняет метаданные уже сохранённых треков: старые записи лежали без
 * списка исполнителей, поэтому в них не работали ссылки на артистов.
 * Возвращает число реально изменённых треков.
 */
export function patchTracks(patches: Map<string, TrackPatch>): number {
  if (!patches.size) return 0
  const data = load()
  let changed = 0
  const apply = (t: Track): Track => {
    const patch = patches.get(t.id)
    if (!patch) return t
    const next = sanitizeTrack({ ...t, ...patch })
    if (JSON.stringify(next) !== JSON.stringify(t)) changed++
    return next
  }
  data.likes = data.likes.map((e) => ({ ...e, track: apply(e.track) }))
  data.history = data.history.map((e) => ({ ...e, track: apply(e.track) }))
  if (changed) {
    blocked = false
    updatedAt = Date.now()
    scheduleSave()
  }
  return changed
}

export function snapshot(): LibrarySnapshot {
  const data = load()
  return {
    likes: data.likes.map((e) => e.track),
    history: data.history.map((e) => e.track),
    playedAt: Object.fromEntries(data.history.map((e) => [e.track.id, e.playedAt])),
    likedAt: Object.fromEntries(data.likes.map((e) => [e.track.id, e.likedAt])),
    stats: { likes: data.likes.length, history: data.history.length, updatedAt }
  }
}
