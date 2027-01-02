import type { Track } from './providers/types'
import { snapshot } from './library'
import { confirmedImports } from './youtubeImport'

import { localSections } from './recommend'
import * as playlists from './playlists'
import * as releases from './releases'
import * as youtube from './providers/youtube'
import * as yandex from './providers/yandex'

let activeToken: () => string | null = () => null
export function configureFlowAccess(read: () => string | null) { activeToken = read }
export function yandexConnected() { return Boolean(activeToken()) }

/**
 * F1-3: дополнительные источники треков для «Течения».
 *
 * До этого поток знал только библиотеку и «Похожие» YouTube, хотя в проекте
 * уже были локальные подборки (забытые лайки, «продолжить»), свои плейлисты и
 * кэш новинок любимых артистов. Здесь они превращаются в готовые пулы:
 * `flow.ts` сам решает, сколько и с каким весом их подмешивать.
 *
 * Спринт 2: добавлены провайдерные источники Яндекса — похожие треки и
 * похожие артисты. Это даёт потоку материалы, когда YouTube недоступен или
 * якоря пришли из Яндекса, и разнообразит выдачу.
 */
export interface FlowSourcePool {
  id: string
  name: string
  kind: 'recommend' | 'playlist' | 'release' | 'provider'
  tracks: Track[]
}

const MAX_RECOMMEND_TRACKS = 10
const MAX_PLAYLIST_TRACKS = 8
const MAX_PLAYLISTS = 2
const MAX_RELEASES = 2
const SOURCE_CACHE_TTL = 5 * 60_000
const MAX_YANDEX_TRACK_SEEDS = 3
const MAX_YANDEX_ARTIST_SEEDS = 2

function dedupe(tracks: Track[], limit: number): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const track of tracks) {
    if (!track?.id || !track.playable || seen.has(track.id)) continue
    seen.add(track.id)
    out.push(track)
    if (out.length >= limit) break
  }
  return out
}

/** Локальные подборки: «давно не слушали», «продолжить слушать». Без сети. */
function recommendPools(): FlowSourcePool[] {
  const pools: FlowSourcePool[] = []
  try {
    for (const section of localSections()) {
      const tracks = dedupe(section.items, MAX_RECOMMEND_TRACKS)
      if (tracks.length >= 4) {
        pools.push({ id: `rec:${section.id}`, name: section.title, kind: 'recommend', tracks })
      }
    }
  } catch {
    // Подборки не критичны: «Течение» работает и без них.
  }
  return pools
}

/** Свои плейлисты: немного, чтобы поток не стал копией одной подборки. */
function playlistPools(): FlowSourcePool[] {
  const pools: FlowSourcePool[] = []
  try {
    const summaries = playlists.list().slice(0, MAX_PLAYLISTS)
    for (const summary of summaries) {
      const playlist = playlists.get(summary.id)
      const tracks = dedupe(playlist?.tracks ?? [], MAX_PLAYLIST_TRACKS)
      if (tracks.length >= 4) {
        pools.push({
          id: `pl:${summary.id}`,
          name: `Плейлист: ${summary.title}`,
          kind: 'playlist',
          tracks
        })
      }
    }
  } catch {
    // Битый файл плейлистов не должен ломать запуск.
  }
  return pools
}

/** Новинки любимых артистов: кэш releases + один-два альбома целиком. */
async function releasePools(): Promise<FlowSourcePool[]> {
  const pools: FlowSourcePool[] = []
  try {
    const result = await releases.list()
    const items = result.items.slice(0, MAX_RELEASES)
    const albums = await Promise.all(
      items.map((item) =>
        item.albumId ? youtube.musicAlbum(item.albumId).catch(() => null) : Promise.resolve(null)
      )
    )
    for (let i = 0; i < albums.length; i++) {
      const album = albums[i]
      const item = items[i]
      if (!album || !item) continue
      // Singles have one playable song. Keep the release date when the row lacks it.
      const tracks = dedupe(album.tracks, 10).map(track => ({
        ...track, year: track.year || album.year || item.year, catalog: true,
        yearSource: track.year && album.year && track.year!==album.year ? 'conflict' as const :
          track.year ? track.yearSource : 'album' as const
      }))
      if (!tracks.length) continue
      pools.push({
        id: `rel:${item.id}`,
        name: `Новинка: ${item.artist} — ${album.title}`,
        kind: 'release',
        tracks
      })
    }
  } catch {
    // Сеть/кэш недоступны — просто без новинок.
  }
  return pools
}

async function yandexPools(anchors: Track[]): Promise<FlowSourcePool[]> {
  const token = activeToken()
  if (!token) return []
  const lib = snapshot()
  const originals = lib.likes.filter(t=>t.id.startsWith('ym:'))
  const mapped = originals.length ? confirmedImports(anchors,originals) : []
  const all = [...anchors, ...mapped, ...originals]
  const yandexTracks = dedupe(
    all.filter((t) => t.provider === 'yandex' && t.id.startsWith('ym:')),
    MAX_YANDEX_TRACK_SEEDS
  )
  const artistSeeds: { id: string; name: string }[] = []
  const seenArtists = new Set<string>()
  for (const t of all) {
    if (t.provider !== 'yandex') continue
    const id = String(t.artistId ?? '').trim()
    if (!/^\d+$/.test(id) || seenArtists.has(id)) continue
    seenArtists.add(id)
    const name = (t.artists?.[0]?.name ?? t.artist ?? '').split(',')[0].trim()
    artistSeeds.push({ id, name })
    if (artistSeeds.length >= MAX_YANDEX_ARTIST_SEEDS) break
  }

  const [trackPools, artistPools] = await Promise.all([
    Promise.all(
      yandexTracks.map(async (seed) => {
        const numeric = seed.id.replace(/^ym:/, '')
        const tracks = dedupe(
          await yandex.similarTracks(token, numeric, 16).catch(() => [] as Track[]),
          14
        )
        if (tracks.length < 4) return null
        const pool: FlowSourcePool = {
          id: `ym:similar:${seed.id}`,
          name: `Похоже на «${seed.title}»`,
          kind: 'provider',
          tracks
        }
        return pool
      })
    ),
    Promise.all(
      artistSeeds.map(async (seed) => {
        const similar = await yandex.similarArtists(token, seed.id, 3).catch(() => [])
        if (activeToken() !== token) return null
        const lists = await Promise.all(
          similar.slice(0, 2).map((a) =>
            yandex.artistTracks(token, a.id, 12, 0).catch(() => [] as Track[])
          )
        )
        const tracks = dedupe(lists.flat(), 14)
        if (tracks.length < 4) return null
        const label = seed.name || 'артиста'
        const pool: FlowSourcePool = {
          id: `ym:artist:${seed.id}`,
          name: `Похожие на ${label}`,
          kind: 'provider',
          tracks
        }
        return pool
      })
    )
  ])

  if (activeToken() !== token) return []
  return [...trackPools, ...artistPools].filter((pool): pool is FlowSourcePool => pool !== null)
}

let sourceCache: { key: string; at: number; pools: FlowSourcePool[] } | null = null

function clonePools(pools: FlowSourcePool[]): FlowSourcePool[] {
  return pools.map((pool) => ({ ...pool, tracks: [...pool.tracks] }))
}

/**
 * Собирает все дополнительные пулы. Ошибка любого источника не ломает поток:
 * максимум он останется без этой добавки. Результат кэшируется на 5 минут,
 * чтобы дозаправки не дёргали релизы/чарт/Яндекс заново.
 */
export async function gatherFlowSources(
  anchorTracks: Track[] = [],
  force = false
): Promise<FlowSourcePool[]> {
  const key = Number(Boolean(activeToken())) + ":" + anchorTracks
    .slice(0, 4)
    .map((t) => t.id)
    .join(',')
  if (!force && sourceCache && sourceCache.key === key && Date.now() - sourceCache.at < SOURCE_CACHE_TTL) {
    return clonePools(sourceCache.pools)
  }
  const [fromReleases, fromYandex] = await Promise.all([
    releasePools().catch(() => [] as FlowSourcePool[]),
    yandexPools(anchorTracks).catch(() => [] as FlowSourcePool[])
  ])
  const pools = [
    ...recommendPools(),
    ...playlistPools(),
    ...fromReleases,
    ...(activeToken() ? fromYandex : [])
  ]
  sourceCache = { key, at: Date.now(), pools: clonePools(pools) }
  return clonePools(pools)
}

/** Сброс кэша источников (например, после ручного обновления подборок). */
export function clearFlowSourcesCache(): void {
  sourceCache = null
}
