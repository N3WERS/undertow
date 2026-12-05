/**
 * Поиск того же трека в Яндексе по метаданным YouTube Music.
 *
 * Нужен для правила «метаданные и каталог — YouTube Music, звук — Яндекс,
 * если есть Плюс». Первый запуск трека стоит один поиск в Яндексе, дальше
 * пара лежит в `ym-map.json`. Отрицательный результат тоже кэшируется, чтобы
 * не искать заново треки, которых в Яндексе нет.
 */
import { app } from 'electron'
import path from 'node:path'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import { cleanTitle, firstArtist, isMatch, type MatchOptions } from '../shared/match'
import * as yandex from './providers/yandex'
import type { Track } from './providers/types'

interface Hit {
  ymId: string
  title: string
  artist: string
  durationSec: number | null
  delta: number
  at: number
}

interface Miss {
  miss: true
  at: number
}

type MapFile = Record<string, Hit | Miss>

const POS_TTL = 90 * 24 * 60 * 60 * 1000
const NEG_TTL = 3 * 24 * 60 * 60 * 1000
const MAX_ENTRIES = 4000
const MAX_DELTA = 8

/**
 * S18: файл был повреждён двойной перекодировкой (UTF-8 → cp1251 → UTF-8):
 * вместо «минус» стояло `РјРёРЅСѓСЃ`, и минусовки переставали отсекаться.
 * Экспортируем регулярку, чтобы тест ловил такую регрессию снова.
 */
export const BAD_VERSION =
  /(remix|slowed|sped ?up|nightcore|8d|reverb|cover|acoustic|piano|instrumental|karaoke|tribute|минус|\blive\b|\bextended\b|rework|bootleg|mashup)/i

let cache: MapFile | null = null

function filePath(): string {
  return path.join(app.getPath('userData'), 'ym-map.json')
}

function load(): MapFile {
  if (cache) return cache
  const result = readJson<Partial<MapFile>>(filePath(), {
    fallback: {},
    validate: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(filePath(), result.corruptRaw)
  cache = {}
  if (result.value && typeof result.value === 'object') {
    for (const [id, entry] of Object.entries(result.value)) {
      if (entry && typeof entry === 'object' && typeof entry.at === 'number') cache[id] = entry
    }
  }
  return cache
}

function save(): void {
  if (!cache) return
  // jsonStore: очередь записей по файлу, уникальный tmp, fsync и `.bak`.
  void writeJson(filePath(), cache)
}

/** Готовая пара из кэша: её можно включить без ожидания поиска. */
export function cached(track: Track): string | null {
  const saved = load()[track.id]
  if (!saved || 'miss' in saved) return null
  return Date.now() - saved.at < POS_TTL ? saved.ymId : null
}

export async function toYandex(token: string, track: Track, signal?: AbortSignal): Promise<string | null> {
  const key = track.id
  const map = load()
  const saved = map[key]
  if (saved) {
    if ('miss' in saved ? Date.now() - saved.at < NEG_TTL : Date.now() - saved.at < POS_TTL) {
      return 'miss' in saved ? null : saved.ymId
    }
  }

  const query = `${firstArtist(track.artist)} ${cleanTitle(track.title)}`.replace(/\s+/g, ' ').trim()
  if (!query) return null

  let found: Scored | null = null
  try {
    const candidates = await yandex.search(token, query, 12, signal)
    found = pick(track, candidates)
  } catch {
    // Сеть или Яндекс икнули: не кэшируем промах, попробуем в следующий раз.
    return null
  }

  if (!found) {
    store(key, { miss: true, at: Date.now() })
    return null
  }
  store(key, {
    ymId: found.id,
    title: found.title,
    artist: found.artist,
    durationSec: found.durationSec ?? null,
    delta: found.delta,
    at: Date.now()
  })
  return found.id
}

/**
 * Порог для пары «трек YouTube ↔ трек Яндекса».
 *
 * Длительности у Яндекса и YouTube обычно совпадают секунда-в-секунду, поэтому
 * допуск маленький, а текстовые ворота строгие: пара кэшируется на 90 дней и
 * определяет, что именно будет играть, — ошибка здесь дороже лишнего поиска.
 */
const MATCH_OPTIONS: MatchOptions = {
  strict: 0.88,
  unknownDuration: 0.93,
  toleranceSec: MAX_DELTA,
  textFloor: 0.6,
  titleWeight: 0.7
}
/** Исполнитель должен подтвердиться хотя бы частично (было `artistHit >= 0.33`). */
const MIN_ARTIST = 0.33

interface Scored extends Track {
  delta: number
  score: number
}

function pick(want: Track, list: Track[]): Scored | null {
  const wantHasBad = BAD_VERSION.test(want.title)
  let best: Scored | null = null

  for (const c of list) {
    if (!c.playable || !c.id.startsWith('ym:')) continue
    if (!wantHasBad && BAD_VERSION.test(c.title)) continue

    const { ok, score } = isMatch(
      { title: want.title, artist: firstArtist(want.artist), durationSec: want.durationSec },
      { title: c.title, artist: c.artist, durationSec: c.durationSec },
      MATCH_OPTIONS
    )
    if (!ok) continue
    // Исполнителя сравниваем отдельно: isMatch смотрит на название и сумму,
    // а «то же название у чужого исполнителя» — типичная подмена.
    if (score.artist < MIN_ARTIST) continue

    const delta =
      want.durationSec && c.durationSec ? Math.round(Math.abs(want.durationSec - c.durationSec)) : 0
    if (!best || score.total > best.score) best = { ...c, delta, score: score.total }
  }
  return best
}

function store(key: string, value: Hit | Miss): void {
  const map = load()
  map[key] = value
  const keys = Object.keys(map)
  if (keys.length > MAX_ENTRIES) {
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k]
  }
  save()
}
