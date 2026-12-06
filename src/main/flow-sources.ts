import type { Track } from './providers/types'
import { localSections } from './recommend'
import * as playlists from './playlists'
import * as releases from './releases'
import * as youtube from './providers/youtube'

/**
 * F1-3: дополнительные источники треков для «Течения».
 *
 * До этого поток знал только библиотеку и «Похожие» YouTube, хотя в проекте
 * уже были локальные подборки (забытые лайки, «продолжить»), свои плейлисты и
 * кэш новинок любимых артистов. Здесь они превращаются в готовые пулы:
 * `flow.ts` сам решает, сколько и с каким весом их подмешивать.
 */
export interface FlowSourcePool {
  id: string
  name: string
  kind: 'recommend' | 'playlist' | 'release'
  tracks: Track[]
}

const MAX_RECOMMEND_TRACKS = 10
const MAX_PLAYLIST_TRACKS = 8
const MAX_PLAYLISTS = 2
const MAX_RELEASES = 2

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
      const tracks = dedupe(album.tracks, 10)
      if (tracks.length < 3) continue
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

/**
 * F2-5: чарт как кросс-провайдерный «свежий» пул. Импорт динамический, чтобы
 * не тянуть провайдеров в цикл импортов (providers → flow → flow-sources).
 */
async function chartPools(): Promise<FlowSourcePool[]> {
  try {
    const { topChart } = await import('./providers/index')
    const chart = await topChart('ru')
    const tracks = dedupe(chart.items, 12)
    if (tracks.length < 6) return []
    return [{ id: 'chart:ru', name: chart.title || 'Чарт: Россия', kind: 'release', tracks }]
  } catch {
    return []
  }
}

/**
 * Собирает все дополнительные пулы. Ошибка любого источника не ломает поток:
 * максимум он останется без этой добавки.
 */
export async function gatherFlowSources(): Promise<FlowSourcePool[]> {
  const [fromReleases, fromChart] = await Promise.all([
    releasePools().catch(() => [] as FlowSourcePool[]),
    chartPools()
  ])
  return [...recommendPools(), ...playlistPools(), ...fromReleases, ...fromChart]
}
