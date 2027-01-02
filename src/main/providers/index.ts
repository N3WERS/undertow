/**
 * Оркестратор провайдеров.
 *
 * Правила (заданы пользователем):
 *  - токена Яндекса нет            → только YouTube;
 *  - токен есть, Плюса нет         → только YouTube (никаких 30-секундных превью);
 *  - токен есть и Плюс активен     → Яндекс основной, YouTube дополняет.
 */
import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as fallback from '../fallback'
import * as offline from '../offline'
import { proxifyLocal, proxifySelected } from '../audioProxy'
import * as library from '../library'
import * as memory from '../memory'
import * as songCardStore from '../songCard'
import { sameSong, songIdentity, versionDisplayLabel } from '../../shared/songCard'
import type { LibrarySnapshot } from '../library'
import { getYandexToken, setYandexToken } from '../store'
import { ytdlpInfo } from '../ytdlp'
import { readJson, writeJson } from '../jsonStore'
import * as youtube from './youtube'
import * as yandex from './yandex'
import * as soundcloud from './soundcloud'
import * as recommend from '../recommend'
import { artistNames, configureDiscovery, nameKey } from '../discovery'
import * as recPrefs from '../recPrefs'
import * as radio from '../radio'
import * as browse from '../browse'
import * as flow from '../flow'
import { configureFlowAccess, clearFlowSourcesCache } from '../flow-sources'
import * as playlists from '../playlists'
import * as yandexMatch from '../yandexMatch'
import * as youtubeImport from '../youtubeImport'
import * as lyrics from '../lyrics'
import { log } from '../log'
import { ErrorCodes, ProviderError, isProviderError, isYandexAuthError } from '../errors'
import { userMessage } from './types'
import type {
  BrowsePage,
  FlowMoreResult,
  FlowListenAction,
  FlowReport,
  FlowSkipReason,
  MusicMap,
  ResolvedStream,
  Section,
  Track
} from '../../shared/types'
import { buildMusicMap } from '../musicMap'

export interface ProviderState {
  youtube: {
    ready: boolean
    ytdlp: string | null
    python: string | null
    engine: 'bundled' | 'system' | 'python' | null
  }
  yandex: {
    hasToken: boolean
    valid: boolean
    login: string | null
    hasPlus: boolean
    active: boolean
    /** что реально отдаёт аккаунт: flac (lossless) или максимум mp3 320 */
    lossless: 'unknown' | 'available' | 'unavailable'
    /** uid нужен для запросов библиотеки: с чужим uid сервер отвечает 403 */
    uid: number | null
    error: string | null
  }
  primary: 'yandex' | 'youtube'
}

let yandexValid = false
let yandexPlus = false
let yandexLogin: string | null = null
let yandexUid: number | null = null
let yandexError: string | null = null
let checkedAt = 0
/**
 * S5/S7: расшифрованный токен держим в памяти. `getYandexToken()` синхронно
 * читает файл и делает DPAPI-decrypt; на каждом резолве трека это лишние
 * задержки. Обновляется только через функции ниже и при перепроверке.
 * (Кэш в store.ts добавляет зона A — здесь важен сам факт, что горячие пути
 * не читают диск заново.)
 */
let yandexTokenCache: string | null = null
/** TTL перепроверки: невалидный токен проверяем чаще, живой — реже. */
const RECHECK_INVALID_MS = 5 * 60_000
const RECHECK_VALID_MS = 30 * 60_000
// При ручном запуске оставляем запас на три последовательных клиента и проверку CDN.
const RESOLVE_DEADLINE_MS = 12_000
const PREWARM_DEADLINE_MS = 7_500

/** Проверяет токен и подписку. Вызывается при старте и после сохранения токена. */
async function refreshYandexInner(): Promise<void> {
  // S7: единственное место, где токен читается с диска; дальше он закэширован.
  const token = getYandexToken()
  yandexTokenCache = token
  yandexValid = false
  yandexPlus = false
  yandexLogin = null
  yandexUid = null
  yandexError = null
  checkedAt = Date.now()
  if (!token) return

  try {
    const account = await yandex.accountStatus(token)
    yandexValid = true
    yandexLogin = account.login
    yandexUid = account.uid
    yandexPlus = account.hasPlus
    if (!account.hasPlus) {
      yandexError = 'Плюс не активен — Яндекс отключён, работает только YouTube'
    }
  } catch (e) {
    // S24: в UI отдаём понятную фразу, техническую оставляем в логе.
    yandexError = userMessage(e)
    log('yandex: проверка токена не прошла', e instanceof Error ? e.message : String(e))
  }
}

/**
 * S5: 401/403 из любого запроса гасит Яндекс до следующей перепроверки.
 * Раньше отозванный токен оставался «подключённым» в настройках, а каждый
 * `ym:`-резолв сначала тратил сетевой запрос в никуда.
 */
function noteYandexAuthFailure(error: unknown): boolean {
  if (!isYandexAuthError(error)) return false
  yandexValid = false
  yandexPlus = false
  yandexUid = null
  yandexError = userMessage(error)
  checkedAt = Date.now()
  log('yandex: доступ отозван (401/403) — Яндекс отключён до перепроверки')
  return true
}

/**
 * S24: на границе провайдеров техническую ошибку прячем в лог, а наружу
 * отдаём понятный русский текст с тем же кодом. ipc/UI получают нормальную
 * фразу, а в app.log остаётся исходная причина.
 */
function friendly(error: unknown): ProviderError {
  const code = error instanceof ProviderError ? error.code : ErrorCodes.YTDLP
  const status = error instanceof ProviderError ? error.status : undefined
  if (!(error instanceof ProviderError) || error.code === ErrorCodes.YTDLP) {
    log('provider error:', error instanceof Error ? error.message : String(error))
  }
  return new ProviderError(code, userMessage(error), status)
}

/**
 * Обёртка над промисом с отменой по внешнему сигналу (S4): резолв не должен
 * держать слот очереди, если трек уже переключили.
 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new ProviderError(ErrorCodes.ABORTED, 'Резолв отменён'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ProviderError(ErrorCodes.ABORTED, 'Резолв отменён'))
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

export async function getState(): Promise<ProviderState> {
  if (!checkedAt) await refreshYandex()
  const info = await ytdlpInfo()
  const active = yandexReady()
  return {
    youtube: {
      ready: Boolean(info),
      ytdlp: info?.version ?? null,
      python: info?.kind === 'python' ? info.path : info ? 'не требуется' : null,
      engine: info?.kind ?? null
    },
    yandex: {
      hasToken: Boolean(yandexTokenCache),
      valid: yandexValid,
      login: yandexLogin,
      hasPlus: yandexPlus,
      active,
      lossless: yandex.getLosslessStatus(),
      uid: yandexUid,
      error: yandexError
    },
    primary: active ? 'yandex' : 'youtube'
  }
}

/** Сохраняет токен. Невалидный токен не сохраняем — возвращаем понятную ошибку. */
export async function saveYandexToken(token: string): Promise<ProviderState> {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('Пустой токен')

  const account = await yandex.accountStatus(trimmed)
  if (!setYandexToken(trimmed)) {
    throw new Error('Не удалось сохранить токен Яндекса. Проверьте доступ к профилю и хранилищу Windows.')
  }
  clearFlowSourcesCache()
  yandexTokenCache = trimmed
  yandexValid = true
  yandexLogin = account.login
  yandexUid = account.uid
  yandexPlus = account.hasPlus
  yandexError = account.hasPlus ? null : 'Плюс не активен — Яндекс отключён, работает только YouTube'
  checkedAt = Date.now()
  // S17: смена аккаунта — сбрасываем «липкий» статус lossless и старые ссылки.
  yandex.resetLossless()
  yandex.dropStreamCache()
  return getState()
}

export async function clearYandexToken(): Promise<ProviderState> {
  if (!setYandexToken(null)) throw new Error('Не удалось удалить токен Яндекса. Проверьте доступ к профилю.')
  yandex.dropStreamCache()
  yandex.resetLossless()
  yandexTokenCache = null
  clearFlowSourcesCache()
  yandexValid = false
  yandexPlus = false
  yandexLogin = null
  yandexUid = null
  yandexError = null
  checkedAt = Date.now()
  return getState()
}

/** Проверка токена: одновременно может идти только одна, остальные ждут её. */
let refreshing: Promise<void> | null = null

export function refreshYandex(): Promise<void> {
  if (refreshing) return refreshing
  refreshing = refreshYandexInner().finally(() => {
    refreshing = null
  })
  return refreshing
}

/**
 * S7: горячие вызовы не читают токен с диска на каждый резолв. Кэш обновляют
 * refreshYandexInner/saveYandexToken/clearYandexToken.
 */
function yandexToken(): string | null {
  return yandexTokenCache
}

/**
 * При старте рендерер параллельно зовёт home/search/library/resolve. Проверка
 * состояния может быть ещё в процессе — тогда просто ждём её, иначе получалось
 * «проверка идёт, а флаги ещё старые» и часть вызовов работала будто без Плюса.
 *
 * S5: при невалидном токене не дёргаем Яндекс чаще TTL — иначе каждый резолв
 * `ym:`-трека тратит запрос на заведомо отозванный токен.
 */
async function ensureYandexChecked(): Promise<void> {
  if (refreshing) {
    await refreshing.catch(() => {
      /* ошибки уже в yandexError */
    })
    return
  }
  const age = checkedAt ? Date.now() - checkedAt : Number.POSITIVE_INFINITY
  const ttl = yandexValid ? RECHECK_VALID_MS : RECHECK_INVALID_MS
  if (checkedAt && age < ttl) return
  await refreshYandex().catch(() => {
    /* ошибки уже в yandexError */
  })
}

function yandexReady(): boolean {
  // отладочный выключатель: UNDERTOW_NO_YANDEX=1 имитирует отключённый Яндекс,
  // не трогая сохранённый токен (нужно, чтобы проверять подмену на YouTube)
  if (process.env.UNDERTOW_NO_YANDEX === '1') return false
  return yandexValid && yandexPlus && Boolean(yandexTokenCache)
}

/* ------------------------------- библиотека ------------------------------ */

export function getLibrary(): LibrarySnapshot {
  return library.snapshot()
}

export interface LikeResult {
  liked: boolean
  /** если Яндекс не принял лайк, локально он всё равно сохранён */
  syncError: string | null
}

/** Лайк: всегда локально, плюс на стороне Яндекса, если трек оттуда и аккаунт активен. */
export async function likeTrack(track: Track, liked: boolean): Promise<LikeResult> {
  library.setLike(track, liked)
  if (liked) flow.signal('like', track)

  if (track.id.startsWith('local:') || track.provider !== 'yandex' || !yandexReady() || !yandexUid) {
    return { liked, syncError: null }
  }

  try {
    await yandex.setLike(yandexToken() as string, yandexUid, track.id.replace(/^ym:/, ''), liked)
    return { liked, syncError: null }
  } catch (e) {
    noteYandexAuthFailure(e)
    log('like: Яндекс не принял лайк', e instanceof Error ? e.message : String(e))
    // S24: в UI — понятная фраза, техническая деталь осталась в логе.
    return { liked, syncError: userMessage(e) }
  }
}

/* -------------------------------- течение -------------------------------- */

configureDiscovery(() => {
  let plays: ReturnType<memory.MemoryStore['flowEvidence']> = []
  try {
    plays = getMemory().flowEvidence()
  } catch {
    /* local library still works */
  }
  return { plays, taste: flow.tasteList(500), blocked: flow.blocked() }
})
configureFlowAccess(() => yandexReady() ? yandexToken() : null)
export const cancelFlowStart = flow.cancelStart

export async function flowStart(options?: flow.FlowOptions): Promise<{
  title: string
  seeds: flow.FlowSeed[]
  tracks: Track[]
}> {
  refreshEvidence()
  const result = await flow.start(options)
  // запоминаем только после удачного запуска, чтобы ошибка не сбивала выбор
  return result
}

export function flowMore(): Promise<FlowMoreResult> {
  return flow.more()
}

export function flowInfo(): flow.FlowInfo {
  return flow.info()
}

export function flowRoute(trackId: string): flow.FlowRoute | null {
  return flow.route(trackId)
}

/** F1-5: пометки «из течения» в очереди. */
export function flowRouteIds(): string[] {
  return flow.routeIds()
}

export function flowFeedback(
  action: flow.FlowFeedback,
  track: Track,
  playedSeconds = 0,
  reason?: FlowSkipReason,
  playId?: string
): Promise<{ tracks: Track[] }> {
  return flow.feedback(action, track, playedSeconds, reason, playId)
}

export function flowNovelty(value: number): flow.FlowInfo {
  return flow.setNovelty(value)
}

export function flowSeed(action: 'include' | 'exclude', name: string): Promise<flow.FlowInfo> {
  return flow.seedAction(action, name)
}

export function flowPlayed(track: Track, added = false, playId?:string, original?:string): void {
  flow.notePlayed(track, added, playId, original)
}

export function flowListen(
  action: FlowListenAction,
  track: Track,
  playedSeconds = 0, playId?:string
): void {
  flow.listen(action, track, playedSeconds, playId)
}

export function flowLast(): flow.LastFlowInfo {
  return flow.lastFlow()
}

/** F2-2: локальный отчёт «Течения» за N дней. */
export function flowReport(days = 7): FlowReport {
  return flow.weeklyReport(days)
}

export const flowPoint = flow.setPoint
function refreshEvidence() {
  try { flow.setEvidence(getMemory().flowEvidence()) } catch { flow.setEvidence([], false) }
}
export function flowResume() {
  refreshEvidence()
  return flow.resume(true)
}

export function flowQueue(queue: Track[], index: number): void {
  flow.setQueue(queue, index)
}

export function flowAnchor(
  action: 'pin' | 'replace' | 'remove' | 'refresh',
  anchorId: string
): Promise<flow.FlowInfo> {
  return flow.anchorAction(action, anchorId)
}

export function flowResetTaste(): flow.FlowInfo {
  return flow.resetTaste()
}

export function flowSeeds(): { name: string; weight: number }[] {
  return flow.seeds()
}

export function flowTracks(): Track[] {
  return flow.stream()
}

export function flowDiscoveries(): { name: string; coverUrl?: string; at: number }[] {
  return flow.discoveries()
}

/** Идея 10: ручная настройка вкуса. */
export function flowTasteList(): flow.TasteArtist[] {
  return flow.tasteList()
}

export function flowTasteSet(name: string, value: number | 'block' | 'reset'): flow.TasteArtist[] {
  return flow.tasteSet(name, value)
}

export function flowSignal(kind: 'like' | 'playlist' | 'offline' | 'replay', track: Track): void {
  flow.signal(kind, track)
}

/** Спринт 3: сохранённые станции «Течения». */
export function flowStations(): flow.FlowStation[] {
  return flow.stations()
}

export function flowStationSave(name: string, options: flow.FlowOptions): flow.FlowStation[] {
  return flow.saveStation(name, options)
}

export function flowStationRemove(id: string): flow.FlowStation[] {
  return flow.removeStation(id)
}

/** Идея 4: история потока для «Реки сессии». */
export function flowTimeline(limit = 60): flow.FlowTimelineItem[] {
  return flow.timeline(limit)
}

/* ------------------------------ карта музыки ------------------------------ */

/** Идея 9: граф артистов из локальной библиотеки. */
export function musicMap(): MusicMap {
  return buildMusicMap()
}

export function addHistory(track: Track): void {
  flow.recordExposure(track)
  library.addHistory(track)
}

export function clearHistory(): void {
  getMemory().clearAll()
  library.clearHistory()
  flow.clearHistory()
}

export interface ImportResult {
  /** сколько YouTube-копий добавилось в локальную библиотеку */
  imported: number
  /** сколько всего лайков у Яндекса */
  total: number
  /** сколько лайков стало локально */
  localTotal: number
  /** сколько треков реально искали на YouTube */
  searched: number
  /** сколько не удалось сопоставить */
  skipped: number
  /** сколько ещё не обработано */
  remaining: number
}

/**
 * Импортирует лайки из Яндекса сразу как YouTube-копии.
 * Яндекс-треки в библиотеку не добавляются.
 */
export async function importYandexLikes(
  onProgress?: (progress: youtubeImport.YoutubeImportProgress) => void
): Promise<ImportResult> {
  if (!yandexReady() || !yandexUid) throw new Error('Яндекс не подключён — импортировать нечего')
  const token = yandexToken() as string

  try {
    const remote = await yandex.likedTracks(token, yandexUid)
    const dates = new Map(remote.map((r) => [r.id, r.likedAt]))
    const entries: youtubeImport.ImportEntry[] = []

    for (let i = 0; i < remote.length; i += 100) {
      const batch = remote.slice(i, i + 100).map((m) => m.id)
      const found = await yandex.tracksByIds(token, batch)
      for (const f of found) entries.push({ track: f.track, likedAt: dates.get(f.id) || Date.now() })
    }

    // Поиск идёт через InnerTube (HTTP), поэтому можно держать 6 потоков;
    // если InnerTube отвалится, общий семафор yt-dlp всё равно ограничит
    // число процессов тремя.
    const result = await youtubeImport.importTracks(entries, {
      limit: 0,
      concurrency: 6,
      onProgress
    })
    return {
      imported: result.imported,
      total: remote.length,
      localTotal: library.likedIds().length,
      searched: result.searched,
      skipped: result.skipped,
      remaining: result.remaining
    }
  } catch (e) {
    noteYandexAuthFailure(e)
    throw friendly(e)
  }
}

/** Импорт существующих Яндекс-лайков в YouTube: Яндекс-API не используется. */
export function importYoutubeFromYandex(
  limit = 0,
  onProgress?: (progress: youtubeImport.YoutubeImportProgress) => void
): Promise<youtubeImport.YoutubeImportResult> {
  return youtubeImport.importYoutubeFromYandex(limit, onProgress)
}

/** Остановить текущий перенос Яндекса в YouTube. */
export function cancelYoutubeImport(): void {
  youtubeImport.cancelYoutubeImport()
}

/* --------------------------- варианты подмены ---------------------------- */

/** Кандидаты с YouTube для текущего яндексовского трека (кнопка «другой вариант»). */
export async function fallbackCandidates(track: Track): Promise<fallback.FallbackCandidateView[]> {
  return fallback.candidates(track)
}

/** Запоминает выбранный вариант и сбрасывает кэш ссылки на поток. */
/** Закреплён ли за треком вариант, выбранный вручную. */
export function isPinned(trackId: string): boolean {
  return fallback.pinnedVideo(trackId) !== null
}

/** Возврат к оригиналу: снимаем закрепление и забываем ссылки. */
export async function restoreOriginal(track: Track): Promise<void> {
  const pinned = fallback.pinnedVideo(track.id)
  fallback.unpin(track.id)
  yandex.dropStreamCache(track.id)
  youtube.dropStreamCache(track.id)
  if (pinned) youtube.dropStreamCache(`yt:${pinned}`)
}

export async function pickFallback(track: Track, candidate: fallback.FallbackCandidateView): Promise<void> {
  await fallback.pin(track, candidate)
  yandex.dropStreamCache(track.id)
  youtube.dropStreamCache(track.id)
}

/**
 * Прогрев по наведению: пока пользователь думает, мы уже ищем пару и ссылку.
 * Для YouTube-треков это просто прогрев ссылки, для яндексовских без Плюса —
 * поиск копии, который иначе занял бы секунды после клика.
 */
const prewarming = new Set<string>()
/** Недавно прогретые треки: повторный prewarm только тратит CPU и сеть. */
const prewarmedAt = new Map<string, number>()
const PREWARM_TTL = 90_000

export async function prewarm(track: Track): Promise<void> {
  if (track.id.startsWith('local:') || prewarming.has(track.id)) return
  const at = prewarmedAt.get(track.id) ?? 0
  if (Date.now() - at < PREWARM_TTL) return
  prewarming.add(track.id)
  try {
    if (track.provider === 'yandex' && !yandexReady()) {
      await fallback.toYoutube(track)
    } else await resolveStream(track.id, false, track, 0)
    prewarmedAt.set(track.id, Date.now())
  } catch {
    // прогрев — необязательная оптимизация
  } finally {
    prewarming.delete(track.id)
    if (prewarmedAt.size > 400) {
      const oldest = [...prewarmedAt.entries()].sort((a, b) => a[1] - b[1])[0]
      if (oldest) prewarmedAt.delete(oldest[0])
    }
  }
}

/* --------------------------------- чарт ---------------------------------- */

export function topChart(
  scope: youtube.ChartScope = 'ru',
  force = false
): Promise<youtube.TopChart> {
  return youtube.topChart(scope, force)
}

/* --------------------------------- лента --------------------------------- */

export function homePreview(): Section[] {
  return recommend.applyPrefs(recommend.preview(yandexReady()))
}

export async function home(force = false): Promise<Section[]> {
  await ensureYandexChecked()
  const ym = yandexReady()
  const personal = recommend.localHome(force, ym).catch(() => [] as Section[])
  let deadline: ReturnType<typeof setTimeout>
  const explore = Promise.race([
    youtube.explore(force),
    new Promise<Section[]>((resolve) => {
      deadline = setTimeout(() => resolve([]), 7000)
    })
  ])
    .catch((error: unknown) => {
      log('[home] YouTube', userMessage(error))
      return [] as Section[]
    })
    .finally(() => clearTimeout(deadline))
  const extra: Section[] = []
  if (ym) {
    const token = yandexToken() as string
    try {
      if (force) recommend.invalidate()
      const sections = await recommend.build({ token, force })
      extra.push(...sections)
      if (!extra.length) extra.push(...(await yandex.home(token)).slice(0, 2))
    } catch (e) {
      noteYandexAuthFailure(e)
      yandexError = userMessage(e)
    }
  }
  const sections = await personal
  const yt = await explore
  if (!sections.length && !extra.length && !yt.length) throw new Error('Не удалось загрузить подборки')
  const seen = new Set(sections.flatMap((s) => s.items.map((t) => t.id)))
  const blocked = new Set(flow.blocked())
  for (const s of [...extra, ...(sections.length ? yt.slice(0, 2) : yt)]) {
    const items = s.items.filter(
      (t) => !seen.has(t.id) && !artistNames(t).some((a) => blocked.has(nameKey(a.name)))
    )
    if (items.length) {
      items.forEach((t) => seen.add(t.id))
      sections.push({ ...s, items })
    }
  }
  return recommend.applyPrefs(sections)
}

/* ------------------- S23: маркер «проверено, года нет» -------------------- */

/**
 * У части яндекс-треков года нет вовсе. Раньше enrichLibrary считал такой
 * трек неполным и перезапрашивал его при каждом запуске (до 800 id за раз).
 * Теперь «проверено, года нет» запоминается с отметкой времени и повторный
 * запрос не делается, пока маркер не протухнет.
 */
const ENRICH_FILE = 'ym-enrich.json'
const ENRICH_VERSION = 1
const ENRICH_NO_YEAR_TTL = 30 * 24 * 60 * 60_000
const ENRICH_LIMIT = 5000

interface EnrichMarksFile {
  v: number
  checked: Record<string, number>
}

let enrichMarks: Map<string, number> | null = null

function enrichMarksPath(): string {
  return path.join(app.getPath('userData'), ENRICH_FILE)
}

function loadEnrichMarks(): Map<string, number> {
  if (enrichMarks) return enrichMarks
  const result = readJson<Partial<EnrichMarksFile>>(enrichMarksPath(), {
    fallback: {},
    validate: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  })
  enrichMarks = new Map()
  const checked = result.value?.checked
  if (checked && typeof checked === 'object') {
    for (const [id, at] of Object.entries(checked)) {
      if (typeof at === 'number' && Number.isFinite(at)) enrichMarks.set(id, at)
    }
  }
  return enrichMarks
}

function saveEnrichMarks(): void {
  const map = loadEnrichMarks()
  if (map.size > ENRICH_LIMIT) {
    const oldest = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(0, map.size - ENRICH_LIMIT)
    for (const [id] of oldest) map.delete(id)
  }
  void writeJson(enrichMarksPath(), { v: ENRICH_VERSION, checked: Object.fromEntries(map) })
}

/** Трек уже проверяли, и года у него нет (маркер ещё свежий). */
function markedNoYear(trackId: string): boolean {
  const at = loadEnrichMarks().get(trackId)
  return typeof at === 'number' && Date.now() - at < ENRICH_NO_YEAR_TTL
}

/**
 * Дозаполняет библиотеку метаданными из Яндекса: старые записи хранились без
 * списка исполнителей (и без artistId), из-за чего у них не работали ссылки.
 * Работает батчами по 100, обновляет и лайки, и историю.
 */
export async function enrichLibrary(): Promise<LibrarySnapshot> {
  await ensureYandexChecked()
  const token = yandexToken()
  const snap = library.snapshot()
  if (!token || !yandexReady()) return snap

  const missing: string[] = []
  for (const t of [...snap.likes, ...snap.history]) {
    if (t.provider !== 'yandex') continue
    // трек считается полным, если есть исполнители и либо id альбома,
    // либо альбома у него нет вовсе; S23 — «года нет» тоже считается полным
    if (t.artistId && t.artists?.length && (t.albumId || !t.album) && (t.year || markedNoYear(t.id))) continue
    missing.push(t.id.replace(/^ym:/, ''))
  }
  const ids = [...new Set(missing)].slice(0, 800)
  if (!ids.length) return snap

  const patches = new Map<string, library.TrackPatch>()
  const answered = new Set<string>()
  const noYear = new Set<string>()
  let stopped = false
  for (let i = 0; i < ids.length && !stopped; i += 100) {
    try {
      const metas = await yandex.tracksMeta(token, ids.slice(i, i + 100))
      for (const m of metas) {
        answered.add(String(m.id))
        if (!m.year) noYear.add(`ym:${m.id}`)
        patches.set(`ym:${m.id}`, {
          artistId: m.artistId,
          artists: m.artists,
          album: m.albumTitle,
          year: m.year ? String(m.year) : undefined,
          albumId: m.albumId,
          coverUrl: m.coverUrl
        })
      }
    } catch (e) {
      if (noteYandexAuthFailure(e)) stopped = true
      log('[library] enrich батч не удался:', e instanceof Error ? e.message : String(e))
    }
  }

  // S23: всё, что запрашивали и не получили года, помечаем проверенным.
  const marks = loadEnrichMarks()
  const now = Date.now()
  for (const id of ids) {
    const trackId = `ym:${id}`
    // ответа по id нет (удалён/недоступен) или год не пришёл — больше не дёргаем
    if (!answered.has(id) || noYear.has(trackId)) marks.set(trackId, now)
  }
  if (ids.length) saveEnrichMarks()

  const changed = library.patchTracks(patches)
  if (changed) log('[library] обогащено треков:', changed)
  return library.snapshot()
}

/**
 * Дозаполняет длительности старых записей: до починки parseDuration треки
 * YouTube сохранялись в историю без durationSec, и в списках было «—».
 * Батчами по 40, максимум 240 треков за запуск; при изменении сбрасываем
 * кэш главной, чтобы подписи обновились и там.
 */
export async function backfillDurations(limit = 240): Promise<number> {
  const snap = library.snapshot()
  const missing: string[] = []
  const seen = new Set<string>()
  for (const t of [...snap.history, ...snap.likes]) {
    if (t.provider !== 'youtube') continue
    if (t.durationSec && t.durationSec > 0) continue
    const vid = t.id.replace(/^yt:/, '')
    if (!/^[\w-]{11}$/.test(vid) || seen.has(vid)) continue
    seen.add(vid)
    missing.push(vid)
    if (missing.length >= limit) break
  }
  if (!missing.length) return 0

  let changed = 0
  for (let i = 0; i < missing.length; i += 40) {
    const found = await youtube.durations(missing.slice(i, i + 40)).catch(() => new Map<string, number>())
    if (!found.size) continue
    const patches = new Map<string, library.TrackPatch>()
    for (const [vid, sec] of found) patches.set(`yt:${vid}`, { durationSec: sec })
    changed += library.patchTracks(patches)
  }
  if (changed) {
    log('[library] дозаполнены длительности:', changed)
    recommend.invalidate()
  }
  return changed
}

/* ------------------------------ поиск по разделам ------------------------- */

export interface SearchAll {
  tracks: Track[]
  albums: { id: string; title: string; year?: string; coverUrl?: string; type?: 'single' | 'ep' | 'album' }[]
  artists: { id: string; name: string; coverUrl?: string }[]
  playlists: { id: string; title: string; subtitle?: string; coverUrl?: string }[]
}

/**
 * Треки берём из Яндекса, если он активен (качество и метаданные лучше),
 * альбомы и артисты — всегда из YouTube Music: без токена это единственный
 * источник, который отдаёт все три разреза сразу.
 */
/** Обычный YouTube: каверы и пользовательские загрузки, которых нет в YouTube Music. */
export async function searchYoutube(query: string, limit = 20): Promise<Track[]> {
  const term = String(query ?? '').trim()
  if (!term) return []
  return youtube.search(term, Math.max(1, Math.min(40, Math.floor(limit) || 20)))
}

/** SoundCloud ищем отдельно: каталог не пересекается с YouTube Music. */
export async function soundcloudSearch(query: string, limit = 20, offset = 0): Promise<Track[]> {
  const term = String(query ?? '').trim()
  if (!term) return []
  return soundcloud.search(
    term,
    Math.max(1, Math.min(40, Math.floor(limit) || 20)),
    Math.max(0, Math.floor(offset) || 0)
  )
}

/**
 * Догрузка следующей порции поиска: те же треки, но глубже выдачи.
 *
 * 4.2: раньше здесь было `youtube.search(term, min(100, start+size+10))` и
 * `slice(start, start+size)`. Но `youtube.search` внутри всё равно запрашивал
 * не больше 40 записей (`min(40, limit+8)`), поэтому при `start >= 40` срез
 * всегда был пустым и «догрузить ещё» не работало. Теперь пагинация честная:
 * `youtube.searchPage` запрашивает глубину под нужный offset и режет
 * закэшированный полный список, а не короткий.
 */
export async function searchMore(query: string, offset: number, limit = 20): Promise<Track[]> {
  const term = String(query ?? '').trim()
  const start = Math.max(0, Math.floor(offset) || 0)
  const size = Math.max(1, Math.min(20, Math.floor(limit) || 20))
  if (!term) return []
  const page = await youtube.searchPage(term, start, size)
  return page.items
}



export async function searchAll(query: string): Promise<SearchAll> {
  const term = String(query ?? '').trim()
  if (!term) return { tracks: [], albums: [], artists: [], playlists: [] }
  // Весь каталог — YouTube Music, чтобы трек, альбом и артист были из одного
  // источника. Яндекс тут только источник звука, когда подключён Плюс.
  // S1/S24: если каталог не ответил, пробуем обычный поиск yt-dlp; если и он
  // пуст — это сбой источника, а не «ничего не найдено», и пользователь
  // получает понятное сообщение.
  const empty: SearchAll = { tracks: [], albums: [], artists: [], playlists: [] }
  let catalogError: unknown = null
  const music = await youtube.musicSearchAll(term).catch((e: unknown) => {
    catalogError = e
    log('search: каталог YouTube Music не ответил', e instanceof Error ? e.message : String(e))
    return null
  })
  let tracks: Track[] = (music?.tracks ?? []).map((t, index) => ({
    ...t,
    catalog: true,
    catalogRank: index,
    official: !youtube.DERIVATIVE_TITLE.test(`${t.title} ${t.artist}`)
  }))
  let deepError: unknown = null
  if (!tracks.length) {
    tracks = await youtube.search(term, 20).catch((e: unknown) => {
      deepError = e
      log('search: yt-dlp-поиск не удался', e instanceof Error ? e.message : String(e))
      return [] as Track[]
    })
  }
  if (!music && !tracks.length) {
    throw friendly(catalogError ?? deepError ?? new Error('Каталог источника недоступен'))
  }
  if (!music) return { ...empty, tracks: tracks.slice(0, 30) }
  return {
    tracks: tracks.slice(0, 30),
    albums: music.albums,
    artists: music.artists,
    playlists: music.playlists ?? []
  }
}

/* --------------------------------- тексты --------------------------------- */

export async function lyricsOf(track: Track): Promise<lyrics.Lyrics | null> {
  return lyrics.get(track)
}

export async function lyricsHas(track: Track): Promise<boolean> {
  return lyrics.has(track)
}

/* -------------------------------- плейлисты ------------------------------- */

export function playlistList(): playlists.PlaylistSummary[] {
  return playlists.list()
}

export function playlistGet(id: string): playlists.Playlist | null {
  return playlists.get(String(id))
}

export function playlistCreate(title: string): Promise<playlists.Playlist> {
  return playlists.create(String(title ?? ''))
}

export function playlistRename(id: string, title: string): Promise<playlists.Playlist | null> {
  return playlists.rename(String(id), String(title ?? ''))
}

export function playlistRemove(id: string): Promise<boolean> {
  return playlists.remove(String(id))
}

export async function playlistAdd(id: string, tracks: Track[], choice = false): Promise<number> {
  const added = await playlists.addTracks(String(id), Array.isArray(tracks) ? tracks : [])
  // Only an explicit single choice in the picker expresses a preference.
  if (choice && tracks.length === 1 && added.length === 1) flow.signal('playlist', added[0])
  return added.length
}

export function playlistRemoveTrack(id: string, trackId: string): Promise<playlists.Playlist | null> {
  return playlists.removeTrack(String(id), String(trackId))
}

export function playlistReorder(id: string, from: number, to: number): Promise<playlists.Playlist | null> {
  return playlists.reorder(String(id), Number(from), Number(to))
}

export function playlistExport(): string {
  return playlists.exportJson()
}

/**
 * Импорт своих плейлистов из Яндекса. Одним списком, без выбора: так проще
 * и не нужно строить отдельный экран. Существующие названия пропускаем.
 */
export async function importYandexPlaylists(): Promise<{
  created: number
  skipped: number
  titles: string[]
}> {
  await ensureYandexChecked()
  const token = yandexToken()
  if (!token || !yandexReady() || !yandexUid) {
    throw new Error('Импорт плейлистов доступен при подключённом Яндексе с Плюсом')
  }
  const remote = await yandex.userPlaylists(token, yandexUid).catch((e: unknown) => {
    noteYandexAuthFailure(e)
    throw friendly(e)
  })
  const existing = new Set(playlists.list().map((p) => p.title.toLowerCase()))
  const titles: string[] = []
  let skipped = 0
  for (const p of remote) {
    if (existing.has(p.title.toLowerCase())) {
      skipped++
      continue
    }
    const tracks = await yandex.playlistTracks(token, yandexUid, p.kind).catch(() => [] as Track[])
    if (!tracks.length) {
      skipped++
      continue
    }
    await playlists.create(p.title, tracks)
    titles.push(p.title)
  }
  return { created: titles.length, skipped, titles }
}

/* ---------------------------- обратная связь ----------------------------- */

export function hideSection(sectionId: string): string[] {
  return recPrefs.hide(sectionId)
}

export function hiddenSections(): string[] {
  return recPrefs.hidden()
}

export function clearHiddenSections(): string[] {
  return recPrefs.clearHidden()
}

/* --------------------------------- поиск --------------------------------- */


/* ------------------------ страницы артиста/альбома ----------------------- */

/** Яндекс-идентификаторы числовые; у YouTube они вида `UC…` / `MPREb…`. */
function isYmArtistId(id: string): boolean {
  return /^(ym-artist:)?[0-9]+$/.test(id)
}

function isYmAlbumId(id: string): boolean {
  return /^(ym-album:)?[0-9]+$/.test(id)
}

export interface PageRef {
  id?: string
  name?: string
}

/**
 * Страница артиста: с Яндексом — настоящая (все треки и альбомы), без него —
 * поиск по имени на YouTube. Поэтому ссылки на исполнителей работают всегда.
 */
export async function artistPage(ref: PageRef): Promise<BrowsePage> {
  await ensureYandexChecked()
  const token = yandexToken()
  const id = ref.id ? String(ref.id) : ''
  // id с YouTube (`UC…`, `yt-artist:…`) Яндексу отдавать нельзя: он отвечает
  // 200 и пустой страницей «Артист», из-за чего ссылка вела в пустоту
  if (token && yandexReady() && isYmArtistId(id)) {
    try {
      const page = await yandex.artistPage(token, id)
      if (page.tracks.length || page.albums?.length || page.related?.length) return page
    } catch (e) {
      noteYandexAuthFailure(e)
      if (!ref.name) throw friendly(e)
    }
  }
  if (!ref.name && !ref.id) throw new Error('Нет данных об артисте')
  return browse.youtubeArtistPage(ref)
}

/**
 * Страница альбома: с Яндексом — настоящий альбом по id, без него — поиск
 * «артист + название» (альбомов у YouTube нет, честно показываем треки).
 */
export function playlistPage(id: string): Promise<BrowsePage> {
  return browse.youtubePlaylistPage(String(id ?? ''))
}

export async function albumPage(ref: {
  id?: string
  title?: string
  artist?: string
  trackTitle?: string
}): Promise<BrowsePage> {
  await ensureYandexChecked()
  const token = yandexToken()
  const id = ref.id ? String(ref.id) : ''
  if (token && yandexReady() && isYmAlbumId(id)) {
    try {
      const page = await yandex.albumPage(token, id)
      if (page.tracks.length) return page
    } catch (e) {
      noteYandexAuthFailure(e)
      if (!ref.title) throw friendly(e)
    }
  }
  if (!ref.id && !ref.title) throw new Error('Нет данных об альбоме')
  return browse.youtubeAlbumPage(ref)
}

/**
 * «Радио артиста». С Яндексом — топ + похожие из API; без него — топ из
 * YouTube-поиска и соседи из библиотеки (радио остаётся личным).
 */
export async function artistRadio(ref: PageRef): Promise<{ title: string; tracks: Track[] }> {
  await ensureYandexChecked()
  const token = yandexToken()
  const id = ref.id ? String(ref.id) : ''
  if (token && yandexReady() && isYmArtistId(id)) {
    try {
      const res = await radio.start(token, id)
      if (res.tracks.length) return res
    } catch (e) {
      noteYandexAuthFailure(e)
      if (!ref.name) throw friendly(e)
    }
  }
  if (!ref.name && !ref.id) throw new Error('Нет данных об артисте')
  return radio.startLocal(ref)
}

/** Дозаправка играющего радио (режим определяется сессией в main). */
/** «Похожее» на трек: работает и на Яндексе, и на YouTube. */
export async function trackSimilar(track: Track): Promise<{ title: string; tracks: Track[] }> {
  await ensureYandexChecked()
  const token = yandexToken()
  try {
    return await radio.similar(token && yandexReady() ? token : null, track)
  } catch (e) {
    noteYandexAuthFailure(e)
    throw friendly(e)
  }
}

export async function radioMore(ref: PageRef): Promise<Track[]> {
  await ensureYandexChecked()
  const token = yandexToken()
  try {
    return await radio.more(token && yandexReady() ? token : null, ref)
  } catch (e) {
    noteYandexAuthFailure(e)
    throw friendly(e)
  }
}

/* --------------------------------- поток --------------------------------- */

/** Dev-диагностика: прогоняет матрицу параметров и показывает, что реально отдаёт сервер. */
export async function debugFileInfo(trackId: string): Promise<unknown> {
  const token = yandexToken()
  if (!token) throw new Error('Нет токена Яндекса')

  const combos: { label: string; opts: yandex.FileInfoOptions }[] = [
    { label: 'lossless/flac/raw', opts: { quality: 'lossless', codecs: ['flac'], transports: ['raw'] } },
    { label: 'lossless/flac/raw+encraw', opts: { quality: 'lossless', codecs: ['flac'], transports: ['raw', 'encraw'] } },
    { label: 'lossless/all/raw+encraw', opts: { quality: 'lossless', codecs: ['flac', 'aac', 'he-aac', 'mp3'], transports: ['raw', 'encraw'] } },
    { label: 'lossless/all/encraw', opts: { quality: 'lossless', codecs: ['flac', 'aac', 'he-aac', 'mp3'], transports: ['encraw'] } }
  ]

  const out: unknown[] = []
  try {
    const dl = await yandex.downloadInfoList(token, trackId)
    out.push({
      downloadInfo: dl.map((d) => ({ codec: d.codec, kbps: d.bitrateInKbps, preview: Boolean(d.preview) }))
    })
  } catch (e) {
    out.push({ downloadInfo: e instanceof Error ? e.message : String(e) })
  }

  for (const { label, opts } of combos) {
    try {
      const res = await yandex.fileInfo(token, trackId, opts)
      out.push({
        req: label,
        quality: res?.quality ?? null,
        codec: res?.codec ?? null,
        bitrate: res?.bitrate ?? null,
        transport: res?.transport ?? null,
        size: res?.size ?? null,
        hasKey: Boolean(res?.key),
        urlTail: res?.url ? res.url.split('/').slice(-1)[0] : null
      })
    } catch (e) {
      out.push({ req: label, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return out
}

/**
 * S4: резолв звука с общим дедлайном и отменой.
 *
 * Раньше `AbortSignal` не доходил до yt-dlp, а в худшем случае (3 клиента ×
 * 45 с) слот очереди MAX_RESOLVES занимался «мёртвым» резолвом пропущенного
 * трека. Теперь у всего резолва один дедлайн (RESOLVE_DEADLINE_MS), а
 * необязательный `signal` от плеера/прогрева отменяет процесс и освобождает
 * слот (youtube.resolveStream снимает задачу из очереди по сигналу).
 *
 * Публичная сигнатура совместима: добавлен только необязательный параметр.
 */
export async function resolveStream(
  trackId: string,
  fresh = false,
  meta?: Track,
  priority = 1,
  signal?: AbortSignal,
  exact = false
): Promise<ResolvedStream> {
  if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Резолв трека отменён')
  const ctrl = new AbortController()
  const deadline = priority > 0 ? RESOLVE_DEADLINE_MS : PREWARM_DEADLINE_MS
  const started = Date.now()
  const timer = setTimeout(() => ctrl.abort(), deadline)
  const onOuterAbort = (): void => ctrl.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    return await resolveStreamInner(trackId, fresh, meta, priority, ctrl.signal, exact)
  } catch (e) {
    if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Резолв трека отменён')
    // Сработал внешний дедлайн резолва: даже если источник успел бросить
    // ProviderError(ABORTED), пользователю важно знать, что это таймаут.
    if (ctrl.signal.aborted) {
      log('resolve deadline:', trackId, priority <= 0 ? 'prewarm' : fresh ? 'retry' : 'play', Date.now() - started, e instanceof Error ? e.message : String(e))
      throw new ProviderError(ErrorCodes.NETWORK, `Источник не ответил за ${deadline / 1000} с`)
    }
    // Уже понятные ошибки (превью/отмена) отдаём как есть, остальные — через userMessage.
    if (isProviderError(e, ErrorCodes.YANDEX_PREVIEW) || isProviderError(e, ErrorCodes.ABORTED)) throw e
    throw friendly(e)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuterAbort)
  }
}

async function resolveStreamInner(
  trackId: string,
  fresh: boolean,
  meta: Track | undefined,
  priority: number,
  signal: AbortSignal,
  exact = false
): Promise<ResolvedStream> {
  // Локальный файл, привязанный пользователем к песне (путь только в main).
  if (trackId.startsWith('local:')) {
    const local = songCardStore.localFile(trackId)
    if (!local) throw new ProviderError(ErrorCodes.NOT_FOUND, 'Локальный файл не привязан')
    if (!songCardStore.isAttachedLocal(trackId)) throw new ProviderError(ErrorCodes.NOT_FOUND, 'Локальный файл не найден')
    const types: Record<string, string> = {
      '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
      '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.mp3': 'audio/mpeg'
    }
    const mime = types[path.extname(local.path).toLowerCase()]
    if (!mime) throw new Error('Формат файла не поддерживается')
    return { url: proxifySelected(local.path, mime), mime, ttlMs: Number.MAX_SAFE_INTEGER, source: 'local', actualTrack: local.track }
  }
  // сохранённая копия главнее любого источника: играет без сети и без Плюса
  const local = await raceAbort(offline.localStream(trackId), signal)
  if (local) {
    const { filePath, ...rest } = local
    return { ...rest, url: proxifyLocal(filePath, local.mime) }
  }
  // Явно выбранная запись не участвует в автоматическом подборе другой копии.
  if (exact && trackId.startsWith('yt:')) {
    if (fresh) youtube.dropStreamCache(trackId)
    return youtube.resolveStream(trackId, fresh, priority, signal)
  }
  if (exact && trackId.startsWith('ym:')) {
    await ensureYandexChecked()
    const token = yandexToken()
    if (!token || !yandexReady()) throw new ProviderError(ErrorCodes.YANDEX_NO_TOKEN, 'Яндекс Музыка недоступна')
    if (fresh) yandex.dropStreamCache(trackId)
    const stream = await yandex.resolveStream(token, trackId, signal)
    return { ...stream, source: 'yandex' }
  }
  if (trackId.startsWith('sc:')) return raceAbort(soundcloud.resolve(trackId, fresh, signal), signal)
  // fresh означает «дай другую ссылку»: без сброса кэша повторный resolve
  // вернул бы тот же самый недоступный rr-хост.
  if (fresh && trackId.startsWith('yt:')) youtube.dropStreamCache(trackId)
  if (trackId.startsWith('ym:')) await ensureYandexChecked()
  if (trackId.startsWith('ym:')) {
    // выбранный вручную вариант важнее источника: даже при живом Яндексе
    // играем ту копию, которую пользователь закрепил через «другой вариант»
    const pinnedYm = fresh ? null : fallback.pinnedVideo(trackId)
    if (pinnedYm) {
      const st = await youtube.resolveStream(`yt:${pinnedYm}`, fresh, priority, signal)
      const m = await fallback.mappingFor(trackId)
      return {
        ...st,
        variant: true,
        variantVideoId: pinnedYm,
        fallbackMatched: m ? { title: m.title, artist: m.artist } : undefined
      }
    }

    const token = yandexToken()
    const canYandex = Boolean(token) && yandexReady()

    if (canYandex) {
      if (fresh) yandex.dropStreamCache(trackId)
      try {
        const st = await yandex.resolveStream(token as string, trackId, signal)
        return { ...st, source: 'yandex' }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        noteYandexAuthFailure(e)
        // Превью вместо трека = Плюс перестал действовать: гасим Яндекс до перепроверки
        if (isProviderError(e, ErrorCodes.YANDEX_PREVIEW)) {
          yandexPlus = false
          yandexError = 'Яндекс вернул превью вместо трека — Плюс не активен, переключаюсь на YouTube'
        }
        if (signal.aborted) throw e
        if (!meta) throw e
        log('[fallback] Яндекс не отдал трек, ищу на YouTube:', message)
      }
    } else if (!meta) {
      throw new ProviderError(ErrorCodes.YANDEX_NO_TOKEN, 'Яндекс недоступен: нет токена или Плюса')
    }

    // Яндекс отключён или сломался — подменяем трек найденной копией на YouTube
    const fb = await fallback.toYoutube(meta as Track, fresh, signal)
    return {
      ...fb.stream,
      fallbackTitle: `${fb.matched.artist} — ${fb.matched.title}`
    }
  }
  // YouTube-трек: если пользователь выбрал другую копию, играем её
  const pinned = fallback.pinnedVideo(trackId)
  if (pinned && trackId !== `yt:${pinned}`) {
    const st = await youtube.resolveStream(`yt:${pinned}`, false, priority, signal)
    const mapping = await fallback.mappingFor(trackId)
    return {
      ...st,
      variant: true,
      variantVideoId: pinned,
      fallbackMatched: mapping ? { title: mapping.title, artist: mapping.artist } : undefined
    }
  }

  // Метаданные всегда из YouTube Music, но если есть Плюс и этот же трек
  // нашёлся в Яндексе — звук берём оттуда: там MP3 320 против Opus ~160.
  if (meta) {
    await ensureYandexChecked()
    const token = yandexToken()
    if (token && yandexReady()) {
      const yandexCtrl = new AbortController()
      const relayAbort = (): void => yandexCtrl.abort()
      if (signal?.aborted) yandexCtrl.abort()
      else signal?.addEventListener('abort', relayAbort, { once: true })
      const yandexSignal = yandexCtrl.signal
      const playYandex = async (ymId: string): Promise<ResolvedStream | null> => {
        try {
          const st = await yandex.resolveStream(token, ymId, yandexSignal)
          return { ...st, source: 'yandex' }
        } catch (e) {
          if (yandexSignal.aborted) return null
          noteYandexAuthFailure(e)
          if (isProviderError(e, ErrorCodes.YANDEX_PREVIEW)) {
            yandexPlus = false
            yandexError = 'Яндекс вернул превью вместо трека — Плюс не активен, играю с YouTube'
          }
          return null
        }
      }

      const fromYandex = async (): Promise<ResolvedStream | null> => {
        let ymId = yandexMatch.cached(meta)
        if (!ymId) ymId = await yandexMatch.toYandex(token as string, meta, yandexSignal)
        return ymId ? playYandex(ymId) : null
      }

      // YouTube резолвим сразу: если Яндекс задумался, стартуем с него, а не
      // держим полоску на нуле. Секунда — предел, после которого ожидание
      // переключения уже выглядит как зависший плеер.
      const yt = youtube.resolveStream(trackId, fresh, priority, signal)
      void yt.catch(() => null)
      try {
        const fromYandexTimed = Promise.race([
          fromYandex(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))
        ])
        const race = await Promise.race([
          fromYandexTimed,
          yt.then((s) => ({ yt: s }) as const).catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))
        ])
        // 4.5: выигравший источник отменяет проигравшего.
        if (race && 'yt' in race) {
          if (race.yt) {
            yandexCtrl.abort()
            return race.yt
          }
        }
        const fast = await fromYandexTimed
        if (fast) {
          // Яндекс выиграл: если YouTube ещё стоит в очереди — снимаем его.
          youtube.cancelPendingResolve(trackId)
          return fast
        }
        yandexCtrl.abort()
        return await yt
      } finally {
        signal?.removeEventListener('abort', relayAbort)
        yandexCtrl.abort()
      }
    }
  }

  return youtube.resolveStream(trackId, fresh, priority, signal)
}

/* ------------------------------ Музыкальная память ------------------------------ */

let memoryStore: memory.MemoryStore | null = null

function getMemory(): memory.MemoryStore {
  if (!memoryStore) {
    const store = new memory.MemoryStore(path.join(app.getPath('userData'), 'memory.db'))
    try {
      // Однократный импорт последних playedAt из краткой истории до начала изменений.
      store.importLegacy(library.historyEntries())
    } catch (e) {
      try {
        store.close()
      } catch {
        /* закрытие после ошибки миграции */
      }
      throw e
    }
    memoryStore = store
  }
  return memoryStore
}

export function memorySummary(period: import('../../shared/types').MemoryPeriod) {
  return getMemory().summary(period)
}

export function memorySearch(query: string) {
  return getMemory().search(query)
}

export function memoryTrack(trackId: string) {
  return getMemory().track(trackId)
}

export function memoryArtist(name: string) {
  return getMemory().artist(name)
}

export function memoryStart(event: import('../../shared/types').MemoryPlayStart) {
  getMemory().start(event)
}

export function memoryProgress(event: import('../../shared/types').MemoryPlayProgress) {
  getMemory().progress(event)
}

export function memoryEnd(event: import('../../shared/types').MemoryPlayEnd) {
  getMemory().end(event)
}

export function closeMemory(): void {
  if (!memoryStore) return
  try {
    memoryStore.close()
  } catch {
    /* уже закрыта */
  }
  memoryStore = null
}

// Только запуск плеера может менять выбранный источник. Загрузки сохраняют исходный ID.
export async function resolvePlayback(id: string, fresh: boolean, meta?: Track, exact = false): Promise<ResolvedStream> {
  const preferred = !exact && meta?.id === id && !fallback.pinnedVideo(id)
    ? songCardStore.preferredFor(meta) : undefined
  const target = preferred ?? meta
  const selected = Boolean(preferred) || exact || id.startsWith('local:')
  const targetId = preferred?.id ?? id
  try {
    const stream = await resolveStream(targetId, fresh, target, 1, undefined, selected)
    songCardStore.markAvailable(targetId)
    return selected && target ? { ...stream, actualTrack: target } : stream
  } catch (error) {
    if (!selected || isProviderError(error, ErrorCodes.ABORTED)) throw error
    songCardStore.markFailed(targetId)
    throw new Error('[song-unavailable] Выбранная запись недоступна')
  }
}

// Недавние результаты поиска остаются в карточке при смене режима и после ошибки запуска.
const cardSearch = new Map<string, Track[]>()

function sourceLabel(track: Track): 'youtube' | 'soundcloud' | 'yandex' | 'local' {
  if (track.provider === 'soundcloud' || track.id.startsWith('sc:')) return 'soundcloud'
  if (track.provider === 'yandex' || track.id.startsWith('ym:')) return 'yandex'
  return 'youtube'
}

async function buildSongCard(track: Track) {
  const identity = songIdentity(track)
  const pref = songCardStore.preferenceFor(identity.songId)
  const preferred = songCardStore.preferredFor(track)
  const known = new Map<string, Track>([[track.id, track]])
  const add = (t?: Track) => {
    if (t?.id && !known.has(t.id) && songIdentity(t).songId === identity.songId) known.set(t.id, t)
  }
  const snap = library.snapshot()
  const liked = new Set(snap.likes.map(t => t.id))
  for (const t of cardSearch.get(identity.songId) ?? []) add(t)
  for (const t of songCardStore.localTracksFor(track)) add(t)
  for (const t of getMemory().songTracks(track)) add(t)
  for (const t of [...snap.likes, ...snap.history]) add(t)
  for (const item of (await offline.list()).items) add(item.track)
  add(pref?.preferredTrack)
  for (const t of pref?.performances ?? []) add(t)
  const mapping = await fallback.mappingFor(track.id)
  if (mapping?.videoId) {
    add({ id: 'yt:' + mapping.videoId, provider: 'youtube', title: mapping.title, artist: mapping.artist,
      durationSec: null, kind: 'song', playable: true })
  }
  const variants = await Promise.all([...known.values()].map(async t => {
    const v = songIdentity(t)
    const attached = t.id.startsWith('local:')
    const local = attached ? songCardStore.isAttachedLocal(t.id) : Boolean(await offline.entryFor(t.id))
    const available = !songCardStore.recentlyFailed(t.id) && (local || (!attached && t.playable !== false))
    return {
      id: t.id,
      track: local ? { ...t, playable: true } : t,
      source: local || attached ? 'local' as const : sourceLabel(t),
      versionKind: v.version.kind,
      versionLabel: versionDisplayLabel(v.version),
      versionId: v.versionId,
      available,
      preferred: preferred?.id === t.id,
      current: t.id === track.id,
      liked: liked.has(t.id),
      note: local && !attached ? 'офлайн-копия · ' + ({ youtube: 'YouTube Music', soundcloud: 'SoundCloud', yandex: 'Яндекс Музыка' })[t.provider] : undefined
    }
  }))
  variants.sort((a, b) => Number(b.preferred) - Number(a.preferred) || Number(b.available) - Number(a.available) || Number(b.current) - Number(a.current) || a.versionLabel.localeCompare(b.versionLabel, 'ru'))
  const shared = pref?.sharedStats !== false
  const { ids, likes, suggestion } = songCardStore.cardSummary(track, variants, liked, shared)
  const agg = getMemory().aggregate(ids)
  return {
    songId: identity.songId,
    title: identity.version.baseTitle || track.title,
    artist: track.artist || 'Неизвестный исполнитель',
    versionKind: identity.version.kind,
    versionLabel: versionDisplayLabel(identity.version),
    sharedStats: shared,
    preferredTrackId: preferred?.id ?? null,
    preferredVersionId: preferred ? songIdentity(preferred).versionId : null,
    stats: {
      plays: agg.plays,
      seconds: agg.seconds,
      secondsKnown: agg.secondsKnown,
      legacyPlays: agg.legacyPlays,
      likes,
      firstPlayedAt: agg.firstPlayedAt,
      lastPlayedAt: agg.lastPlayedAt
    },
    variants,
    suggestion
  }
}

export async function songCard(track: Track) {
  return buildSongCard(track)
}

export async function songCardFind(track: Track) {
  const extra: Track[] = []
  const identity = songIdentity(track)
  if (identity.weak) return buildSongCard(track)
  const query = `${track.artist || ''} ${identity.version.baseTitle || track.title || ''}`.trim()
  const add = (t: Track | null | undefined) => {
    if (t && t.id && sameSong(track, t) && !extra.some((x) => x.id === t.id)) extra.push(t)
  }
  const [yt, sc, ym, fb] = await Promise.allSettled([
    query ? youtube.musicSearchAll(query).then(page => page.tracks) : Promise.resolve([]),
    query ? soundcloudSearch(query, 12) : Promise.resolve([]),
    query && yandexReady() && yandexToken() ? yandex.search(yandexToken() as string, query, 12) : Promise.resolve([]),
    fallback.candidates(track, 8)
  ])
  if (yt.status === 'fulfilled') for (const t of yt.value) add(t)
  if (sc.status === 'fulfilled') for (const t of sc.value) add(t)
  if (ym.status === 'fulfilled') for (const t of ym.value) add(t)
  if (fb.status === 'fulfilled') for (const c of fb.value) {
    add({ id: `yt:${c.videoId}`, provider: 'youtube', title: c.title, artist: c.channel || track.artist, durationSec: c.durationSec ?? null, kind: 'song', playable: true })
  }
  if (extra.length) {
    cardSearch.set(identity.songId, extra)
    if (cardSearch.size > 64) cardSearch.delete(cardSearch.keys().next().value!)
  }
  return buildSongCard(track)
}

export async function songCardAttachLocal(track: Track, filePath: string) {
  filePath = fs.realpathSync(filePath)
  const ext = path.extname(filePath).toLowerCase().replace('.', '')
  if (!['mp3', 'm4a', 'flac', 'wav', 'ogg', 'opus', 'aac'].includes(ext)) throw new Error('Этот формат не поддерживается')
  if (!fs.statSync(filePath).isFile()) throw new Error('Файл не найден')
  if (songIdentity(track).weak) throw new Error('Для привязки нужны название песни и исполнитель')
  const local = songCardStore.attachLocalFile(track, filePath, 'local:' + randomUUID())
  songCardStore.markAvailable(local.id)
  return buildSongCard(track)
}

export async function songCardPreferred(track: Track, preferred: Track | null) {
  songCardStore.chooseFor(track, preferred)
  return buildSongCard(track)
}

export async function songCardShared(track: Track, shared: boolean) {
  const identity = songIdentity(track)
  songCardStore.setSharedStats(identity.songId, shared)
  return buildSongCard(track)
}
