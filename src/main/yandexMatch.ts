/**
 * РџРѕРёСЃРє С‚РѕРіРѕ Р¶Рµ С‚СЂРµРєР° РІ РЇРЅРґРµРєСЃРµ РїРѕ РјРµС‚Р°РґР°РЅРЅС‹Рј YouTube Music.
 *
 * РќСѓР¶РµРЅ РґР»СЏ РїСЂР°РІРёР»Р° В«РјРµС‚Р°РґР°РЅРЅС‹Рµ Рё РєР°С‚Р°Р»РѕРі вЂ” YouTube Music, Р·РІСѓРє вЂ” РЇРЅРґРµРєСЃ,
 * РµСЃР»Рё РµСЃС‚СЊ РџР»СЋСЃВ». РџРµСЂРІС‹Р№ Р·Р°РїСѓСЃРє С‚СЂРµРєР° СЃС‚РѕРёС‚ РѕРґРёРЅ РїРѕРёСЃРє РІ РЇРЅРґРµРєСЃРµ, РґР°Р»СЊС€Рµ
 * РїР°СЂР° Р»РµР¶РёС‚ РІ `ym-map.json`. РћС‚СЂРёС†Р°С‚РµР»СЊРЅС‹Р№ СЂРµР·СѓР»СЊС‚Р°С‚ С‚РѕР¶Рµ РєСЌС€РёСЂСѓРµС‚СЃСЏ, С‡С‚РѕР±С‹
 * РЅРµ РёСЃРєР°С‚СЊ Р·Р°РЅРѕРІРѕ С‚СЂРµРєРё, РєРѕС‚РѕСЂС‹С… РІ РЇРЅРґРµРєСЃРµ РЅРµС‚.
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

const BAD_VERSION =
  /(remix|slowed|sped ?up|nightcore|8d|reverb|cover|acoustic|piano|instrumental|karaoke|tribute|РјРёРЅСѓСЃ|\blive\b|\bextended\b|rework|bootleg|mashup)/i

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
  // jsonStore: РѕС‡РµСЂРµРґСЊ Р·Р°РїРёСЃРµР№ РїРѕ С„Р°Р№Р»Сѓ, СѓРЅРёРєР°Р»СЊРЅС‹Р№ tmp, fsync Рё `.bak`
  void writeJson(filePath(), cache)
}

/** Р“РѕС‚РѕРІР°СЏ РїР°СЂР° РёР· РєСЌС€Р°: РµС‘ РјРѕР¶РЅРѕ РІРєР»СЋС‡РёС‚СЊ Р±РµР· РѕР¶РёРґР°РЅРёСЏ РїРѕРёСЃРєР°. */
export function cached(track: Track): string | null {
  const saved = load()[track.id]
  if (!saved || 'miss' in saved) return null
  return Date.now() - saved.at < POS_TTL ? saved.ymId : null
}

export async function toYandex(token: string, track: Track): Promise<string | null> {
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
    const candidates = await yandex.search(token, query, 12)
    found = pick(track, candidates)
  } catch {
    // СЃРµС‚СЊ РёР»Рё РЇРЅРґРµРєСЃ РёРєРЅСѓР»Рё: РЅРµ РєСЌС€РёСЂСѓРµРј РїСЂРѕРјР°С…, РїРѕРїСЂРѕР±СѓРµРј РІ СЃР»РµРґСѓСЋС‰РёР№ СЂР°Р·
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
 * РџРѕСЂРѕРі РґР»СЏ РїР°СЂС‹ В«С‚СЂРµРє YouTube в†” С‚СЂРµРє РЇРЅРґРµРєСЃР°В».
 *
 * Р”Р»РёС‚РµР»СЊРЅРѕСЃС‚Рё Сѓ РЇРЅРґРµРєСЃР° Рё YouTube РѕР±С‹С‡РЅРѕ СЃРѕРІРїР°РґР°СЋС‚ СЃРµРєСѓРЅРґР°-РІ-СЃРµРєСѓРЅРґСѓ, РїРѕСЌС‚РѕРјСѓ
 * РґРѕРїСѓСЃРє РјР°Р»РµРЅСЊРєРёР№, Р° С‚РµРєСЃС‚РѕРІС‹Рµ РІРѕСЂРѕС‚Р° СЃС‚СЂРѕРіРёРµ: РїР°СЂР° РєСЌС€РёСЂСѓРµС‚СЃСЏ РЅР° 90 РґРЅРµР№ Рё
 * РѕРїСЂРµРґРµР»СЏРµС‚, С‡С‚Рѕ РёРјРµРЅРЅРѕ Р±СѓРґРµС‚ РёРіСЂР°С‚СЊ, вЂ” РѕС€РёР±РєР° Р·РґРµСЃСЊ РґРѕСЂРѕР¶Рµ Р»РёС€РЅРµРіРѕ РїРѕРёСЃРєР°.
 */
const MATCH_OPTIONS: MatchOptions = {
  strict: 0.88,
  unknownDuration: 0.93,
  toleranceSec: MAX_DELTA,
  textFloor: 0.6,
  titleWeight: 0.7
}
/** РСЃРїРѕР»РЅРёС‚РµР»СЊ РґРѕР»Р¶РµРЅ РїРѕРґС‚РІРµСЂРґРёС‚СЊСЃСЏ С…РѕС‚СЏ Р±С‹ С‡Р°СЃС‚РёС‡РЅРѕ (Р±С‹Р»Рѕ `artistHit >= 0.33`). */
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
    // РСЃРїРѕР»РЅРёС‚РµР»СЊ СЃСЂР°РІРЅРёРІР°РµРј РѕС‚РґРµР»СЊРЅРѕ: isMatch СЃРјРѕС‚СЂРёС‚ РЅР° РЅР°Р·РІР°РЅРёРµ Рё СЃСѓРјРјСѓ,
    // Р° В«С‚Рѕ Р¶Рµ РЅР°Р·РІР°РЅРёРµ Сѓ С‡СѓР¶РѕРіРѕ РёСЃРїРѕР»РЅРёС‚РµР»СЏВ» вЂ” С‚РёРїРёС‡РЅР°СЏ РїРѕРґРјРµРЅР°.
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
