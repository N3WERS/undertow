/**
 * Провайдер Яндекс.Музыки (неофициальный API api.music.yandex.net).
 *
 * Работает только при активной подписке Плюс: без неё сервис отдаёт
 * 30-секундные превью, а такие треки нам не нужны — этим занимается
 * оркестратор в providers/index.ts.
 */
import { createHash, createHmac } from 'node:crypto'
import type { BrowsePage, ResolvedStream, Section, Track } from '../../shared/types'
import { ErrorCodes, ProviderError, isYandexAuthError } from '../errors'
import { log } from '../log'
import { LruCache } from '../../shared/lru'

const API = 'https://api.music.yandex.net'
/** Публичная «соль» клиента — из неё считается подпись прямой ссылки */
const SIGN_SALT = 'XGRlBW9FXlekgbPrRHuSiA'
const CLIENT = 'YandexMusicDesktopAppWindows/5.13.2'

export const YANDEX_PROVIDER_TAG = 'ym'

function headers(token: string): Record<string, string> {
  return {
    Authorization: `OAuth ${token}`,
    'X-Yandex-Music-Client': CLIENT,
    'User-Agent': 'Yandex-Music-API',
    Accept: 'application/json'
  }
}

/* ---------------------------- HTTP-слой (S3) ------------------------------ *
 * S3: раньше каждый запрос был одним `fetch` без повторов и проверки
 * Content-Type, а ошибки печатались обрывками («Яндекс API  на »). Здесь:
 *  - общий дедлайн всей операции (~8–15 с), а не только отдельного fetch;
 *  - повтор ТОЛЬКО для 429/5xx/сетевых ошибок с backoff 300→1200 мс + jitter;
 *  - уважение Retry-After, если сервер его прислал;
 *  - HTML-заглушка — отдельная ошибка HTML (прокси/captive portal), не «не JSON»;
 *  - нормальный текст со статусом и путём, чтобы по нему можно было что-то понять.
 * ------------------------------------------------------------------------- */

/** Потолок на одну HTTP-попытку; каждый fetch получает собственный таймаут. */
const API_TIMEOUT_MS = 15_000
/** Сколько всего попыток (первая + повторы) для retry-able ошибок. */
const MAX_ATTEMPTS = 3
const BACKOFF_BASE_MS = 300
const BACKOFF_MAX_MS = 1200

/** Таймаут + внешний сигнал отмены в одном AbortSignal с ручной очисткой таймера. */
function combineSignal(external: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.max(100, timeoutMs))
  const onAbort = (): void => ctrl.abort()
  if (external?.aborted) ctrl.abort()
  else external?.addEventListener('abort', onAbort, { once: true })
  return {
    signal: ctrl.signal,
    dispose: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

function backoffMs(attempt: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt)
  // jitter, чтобы несколько параллельных запросов не били сервер одновременно
  return base + Math.floor(Math.random() * 150)
}

/** Retry-After бывает в секундах или в виде HTTP-даты. */
function parseRetryAfter(raw: string | null): number | null {
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return null
}

/** 429/5xx — единственные статусы, которые имеет смысл повторять. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500
}

/** Отличаем сетевую ошибку/таймаут от прочих: только их повторяем. */
function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true
  return /fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket/i.test(error.message)
}

function looksLikeHtml(text: string): boolean {
  const head = text.trimStart().slice(0, 200).toLowerCase()
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.includes('<body')
}

/** Тело ошибки сервера: сервер охотно объясняет, что не так. */
async function errorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text()
    if (!text) return ''
    try {
      const body = JSON.parse(text) as { error?: { message?: string }; message?: string }
      const message = body.error?.message ?? body.message
      if (message) return `: ${String(message).slice(0, 200)}`
    } catch {
      /* тело не JSON — показываем хвост как есть (обрезанный) */
    }
    return `: ${text.trim().slice(0, 120)}`
  } catch {
    return ''
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  /** Таймаут одной попытки. */
  timeoutMs?: number
  /** Общий дедлайн операции с повторами. */
  deadlineMs?: number
  signal?: AbortSignal
}

async function request<T = unknown>(path: string, token: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET'
  const timeoutMs = opts.timeoutMs ?? API_TIMEOUT_MS
  const deadlineMs = opts.deadlineMs ?? Math.max(8_000, Math.min(timeoutMs, API_TIMEOUT_MS))
  const deadlineAt = Date.now() + deadlineMs
  let lastError: unknown = null

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) break
    let res: Response
    const combo = combineSignal(opts.signal, Math.min(timeoutMs, remaining))
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: headers(token),
        signal: combo.signal
      })
    } catch (e) {
      combo.dispose()
      if (opts.signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
      if (!isNetworkError(e)) throw e instanceof Error ? e : new Error(String(e))
      lastError = new ProviderError(
        ErrorCodes.NETWORK,
        e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
          ? `Яндекс API не ответил за ${Math.round(timeoutMs / 1000)} с (${path})`
          : `Яндекс API недоступен: ${e instanceof Error ? e.message : String(e)} (${path})`
      )
      if (attempt >= MAX_ATTEMPTS - 1) break
      const wait = Math.min(backoffMs(attempt), Math.max(0, deadlineAt - Date.now()))
      log('[yandex] повтор после сетевой ошибки', path, `attempt=${attempt + 1}`, `wait=${wait}ms`)
      await sleep(wait)
      continue
    }
    combo.dispose()

    if (res.status === 401) {
      throw new ProviderError(ErrorCodes.AUTH, `Яндекс не принял токен (401) на ${path}`, 401)
    }
    if (res.status === 403) {
      throw new ProviderError(ErrorCodes.FORBIDDEN, `Яндекс отказал в доступе (403) на ${path}`, 403)
    }
    if (isRetryableStatus(res.status)) {
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'))
      const retryable =
        new ProviderError(
          res.status === 429 ? ErrorCodes.RATE_LIMIT : ErrorCodes.NETWORK,
          res.status === 429
            ? `Яндекс ограничил запросы (429) на ${path}`
            : `Яндекс API ответил ${res.status} на ${path}`,
          res.status
        )
      lastError = retryable
      if (attempt >= MAX_ATTEMPTS - 1) break
      const wait = Math.max(0, Math.min(retryAfter ?? backoffMs(attempt), deadlineAt - Date.now()))
      log('[yandex] повтор', res.status, path, `attempt=${attempt + 1}`, `wait=${wait}ms`)
      await sleep(wait)
      continue
    }
    if (!res.ok) {
      const detail = await errorDetail(res)
      const code = res.status === 404 || res.status === 410 ? ErrorCodes.NOT_FOUND : ErrorCodes.NETWORK
      throw new ProviderError(code, `Яндекс API ${res.status} на ${path}${detail}`, res.status)
    }

    // S3: HTML-заглушка вместо JSON — отдельная, понятная ошибка.
    const contentType = res.headers.get('content-type') ?? ''
    const text = await res.text()
    if (looksLikeHtml(text) || (contentType && !/json/i.test(contentType))) {
      throw new ProviderError(
        ErrorCodes.HTML,
        `Яндекс вернул страницу вместо JSON (${res.status}, ${contentType || 'без типа'}) на ${path}`,
        res.status
      )
    }
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ProviderError(ErrorCodes.HTML, `Яндекс вернул не JSON (${res.status}) на ${path}`, res.status)
    }
  }

  if (lastError instanceof Error) throw lastError
  throw new ProviderError(ErrorCodes.NETWORK, `Яндекс API не ответил вовремя (${path})`)
}

/** GET-обёртка: сохраняем прежнюю сигнатуру `call(path, token, timeoutMs)`. */
function call<T = unknown>(path: string, token: string, timeoutMs = API_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
  return request<T>(path, token, { timeoutMs, signal })
}

/** POST-обёртка для лайков; тело серверу не нужно — всё в query. */
function post<T = unknown>(path: string, token: string, timeoutMs = API_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
  return request<T>(path, token, { method: 'POST', timeoutMs, signal })
}

/* ------------------------------- аккаунт -------------------------------- */

export interface YandexAccount {
  login: string | null
  uid: number | null
  hasPlus: boolean
  /** сырые флаги — попадают в настройки, чтобы было видно, что именно ответил сервис */
  raw: Record<string, unknown>
}

function findKey(node: unknown, key: string, depth = 0): unknown {
  if (!node || typeof node !== 'object' || depth > 5) return undefined
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findKey(n, key, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const obj = node as Record<string, unknown>
  if (key in obj) return obj[key]
  for (const v of Object.values(obj)) {
    const found = findKey(v, key, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** Проверяет токен и наличие Плюса. */
export async function accountStatus(token: string): Promise<YandexAccount> {
  const data = await call<{ result?: unknown }>('/account/status', token)
  const result = (data.result ?? data) as Record<string, unknown>

  const account = (findKey(result, 'account') ?? {}) as Record<string, unknown>
  const plusNode = (findKey(result, 'plus') ?? {}) as Record<string, unknown>
  const subscription = (findKey(result, 'subscription') ?? {}) as Record<string, unknown>

  const plusFlag = plusNode?.hasPlus === true
  // S16: в лог попадают только флаги, без логина/displayName и сырого JSON.
  // Раньше сюда шёл `console.log(JSON.stringify(result))` в обход редактора
  // секретов в log.ts, и персональные данные могли осесть в логе/скриншотах.
  log('[yandex] account/status', `hasPlus=${plusFlag}`, `uid=${typeof account?.uid === 'number' ? account.uid : 'нет'}`)
  // Плюс может быть активен, даже если hasPlus не пришёл: смотрим на список подписок
  const subs = Array.isArray(subscription?.subscriptions) ? (subscription.subscriptions as { active?: boolean }[]) : []
  const activeSub = subs.some((s) => s?.active === true)
  const hadAny = subscription?.hadAnySubscription === true

  return {
    login: (account?.login as string) ?? (account?.displayName as string) ?? null,
    uid: typeof account?.uid === 'number' ? (account.uid as number) : null,
    hasPlus: plusFlag || activeSub || (hadAny && plusFlag),
    raw: {
      plus: plusNode,
      subscription: {
        hadAnySubscription: hadAny,
        canStartTrial: subscription?.canStartTrial ?? null
      }
    }
  }
}

/* -------------------------------- маппинг -------------------------------- */

interface YmArtist {
  id?: number | string
  name?: string
}
interface YmAlbum {
  id?: number | string
  title?: string
  coverUri?: string
  year?: number
  trackCount?: number
}
interface YmTrack {
  id: number | string
  title?: string
  available?: boolean
  durationMs?: number
  coverUri?: string
  artists?: YmArtist[]
  albums?: YmAlbum[]
  ogImage?: string
}

function coverUrl(node: { coverUri?: string; ogImage?: string } | undefined): string | undefined {
  const uri = node?.coverUri ?? node?.ogImage
  if (!uri) return undefined
  const sized = uri.replace('%%', '600x600')
  return sized.startsWith('http') ? sized : `https://${sized}`
}

function mapTrack(t: YmTrack): Track | null {
  if (!t?.id || !t.title) return null
  const album = t.albums?.[0]
  return {
    id: `${YANDEX_PROVIDER_TAG}:${t.id}`,
    provider: 'yandex',
    title: t.title,
    artist: (t.artists ?? []).map((a) => a.name).filter(Boolean).join(', ') || 'Яндекс.Музыка',
    artistId: t.artists?.[0]?.id ? String(t.artists[0].id) : undefined,
    artists: (t.artists ?? [])
      .filter((a) => a.name)
      .map((a) => ({ id: a.id ? String(a.id) : undefined, name: a.name as string })),
    album: album?.title,
    year: album?.year ? String(album.year) : undefined,
    albumId: album?.id ? String(album.id) : undefined,
    durationSec: t.durationMs ? Math.round(t.durationMs / 1000) : null,
    coverUrl: coverUrl(t) ?? coverUrl(album),
    kind: 'song',
    playable: t.available !== false
  }
}

/* -------------------------------- поиск ---------------------------------- */

export async function search(token: string, query: string, limit = 24, signal?: AbortSignal): Promise<Track[]> {
  const data = await call<{ result?: { tracks?: { results?: YmTrack[] } } }>(
    `/search?text=${encodeURIComponent(query)}&type=all&page=0&nocorrect=false`,
    token,
    API_TIMEOUT_MS,
    signal
  )
  const results = data.result?.tracks?.results ?? []
  return results
    .slice(0, limit)
    .map(mapTrack)
    .filter((t): t is Track => t !== null)
}

/* -------------------------------- лента ---------------------------------- */

const BLOCK_TITLES: Record<string, string> = {
  'new-releases': 'Новинки',
  'new-playlists': 'Новые плейлисты',
  chart: 'Чарт',
  mixes: 'Мои волны',
  personalplaylists: 'Плейлисты',
  albums: 'Альбомы',
  artists: 'Артисты',
  promotions: ''
}

interface LandingEntity {
  id?: number | string
  type?: string
  track?: YmTrack
  data?: { track?: YmTrack }
  title?: string
  year?: number
  releaseDate?: string
  trackCount?: number
  coverUri?: string
  artists?: YmArtist[]
  durationMs?: number
}

function mapEntity(e: LandingEntity, blockType = ''): Track | null {
  const track = e.track ?? e.data?.track
  if (track?.title) return mapTrack(track)
  if (!e.title) return null
  // альбом/артист с настоящим id — по такой карточке можно открыть страницу
  const rawId = e.id !== undefined && e.id !== null ? String(e.id) : ''
  const isArtist = blockType === 'artists' || e.type === 'artist'
  const isAlbum = !isArtist && (blockType === 'albums' || blockType === 'new-releases' || e.type === 'album')
  const cardId = rawId
    ? `${YANDEX_PROVIDER_TAG}-${isArtist ? 'artist' : isAlbum ? 'album' : 'playlist'}:${rawId}`
    : `${YANDEX_PROVIDER_TAG}-card:${e.title}-${e.releaseDate ?? e.year ?? ''}`
  // альбом/плейлист/артист: не играется, но красиво показывается карточкой
  return {
    id: cardId,
    provider: 'yandex',
    title: e.title,
    artist: (e.artists ?? []).map((a) => a.name).filter(Boolean).join(', ') || 'Яндекс.Музыка',
    durationSec: null,
    coverUrl: coverUrl(e),
    kind: isArtist ? 'artist' : isAlbum || e.trackCount || e.releaseDate || e.year ? 'album' : 'playlist',
    playable: false
  }
}

/** Лента: новинки, чарт, волны. Возвращает только те секции, где есть что показать. */
export async function home(token: string): Promise<Section[]> {
  const data = await call<{ result?: { blocks?: { type?: string; entities?: LandingEntity[] }[] } }>(
    '/landing3?blocks=new-releases,chart,new-playlists,mixes&lang=ru',
    token
  )
  const blocks = data.result?.blocks ?? []
  const sections: Section[] = []

  for (const [i, block] of blocks.entries()) {
    const title = BLOCK_TITLES[block.type ?? ''] ?? ''
    if (!title) continue
    const items = (block.entities ?? [])
      .map((e) => mapEntity(e, block.type ?? ''))
      .filter((t): t is Track => t !== null)
    if (!items.length) continue
    const layout: Section['layout'] = items.every((t) => t.playable) ? 'list' : 'grid'
    sections.push({ id: `ym-${block.type ?? i}`, title, layout, items })
  }
  return sections
}

/** Список всех доступных для аккаунта вариантов трека (старый XML-путь). */
export async function downloadInfoList(token: string, trackId: string, signal?: AbortSignal): Promise<DownloadInfo[]> {
  const id = trackId.replace(/^ym:/, '')
  const info = await call<{ result?: DownloadInfo[] | { downloadInfo?: DownloadInfo } }>(
    `/tracks/${id}/download-info`,
    token,
    API_TIMEOUT_MS,
    signal
  )
  const raw = info.result
  return Array.isArray(raw) ? raw : raw?.downloadInfo ? [raw.downloadInfo] : []
}

/* ---------------------------- lossless probe ----------------------------- */

/** Публичный ключ для подписи запроса /get-file-info */
const FILE_INFO_SECRET = 'kzqU4XhfCaY6B6JTHODeq5'

export interface FileInfoResult {
  quality?: string
  codec?: string
  bitrate?: number
  transport?: string
  size?: number
  url?: string
  urls?: string[]
  /** ключ AES-128-CTR для transport: 'encraw' */
  key?: string
}

export interface FileInfoOptions {
  quality?: string
  codecs?: string[]
  transports?: string[]
}

/**
 * Запрос lossless-файла. Подпись считается как hmac_sha256(secret, ts+trackId+quality+codecs+transports),
 * где codecs и transports склеены без запятых — так это устроено на сервере.
 */
export async function fileInfo(
  token: string,
  trackId: string,
  opts: FileInfoOptions = {},
  signal?: AbortSignal
): Promise<FileInfoResult | null> {
  const id = trackId.replace(/^ym:/, '')
  const quality = opts.quality ?? 'lossless'
  const codecs = opts.codecs ?? ['flac', 'aac', 'he-aac', 'mp3']
  const transports = opts.transports ?? ['raw', 'encraw']
  const ts = Math.floor(Date.now() / 1000)
  const base = `${ts}${id}${quality}${codecs.join('')}${transports.join('')}`
  const sign = createHmac('sha256', FILE_INFO_SECRET).update(base).digest('base64').slice(0, -1)
  const qs = new URLSearchParams({
    ts: String(ts),
    trackId: id,
    quality,
    codecs: codecs.join(','),
    transports: transports.join(','),
    sign
  })
  const data = await call<{ result?: { downloadInfo?: FileInfoResult } | FileInfoResult }>(
    `/get-file-info?${qs.toString()}`,
    token,
    20000,
    signal
  )
  const result = data.result as { downloadInfo?: FileInfoResult } | FileInfoResult | undefined
  if (!result) return null
  return 'downloadInfo' in result ? (result.downloadInfo ?? null) : (result as FileInfoResult)
}

/* ------------------------- доступность lossless -------------------------- */

/**
 * Яндекс отдаёт FLAC только тем аккаунтам, у которых он входит в тариф.
 * Отвечает ли он lossless — выясняем автоматически: три трека подряд без FLAC →
 * считаем, что в этом сеансе его нет, и больше не тратим запросы.
 */
let losslessMisses = 0
export type LosslessStatus = 'unknown' | 'available' | 'unavailable'
let losslessStatus: LosslessStatus = 'unknown'
/** FLAC приходит как encraw: нужен decrypt-прокси. Не считаем это «нет FLAC». */
let losslessEncraw = false

export function getLosslessStatus(): LosslessStatus {
  return losslessStatus
}

/**
 * S17: сброс статуса при смене токена/аккаунта. Раньше `unavailable` был
 * «липким» до перезапуска: после смены аккаунта на FLAC-тариф качество больше
 * не поднималось. Вызывается из providers/index при set/clear токена.
 */
export function resetLossless(): void {
  losslessMisses = 0
  losslessStatus = 'unknown'
  losslessEncraw = false
}

async function tryLossless(token: string, trackId: string, signal?: AbortSignal): Promise<ResolvedStream | null> {
  if (losslessStatus === 'unavailable') return null
  try {
    const fi = await fileInfo(token, trackId, { quality: 'lossless', codecs: ['flac'], transports: ['raw', 'encraw'] }, signal)
    if (fi?.codec === 'flac' && fi.url && fi.transport === 'raw') {
      losslessStatus = 'available'
      return { url: fi.url, mime: 'audio/flac', bitrateKbps: fi.bitrate, codec: 'flac', ttlMs: CACHE_TTL }
    }
    if (fi?.codec === 'flac' && fi.transport === 'encraw') {
      // FLAC есть, но зашифрован: понадобится локальный расшифровывающий прокси.
      // S17: это НЕ промах — раньше encraw увеличивал losslessMisses и после
      // трёх треков навсегда выключал lossless до перезапуска.
      if (!losslessEncraw) {
        losslessEncraw = true
        log('[yandex] lossless приходит как encraw — нужен decrypt-прокси, пока играем mp3')
      }
      return null
    }
    losslessMisses += 1
    if (losslessMisses >= 3) losslessStatus = 'unavailable'
    return null
  } catch (error) {
    if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
    // 4.6: сеть/таймаут — это НЕ «у аккаунта нет lossless». Раньше после трёх
    // сетевых ошибок статус навсегда становился unavailable и приложение
    // больше не пробовало FLAC до перезапуска.
    log('[yandex] lossless: сетевая ошибка, статус не меняю', trackId, describeError(error))
    return null
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/* ------------------------------ поток ------------------------------------ */

export interface DownloadInfo {
  codec?: string
  bitrateInKbps?: number
  downloadInfoUrl?: string
  direct?: boolean
  preview?: boolean
}

function xmlField(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return m?.[1] ?? ''
}

const streamCache = new LruCache<ResolvedStream>({ max: 400 })
const CACHE_TTL = 50_000
/** url → в полёте, чтобы два плеера не подписывали один трек дважды. */
const resolving = new Map<string, Promise<ResolvedStream>>()

/** Протухшая подпись download-info: лечится повторным запросом списка (4.6). */
class StaleLinkError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`download-info ${status}`)
    this.name = 'StaleLinkError'
    this.status = status
  }
}

function isStaleStatus(code: number): boolean {
  return code === 403 || code === 410 || code === 404
}

/** XML download-info с таймаутом: без него зависший CDN вешал resolve навсегда. */
async function downloadInfoXml(url: string, signal?: AbortSignal): Promise<string> {
  const combo = combineSignal(signal, 15_000)
  try {
    const res = await fetch(url, { signal: combo.signal })
    if (isStaleStatus(res.status)) throw new StaleLinkError(res.status)
    if (!res.ok) throw new ProviderError(ErrorCodes.NETWORK, `download-info ${res.status}`, res.status)
    return await res.text()
  } catch (e) {
    if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
    if (isNetworkError(e)) {
      throw new ProviderError(ErrorCodes.NETWORK, `CDN Яндекса не ответил: ${e instanceof Error ? e.message : String(e)}`)
    }
    throw e
  } finally {
    combo.dispose()
  }
}

interface SignedInfo {
  host: string
  path: string
  ts: string
  s: string
  codec?: string
  bitrateKbps?: number
}

/**
 * Выбирает лучший вариант и подписывает его. На 403/410 один раз заново
 * запрашивает download-info: подпись к нему живёт около минуты, и если она
 * успела протухнуть между запросами, второй заход получит свежую ссылку, а не
 * ошибку для пользователя (4.6).
 */
async function signedDownloadInfo(token: string, trackId: string, signal?: AbortSignal): Promise<SignedInfo> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
    const list = await downloadInfoList(token, trackId, signal)
    const usable = list.filter((d) => !d.preview && d.downloadInfoUrl)
    if (!usable.length) {
      throw new ProviderError(ErrorCodes.YANDEX_PREVIEW, 'Яндекс отдал только превью — похоже, Плюс не активен')
    }
    const best = usable.sort((a, b) => (b.bitrateInKbps ?? 0) - (a.bitrateInKbps ?? 0))[0]
    const url = best.downloadInfoUrl as string
    try {
      let xml = await downloadInfoXml(url, signal)
      let host = xmlField(xml, 'host')
      let path = xmlField(xml, 'path')
      let ts = xmlField(xml, 'ts')
      let s = xmlField(xml, 's')
      if (!host || !path || !ts || !s) {
        // Раз-два XML приходит неполным — один честный пере-запрос.
        xml = await downloadInfoXml(url, signal)
        host = xmlField(xml, 'host')
        path = xmlField(xml, 'path')
        ts = xmlField(xml, 'ts')
        s = xmlField(xml, 's')
      }
      if (!host || !path || !ts || !s) throw new ProviderError(ErrorCodes.PARSER, 'Не разобрал download-info от Яндекса')
      return { host, path, ts, s, codec: best.codec, bitrateKbps: best.bitrateInKbps }
    } catch (error) {
      lastError = error
      if (!(error instanceof StaleLinkError)) throw error
      log('[yandex] download-info протух, пере-запрашиваю список', trackId, error.status)
    }
  }
  throw lastError instanceof Error ? lastError : new ProviderError(ErrorCodes.NETWORK, 'Не удалось подписать download-info от Яндекса')
}

async function resolveStreamInner(token: string, trackId: string, signal?: AbortSignal): Promise<ResolvedStream> {
  const lossless = await tryLossless(token, trackId, signal)
  if (lossless) {
    streamCache.set(trackId, lossless, CACHE_TTL)
    return lossless
  }

  const info = await signedDownloadInfo(token, trackId, signal)
  const sign = createHash('md5').update(SIGN_SALT + info.path.slice(1) + info.s).digest('hex')
  const stream: ResolvedStream = {
    url: `https://${info.host}/get-mp3/${sign}/${info.ts}${info.path}`,
    mime: info.codec === 'flac' ? 'audio/flac' : 'audio/mpeg',
    bitrateKbps: info.bitrateKbps,
    codec: info.codec,
    ttlMs: CACHE_TTL
  }
  streamCache.set(trackId, stream, CACHE_TTL)
  return stream
}

/**
 * S4: необязательный `signal` позволяет отменить резолв при смене трека.
 * Публичная сигнатура совместима: новые параметры необязательные.
 */
export async function resolveStream(token: string, trackId: string, signal?: AbortSignal): Promise<ResolvedStream> {
  if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'Запрос к Яндексу отменён')
  const cached = streamCache.get(trackId)
  if (cached) return cached
  const pending = resolving.get(trackId)
  if (pending) return pending
  const job = resolveStreamInner(token, trackId, signal).finally(() => resolving.delete(trackId))
  resolving.set(trackId, job)
  return job
}

/**
 * Прямая ссылка считается из XML download-info:
 *   sign = md5(SALT + path[1:] + s), url = https://host/get-mp3/sign/ts+path
 * Живёт около минуты, поэтому кэш короткий и есть повтор при 403.
 */

export function dropStreamCache(trackId?: string): void {
  if (trackId) streamCache.delete(trackId)
  else streamCache.clear()
}

/* --------------------------------- лайки --------------------------------- */

/**
 * Список лайкнутых треков аккаунта.
 *
 * Важно: путь должен содержать именно реальный uid из /account/status —
 * с любым другим сервер отвечает 403 ownerOtherwiseUserBindingError.
 * Возвращаются только пары { id, timestamp }, сами треки надо дотягивать.
 */
export async function likedTracks(token: string, uid: number): Promise<{ id: string; likedAt: number }[]> {
  const data = await call<{ result?: { library?: { tracks?: { id: string | number; timestamp?: string }[] } } }>(
    `/users/${uid}/likes/tracks`,
    token,
    30000
  )
  const list = data.result?.library?.tracks ?? []
  return list
    .map((t) => ({ id: String(t.id), likedAt: t.timestamp ? Date.parse(t.timestamp) : 0 }))
    .filter((t) => Boolean(t.id))
}

/** Дотягивает метаданные треков пачкой (до ~200 id за запрос). */
export async function tracksByIds(token: string, ids: string[]): Promise<{ id: string; track: Track }[]> {
  if (!ids.length) return []
  const data = await call<{ result?: YmTrack[] }>(
    `/tracks?track-ids=${ids.join(',')}&with-positions=false`,
    token,
    20000
  )
  const arr = Array.isArray(data.result) ? data.result : []
  const out: { id: string; track: Track }[] = []
  for (const raw of arr) {
    const track = mapTrack(raw)
    if (track) out.push({ id: String(raw.id), track })
  }
  return out
}

export interface TrackMeta {
  id: string
  artistId?: string
  artistName?: string
  albumId?: string
  albumTitle?: string
  year?: number
  /** все исполнители — для ссылок в старых записях библиотеки */
  artists?: { id?: string; name: string }[]
  coverUrl?: string
}

/** Метаданные пачкой: из них строятся персональные подборки (артисты, альбомы). */
export async function tracksMeta(token: string, ids: string[]): Promise<TrackMeta[]> {
  if (!ids.length) return []
  const data = await call<{ result?: YmTrack[] }>(
    `/tracks?track-ids=${ids.join(',')}&with-positions=false`,
    token,
    20000
  )
  const arr = Array.isArray(data.result) ? data.result : []
  return arr.map((raw) => {
    const artist = raw.artists?.[0]
    const album = raw.albums?.[0]
    return {
      id: String(raw.id),
      artists: (raw.artists ?? [])
        .filter((a) => a.name)
        .map((a) => ({ id: a.id ? String(a.id) : undefined, name: a.name as string })),
      coverUrl: coverUrl(raw) ?? coverUrl(album),
      artistId: artist?.id ? String(artist.id) : undefined,
      artistName: artist?.name,
      albumId: album?.id ? String(album.id) : undefined,
      albumTitle: album?.title,
      year: album?.year
    }
  })
}

/* --------------------- артисты и альбомы (для подборок) ------------------- */

/**
 * S12: короткий кэш треков/похожих артистов. Старт радио (`radio.ts`) и
 * страница артиста (`artistPage`) запрашивают одни и те же данные с разными
 * лимитами; без кэша это два одинаковых сетевых запроса подряд.
 */
const ARTIST_CACHE_TTL = 60_000
const artistTracksCache = new LruCache<Track[]>({ max: 80, ttlMs: ARTIST_CACHE_TTL })
const similarArtistsCache = new LruCache<{ id: string; name: string }[]>({ max: 80, ttlMs: ARTIST_CACHE_TTL })

/** Треки исполнителя. `/artists/{id}/tracks` отдаёт популярные сверху. */
export async function artistTracks(
  token: string,
  artistId: string,
  limit = 50,
  page = 0
): Promise<Track[]> {
  const key = `${artistId}|${page}`
  const cached = artistTracksCache.get(key)
  if (cached && cached.length >= limit) return cached.slice(0, limit)
  const data = await call<{ result?: { tracks?: YmTrack[] } }>(
    `/artists/${artistId}/tracks?page=${page}&page-size=${limit}`,
    token,
    20000
  )
  const tracks = (data.result?.tracks ?? [])
    .map(mapTrack)
    .filter((t): t is Track => t !== null)
  artistTracksCache.set(key, tracks)
  return tracks.slice(0, limit)
}

/** Все треки альбома (сборники разбиты на volumes). */
export async function albumTracks(token: string, albumId: string): Promise<Track[]> {
  const data = await call<{ result?: { volumes?: YmTrack[][]; tracks?: YmTrack[] } }>(
    `/albums/${albumId}/with-tracks`,
    token,
    20000
  )
  const raw = data.result?.volumes?.length
    ? data.result.volumes.flat()
    : (data.result?.tracks ?? [])
  return raw.map(mapTrack).filter((t): t is Track => t !== null)
}

/** Альбомы исполнителя, новые сверху. */
export async function artistAlbums(
  token: string,
  artistId: string,
  limit = 8
): Promise<{ id: string; title: string; year?: string; artist: string; coverUrl?: string }[]> {
  const data = await call<{ result?: { albums?: (YmAlbum & { artists?: YmArtist[]; coverUri?: string })[] } }>(
    `/artists/${artistId}/direct-albums?page=0&page-size=${limit}`,
    token,
    20000
  )
  const albums = data.result?.albums ?? []
  return albums
    .filter((a) => a.id && a.title)
    .map((a) => ({
      id: String(a.id),
      title: a.title as string,
      year: a.year ? String(a.year) : undefined,
      artist: (a.artists ?? []).map((x) => x.name).filter(Boolean).join(', '),
      coverUrl: coverUrl(a)
    }))
}

/**
 * Жанровые слаги артиста (`foreignrap`, `rusrap`, `rock`…). Используются
 * только как подсказка для «Течения по жанрам» — показываем всё равно
 * нормальные названия из genres.ts.
 */
export async function artistGenres(token: string, artistId: string): Promise<string[]> {
  const data = await call<{ result?: { artist?: { genres?: unknown } } }>(
    `/artists/${artistId}`,
    token,
    10000
  )
  const genres = data?.result?.artist?.genres
  return Array.isArray(genres) ? genres.filter((g): g is string => typeof g === 'string') : []
}

/* -------------------------------- плейлисты ------------------------------- */

export interface YmPlaylistInfo {
  kind: number
  title: string
  trackCount: number
  ownerUid?: number
}

/**
 * Похожие треки: `/tracks/{id}/similar` — до 30 штук, уже отобранных Яндексом.
 * Для треков вне Яндекса не используется.
 */
export async function similarTracks(token: string, trackId: string, limit = 30): Promise<Track[]> {
  if (!/^\d+$/.test(trackId)) return []
  const data = await call<{ result?: { similarTracks?: YmTrack[] } }>(
    `/tracks/${trackId}/similar`,
    token,
    20000
  )
  return (data.result?.similarTracks ?? [])
    .map(mapTrack)
    .filter((t): t is Track => t !== null && t.playable)
    .slice(0, limit)
}

/** Свои плейлисты пользователя (`/users/{uid}/playlists/list`). */
export async function userPlaylists(token: string, uid: number): Promise<YmPlaylistInfo[]> {
  const data = await call<{ result?: unknown[] }>(`/users/${uid}/playlists/list`, token, 15000)
  const list = Array.isArray(data.result) ? data.result : []
  return list
    .map((raw) => raw as { kind?: unknown; title?: unknown; trackCount?: unknown; owner?: { uid?: unknown } })
    .filter((p) => typeof p.kind === 'number' && typeof p.title === 'string')
    .map((p) => ({
      kind: p.kind as number,
      title: String(p.title),
      trackCount: typeof p.trackCount === 'number' ? p.trackCount : 0,
      ownerUid: typeof p.owner?.uid === 'number' ? (p.owner.uid as number) : uid
    }))
}

/** Треки плейлиста: `rich-tracks=true` отдаёт сразу с артистами и обложками. */
export async function playlistTracks(token: string, uid: number, kind: number): Promise<Track[]> {
  const data = await call<{ result?: { tracks?: (YmTrack & { track?: YmTrack })[] } }>(
    `/users/${uid}/playlists/${kind}?rich-tracks=true`,
    token,
    20000
  )
  // rich-tracks кладёт трек внутрь обёртки {id, timestamp, track: {...}}
  return (data.result?.tracks ?? [])
    .map((row) => mapTrack(row.track ?? row))
    .filter((t): t is Track => t !== null)
}

/* ------------------------- страницы артиста/альбома ----------------------- */

interface YmArtistInfo {
  id?: number | string
  name?: string
  cover?: { uri?: string }
  counts?: { tracks?: number; directAlbums?: number }
}

export async function artistPage(token: string, artistId: string): Promise<BrowsePage> {
  // S5: 401/403 не глотаем — провайдерный слой должен погасить токен, а не
  // показать пустую страницу «Артист» с молчаливой деградацией.
  const keep = <T>(p: Promise<T>, fallback: T): Promise<T> =>
    p.catch((e: unknown) => {
      if (isYandexAuthError(e)) throw e
      return fallback
    })
  const [info, tracks, albums, related] = await Promise.all([
    call<{ result?: { artist?: YmArtistInfo } }>(`/artists/${artistId}`, token, 15000).catch(() => null),
    keep(artistTracks(token, artistId, 60), [] as Track[]),
    keep(artistAlbums(token, artistId, 12), []),
    keep(similarArtists(token, artistId, 12), [])
  ])
  const artist = info?.result?.artist
  const name = artist?.name ?? tracks[0]?.artist ?? 'Артист'
  const cover = coverUrl(artist?.cover ? { coverUri: artist.cover.uri } : undefined) ?? tracks[0]?.coverUrl
  const albumsCount = artist?.counts?.directAlbums ?? albums.length
  return {
    kind: 'artist',
    id: artistId,
    title: name,
    subtitle: `${albumsCount} ${plural(albumsCount, 'альбом', 'альбома', 'альбомов')} · ${tracks.length} ${plural(
      tracks.length,
      'трек',
      'трека',
      'треков'
    )}`,
    coverUrl: cover,
    tracks,
    albums,
    related: related.map((a) => ({ id: String(a.id), name: a.name }))
  }
}

export async function albumPage(token: string, albumId: string): Promise<BrowsePage> {
  const data = await call<{
    result?: YmAlbum & { volumes?: YmTrack[][]; tracks?: YmTrack[]; artists?: YmArtist[] }
  }>(`/albums/${albumId}/with-tracks`, token, 20000)
  const r = data.result
  const raw = r?.volumes?.length ? r.volumes.flat() : (r?.tracks ?? [])
  const tracks = raw.map(mapTrack).filter((t): t is Track => t !== null)
  const artist = (r?.artists ?? []).map((a) => a.name).filter(Boolean).join(', ')
  const parts = [artist, r?.year ? String(r.year) : '', `${tracks.length} ${plural(tracks.length, 'трек', 'трека', 'треков')}`]
  return {
    kind: 'album',
    id: albumId,
    title: r?.title ?? 'Альбом',
    subtitle: parts.filter(Boolean).join(' · '),
    coverUrl: coverUrl(r) ?? tracks[0]?.coverUrl,
    tracks
  }
}

/** Похожие исполнители — основа «радио артиста». */
export async function similarArtists(
  token: string,
  artistId: string,
  limit = 12
): Promise<{ id: string; name: string }[]> {
  const key = artistId
  const cached = similarArtistsCache.get(key)
  if (cached && cached.length >= limit) return cached.slice(0, limit)
  const data = await call<{
    result?: { similarArtists?: { id?: number | string; name?: string }[] }
  }>(`/artists/${artistId}/similar?limit=${limit}`, token, 20000)
  const list = (data.result?.similarArtists ?? [])
    .filter((a) => a.id && a.name)
    .map((a) => ({ id: String(a.id), name: a.name as string }))
  similarArtistsCache.set(key, list)
  return list.slice(0, limit)
}

/** Русское склонение по числу: 1 трек, 2 трека, 5 треков. */
export function plural(n: number, one: string, few: string, many: string): string {
  const mod100 = n % 100
  const mod10 = n % 10
  if (mod100 >= 11 && mod100 <= 14) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

/** Ставит или снимает лайк на стороне Яндекса. */
export async function setLike(token: string, uid: number, trackId: string, liked: boolean): Promise<void> {
  const action = liked ? 'add-multiple' : 'remove'
  await post(`/users/${uid}/likes/tracks/${action}?trackIds=${encodeURIComponent(trackId)}`, token)
}
