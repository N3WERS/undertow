/**
 * Перенос лайков из импортированной библиотеки Яндекса в YouTube.
 *
 * Яндекс-API здесь не используется: берём треки, которые уже лежат в
 * library.json, ищем их на YouTube Music и добавляем найденную YouTube-копию
 * в лайки. Положительные и отрицательные результаты кэшируются, чтобы
 * повторный импорт не искал одно и то же заново.
 */
import { app } from 'electron'
import path from 'node:path'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import { log } from './log'
import { cleanTitle, firstArtist, isMatch, type MatchOptions } from '../shared/match'
import type { Track } from './providers/types'
import * as youtube from './providers/youtube'
import { mergeLikes, snapshot } from './library'

/**
 * S13: флаг отмены импорта. Пользователь запускает перенос тысяч лайков —
 * это долго; даём возможность остановить, не дожидаясь конца очереди.
 */
let importCancelled = false

/** Останавливает текущий импорт: новые треки в очередь больше не берутся. */
export function cancelYoutubeImport(): void {
  importCancelled = true
}

export interface YoutubeImportResult {
  imported: number
  searched: number
  skipped: number
  remaining: number
  total: number
  /** отмена была запрошена до завершения */
  cancelled?: boolean
}

interface CachedHit {
  track: Track
  at: number
}

interface CachedMiss {
  miss: true
  at: number
  v?: number
}

type CacheFile = Record<string, CachedHit | CachedMiss>

const CACHE_TTL = 30 * 24 * 60 * 60_000
const MISS_VERSION = 2
const BAD_VERSION =
  /(remix|slowed|sped\s*up|nightcore|8d|reverb|cover|karaoke|instrumental|mashup|bootleg|live|ремикс|кавер|караоке|замедлен|ускорен|реверб)/i

let cache: CacheFile | null = null

function cachePath(): string {
  return path.join(app.getPath('userData'), 'yt-import-map.json')
}

function loadCache(): CacheFile {
  if (cache) return cache
  const result = readJson<Partial<CacheFile>>(cachePath(), {
    fallback: {},
    validate: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(cachePath(), result.corruptRaw)
  cache = {}
  if (result.value && typeof result.value === 'object') {
    for (const [id, entry] of Object.entries(result.value)) {
      if (entry && typeof entry === 'object' && typeof entry.at === 'number') cache[id] = entry
    }
  }
  return cache
}

function saveCache(): void {
  if (!cache) return
  // jsonStore: очередь записей по файлу, уникальный tmp, fsync и `.bak`
  void writeJson(cachePath(), cache)
}

/**
 * Ворота для переноса лайков. Длительность у Яндекса и YouTube обычно совпадает,
 * но у официальных клипов бывают вставки — допуск чуть шире, чем у матчинга
 * для прослушивания. Неизвестная длительность требует более точного названия.
 */
const MATCH_OPTIONS: MatchOptions = {
  strict: 0.75,
  unknownDuration: 0.9,
  toleranceSec: 20,
  textFloor: 0.6
}

function matchScore(source: Track, candidate: Track): number {
  if (!candidate.playable || candidate.provider !== 'youtube') return -1
  const { ok, score } = isMatch(
    { title: cleanTitle(source.title), artist: firstArtist(source.artist), durationSec: source.durationSec },
    { title: cleanTitle(candidate.title), artist: firstArtist(candidate.artist), durationSec: candidate.durationSec },
    MATCH_OPTIONS
  )
  return ok ? score.total : -1
}

/**
 * Импортный поиск: сначала быстрый InnerTube (HTTP, без процессов), а если он
 * недоступен — старый путь через yt-dlp. После первого сбоя InnerTube до конца
 * импорта работаем через yt-dlp, чтобы не ждать таймаут на каждом треке.
 */
let fastSearchDown = false

async function searchTracks(query: string, limit: number, signal?: AbortSignal): Promise<Track[]> {
  if (!fastSearchDown) {
    try {
      return await youtube.importSearch(query, limit)
    } catch {
      fastSearchDown = true
      log('[youtube-import] быстрый поиск недоступен, переходим на yt-dlp')
    }
  }
  return youtube.search(query, limit, signal).catch(() => [] as Track[])
}

/**
 * S13: сначала ОДИН поиск на трек, остальные формулировки — только если первый
 * ничего не нашёл. Раньше на каждый трек уходило до трёх последовательных
 * `ytsearch`, а при concurrency 6 это до 18 процессов yt-dlp одновременно.
 * Теперь первый поиск идёт через InnerTube (см. searchTracks).
 */
async function findYoutube(track: Track, signal?: AbortSignal): Promise<Track | null> {
  const artist = firstArtist(track.artist)
  const title = cleanTitle(track.title)
  const queries = [
    `${artist} ${title}`,
    title,
    `${artist} ${title.split(/\s[-–—]\s/)[0]}`
  ]
    .map((q) => q.replace(/\s+/g, ' ').trim())
    .filter((q, i, list) => q && list.indexOf(q) === i)

  let best: Track | null = null
  let bestScore = 0

  for (const query of queries) {
    const found = await searchTracks(query, 8, signal)
    for (const candidate of found) {
      if (BAD_VERSION.test(candidate.title)) continue
      if (/^(youtube|topic|various artists|auto-generated)$/i.test(firstArtist(candidate.artist))) continue
      const score = matchScore(track, candidate)
      if (score > bestScore) {
        best = candidate
        bestScore = score
      }
    }
    // Первый поиск дал хоть какой-то матч — дополнительные запросы не нужны.
    if (bestScore > 0) break
  }

  return bestScore > 0 ? best : null
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from<R>({ length: items.length })
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i])
      }
    })
  )
  return out
}

export interface ImportEntry {
  track: Track
  likedAt?: number
}

export interface YoutubeImportProgress {
  /** обработано треков (включая кэшированные) */
  done: number
  total: number
  remaining: number
  /** найдено совпадений в этом запуске */
  imported: number
  skipped: number
  searched: number
  cancelled: boolean
}

export interface ImportOptions {
  /** 0 или не задано — обработать всё; иначе максимум треков за вызов. */
  limit?: number
  concurrency?: number
  /** коллбэк прогресса (main → renderer) */
  onProgress?: (progress: YoutubeImportProgress) => void
}

/**
 * Ищет YouTube-копии для переданных Яндекс-треков и добавляет в лайки
 * только YouTube-версии. Сами Яндекс-треки в библиотеку не попадают.
 *
 * S13: общий параллелизм ограничен (по умолчанию 3) — дополнительно к
 * семафору ytdlp; прогресс пишется в лог, импорт можно отменить.
 */
export async function importTracks(
  input: ImportEntry[],
  options: ImportOptions = {}
): Promise<YoutubeImportResult> {
  importCancelled = false
  fastSearchDown = false
  const lib = snapshot()
  const known = loadCache()
  const seen = new Set<string>()
  const all = input.filter((e) => {
    const t = e.track
    if (!t || t.provider !== 'yandex' || !t.playable) return false
    if (seen.has(t.id)) return false
    seen.add(t.id)
    return true
  })
  const max = options.limit && options.limit > 0 ? Math.min(all.length, Math.floor(options.limit)) : all.length
  const queue = all.slice(0, max)
  const usedYt = new Set<string>()
  let searched = 0
  let skipped = 0
  let done = 0
  let matched = 0
  let cancelled = false
  /** одинаковые пары артист+название ищем один раз на запуск */
  const searches = new Map<string, Promise<Track | null>>()

  let lastEmit = 0
  const emit = (force = false): void => {
    if (!options.onProgress) return
    const now = Date.now()
    if (!force && now - lastEmit < 150) return
    lastEmit = now
    options.onProgress({
      done,
      total: queue.length,
      remaining: Math.max(0, queue.length - done),
      imported: matched,
      skipped,
      searched,
      cancelled: cancelled || importCancelled
    })
  }
  emit(true)

  const results = await mapLimit(
    queue,
    Math.max(1, Math.min(16, options.concurrency ?? 6)),
    async (entry) => {
      if (importCancelled) {
        cancelled = true
        return null
      }
      const track = entry.track
      const cached = known[track.id]
      let found: Track | null = null

      if (cached && !('miss' in cached) && Date.now() - cached.at < CACHE_TTL) {
        found = cached.track
      } else if (
        cached &&
        'miss' in cached &&
        cached.v === MISS_VERSION &&
        Date.now() - cached.at < CACHE_TTL
      ) {
        skipped += 1
        done += 1
        emit()
        return null
      } else {
        searched += 1
        const key = `${firstArtist(track.artist).toLowerCase()}|${cleanTitle(track.title).toLowerCase()}`
        let pending = searches.get(key)
        if (!pending) {
          pending = findYoutube(track).catch(() => null)
          searches.set(key, pending)
        }
        found = await pending
        // Отрицательный результат кэшируем, чтобы не искать этот трек заново.
        known[track.id] = found
          ? { track: found, at: Date.now() }
          : { miss: true, at: Date.now(), v: MISS_VERSION }
      }

      done += 1
      if (done % 25 === 0) log('[youtube-import] прогресс', `${done}/${queue.length}`, `поисков=${searched}`)
      if (done % 50 === 0) saveCache()

      if (!found || usedYt.has(found.id)) {
        skipped += 1
        emit()
        return null
      }
      usedYt.add(found.id)
      matched += 1
      emit()
      return { track: found, likedAt: entry.likedAt ?? lib.likedAt?.[track.id] ?? Date.now() }
    }
  )

  cancelled = cancelled || importCancelled
  const entries = results.filter((x): x is { track: Track; likedAt: number } => x !== null)
  const imported = mergeLikes(entries)
  saveCache()

  const processed = Math.min(queue.length, done)
  done = processed
  emit(true)
  return {
    imported,
    searched,
    skipped,
    remaining: Math.max(0, all.length - processed),
    total: input.length,
    cancelled
  }
}

/** Перенос Яндекса, который уже лежит в локальной библиотеке. */
export async function importYoutubeFromYandex(
  limit = 0,
  onProgress?: (progress: YoutubeImportProgress) => void
): Promise<YoutubeImportResult> {
  const lib = snapshot()
  const entries = lib.likes
    .filter((t) => t.provider === 'yandex' && t.playable)
    .map((track) => ({ track, likedAt: lib.likedAt?.[track.id] }))
  return importTracks(entries, { limit, onProgress })
}

// Cache entries contain the matched copy only. Require independent original metadata.
export function confirmedImports(anchors: Track[], originals: Track[], entries: CacheFile = loadCache()) {
  const available = new Map(originals.map(t=>[t.id,t]))
  const wanted = new Map(anchors.filter(t=>t.id.startsWith('yt:')).map(t=>[t.id,t]))
  const matches = new Map<string,Track[]>()
  for (const [id,entry] of Object.entries(entries)) {
    if (!id.startsWith('ym:') || 'miss' in entry || !entry.track || !wanted.has(entry.track.id)) continue
    const copy = wanted.get(entry.track.id)!
    const source = available.get(id)
    if (!source || !source.durationSec || !copy.durationSec || Math.abs(source.durationSec-copy.durationSec)>3 ||
        BAD_VERSION.test(source.title) || BAD_VERSION.test(copy.title) || matchScore(source,copy)<0.95) {
      matches.set(copy.id,[])
      wanted.delete(copy.id)
      continue
    }
    matches.set(copy.id,[...(matches.get(copy.id) ?? []),source])
  }
  return [...matches.values()].filter(list=>list.length===1).map(list=>list[0])
}
