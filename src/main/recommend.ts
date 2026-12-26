import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { readJson, writeJson } from './jsonStore'
import { snapshot } from './library'
import { log } from './log'
import type { Section, Track } from './providers/types'
import * as yandex from './providers/yandex'
import * as prefs from './recPrefs'
export { personalHome as localHome, preview } from './homeFeed'

// Optional Yandex sections. Shared library and YouTube recommendations live in homeFeed.
const TTL_MS = 6 * 60 * 60 * 1000
/** S8: неполная сборка (часть секций не собралась) живёт недолго. */
const PARTIAL_TTL_MS = 5 * 60 * 1000
const MIN_LIKES = 15
/** сколько секций «Ещё от …» собирать и сколько в них треков */
const ARTIST_SECTIONS = 2
const ARTIST_TRACKS = 20
const RECENT_DAYS = 45
const FORGOTTEN_DAYS = 90

/** Меняем при изменении формата треков в кэше (например, добавили artistId). */
const CACHE_VERSION = 8

interface Cache {
  v: number
  at: number
  likes: number
  sections: Section[]
  /** S8: сборка была неполной — кэшируем ненадолго и показываем как есть. */
  partial?: boolean
}

function cachePath(): string {
  return path.join(app.getPath('userData'), 'home-rec.json')
}

function readCache(): Cache | null {
  const result = readJson<Partial<Cache>>(cachePath(), {
    fallback: {},
    validate: (value) => {
      const parsed = value as Partial<Cache> | null
      return Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.sections) && parsed.v === CACHE_VERSION)
    }
  })
  // другая версия формата — кэш не наш, просто соберём заново
  if (result.value.v !== CACHE_VERSION || !Array.isArray(result.value.sections)) return null
  return result.value as Cache
}

function writeCache(cache: Cache): void {
  // jsonStore: очередь записей по файлу, уникальный tmp, fsync и `.bak`
  void writeJson(cachePath(), cache)
}

/**
 * Сбрасывает кэш (кнопка «обновить подборку» или изменения в библиотеке).
 *
 * S21: удаляем и `.bak` — иначе `jsonStore.readJson` при отсутствии основного
 * файла валидно подхватывает резервную копию, и кэш «воскресает».
 */
export function invalidate(): void {
  for (const file of [cachePath(), `${cachePath()}.bak`]) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* файла могло не быть */
    }
  }
}

/* --------------------------- профиль пользователя ------------------------- */

interface ArtistStat {
  id: string
  name: string
  likes: number
}
interface AlbumStat {
  id: string
  title: string
  artist: string
  year?: number
  likes: number
}

function bump<T extends { likes: number }>(map: Map<string, T>, key: string, make: () => T): void {
  const cur = map.get(key)
  if (cur) cur.likes++
  else map.set(key, make())
}

/** Артисты и альбомы, которые чаще всего встречаются в лайках. */
async function profile(token: string, likes: Track[]): Promise<{ artists: ArtistStat[]; albums: AlbumStat[] }> {
  const ymLikes = likes.filter((t) => t.provider === 'yandex').slice(0, 200)
  const ids = ymLikes.map((t) => t.id.replace(/^ym:/, ''))
  const artists = new Map<string, ArtistStat>()
  const albums = new Map<string, AlbumStat>()

  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100)
    const meta = await yandex.tracksMeta(token, batch).catch(() => [])
    for (const m of meta) {
      if (m.artistId && m.artistName) {
        bump(artists, m.artistId, () => ({ id: m.artistId as string, name: m.artistName as string, likes: 0 }))
      }
      if (m.albumId && m.albumTitle) {
        bump(albums, m.albumId, () => ({
          id: m.albumId as string,
          title: m.albumTitle as string,
          artist: m.artistName ?? '',
          year: m.year,
          likes: 0
        }))
      }
    }
  }

  return {
    artists: [...artists.values()].sort((a, b) => b.likes - a.likes),
    albums: [...albums.values()].sort((a, b) => b.likes - a.likes)
  }
}

/** Убирает секции, которые пользователь скрыл. Применяется и к кэшу: скрытие
 *  и возврат работают без пересборки подборки. */
export function applyPrefs(sections: Section[]): Section[] {
  const hidden = prefs.hidden()
  if (!hidden.length) return sections
  return sections.filter((s) => !hidden.includes(s.id))
}

/* --------------------- без Яндекса: только свои данные -------------------- */

/**
 * Подборка из того, что уже лежит локально. Нужна, когда Яндекс недоступен:
 * обнаружить новых артистов без API нельзя, но «продолжить» и «давно не
 * слушали» собираются из библиотеки и работают всегда.
 */
export function localSections(): Section[] {
  const lib = snapshot()
  if (lib.likes.length < MIN_LIKES) return []
  const playedAt = lib.playedAt ?? {}
  const sections: Section[] = []
  const used = new Set<string>()

  const resume: Track[] = []
  const seen = new Set<string>()
  for (const t of lib.history) {
    if (!t.playable || seen.has(t.id)) continue
    seen.add(t.id)
    resume.push(t)
    if (resume.length >= 12) break
  }
  if (resume.length >= 4) {
    for (const t of resume) used.add(t.id)
    sections.push({ id: 'rec-resume', title: 'Продолжить слушать', layout: 'list', items: resume })
  }

  const now = Date.now()
  const forgotten = lib.likes
    .filter((t) => {
      if (!t.playable || used.has(t.id)) return false
      const at = playedAt[t.id]
      return !at || now - at > FORGOTTEN_DAYS * 864e5
    })
    .sort(() => Math.random() - 0.5)
    .slice(0, 18)
  if (forgotten.length >= 6) {
    sections.push({ id: 'rec-forgotten', title: 'Давно не слушали', layout: 'list', items: forgotten })
  }

  return sections
}

interface BuildArgs {
  token: string
  force?: boolean
}

export async function build({ token, force }: BuildArgs): Promise<Section[]> {
  const lib = snapshot()
  if (lib.likes.length < MIN_LIKES) return []

  const cached = readCache()
  if (!force && cached) {
    // S8: неполная сборка живёт короткий TTL, полная — 6 часов.
    const ttl = cached.partial ? PARTIAL_TTL_MS : TTL_MS
    const fresh = Date.now() - cached.at < ttl
    // библиотека заметно изменилась — подборку стоит пересобрать
    const sameLibrary = Math.abs(cached.likes - lib.likes.length) < 10
    if (fresh && sameLibrary) return cached.sections
  }

  const { sections, partial } = await compose(token, lib.likes, lib.playedAt ?? {})
  // S8: пустую/частичную сборку не кэшируем на 6 часов — после сбоя сети
  // главная оставалась урезанной без ошибки и без быстрого ретрая.
  if (sections.length) {
    if (partial) log('recommend: неполная сборка главной — короткий TTL', sections.length)
    writeCache({ v: CACHE_VERSION, at: Date.now(), likes: lib.likes.length, sections, partial })
  }
  return sections
}

async function compose(
  token: string,
  likes: Track[],
  playedAt: Record<string, number>
): Promise<{ sections: Section[]; partial: boolean }> {
  const now = Date.now()
  const likedIds = new Set(likes.map((t) => t.id))
  const recentIds = new Set(
    Object.entries(playedAt)
      .filter(([, at]) => now - at < RECENT_DAYS * 864e5)
      .map(([id]) => id)
  )
  const used = new Set<string>()
  const sections: Section[] = []
  // S8: признак неполной сборки — чтобы не кэшировать урезанную главную на 6 ч.
  let partial = false

  const push = (
    id: string,
    title: string,
    items: Track[],
    extra?: Pick<Section, 'subtitle' | 'coverUrl' | 'albums'>
  ): void => {
    if (!items.length) return
    for (const t of items) used.add(t.id)
    sections.push({ id, title, layout: 'list', items, ...extra })
  }

  /** Свежие для пользователя треки: не лайкнутые, не игранные недавно, не занятые. */
  const fresh = (list: Track[], min: number, limit: number): Track[] => {
    const out: Track[] = []
    for (const t of list) {
      if (!t.playable || used.has(t.id) || likedIds.has(t.id) || recentIds.has(t.id)) continue
      if (out.some((x) => x.id === t.id)) continue
      out.push(t)
      if (out.length >= limit) break
    }
    return out.length >= min ? out : []
  }

  const { artists, albums } = await profile(token, likes).catch(() => ({ artists: [], albums: [] }))
  // Профиль по яндекс-лайкам не собрался — главная будет неполной.
  const hasYmLikes = likes.some((t) => t.provider === 'yandex')
  if (hasYmLikes && !artists.length) partial = true

  const topArtists = artists.filter((a) => a.likes >= 2).slice(0, ARTIST_SECTIONS)
  const artistSections = await Promise.allSettled(
    topArtists.map((a) => yandex.artistPage(token, a.id))
  )
  let artistPushed = 0
  for (const res of artistSections) {
    if (res.status !== 'fulfilled') continue
    const page = res.value
    const items = fresh(page.tracks, 5, ARTIST_TRACKS)
    if (items.length) {
      push(`rec-artist-${page.id}`, `Ещё от ${page.title}`, items, {
        subtitle: page.subtitle,
        coverUrl: page.coverUrl,
        albums: (page.albums ?? []).filter((a) => a.coverUrl).slice(0, 6)
      })
      artistPushed += 1
    }
  }
  if (topArtists.length && !artistPushed) partial = true

  const topAlbums = albums.filter((a) => a.likes >= 2).slice(0, 1)
  const albumSections = await Promise.allSettled(
    topAlbums.map(async (a) => ({
      a,
      tracks: await yandex.albumTracks(token, a.id).catch(() => [] as Track[])
    }))
  )
  let albumPushed = 0
  for (const res of albumSections) {
    if (res.status !== 'fulfilled') continue
    const items = fresh(res.value.tracks, 4, 20)
    if (items.length) {
      push(`rec-album-${res.value.a.id}`, `Альбом «${res.value.a.title}»`, items, {
        subtitle: [res.value.a.artist, res.value.a.year].filter(Boolean).join(' · '),
        coverUrl: res.value.tracks[0]?.coverUrl
      })
      albumPushed += 1
    }
  }
  if (topAlbums.length && !albumPushed) partial = true

  return { sections, partial }
}
