/**
 * Очередь загрузок поверх offline.save().
 *
 * Офлайн-файлы и индекс остаются в offline.ts, а здесь — состояние очереди,
 * параллельность, пауза и повтор. Загрузки переживают перезапуск: при старте
 * недокачанные элементы снова встают в очередь.
 */
import { app } from 'electron'
import path from 'node:path'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import { log } from './log'
import * as offline from './offline'
import * as providers from './providers'
import type { ResolvedStream, Track } from './providers/types'
import type { OfflineEntry } from './offline'

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error' | 'canceled'

export interface DownloadItem {
  id: string
  track: Track
  status: DownloadStatus
  received: number
  total: number
  percent: number | null
  bytes?: number
  error?: string
  addedAt: number
  finishedAt?: number
}

export interface DownloadsSnapshot {
  added?: number
  items: DownloadItem[]
  paused: boolean
  active: number
  queued: number
  errors: number
}

const CONCURRENCY = 2
const INDEX_VERSION = 1
/** Сколько завершённых записей храним в индексе: дальше вытесняем самые старые. */
const HISTORY_LIMIT = 200
/** Дебаунс записи при смене статуса (пачка изменений — одна запись). */
const PERSIST_STATUS_DELAY = 250
/** Прогресс пишется реже статуса: он меняется сотнями раз за загрузку. */
const PERSIST_PROGRESS_DELAY = 2500
let loaded = false
let items: DownloadItem[] = []
let paused = false
const running = new Set<string>()
/** Активные AbortController по id — для отмены идущего скачивания (4.11). */
const cancels = new Map<string, AbortController>()

/** Просит идущее скачивание остановиться: процесс yt-dlp/curl убивается. */
export function cancelRunning(id: string): boolean {
  const ctrl = cancels.get(id)
  if (!ctrl) return false
  ctrl.abort()
  return true
}
const listeners = new Set<(snapshot: DownloadsSnapshot) => void>()
let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistMode: 'status' | 'progress' | null = null

function indexFile(): string {
  return path.join(app.getPath('userData'), 'downloads.json')
}

function snapshot(): DownloadsSnapshot {
  const sorted = [...items].sort((a, b) => {
    const rank = (item: DownloadItem) =>
      item.status === 'downloading' ? 0 : item.status === 'queued' ? 1 : item.status === 'error' ? 2 : 3
    return rank(a) - rank(b) || a.addedAt - b.addedAt
  })
  return {
    items: sorted,
    paused,
    active: items.filter((item) => item.status === 'downloading').length,
    queued: items.filter((item) => item.status === 'queued').length,
    errors: items.filter((item) => item.status === 'error').length
  }
}

/**
 * Оставляет не больше `limit` завершённых записей: история загрузок не должна
 * расти вечно. Активные (queued/downloading) не вытесняются никогда.
 */
export function pruneHistory(list: DownloadItem[], limit = HISTORY_LIMIT): DownloadItem[] {
  const finished = list.filter(
    (item) => item.status === 'done' || item.status === 'error' || item.status === 'canceled'
  )
  if (finished.length <= limit) return list
  const removable = [...finished]
    .sort((a, b) => (a.finishedAt ?? a.addedAt) - (b.finishedAt ?? b.addedAt))
    .slice(0, finished.length - limit)
  const drop = new Set(removable)
  return list.filter((item) => !drop.has(item))
}

/**
 * Рассылает снимок слушателям и планирует запись индекса.
 * `status` — смена статуса (пишем почти сразу), `progress` — прогресс
 * (плановая запись раз в 2.5 с, чтобы не сериализовать массив сотни раз).
 */
function emit(mode: 'status' | 'progress' = 'status'): void {
  items = pruneHistory(items)
  const state = snapshot()
  for (const listener of listeners) listener(state)
  if (persistTimer) {
    // Уже запланированная запись не хуже: статус важнее, поэтому ускоряем.
    if (mode !== 'status' || persistMode === 'status') return
    clearTimeout(persistTimer)
    persistTimer = null
  }
  persistMode = mode
  persistTimer = setTimeout(() => {
    persistTimer = null
    persistMode = null
    void persist()
  }, mode === 'status' ? PERSIST_STATUS_DELAY : PERSIST_PROGRESS_DELAY)
}

/** Снимок на момент записи: jsonStore сам сериализует записи по файлу. */
function persist(): Promise<void> {
  items = pruneHistory(items)
  return writeJson(indexFile(), { v: INDEX_VERSION, paused, items: structuredClone(items) })
}

/**
 * Немедленная запись индекса (вызывается на выходе приложения). Отменяет
 * дебаунс, чтобы последние статусы не потерялись.
 */
export async function flush(): Promise<void> {
  if (!loaded) return
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  persistMode = null
  try {
    await persist()
  } catch (e) {
    log('downloads: не удалось сохранить индекс', e instanceof Error ? e.message : String(e))
  }
}


export function onChange(listener: (snapshot: DownloadsSnapshot) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export async function init(): Promise<void> {
  if (loaded) return
  loaded = true
  const result = readJson<{ v?: number; paused?: boolean; items?: DownloadItem[] }>(indexFile(), {
    fallback: { v: INDEX_VERSION, paused: false, items: [] },
    validate: (value) => {
      const json = value as { items?: unknown } | null
      return Boolean(json && typeof json === 'object' && (!json.items || Array.isArray(json.items)))
    }
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(indexFile(), result.corruptRaw)
  const json = result.value
  paused = Boolean(json.paused)
  const unique = new Map<string, DownloadItem>()
  for (const item of Array.isArray(json.items) ? json.items : []) {
    if (!item?.track?.id || item.id !== item.track.id) continue
    const previous = unique.get(item.id)
    if (!previous || item.status === 'downloading' || item.status === 'queued') unique.set(item.id, item)
  }
  items = pruneHistory(
    [...unique.values()]
      .map((item) => ({
        ...item,
        status:
          item.status === 'downloading'
            ? 'queued'
            : item.status === 'done' && (item.bytes ?? 0) > 0
              ? 'done'
              : item.status
      }))
  )
  pump()
}

export async function list(): Promise<DownloadsSnapshot> {
  await init()
  return snapshot()
}

/** Добавляет треки в очередь; уже сохранённые и дубли пропускает. */
export async function enqueue(tracks: Track[]): Promise<DownloadsSnapshot> {
  await init()
  const candidates = new Map<string, Track>()
  for (const track of tracks) {
    if (track?.id && track.playable && !track.id.startsWith('local:')) candidates.set(track.id, track)
  }
  await Promise.all([...candidates.keys()].map(async id => {
    if (await offline.entryFor(id)) candidates.delete(id)
  }))
  // После ожидания сверяем очередь заново. До конца вставки больше нет await.
  for (const item of items) {
    if (item.status === 'queued' || item.status === 'downloading') candidates.delete(item.id)
  }
  for (const id of running) candidates.delete(id)
  const added = candidates.size
  if (added) items = items.filter(item => !candidates.has(item.id))
  for (const track of candidates.values()) {
    items.push({
      id: track.id,
      track: JSON.parse(JSON.stringify(track)) as Track,
      status: 'queued',
      received: 0,
      total: 0,
      percent: null,
      addedAt: Date.now()
    })
  }
  emit()
  pump()
  return { ...snapshot(), added }
}

export async function pause(): Promise<DownloadsSnapshot> {
  await init()
  paused = true
  emit()
  return snapshot()
}

export async function resume(): Promise<DownloadsSnapshot> {
  await init()
  paused = false
  emit()
  pump()
  return snapshot()
}

export async function retry(id: string): Promise<DownloadsSnapshot> {
  await init()
  const item = items.find((entry) => entry.id === id)
  if (item && !running.has(id) && (item.status === 'error' || item.status === 'canceled')) {
    item.status = 'queued'
    item.received = 0
    item.total = 0
    item.percent = null
    delete item.error
    delete item.finishedAt
    emit()
    pump()
  }
  return snapshot()
}

export async function remove(id: string): Promise<DownloadsSnapshot> {
  await init()
  const item = items.find((entry) => entry.id === id)
  if (item?.status === 'downloading') {
    item.status = 'canceled'
    delete item.error
    // 4.11: отмена должна реально останавливать процесс, а не просто
    // помечать элемент — иначе yt-dlp/curl продолжал качать в никуда.
    cancelRunning(id)
    emit()
    return snapshot()
  }
  items = items.filter((entry) => entry.id !== id)
  emit()
  return snapshot()
}

export async function clearFinished(): Promise<DownloadsSnapshot> {
  await init()
  items = items.filter((item) => item.status === 'downloading' || item.status === 'queued')
  emit()
  return snapshot()
}

function pump(): void {
  if (paused) return
  while (running.size < CONCURRENCY) {
    const next = items.find((item) => item.status === 'queued' && !running.has(item.id))
    if (!next) return
    next.status = 'downloading'
    next.received = 0
    next.total = 0
    next.percent = null
    delete next.error
    running.add(next.id)
    emit()
    void run(next)
  }
}

async function run(item: DownloadItem): Promise<void> {
  const ctrl = new AbortController()
  cancels.set(item.id, ctrl)
  try {
    const existing = await offline.entryFor(item.id)
    if (existing) {
      finish(item, existing.bytes)
      return
    }
    // 4.11: 403/410 от подписанной ссылки — не ошибка, а протухшая подпись.
    // Один честный пере-резолв и повторное скачивание.
    let stream = await providers.resolveStream(item.track.id, false, item.track, 1)
    if (stream.source === 'local') {
      const local = await offline.entryFor(item.id)
      if (local) {
        finish(item, local.bytes)
        return
      }
    }
    const download = async (target: ResolvedStream): Promise<OfflineEntry> =>
      offline.save(
        item.track,
        target,
        (progress) => {
          const current = items.find((entryItem) => entryItem.id === item.id)
          if (!current || current.status !== 'downloading') return
          current.received = progress.received
          current.total = progress.total
          current.percent = progress.percent
          current.error = progress.error
          // прогресс — не повод сериализовать индекс на каждое событие
          emit('progress')
        },
        ctrl.signal
      )
    let entry: OfflineEntry
    try {
      entry = await download(stream)
    } catch (error) {
      if (!isStaleStreamError(error) || ctrl.signal.aborted) throw error
      const current = items.find((entryItem) => entryItem.id === item.id)
      if (current) {
        current.received = 0
        current.percent = null
        delete current.error
        emit()
      }
      stream = await providers.resolveStream(item.track.id, true, item.track, 1)
      entry = await download(stream)
    }
    finish(item, entry.bytes)
  } catch (error) {
    const current = items.find((entry) => entry.id === item.id)
    if (current) {
      if (current.status === 'canceled' || ctrl.signal.aborted) {
        // отмена во время загрузки: файл не попал в индекс, элемент убираем
        items = items.filter((entry) => entry.id !== item.id)
      } else {
        current.status = 'error'
        current.error = error instanceof Error ? error.message : String(error)
      }
      emit()
    }
  } finally {
    cancels.delete(item.id)
    running.delete(item.id)
    pump()
  }
}

/** 403/410/404 — подпись ссылки протухла; лечится пере-резолвом (4.5/4.11). */
function isStaleStreamError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /\b(403|410|404)\b/.test(text) || /протух|stale|expired/i.test(text)
}

function finish(item: DownloadItem, bytes: number): void {
  const current = items.find((entry) => entry.id === item.id)
  if (!current) return
  if (current.status === 'canceled') {
    items = items.filter((entry) => entry.id !== item.id)
    emit()
    return
  }
  current.status = 'done'
  current.bytes = bytes
  current.percent = 100
  current.finishedAt = Date.now()
  delete current.error
  emit()
}
