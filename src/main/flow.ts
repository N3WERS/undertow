import { app } from 'electron'
import path from 'node:path'
import type { Track } from './providers/types'
import { readJson, writeJson } from './jsonStore'
import { snapshot } from './library'
import { artistWeights } from './browse'
import * as youtube from './providers/youtube'
import { LruCache } from '../shared/lru'
import { random, randomInt } from '../shared/rng'
import { applyModeWeights, contextNovelty, FLOW_MODES, longSessionWeights, normalizeMode } from './flow-context'
import { cachedArtistsByGenre } from './genres'
import * as playlists from './playlists'
import * as savedAlbums from './savedAlbums'
import { gatherFlowSources, type FlowSourcePool } from './flow-sources'
import {
  flushMetrics,
  recordListen,
  recordSession,
  recordStart,
  report as metricsReport
} from './flow-metrics'

/**
 * «Течение» — бесконечный поток рекомендаций по библиотеке.
 *
 * Не плейлист и не радио одного артиста: берём артистов, которых чаще лайкают
 * и слушают, достаём их «Похожих исполнителей», набираем пулы треков и
 * чередуем артистов по кругу. Свои треки из библиотеки почти не звучат
 * (примерно один на двадцать) — поток должен открывать новое, а не повторять
 * лайки. Когда пулы кончаются, подключается второй круг — соседи соседей.
 *
 * Всё на metadata YouTube Music: работает и без Плюса, и с ним.
 */

const RING2_PICKS = 6
const FIRST_FILL = 30
const REFILL = 20
/** минимум треков между «своими», чтобы они не шли подряд */
const LIBRARY_GAP = 12
/** сколько треков-якорей берём из библиотеки */
const ANCHORS = 12
/** сколько похожих треков запрашиваем у каждого якоря */
const ANCHOR_RELATED = 30
/** квота одного якоря на скользящие 30 треков */
const ANCHOR_QUOTA = 4
const ANCHOR_WINDOW = 30
/** сколько якорей меняем за одно пополнение */
const ROTATE_COUNT = 2
/** кэш Up next */
const RELATED_TTL = 6 * 60 * 60_000

export type FlowFeedback = 'more' | 'less' | 'skipArtist'

/**
 * F0-14: типы «Течения» живут в `shared/types.ts` — единый источник истины для
 * main и renderer. Здесь только импорт для кода и реэкспорт, чтобы не ломать
 * старые импорты вида `import type { FlowOptions } from './flow'`.
 */
import type {
  FlowAnchor,
  FlowAnchorRole,
  FlowInfo,
  FlowMode,
  FlowOptions,
  FlowReport,
  FlowRoute,
  FlowSeed,
  FlowStats,
  FlowTier,
  FlowTimelineItem,
  LastFlowInfo,
  TasteArtist
} from '../shared/types'
export type {
  FlowAnchor,
  FlowAnchorRole,
  FlowInfo,
  FlowMode,
  FlowOptions,
  FlowReport,
  FlowRoute,
  FlowSeed,
  FlowStats,
  FlowTier,
  FlowTimelineItem,
  LastFlowInfo,
  TasteArtist
} from '../shared/types'

const MAX_STREAM = 700
const MAX_ROUTES = 1200
/** F0-12: сессия старше недели уже не «продолжение» — её не предлагаем. */
const RESUME_MAX_AGE = 7 * 86_400_000

const PRESET = {
  novelty: 40,
  tiers: { hit: 0.4, recent: 0.4, deep: 0.2 } as Record<FlowTier, number>,
  recentDays: 21
}

/** Новизна 0 — больше знакомого, 100 — больше нового. */
export function weightsFor(novelty: number): Record<FlowTier, number> {
  const n = Math.max(0, Math.min(100, novelty)) / 100
  const deep = 0.12 + n * 0.28
  const hit = 0.52 - n * 0.3
  return { hit, recent: Math.max(0, 1 - hit - deep), deep }
}

/**
 * S19: доля трек-графа (Up next) в потоке.
 *
 * Раньше было жёстко 1: пока есть трек-пулы, `draw()` всегда сначала брал
 * трек-граф, а artist-пулы (`expand()` — соседи соседей) практически не
 * достигались. При обычной новизне трек-граф получает 0.6–0.8, остальное —
 * соседи по артистам, поэтому сетевое расширение снова имеет смысл.
 */
export function trackShareFor(novelty: number): number {
  const n = Math.max(0, Math.min(100, novelty)) / 100
  return 0.6 + n * 0.2
}

function applyNovelty(s: Session, value: number): void {
  s.novelty = Math.max(0, Math.min(100, Math.round(value)))
  s.tierWeights = applyModeWeights(weightsFor(s.novelty), s.mode)
  s.trackShare = trackShareFor(s.novelty)
  const shelf = 0.02 + (1 - s.novelty / 100) * 0.08
  s.shelfChance = Math.min(0.2, shelf * (FLOW_MODES[s.mode].shelfScale ?? 1))
}

/**
 * F0-3/F0-15: через сколько треков снова можно вставить «свой» трек.
 *
 * Вынесено отдельной чистой функцией, чтобы тест мог проверить частоту:
 * при `shelfChance` 0.068 (обычная новизна) интервал ≈ 15 треков, а не
 * «каждый батч» как было с `random < chance * len`.
 */
export function shelfTargetGap(shelfChance: number): number {
  return Math.max(LIBRARY_GAP, Math.round(1 / Math.max(0.005, shelfChance)))
}

interface Pool {
  id: string
  name: string
  tracks: Track[]
  /** артист уже есть в библиотеке */
  known: boolean
  source: 'artist' | 'track'
  anchor?: Track
  buckets: Record<FlowTier, Track[]>
  /** F1-3: пул из локальной подборки/плейлиста/новинок, а не из графа */
  extra?: boolean
}

export interface Session {
  seeds: FlowSeed[]
  anchors: FlowAnchor[]
  used: Set<string>
  /** нормализованные названия: один и тот же трек не должен идти дважды */
  keys: Set<string>
  pools: Pool[]
  /** артисты, чьи соседи ещё не подключены (для второго круга) */
  artists: { id: string; name: string; depth?: number }[]
  /** F1-2: докуда раскрыт artist-граф (0 — семена, 1 — соседи, 2 — глубже) */
  artistDepth: Map<string, number>
  /** с какого артиста продолжать раскрытие графа */
  artistsCursor: number
  /** F1-7: длительности последних треков — баланс коротких и длинных */
  recentDurations: number[]
  known: Set<string>
  libraryIds: Set<string>
  /** нормализованные имена артистов, которые есть в библиотеке */
  libraryArtists: Set<string>
  shelf: Track[]
  sinceLibrary: number
  /** с какого пула начинать круг: порядок артистов не должен повторяться */
  cursor: number
  /** сколько треков уже взято у знакомых и новых артистов */
  knownDrawn: number
  newDrawn: number
  /** 0 — больше знакомого, 100 — больше нового */
  novelty: number
  /** доля трек-графа в потоке */
  trackShare: number
  /** целевые доли хитов, новинок и глубины */
  tierWeights: Record<FlowTier, number>
  recentDays: number
  playedAt: Record<string, number>
  /** отдельные пулы Up next: по одному на якорь */
  trackPools: Pool[]
  tierDrawn: Record<FlowTier, number>
  /** сколько треков уже взято у «неожиданного» якоря */
  unexpectedDrawn: number
  /** id якорей, которые дали треки в последних ANCHOR_WINDOW */
  anchorRecent: string[]
  /** сколько треков дал каждый якорь за сессию */
  anchorYield: Map<string, number>
  /** ручная оценка якоря по дослушиваниям/пропускам */
  anchorScore: Map<string, number>
  /** закреплённые якоря */
  pinnedAnchors: Set<string>
  /** очередность ротации ролей */
  rotationCursor: number
  /** последняя позиция артиста в потоке */
  artistLastAt: Map<string, number>
  /** последние эпохи для ограничения однообразия */
  eraRecent: string[]
  /** сколько длинных треков подряд */
  longStreak: number
  /** сколько пополнений подряд дали мало треков */
  stagnantRefills: number
  /** F1-8: сколько было пополнений — чтобы не дёргать дорогое расширение графа */
  refills: number
  /** сколько раз сработал второй шаг */
  secondHops: number
  /** вероятность вставки своего трека */
  shelfChance: number
  /** F2-4: режим потока и ограничения по длительности треков */
  mode: FlowMode
  durationMin: number
  durationMax: number
  /** аварийно разрешить глубину, если другие категории закончились */
  deepRelief: boolean
  /** треки, для которых уже запрашивали второй шаг трек-графа */
  secondHopSeeds: Set<string>
  sourceDrawn: { artist: number; track: number }
  artistCounts: Map<string, number>
  hitCounts: Map<string, number>
  albumCounts: Map<string, number>
  /** артисты, закреплённые вручную */
  included: Set<string>
  /** артисты, исключённые вручную */
  excluded: Set<string>
  /** артисты, которых пропустили во время сессии */
  blocked: Set<string>
  /** артисты, которые должны звучать чаще */
  boosted: Set<string>
  /** id артиста → имя семени, от которого он пришёл */
  parents: Map<string, string>
  /** почему играет конкретный трек */
  routes: Map<string, FlowRoute>
  /** вес семян для полоски в интерфейсе */
  seedWeights: Map<string, number>
  /** всё, что уже выдал поток: для сохранения в плейлист */
  stream: Track[]
  stats: {
    tracks: number
    seconds: number
    artists: Set<string>
    knownArtists: Set<string>
    started: number
    completed: number
    skipped: number
    partial: number
  }
}

let session: Session | null = null
let sessionQueue: Track[] = []
let sessionIndex = 0
/** кэш Up next по video id */
const relatedCache = new LruCache<Track[]>({ max: 240, ttlMs: RELATED_TTL })
/** первый артист прошлой сборки — новую начинаем с другого */
let lastOpenedArtist = ''

interface Discovery {
  name: string
  coverUrl?: string
  at: number
}

let storeLoaded = false
/**
 * Вкус трека: не голый счётчик пропусков, а оценка (дослушал — плюс, рано
 * выключил — минус). Порог бана низкий, а оценка затухает со временем, поэтому
 * «не понравился 2 раза» — это не пожизненный запрет (F0-1/F0-5).
 */
export interface TasteEntry {
  score: number
  at: number
}

/** Ниже этого трек не ставим. 2 ранних скипа подряд ≈ −2.4. */
export const TRACK_BLOCK_SCORE = -1.6
/** Ниже этого артист не попадает в поток. */
export const ARTIST_BLOCK_SCORE = -8
/** Оценки затухают: через месяц старый бан перестаёт действовать. */
export const TASTE_DECAY_PER_DAY = 0.98
const TASTE_MAX = 30

let blockedArtists = new Set<string>()
let discoveriesMap = new Map<string, Discovery>()
/** id трека → оценка прослушиваний (см. TasteEntry). */
let trackTaste = new Map<string, TasteEntry>()
/** имя артиста → накопленный вкус: чаще/реже. */
let artistTaste = new Map<string, TasteEntry>()
/**
 * Идея 10: артисты, чью оценку пользователь выставил вручную, и их
 * отображаемые имена (ключ taste-файла — нормализованное имя).
 */
let manualArtists = new Set<string>()
let artistNames = new Map<string, string>()

/**
 * F0-4: память прослушанного между сессиями. Раньше `used/keys` жили только
 * в текущей сессии, и после перезапуска «Течение» могло выдать вчерашний трек.
 * Храним только время последнего прослушивания и не блокируем навсегда.
 */
const HEARD_TTL = 14 * 86_400_000
const HEARD_HARD_TTL = 30 * 86_400_000
const HEARD_LIMIT = 2000
let heardAt = new Map<string, number>()

function flowStorePath(name: string): string {
  return path.join(app.getPath('userData'), name)
}

const SESSION_FILE = 'flow-session.json'

export interface PersistedFlow {
  v: 1
  at: number
  s: Record<string, unknown>
  queue?: Track[]
  index?: number
}

export function serializeSession(s: Session): PersistedFlow {
  return {
    v: 1,
    at: Date.now(),
    s: {
      seeds: s.seeds,
      anchors: s.anchors,
      used: [...s.used],
      keys: [...s.keys],
      pools: s.pools,
      artists: s.artists,
      artistDepth: [...s.artistDepth],
      artistsCursor: s.artistsCursor,
      recentDurations: s.recentDurations,
      known: [...s.known],
      libraryIds: [...s.libraryIds],
      libraryArtists: [...s.libraryArtists],
      shelf: s.shelf,
      sinceLibrary: s.sinceLibrary,
      cursor: s.cursor,
      knownDrawn: s.knownDrawn,
      newDrawn: s.newDrawn,
      novelty: s.novelty,
      trackShare: s.trackShare,
      tierWeights: s.tierWeights,
      recentDays: s.recentDays,
      playedAt: s.playedAt,
      trackPools: s.trackPools,
      tierDrawn: s.tierDrawn,
      unexpectedDrawn: s.unexpectedDrawn,
      anchorRecent: s.anchorRecent,
      anchorYield: [...s.anchorYield],
      anchorScore: [...s.anchorScore],
      pinnedAnchors: [...s.pinnedAnchors],
      rotationCursor: s.rotationCursor,
      artistLastAt: [...s.artistLastAt],
      eraRecent: s.eraRecent,
      longStreak: s.longStreak,
      stagnantRefills: s.stagnantRefills,
      refills: s.refills,
      secondHops: s.secondHops,
      shelfChance: s.shelfChance,
      mode: s.mode,
      durationMin: s.durationMin,
      durationMax: s.durationMax,
      deepRelief: s.deepRelief,
      secondHopSeeds: [...s.secondHopSeeds],
      sourceDrawn: s.sourceDrawn,
      artistCounts: [...s.artistCounts],
      hitCounts: [...s.hitCounts],
      albumCounts: [...s.albumCounts],
      included: [...s.included],
      excluded: [...s.excluded],
      blocked: [...s.blocked],
      boosted: [...s.boosted],
      parents: [...s.parents],
      routes: [...s.routes],
      seedWeights: [...s.seedWeights],
      stream: s.stream,
      stats: {
        tracks: s.stats.tracks,
        seconds: s.stats.seconds,
        artists: [...s.stats.artists],
        knownArtists: [...s.stats.knownArtists],
        started: s.stats.started,
        completed: s.stats.completed,
        skipped: s.stats.skipped,
        partial: s.stats.partial
      }
    }
  }
}

export function restoreSession(data: Record<string, unknown>): Session {
  const d = data as Partial<Session> & Record<string, unknown>
  return {
    seeds: d.seeds ?? [],
    anchors: d.anchors ?? [],
    used: new Set(d.used ?? []),
    keys: new Set(d.keys ?? []),
    pools: d.pools ?? [],
    artists: d.artists ?? [],
    artistDepth: new Map(d.artistDepth ?? []),
    artistsCursor: d.artistsCursor ?? 0,
    recentDurations: d.recentDurations ?? [],
    known: new Set(d.known ?? []),
    libraryIds: new Set(d.libraryIds ?? []),
    libraryArtists: new Set(d.libraryArtists ?? []),
    shelf: d.shelf ?? [],
    sinceLibrary: d.sinceLibrary ?? LIBRARY_GAP,
    cursor: d.cursor ?? 0,
    knownDrawn: d.knownDrawn ?? 0,
    newDrawn: d.newDrawn ?? 0,
    novelty: d.novelty ?? PRESET.novelty,
    trackShare: d.trackShare ?? trackShareFor(d.novelty ?? PRESET.novelty),
    tierWeights: d.tierWeights ?? weightsFor(d.novelty ?? PRESET.novelty),
    recentDays: d.recentDays ?? PRESET.recentDays,
    playedAt: d.playedAt ?? {},
    trackPools: d.trackPools ?? [],
    tierDrawn: d.tierDrawn ?? { hit: 0, recent: 0, deep: 0 },
    unexpectedDrawn: d.unexpectedDrawn ?? 0,
    anchorRecent: d.anchorRecent ?? [],
    anchorYield: new Map(d.anchorYield ?? []),
    anchorScore: new Map(d.anchorScore ?? []),
    pinnedAnchors: new Set(d.pinnedAnchors ?? []),
    rotationCursor: d.rotationCursor ?? 0,
    artistLastAt: new Map(d.artistLastAt ?? []),
    eraRecent: d.eraRecent ?? [],
    longStreak: d.longStreak ?? 0,
    stagnantRefills: d.stagnantRefills ?? 0,
    refills: d.refills ?? 0,
    secondHops: d.secondHops ?? 0,
    shelfChance: d.shelfChance ?? 0.05,
    mode: normalizeMode(d.mode),
    durationMin: d.durationMin ?? 0,
    durationMax: d.durationMax ?? 0,
    deepRelief: false,
    secondHopSeeds: new Set(d.secondHopSeeds ?? []),
    sourceDrawn: d.sourceDrawn ?? { artist: 0, track: 0 },
    artistCounts: new Map(d.artistCounts ?? []),
    hitCounts: new Map(d.hitCounts ?? []),
    albumCounts: new Map(d.albumCounts ?? []),
    included: new Set(d.included ?? []),
    excluded: new Set(d.excluded ?? []),
    blocked: new Set(d.blocked ?? []),
    boosted: new Set(d.boosted ?? []),
    parents: new Map(d.parents ?? []),
    routes: new Map(d.routes ?? []),
    seedWeights: new Map(d.seedWeights ?? []),
    stream: d.stream ?? [],
    stats: {
      tracks: d.stats?.tracks ?? 0,
      seconds: d.stats?.seconds ?? 0,
      artists: new Set(d.stats?.artists ?? []),
      knownArtists: new Set(d.stats?.knownArtists ?? []),
      started: d.stats?.started ?? 0,
      completed: d.stats?.completed ?? 0,
      skipped: d.stats?.skipped ?? 0,
      partial: d.stats?.partial ?? 0
    }
  }
}

/**
 * S10: сохранения «Течения» троттлим. Раньше `saveSession()` вызывался на
 * каждый listen/feedback/more и писал сотни КБ (пулы, stream, очередь) с
 * tmp+fsync+`.bak`; `saveTaste()` — до 2000 артистов. На каждый переход трека
 * это лишняя нагрузка на диск и возможные фризы UI.
 *
 * Гарантированный flush: по таймеру (1.2–2 с) и принудительно через
 * `flushFlowStores()` — зона A может вызвать его на `before-quit`, даже если
 * не знает о внутренних таймерах.
 */
const SESSION_SAVE_DELAY_MS = 4_000
const TASTE_SAVE_DELAY_MS = 2_000
const FLOW_STORE_DELAY_MS = 1_500

let sessionTimer: ReturnType<typeof setTimeout> | null = null
let sessionDirty = false
let tasteTimer: ReturnType<typeof setTimeout> | null = null
let tasteDirty = false
const flowStoreTimers = new Map<string, ReturnType<typeof setTimeout>>()
const flowStorePending = new Map<string, unknown>()

function saveSessionNow(): void {
  if (!session) return
  sessionDirty = false
  trimSession(session)
  const data = serializeSession(session)
  data.queue = sessionQueue.slice(0, 500)
  data.index = sessionIndex
  // F1-9: в файл сессии пишем только то, что нужно для «продолжить», а не всю
  // историю: 700 треков и 1200 маршрутов давали запись сотнями КБ каждые 1.2 с.
  const persisted = data.s as { stream?: Track[]; routes?: [string, FlowRoute][] }
  if (Array.isArray(persisted.stream) && persisted.stream.length > 200) {
    persisted.stream = persisted.stream.slice(-200)
  }
  if (Array.isArray(persisted.routes) && persisted.routes.length > 200) {
    const keep = new Set((persisted.stream ?? []).map((track) => track.id))
    persisted.routes = persisted.routes.filter(([id]) => keep.has(id))
  }
  // Не блокируем main на каждом пропуске/пополнении: jsonStore сериализует
  // записи по файлу, пишет уникальный tmp, делает fsync и держит `.bak`.
  void writeJson(flowStorePath(SESSION_FILE), data)
}

function saveSession(): void {
  if (!session) return
  sessionDirty = true
  if (sessionTimer) return
  sessionTimer = setTimeout(() => {
    sessionTimer = null
    if (sessionDirty) saveSessionNow()
  }, SESSION_SAVE_DELAY_MS)
}

function saveTasteNow(): void {
  tasteDirty = false
  // 4.4: файл вкуса не должен расти бесконечно — обрезаем перед записью.
  dropWeakTaste(artistTaste)
  dropWeakTaste(trackTaste)
  capStore(artistTaste, ARTIST_LIMIT)
  capStore(trackTaste, SKIP_LIMIT)
  saveFlowStore('flow-taste.json', {
    v: 2,
    tracks: Object.fromEntries(trackTaste),
    artists: Object.fromEntries(artistTaste),
    manual: [...manualArtists],
    names: Object.fromEntries(artistNames)
  })
}

/** Вкус (артисты/пропуски) тоже пишется пачкой, а не на каждое событие. */
function saveTaste(): void {
  tasteDirty = true
  if (tasteTimer) return
  tasteTimer = setTimeout(() => {
    tasteTimer = null
    if (tasteDirty) saveTasteNow()
  }, TASTE_SAVE_DELAY_MS)
}

function flushFlowStore(name: string): void {
  const timer = flowStoreTimers.get(name)
  if (timer) {
    clearTimeout(timer)
    flowStoreTimers.delete(name)
  }
  if (!flowStorePending.has(name)) return
  const data = flowStorePending.get(name)
  flowStorePending.delete(name)
  void writeJson(flowStorePath(name), data)
}

/** Сбрасывает все отложенные записи «Течения» на диск немедленно. */
export function flushFlowStores(): void {
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = null
  }
  if (sessionDirty) saveSessionNow()
  if (tasteTimer) {
    clearTimeout(tasteTimer)
    tasteTimer = null
  }
  if (tasteDirty) saveTasteNow()
  for (const name of flowStoreTimers.keys()) flushFlowStore(name)
  flushMetrics()
}

function readSession(): PersistedFlow | null {
  const result = readJson<Partial<PersistedFlow>>(flowStorePath(SESSION_FILE), {
    fallback: {},
    validate: (value) => {
      const parsed = value as Partial<PersistedFlow> | null
      return Boolean(parsed && parsed.v === 1 && parsed.s && typeof parsed.s === 'object')
    }
  })
  if (result.value.v !== 1 || !result.value.s) return null
  return result.value as PersistedFlow
}

export function lastFlow(): LastFlowInfo {
  if (session) {
    return {
      available: session.stream.length > 0,
      tracks: session.stream.length,
      savedAt: Date.now(),
      stale: false
    }
  }
  const parsed = readSession()
  const stream = parsed?.s.stream
  if (!parsed || !Array.isArray(stream)) {
    return { available: false, tracks: 0, savedAt: 0, stale: false }
  }
  const savedAt = Number(parsed.at) || 0
  return {
    available: stream.length > 0,
    tracks: stream.length,
    savedAt,
    stale: Date.now() - savedAt > RESUME_MAX_AGE
  }
}

export function resume(): { tracks: Track[]; info: FlowInfo; queue: Track[]; index: number } {
  const parsed = readSession()
  if (!parsed) throw new Error('Прошлого потока нет — запустите новый.')
  if (Date.now() - (Number(parsed.at) || 0) > RESUME_MAX_AGE) {
    throw new Error('Прошлый поток уже старый — запустите новый.')
  }
  session = restoreSession(parsed.s)
  sessionQueue = Array.isArray(parsed.queue) ? parsed.queue : []
  sessionIndex = Math.max(0, Math.min(sessionQueue.length - 1, Number(parsed.index) || 0))
  return { tracks: session.stream, info: info(), queue: sessionQueue, index: sessionIndex }
}

/**
 * Идея 4: история сыгранного для «Реки сессии».
 *
 * Берём stream (что поток реально выдал) и playedAt (когда трек играл), плюс
 * маршруты «почему он здесь». После перезапуска данные читаются из
 * persisted-сессии: река должна переживать закрытие приложения.
 */
export function timeline(limit = 60): FlowTimelineItem[] {
  const max = Math.max(1, Math.min(Math.floor(Number(limit) || 60), 200))
  if (session) return buildTimeline(session.stream, session.playedAt, session.routes, max)
  const parsed = readSession()
  if (!parsed) return []
  const rawRoutes = parsed.s.routes
  const routes = new Map<string, FlowRoute>(
    Array.isArray(rawRoutes) ? (rawRoutes as [string, FlowRoute][]) : []
  )
  const rawStream = parsed.s.stream
  const stream = Array.isArray(rawStream) ? (rawStream as Track[]) : []
  const rawPlayedAt = parsed.s.playedAt
  const playedAt =
    rawPlayedAt && typeof rawPlayedAt === 'object'
      ? (rawPlayedAt as Record<string, number>)
      : {}
  return buildTimeline(stream, playedAt, routes, max)
}

/** Общая сборка «реки»: порядок по времени, маршруты — если ещё в памяти. */
function buildTimeline(
  stream: Track[],
  playedAt: Record<string, number>,
  routes: Map<string, FlowRoute>,
  limit: number
): FlowTimelineItem[] {
  const items: FlowTimelineItem[] = stream.map((track) => ({
    track,
    playedAt: Number(playedAt[track.id]) || 0,
    route: routes.get(track.id)
  }))
  // stream уже хронологический; сортируем по времени там, где оно известно,
  // чтобы «река» не путалась после повторного проигрывания трека
  items.sort((a, b) => (a.playedAt || 0) - (b.playedAt || 0))
  return items.slice(-limit)
}

/** Очередь, которую сейчас показывает плеер, — для точного продолжения. */
export function setQueue(queue: Track[], index: number): void {
  sessionQueue = Array.isArray(queue) ? queue : []
  sessionIndex = Math.max(0, Math.min(sessionQueue.length - 1, Number(index) || 0))
  saveSession()
}

function loadFlowStores(): void {
  if (storeLoaded) return
  storeLoaded = true
  const blocked = readJson<unknown>(flowStorePath('flow-blocked.json'), { fallback: [] })
  blockedArtists = Array.isArray(blocked.value)
    ? new Set(blocked.value.map((x) => flat(String(x))).filter(Boolean))
    : new Set()
  const list = readJson<unknown>(flowStorePath('flow-discoveries.json'), { fallback: [] })
  discoveriesMap = new Map()
  if (Array.isArray(list.value)) {
    for (const item of list.value as Discovery[]) {
      if (item?.name) discoveriesMap.set(flat(item.name), item)
    }
  }
  const taste = readJson<unknown>(flowStorePath('flow-taste.json'), { fallback: {} })
  trackTaste = new Map()
  artistTaste = new Map()
  manualArtists = new Set()
  artistNames = new Map()
  const now = Date.now()
  const value = (taste.value ?? {}) as {
    v?: number
    tracks?: Record<string, unknown>
    artists?: Record<string, unknown>
    manual?: unknown
    names?: Record<string, unknown>
  }
  // Идея 10: ручные пометки и красивые имена живут рядом с оценками.
  if (Array.isArray(value.manual)) {
    for (const raw of value.manual) {
      const key = flat(String(raw))
      if (key) manualArtists.add(key)
    }
  }
  for (const [key, raw] of Object.entries(value.names ?? {})) {
    if (typeof raw === 'string' && raw.trim()) artistNames.set(flat(key), raw.trim())
  }
  if (value.v === 2) {
    for (const [id, raw] of Object.entries(value.tracks ?? {})) {
      const entry = asTasteEntry(raw, now)
      if (entry) trackTaste.set(id, entry)
    }
    for (const [name, raw] of Object.entries(value.artists ?? {})) {
      const entry = asTasteEntry(raw, now)
      if (entry) artistTaste.set(flat(name), entry)
    }
  } else {
    // Миграция v1: счётчики пропусков и числовые вкусы артистов.
    for (const [id, raw] of Object.entries(value.tracks ?? {})) {
      if (typeof raw === 'number' && raw > 0) trackTaste.set(id, { score: -raw, at: now })
    }
    for (const [name, raw] of Object.entries(value.artists ?? {})) {
      if (typeof raw === 'number' && Math.abs(raw) > 0.01) {
        artistTaste.set(flat(name), { score: raw, at: now })
      }
    }
  }
  // Старые баны не должны жить вечно (F0-5): оценка затухает со временем.
  decayTaste(trackTaste)
  decayTaste(artistTaste)
  loadHeard()
}

/** F0-4: загрузка памяти прослушанного (id → время последнего прослушивания). */
function loadHeard(): void {
  const raw = readJson<unknown>(flowStorePath('flow-heard.json'), { fallback: {} })
  heardAt = new Map()
  const now = Date.now()
  const value = (raw.value ?? {}) as { tracks?: Record<string, unknown> }
  for (const [id, at] of Object.entries(value.tracks ?? {})) {
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (now - at > HEARD_HARD_TTL) continue
    heardAt.set(id, at)
  }
}

/** Недавно (≤14 дней) уже играл в потоке — второй раз не ставим. */
function heardRecently(track: Pick<Track, 'id'>): boolean {
  loadFlowStores()
  const at = heardAt.get(track.id)
  return at !== undefined && Date.now() - at < HEARD_TTL
}

function rememberHeard(track: Track): void {
  if (!track?.id) return
  heardAt.delete(track.id)
  heardAt.set(track.id, Date.now())
  if (heardAt.size > HEARD_LIMIT) {
    for (const id of heardAt.keys()) {
      heardAt.delete(id)
      if (heardAt.size <= HEARD_LIMIT) break
    }
  }
  saveFlowStore('flow-heard.json', { v: 1, tracks: Object.fromEntries(heardAt) })
}

export function asTasteEntry(value: unknown, now: number): TasteEntry | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Partial<TasteEntry>
  const score = typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : null
  if (score === null || Math.abs(score) < 0.01) return null
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0 ? entry.at : now
  return { score, at }
}

/** Загруженные оценки «стареют»: через месяц старый бан почти не действует. */
export function decayTaste(map: Map<string, TasteEntry>, now = Date.now()): void {
  for (const [key, entry] of map) {
    const days = Math.max(0, (now - entry.at) / 86_400_000)
    const score = entry.score * Math.pow(TASTE_DECAY_PER_DAY, days)
    if (Math.abs(score) < 0.1) map.delete(key)
    else map.set(key, { score, at: now })
  }
}

export function tasteOf(map: Map<string, TasteEntry>, key: string): number {
  return map.get(key)?.score ?? 0
}

/** Изменяет оценку и запоминает время: затухание считается от последнего события. */
export function applyTaste(map: Map<string, TasteEntry>, key: string, delta: number, now = Date.now()): void {
  if (!key || !Number.isFinite(delta) || !delta) return
  const prev = map.get(key)?.score ?? 0
  const score = Math.max(-TASTE_MAX, Math.min(TASTE_MAX, prev + delta))
  if (Math.abs(score) < 0.01) {
    map.delete(key)
    return
  }
  map.set(key, { score, at: now })
}

function isTasteBlocked(track: Track): boolean {
  loadFlowStores()
  return tasteOf(trackTaste, track.id) <= TRACK_BLOCK_SCORE
}

/** Слишком часто пропускаемый артист перестаёт попадать в поток. */
function isArtistTasteBlocked(name: string): boolean {
  loadFlowStores()
  return tasteOf(artistTaste, flat(name)) <= ARTIST_BLOCK_SCORE
}

/** S10: мелкие файлы «Течения» тоже пишем не чаще раза в 1.5 с на файл. */
function saveFlowStore(name: string, data: unknown): void {
  flowStorePending.set(name, data)
  if (flowStoreTimers.has(name)) return
  const timer = setTimeout(() => {
    flowStoreTimers.delete(name)
    flushFlowStore(name)
  }, FLOW_STORE_DELAY_MS)
  flowStoreTimers.set(name, timer)
}

function isBlocked(name: string): boolean {
  loadFlowStores()
  return blockedArtists.has(flat(name))
}

function rememberDiscovery(name: string, coverUrl?: string): void {
  loadFlowStores()
  const key = flat(name)
  if (!key || discoveriesMap.has(key)) return
  discoveriesMap.set(key, { name, coverUrl, at: Date.now() })
  saveFlowStore('flow-discoveries.json', [...discoveriesMap.values()].slice(-200))
}

/** Параллельные запросы с ограничением: страницы артистов тяжёлые. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = Array.from({ length: items.length }, (): R | null => null)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    while (next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch {
        out[i] = null
      }
    }
  })
  await Promise.all(workers)
  return out
}

function flat(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Запоминает человеческое имя артиста: ключ вкуса нормализован. */
function rememberArtistName(key: string, name: string): void {
  const clean = name?.trim()
  if (!key || !clean) return
  if (artistNames.get(key) !== clean) artistNames.set(key, clean)
}

/** Ключ трека по названию: без фитов и скобок, слова по алфавиту. */
function keyOf(title: string): string {
  return [...new Set(flat(title).split(' ').filter(Boolean))].sort().join(' ')
}

/**
 * S9: ключ дедупликации — название + первый артист. Раньше ключ был только по
 * названию, и две разные песни «Intro»/«Home» разных артистов считались одной:
 * вторая навсегда выпадала из «Течения».
 */
export function trackKey(track: Pick<Track, 'title' | 'artist' | 'artists'>): string {
  const title = keyOf(track.title)
  const artist = flat(track.artists?.[0]?.name ?? track.artist ?? '')
  return `${title}|${artist}`
}

const artistOf = (t: Track): string =>
  (t.artists?.[0]?.name ?? t.artist ?? '').split(',')[0].trim()

function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[list[i], list[j]] = [list[j], list[i]]
  }
  return list
}

/**
 * Пропускать ли артиста в жанровый поток: своих (помеченных другим жанром)
 * отсекаем, неизвестных пускаем — они соседи по графу и почти всегда в тему,
 * а теги для всех соседей тянуть слишком дорого.
 */
function keepArtist(s: Session, name: string): boolean {
  const key = flat(name)
  if (s.excluded.has(key) || s.blocked.has(key)) return false
  return true
}

const DERIVATIVE =
  /(slowed|reverb|nightcore|sped\s*up|speed\s*up|8d|cover|karaoke|instrumental|lyrics?|mashup|bootleg|remix|ремикс|кавер|караоке|замедлен|ускорен|реверб|реакц|смотрит|обзор|разбор|подкаст|интервью|react)/i

function isDerivative(title: string): boolean {
  return DERIVATIVE.test(title)
}

function isRecentYear(year: string | undefined): boolean {
  const n = Number(year)
  if (!Number.isFinite(n) || n < 1900) return false
  return n >= new Date().getFullYear() - 1
}

/** Хиты — начало каталога, новинки — свежие годы, остальное — глубина. */
function tierOf(track: Track, index: number): FlowTier {
  if (index < 5) return 'hit'
  // «Новинка» — только если год действительно известен и свежий.
  if (isRecentYear(track.year)) return 'recent'
  return 'deep'
}

function emptyBuckets(): Record<FlowTier, Track[]> {
  return { hit: [], recent: [], deep: [] }
}

function deepBlocked(s: Session): boolean {
  if (s.deepRelief) return false
  const total = s.tierDrawn.hit + s.tierDrawn.recent + s.tierDrawn.deep
  if (total < 6) return false
  // Небольшой запас сверх целевой доли: глубина не должна разрастаться,
  // когда новинок в пулах мало.
  const cap = Math.max(1, Math.round(total * (s.tierWeights.deep + 0.03)))
  return s.tierDrawn.deep >= cap
}

function tierOrder(s: Session): FlowTier[] {
  const total = s.tierDrawn.hit + s.tierDrawn.recent + s.tierDrawn.deep
  const order: FlowTier[] = ['hit', 'recent', 'deep']
  if (total < 3) return order
  return order
    .filter((tier) => tier !== 'deep' || !deepBlocked(s))
    .map((tier) => ({
      tier,
      // F1-4: длинная сессия сама уходит в глубину.
      gap: longSessionWeights(s.tierWeights, total)[tier] - (total ? s.tierDrawn[tier] / total : 0)
    }))
    .sort((a, b) => b.gap - a.gap)
    .map((x) => x.tier)
}

function recentlyPlayed(s: Session, track: Track): boolean {
  const at = s.playedAt[track.id]
  if (!at) return false
  return Date.now() - at < s.recentDays * 24 * 60 * 60 * 1000
}

function anchorKey(track: Track): string {
  return `${flat(track.title)}|${flat(artistOf(track))}`
}

function uniqueAnchors(list: FlowAnchor[]): FlowAnchor[] {
  const seen = new Set<string>()
  const out: FlowAnchor[] = []
  for (const a of list) {
    if (!a?.track?.id) continue
    const key = anchorKey(a.track)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(a)
  }
  return out
}

interface AnchorPools {
  all: Track[]
  liked: Track[]
  likesNew: Track[]
  recent: Track[]
  topArtists: { name: string; tracks: Track[] }[]
  topPool: Track[]
  middle: Track[]
  outside: Track[]
  historyTop: { name: string; tracks: Track[] }[]
  byId: Set<string>
}

/** Одни и те же правила для первичного выбора и для ротации якорей. */
function buildAnchorPools(lib: ReturnType<typeof snapshot>, pass: (name: string) => boolean): AnchorPools {
  const eligible = (t: Track): boolean =>
    Boolean(t) &&
    t.provider === 'youtube' &&
    t.playable &&
    !isDerivative(t.title) &&
    !isTasteBlocked(t) &&
    !isArtistTasteBlocked(t.artist) &&
    pass(t.artist)
  const liked = lib.likes.filter(eligible)
  const history = lib.history.filter(eligible)
  const all = [...liked, ...history]
  const likedAt = lib.likedAt ?? {}
  const likesNew = [...liked].sort((a, b) => (likedAt[b.id] ?? 0) - (likedAt[a.id] ?? 0))
  const historyNew = [...history].sort(
    (a, b) => (lib.playedAt[b.id] ?? 0) - (lib.playedAt[a.id] ?? 0)
  )
  const artistOfTrack = (t: Track): string => flat(artistOf(t))

  const artistsFrom = (tracks: Track[]): Map<string, Track[]> => {
    const map = new Map<string, Track[]>()
    for (const t of tracks) {
      const key = artistOfTrack(t)
      if (!key) continue
      const list = map.get(key) ?? []
      list.push(t)
      map.set(key, list)
    }
    return map
  }

  const likeArtists = artistsFrom(liked)
  const topArtists = [...likeArtists.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, tracks]) => ({ name, tracks }))

  // Если YouTube-лайков мало, добираем частых артистов из YouTube-истории.
  if (topArtists.length < 8) {
    const known = new Set(topArtists.map((x) => x.name))
    for (const [name, tracks] of [...artistsFrom(history).entries()].sort(
      (a, b) => b[1].length - a[1].length
    )) {
      if (known.has(name)) continue
      topArtists.push({ name, tracks })
      if (topArtists.length >= 8) break
    }
  }

  const recent = likesNew.length ? likesNew : historyNew
  const n = recent.length
  const midStart = Math.floor(n * 0.4)
  const midEnd = Math.max(midStart + 1, Math.ceil(n * 0.6))
  const middle = recent.slice(midStart, midEnd)
  const topNames = new Set(topArtists.map((x) => x.name))
  const outside = all.filter((t) => !topNames.has(artistOfTrack(t)))

  const likedArtists = new Set(liked.map(artistOfTrack).filter(Boolean))
  const historyCounts = new Map<string, number>()
  for (const t of history) {
    const key = artistOfTrack(t)
    if (!key) continue
    historyCounts.set(key, (historyCounts.get(key) ?? 0) + 1)
  }
  const historyAll = [...historyCounts.entries()].sort((a, b) => b[1] - a[1])
  const historyTop = historyAll
    .filter(([name]) => likedArtists.has(name))
    .map(([name]) => ({ name, tracks: liked.filter((t) => artistOfTrack(t) === name) }))
    .filter((x) => x.tracks.length)
  if (!historyTop.length) {
    for (const [name] of historyAll) {
      const tracks = liked.filter((t) => artistOfTrack(t) === name)
      if (tracks.length) historyTop.push({ name, tracks })
    }
  }
  if (!historyTop.length) {
    for (const [name] of historyAll) {
      const tracks = history.filter((t) => artistOfTrack(t) === name)
      if (tracks.length) historyTop.push({ name, tracks })
    }
  }

  return {
    all,
    liked,
    likesNew,
    recent,
    topArtists,
    topPool: topArtists.flatMap((x) => x.tracks),
    middle,
    outside,
    historyTop,
    byId: new Set(all.map((t) => t.id))
  }
}

function pickAnchors(
  lib: ReturnType<typeof snapshot>,
  startTracks: Track[],
  pass: (name: string) => boolean
): FlowAnchor[] {
  const pools = buildAnchorPools(lib, pass)
  const chosen: FlowAnchor[] = []
  const artistOfTrack = (t: Track): string => flat(artistOf(t))
  const artistUsed = (track: Track): boolean =>
    chosen.some((a) => artistOfTrack(a.track) === artistOfTrack(track))

  const add = (track: Track | undefined, role: FlowAnchorRole, strictArtist = false): boolean => {
    if (!track || !track.id) return false
    // S2: ручные якоря (контекст запуска: трек/альбом/плейлист) принимаем даже
    // вне библиотеки — раньше трек не из лайков/истории молча отбрасывался.
    if (role !== 'manual' && !pools.byId.has(track.id)) return false
    if (!track.playable) return false
    if (chosen.some((a) => anchorKey(a.track) === anchorKey(track))) return false
    if (strictArtist && artistUsed(track)) return false
    chosen.push({ track, role })
    return true
  }

  const pickRandom = (
    pool: Track[],
    role: FlowAnchorRole,
    count: number,
    distinctArtists = false
  ): number => {
    let picked = 0
    const tryPool = (strict: boolean): void => {
      for (const t of shuffle([...pool])) {
        if (picked >= count) return
        if (chosen.some((a) => a.track.id === t.id)) continue
        if (strict && distinctArtists && artistUsed(t)) continue
        if (add(t, role, strict && distinctArtists)) picked++
      }
    }
    tryPool(true)
    if (picked < count) tryPool(false)
    return picked
  }

  // Явный запуск от трека/альбома/плейлиста: эти треки важнее случайного выбора.
  for (const t of startTracks.slice(0, ANCHORS)) add(t, 'manual')

  // 1–4: четыре случайных трека из 35 последних лайков.
  pickRandom(pools.recent.slice(0, 35), 'like', 4)

  // 5–9: пять треков от самых частых артистов в лайках.
  let topPicks = 0
  for (const entry of shuffle(pools.topArtists)) {
    if (topPicks >= 5) break
    if (pickRandom(entry.tracks, 'top', 1, true) > 0) topPicks++
  }
  if (topPicks < 5) pickRandom(pools.topPool, 'top', 5 - topPicks, false)

  // 8: один случайный трек из середины списка лайков.
  pickRandom(pools.middle.length ? pools.middle : pools.recent, 'middle', 1, true)

  // 9: случайный «неожиданный» трек — вне верхних артистов по лайкам.
  pickRandom(pools.outside.length ? pools.outside : pools.all, 'unexpected', 1, true)

  // 10: случайный трек артиста, который чаще всего в истории и есть в лайках.
  for (const entry of pools.historyTop) {
    if (chosen.length >= ANCHORS) break
    if (artistUsed({ id: '', artist: entry.name } as Track)) continue
    if (pickRandom(entry.tracks, 'history', 1, false) > 0) break
  }
  if (!chosen.some((a) => a.role === 'history') && pools.historyTop.length) {
    pickRandom(pools.historyTop[0].tracks, 'history', 1, false)
  }

  // Если библиотека маленькая — добираем оставшиеся слоты без строгих правил.
  for (const t of [...pools.recent, ...pools.all]) {
    if (chosen.length >= ANCHORS) break
    add(t, chosen.length < 2 ? 'like' : 'middle', false)
  }

  return uniqueAnchors(chosen).slice(0, ANCHORS)
}

function pickReplacement(
  pools: AnchorPools,
  role: 'like' | 'top' | 'middle' | 'history',
  current: FlowAnchor[]
): Track | null {
  const usedKeys = new Set(current.map((a) => anchorKey(a.track)))
  const usedArtists = new Set(current.map((a) => flat(artistOf(a.track))))
  const free = (t: Track, artistStrict: boolean): boolean =>
    !usedKeys.has(anchorKey(t)) && (!artistStrict || !usedArtists.has(flat(artistOf(t))))

  if (role === 'like') {
    for (const t of shuffle(pools.recent.slice(0, 35))) {
      if (free(t, true)) return t
    }
    for (const t of shuffle(pools.recent.slice(0, 35))) {
      if (free(t, false)) return t
    }
    return null
  }

  if (role === 'top') {
    for (const entry of shuffle(pools.topArtists)) {
      const options = shuffle(entry.tracks.filter((t) => free(t, true)))
      if (options[0]) return options[0]
    }
    for (const t of shuffle(pools.topPool)) if (free(t, false)) return t
    return null
  }

  if (role === 'middle') {
    for (const t of shuffle(pools.middle.length ? pools.middle : pools.recent)) {
      if (free(t, true)) return t
    }
    for (const t of shuffle(pools.middle.length ? pools.middle : pools.recent)) {
      if (free(t, false)) return t
    }
    return null
  }

  for (const entry of pools.historyTop) {
    if (usedArtists.has(entry.name)) continue
    const options = shuffle(entry.tracks.filter((t) => free(t, false)))
    if (options[0]) return options[0]
  }
  for (const entry of pools.historyTop) {
    const options = shuffle(entry.tracks.filter((t) => free(t, false)))
    if (options[0]) return options[0]
  }
  return null
}

function poolsFrom(
  profiles: ({ id: string; name: string; tracks: Track[] } | null)[],
  libraryIds: Set<string>,
  used: Set<string>,
  keys: Set<string>,
  routes?: Map<string, FlowRoute>,
  routeFor?: (p: { id: string; name: string }) => FlowRoute,
  knownArtists?: Set<string>,
  source: 'artist' | 'track' = 'artist',
  anchor?: Track
): Pool[] {
  const pools: Pool[] = []
  const seenArtist = new Set<string>()
  for (const p of profiles) {
    if (!p || seenArtist.has(p.id)) continue
    seenArtist.add(p.id)
    const route = routeFor?.(p) ?? { seed: p.name }
    const pool: Pool = {
      id: p.id,
      name: p.name,
      tracks: [],
      known: Boolean(knownArtists?.has(flat(p.name))),
      source,
      anchor,
      buckets: emptyBuckets()
    }
    const rank = new Map(p.tracks.map((t, i) => [t.id, i]))
    const shuffled = shuffle([...p.tracks])
    for (const t of shuffled) {
      if (!t.playable || libraryIds.has(t.id) || used.has(t.id) || isTasteBlocked(t)) continue
      if (isDerivative(t.title)) continue
      const key = trackKey(t)
      if (!key || keys.has(key)) continue
      keys.add(key)
      const tier = tierOf(t, rank.get(t.id) ?? 99)
      pool.tracks.push(t)
      pool.buckets[tier].push(t)
      routes?.set(t.id, { ...route, tier })
    }
    if (pool.tracks.length) pools.push(pool)
  }
  return pools
}

function routeTo(s: Session, p: { id: string; name: string }): FlowRoute {
  const seed = s.parents.get(p.id) ?? p.name
  return seed.toLowerCase() === p.name.toLowerCase() ? { seed } : { seed, via: p.name }
}

/** Удаляет выбранный трек из всех очередей пула. */
function takeTrack(pool: Pool, track: Track): void {
  pool.tracks = pool.tracks.filter((t) => t.id !== track.id)
  for (const tier of ['hit', 'recent', 'deep'] as FlowTier[]) {
    pool.buckets[tier] = pool.buckets[tier].filter((t) => t.id !== track.id)
  }
}

function trackAllowed(s: Session, pool: Pool, track: Track, lastArtist: string, lastAlbum: string): boolean {
  if (!track.playable || s.used.has(track.id) || isTasteBlocked(track) || heardRecently(track)) {
    return false
  }
  if (recentlyPlayed(s, track)) return false
  if (isDerivative(track.title)) return false
  const artist = flat(artistOf(track))
  // F0-6: артист, которого пользователь явно включил (контекст запуска,
  // includeSeeds, «больше такого»), не должен упираться в обычные лимиты.
  const included = Boolean(artist) && s.included.has(artist)
  if (isArtistTasteBlocked(artistOf(track))) return false
  // Жанровый фильтр работает не только для якорей, но и для каждого кандидата.
  if (!keepArtist(s, artistOf(track))) return false
  if (artist && (s.artistCounts.get(artist) ?? 0) >= (included ? 5 : 3)) return false
  if (artist && artist === lastArtist) return false
  // После двух треков артист должен отдохнуть несколько позиций.
  const totalDrawn = s.tierDrawn.hit + s.tierDrawn.recent + s.tierDrawn.deep
  const lastAt = s.artistLastAt.get(artist)
  if (
    !included &&
    artist &&
    lastAt !== undefined &&
    totalDrawn - lastAt < 4 &&
    (s.artistCounts.get(artist) ?? 0) >= 2
  ) {
    return false
  }
  const album = flat(track.album ?? '')
  if (album && album === lastAlbum && s.albumCounts.get(album)) return false
  if (album && (s.albumCounts.get(album) ?? 0) >= 2) return false
  if (!included && pool.source === 'artist' && pool.buckets.hit.some((t) => t.id === track.id)) {
    if ((s.hitCounts.get(artist) ?? 0) >= 2) return false
  }
  const year = Number(track.year)
  if (Number.isFinite(year) && year >= 1900) {
    const era = String(Math.floor(year / 10) * 10)
    const sameEra = s.eraRecent.filter((x) => x === era).length
    if (s.eraRecent.length >= 20 && sameEra >= Math.ceil(s.eraRecent.length * 0.7)) return false
  }
  // F1-7: держим не только «два длинных подряд», но и долю длинных и
  // коротких треков в скользящем окне — поток не залипает на одном темпе.
  const durationSec = track.durationSec ?? 0
  // F2-4: режим может ограничивать длительность (спокойное/энергичное).
  if (durationSec > 0 && s.durationMax > 0 && durationSec > s.durationMax) return false
  if (durationSec > 0 && s.durationMin > 0 && durationSec < s.durationMin) return false
  if (durationSec > 0 && s.recentDurations.length >= 5) {
    const longs = s.recentDurations.filter((d) => d > 360).length
    const shorts = s.recentDurations.filter((d) => d > 0 && d < 180).length
    if (durationSec > 360 && longs / s.recentDurations.length >= 0.6) return false
    if (durationSec < 180 && shorts / s.recentDurations.length >= 0.6) return false
  }
  if (durationSec > 360 && s.longStreak >= 2) return false
  return true
}

function poolRole(s: Session, pool: Pool): FlowAnchorRole | undefined {
  if (!pool.anchor) return undefined
  return s.anchors.find((a) => a.track.id === pool.anchor?.id)?.role
}

function chooseFromPool(
  s: Session,
  pool: Pool,
  tier: FlowTier,
  lastArtist: string,
  lastAlbum: string
): Track | null {
  const role = poolRole(s, pool)
  // «Неожиданный» даёт максимум 2 трека и никогда не отдаёт глубину.
  if (role === 'unexpected' && (s.unexpectedDrawn >= 2 || tier === 'deep')) return null
  // Один якорь не должен забирать весь поток.
  if (pool.anchor && s.anchorRecent.filter((id) => id === pool.anchor?.id).length >= ANCHOR_QUOTA) {
    return null
  }
  if (tier === 'deep' && deepBlocked(s)) return null
  for (const t of pool.buckets[tier]) {
    if (trackAllowed(s, pool, t, lastArtist, lastAlbum)) return t
  }
  return null
}

/**
 * F0-3: кандидат из «полки» (свои треки библиотеки) с теми же ограничениями,
 * что у обычной выдачи: не повторять артиста/альбом подряд и не «выжигать» их.
 */
function pickFromShelf(s: Session, out: Track[]): Track | null {
  if (!s.shelf.length) return null
  const lastArtist = out.length ? flat(artistOf(out[out.length - 1])) : ''
  const lastAlbum = out.length ? flat(out[out.length - 1].album ?? '') : ''
  const allowed = (t: Track): boolean => {
    if (!t?.id || s.used.has(t.id) || isTasteBlocked(t) || recentlyPlayed(s, t) || heardRecently(t)) {
      return false
    }
    if (isDerivative(t.title) || isArtistTasteBlocked(artistOf(t))) return false
    const artist = flat(artistOf(t))
    if (artist && (artist === lastArtist || (s.artistCounts.get(artist) ?? 0) >= 2)) return false
    const album = flat(t.album ?? '')
    if (album && (album === lastAlbum || (s.albumCounts.get(album) ?? 0) >= 2)) return false
    if ((t.durationSec ?? 0) > 360 && s.longStreak >= 2) return false
    return true
  }
  const start = randomInt(s.shelf.length)
  for (let i = 0; i < s.shelf.length; i++) {
    const candidate = s.shelf[(start + i) % s.shelf.length]
    if (allowed(candidate)) return candidate
  }
  return null
}

/**
 * F1-3: пулы из готовых локальных источников. Свои треки в них встречаются,
 * поэтому вес у таких пулов понижен, а маршрут показывает название подборки,
 * а не «похоже на трек».
 */
function poolsFromSources(s: Session, sources: FlowSourcePool[]): Pool[] {
  const pools: Pool[] = []
  for (const source of sources) {
    const buckets: Record<FlowTier, Track[]> = { hit: [], recent: [], deep: [] }
    const tracks: Track[] = []
    source.tracks.forEach((track, index) => {
      if (s.used.has(track.id) || s.keys.has(trackKey(track))) return
      if (!track.playable || isTasteBlocked(track) || heardRecently(track)) return
      const tier = tierOf(track, index)
      buckets[tier].push(track)
      tracks.push(track)
    })
    if (tracks.length < 3) continue
    pools.push({
      id: source.id,
      name: source.name,
      tracks,
      known: false,
      source: 'track',
      anchor: tracks[0],
      buckets,
      extra: true
    })
  }
  return pools
}

/**
 * F1-1: вес пула для вероятностного выбора вместо жёсткой очереди.
 *
 * Жёсткие фильтры `trackAllowed` остаются для «нельзя подряд/дубль», но
 * «какой из допустимых артистов сейчас уместнее» решается взвешенной
 * случайностью: любимые и закреплённые артисты чаще, уставшие и низко
 * оценённые якоря — реже. Это даёт разные потоки от одного старта, не
 * превращаясь в чистый рандом.
 */
function poolWeight(s: Session, pool: Pool, wantNew: boolean): number {
  const name = pool.source === 'artist' ? pool.name : pool.anchor ? artistOf(pool.anchor) : ''
  const key = flat(name)
  // F1-3: подборки и плейлисты — добавка к потоку, а не его основа.
  let weight = pool.extra ? 0.45 : 1
  if (key) {
    if (s.boosted.has(key)) weight *= 2.5
    if (s.included.has(key)) weight *= 1.6
    // Накопленный вкус артиста: ±10 очков меняют частоту в 1.5–2.5 раза.
    // Идея 10: ручная настройка действует заметнее авто-обучения.
    const taste = tasteOf(artistTaste, key)
    const manual = manualArtists.has(key)
    weight *= Math.max(manual ? 0.1 : 0.2, 1 + taste * (manual ? 0.12 : 0.05))
    // Усталость артиста внутри сессии.
    const count = s.artistCounts.get(key) ?? 0
    weight *= Math.max(0.25, 1 - count * 0.2)
  }
  if (pool.anchor) {
    const score = s.anchorScore.get(pool.anchor.id) ?? 0
    weight *= Math.max(0.25, 1 + score * 0.08)
    if ((s.anchorYield.get(pool.anchor.id) ?? 0) >= 8) weight *= 0.7
  }
  // Баланс знакомых/новых артистов — в сторону выбранной новизны.
  if (wantNew === pool.known) weight *= 0.5
  return weight
}

/** Взвешенный выбор: как рулетка, но с предсказуемым полом на нулевых весах. */
function weightedPick<T>(items: T[], weightOf: (entry: T) => number): T {
  const weights = items.map((entry) => Math.max(0, weightOf(entry)))
  let total = 0
  for (const weight of weights) total += weight
  if (total <= 0) return items[randomInt(items.length)]
  let roll = random() * total
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i]
    if (roll <= 0) return items[i]
  }
  return items[items.length - 1]
}

/**
 * Набирает порцию: смешивает трек-граф и артист-граф, держит доли
 * хитов/новинок/глубины, не повторяет артиста и альбом подряд.
 */
function draw(s: Session, want: number): Track[] {
  const out: Track[] = []
  let guard = 0
  const allPools = () => [...s.trackPools, ...s.pools]
  while (out.length < want && guard++ < want * 20) {
    const lastArtist = out.length ? flat(artistOf(out[out.length - 1])) : ''
    const lastAlbum = out.length ? flat(out[out.length - 1].album ?? '') : ''

    const totalSource = s.sourceDrawn.artist + s.sourceDrawn.track
    const wantTrack =
      s.trackPools.length > 0 &&
      (totalSource === 0
        ? random() < s.trackShare
        : s.sourceDrawn.track / totalSource < s.trackShare)
    const sourceOrder: ('track' | 'artist')[] = wantTrack ? ['track', 'artist'] : ['artist', 'track']

    let picked: Track | null = null
    let pickedPool: Pool | null = null
    let pickedTier: FlowTier = 'deep'

    for (const source of sourceOrder) {
      const pools = allPools().filter((p) => p.source === source && p.tracks.length)
      if (!pools.length) continue
      const start = s.cursor % pools.length
      const ordered = start ? [...pools.slice(start), ...pools.slice(0, start)] : pools
      // F1-1: «больше такого», включённые артисты, вкус и усталость влияют на
      // вес, а не на жёсткий порядок. Баланс знакомых/новых — тоже здесь.
      const totalDrawn = s.knownDrawn + s.newDrawn
      const wantNew = totalDrawn === 0 ? s.novelty >= 50 : s.newDrawn / totalDrawn < s.novelty / 100
      const tiers = tierOrder(s)
      // Сначала держим категорию, затем источник: так доли не разъезжаются.
      for (const tier of tiers) {
        // На старте специально ставим хит → новинку → глубину.
        const candidates: { item: Track; weight: number; pool: Pool }[] = []
        for (const pool of ordered) {
          const t = chooseFromPool(s, pool, tier, lastArtist, lastAlbum)
          if (!t) continue
          candidates.push({ item: t, weight: poolWeight(s, pool, wantNew), pool })
        }
        if (!candidates.length) continue
        const best = weightedPick(candidates, (entry) => entry.weight)
        picked = best.item
        pickedPool = best.pool
        pickedTier = tier
        break
      }
      if (picked) break
    }

    // Если выбранный источник/категория закончились — берём что угодно.
    if (!picked) {
      for (const pool of allPools()) {
        for (const tier of ['hit', 'recent', 'deep'] as FlowTier[]) {
          const t = chooseFromPool(s, pool, tier, lastArtist, lastAlbum)
          if (!t) continue
          picked = t
          pickedPool = pool
          pickedTier = tier
          break
        }
        if (picked) break
      }
    }

    if (!picked || !pickedPool) break
    takeTrack(pickedPool, picked)
    s.used.add(picked.id)
    out.push(picked)
    s.tierDrawn[pickedTier] += 1
    if (poolRole(s, pickedPool) === 'unexpected') s.unexpectedDrawn += 1
    if (pickedPool.source === 'track') s.sourceDrawn.track += 1
    else s.sourceDrawn.artist += 1
    // F0-6: раньше эти счётчики никогда не росли.
    if (pickedPool.known) s.knownDrawn += 1
    else s.newDrawn += 1
    const artist = flat(artistOf(picked))
    if (artist) {
      s.artistCounts.set(artist, (s.artistCounts.get(artist) ?? 0) + 1)
      s.artistLastAt.set(artist, s.tierDrawn.hit + s.tierDrawn.recent + s.tierDrawn.deep)
    }
    if (pickedTier === 'hit' && artist) s.hitCounts.set(artist, (s.hitCounts.get(artist) ?? 0) + 1)
    const album = flat(picked.album ?? '')
    if (album) s.albumCounts.set(album, (s.albumCounts.get(album) ?? 0) + 1)
    if (pickedPool.anchor) {
      s.anchorRecent.push(pickedPool.anchor.id)
      if (s.anchorRecent.length > ANCHOR_WINDOW) s.anchorRecent.shift()
      s.anchorYield.set(pickedPool.anchor.id, (s.anchorYield.get(pickedPool.anchor.id) ?? 0) + 1)
    }
    const year = Number(picked.year)
    if (Number.isFinite(year) && year >= 1900) {
      s.eraRecent.push(String(Math.floor(year / 10) * 10))
      if (s.eraRecent.length > 30) s.eraRecent.shift()
    }
    s.longStreak = (picked.durationSec ?? 0) > 360 ? s.longStreak + 1 : 0
    if ((picked.durationSec ?? 0) > 0) {
      s.recentDurations.push(picked.durationSec as number)
      if (s.recentDurations.length > 8) s.recentDurations.shift()
    }

    if (pickedPool.extra) {
      // F1-3: у подборки нет «якоря-трека» — честно показываем её название.
      s.routes.set(picked.id, {
        seed: pickedPool.name,
        tier: pickedTier,
        library: s.libraryIds.has(picked.id)
      })
    } else if (pickedPool.source === 'track' && pickedPool.anchor) {
      s.routes.set(picked.id, {
        seed: artistOf(pickedPool.anchor),
        via: pickedPool.anchor.title,
        anchor: pickedPool.anchor.title,
        anchorId: pickedPool.anchor.id,
        hop: s.routes.get(picked.id)?.hop ?? 1,
        tier: pickedTier
      })
    } else {
      const route = s.routes.get(picked.id) ?? { seed: pickedPool.name }
      s.routes.set(picked.id, { ...route, tier: pickedTier })
    }
    s.cursor++
  }

  // «своё» — редко и не зависит от новизны: слайдер отвечает за состав
  // артистов, а не за количество треков из библиотеки.
  //
  // F0-3: раньше вставка была `random < shelfChance * out.length` — на порции
  // из 20 треков это > 1, то есть детерминированно каждый раз. Теперь частота
  // задаётся промежутком 1/shelfChance (≈1 трек на 15–50), а кандидат проходит
  // те же ограничения, что и обычный трек потока.
  s.sinceLibrary += out.length
  if (s.shelf.length) {
    const target = shelfTargetGap(s.shelfChance)
    if (s.sinceLibrary >= target) {
      const pick = pickFromShelf(s, out)
      if (pick) {
        s.used.add(pick.id)
        s.keys.add(trackKey(pick))
        s.routes.set(pick.id, { seed: 'ваша библиотека', library: true, tier: tierOf(pick, out.length) })
        const album = flat(pick.album ?? '')
        if (album) s.albumCounts.set(album, (s.albumCounts.get(album) ?? 0) + 1)
        const shelfArtist = flat(artistOf(pick))
        if (shelfArtist) s.artistCounts.set(shelfArtist, (s.artistCounts.get(shelfArtist) ?? 0) + 1)
        out.splice(Math.max(1, out.length - 4), 0, pick)
        s.sinceLibrary = 0
      }
    }
  }

  // F0-4: запоминаем на диск, чтобы следующие сессии не повторяли этот трек.
  for (const track of out) rememberHeard(track)

  for (const track of out) {
    const artist = artistOf(track)
    if (artist && !s.libraryArtists.has(flat(artist))) rememberDiscovery(artist, track.coverUrl)
  }
  s.stream.push(...out)
  trimSession(s)
  return out
}

/** Не даём сессии расти бесконечно: очередь и маршруты старых треков не нужны. */
function trimSession(s: Session): void {
  if (s.stream.length > MAX_STREAM) s.stream = s.stream.slice(-MAX_STREAM)
  if (s.routes.size <= MAX_ROUTES) return
  const keep = new Set(s.stream.map((t) => t.id))
  for (const id of s.routes.keys()) {
    if (s.routes.size <= MAX_ROUTES) break
    if (!keep.has(id)) s.routes.delete(id)
  }
}

/** Первый трек не должен быть случайным: хит, новинка или характерная глубина. */
function strengthenOpening(s: Session, tracks: Track[]): Track[] {
  if (tracks.length < 3) return tracks
  const tiers = new Map<string, FlowTier>()
  for (const [id, route] of s.routes) if (route.tier) tiers.set(id, route.tier)
  const want: FlowTier[] = ['hit', 'recent', 'deep']
  for (let i = 0; i < 3; i++) {
    if (tiers.get(tracks[i].id) === want[i]) continue
    const at = tracks.findIndex((t, j) => j > i && j < 10 && tiers.get(t.id) === want[i])
    if (at > i) [tracks[i], tracks[at]] = [tracks[at], tracks[i]]
  }
  return tracks
}

/** Трек-граф: YouTube Music Up next для каждого якоря. */
async function trackPoolsFor(
  anchors: FlowAnchor[],
  libraryIds: Set<string>,
  used: Set<string>,
  keys: Set<string>,
  routes: Map<string, FlowRoute>,
  libraryArtists: Set<string>,
  hop = 1
): Promise<Pool[]> {
  const sourceAnchors = anchors.filter(
    (a) => a.track?.provider === 'youtube' && a.track.id.startsWith('yt:')
  )
  if (!sourceAnchors.length) return []
  const results = await mapLimit(sourceAnchors, 5, async (a) => {
    const key = `${a.track.id}:${ANCHOR_RELATED}`
    const hit = relatedCache.get(key)
    let list: Track[]
    if (hit) {
      list = hit
    } else {
      list = await youtube
        .relatedTracks(a.track.id.slice(3), ANCHOR_RELATED)
        .catch(() => [] as Track[])
      if (list.length) relatedCache.set(key, list)
    }
    return { anchor: a.track, tracks: list.filter((t) => t.id !== a.track.id) }
  })

  const pools: Pool[] = []
  for (const item of results) {
    if (!item || !item.tracks.length) continue
    const anchor = item.anchor
    const pool = poolsFrom(
      [{ id: `anchor:${anchor.id}`, name: artistOf(anchor), tracks: item.tracks }],
      libraryIds,
      used,
      keys,
      routes,
      () => ({ seed: artistOf(anchor), via: anchor.title, anchor: anchor.title, hop }),
      libraryArtists,
      'track',
      anchor
    )[0]
    if (pool) pools.push(pool)
  }
  return pools
}

async function expand(sessionArg: Session | null = session): Promise<boolean> {
  const s = sessionArg
  if (!s) return false
  if (!s.artists.length) return false
  // F1-2: ходим по кругу artist-графа, а не только по первым пяти семенам,
  // иначе второй круг всегда топчется на одних и тех же соседях.
  const start = s.artistsCursor % s.artists.length
  const ordered = [...s.artists.slice(start), ...s.artists.slice(0, start)]
  const anchors = ordered.slice(0, 5)
  s.artistsCursor = (start + anchors.length) % s.artists.length
  const profiles = await mapLimit(anchors, 3, (a) => youtube.musicArtist({ id: a.id }).catch(() => null))
  const seen = new Set<string>()
  const candidates: { id: string; name: string; parent: { id: string; name: string }; depth: number }[] = []
  for (let i = 0; i < profiles.length; i++) {
    const p = profiles[i]
    const anchor = anchors[i]
    if (!p || !anchor) continue
    const parentDepth = s.artistDepth.get(anchor.id) ?? anchor.depth ?? 0
    const depth = parentDepth + 1
    // Глубже двух шагов не уходим: граф размывается и тянет лишнюю сеть.
    if (depth > 2) continue
    for (const r of p.related) {
      if (seen.has(r.id) || s.known.has(r.id)) continue
      if (!keepArtist(s, r.name)) continue
      seen.add(r.id)
      candidates.push({ id: r.id, name: r.name, parent: anchor, depth })
      if (candidates.length >= RING2_PICKS) break
    }
    if (candidates.length >= RING2_PICKS) break
  }
  if (!candidates.length) return false
  for (const c of candidates) {
    s.known.add(c.id)
    s.parents.set(c.id, s.parents.get(c.parent.id) ?? c.parent.name)
    s.artistDepth.set(c.id, c.depth)
    s.artists.push({ id: c.id, name: c.name, depth: c.depth })
  }
  const withTracks = await mapLimit(candidates, 3, (c) =>
    youtube.musicArtist({ id: c.id, name: c.name }).catch(() => null)
  )
  const pools = poolsFrom(
    withTracks.map((p) => (p ? { id: p.id, name: p.name, tracks: p.tracks } : null)),
    s.libraryIds,
    s.used,
    s.keys,
    s.routes,
    (p) => routeTo(s, p),
    s.libraryArtists
  )
  if (!pools.length) return false
  s.pools.push(...pools)
  return true
}

/**
 * S2: заголовок потока. UI передаёт `sourceTitle` (альбом/плейлист/трек, из
 * которого запустили «Течение»), и заголовок должен это отражать. Ширину
 * строки ограничиваем, чтобы она не ломала шапку FlowView.
 */
export function flowTitle(sourceTitle?: string): string {
  const clean = (sourceTitle ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'Течение'
  const clipped = clean.length > 40 ? `${clean.slice(0, 39).trimEnd()}…` : clean
  return `Течение: ${clipped}`
}

export interface StartContext {
  title: string
  /** треки контекста (в т.ч. вне библиотеки), ставшие manual-якорями */
  manualTracks: Track[]
  /** имена артистов контекста */
  artistNames: string[]
  /** артисты контекста, которых нет в локальных данных → в includeSeeds */
  includeSeeds: string[]
}

/**
 * S2: разбор контекста запуска без сети.
 *
 * `startTracks` принимаются как manual-якоря, если трек playable — раньше
 * трек вне лайков/истории молча игнорировался, и «Течение из плейлиста»
 * фактически запускалось по библиотеке. Для `startArtists`: если артист есть
 * в данных, его треки становятся якорями; иначе имя уходит в includeSeeds.
 */
export function startContext(
  lib: ReturnType<typeof snapshot>,
  options: FlowOptions
): StartContext {
  const manualTracks: Track[] = []
  const seen = new Set<string>()
  const push = (t: Track | undefined): void => {
    if (!t?.id || !t.playable || seen.has(t.id)) return
    if (manualTracks.length >= ANCHORS) return
    seen.add(t.id)
    manualTracks.push(t)
  }
  for (const t of (options.startTracks ?? []).slice(0, ANCHORS)) push(t)

  const artistNames = (options.startArtists ?? [])
    .map((name) => String(name ?? '').trim())
    .filter(Boolean)
    .slice(0, ANCHORS)

  const libTracks = [...lib.likes, ...lib.history]
  const inData = new Set(libTracks.map((t) => flat(artistOf(t))).filter(Boolean))
  for (const name of artistNames) {
    if (!inData.has(flat(name))) continue
    for (const t of libTracks) {
      if (flat(artistOf(t)) !== flat(name)) continue
      push(t)
      if (manualTracks.length >= ANCHORS) break
    }
  }

  return {
    title: flowTitle(options.sourceTitle),
    manualTracks,
    artistNames,
    includeSeeds: artistNames.filter((name) => !inData.has(flat(name)))
  }
}

/**
 * Запуск: библиотека → любимые артисты → соседи → пулы.
 *
 * S2: контекст запуска (`startArtists`/`startTracks`/`sourceTitle`) теперь
 * учитывается: артисты контекста становятся artist-семенами, треки — ручными
 * якорями (даже вне библиотеки), а `sourceTitle` попадает в заголовок потока.
 */
export async function start(
  options: FlowOptions = {}
): Promise<{ title: string; seeds: FlowSeed[]; tracks: Track[] }> {
  loadFlowStores()
  // F1-4: если новизну не задали явно, вечером тянет к знакомому, ночью — к новому.
  // F2-4: режим потока задаёт пресет новизны и весов; явная новизна важнее.
  const mode = normalizeMode(options.mode)
  const preset = FLOW_MODES[mode]
  const requested =
    options.novelty ?? preset.novelty ?? contextNovelty(PRESET.novelty, new Date().getHours())
  const novelty = Math.max(0, Math.min(100, Math.round(requested)))
  const lib = snapshot()
  // F2-1: контекст из своей музыки — плейлист, сохранённый альбом, жанр из
  // кэша genres.json. Явно переданные startTracks остаются первыми.
  const contextTracks: Track[] = []
  if (options.startPlaylistId) {
    const playlist = playlists.get(String(options.startPlaylistId))
    if (playlist?.tracks.length) contextTracks.push(...playlist.tracks.slice(0, 24))
  }
  if (options.startAlbumId) {
    const album = savedAlbums.list().find((item) => item.id === String(options.startAlbumId))
    if (album?.tracks.length) contextTracks.push(...album.tracks.slice(0, 24))
  }
  let startArtists = options.startArtists
  if (options.startGenre) {
    const byGenre = cachedArtistsByGenre(options.startGenre)
    if (byGenre.length) startArtists = [...(startArtists ?? []), ...byGenre.slice(0, 12)]
  }
  const flowOptions: FlowOptions = {
    ...options,
    startArtists,
    startTracks: contextTracks.length
      ? [...contextTracks, ...(options.startTracks ?? [])].slice(0, ANCHORS * 2)
      : options.startTracks
  }
  const ctx = startContext(lib, flowOptions)
  const includeNames = [
    ...new Set([
      ...(options.includeSeeds ?? []).map((n) => n.trim()).filter(Boolean),
      // S2: артисты контекста, которых нет в данных, — тоже включаемые семена
      ...ctx.includeSeeds
    ])
  ]
  const excludedNames = (options.excludeSeeds ?? []).map((n) => n.trim()).filter(Boolean)

  const libraryIds = new Set([...lib.likes, ...lib.history].map((t) => t.id))
  const libraryArtists = new Set(
    [...lib.likes, ...lib.history].map((t) => flat(artistOf(t))).filter(Boolean)
  )
  const excludedKeys = new Set(excludedNames.map(flat))
  const includedKeys = new Set([...includeNames, ...ctx.artistNames].map(flat))

  const passName = (name: string): boolean => {
    const key = flat(name)
    if (isBlocked(name)) return false
    return !excludedKeys.has(key)
  }

  const anchors = pickAnchors(lib, ctx.manualTracks, passName)
  if (!anchors.length) {
    throw new Error('Пока мало любимых треков — добавьте несколько лайков, и поток соберётся.')
  }

  const used = new Set<string>()
  const keys = new Set<string>()
  const routes = new Map<string, FlowRoute>()
  const seedWeight = new Map<string, number>()

  const shelf = shuffle(
    lib.likes
      .filter((t) => t.playable && t.provider === 'youtube' && !isTasteBlocked(t))
      .slice(0, 400)
  ).slice(0, 40)

  const knownArtists = new Set(
    [...lib.likes, ...lib.history].map((t) => artistOf(t).toLowerCase()).filter(Boolean)
  )

  const trackPools = await trackPoolsFor(anchors, libraryIds, used, keys, routes, libraryArtists)

  const anchorSeeds: FlowSeed[] = []
  const seenSeed = new Set<string>()
  for (const anchor of uniqueAnchors(anchors)) {
    const name = artistOf(anchor.track)
    const key = flat(name)
    if (!key || seenSeed.has(key)) continue
    seenSeed.add(key)
    anchorSeeds.push({
      id: anchor.track.artistId,
      name,
      coverUrl: anchor.track.coverUrl,
      weight: 0
    })
  }

  // S2: артисты контекста — настоящие artist-семена. Если артиста нет в
  // локальных данных, пробуем найти его на YouTube Music (не больше трёх
  // параллельных запросов); не нашли — имя осталось в includeSeeds.
  const ctxSeeds = await mapLimit(ctx.artistNames, 3, async (name) => {
    const fromLib = [...lib.likes, ...lib.history].find(
      (t) => flat(artistOf(t)) === flat(name) && t.artistId
    )
    if (fromLib?.artistId) {
      return { id: String(fromLib.artistId), name: artistOf(fromLib) || name, coverUrl: fromLib.coverUrl }
    }
    const found = await youtube.musicSearchArtist(name).catch(() => null)
    return found ? { id: found.id, name: found.name, coverUrl: found.coverUrl } : null
  })
  for (const seed of ctxSeeds) {
    if (!seed) continue
    const key = flat(seed.name)
    if (!key || seenSeed.has(key)) continue
    seenSeed.add(key)
    anchorSeeds.push({ id: seed.id, name: seed.name, coverUrl: seed.coverUrl, weight: 0 })
  }

  // 4.3: второй круг (expand()) ищет соседей по s.artists, а он был пуст —
  // расширение никогда не срабатывало. Заполняем его артистами семян.
  const seededArtists: { id: string; name: string }[] = []
  const seededIds = new Set<string>()
  for (const seed of anchorSeeds) {
    const id = seed.id ? String(seed.id) : ''
    if (!id || seededIds.has(id)) continue
    seededIds.add(id)
    seededArtists.push({ id, name: seed.name })
  }

  const sess: Session = {
    seeds: anchorSeeds,
    anchors,
    used,
    keys,
    pools: [],
    artists: seededArtists.map((a) => ({ ...a, depth: 0 })),
    // F1-2: семена уже известны — их нельзя заново подключить как «соседей».
    known: new Set(seededIds),
    artistDepth: new Map(seededArtists.map((a) => [a.id, 0])),
    artistsCursor: 0,
    recentDurations: [],
    libraryIds,
    libraryArtists,
    shelf,
    sinceLibrary: LIBRARY_GAP,
    cursor: 0,
    novelty,
    // S19: доля трек-графа зависит от новизны (0.6–0.8), а не жёсткая 1.
    trackShare: preset.trackShare ?? trackShareFor(novelty),
    tierWeights: applyModeWeights(weightsFor(novelty), mode),
    recentDays: PRESET.recentDays,
    playedAt: lib.playedAt,
    trackPools,
    tierDrawn: { hit: 0, recent: 0, deep: 0 },
    unexpectedDrawn: 0,
    anchorRecent: [],
    anchorYield: new Map(),
    anchorScore: new Map(),
    pinnedAnchors: new Set(),
    rotationCursor: 0,
    artistLastAt: new Map(),
    eraRecent: [],
    longStreak: 0,
    stagnantRefills: 0,
    refills: 0,
    secondHops: 0,
    shelfChance: Math.min(0.2, (0.02 + (1 - novelty / 100) * 0.08) * (preset.shelfScale ?? 1)),
    mode,
    durationMin: preset.minDurationSec ?? 0,
    durationMax: preset.maxDurationSec ?? 0,
    deepRelief: false,
    secondHopSeeds: new Set<string>(),
    sourceDrawn: { artist: 0, track: 0 },
    artistCounts: new Map(),
    hitCounts: new Map(),
    albumCounts: new Map(),
    knownDrawn: 0,
    newDrawn: 0,
    included: includedKeys,
    excluded: excludedKeys,
    blocked: new Set(),
    boosted: new Set(),
    parents: new Map<string, string>(),
    routes,
    seedWeights: seedWeight,
    stream: [],
    stats: {
      tracks: 0,
      seconds: 0,
      artists: new Set(),
      knownArtists,
      started: 0,
      completed: 0,
      skipped: 0,
      partial: 0
    }
  }

  if (!sess.trackPools.length) {
    // S2: контекст мог запускаться не с YouTube-якорем — добираем artist-пулы
    // по артистам-семенам (expand), иначе поток не из чего собрать.
    const expanded = await expand(sess).catch(() => false)
    if (!expanded) {
      throw new Error('Не нашлось похожих треков. Попробуйте ещё раз.')
    }
  }
  // F1-3: подмешиваем локальные подборки, свои плейлисты и новинки любимых
  // артистов. Источники необязательные — их сбой не должен ломать запуск.
  sess.trackPools.push(...poolsFromSources(sess, await gatherFlowSources().catch(() => [])))

  sess.cursor = randomInt(Math.max(1, sess.trackPools.length))
  session = sess
  sessionQueue = []
  sessionIndex = 0
  recordSession()

  // F0-2: годы нужны ДО первой выдачи — иначе `recent`-tier на старте пуст
  // и первая порция уезжает в «хиты». Заполняем у якорей (≤8 альбомов), а не
  // у уже выданных треков.
  await youtube
    .fillYears(
      sess.anchors.map((a) => a.track),
      8
    )
    .catch(() => undefined)

  let tracks = draw(sess, FIRST_FILL)
  tracks = strengthenOpening(sess, tracks)
  // пересборка не должна начинаться тем же артистом, что и предыдущая
  if (tracks.length && artistOf(tracks[0]).toLowerCase() === lastOpenedArtist) {
    const alt = tracks.findIndex(
      (t, i) => i > 0 && i < 8 && artistOf(t).toLowerCase() !== lastOpenedArtist
    )
    if (alt > 0) tracks.unshift(...tracks.splice(alt, 1))
  }
  if (tracks.length) lastOpenedArtist = artistOf(tracks[0]).toLowerCase()
  tracks = await youtube.fillYears(tracks, 8).catch(() => tracks)
  saveSession()
  return { title: ctx.title, seeds: sess.seeds, tracks }
}

/** Мягкая ротация: два якоря за пополнение, по кругу ролей. */
async function rotateAnchors(s: Session, force = false): Promise<void> {
  const poolSet = buildAnchorPools(snapshot(), (name) => keepArtist(s, name))
  const roles: ('like' | 'top' | 'middle' | 'history')[] = ['like', 'top', 'middle', 'history']
  const order = [...roles.slice(s.rotationCursor), ...roles.slice(0, s.rotationCursor)]
  const replacements: { old: FlowAnchor; next: Track; role: 'like' | 'top' | 'middle' | 'history' }[] = []
  let current = [...s.anchors]
  const limit = force ? 4 : ROTATE_COUNT

  for (const role of order) {
    if (replacements.length >= limit) break
    const olds = current.filter(
      (a) => a.role === role && !s.pinnedAnchors.has(a.track.id)
    )
    if (!olds.length) continue
    // Сначала меняем якорь, который давно не давал треков или давал пропуски.
    const old = [...olds].sort((a, b) => {
      const sa = s.anchorScore.get(a.track.id) ?? 0
      const sb = s.anchorScore.get(b.track.id) ?? 0
      if (sa !== sb) return sa - sb
      return (s.anchorYield.get(a.track.id) ?? 0) - (s.anchorYield.get(b.track.id) ?? 0)
    })[0]
    if (!old) continue
    const next = pickReplacement(poolSet, role, current)
    if (!next || next.id === old.track.id) continue
    replacements.push({ old, next, role })
    current = [...current, { track: next, role }]
  }
  if (!replacements.length) return

  const newEntries = replacements.map((r) => ({ track: r.next, role: r.role }))
  const newPools = await trackPoolsFor(newEntries, s.libraryIds, s.used, s.keys, s.routes, s.libraryArtists)
  const byAnchor = new Map(newPools.map((p) => [p.anchor?.id, p]))
  let changed = false

  for (const replacement of replacements) {
    if (!byAnchor.has(replacement.next.id)) continue
    s.trackPools = s.trackPools.filter((p) => p.anchor?.id !== replacement.old.track.id)
    s.anchors = s.anchors.map((a) =>
      a === replacement.old ? { track: replacement.next, role: replacement.role } : a
    )
    s.pinnedAnchors.delete(replacement.old.track.id)
    changed = true
  }
  if (changed) {
    s.trackPools.push(...newPools)
    s.rotationCursor = (s.rotationCursor + replacements.length) % roles.length
  }
}

/** Второй шаг: берём уже сыгранные треки и добавляем их Up next. */
async function addSecondHop(s: Session, limit = 2): Promise<number> {
  const anchorIds = new Set(s.anchors.map((a) => a.track.id))
  const seeds = shuffle(
    s.stream
      .filter(
        (t) =>
          t?.id &&
          t.playable &&
          !anchorIds.has(t.id) &&
          !s.secondHopSeeds.has(t.id) &&
          s.routes.get(t.id)?.hop === 1
      )
      .slice(-40)
  ).slice(0, limit)
  if (!seeds.length) return 0

  for (const seed of seeds) s.secondHopSeeds.add(seed.id)
  const entries: FlowAnchor[] = seeds.map((track) => ({ track, role: 'manual' }))
  const pools = await trackPoolsFor(entries, s.libraryIds, s.used, s.keys, s.routes, s.libraryArtists, 2)
  if (!pools.length) return 0
  s.trackPools.push(...pools)
  s.secondHops += pools.length

  // Не больше четырёх побочных пулов: второй шаг не должен подменять поток.
  const child = s.trackPools.filter((p) => p.anchor && !anchorIds.has(p.anchor.id))
  if (child.length > 4) {
    const drop = new Set(child.slice(0, child.length - 4))
    s.trackPools = s.trackPools.filter((p) => !drop.has(p))
  }
  return pools.length
}

/** Ручное управление якорем: закрепить, заменить, убрать. */
export async function anchorAction(
  action: 'pin' | 'replace' | 'remove',
  anchorId: string
): Promise<FlowInfo> {
  const s = session
  if (!s || !anchorId) return info()
  const anchor = s.anchors.find((a) => a.track.id === anchorId)
  if (!anchor) return info()

  if (action === 'pin') {
    if (s.pinnedAnchors.has(anchorId)) s.pinnedAnchors.delete(anchorId)
    else s.pinnedAnchors.add(anchorId)
    saveSession()
    return info()
  }

  if (action === 'remove') {
    s.anchors = s.anchors.filter((a) => a.track.id !== anchorId)
    s.trackPools = s.trackPools.filter((p) => p.anchor?.id !== anchorId)
    s.pinnedAnchors.delete(anchorId)
    saveSession()
    return info()
  }

  const poolSet = buildAnchorPools(snapshot(), (name) => keepArtist(s, name))
  const knownRoles: ('like' | 'top' | 'middle' | 'history')[] = ['like', 'top', 'middle', 'history']
  const role = knownRoles.includes(anchor.role as never)
    ? (anchor.role as 'like' | 'top' | 'middle' | 'history')
    : null
  const next = role
    ? pickReplacement(poolSet, role, s.anchors)
    : shuffle(poolSet.all.filter((t) => !s.anchors.some((a) => a.track.id === t.id)))[0] ?? null
  if (!next || next.id === anchorId) return info()

  const pools = await trackPoolsFor(
    [{ track: next, role: anchor.role }],
    s.libraryIds,
    s.used,
    s.keys,
    s.routes,
    s.libraryArtists
  )
  const pool = pools.find((p) => p.anchor?.id === next.id)
  if (!pool) return info()
  s.anchors = s.anchors.map((a) => (a.track.id === anchorId ? { track: next, role: anchor.role } : a))
  s.trackPools = s.trackPools.filter((p) => p.anchor?.id !== anchorId)
  s.trackPools.push(pool)
  s.pinnedAnchors.delete(anchorId)
  saveSession()
  return info()
}

/** Дозаправка: меняет часть якорей и добирает следующие 20 треков. */
export async function more(): Promise<Track[]> {
  if (!session) return []
  session.refills += 1
  await rotateAnchors(session).catch(() => undefined)
  let batch = draw(session, REFILL)
  // Сначала пробуем второй шаг по трек-графу: похожие на уже сыгранные
  // треки дают свежий материал без ухода в глубину.
  if (batch.length < 8) {
    await addSecondHop(session, 2).catch(() => 0)
    batch = [...batch, ...draw(session, REFILL - batch.length)]
  }
  // Если и второй шаг не помог — только тогда аварийная глубина.
  // Не раздуваем глубину из-за недобора в пару треков.
  if (batch.length < 4) {
    session.deepRelief = true
    batch = [...batch, ...draw(session, REFILL - batch.length)]
    session.deepRelief = false
  }
  const filled = await youtube.fillYears(batch, 5)
  if (filled.length >= 8) {
    session.stagnantRefills = 0
    saveSession()
    return filled
  }
  // F1-8: расширение графа — самая дорогая часть (до 11 запросов), поэтому
  // не чаще раза в три пополнения и только если без него совсем пусто.
  const expandNeeded = filled.length < 4 || session.refills % 3 === 0
  const expanded = expandNeeded ? await expand(session).catch(() => false) : false
  if (!expanded) {
    session.stagnantRefills += 1
    if (session.stagnantRefills >= 3) {
      session.stagnantRefills = 0
      await rotateAnchors(session, true).catch(() => undefined)
      const extra = await youtube.fillYears(draw(session, REFILL - filled.length), 5)
      saveSession()
      return [...filled, ...extra]
    }
    saveSession()
    return filled
  }
  const result = [...filled, ...(await youtube.fillYears(draw(session, REFILL - filled.length), 5))]
  session.stagnantRefills = result.length < 10 ? session.stagnantRefills + 1 : 0
  saveSession()
  return result
}

function statsOf(s: Session): FlowStats {
  const artists = [...s.stats.artists]
  return {
    tracks: s.stats.tracks,
    seconds: Math.round(s.stats.seconds),
    newArtists: artists.filter((a) => !s.stats.knownArtists.has(a.toLowerCase())).length,
    started: s.stats.started,
    completed: s.stats.completed,
    skipped: s.stats.skipped,
    partial: s.stats.partial
  }
}

/** F0-13: в IPC не нужны все маршруты (их до 1200) — только свежие. */
const INFO_ROUTE_LIMIT = 40

function recentRoutes(s: Session): Record<string, FlowRoute> {
  const ids = new Set<string>(s.stream.slice(-INFO_ROUTE_LIMIT).map((t) => t.id))
  for (const track of sessionQueue.slice(sessionIndex, sessionIndex + INFO_ROUTE_LIMIT)) {
    ids.add(track.id)
  }
  const routes: Record<string, FlowRoute> = {}
  for (const id of ids) {
    const route = s.routes.get(id)
    if (route) routes[id] = route
  }
  return routes
}

export function info(): FlowInfo {
  const s = session
  if (!s) {
    return {
      active: false,
      seeds: [],
      novelty: 40,
      mode: 'auto',
      anchors: [],
      routes: {},
      stats: {
        tracks: 0,
        seconds: 0,
        newArtists: 0,
        started: 0,
        completed: 0,
        skipped: 0,
        partial: 0
      },
      anchorYield: {},
      secondHops: 0
    }
  }
  return {
    active: true,
    seeds: s.seeds.map((seed) => ({ ...seed, weight: s.seedWeights.get(seed.name) ?? seed.weight ?? 0 })),
    novelty: s.novelty,
    mode: s.mode,
    anchors: s.anchors.map((a) => ({ ...a, pinned: s.pinnedAnchors.has(a.track.id) })),
    routes: recentRoutes(s),
    stats: statsOf(s),
    anchorYield: Object.fromEntries(s.anchorYield.entries()),
    secondHops: s.secondHops
  }
}

/** Лёгкий ответ для плашки в мини-плеере: только причина одного трека. */
export function route(trackId: string): FlowRoute | null {
  return session?.routes.get(trackId) ?? null
}

/** F1-5: id треков, которые выдало текущее течение — для пометок в очереди. */
export function routeIds(): string[] {
  return session ? [...session.routes.keys()] : []
}

/** Пропуски за последние секунды: ручной skip приходит из двух мест сразу. */
const recentSkips = new Map<string, number>()

/**
 * 4.3: один пропуск = один инкремент.
 *
 * Ручной пропуск в UI вызывает и listen('skipped'), и feedback('less') — раньше
 * счётчик, вкус артиста и «блокировка после 2 пропусков» получали двойной удар,
 * то есть трек блокировался уже после ОДНОГО пропуска. Гасим дубль по времени.
 */
/** 4.4: capped-хранилища вкусов, чтобы файл и память не росли бесконечно. */
const SKIP_LIMIT = 5000
const ARTIST_LIMIT = 2000

function capStore<V>(map: Map<string, V>, limit: number): void {
  if (map.size <= limit) return
  for (const key of map.keys()) {
    map.delete(key)
    if (map.size <= limit) break
  }
}

/** Убираем записи с «нулевым» счётом: они ничего не значат, но занимают место. */
function dropWeakTaste(map: Map<string, TasteEntry>): void {
  for (const [key, entry] of map) if (Math.abs(entry.score) < 0.1) map.delete(key)
}

function countSkip(s: Session, track: Track): boolean {
  const now = Date.now()
  const last = recentSkips.get(track.id) ?? 0
  if (now - last < 5_000) return false
  recentSkips.set(track.id, now)
  if (recentSkips.size > 500) {
    for (const [id, at] of recentSkips) if (now - at > 60_000) recentSkips.delete(id)
  }
  s.stats.skipped += 1
  return true
}

/** Учитывает фактически начатый трек: треки и новые артисты (минуты — в listen). */
export function notePlayed(track: Track): void {
  const s = session
  if (!s) return
  const artist = artistOf(track)
  s.stats.tracks += 1
  s.stats.started += 1
  if (artist) s.stats.artists.add(artist)
  recordStart()
}

/**
 * Автоматическая телеметрия (F0-1).
 *
 * Раньше `playedSeconds` приходил из плеера, но игнорировался: «выключил через
 * 3 секунды» и «выключил на 75%» влияли на вкус одинаково, а «минуты» в
 * статистике считались по полной длительности запущенных треков. Теперь глубина
 * прослушивания (`playedSeconds / durationSec`) определяет силу сигнала.
 *
 * `partial` — новый исход: трек не дослушан до конца, но и не брошен в первые
 * секунды (самый частый случай, раньше он терялся целиком).
 */
export function listen(
  action: 'completed' | 'skipped' | 'partial',
  track: Track,
  playedSeconds = 0
): void {
  const s = session
  if (!s || !track?.id) return
  const route = s.routes.get(track.id)
  const anchorId = route?.anchorId
  const artist = artistOf(track)
  const artistKey = flat(artist)
  rememberArtistName(artistKey, artist)
  const duration = track.durationSec && track.durationSec > 0 ? track.durationSec : 0
  const ratio = duration > 0 ? Math.max(0, Math.min(1, playedSeconds / duration)) : null
  s.stats.seconds += Math.max(0, Math.round(playedSeconds))
  recordListen(action, playedSeconds)

  if (action === 'completed') {
    s.stats.completed += 1
    applyTaste(trackTaste, track.id, 1)
    if (anchorId) s.anchorScore.set(anchorId, (s.anchorScore.get(anchorId) ?? 0) + 2)
    applyTaste(artistTaste, artistKey, 0.35)
  } else if (action === 'partial') {
    s.stats.partial += 1
    const positive = ratio == null ? playedSeconds >= 90 : ratio >= 0.5
    applyTaste(trackTaste, track.id, positive ? 0.15 : -0.2)
    if (anchorId) {
      s.anchorScore.set(anchorId, (s.anchorScore.get(anchorId) ?? 0) + (positive ? 0.5 : -0.5))
    }
    applyTaste(artistTaste, artistKey, positive ? 0.1 : -0.15)
  } else {
    // 4.3: ручной пропуск приходит и сюда, и в feedback('less') — считаем один раз.
    if (!countSkip(s, track)) {
      saveSession()
      return
    }
    // Чем раньше выключили, тем сильнее минус треку и артисту.
    const early = ratio == null ? playedSeconds < 15 : ratio < 0.15
    const shallow = ratio == null ? playedSeconds < 45 : ratio < 0.4
    applyTaste(trackTaste, track.id, early ? -1.2 : shallow ? -0.8 : -0.3)
    if (anchorId) s.anchorScore.set(anchorId, (s.anchorScore.get(anchorId) ?? 0) - 2)
    applyTaste(artistTaste, artistKey, early ? -0.7 : shallow ? -0.45 : -0.2)
  }
  saveTaste()
  saveSession()
}

/** Полный сброс выученных вкусов: веса артистов, пропуски и рейтинги якорей. */
export function resetTaste(): FlowInfo {
  artistTaste.clear()
  trackTaste.clear()
  blockedArtists.clear()
  manualArtists.clear()
  artistNames.clear()
  saveFlowStore('flow-blocked.json', [])
  if (session) {
    session.anchorScore.clear()
    session.anchorYield.clear()
    session.anchorRecent = []
    session.stagnantRefills = 0
    saveSession()
  }
  saveTaste()
  return info()
}

/** Слайдер новизны меняет плотность знакомых треков на лету. */
export function setNovelty(value: number): FlowInfo {
  if (session) {
    applyNovelty(session, value)
    saveSession()
  }
  return info()
}

async function addSeedArtist(s: Session, name: string): Promise<boolean> {
  const key = flat(name)
  if (!key) return false
  rememberArtistName(key, name)
  s.excluded.delete(key)
  s.blocked.delete(key)
  s.included.add(key)
  if (s.pools.some((p) => flat(p.name) === key)) return true
  const profile = await youtube.musicArtist({ name }).catch(() => null)
  if (!profile) return false
  s.known.add(profile.id)
  s.parents.set(profile.id, profile.name)
  const added = poolsFrom(
    [{ id: profile.id, name: profile.name, tracks: profile.tracks }],
    s.libraryIds,
    s.used,
    s.keys,
    s.routes,
    (p) => routeTo(s, p),
    s.libraryArtists
  )
  if (!added.length) return false
  s.pools.push(...added)
  if (!s.seeds.some((seed) => flat(seed.name) === key)) {
    const weight = artistWeights().find((w) => flat(w.name) === key)?.score ?? 0
    s.seeds.push({
      id: profile.id,
      name: profile.name,
      coverUrl: profile.coverUrl,
      weight
    })
    s.seedWeights.set(profile.name, weight)
  }
  return true
}

export async function seedAction(
  action: 'include' | 'exclude',
  name: string
): Promise<FlowInfo> {
  const s = session
  const key = flat(name)
  if (!s || !key) return info()
  if (action === 'include') {
    loadFlowStores()
    if (blockedArtists.delete(key)) saveFlowStore('flow-blocked.json', [...blockedArtists])
    // F0-5: ручное «включить» снимает накопленный минус — иначе include
    // молча не срабатывает, пока оценка артиста ниже порога.
    if (artistTaste.delete(key)) saveTaste()
    await addSeedArtist(s, name)
  } else {
    loadFlowStores()
    blockedArtists.add(key)
    saveFlowStore('flow-blocked.json', [...blockedArtists])
    s.excluded.add(key)
    s.blocked.add(key)
    s.included.delete(key)
    s.pools = s.pools.filter((p) => flat(p.name) !== key)
    s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== key)
    s.seeds = s.seeds.filter((seed) => flat(seed.name) !== key)
    s.boosted.delete(key)
  }
  saveSession()
  return info()
}

export async function feedback(
  action: FlowFeedback,
  track: Track
): Promise<{ tracks: Track[] }> {
  const s = session
  if (!s) return { tracks: [] }
  const artist = artistOf(track)
  const artistKey = flat(artist)
  rememberArtistName(artistKey, artist)
  s.used.add(track.id)
  s.keys.add(trackKey(track))

  const bumpTaste = (delta: number): void => {
    if (!artistKey) return
    applyTaste(artistTaste, artistKey, delta)
  }

  if (action === 'less') {
    // 4.3: этот же пропуск уже мог прийти через listen('skipped') — счётчик
    // статистики защищён дедупом, а вкус трека не штрафуем повторно.
    countSkip(s, track)
    const anchorId = s.routes.get(track.id)?.anchorId
    if (anchorId) s.anchorScore.set(anchorId, (s.anchorScore.get(anchorId) ?? 0) - 2)
    bumpTaste(-1)
    saveTaste()
    // «Авто» осторожнее, если пропускают новое, и смелее, если знакомое.
    const known = s.libraryArtists.has(artistKey)
    applyNovelty(s, Math.max(15, Math.min(90, s.novelty + (known ? 1 : -4))))
    saveSession()
    return { tracks: [] }
  }

  if (action === 'skipArtist') {
    s.blocked.add(artistKey)
    bumpTaste(-3)
    saveTaste()
    s.pools = s.pools.filter((p) => flat(p.name) !== artistKey)
    s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== artistKey)
    relatedCache.clear()
    saveSession()
    return { tracks: [] }
  }

  // more: усиливаем артиста и по возможности добавляем его пул
  s.boosted.add(artistKey)
  bumpTaste(2)
  saveTaste()
  await addSeedArtist(s, artist)
  const extra = draw(s, 6)
  const tracks = await youtube.fillYears(extra, 3).catch(() => extra)
  saveSession()
  return { tracks }
}

/** Список артистов для «откуда течёт» — без сетевых запросов. */
export function seeds(): { name: string; weight: number }[] {
  return artistWeights()
    .slice(0, 10)
    .map((a) => ({ name: a.name, weight: a.score }))
}


/** Все треки, которые уже выдал текущий поток. */
export function stream(): Track[] {
  return session ? [...session.stream] : []
}

/** Артисты, которых поток открыл впервые. */
export function discoveries(): { name: string; coverUrl?: string; at: number }[] {
  loadFlowStores()
  return [...discoveriesMap.values()].sort((a, b) => b.at - a.at)
}

/**
 * F2-2: отчёт «Течение за неделю» — посекундная/потрековая статистика из
 * flow-metrics.json плюс число новых артистов из списка открытий.
 */
export function weeklyReport(days = 7): FlowReport & { newArtists: number } {
  loadFlowStores()
  const base = metricsReport(Math.max(1, Math.min(90, Math.round(days))))
  const since = Date.now() - Math.max(1, days) * 86_400_000
  const found = [...discoveriesMap.values()].filter((item) => item.at >= since)
  return { ...base, newArtists: found.length }
}

/** Постоянный список исключённых артистов. */
export function blocked(): string[] {
  loadFlowStores()
  return [...blockedArtists]
}

/** Идея 10: человекочитаемое имя из нормализованного ключа. */
function displayName(key: string): string {
  return key.replace(/(^|[\s-])(\p{L})/gu, (_m, p1: string, p2: string) => p1 + p2.toUpperCase())
}

/** Идея 10: «Вкусы» — то, что поток запомнил об артистах. */
export function tasteList(limit = 200): TasteArtist[] {
  loadFlowStores()
  const seedNames = new Map<string, string>()
  for (const seed of seeds()) seedNames.set(flat(seed.name), seed.name)
  const keys = new Set<string>([...artistTaste.keys(), ...manualArtists, ...blockedArtists])
  const items: TasteArtist[] = []
  for (const key of keys) {
    items.push({
      name: artistNames.get(key) ?? seedNames.get(key) ?? displayName(key),
      key,
      score: Math.round((artistTaste.get(key)?.score ?? 0) * 10) / 10,
      manual: manualArtists.has(key),
      blocked: blockedArtists.has(key)
    })
  }
  items.sort(
    (a, b) =>
      Number(b.blocked) - Number(a.blocked) ||
      Math.abs(b.score) - Math.abs(a.score) ||
      a.name.localeCompare(b.name, 'ru')
  )
  return items.slice(0, Math.max(1, Math.min(500, Math.round(limit))))
}

/**
 * Идея 10: ручная правка вкуса.
 *
 * - число −2…+2 — «реже ↔ чаще»: оценка артиста становится кратной 3 очкам,
 *   ручную пометку затухание не съедает (TTL всё равно есть, но оценка
 *   перезаписывается при каждом изменении);
 * - 'block' — «не ставить»: глобальный бан + чистка пулов текущей сессии;
 * - 'reset' — вернуть артиста авто-обучению.
 */
export function tasteSet(name: string, value: number | 'block' | 'reset'): TasteArtist[] {
  loadFlowStores()
  const key = flat(name)
  if (!key) return tasteList()
  rememberArtistName(key, name)
  const s = session

  if (value === 'reset') {
    artistTaste.delete(key)
    manualArtists.delete(key)
    artistNames.delete(key)
    const wasBlocked = blockedArtists.delete(key)
    if (wasBlocked) saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.delete(key)
      s.excluded.delete(key)
      s.boosted.delete(key)
      s.included.delete(key)
    }
    saveTaste()
    saveSession()
    return tasteList()
  }

  if (value === 'block') {
    manualArtists.add(key)
    blockedArtists.add(key)
    // Ниже порога isArtistTasteBlocked (-8): авто-обучение не должно
    // «разбанить» артиста одним случайным дослушиванием.
    artistTaste.set(key, { score: ARTIST_BLOCK_SCORE - 2, at: Date.now() })
    saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.add(key)
      s.excluded.add(key)
      s.included.delete(key)
      s.boosted.delete(key)
      s.pools = s.pools.filter((p) => flat(p.name) !== key)
      s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== key)
      s.seeds = s.seeds.filter((seed) => flat(seed.name) !== key)
    }
    saveTaste()
    saveSession()
    return tasteList()
  }

  const pos = Math.max(-2, Math.min(2, Math.round(Number(value) || 0)))
  if (pos === 0) {
    // «нейтрально» возвращает артиста авто-обучению
    artistTaste.delete(key)
    manualArtists.delete(key)
  } else {
    manualArtists.add(key)
    artistTaste.set(key, { score: pos * 3, at: Date.now() })
    if (blockedArtists.delete(key)) saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.delete(key)
      s.excluded.delete(key)
      if (pos > 0) s.boosted.add(key)
      else s.boosted.delete(key)
    }
  }
  saveTaste()
  saveSession()
  return tasteList()
}
