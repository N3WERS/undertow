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
import { cleanTitle, firstArtist, isMatch, type MatchOptions } from '../shared/match'
import type { Track } from './providers/types'
import * as youtube from './providers/youtube'
import { mergeLikes, snapshot } from './library'

export interface YoutubeImportResult {
  imported: number
  searched: number
  skipped: number
  remaining: number
  total: number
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

async function findYoutube(track: Track): Promise<Track | null> {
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
    const found = await youtube.search(query, 8).catch(() => [] as Track[])
    for (const candidate of found) {
      if (BAD_VERSION.test(candidate.title)) continue
      if (/^(youtube|topic|various artists|auto-generated)$/i.test(firstArtist(candidate.artist))) continue
      const score = matchScore(track, candidate)
      if (score > bestScore) {
        best = candidate
        bestScore = score
      }
    }
    if (bestScore >= 0.9) break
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

export interface ImportOptions {
  /** 0 или не задано — обработать всё; иначе максимум треков за вызов. */
  limit?: number
  concurrency?: number
}

/**
 * Ищет YouTube-копии для переданных Яндекс-треков и добавляет в лайки
 * только YouTube-версии. Сами Яндекс-треки в библиотеку не попадают.
 */
export async function importTracks(
  input: ImportEntry[],
  options: ImportOptions = {}
): Promise<YoutubeImportResult> {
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

  const results = await mapLimit(queue, Math.max(1, options.concurrency ?? 6), async (entry) => {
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
      return null
    } else {
      searched += 1
      found = await findYoutube(track).catch(() => null)
      known[track.id] = found
        ? { track: found, at: Date.now() }
        : { miss: true, at: Date.now(), v: MISS_VERSION }
    }

    if (!found || usedYt.has(found.id)) {
      skipped += 1
      return null
    }
    usedYt.add(found.id)
    return { track: found, likedAt: entry.likedAt ?? lib.likedAt?.[track.id] ?? Date.now() }
  })

  const entries = results.filter((x): x is { track: Track; likedAt: number } => x !== null)
  const imported = mergeLikes(entries)
  saveCache()

  return {
    imported,
    searched,
    skipped,
    remaining: Math.max(0, all.length - queue.length),
    total: input.length
  }
}

/** Перенос Яндекса, который уже лежит в локальной библиотеке. */
export async function importYoutubeFromYandex(limit = 20): Promise<YoutubeImportResult> {
  const lib = snapshot()
  const entries = lib.likes
    .filter((t) => t.provider === 'yandex' && t.playable)
    .map((track) => ({ track, likedAt: lib.likedAt?.[track.id] }))
  return importTracks(entries, { limit })
}
