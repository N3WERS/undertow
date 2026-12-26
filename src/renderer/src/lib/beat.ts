/**
 * Кэш бит-сеток для будущего DJ-режима (идея 12).
 *
 * Аудио в Undertow идёт через локальный прокси `127.0.0.1` (CORS разрешён,
 * `Origin: null`), поэтому renderer может скачать файл целиком обычным
 * `fetch(stream.url)` и декодировать его через `OfflineAudioContext`.
 * Локальные `file://`-треки не трогаем: их буфер и так есть у движка, а fetch
 * файловой схемы в renderer запрещён.
 *
 * Кэш двухуровневый:
 *  - память — мгновенный ответ `cachedBeatGrid` при переключении трека;
 *  - localStorage (`undertow.beatGrid`) — переживает перезапуск, TTL 60 дней,
 *    не больше 300 записей (старые вытесняются).
 *
 * Всё, что может упасть (сеть, декодер, переполненное хранилище), возвращает
 * null: DJ-режим должен деградировать тихо, а не ломать воспроизведение.
 */
import type { BeatGrid } from './bpm'
import { analyzeBuffer } from './bpm'

/** Ключ localStorage. */
const STORAGE_KEY = 'undertow.beatGrid'
/** Сетка живёт 60 дней: темп трека не меняется, но кэш не должен пухнуть вечно. */
const TTL_MS = 60 * 24 * 60 * 60 * 1000
/** Максимум записей в localStorage. */
const MAX_ENTRIES = 300
/** Больше 40 МБ не качаем: анализ 45 секунд от этого не выиграет. */
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024
/** Отмена «зависшей» загрузки. */
const TIMEOUT_MS = 20_000
/** Не больше двух одновременных загрузок: остальные ждут в очереди. */
const MAX_PARALLEL = 2

interface CacheEntry {
  grid: BeatGrid
  /** Когда посчитали (ms epoch) — для TTL и вытеснения старых. */
  at: number
}

/** Успешные сетки: trackId → сетка и время сохранения. */
const memory = new Map<string, CacheEntry>()
/** Треки, для которых анализ уже провалился: повторно не качаем до перезапуска. */
const failed = new Set<string>()
/** Идущие загрузки: одинаковый trackId не качается дважды. */
const pending = new Map<string, Promise<BeatGrid | null>>()

/** localStorage читается лениво и один раз — при первом обращении к кэшу. */
let loaded = false
/** Очередь к «слотам» загрузки. */
const waiting: (() => void)[] = []
let activeDownloads = 0

function normalizeId(trackId: string): string {
  return typeof trackId === 'string' ? trackId.trim() : ''
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    /* приватный режим: доступ к localStorage может бросать */
    return null
  }
}

/** Проверка и нормализация записи из localStorage: битое выкидываем. */
function parseEntry(value: unknown): CacheEntry | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<CacheEntry> & Partial<BeatGrid>
  const bpm = Number(raw.bpm)
  const offset = Number(raw.offset)
  const confidence = Number(raw.confidence)
  const at = Number(raw.at)
  if (!Number.isFinite(bpm) || bpm < 60 || bpm > 200) return null
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null
  if (!Number.isFinite(offset) || offset < 0) return null
  if (!Number.isFinite(at) || at <= 0) return null

  const beat = 60 / bpm
  const grid: BeatGrid = {
    bpm,
    beat,
    offset: offset % beat,
    confidence
  }
  return { grid, at }
}

/** Выкинуть самые старые записи, если превысили лимит. */
function pruneEntries(): void {
  while (memory.size > MAX_ENTRIES) {
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of memory) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at
        oldestKey = key
      }
    }
    if (oldestKey === null) return
    memory.delete(oldestKey)
  }
}

function loadStore(): void {
  if (loaded) return
  loaded = true
  try {
    const store = storage()
    if (!store) return
    const raw = store.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const now = Date.now()
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = parseEntry(value)
      if (!entry) continue
      if (now - entry.at >= TTL_MS) continue
      memory.set(key, entry)
    }
    pruneEntries()
  } catch {
    /* битый JSON или недоступное хранилище — стартуем с пустого кэша */
  }
}

/** Перезаписать localStorage текущим состоянием памяти (без throw). */
function persist(): void {
  try {
    const store = storage()
    if (!store) return
    // Object.create(null): ключ трека не должен уметь испортить прототип.
    const entries: Record<string, CacheEntry> = Object.create(null) as Record<string, CacheEntry>
    for (const [key, entry] of memory) entries[key] = entry
    store.setItem(STORAGE_KEY, JSON.stringify(entries))
  } catch {
    /* переполненное хранилище/приватный режим: кэш останется только в памяти */
  }
}

function remember(trackId: string, grid: BeatGrid): void {
  memory.set(trackId, { grid, at: Date.now() })
  pruneEntries()
  persist()
}

/** Синхронно из памяти/локального кэша — для перехода без ожидания. */
export function cachedBeatGrid(trackId: string): BeatGrid | null {
  const key = normalizeId(trackId)
  if (!key) return null
  loadStore()
  const entry = memory.get(key)
  return entry ? entry.grid : null
}

/** Слот параллелизма: максимум MAX_PARALLEL одновременно работающих задач. */
function schedule<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = (): void => {
      activeDownloads++
      task()
        .then(resolve, reject)
        .finally(() => {
          activeDownloads--
          const next = waiting.shift()
          if (next) next()
        })
    }
    if (activeDownloads < MAX_PARALLEL) start()
    else waiting.push(start)
  })
}

/** Скачать файл целиком с таймаутом и лимитом размера. */
async function download(url: string): Promise<ArrayBuffer | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) return null

    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
      controller.abort()
      return null
    }

    const buffer = await response.arrayBuffer()
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_DOWNLOAD_BYTES) return null
    return buffer
  } catch {
    return null
  } finally {
    // Таймер должен покрывать и чтение тела: иначе зависший поток
    // навсегда занимает слот MAX_PARALLEL и не даёт посчитать сетку.
    clearTimeout(timer)
  }
}

/** Декодировать файл в AudioBuffer через одноразовый OfflineAudioContext. */
async function decode(buffer: ArrayBuffer): Promise<AudioBuffer | null> {
  try {
    const context = new OfflineAudioContext(1, 1, 44100)
    return await context.decodeAudioData(buffer)
  } catch {
    return null
  }
}

async function loadAndAnalyze(url: string): Promise<BeatGrid | null> {
  const bytes = await download(url)
  if (!bytes) return null
  const buffer = await decode(bytes)
  if (!buffer) return null
  return analyzeBuffer(buffer)
}

/**
 * Скачать аудио по url, декодировать, посчитать BPM; кэш в памяти + localStorage.
 * Никогда не бросает: на любой ошибке возвращает null (и запоминает её на сессию).
 */
export async function ensureBeatGrid(trackId: string, url: string): Promise<BeatGrid | null> {
  const key = normalizeId(trackId)
  const source = typeof url === 'string' ? url.trim() : ''
  if (!key || !source) return null
  // Локальные файлы fetch'ем не качаем — их анализ не нужен/недоступен.
  if (source.startsWith('file:')) return null
  // В node/jsdom тестах Web Audio и fetch могут отсутствовать.
  if (typeof fetch !== 'function' || typeof OfflineAudioContext !== 'function') return null

  const cached = cachedBeatGrid(key)
  if (cached) return cached
  if (failed.has(key)) return null

  const running = pending.get(key)
  if (running) return running

  const task = schedule(async (): Promise<BeatGrid | null> => {
    try {
      const grid = await loadAndAnalyze(source)
      if (grid) remember(key, grid)
      else failed.add(key)
      return grid
    } catch {
      failed.add(key)
      return null
    }
  })

  pending.set(key, task)
  try {
    return await task
  } finally {
    pending.delete(key)
  }
}

/** Только для тестов: полностью сбрасывает память, ошибки и localStorage-кэш. */
export function clearBeatCacheForTests(): void {
  memory.clear()
  failed.clear()
  pending.clear()
  loaded = false
  try {
    const store = storage()
    if (store) store.removeItem(STORAGE_KEY)
  } catch {
    /* хранилище недоступно — и так чисто */
  }
}
