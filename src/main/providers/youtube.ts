/**
 * Провайдер YouTube.
 *
 * Разделение обязанностей (проверено спайками):
 *  - метаданные и лента  — youtubei.js (браузить умеет, ссылки на звук нет);
 *  - поиск              — yt-dlp flat (быстро, отдаёт длительность и канал);
 *  - аудио-URL          — быстрый InnerTube (IOS) с fallback на yt-dlp.
 */
import type { Innertube } from 'youtubei.js'
import path from 'node:path'
import { app } from 'electron'
import { ytFormats, ytSearch } from '../ytdlp'
import { probeStream, registerStreamFallback } from '../audioProxy'
import { fastAudio } from '../fastStream'
import { log } from '../log'
import { ErrorCodes, ProviderError } from '../errors'
import { readJson, writeJson } from '../jsonStore'
import { LruCache, ttlFromExpire } from '../../shared/lru'
import { dedupeBy, depthFor, paginate } from '../../shared/paginate'
import type { ResolvedStream, Section, Track } from '../../shared/types'

let clientPromise: Promise<Innertube> | null = null
/**
 * 4.4: кэш ссылок ограничен LRU, а не растёт до перезапуска. Записи хранят
 * собственный `expires` (он может быть меньше TTL: googlevideo присылает
 * `expire=` в URL), поэтому TTL самого кэша не задаём — протухание проверяет
 * `cacheEntry()`.
 */
const streamCache = new LruCache<{ stream: ResolvedStream; expires: number }>({ max: 240 })
const CACHE_TTL = 4 * 60 * 60_000

/* ---------- переживающий перезапуск кэш ссылок ---------- */
let cacheLoaded = false
let cacheSaveTimer: ReturnType<typeof setTimeout> | null = null

function cacheFile(): string {
  return path.join(app.getPath('userData'), 'yt-streams-v2.json')
}

function loadStreamCache(): void {
  if (cacheLoaded) return
  cacheLoaded = true
  try {
    const saved = readJson<Record<string, { stream: ResolvedStream; expires: number }>>(cacheFile(), {
      fallback: {}
    }).value
    const now = Date.now()
    for (const [id, item] of Object.entries(saved)) {
      if (!item?.stream?.url || typeof item.expires !== 'number' || item.expires <= now + 30_000) continue
      streamCache.set(id, item)
    }
    if (streamCache.size > 120) {
      const sorted = streamCache
        .entries()
        .sort((a, b) => b[1].expires - a[1].expires)
        .slice(0, 120)
      streamCache.clear()
      for (const [id, item] of sorted) streamCache.set(id, item)
    }
  } catch {
    /* первый запуск или битый файл */
  }
}

function saveStreamCacheSoon(): void {
  if (cacheSaveTimer) clearTimeout(cacheSaveTimer)
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null
    try {
      const now = Date.now()
      const data: Record<string, { stream: ResolvedStream; expires: number }> = {}
      for (const [id, item] of streamCache.entries()) {
        if (item.expires > now + 30_000) data[id] = item
      }
      // атомарная запись через общий helper: обрезанный файл кэша больше не
      // образуется, если приложение закрыть в момент сериализации
      void writeJson(cacheFile(), data)
    } catch {
      /* кэш не критичен */
    }
  }, 800)
}

/** Живая запись кэша или null, если ссылка уже протухла. */
function cacheEntry(trackId: string): { stream: ResolvedStream; expires: number } | null {
  const hit = streamCache.get(trackId)
  if (!hit) return null
  if (hit.expires <= Date.now() + 1_000) {
    streamCache.delete(trackId)
    return null
  }
  return hit
}


async function client(): Promise<Innertube> {
  if (!clientPromise) {
    clientPromise = import('youtubei.js').then(({ Innertube }) =>
      Innertube.create({ retrieve_player: false, lang: 'ru', location: 'RU' })
    )
  }
  return clientPromise
}

/* ------------------------------- утилиты -------------------------------- */

function text(v: unknown): string {
  if (!v) return ''
  const t = v as { toString?: () => string; text?: string }
  if (typeof t.toString === 'function') {
    try {
      return t.toString()
    } catch {
      /* ignore */
    }
  }
  return t.text ?? ''
}

/** Достаёт самую крупную картинку из любой формы, которую отдаёт парсер. */
function image(node: unknown, depth = 0): string | undefined {
  if (!node || typeof node !== 'object' || depth > 3) return undefined
  const obj = node as Record<string, unknown>
  const list = (obj.thumbnails ?? obj.thumbnail) as unknown
  if (Array.isArray(list)) {
    const urls = list
      .map((t) => (t && typeof t === 'object' ? ((t as { url?: string }).url as string) : undefined))
      .filter((u): u is string => typeof u === 'string')
    if (urls.length) return urls[urls.length - 1]
    for (const t of list) {
      const nested = image(t, depth + 1)
      if (nested) return nested
    }
  } else if (list && typeof list === 'object') {
    const nested = image(list, depth + 1)
    if (nested) return nested
  }
  return undefined
}

function parseClock(s: string): number | null {
  if (!s.includes(':')) return null
  const parts = s.split(':').map((p) => Number(p.replace(/\D/g, '')))
  if (parts.some((n) => !Number.isFinite(n))) return null
  return parts.reduce((acc, n) => acc * 60 + n, 0) || null
}

/**
 * Длительность приходит в разных видах: у строк поиска это «3:45», у
 * MusicResponsiveListItem — объект `{ text: '3:45', seconds: 225 }`.
 * Раньше объект превращался в строку «[object Object]», и все длительности
 * на страницах артиста/альбома оставались пустыми.
 */
function parseDuration(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null
  if (v && typeof v === 'object') {
    const sec = (v as { seconds?: unknown }).seconds
    if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) return Math.round(sec)
    const t = (v as { text?: unknown }).text
    return typeof t === 'string' ? parseClock(t) : null
  }
  if (typeof v === 'string') return parseClock(v)
  return null
}

const PLAYABLE = new Set(['song', 'video'])

/** Пользовательские переделки: даже на верифицированном канале это не «оригинал». */
export const DERIVATIVE_TITLE =
  /(slowed|reverb|nightcore|sped\s*up|speed\s*up|8d|cover|karaoke|instrumental|lyrics?|mashup|bootleg|remix|ремикс|кавер|караоке|замедлен|ускорен|реверб|реакц|смотрит|обзор|разбор|подкаст|интервью|react)/i

function looksOfficial(title: string, channel: string, verified: boolean): boolean {
  if (DERIVATIVE_TITLE.test(`${title} ${channel}`)) return false
  const name = channel.trim().toLowerCase()
  if (verified) return true
  return /-\s*topic$/i.test(name) || /vevo$/i.test(name)
}

type ParserItem = Record<string, unknown>

function toTrack(item: ParserItem): Track | null {
  const id = typeof item.id === 'string' ? item.id : ''
  const title = text(item.title)
  if (!id || !title) return null
  const kind = String(item.item_type ?? 'song') as Track['kind']
  const artists = Array.isArray(item.artists)
    ? (item.artists as { name?: string }[]).map((a) => a.name).filter(Boolean).join(', ')
    : ''
  const uploader = typeof item.author === 'string' ? item.author : ''
  const album = text((item.album as { name?: string } | undefined)?.name)
  return {
    id: `yt:${id}`,
    provider: 'youtube',
    title,
    artist: artists || uploader || text(item.subtitle).split('•')[0].trim() || 'YouTube',
    album: album || undefined,
    durationSec: parseDuration(item.duration),
    coverUrl: image(item),
    kind,
    subtitle: text(item.subtitle) || undefined,
    playable: PLAYABLE.has(kind)
  }
}

/**
 * S1: элемент списка YouTube Music узнаём по ФОРМЕ, а не по
 * `constructor?.name`. Раньше здесь было сравнение с `MusicResponsiveListItem` /
 * `MusicTwoRowItem`: после обновления youtubei.js имена классов менялись или
 * минифицировались, и каталог/поиск/страницы молча становились пустыми.
 *
 * Признаки формы, которые реально используются:
 *  - `item_type` (song/video/album/artist/playlist);
 *  - `video_id`/`id` + `title`/`name`;
 *  - `flex_columns` — колонки карточки.
 */
function looksLikeMusicItem(node: Record<string, unknown>): boolean {
  const itemType = typeof node.item_type === 'string' ? node.item_type : ''
  const hasVideo = typeof node.video_id === 'string' && node.video_id.length > 0
  const hasFlex = Array.isArray(node.flex_columns)
  const named = typeof node.name === 'string' || typeof node.title === 'string'
  // Основные признаки строки/карточки каталога: video_id + колонки.
  if (hasVideo && (hasFlex || itemType)) return true
  if (!itemType) return false
  if (hasFlex) return true
  return named && (typeof node.id === 'string' || typeof node.playlist_id === 'string')
}

/** Обходит дерево ответа и вытаскивает все элементы списков музыки. */
function collectItems(node: unknown, out: ParserItem[] = [], depth = 0): ParserItem[] {
  if (!node || typeof node !== 'object' || depth > 12) return out
  if (Array.isArray(node)) {
    for (const n of node) collectItems(n, out, depth + 1)
    return out
  }
  const obj = node as Record<string, unknown>
  if (looksLikeMusicItem(obj)) {
    out.push(obj as ParserItem)
    return out
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') collectItems(v, out, depth + 1)
  }
  return out
}

/* ------------------------------- методы --------------------------------- */

/** Поиск сразу в трёх разрезах YouTube Music: треки, альбомы, артисты. */
export interface YmPlaylistRef {
  id: string
  title: string
  subtitle?: string
  coverUrl?: string
}

export interface YmSearchAll {
  tracks: Track[]
  albums: YmAlbumRef[]
  artists: YmArtistRef[]
  playlists: YmPlaylistRef[]
}

/*
 * S22: короткий кэш поиска по нормализованному запросу. Каждый поиск — это
 * четыре InnerTube-запроса; при переходах «Главная ↔ поиск» они повторялись.
 */
const SEARCH_ALL_TTL = 5 * 60_000
const searchAllCache = new LruCache<YmSearchAll>({ max: 60, ttlMs: SEARCH_ALL_TTL })

function normalizeQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
}

function emptySearchAll(): YmSearchAll {
  return { tracks: [], albums: [], artists: [], playlists: [] }
}

/** S1: счётчики распознанных элементов — чтобы пустая выдача не была «тихой». */
function logParser(kind: string, query: string, counters: Record<string, number>): void {
  log('yt parser:', kind, `query=${query}`, JSON.stringify(counters))
}

export async function musicSearchAll(query: string): Promise<YmSearchAll> {
  const q = query.trim()
  if (!q) return emptySearchAll()
  const key = normalizeQuery(q)
  const cached = searchAllCache.get(key)
  if (cached) return cached
  const yt = await client()
  // S1: ошибки по типам поиска не глотаем молча — считаем их и пишем в лог.
  let failed = 0
  const attempt = <T,>(job: Promise<T>): Promise<T | null> =>
    job.catch((e: unknown) => {
      failed += 1
      log('yt parser: запрос поиска не удался', e instanceof Error ? e.message.slice(0, 160) : String(e))
      return null
    })
  const [songs, albums, artists, playlists] = await Promise.all([
    attempt(yt.music.search(q, { type: 'song' })),
    attempt(yt.music.search(q, { type: 'album' })),
    attempt(yt.music.search(q, { type: 'artist' })),
    attempt(yt.music.search(q, { type: 'playlist' }))
  ])
  // Ни один раздел не ответил — это сбой источника, а не «ничего не найдено».
  if (failed === 4) {
    throw new ProviderError(
      ErrorCodes.PARSER,
      'YouTube Music временно недоступен: не ответил ни один раздел поиска'
    )
  }
  const rawSongs = collectItems(songs)
  const rawAlbums = collectItems(albums)
  const rawArtists = collectItems(artists)
  const rawPlaylists = collectItems(playlists)
  const tracks = dedupe(
    rawSongs
      .map((item) => musicTrack(item, undefined, { artist: undefined, artistId: undefined }))
      .filter((t): t is Track => t !== null && t.playable)
  ).slice(0, 24)
  const albumRefs = dedupe(
    rawAlbums
      .map(albumRefOf)
      .filter((a): a is YmAlbumRef => a !== null)
  ).slice(0, 12)
  const artistRefs = dedupe(
    rawArtists
      .map(artistRefOf)
      .filter((a): a is YmArtistRef => a !== null)
  ).slice(0, 12)
  const playlistRefs = dedupe(
    rawPlaylists
      .map(playlistRefOf)
      .filter((p): p is YmPlaylistRef => p !== null)
  ).slice(0, 12)
  const counters = {
    songsRaw: rawSongs.length,
    songs: tracks.length,
    albums: albumRefs.length,
    artists: artistRefs.length,
    playlists: playlistRefs.length,
    failed
  }
  // Пишем только деградацию: в норме поиск не должен засорять лог.
  if (!tracks.length && !albumRefs.length && !artistRefs.length && !playlistRefs.length) {
    logParser('пустая выдача поиска', q, counters)
  } else if (rawSongs.length && !tracks.length) {
    logParser('строки песен не распознаны', q, counters)
  }
  const result: YmSearchAll = { tracks, albums: albumRefs, artists: artistRefs, playlists: playlistRefs }
  searchAllCache.set(key, result)
  return result
}

/**
 * Быстрый поиск песен для импорта: один InnerTube-запрос вместо процесса yt-dlp.
 * Возвращает только песенные строки YouTube Music (не видео/плейлисты).
 */
export async function importSearch(query: string, limit = 8): Promise<Track[]> {
  const q = query.trim()
  if (!q) return []
  try {
    const yt = await client()
    const res = (await yt.music.search(q, { type: 'song' })) as unknown as ParserItem[]
    const tracks = dedupe(
      collectItems(res)
        .map((item) => musicTrack(item))
        .filter((t): t is Track => t !== null && t.playable)
    )
    return tracks.slice(0, Math.max(1, limit))
  } catch (e) {
    log('yt import search: ошибка InnerTube', query, e instanceof Error ? e.message.slice(0, 160) : String(e))
    throw e
  }
}

function playlistRefOf(item: ParserItem): YmPlaylistRef | null {
  const id = typeof item.id === 'string' ? item.id : ''
  const title = text(item.title) || text(item.name)
  if (!id || !title) return null
  if (String(item.item_type ?? '') !== 'playlist' && !id.startsWith('VL')) return null
  return {
    id,
    title,
    subtitle: text(item.subtitle) || undefined,
    coverUrl: bigCover(coverOf(item))
  }
}

/** Открывает плейлист YouTube Music по id из поиска (обычно VLPL…). */
export async function musicPlaylist(id: string): Promise<{
  id: string
  title: string
  subtitle: string
  coverUrl?: string
  tracks: Track[]
}> {
  const yt = await client()
  const page = (await yt.music.getPlaylist(id)) as unknown as ParserItem
  const header = (page.header ?? {}) as ParserItem
  const title = text(header.title) || text(page.title) || 'Плейлист'
  const subtitle = text(header.subtitle) || 'Плейлист YouTube Music'
  const tracks = dedupe(
    collectItems(page)
      .map((item) => musicTrack(item))
      .filter((t): t is Track => t !== null && t.playable)
  )
  return {
    id,
    title,
    subtitle,
    coverUrl: bigCover(coverOf(header)) ?? bigCover(coverOf(page)),
    tracks
  }
}

/* ----------------------- ссылки из буфера обмена ------------------------ */

/** Первый `browseId` в ответе InnerTube (для `/navigation/resolve_url`). */
function firstBrowseId(node: unknown, depth = 0): string | null {
  if (!node || typeof node !== 'object' || depth > 10) return null
  const obj = node as Record<string, unknown>
  if (typeof obj.browseId === 'string' && obj.browseId) return obj.browseId
  for (const value of Object.values(obj)) {
    const found = firstBrowseId(value, depth + 1)
    if (found) return found
  }
  return null
}

/**
 * Трек по id видео — для ссылок, вставленных в поиск.
 *
 * Метаданные берём из `getBasicInfo` (дешёвый запрос без ссылок на звук):
 * название, канал, длительность и обложку. Плеер потом сам разрешит поток.
 */
export async function videoTrack(videoId: string): Promise<Track> {
  const yt = await client()
  const info = await yt.getBasicInfo(videoId)
  const basic = (info.basic_info ?? {}) as unknown as Record<string, unknown>
  const title = text(basic.title) || 'Видео YouTube'
  const artist = text(basic.author)
  const duration = typeof basic.duration === 'number' && basic.duration > 0 ? basic.duration : null
  const thumbnails = basic.thumbnail ?? basic.thumbnails
  return {
    id: `yt:${videoId}`,
    provider: 'youtube',
    title,
    artist,
    artistId: text(basic.channel_id) || undefined,
    durationSec: duration,
    coverUrl: bigCover(image({ thumbnails })),
    kind: 'video',
    playable: true
  }
}

/**
 * id канала по ссылке или `@handle`: InnerTube сам разрешает любой URL
 * (`/navigation/resolve_url`), поэтому не нужно угадывать формат ссылки.
 */
export async function channelIdOf(url: string): Promise<string | null> {
  const yt = await client()
  const res = (await yt.actions.execute('/navigation/resolve_url', { url })) as unknown
  const data = (res as { data?: unknown }).data ?? res
  const browseId = firstBrowseId(data)
  return browseId && looksLikeChannel(browseId) ? browseId : null
}

/**
 * id альбома (`MPREb…`) по аудио-плейлисту альбома (`OLAK5uy…`).
 *
 * Так делится альбом из YouTube Music: в ссылке нет id альбома, но первый же
 * элемент плейлиста несёт ссылку на настоящую страницу альбома.
 */
export async function albumIdOfPlaylist(playlistId: string): Promise<string | null> {
  const yt = await client()
  const page = (await yt.music.getPlaylist(playlistId)) as unknown as { contents?: unknown[] }
  for (const item of page.contents ?? []) {
    const album = (item as { album?: { id?: unknown } }).album
    const id = album && typeof album.id === 'string' ? album.id : ''
    if (id.startsWith('MPREb_')) return id
  }
  return null
}

/** S22: «Обзор» кэшируем на 10 минут; force сбрасывает (кнопка «обновить»). */
const EXPLORE_TTL = 10 * 60_000
const exploreCache = new LruCache<Section[]>({ max: 4, ttlMs: EXPLORE_TTL })

/** Лента «Обзор»: Новые альбомы и синглы / В тренде / Новые клипы. */
export async function explore(force = false): Promise<Section[]> {
  if (force) exploreCache.clear()
  const cached = exploreCache.get('home')
  if (cached) return cached
  const yt = await client()
  const res = (await yt.music.getExplore()) as unknown as { sections?: ParserItem[] }
  const sections: Section[] = []
  for (const [i, raw] of (res.sections ?? []).entries()) {
    const carousel = raw as unknown as { header?: unknown; contents?: unknown[] }
    const title = text((carousel.header as { title?: unknown } | undefined)?.title)
    const items = (carousel.contents ?? [])
      .map((c) => toTrack(c as ParserItem))
      .filter((t): t is Track => t !== null)
    if (!items.length || !title) continue
    const layout: Section['layout'] = items.some((t) => t.playable) && items[0].kind === 'song' ? 'list' : 'grid'
    sections.push({ id: `explore-${i}`, title, layout, items })
  }
  // S1: пустой/нераспознанный «Обзор» — это деградация источника, а не
  // «на главной просто нет рекомендаций». Логируем счётчики и сообщаем наверх.
  if (!sections.length) {
    logParser('пустой Обзор', '', {
      sections: Array.isArray(res.sections) ? res.sections.length : 0
    })
    throw new ProviderError(ErrorCodes.PARSER, 'YouTube Music не отдал ленту «Обзор»')
  }
  exploreCache.set('home', sections)
  return sections
}

/**
 * Каналы и плейлисты иногда попадают в выдачу поиска: у них id вида UC…/PL…,
 * и yt-dlp такой «трек» играть откажется. Помечаем их сразу, чтобы UI не звал
 * заведомо битую ссылку.
 */
function looksLikeChannel(id: string): boolean {
  return id.startsWith('UC') || id.startsWith('PL') || id.startsWith('RD') || id.length !== 11
}

/**
 * Поиск. yt-dlp отдаёт аккуратные длительность/канал без лишних запросов.
 *
 * 4.2: раньше здесь стоял жёсткий потолок `limit + 8 <= 40`, поэтому
 * `searchMore(query, 40, 20)` (там запрашивалось `min(100, start+size+10)`)
 * получал те же 40 записей и `slice(40, 60)` всегда был пустым. Теперь поиск
 * «глубокий»: запрашиваем столько, сколько просят пагинаторы, но не больше
 * SEARCH_MAX и кэшируем полный список — тогда догрузка за краем отдаётся из
 * кэша без нового запуска yt-dlp, а order сохраняется как у источника.
 */
const SEARCH_MAX = 120
const SEARCH_CACHE_TTL = 10 * 60_000
const searchCache = new LruCache<{ depth: number; tracks: Track[] }>({
  max: 60,
  ttlMs: SEARCH_CACHE_TTL
})

async function searchDeep(query: string, depth: number, signal?: AbortSignal): Promise<Track[]> {
  // Кэш по запросу, а не по глубине: если уже лежит выдача не короче нужной,
  // повторный yt-dlp не запускаем (иначе догрузка страницы N+1 стоила бы процесса).
  const cached = searchCache.get(query)
  if (cached && cached.depth >= depth) return cached.tracks

  const raw = await ytSearch(query, depth, signal)
  const tracks = raw
    .filter((e) => !e.isLive && (e.duration == null || e.duration <= 20 * 60))
    .map((e) => ({
      id: `yt:${e.id}`,
      provider: 'youtube' as const,
      title: e.title,
      artist: e.uploader || 'YouTube',
      durationSec: e.duration,
      coverUrl: e.thumbnail ?? undefined,
      kind: 'song' as const,
      playable: !e.isLive && !looksLikeChannel(e.id),
      plays: e.views ?? undefined,
      verified: e.verified,
      official: looksOfficial(e.title, e.uploader, e.verified)
    }))
  searchCache.set(query, { depth, tracks })
  return tracks
}

/** S4: необязательный `signal` — поиск тоже должен отменяться при смене трека. */
export async function search(query: string, limit = 24, signal?: AbortSignal): Promise<Track[]> {
  const want = Math.max(1, Math.floor(limit) || 1)
  const tracks = await searchDeep(query, depthFor(0, want, want, SEARCH_MAX), signal)
  return tracks.slice(0, want)
}

/**
 * Страница поиска от `offset`. Нужна `searchMore`, которая раньше резала
 * результат по `slice(offset, offset+size)` из заведомо короткого списка.
 * Здесь же гарантируется, что при нехватке глубины список дозапрашивается,
 * а не молча обрезается; дубли по id выкидываются.
 */
export async function searchPage(
  query: string,
  offset: number,
  size: number
): Promise<{ items: Track[]; hasMore: boolean }> {
  const start = Math.max(0, Math.floor(offset) || 0)
  const want = Math.max(1, Math.floor(size) || 20)
  let depth = depthFor(start, want, want, SEARCH_MAX)
  for (;;) {
    const all = dedupeBy(await searchDeep(query, depth), (track) => track.id)
    const page = paginate(all, start, want, depth)
    // Упёрлись в собственный потолок глубины и выдача не кончилась — берём глубже.
    if (!page.hasMore || depth >= SEARCH_MAX || all.length < depth) return page
    depth = Math.min(SEARCH_MAX, depth * 2)
  }
}

export function videoIdOf(trackId: string): string {
  return trackId.startsWith('yt:') ? trackId.slice(3) : trackId
}

/**
 * Разрешает ссылку на звук с кэшем на несколько часов, чтобы повторный запуск не дёргал yt-dlp.
 * Параллельные запросы на один трек (прогрев следующего + ручное переключение)
 * ждут один запуск, а не запускают yt-dlp дважды.
 */
const resolving = new Map<string, Promise<ResolvedStream>>()

/**
 * Ограничиваем число одновременных yt-dlp. Без этого прогрев следующих
 * треков конкурирует с текущим за CPU и сеть и делает старт медленнее.
 * Задачи с высоким приоритетом (то, что пользователь нажал) идут первыми.
 */
const MAX_RESOLVES = 3
let activeResolves = 0
interface ResolveTask {
  priority: number
  run: () => Promise<void>
  /** Ключ задачи (id трека или URL) — по нему задачу можно снять из очереди. */
  key?: string
  /** Отклоняет ожидающего, если задачу сняли до запуска. */
  cancel?: () => void
}
const resolveQueue: ResolveTask[] = []

function pumpResolves(): void {
  while (activeResolves < MAX_RESOLVES && resolveQueue.length) {
    const task = resolveQueue.shift()!
    activeResolves += 1
    void task
      .run()
      .catch(() => undefined)
      .finally(() => {
        activeResolves -= 1
        pumpResolves()
      })
  }
}

function withResolveSlot<T>(priority: number, fn: () => Promise<T>, key?: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError(ErrorCodes.ABORTED, 'resolve отменён'))
      return
    }
    // S4: отмена должна снимать задачу ИЗ ОЧЕРЕДИ, а не ждать, пока она
    // начнётся: иначе слот MAX_RESOLVES освобождается только после запуска.
    const onAbort = (): void => {
      const at = resolveQueue.indexOf(task)
      if (at >= 0) resolveQueue.splice(at, 1)
      reject(new ProviderError(ErrorCodes.ABORTED, 'resolve отменён'))
    }
    const task: ResolveTask = {
      priority,
      key,
      run: async () => {
        signal?.removeEventListener('abort', onAbort)
        try {
          resolve(await fn())
        } catch (e) {
          reject(e)
        }
      }
    }
    task.cancel = onAbort
    signal?.addEventListener('abort', onAbort, { once: true })
    const at = resolveQueue.findIndex((t) => t.priority < priority)
    if (at < 0) resolveQueue.push(task)
    else resolveQueue.splice(at, 0, task)
    pumpResolves()
  })
}

/**
 * 4.5: снимает ещё не начатую задачу резолва. Нужно, когда трек уже играет с
 * другого источника (Яндекс выиграл гонку) и держать слот под YouTube незачем.
 * Уже запущенную задачу не трогаем: она наполнит кэш, и следующий запуск
 * этого трека будет мгновенным.
 */
export function cancelPendingResolve(key: string): boolean {
  const at = resolveQueue.findIndex((t) => t.key === key)
  if (at < 0) return false
  const [task] = resolveQueue.splice(at, 1)
  task?.cancel?.()
  return true
}

/**
 * Проверяет кандидатов параллельно, но не отдаёт первый случайный живой:
 * после первого успеха даём 300 мс, чтобы более качественный вариант
 * (m4a 129 вместо m4a 48) успел ответить. Кандидаты уже отсортированы.
 *
 * 4.5: с отменой. Раньше проигравшие probeStream продолжали висеть до своего
 * таймаута (1,2 с × N кандидатов × каждый клиент), и обо всех дедлайнах
 * ссылки проверялись даже тогда, когда ответ уже был. Теперь выбор сделан —
 * живые проверки гасятся сразу.
 */
async function pickCandidate(
  candidates: Awaited<ReturnType<typeof ytFormats>>,
  signal?: AbortSignal
): Promise<(typeof candidates)[number] | null> {
  return new Promise((resolve) => {
    const good: boolean[] = Array.from({ length: candidates.length }, () => false)
    let left = candidates.length
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const local = new AbortController()
    const cancel = (): void => {
      local.abort()
      signal?.removeEventListener('abort', cancel)
    }
    if (signal?.aborted) local.abort()
    else signal?.addEventListener('abort', cancel, { once: true })
    if (!candidates.length) {
      resolve(null)
      return
    }
    const finish = (): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      const at = good.findIndex(Boolean)
      const best = at >= 0 ? candidates[at] : null
      // Всё, что ещё проверяется, больше не нужно: либо есть победитель,
      // либо их все уже отсортировали как мёртвые.
      cancel()
      resolve(best)
    }
    candidates.forEach((c, i) => {
      void probeStream(c.url, 8 * 1024, 1200, local.signal)
        .then((ok) => {
          if (done) return
          if (ok) {
            good[i] = true
            // Если первым ответил низкобитрейтный вариант (48 kbps), даём
            // больше времени нормальному 129 kbps. Для нормального качества
            // лишняя пауза не нужна.
            const low = (candidates[i].abr ?? 0) < 96
            if (!timer) timer = setTimeout(finish, low ? 800 : 250)
          }
        })
        .finally(() => {
          left -= 1
          if (left === 0) finish()
        })
    })
  })
}

async function resolveSlow(
  videoId: string,
  trackId: string,
  signal?: AbortSignal,
  priority = 1
): Promise<ResolvedStream> {
  // Первый клиент — обычный web. Если все его узлы мертвы, пробуем
  // альтернативные клиенты: они получают другой набор CDN-адресов.
  const clients: (string | undefined)[] = [undefined, 'web_safari', 'tv']
  // S4: приоритет yt-dlp: пользовательский резолв (priority > 0) важнее прогрева.
  const ytdlpPriority = priority > 0 ? 0 : 1
  for (const client of clients) {
    if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'resolve отменён')
    try {
      const t0 = Date.now()
      const candidates = await ytFormats(videoId, client, signal, ytdlpPriority)
      log('yt candidates', videoId, client || 'default', candidates.length, Date.now() - t0 + 'ms')
      if (!candidates.length) continue
      const best = await pickCandidate(candidates, signal)
      if (!best) {
        log('yt all dead', videoId, client || 'default')
        continue
      }
      const stream: ResolvedStream = {
        url: best.url,
        mime: best.ext === 'webm' ? 'audio/webm' : best.ext === 'mp4' || best.ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
        bitrateKbps: best.abr ? Math.round(best.abr) : undefined,
        codec: best.acodec || undefined,
        sampleRate: best.asr ?? undefined,
        channels: best.channels ?? undefined,
        ttlMs: CACHE_TTL,
        source: 'youtube',
        videoId
      }
      log(
        'yt pick',
        videoId,
        client || 'default',
        best.formatId,
        best.ext,
        best.abr ?? '',
        new URL(best.url).hostname
      )
      rememberStream(trackId, stream)
      return stream
    } catch (e) {
      if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'resolve отменён')
      log('yt resolve err', videoId, client || 'default', e instanceof Error ? e.message.slice(0, 140) : String(e))
    }
  }
  throw new ProviderError(ErrorCodes.YTDLP, 'Не удалось получить рабочий поток')
}

const fastFallbackPending = new Map<string, Promise<ResolvedStream>>()

/** Старые записи кэша 0.6.2 не имели флага fast — узнаём IOS-ссылку по c=IOS. */
function isFastUrl(url: string): boolean {
  try {
    return new URL(url).searchParams.get('c') === 'IOS'
  } catch {
    return false
  }
}

/**
 * Быстрая IOS-ссылка отдаёт только первый МиБ. Параллельно с её
 * воспроизведением добываем полный yt-dlp-URL и отдаём его прокси:
 * первые 60 секунд идут с быстрой ссылки, дальше — без паузы и без
 * перезапуска трека с полной.
 */
function startFastFallback(videoId: string, trackId: string, fastUrl: string): void {
  let slow = fastFallbackPending.get(trackId)
  if (!slow) {
    // Полный поток нужен и после завершения быстрого resolve. Ограничиваем
    // ожидание очереди и всех клиентов одним независимым таймером.
    const signal = AbortSignal.timeout(15_000)
    slow = withResolveSlot(1, () => resolveSlow(videoId, trackId, signal, 1), trackId, signal)
    fastFallbackPending.set(trackId, slow)
    void slow
      .catch((e) => log('fast fallback err', videoId, e instanceof Error ? e.message.slice(0, 120) : String(e)))
      .finally(() => fastFallbackPending.delete(trackId))
  }
  registerStreamFallback(fastUrl, slow.then((s) => s.url))
}

/** Оборачивает промис отменой: fastAudio не принимает сигнал, но задерживать слот нельзя. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new ProviderError(ErrorCodes.ABORTED, 'resolve отменён'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ProviderError(ErrorCodes.ABORTED, 'resolve отменён'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )
  })
}

/**
 * S4: необязательные `priority`/`signal`. `signal` доходит до yt-dlp (через
 * resolveSlow → ytFormats), снимает задачу из очереди и освобождает слот
 * MAX_RESOLVES на любом пути — включая отмену и таймаут.
 */
export async function resolveStream(
  trackId: string,
  fresh = false,
  priority = 1,
  signal?: AbortSignal
): Promise<ResolvedStream> {
  loadStreamCache()
  // 4.5/4.11: fresh означает «ссылка протухла» (403/410) — старая запись в
  // кэше заведомо не годится, иначе пере-резолв вернул бы ту же ссылку.
  if (fresh) streamCache.delete(trackId)
  if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'resolve отменён')
  const cached = cacheEntry(trackId)
  if (cached) {
    // Старая быстрая ссылка в кэше: полный URL мог не успеть сохраниться.
    if ((cached.stream.fast || isFastUrl(cached.stream.url)) && !fresh) {
      startFastFallback(videoIdOf(trackId), trackId, cached.stream.url)
    }
    log('yt cache', videoIdOf(trackId))
    return cached.stream
  }
  const full = fastFallbackPending.get(trackId)
  if (fresh && full) return abortable(full, signal)
  const pending = resolving.get(trackId)
  if (pending) {
    try {
      return await abortable(pending, signal)
    } catch (e) {
      // У прогрева короче дедлайн. Его отмена не отменяет ручной запуск.
      if (priority <= 0 || signal?.aborted || !(e instanceof ProviderError) || e.code !== ErrorCodes.ABORTED) throw e
      const newer = resolving.get(trackId)
      if (newer && newer !== pending) return abortable(newer, signal)
    }
  }

  const job = withResolveSlot(priority, async () => {
    const videoId = videoIdOf(trackId)

    // Быстрый InnerTube-путь только для интерактивного запроса. Прогрев
    // очереди остаётся на yt-dlp, чтобы не плодить фоновые процессы.
    if (!fresh && priority > 0) {
      const fast = await abortable(fastAudio(videoId, 1200), signal)
      if (fast) {
        const stream: ResolvedStream = {
          url: fast.url,
          mime: fast.mime,
          bitrateKbps: fast.bitrateKbps,
          codec: fast.codec,
          sampleRate: fast.sampleRate,
          channels: fast.channels,
          ttlMs: CACHE_TTL,
          source: 'youtube',
          videoId,
          fast: true
        }
        rememberStream(trackId, stream)
        startFastFallback(videoId, trackId, fast.url)
        return stream
      }
    }

    return resolveSlow(videoId, trackId, signal, priority)
  }, trackId, signal)
  resolving.set(trackId, job)
  try {
    return await job
  } finally {
    if (resolving.get(trackId) === job) resolving.delete(trackId)
  }
}

/**
 * Кладёт готовую ссылку в кэш (когда она получена другим путём, без второго запуска yt-dlp).
 *
 * 4.4: раньше здесь всегда выдумывались 4 часа, хотя googlevideo ограничивает
 * ссылку параметром expire= (обычно ~6 часов, но бывает и меньше; для HLS —
 * единицы часов). Берём минимум из ttlMs, expire= и потолка кэша, чтобы
 * не отдавать заведомо мёртвый URL.
 */
export function rememberStream(trackId: string, stream: ResolvedStream): void {
  const declared = stream.ttlMs && stream.ttlMs > 0 ? stream.ttlMs : CACHE_TTL
  const expire = ttlFromExpire(stream.url, CACHE_TTL)
  const ttl = Math.min(declared, expire ?? CACHE_TTL, CACHE_TTL)
  // Ссылка, которая истекает в ближайшие секунды, кэшировать вредно: повторный
  // поиск всё равно нужен сразу.
  if (ttl <= 5_000) return
  streamCache.set(trackId, { stream, expires: Date.now() + ttl })
  saveStreamCacheSoon()
}

/** Сбрасывает кэш ссылки (нужен, когда выбор варианта поменялся). */
export function dropStreamCache(trackId?: string): void {
  if (trackId) streamCache.delete(trackId)
  else streamCache.clear()
  saveStreamCacheSoon()
}

/* ------------------------------- чарт ------------------------------------ */

/** Официальные чарты YouTube Music. */
export type ChartScope = 'ru' | 'us' | 'world'
const CHARTS: Record<ChartScope, { playlist: string; subtitle: string }> = {
  ru: {
    playlist: 'PL4fGSI1pDJn5C8dBiYt0BTREyCHbZ47qc',
    subtitle: 'Россия · YouTube Music'
  },
  us: {
    playlist: 'PL4fGSI1pDJn69On1f-8NAvX_CYlx7QyZc',
    subtitle: 'США · YouTube Music'
  },
  world: {
    playlist: 'PL4fGSI1pDJn6puJdseH2Rt9sMvt9E2M4i',
    subtitle: 'Мир · YouTube Music'
  }
}
const CHART_TTL = 6 * 60 * 60_000
const chartCache = new LruCache<TopChart>({ max: 8, ttlMs: CHART_TTL })

export interface TopChart {
  title: string
  subtitle: string
  scope: ChartScope
  updatedAt: number
  items: Track[]
}

/**
 * Чарт берём из официального плейлиста YouTube Music. Он обновляется сам,
 * поэтому кэш короткий: раз в шесть часов достаточно, чтобы не дёргать сеть
 * на каждый заход на главную.
 *
 * Подписи плейлиста часто содержат «Artist - Song (Official Video)», поэтому
 * перед показом приводим их к виду «исполнитель / название».
 */
const CHART_LABEL = /records|recordings|music|sound|media|studio|production|entertainment|\btv\b|müzik|label/i

function tidyChartTrack(track: Track, item: ParserItem): Track {
  let title = track.title.trim()
  let artist = track.artist.trim()
  const cols = Array.isArray(item.flex_columns) ? item.flex_columns : []
  const flexArtist = text((cols[1] as { title?: unknown } | undefined)?.title)
  if ((!artist || artist === 'YouTube') && flexArtist) artist = flexArtist

  const prefix = title.split(/\s+[-—]\s+/)[0]?.trim() ?? ''
  const looksLikeLabel = CHART_LABEL.test(artist)
  if ((looksLikeLabel || !artist || artist === 'YouTube') && prefix && prefix.length <= 60 && !prefix.includes('(')) {
    artist = prefix
    title = title.slice(prefix.length).replace(/^\s*[-—]\s*/, '')
  }

  // «Toxi$, Дора – ЗНАК»: слева перечислены исполнители, справа название
  const dash = title.match(/^(.{1,80}?)\s+[–—]\s+(.+)$/)
  if (dash && artist && dash[1].toLowerCase().includes(artist.toLowerCase())) {
    artist = dash[1]
    title = dash[2]
  }

  // «Artist - Song» в заголовке: артиста уже знаем, оставляем только песню
  if (artist && title.toLowerCase().startsWith(`${artist.toLowerCase()} - `)) {
    title = title.slice(artist.length + 3)
  }
  if (title.includes(' / ')) title = title.split(' / ')[0]

  title = title
    .replace(/\s*\((?:official|премьера|premiere|music video|video klip|mood video|official music video|official audio|lyric video|visualizer)[^)]*\)\s*$/gi, '')
    .replace(/\s*\[[^\]]*(?:official|video|anniversary)[^\]]*\]\s*$/gi, '')
    .replace(/\s*\/\s*video klip\s*$/gi, '')
    .trim()
  title = title
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part && !/^(official|audio|video|премьера|premiere|lyrics?|20\d\d)(?:\s|$)/i.test(part))
    .join(' | ')

  const names = artist ? artist.split(/\s*,\s*/).filter(Boolean) : []
  return {
    ...track,
    title: title || track.title,
    artist: artist || track.artist,
    artistId: undefined,
    artists: names.length ? names.map((name) => ({ name })) : undefined
  }
}

export async function topChart(scope: ChartScope = 'ru', force = false): Promise<TopChart> {
  const chart = CHARTS[scope] ?? CHARTS.ru
  // 4.4: LRU с лимитом и TTL вместо вечно растущего Map
  const cached = force ? undefined : chartCache.get(scope)
  if (cached) return cached
  const yt = await client()
  const playlist = await yt.music.getPlaylist(chart.playlist)
  const rows = (playlist.items ?? []) as unknown as ParserItem[]
  const items = dedupe(
    rows
      .map((row) => {
        const track = musicTrack(row)
        return track ? tidyChartTrack(track, row) : null
      })
      .filter((track): track is Track => track !== null && track.playable)
  ).slice(0, 100)
  if (!items.length) throw new Error('Чарт YouTube Music пуст')
  const value: TopChart = {
    title: 'Топ 100',
    subtitle: chart.subtitle,
    scope,
    updatedAt: Date.now(),
    items
  }
  chartCache.set(scope, value)
  return value
}

/* ------------------ YouTube Music: артисты, альбомы, соседи --------------- */

const MUSIC_TTL = 30 * 60_000
const artistCache = new LruCache<YmArtistProfile>({ max: 120, ttlMs: MUSIC_TTL })
const albumCache = new LruCache<YmAlbumDetails>({ max: 80, ttlMs: MUSIC_TTL })
// Reuse years from the catalog without a network request on the playback path.
const releaseYears = new LruCache<string>({ max: 2000, ttlMs: MUSIC_TTL })

export interface YmArtistRef {
  id: string
  name: string
  coverUrl?: string
}

export interface YmAlbumRef {
  id: string
  title: string
  year?: string
  coverUrl?: string
  /** «сингл», «EP», «альбом» — из подписи карточки YouTube Music */
  type?: 'single' | 'ep' | 'album'
}

/** Всё, что нужно для страницы артиста и для радио. */
export interface YmArtistProfile {
  id: string
  name: string
  coverUrl?: string
  /** топ-треки: обычно 50–100, а не 5, которые видны сразу */
  tracks: Track[]
  albums: YmAlbumRef[]
  related: YmArtistRef[]
}

export interface YmAlbumDetails {
  id: string
  title: string
  year?: string
  coverUrl?: string
  artist?: string
  artistId?: string
  tracks: Track[]
}

/** В списках YouTube отдаёт обложки 60×60 — для карточек просим крупнее. */
function bigCover(url: string | undefined): string | undefined {
  return url?.replace(/=w\d+-h\d+/, '=w544-h544')
}

/**
 * «Похожее»: очередь YouTube Music (Up next) для конкретного видео.
 * Возвращает до `limit` треков, без самого затравочного.
 */
export async function relatedTracks(videoId: string, limit = 40): Promise<Track[]> {
  if (!/^[\w-]{11}$/.test(videoId)) return []
  try {
    const yt = await client()
    const panel = await yt.music.getUpNext(videoId)
    const rows = (panel.contents ?? []) as unknown as (ParserItem & { video_id?: string })[]
    const tracks = rows
      .map((row) => {
        const id = row.video_id ?? row.id
        const track = musicTrack(typeof id === 'string' ? { ...row, id } : row)
        if (track) track.catalog = true
        return track
      })
      .filter((t): t is Track => t !== null && t.playable && t.id !== `yt:${videoId}`)
    // S1: пустой Up next — частая деградация YouTube Music, раньше о ней не
    // было ни строчки в логе, и «Течение» выглядело просто пустым.
    if (rows.length && !tracks.length) {
      logParser('строки Up next не распознаны', videoId, { rows: rows.length })
    }
    return dedupe(tracks).slice(0, limit)
  } catch (e) {
    // (в) пустой результат оставляем, но причину фиксируем в логе.
    log('yt related: ошибка Up next', videoId, e instanceof Error ? e.message.slice(0, 160) : String(e))
    return []
  }
}

/** Обложка лежит либо в thumbnails, либо в thumbnail.contents. */
function coverOf(node: unknown): string | undefined {
  const direct = image(node)
  if (direct) return direct
  const thumb = (node as { thumbnail?: { contents?: unknown } } | undefined)?.thumbnail
  const contents = thumb && typeof thumb === 'object' ? thumb.contents : undefined
  if (!Array.isArray(contents)) return undefined
  const urls = contents
    .map((c) => (c && typeof c === 'object' ? (c as { url?: string }).url : undefined))
    .filter((u): u is string => typeof u === 'string')
  return urls.length ? urls[urls.length - 1] : undefined
}

interface TrackFallback {
  coverUrl?: string
  artist?: string
  artistId?: string
}

/**
 * Строка YouTube Music → наш Track. У строк внутри альбома не бывает ни
 * обложки, ни (иногда) исполнителей — тогда берём значения с шапки альбома,
 * иначе в списке получалось «YouTube» без картинки.
 */
/**
 * Название альбома из строки списка: в топе артиста YouTube Music отдаёт его
 * четвёртой колонкой («46M plays» — третьей). Нужно, чтобы у трека был альбом и
 * потом нашёлся год выпуска.
 */
function rowAlbumName(item: ParserItem): string | undefined {
  const obj = item as { album?: { name?: unknown }; flex_columns?: { title?: unknown }[] }
  const direct = text(obj.album?.name)
  if (direct) return direct
  const cols = Array.isArray(obj.flex_columns) ? obj.flex_columns : []
  const texts = cols.map((c) => text(c.title)).filter(Boolean)
  if (texts.length < 4) return undefined
  for (let i = texts.length - 1; i >= 1; i--) {
    const t = texts[i]
    if (/plays|views|подписчик|слушател/i.test(t)) continue
    if (/^n\/a$/i.test(t)) continue
    if (/^[0-9]+:[0-9]{2}$/.test(t) || /^[0-9]{4}$/.test(t)) continue
    return t
  }
  return undefined
}

// Only labelled counts are useful. A year, track number or duration isn't a play count.
function musicPlays(item: ParserItem): number | undefined {
  const columns = Array.isArray(item.flex_columns) ? item.flex_columns : []
  for (const column of columns.slice(1)) {
    const match = text(column?.title).trim().match(
      /^(\d+(?:[.,]\d+)?)\s*(k|m|b|тыс|млн|млрд)?\.?\s+(?:plays?|views?|просмотр[а-я]*|прослушивани[а-я]*)$/i
    )
    if (!match) continue
    const scale: Record<string,number> = { k:1e3, m:1e6, b:1e9, тыс:1e3, млн:1e6, млрд:1e9 }
    const value = Number(match[1].replace(',','.')) * (scale[match[2]?.toLowerCase()] ?? 1)
    if (Number.isSafeInteger(Math.round(value))) return Math.round(value)
  }
  return undefined
}

export function musicTrack(item: ParserItem, album?: YmAlbumRef, fallback?: TrackFallback): Track | null {
  const id = typeof item.id === 'string' ? item.id : ''
  const title = text(item.title) || text(item.name)
  if (!id || !title || id.length !== 11) return null
  const raw = [
    ...(Array.isArray(item.artists) ? item.artists : []),
    ...(Array.isArray(item.authors) ? item.authors : [])
  ] as { name?: string; channel_id?: string }[]
  const seenArtists = new Set<string>()
  const artists = raw
    .map((a) => ({ id: typeof a.channel_id === 'string' ? a.channel_id : undefined, name: String(a.name ?? '').trim() }))
    .filter((a) => {
      if (!a.name) return false
      const key = a.name.toLowerCase()
      if (seenArtists.has(key)) return false
      seenArtists.add(key)
      return true
    })
  const artistName = artists.map((a) => a.name).join(', ')
  const rawAlbum = album?.title ?? rowAlbumName(item)
  const albumTitle = rawAlbum && !/^n\/a$/i.test(rawAlbum) ? rawAlbum : undefined
  const ref = item.album as { id?: unknown; year?: unknown } | undefined
  const albumId = album?.id ?? (typeof ref?.id === 'string' && /^MPR[\w-]+$/.test(ref.id) ? ref.id : undefined)
  // Up Next can put the last text run (even the album title) into album.year.
  const rowYear = text(ref?.year).trim()
  const row = text(item.year).trim()
  const years = [row, album?.year, rowYear !== albumTitle ? rowYear : undefined,
    ...text(item.subtitle).split(/[•·]/), albumId && releaseYears.get(albumId)]
    .map(value=>value?.trim()).filter((value):value is string=>!!value && /^(19|20)\d{2}$/.test(value))
  const year=years[0]
  const conflict=new Set(years).size>1
  if (albumId && year && !conflict && Number(year)<=new Date().getFullYear()) releaseYears.set(albumId,year)
  return {
    id: `yt:${id}`,
    provider: 'youtube',
    title,
    artist:
      artistName ||
      artistFromSubtitle(text(item.subtitle)) ||
      fallback?.artist ||
      'YouTube',
    artistId: artists[0]?.id ?? fallback?.artistId,
    artists: artists.length ? artists : undefined,
    album: albumTitle,
    plays: musicPlays(item),
    year,
    yearSource:!year?undefined:conflict?'conflict':row===year?'row':'album',
    albumId: albumId ? `yt-album:${albumId}` : undefined,
    durationSec: parseDuration(item.duration),
    coverUrl: bigCover(coverOf(item)) ?? fallback?.coverUrl,
    kind: 'song',
    playable: true
  }
}

export function albumRefOf(item: ParserItem): YmAlbumRef | null {
  const id = typeof item.id === 'string' ? item.id : ''
  if (!id.startsWith('MPREb')) return null
  const title = text(item.title) || text(item.name)
  if (!title) return null
  const sub = text(item.subtitle).toLowerCase()
  const type = /singl|сингл/.test(sub)
    ? 'single'
    : /\bep\b|мини-альбом/.test(sub)
      ? 'ep'
      : /album|альбом/.test(sub)
        ? 'album'
        : undefined
  return { id, title, year: text(item.year) || undefined, coverUrl: bigCover(coverOf(item)), type }
}

function artistRefOf(item: ParserItem): YmArtistRef | null {
  const id = typeof item.id === 'string' ? item.id : ''
  if (!/^UC[\w-]{22}$/.test(id)) return null
  const name = text(item.name) || text(item.title)
  if (!name) return null
  return { id, name, coverUrl: bigCover(coverOf(item)) }
}

function dedupe<T extends { id: string }>(list: T[]): T[] {
  const seen = new Set<string>()
  return list.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)))
}

/** Имя артиста → его канал в YouTube Music (лучше брать по точному совпадению). */
export async function musicSearchArtist(name: string): Promise<YmArtistRef | null> {
  const clean = name.trim()
  if (!clean) return null
  const yt = await client()
  const res = (await yt.music.search(clean, { type: 'artist' })) as unknown as ParserItem[]
  const refs = collectItems(res)
    .map(artistRefOf)
    .filter((r): r is YmArtistRef => r !== null)
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()
  return refs.find((r) => norm(r.name) === norm(clean)) ?? refs[0] ?? null
}

interface ArtistSection {
  type?: string
  contents?: ParserItem[]
  endpoint?: { call: (actions: unknown, opts: { client: string; parse: boolean }) => Promise<unknown> }
}

/**
 * Страница артиста: топ-треки (через «ещё», а не 5 видимых), альбомы и
 * «Похожие исполнители». Без Яндекса это и есть аналог `/artists/{id}`.
 */
export async function musicArtist(ref: { id?: string; name?: string }, overview = false): Promise<YmArtistProfile> {
  const yt = await client()
  const plainId = (ref.id ?? '').replace(/^(yt|ym)-artist:/, '')
  const looksLikeArtist = /^UC[\w-]{22}$/.test(plainId)
  let id = looksLikeArtist ? plainId : ''

  if (!id) {
    const found = await musicSearchArtist(ref.name ?? '')
    if (!found) throw new Error('Артист не найден на YouTube')
    id = found.id
  }

  const cached = artistCache.get(id) ?? (overview ? artistCache.get('brief:' + id) : undefined)
  if (cached) return cached

  let page: { sections?: unknown[]; header?: unknown }
  try {
    page = (await yt.music.getArtist(id)) as unknown as typeof page
  } catch (e) {
    // id канала может быть «Topic»-каналом: тогда ищем по имени
    const found = await musicSearchArtist(ref.name ?? '')
    if (!found || found.id === id) throw e
    id = found.id
    const hit = artistCache.get(id)
    if (hit) return hit
    page = (await yt.music.getArtist(id)) as unknown as typeof page
  }

  const sections = (page.sections ?? []) as ArtistSection[]
  const shelf = sections.find((s) => s.type === 'MusicShelf')

  let rows = (shelf?.contents ?? []) as ParserItem[]
  if (!overview && shelf?.endpoint) {
    try {
      const full = (await shelf.endpoint.call(yt.actions, { client: 'YTMUSIC', parse: true })) as {
        contents_memo?: { get: (k: string) => { contents?: ParserItem[] }[] | undefined }
      }
      const playlist = full.contents_memo?.get('MusicPlaylistShelf')?.[0]?.contents
      if (playlist?.length) rows = playlist
    } catch {
      /* останемся на том, что уже есть */
    }
  }

  const tracks = rows.map((r) => musicTrack(r)).filter((t): t is Track => t !== null)
  tracks.forEach((t,index) => {
    t.catalog = true
    t.catalogRank = index
  })
  // S1: счётчики распознанного — по ним видно деградацию схемы YouTube Music.
  if (!tracks.length) {
    logParser('страница артиста без треков', id, {
      sections: sections.length,
      shelfRows: (shelf?.contents ?? []).length,
      rows: rows.length
    })
  }
  const albums: YmAlbumRef[] = []
  const related: YmArtistRef[] = []
  for (const sec of sections) {
    for (const item of (sec.contents ?? []) as ParserItem[]) {
      const album = albumRefOf(item)
      if (album) albums.push(album)
      const artist = artistRefOf(item)
      if (artist) related.push(artist)
    }
  }
  const value: YmArtistProfile = {
    id,
    name: text((page.header as { title?: unknown })?.title) || ref.name || 'Артист',
    coverUrl: bigCover(coverOf(page.header)),
    tracks,
    albums: dedupe(albums),
    related: dedupe(related)
  }
  for (const album of value.albums) {
    if (album.year && /^(19|20)\d{2}$/.test(album.year)) releaseYears.set(album.id, album.year)
  }
  for (const track of tracks) {
    if (!track.year && track.albumId) {
      track.year = releaseYears.get(track.albumId.slice('yt-album:'.length))
      if(track.year) track.yearSource='album'
    }
  }
  // Пустую страницу не кэшируем: иначе один сбой схемы залипнет на 30 минут.
  if (tracks.length || value.albums.length) artistCache.set(overview ? 'brief:' + id : id, value)
  return value
}

/** Слова, которыми YouTube Music подписывает тип, а не артиста. */
const TYPE_WORDS = new Set([
  'альбом',
  'album',
  'сингл',
  'single',
  'ep',
  'мини-альбом',
  'плейлист',
  'playlist',
  'видео',
  'video',
  'сборник',
  'compilation',
  'микс',
  'mix'
])

/**
 * «Альбом • NF • 2017» → `NF`. Раньше первый сегмент подписи («Альбом»)
 * попадал в поле исполнителя, и в списке альбома все треки были «от Альбом».
 */
function artistFromSubtitle(subtitle: string): string {
  const parts = subtitle
    .split('•')
    .map((p) => p.trim())
    .filter(Boolean)
  const rest = parts.filter((p) => !TYPE_WORDS.has(p.toLowerCase()) && !/^(19|20)\d\d$/.test(p))
  return rest[0] ?? ''
}

function flat(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function titleWords(title: string): string[] {
  return [...new Set(flat(title).split(' ').filter(Boolean))].sort()
}

/**
 * Похожесть названий альбомов по словам, а не по подстроке: иначе «AM»
 * (Arctic Monkeys) «находился» внутри «Damn Look At These Massive Brit Hits».
 * 100 — точное совпадение, 60 — одно название продолжает другое, 40 — все
 * слова искомого есть в найденном (делюксы, ремастеры).
 */
function titleScore(wanted: string[], found: string[]): number {
  if (!wanted.length || !found.length) return 0
  if (wanted.join(' ') === found.join(' ')) return 100
  const shorter = wanted.length <= found.length ? wanted : found
  const longer = wanted.length <= found.length ? found : wanted
  if (shorter.every((w) => longer.includes(w))) {
    return longer.length - shorter.length <= 2 ? 60 : 40
  }
  return 0
}

/**
 * Поиск альбома по названию (и, если есть, исполнителю). Нужен, когда известен
 * только яндексовский id альбома: без этого «пластинка» открывала солянку из
 * поиска yt-dlp вместо настоящего альбома.
 */
async function searchAlbum(ref: { artist?: string; title: string }): Promise<YmAlbumRef | null> {
  const title = ref.title.trim()
  if (!title) return null
  const firstArtist = (ref.artist ?? '').split(',')[0].trim()
  const query = firstArtist ? `${firstArtist} ${title}` : title
  const yt = await client()
  let res: unknown
  try {
    res = await yt.music.search(query, { type: 'album' })
  } catch (e) {
    // S1(в): пустой результат оставляем, причину — в лог.
    log('yt album search: ошибка', query.slice(0, 80), e instanceof Error ? e.message.slice(0, 140) : String(e))
    return null
  }
  const refs = collectItems(res as ParserItem[])
    .map(albumRefOf)
    .filter((r): r is YmAlbumRef => r !== null)
  const wanted = titleWords(title)
  const artist = ref.artist ? flat(ref.artist) : ''
  const scored = refs
    .map((r) => {
      let score = titleScore(wanted, titleWords(r.title))
      if (artist && flat(r.title).includes(artist)) score += 10
      return { ref: r, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored[0]?.ref ?? null
}

/**
 * Альбом по «артист + название». Поиск по альбомам у YouTube Music иногда
 * пуст (синглы живут отдельно), поэтому второй заход — список альбомов
 * самого артиста: там сингл «Сокровище» находится сразу.
 */
export async function musicAlbumByTitle(ref: {
  artist?: string
  title: string
}): Promise<YmAlbumRef | null> {
  const clean = ref.title.trim()
  if (!clean) return null

  const direct = await searchAlbum({ artist: ref.artist, title: clean }).catch(() => null)
  if (direct) return direct

  const artistName = (ref.artist ?? '').split(',')[0].trim()
  if (!artistName) return null
  const profile = await musicArtist({ name: artistName }).catch(() => null)
  if (!profile) return null

  const wanted = titleWords(clean)
  const scored = profile.albums
    .map((a) => ({ ref: a, score: titleScore(wanted, titleWords(a.title)) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored[0]?.ref ?? null
}

/**
 * Альбом, в котором лежит конкретный трек: ищем песню и берём альбом из её
 * строки. Это спасает старые альбомы, которых нет в первых семи карточках
 * артиста и которые плохо находятся поиском по названию альбома.
 */
export async function musicAlbumOfTrack(ref: {
  artist?: string
  title: string
}): Promise<YmAlbumRef | null> {
  const clean = ref.title.trim()
  if (!clean) return null
  const first = (ref.artist ?? '').split(',')[0].trim()
  const yt = await client()
  let res: unknown
  try {
    res = await yt.music.search(first ? `${first} ${clean}` : clean, { type: 'song' })
  } catch (e) {
    log('yt album-of-track: ошибка поиска', clean.slice(0, 80), e instanceof Error ? e.message.slice(0, 140) : String(e))
    return null
  }

  const wanted = titleWords(clean)
  const artistKey = first ? flat(first) : ''
  const rows = collectItems(res as ParserItem[]).filter((r) => {
    const album = r.album as { id?: unknown } | undefined
    return typeof album?.id === 'string' && album.id.startsWith('MPREb')
  })

  const scored = rows
    .map((r) => {
      const album = r.album as { id: string; name?: unknown }
      const names = Array.isArray(r.artists)
        ? (r.artists as { name?: string }[]).map((a) => String(a.name ?? '')).join(', ')
        : ''
      const artistOk = Boolean(artistKey) && flat(names).includes(artistKey)
      return {
        row: r,
        album,
        artistOk,
        score: titleScore(wanted, titleWords(text(r.title))) + (artistOk ? 20 : 0)
      }
    })
    // чужой артист с тем же названием трека нам не нужен
    .filter((x) => x.score >= 60 && (x.artistOk || !artistKey))
    .sort((a, b) => b.score - a.score)

  const best = scored[0]
  if (!best) return null
  return {
    id: best.album.id,
    title: text(best.album.name) || clean,
    coverUrl: bigCover(coverOf(best.album))
  }
}

const yearCache = new LruCache<string | null>({ max: 600 })

/**
 * Год выпуска по названию альбома. У песен YouTube Music года нет — он живёт
 * в шапке альбома, поэтому ищем альбом и берём год из его карточки.
 * Кэш навсегда: названия альбомов не меняются.
 */
export async function albumYear(title: string, artist?: string): Promise<string | null> {
  const key = `${title.toLowerCase()}|${(artist ?? '').toLowerCase()}`
  const yearHit = yearCache.get(key)
  if (yearHit !== undefined) return yearHit
  try {
    const yt = await client()
    const query = `${title} ${artist ?? ''}`.trim()
    const res = (await yt.music.search(query, { type: 'album' })) as unknown
    const wanted = titleWords(title)
    const artistKey = artist ? flat(artist) : ''
    const best = collectItems(res as ParserItem[])
      .filter((r) => text(r.year))
      .map((r) => ({
        year: text(r.year),
        score:
          titleScore(wanted, titleWords(text(r.title))) +
          (artistKey && flat(text(r.subtitle ?? r.title)).includes(artistKey) ? 10 : 0)
      }))
      .filter((x) => x.score >= 60)
      .sort((a, b) => b.score - a.score)[0]
    yearCache.set(key, best?.year ?? null)
    return best?.year ?? null
  } catch (e) {
    // S1(в): год необязателен, но причину промаха фиксируем в логе.
    log('yt album year: ошибка', title.slice(0, 80), e instanceof Error ? e.message.slice(0, 140) : String(e))
    yearCache.set(key, null)
    return null
  }
}

/**
 * Длительности по videoId: один InnerTube player-запрос на трек, восемь
 * параллельно (~0.15 с на запрос). Нужно, чтобы дозаполнить старые записи
 * истории, сохранённые до починки parseDuration.
 */
export async function durations(ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!ids.length) return out
  const yt = await client()
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(
      ids.slice(i, i + 8).map(async (id) => {
        try {
          const info = await yt.getBasicInfo(id)
          const sec = info.basic_info?.duration
          if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) out.set(id, Math.round(sec))
        } catch {
          /* приватное или удалённое видео — оставляем как есть */
        }
      })
    )
  }
  return out
}

/** Проставляет год трекам, у которых есть название альбома (до `maxAlbums` запросов). */
export async function fillYears(tracks: Track[], maxAlbums = 8): Promise<Track[]> {
  const groups = new Map<string, Track[]>()
  for (const t of tracks) {
    if (t.year || !t.album) continue
    const key = t.album.trim().toLowerCase()
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(t)
  }
  await Promise.all(
    [...groups.entries()].slice(0, maxAlbums).map(async ([, list]) => {
      const first = list[0]
      const year = await albumYear(first.album as string, first.artists?.[0]?.name ?? first.artist)
      if (year) for (const t of list) {t.year = year; t.yearSource='album'}
    })
  )
  return tracks
}

/** Альбом целиком: id вида MPREb… или `yt-album:MPREb…`. */
export async function musicAlbum(idOrRef: string): Promise<YmAlbumDetails> {
  const key = idOrRef.replace(/^yt-album:/, '').trim()
  const cached = albumCache.get(key)
  if (cached) return cached

  const yt = await client()
  const page = (await yt.music.getAlbum(key)) as unknown as {
    header?: unknown
    contents?: ParserItem[]
  }
  const title = text((page.header as { title?: unknown })?.title) || 'Альбом'
  const subtitle = text((page.header as { subtitle?: unknown })?.subtitle)
  // в шапке альбома исполнитель лежит в straplineTextOne («NF»), а subtitle
  // обычно только «Альбом • 2017»
  const strapline = text((page.header as { strapline_text_one?: unknown })?.strapline_text_one)
  const year = text((page.header as { year?: unknown })?.year) || subtitle.match(/(19|20)\d\d/)?.[0]
  const ref: YmAlbumRef = { id: key, title, year }
  const rows = page.contents ?? []
  const coverUrl = bigCover(coverOf(page.header))
  const firstArtists = (rows.find((r) => Array.isArray(r.artists) && r.artists.length)?.artists ??
    []) as { name?: string; channel_id?: string }[]
  const artistNames = firstArtists.map((a) => String(a.name ?? '')).filter(Boolean)
  const artist = artistNames.join(', ') || strapline || artistFromSubtitle(subtitle)
  const fallback: TrackFallback = { coverUrl, artist: artist || undefined, artistId: firstArtists[0]?.channel_id }
  const tracks = rows
    .map((r) => musicTrack(r, ref, fallback))
    .filter((t): t is Track => t !== null)

  const value: YmAlbumDetails = {
    id: key,
    title,
    year,
    coverUrl,
    artist: artist || undefined,
    artistId: firstArtists[0]?.channel_id,
    tracks
  }
  albumCache.set(key, value)
  return value
}

const sectionCache = new Map<string, { at: number; tracks: Track[] }>()

export function relatedTracksFromPage(page: unknown, videoId: string): Track[] {
  const sections = (page as ParserItem | null)?.contents
  if (!Array.isArray(sections)) return []
  const tracks: Track[] = []
  for (const section of sections) {
    const rows = section?.contents
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (!row || (row.item_type && !PLAYABLE.has(row.item_type))) continue
      const track = musicTrack(row)
      if (track?.playable && track.id !== 'yt:' + videoId && /^yt:[\w-]{11}$/.test(track.id))
        tracks.push({ ...track, catalog: true })
    }
  }
  return dedupe(tracks).slice(0, 30)
}

export async function relatedSections(videoId: string): Promise<Track[]> {
  if (!/^[\w-]{11}$/.test(videoId)) return []
  const hit = sectionCache.get(videoId)
  if (hit && Date.now() - hit.at < 3600000) return hit.tracks
  const page = await (await client()).music.getRelated(videoId)
  const result = relatedTracksFromPage(page, videoId)
  if (sectionCache.size >= 64) sectionCache.delete(sectionCache.keys().next().value!)
  sectionCache.set(videoId, { at: Date.now(), tracks: result })
  return result
}
