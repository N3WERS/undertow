/**
 * Замена яндексовских треков на YouTube.
 *
 * Зачем: библиотека живёт дольше подписки. Если Яндекс отключён (нет токена или
 * кончился Плюс), треки `ym:` больше не отдают звук — но их можно найти на YouTube
 * по «исполнитель + название» и играть оттуда.
 *
 * Найденная пара запоминается в `%APPDATA%/Undertow/yt-map.json`, чтобы второй
 * запуск того же трека не тратил 2–3 секунды на поиск.
 */
import { app } from 'electron'
import { join } from 'node:path'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import * as youtube from './providers/youtube'
import { ytSearchResolve } from './ytdlp'
import { log } from './log'
import { cleanTitle, scoreMatch, type MatchScore } from '../shared/match'
import { LruSet } from '../shared/lru'
import type { ResolvedStream, Track } from './providers/types'

interface Mapping {
  videoId: string
  title: string
  artist: string
  durationSec: number | null
  coverUrl?: string
  /** насколько длительность разошлась с оригиналом, в секундах */
  delta: number
  /** совпадение не точное: играем просто близкий вариант */
  approximate?: boolean
  /** вариант выбран вручную кнопкой «другой вариант» */
  forced?: boolean
  at: number
}

type MapFile = Record<string, Mapping>

let cache: MapFile | null = null

function filePath(): string {
  return join(app.getPath('userData'), 'yt-map.json')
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
    for (const [id, mapping] of Object.entries(result.value)) {
      // мусорные записи без videoId не нужны: по ним всё равно ищем заново
      if (mapping && typeof mapping === 'object' && typeof mapping.videoId === 'string' && mapping.videoId) {
        cache[id] = mapping
      }
    }
  }
  return cache
}

function save(): void {
  // jsonStore: очередь записей по файлу, уникальный tmp, fsync и `.bak`
  void writeJson(filePath(), load(), true)
}

// 4.1: нормализация названий и исполнителей больше не дублируется — единый
// матчер в src/shared/match.ts (транслит, ё→е, штраф за неизвестную длительность).
// Здесь остаётся только то, что специфично для YouTube: канал и «официальность».

/** Убирает из названия хвосты вроде «(Remastered 2011)», чтобы поиск не промахнулся. */
function searchQuery(track: Track): string {
  return `${cleanTitle(track.artist)} ${cleanTitle(track.title)}`.replace(/\s+/g, ' ').trim()
}

function toTrack(trackId: string, m: Mapping): Track {
  return {
    id: trackId,
    provider: 'youtube',
    title: m.title,
    artist: m.artist,
    durationSec: m.durationSec,
    coverUrl: m.coverUrl,
    kind: 'song',
    playable: true
  }
}

const STORE_LIMIT = 5000

/**
 * A-19: запоминает найденную пару и ОБРЕЗАЕТ карту до STORE_LIMIT.
 *
 * Раньше лимит применялся только в полной ветке поиска, а быстрый путь
 * (ytSearchResolve) писал запись без обрезки — карта росла бесконечно.
 */
function rememberMapping(trackId: string, mapping: Mapping): void {
  const data = load()
  data[trackId] = mapping
  const keys = Object.keys(data)
  if (keys.length > STORE_LIMIT) {
    // чистим самые старые записи
    keys
      .sort((a, b) => (data[a]?.at ?? 0) - (data[b]?.at ?? 0))
      .slice(0, keys.length - STORE_LIMIT)
      .forEach((k) => delete data[k])
  }
  save()
}

/**
 * Видео, которые уже не отдали поток: не выбираем их повторно при redo.
 * Раньше это был безразмерный Set — за долгую сессию он копил всё, что
 * вообще когда-либо не открылось. Хватает ограниченного «недавнего» списка.
 */
const badVideos = new LruSet<string>(500)

interface Candidate {
  track: Track
  delta: number
  titleScore: number
  /** полная оценка единого матчера: название + исполнитель + длительность */
  match: MatchScore
  score: number
  artistHit: boolean
  official: boolean
  badVersion: boolean
}

/** Версии, которых обычно НЕ хотят, если в оригинале их нет. */
const BAD_VERSION =
  /(remix|slowed|sped ?up|nightcore|8d|reverb|cover|acoustic|piano|guitar|instrumental|karaoke|tribute|минус|\balt\.? ?version|\balternate|\blive\b|\bextended\b|\bedit\b|rework|bootleg|mashup)/i
/** Признаки официальной загрузки. */
const OFFICIAL = /(official|topic|records|ost|label)/i
/**
 * Ворота матчера для YouTube. Длительность тут не главный сигнал (клипы и
 * radio-версии гуляют на ±20 с), поэтому допуск шире, чем у Яндекса, а
 * название весит больше — оно и раньше было решающим.
 */
const MATCH_OPTIONS = { strict: 0.62, unknownDuration: 0.88, toleranceSec: 20, titleWeight: 0.72 }

function rate(track: Track, results: Track[]): Candidate[] {
  const originalHasBad = BAD_VERSION.test(track.title)

  return results
    .filter(
      (r) =>
        r.playable &&
        r.durationSec != null &&
        r.durationSec > 20 &&
        !badVideos.has(r.id.replace(/^yt:/, ''))
    )
    .map((r) => {
      const delta = track.durationSec != null && r.durationSec != null ? Math.abs(r.durationSec - track.durationSec) : 0
      // 4.1: оценка считается единым матчером (транслит, ё→е, частичное
      // совпадение слов). Бонусы за канал/официальность остаются поверх —
      // это специфика YouTube, которой в общем матчере быть не должно.
      const match = scoreMatch(
        { title: track.title, artist: track.artist, durationSec: track.durationSec },
        { title: r.title, artist: r.artist, durationSec: r.durationSec },
        MATCH_OPTIONS
      )
      let titleScore = Math.max(match.title, (match.artist ?? 0) * 0.7)
      const artistHit = (match.artist ?? 0) >= 0.34
      if (artistHit) titleScore = Math.min(1, titleScore + 0.08)
      // чужой канал без упоминания исполнителя — обычно не тот трек
      else titleScore *= 0.9

      const uploader = `${r.artist}`.toLowerCase()
      const topic = /- ?topic$/i.test(r.artist)
      const official = OFFICIAL.test(uploader) || /official (audio|video)/i.test(r.title)
      if (topic) titleScore = Math.min(1, titleScore + 0.08)
      else if (official) titleScore = Math.min(1, titleScore + 0.05)

      // чужая версия (ремикс, замедленная, концерт) — сильный минус,
      // иначе на «Sweet Dreams» подхватывается Alt. Version вместо оригинала
      const badVersion = !originalHasBad && BAD_VERSION.test(r.title)
      if (badVersion) titleScore *= 0.55

      // Итог — смесь общего матчера и YouTube-специфичных поправок: матчер
      // даёт устойчивость к транслиту и неизвестной длительности, поправки —
      // к качеству загрузки. Длительность уже учтена внутри match.total.
      const score = match.total * 0.6 + titleScore * 0.4 - Math.min(delta, 60) / 300
      return { track: r, delta, titleScore, match, score, artistHit, official, badVersion }
    })
    .sort((a, b) => b.score - a.score)
}

function accept(c: Candidate): boolean {
  if (c.badVersion) return false
  if (c.titleScore >= 0.34) return true
  return c.delta <= 5 && c.titleScore >= 0.2
}

/** Приблизительный вариант: исполнитель совпал и длительность близка. */
function acceptApprox(c: Candidate): boolean {
  // чужую версию (ремикс, 8-bit, концерт) не берём даже как «похожее»
  if (c.badVersion) return false
  return c.artistHit && c.delta <= 25 && c.titleScore >= 0.3
}

/** Один поиск с повтором: пустой ответ yt-dlp чаще всего временный. */
async function searchOnce(query: string, limit = 8, signal?: AbortSignal): Promise<Track[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await youtube.search(query, limit, signal)
      if (res.length) return res
    } catch {
      // сеть/yt-dlp икнули — пробуем ещё раз
    }
    if (signal?.aborted) return []
    await new Promise((r) => setTimeout(r, 300))
  }
  return []
}

/**
 * Формулировки запроса.
 *
 * Одной мало: yt-dlp отдаёт пусто на смеси латиницы с кириллицей
 * («Whole Lotta Swag 68 парень» → 0, «68 парень» → находит сразу).
 * Запускаем их ПАРАЛЛЕЛЬНО: последовательный перебор стоил ~5 с на трек,
 * параллельный упирается в самый медленный запрос (~2.8 с).
 */
function queriesFor(track: Track): string[] {
  const firstArtist = track.artist.split(',')[0].trim()
  const titleCore = track.title.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim() || track.title
  return [
    searchQuery(track),
    `${track.title} ${firstArtist}`,
    `${firstArtist} ${titleCore}`,
    titleCore
  ]
    .map((q) => q.replace(/\s+/g, ' ').trim())
    .filter((q, i, arr) => q.length > 1 && arr.indexOf(q) === i)
}

/**
 * Один круг поиска: все запросы параллельно, результаты схлопываются по id.
 */
async function rankBatch(
  track: Track,
  list: string[],
  seen: Map<string, Track>,
  signal?: AbortSignal
): Promise<Candidate[]> {
  const batches = await Promise.all(list.map((q) => searchOnce(q, 5, signal)))
  for (const batch of batches) for (const r of batch) if (!seen.has(r.id)) seen.set(r.id, r)
  return rate(track, [...seen.values()])
}

/** Полный перебор формулировок (используется кнопкой «другой вариант»). */
async function collect(track: Track, signal?: AbortSignal): Promise<Candidate[]> {
  const queries = queriesFor(track)
  const seen = new Map<string, Track>()
  let rated = await rankBatch(track, queries.slice(0, 2), seen, signal)
  if (!rated.some((c) => accept(c)) && queries.length > 2) {
    rated = await rankBatch(track, queries.slice(2), seen, signal)
  }
  return rated
}

function toMapping(c: Candidate, approximate: boolean): Mapping {
  return {
    videoId: c.track.id.replace(/^yt:/, ''),
    title: c.track.title,
    artist: c.track.artist,
    durationSec: c.track.durationSec,
    coverUrl: c.track.coverUrl,
    delta: Math.round(c.delta),
    approximate,
    at: Date.now()
  }
}

/**
 * Выбирает лучшего кандидата: сначала точное совпадение, потом приблизительное.
 * Список уже отсортирован по score, поэтому find() даёт самый уверенный вариант.
 */
function pickBest(rated: Candidate[]): Mapping | null {
  if (!rated.length) return null
  const exact = rated.find((c) => accept(c))
  if (exact) return toMapping(exact, false)
  const approx = rated.find((c) => acceptApprox(c))
  return approx ? toMapping(approx, true) : null
}

/** Варианты для ручного выбора в интерфейсе (кнопка «другой вариант»). */
export interface FallbackCandidateView {
  videoId: string
  title: string
  channel: string
  durationSec: number | null
  delta: number
  official: boolean
  badVersion: boolean
}

export async function candidates(track: Track, limit = 8): Promise<FallbackCandidateView[]> {
  const rated = await collect(track)
  return rated.slice(0, limit).map((c) => ({
    videoId: c.track.id.replace(/^yt:/, ''),
    title: c.track.title,
    channel: c.track.artist,
    durationSec: c.track.durationSec,
    delta: Math.round(c.delta),
    official: c.official,
    badVersion: c.badVersion
  }))
}

/** Запоминает выбранный пользователем вариант и сбрасывает кэш ссылки. */
/** Полная запись закреплённого варианта (нужна для подписи в плеере). */
export async function mappingFor(trackId: string): Promise<Mapping | null> {
  return load()[trackId] ?? null
}

/** Какой вариант закреплён за треком (для YouTube-треков тоже работает). */
export function pinnedVideo(trackId: string): string | null {
  // только ручной выбор: автоматически найденная пара — не «закреплённый вариант»
  const m = load()[trackId]
  return m?.forced ? m.videoId : null
}

/** Забыть закреплённый вариант: трек снова играет из своего источника. */
export function unpin(trackId: string): void {
  const data = load()
  if (!data[trackId]) return
  const videoId = data[trackId].videoId
  delete data[trackId]
  save()
  youtube.dropStreamCache(`yt:${videoId}`)
}

export async function pin(track: Track, candidate: FallbackCandidateView): Promise<void> {
  badVideos.delete(candidate.videoId)
  rememberMapping(track.id, {
    videoId: candidate.videoId,
    title: candidate.title,
    artist: candidate.channel,
    durationSec: candidate.durationSec,
    delta: candidate.delta,
    approximate: candidate.badVersion,
    forced: true,
    at: Date.now()
  })
  // ссылка на поток могла быть закэширована для прошлого варианта
  youtube.dropStreamCache(`yt:${candidate.videoId}`)
}

/**
 * Быстрый путь: один запуск yt-dlp отдаёт и результат поиска, и ссылку.
 * Принимаем его только если название и длительность убедительно совпали,
 * иначе уходим в полный поиск с ранжированием.
 */
async function fastTry(track: Track, signal?: AbortSignal): Promise<{ mapping: Mapping; stream: ResolvedStream } | null> {
  const firstArtist = track.artist.split(',')[0].trim()
  const titleCore =
    track.title
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || track.title
  const query = `${firstArtist} ${titleCore}`.replace(/\s+/g, ' ').trim()
  if (query.length < 3) return null

  try {
    const one = await ytSearchResolve(query, signal)
    if (!one || badVideos.has(one.videoId)) return null

    const found: Track = {
      id: `yt:${one.videoId}`,
      provider: 'youtube',
      title: one.title,
      artist: one.uploader,
      durationSec: one.duration,
      kind: 'song',
      playable: true
    }
    const rated = rate(track, [found])[0]
    if (!rated) return null

    // на быстром пути нет альтернатив для сравнения — требуем больше уверенности,
    // но решение принимает общий матчер (4.1), а не отдельная формула
    const strict =
      !rated.badVersion &&
      rated.match.total >= 0.66 &&
      rated.titleScore >= 0.45 &&
      (track.durationSec == null || rated.delta <= 15)
    if (!strict) {
      log(`[fallback] быстрый путь не подошёл: ${one.title} (score ${rated.titleScore.toFixed(2)}, Δ${Math.round(rated.delta)})`)
      return null
    }
    log(`[fallback] быстрый путь: ${one.title}`)

    const mime = one.ext === 'webm' ? 'audio/webm' : one.ext === 'm4a' || one.ext === 'mp4' ? 'audio/mp4' : 'audio/mpeg'
    return {
      mapping: toMapping(rated, false),
      stream: {
        url: one.url,
        mime,
        bitrateKbps: one.abr ? Math.round(one.abr) : undefined,
        codec: one.acodec || undefined,
        sampleRate: one.asr ?? undefined,
        channels: one.channels ?? undefined,
        ttlMs: 45_000,
        fallback: true,
        source: 'youtube',
        videoId: one.videoId
      }
    }
  } catch {
    return null
  }
}

export interface FallbackResult {
  stream: ResolvedStream
  /** что именно нашли на YouTube — для подписи в интерфейсе */
  matched: Track
  fromCache: boolean
  approximate: boolean
}

/** Ищет трек на YouTube (или берёт из карты) и разрешает звук. */
/**
 * Дублирующиеся запросы схлопываются: если поиск по этому треку уже идёт
 * (прогрев по наведению или предзагрузка следующего), клик просто ждёт его
 * результат, а не запускает второй yt-dlp.
 */
const inflight = new Map<string, Promise<FallbackResult>>()

export function toYoutube(track: Track, redo = false, signal?: AbortSignal): Promise<FallbackResult> {
  if (!redo) {
    const running = inflight.get(track.id)
    if (running) return running
  }
  const job = toYoutubeInner(track, redo, signal).finally(() => {
    if (inflight.get(track.id) === job) inflight.delete(track.id)
  })
  inflight.set(track.id, job)
  return job
}

async function toYoutubeInner(track: Track, redo: boolean, signal?: AbortSignal): Promise<FallbackResult> {
  const data = load()
  let mapping = redo ? undefined : data[track.id]
  const wasCached = Boolean(mapping)

  if (!mapping) {
    // Метаданные ищу ОДНОВРЕМЕННО с быстрым путём: если быстрый промахнётся,
    // кандидаты уже собраны и второй круг (или повторный поиск) почти не нужен.
    const queries = queriesFor(track)
    const seen = new Map<string, Track>()
    const pool = rankBatch(track, queries.slice(0, 2), seen, signal)
    const fast = await fastTry(track, signal)

    if (fast) {
      // ссылка уже в руках — второй запуск yt-dlp не нужен
      rememberMapping(track.id, fast.mapping)
      youtube.rememberStream(`yt:${fast.mapping.videoId}`, fast.stream)
      return {
        stream: {
          ...fast.stream,
          fallbackTitle: `${fast.mapping.artist} — ${fast.mapping.title}`,
          fallbackMatched: { title: fast.mapping.title, artist: fast.mapping.artist }
        },
        matched: toTrack(track.id, fast.mapping),
        fromCache: false,
        approximate: false
      }
    }

    let rated = await pool
    if (!rated.some((c) => accept(c)) && queries.length > 2) {
      rated = await rankBatch(track, queries.slice(2), seen, signal)
    }
    const found = pickBest(rated)
    if (!found) throw new Error(`Не нашёл «${track.artist} — ${track.title}» на YouTube`)
    mapping = found
    // A-19: единая точка записи с обрезкой STORE_LIMIT.
    rememberMapping(track.id, mapping)
  }

  const matched = toTrack(track.id, mapping)
  try {
    const stream = await youtube.resolveStream(`yt:${mapping.videoId}`, false, 1, signal)
    return {
      stream: {
        ...stream,
        fallback: true,
        fallbackApprox: Boolean(mapping.approximate),
        fallbackTitle: `${mapping.artist} — ${mapping.title}`,
        fallbackMatched: { title: mapping.title, artist: mapping.artist },
        variant: Boolean(mapping.forced),
        variantVideoId: mapping.forced ? mapping.videoId : undefined
      },
      matched,
      fromCache: wasCached,
      approximate: Boolean(mapping.approximate)
    }
  } catch (e) {
    if (signal?.aborted) throw e
    if (!redo) {
      // видео могло исчезнуть — запоминаем его и ищем заново один раз
      badVideos.add(mapping.videoId)
      delete data[track.id]
      save()
      return toYoutube(track, true, signal)
    }
    throw e
  }
}

/** Что уже сопоставлено (для диагностики). */
export function knownMappings(): { ymId: string; videoId: string; delta: number }[] {
  const data = load()
  return Object.entries(data).map(([ymId, m]) => ({ ymId, videoId: m.videoId, delta: m.delta }))
}
