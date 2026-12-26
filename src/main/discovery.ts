import type { Track } from '../shared/types'
import { snapshot } from './library'
import { musicLinks } from './musicMap'
import * as playlists from './playlists'
import * as savedAlbums from './savedAlbums'
import type { MemoryStore } from './memory'

export const DAY = 86_400_000
type Evidence = ReturnType<MemoryStore['flowEvidence']>
type Signals = {
  plays: Evidence
  taste: { key: string; score: number }[]
  blocked: string[]
}
let readSignals: () => Signals = () => ({ plays: [], taste: [], blocked: [] })
export function configureDiscovery(read: () => Signals) {
  readSignals = read
}

export function nameKey(value: string) {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function mainArtist(t: Track) {
  return (t.artists?.[0]?.name || t.artist?.split(',')[0] || '').replace(/\s*-\s*Topic$/i, '').trim()
}

export function artistNames(t: Track) {
  return t.artists?.length
    ? t.artists
    : (t.artist || '')
        .split(',')
        .map((name, i) => ({
          name: name.replace(/\s*-\s*Topic$/i, '').trim(),
          id: i ? undefined : t.artistId
        }))
}

export interface Interest {
  name: string
  id?: string
  score: number
  recent: number
  seed?: Track
  affinity: number
}

// One local profile for both pages. No network calls or updates to Flow learning.
export function listener(now = Date.now()) {
  const lib = snapshot()
  const signals = readSignals()
  const blocked = new Set(signals.blocked)
  const taste = new Map(signals.taste.map((row) => [row.key, row.score]))
  const plays = new Map(signals.plays.map((row) => [row.id, row]))
  const links = musicLinks()
  const artists = new Map<string, Interest>()
  const known = new Map<string, Track>()
  const liked = new Set(lib.likes.map((t) => t.id))
  const saved = savedAlbums.list()
  const allowed = (t: Track) => !artistNames(t).some((a) => blocked.has(nameKey(a.name)))
  const buckets = new Map<number, number>()
  for (const time of Object.values(lib.likedAt ?? {})) {
    const minute = Math.floor(time / 60000)
    buckets.set(minute, (buckets.get(minute) ?? 0) + 1)
  }
  function include(t: Track) {
    if (!t.playable || !allowed(t) || known.has(t.id)) return
    known.set(t.id, t)
  }
  for (const t of lib.likes) include(t)
  for (const p of playlists.list()) for (const t of playlists.get(p.id)?.tracks ?? []) include(t)
  for (const album of saved) for (const t of album.tracks) include(t)
  const collection = new Set(known.keys())
  for (const t of lib.history) include(t)
  const weights = new Map<string, number>()
  for (const t of known.values()) {
    const play = plays.get(t.id)
    const time = lib.likedAt?.[t.id] ?? 0
    const freshLike = time > now - 21 * DAY && (buckets.get(Math.floor(time / 60000)) ?? 0) < 20
    const recent =
      (freshLike ? 2 : 0) +
      (play && play.last >= now - 14 * DAY ? 1 + Math.min(4, play.days + play.finishes / 2) : 0)
    const value =
      (liked.has(t.id) ? 3 : collection.has(t.id) ? 1 : 0.25) +
      (play ? Math.min(6, play.days + play.finishes / 2 + play.seconds / 600) : 0) +
      Math.min(2, links(t).filter((k) => k.startsWith('list:')).length) +
      recent
    weights.set(t.id, value)
    for (const [i, a] of artistNames(t).entries()) {
      const key = nameKey(a.name)
      if (!key || key === 'youtube' || blocked.has(key)) continue
      const artist: Interest = artists.get(key) ?? {
        name: a.name,
        score: 0,
        recent: 0,
        affinity: taste.get(key) ?? 0
      }
      const id = (a.id || (!i && t.artistId) || '').replace(/^yt-artist:/, '')
      if (/^UC[\w-]{22}$/.test(id)) artist.id = id
      artist.score += value * (i ? 0.45 : 1)
      artist.recent += recent * (i ? 0.45 : 1)
      if (/^yt:[\w-]{11}$/.test(t.id) && (!artist.seed || value > (weights.get(artist.seed.id) ?? 0)))
        artist.seed = t
      artists.set(key, artist)
    }
  }
  for (const album of saved) {
    const key = nameKey(album.artist)
    if (key && !blocked.has(key) && !artists.has(key))
      artists.set(key, { name: album.artist, score: 1, recent: 0, affinity: 0 })
  }
  const ranked = [...artists.values()]
    .filter((a) => a.score >= 1 || a.recent > 0)
    .sort((a, b) => priority(b) - priority(a))
  return { lib, known, artists, ranked, weights, liked, saved, plays, allowed, blocked, taste, now }
}

function priority(a: Interest) {
  return Math.sqrt(a.score) + Math.min(6, a.recent) + Math.min(3, Math.max(-3, a.affinity / 3))
}
export type Listener = ReturnType<typeof listener>
