/**
 * Очередь между запусками.
 *
 * Раньше очередь жила только в памяти рендерера: закрыл приложение — и
 * «Ничего не играет». Теперь состав очереди и текущий индекс сохраняются в
 * %APPDATA%/Undertow/queue.json, а на старте восстанавливаются в паузе: звук
 * не включается сам, но очередь уже на месте. Позиция внутри трека не
 * запоминается — после запуска любой трек начинается с начала.
 *
 * Файл небольшой (до 500 треков), пишется атомарно через jsonStore и с
 * задержкой. Очищенная очередь тоже сохраняется (пустым списком), иначе после
 * перезапуска «воскресала» бы из старого файла. Старше двух недель очередь
 * не восстанавливаем: за это время она уже неактуальна.
 */
import { app } from 'electron'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Track } from './providers/types'
import { enqueue, readJson, writeJson } from './jsonStore'
import { log } from './log'

const FILE_VERSION = 1 as const
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const MAX_TRACKS = 500

export interface SavedQueue {
  tracks: Track[]
  index: number
  shuffled: boolean
  savedAt: number
}

/** Формат `queue.json`; экспортируется, чтобы тесты собирали его без Electron. */
export interface QueueFile {
  v: number
  at: number
  index: number
  shuffled: boolean
  tracks: Track[]
}

let state: QueueFile | null = null
let loaded = false
let saveTimer: ReturnType<typeof setTimeout> | null = null

function filePath(): string {
  return join(app.getPath('userData'), 'queue.json')
}

function cleanArtists(list: unknown): { id?: string; name: string }[] | undefined {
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

/** Оставляем только то, что нужно плееру и списку; мусор из файла отсекаем. */
function cleanTrack(t: Track): Track | null {
  if (!t || typeof t !== 'object') return null
  const id = typeof t.id === 'string' ? t.id : ''
  const title = typeof t.title === 'string' ? t.title.slice(0, 300) : ''
  if (!id || !title) return null
  return {
    id,
    provider: t.provider === 'yandex' ? 'yandex' : 'youtube',
    title,
    artist: String(t.artist ?? '').slice(0, 300),
    artistId: t.artistId ? String(t.artistId) : undefined,
    artists: cleanArtists(t.artists),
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
 * Разбирает содержимое `queue.json` без Electron: `null` — это не очередь
 * (битый JSON, чужая версия) или она устарела. Пустой список треков —
 * валидное состояние (очищенная очередь), а не повод откатиться к `.bak`.
 */
export function parseQueueFile(input: unknown, now = Date.now()): QueueFile | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const json = input as Partial<QueueFile>
  if (json.v !== FILE_VERSION || !Array.isArray(json.tracks)) return null
  const at = Number(json.at)
  if (!Number.isFinite(at) || at <= 0 || now - at > MAX_AGE_MS) return null
  const tracks = json.tracks
    .map((t) => cleanTrack(t as Track))
    .filter((t): t is Track => t !== null)
    .slice(0, MAX_TRACKS)
  return {
    v: FILE_VERSION,
    at,
    index: tracks.length ? Math.max(0, Math.min(Math.floor(Number(json.index) || 0), tracks.length - 1)) : 0,
    shuffled: Boolean(json.shuffled),
    tracks
  }
}

/** Читает очередь по конкретному пути (без Electron — для тестов). */
export function loadQueueFile(file: string): QueueFile | null {
  const result = readJson<unknown>(file, {
    fallback: { v: FILE_VERSION, at: 0, index: 0, shuffled: false, tracks: [] },
    validate: (value) => parseQueueFile(value) !== null
  })
  if (result.missing) return null
  return parseQueueFile(result.value)
}

/** Пишет очередь по конкретному пути (без Electron — для тестов). */
export function saveQueueFile(file: string, data: QueueFile): Promise<void> {
  return writeJson(file, data)
}

function read(): QueueFile | null {
  if (loaded) return state
  loaded = true
  state = loadQueueFile(filePath())
  return state
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    flush()
  }, 500)
}

export function flush(): void {
  const data = state
  if (!data) return
  // jsonStore сам сериализует записи по файлу: клики по следующему треку
  // не могут обогнать предыдущую запись и записать устаревший индекс.
  // Снимок на момент вызова: сериализация в очереди не должна читать уже
  // изменённый state.
  void writeJson(filePath(), structuredClone(data)).catch((e: unknown) =>
    log('queueStore: не удалось сохранить очередь', e instanceof Error ? e.message : String(e))
  )
}

/** Полная замена сохранённой очереди (при изменении состава). */
export function save(input: { tracks: Track[]; index: number; shuffled: boolean }): void {
  const tracks = Array.isArray(input?.tracks)
    ? input.tracks
        .map((t) => cleanTrack(t))
        .filter((t): t is Track => t !== null)
        .slice(0, MAX_TRACKS)
    : []
  // Пустая очередь — тоже состояние: сохраняем её явно, чтобы очистка
  // пережила перезапуск (раньше `save([])` просто ничего не делал).
  state = {
    v: FILE_VERSION,
    at: Date.now(),
    index: tracks.length ? Math.max(0, Math.min(Math.floor(Number(input.index) || 0), tracks.length - 1)) : 0,
    shuffled: Boolean(input.shuffled),
    tracks
  }
  loaded = true
  scheduleSave()
}

export function load(): SavedQueue | null {
  const data = read()
  if (!data || !data.tracks.length) return null
  return { tracks: data.tracks, index: data.index, shuffled: data.shuffled, savedAt: data.at }
}

/**
 * Очистить очередь. Удаление файла выполняется **в той же очереди записей**:
 * иначе уже поставленная `writeJson(state)` могла отработать после `rmSync` и
 * «воскресить» очередь на диске. После очистки `state` — null, поэтому
 * последующие flush ничего не пишут.
 */
export function clear(): void {
  state = null
  loaded = true
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  void enqueue(filePath(), () => {
    rmSync(filePath(), { force: true })
    rmSync(`${filePath()}.bak`, { force: true })
  }).catch((e: unknown) =>
    log('queueStore: не удалось очистить очередь', e instanceof Error ? e.message : String(e))
  )
}
