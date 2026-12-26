/**
 * Идея 9: данные «Карты музыки».
 *
 * Карта строится только из локальных данных — без сети:
 *  • узлы — артисты из лайков, истории и своих плейлистов;
 *  • вес узла — сколько раз артист встречается (лайк весит больше прослушивания);
 *  • жанры — из кэша `genres.json` (`cachedTagsOf`), если он уже заполнен;
 *  • рёбра — артисты с общим жанровым бакетом или встречающиеся в одном
 *    плейлисте.
 *
 * Раскладку (координаты) считает рендерер: main отдаёт только граф, чтобы
 * экран мог менять алгоритм без перезапуска приложения.
 */
import { snapshot } from './library'
import * as playlists from './playlists'
import { cachedTagsOf } from './genres'
import type { Track } from './providers/types'
import type { MusicMap, MusicMapNode } from '../shared/types'

/** Потолок узлов: карта должна открываться быстро даже на большой библиотеке. */
const MAX_NODES = 900
/** Потолок рёбер: больше не нужно ни для раскладки, ни для читаемости. */
const MAX_EDGES = 6000
/** Слишком большие жанровые группы соединяем «кольцом», а не попарно. */
const GENRE_PAIR_LIMIT = 40

interface NodeAcc {
  name: string
  coverUrl?: string
  weight: number
  liked: boolean
  /** id жанровых бакетов — для рёбер */
  genreIds: Set<string>
  /** человекочитаемые жанры — для карточки */
  genreNames: Set<string>
}

/** Первый артист трека: карта по одному артисту на трек, иначе граф взрывается. */
function primaryArtist(track: Track): string {
  const raw = String(track.artist ?? track.artists?.[0]?.name ?? '')
  return raw.split(',')[0].trim()
}

function keyOf(name: string): string {
  return name.trim().toLowerCase()
}

function addNode(
  map: Map<string, NodeAcc>,
  track: Track,
  weight: number,
  liked = false
): void {
  const name = primaryArtist(track)
  if (!name) return
  const id = keyOf(name)
  const existing = map.get(id)
  if (existing) {
    existing.weight += weight
    existing.liked = existing.liked || liked
    if (!existing.coverUrl && track.coverUrl) existing.coverUrl = track.coverUrl
    return
  }
  map.set(id, {
    name,
    coverUrl: track.coverUrl,
    weight,
    liked,
    genreIds: new Set(),
    genreNames: new Set()
  })
}

function connect(edges: Map<string, Set<string>>, a: string, b: string): void {
  if (a === b) return
  const first = a < b ? a : b
  const second = a < b ? b : a
  let set = edges.get(first)
  if (!set) {
    set = new Set()
    edges.set(first, set)
  }
  set.add(second)
}

export function buildMusicMap(): MusicMap {
  const acc = new Map<string, NodeAcc>()

  const lib = snapshot()
  for (const track of lib.likes) addNode(acc, track, 2, true)
  for (const track of lib.history) addNode(acc, track, 1)

  // свои плейлисты: совместное появление артистов даёт рёбра даже без жанров
  const coOccurrence: string[][] = []
  for (const summary of playlists.list()) {
    const playlist = playlists.get(summary.id)
    if (!playlist) continue
    const artists: string[] = []
    for (const track of playlist.tracks) {
      addNode(acc, track, 1)
      const name = primaryArtist(track)
      if (name) artists.push(keyOf(name))
    }
    if (artists.length > 1) coOccurrence.push([...new Set(artists)])
  }

  // жанры: только кэш, без сетевых запросов — карта не должна «висеть»
  for (const node of acc.values()) {
    for (const tag of cachedTagsOf(node.name)) {
      node.genreIds.add(tag.id)
      node.genreNames.add(tag.name)
    }
  }

  // оставляем самые «весомые» узлы
  const kept = [...acc.entries()]
    .sort((a, b) => b[1].weight - a[1].weight || a[1].name.localeCompare(b[1].name))
    .slice(0, MAX_NODES)
  const keptIds = new Set(kept.map(([id]) => id))
  const byGenre = new Map<string, string[]>()
  for (const [id, node] of kept) {
    for (const genre of node.genreIds) {
      const list = byGenre.get(genre)
      if (list) list.push(id)
      else byGenre.set(genre, [id])
    }
  }

  const edges = new Map<string, Set<string>>()
  let edgeCount = 0
  const addEdge = (a: string, b: string): void => {
    if (edgeCount >= MAX_EDGES) return
    connect(edges, a, b)
    edgeCount += 1
  }

  for (const ids of byGenre.values()) {
    if (ids.length < 2) continue
    if (ids.length <= GENRE_PAIR_LIMIT) {
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) addEdge(ids[i], ids[j])
      }
    } else {
      // большая группа: кольцо + соседи — связность есть, квадрата нет
      for (let i = 0; i < ids.length; i++) {
        addEdge(ids[i], ids[(i + 1) % ids.length])
        addEdge(ids[i], ids[(i + 2) % ids.length])
      }
    }
  }

  for (const artists of coOccurrence) {
    const ids = artists.filter((id) => keptIds.has(id))
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) addEdge(ids[i], ids[j])
    }
  }

  const nodes: MusicMapNode[] = kept.map(([id, node]) => ({
    id,
    name: node.name,
    coverUrl: node.coverUrl,
    genres: [...node.genreNames],
    weight: node.weight,
    liked: node.liked
  }))

  const pairs: [string, string][] = []
  for (const [a, set] of edges) {
    for (const b of set) pairs.push([a, b])
  }

  return { nodes, edges: pairs, generatedAt: Date.now() }
}

// Shared local evidence. Very large playlists add little information about proximity.
export function musicLinks() {
  const memberships = new Map<string,string[]>()
  for (const summary of playlists.list()) {
    const tracks = playlists.get(summary.id)?.tracks ?? []
    if (tracks.length < 2 || tracks.length > 80) continue
    for (const t of tracks) memberships.set(t.id,[...(memberships.get(t.id) ?? []), 'list:'+summary.id].slice(-6))
  }
  return (t: Track): string[] => {
    const links = [...(memberships.get(t.id) ?? [])]
    if (t.albumId || t.album) links.push('album:'+(t.albumId || primaryArtist(t)+':'+t.album))
    if (t.artistId) links.push('channel:'+t.artistId)
    for (const artist of t.artists ?? []) links.push('artist:'+artist.name)
    return links
  }
}
