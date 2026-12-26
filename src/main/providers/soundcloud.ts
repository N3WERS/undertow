/**
 * SoundCloud как дополнительный источник.
 *
 * У yt-dlp экстрактор SoundCloud сейчас ломается на защищённом JS-ассете,
 * поэтому ходим в публичный api-v2 сами. Страница SoundCloud отдаёт
 * одноразовый client_id в hydration-блоке; его кэшируем и обновляем при 401.
 *
 * Звук приходит HLS-плейлистом. Рендерер проигрывает его через hls.js,
 * поэтому resolve отдаёт m3u8-ссылку с флагом hls.
 */
import { execFile } from 'node:child_process'
import { app } from 'electron'
import { LruCache, ttlFromExpire } from '../../shared/lru'
import fs from 'node:fs'
import path from 'node:path'
import { log } from '../log'
import { ErrorCodes, ProviderError } from '../errors'
import type { ResolvedStream, Track } from '../../shared/types'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

let clientIdCache: string | null = null
let clientIdAt = 0
let clientLoaded = false
const CLIENT_TTL = 6 * 60 * 60_000
// Запасной публичный client_id: главная SoundCloud периодически закрывается
// от нашего IP, а api-v2 продолжает работать. Если он протухнет, обновим со страницы.
// S15: это публичный id самого SoundCloud (не секрет пользователя), но источник
// и возраст всегда пишем в лог — иначе «тихая» деградация SoundCloud не видна.
const FALLBACK_CLIENT_ID = 'QhVEWrrJKvW4uSU5u5EoI0FTXYUGzy5k'
/**
 * S6: api-v2 не сообщает срок жизни HLS-ссылки в ответе, поэтому берём
 * консервативный TTL и уточняем по параметру `expire=`, если он есть в URL.
 */
const HLS_TTL_MS = 45 * 60_000
const RETRY_ATTEMPTS = 3
const RETRY_BASE_MS = 400

function clientFile(): string {
  return path.join(app.getPath('userData'), 'soundcloud-client.json')
}

function readClientFile(): { id: string; at: number } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(clientFile(), 'utf8')) as { id?: string; at?: number }
    if (typeof raw.id === 'string' && raw.id.length >= 20) {
      return { id: raw.id, at: Number(raw.at) || 0 }
    }
  } catch {
    /* файла ещё нет */
  }
  return null
}

function writeClientFile(id: string, at: number): void {
  // S6/S15: пустой/битый id не пишем никогда — иначе следующий запуск
  // прочитает пустой файл и SoundCloud «сломается» без внятной причины.
  if (!id || id.length < 20) {
    deleteClientFile()
    return
  }
  try {
    fs.writeFileSync(clientFile(), JSON.stringify({ id, at }), 'utf8')
  } catch {
    /* не критично: обновим со страницы в следующий раз */
  }
}

function deleteClientFile(): void {
  try {
    fs.rmSync(clientFile(), { force: true })
  } catch {
    /* файла могло не быть */
  }
}

const streamCache = new LruCache<ResolvedStream>({ max: 300 })

interface ScUser {
  verified?: boolean
  username?: string
  permalink_url?: string
  avatar_url?: string
}

interface ScTranscoding {
  url?: string
  preset?: string
  format?: { protocol?: string; mime_type?: string }
}

interface ScTrack {
  playback_count?: number
  id?: number
  title?: string
  permalink_url?: string
  artwork_url?: string
  duration?: number
  full_duration?: number
  streamable?: boolean
  policy?: string
  user?: ScUser
  publisher_metadata?: { artist?: string; album_title?: string }
  media?: { transcodings?: ScTranscoding[] }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

function backoffMs(attempt: number): number {
  return RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 120)
}

/** Один вызов curl.exe. Транспорт — curl (Schannel), потому что Electron TLS у SoundCloud иногда обрывается. */
function curlOnce(url: string, timeout: number, signal?: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError(ErrorCodes.ABORTED, 'SoundCloud: запрос отменён'))
      return
    }
    const child = execFile(
      'curl.exe',
      [
        '-sS',
        '-L',
        '--compressed',
        '--max-time',
        String(Math.max(5, Math.round(timeout / 1000))),
        '-A',
        UA,
        '-H',
        'Accept: text/html,application/json;q=0.9,*/*;q=0.8',
        '-H',
        'Accept-Language: en-US,en;q=0.9',
        '-w',
        '__SC_STATUS__:%{http_code}',
        url
      ],
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: timeout + 2_000 },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort)
        if (error) {
          reject(
            new ProviderError(
              signal?.aborted ? ErrorCodes.ABORTED : ErrorCodes.NETWORK,
              `SoundCloud: ${(stderr || error.message).trim().slice(0, 120)}`
            )
          )
          return
        }
        const marker = stdout.lastIndexOf('__SC_STATUS__:')
        if (marker < 0) {
          reject(new ProviderError(ErrorCodes.HTML, 'SoundCloud: пустой ответ'))
          return
        }
        const body = stdout.slice(0, marker)
        const status = Number(stdout.slice(marker + '__SC_STATUS__:'.length).trim()) || 0
        resolve({ status, body })
      }
    )
    const onAbort = (): void => {
      try {
        child.kill()
      } catch {
        /* процесс уже завершился */
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * S6: ретраи для 429/5xx/сетевых ошибок с backoff. Раньше повтор был только
 * на 401 (обновление client_id), а любой троттлинг/CDN-сбой сразу валил поиск
 * и звук SoundCloud.
 */
async function requestText(url: string, timeout = 20_000, signal?: AbortSignal): Promise<{ status: number; body: string }> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
    try {
      const res = await curlOnce(url, timeout, signal)
      if (res.status === 429 || res.status >= 500) {
        lastError = new ProviderError(
          res.status === 429 ? ErrorCodes.RATE_LIMIT : ErrorCodes.NETWORK,
          `SoundCloud API ${res.status}`,
          res.status
        )
        if (attempt < RETRY_ATTEMPTS - 1) {
          const wait = backoffMs(attempt)
          log('[soundcloud] повтор', res.status, `attempt=${attempt + 1}`, `wait=${wait}ms`)
          await sleep(wait)
          continue
        }
        throw lastError
      }
      return res
    } catch (e) {
      if (signal?.aborted) throw new ProviderError(ErrorCodes.ABORTED, 'SoundCloud: запрос отменён')
      lastError = e
      if (attempt >= RETRY_ATTEMPTS - 1) throw e
      const wait = backoffMs(attempt)
      log('[soundcloud] повтор после ошибки', e instanceof Error ? e.message.slice(0, 120) : String(e), `wait=${wait}ms`)
      await sleep(wait)
    }
  }
  throw lastError instanceof Error ? lastError : new ProviderError(ErrorCodes.NETWORK, 'SoundCloud недоступен')
}

/** HTML-заглушка вместо JSON — отдельная понятная ошибка (S6/S24). */
function parseJson<T>(body: string, what: string): T {
  const head = body.trimStart().slice(0, 200).toLowerCase()
  if (!body.trim() || head.startsWith('<!doctype') || head.startsWith('<html')) {
    throw new ProviderError(ErrorCodes.HTML, `SoundCloud вернул страницу-заглушку (${what})`)
  }
  try {
    return JSON.parse(body) as T
  } catch {
    throw new ProviderError(ErrorCodes.HTML, `SoundCloud вернул не JSON (${what})`)
  }
}

let clientIdJob: Promise<string> | null = null

async function getClientId(force = false, signal?: AbortSignal): Promise<string> {
  if (!force) {
    const job = clientIdJob
    if (job) return job
  }
  const job = fetchClientId(force, signal).finally(() => {
    if (clientIdJob === job) clientIdJob = null
  })
  clientIdJob = job
  return job
}

async function fetchClientId(force: boolean, signal?: AbortSignal): Promise<string> {
  if (!clientLoaded) {
    const disk = readClientFile()
    if (disk) {
      clientIdCache = disk.id
      clientIdAt = disk.at
      // S15: видно, откуда id и сколько ему лет.
      const ageMin = Math.round((Date.now() - disk.at) / 60_000)
      log('[soundcloud] client_id из файла', `возраст=${ageMin} мин`)
    }
    clientLoaded = true
  }
  // 4.7: пока id свежий, страницу не дёргаем; по истечении CLIENT_TTL
  // перезапрашиваем — раньше clientIdAt писался, но никогда не читался, и
  // протухший id жил в кэше до перезапуска приложения.
  const aged = !clientIdAt || Date.now() - clientIdAt > CLIENT_TTL
  if (!force && clientIdCache && !aged) return clientIdCache
  try {
    const res = await requestText('https://soundcloud.com/', 8_000, signal)
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(ErrorCodes.NETWORK, `SoundCloud: главная страница ${res.status}`, res.status)
    }
    const html = res.body
    const patterns = [
      /"hydratable":"apiClient","data":\{"id":"([A-Za-z0-9]{20,40})"/,
      /"apiClient".{0,120}"id":"([A-Za-z0-9]{20,40})"/,
      /client_id["']?\s*[:=]\s*["']([A-Za-z0-9]{20,40})["']/
    ]
    for (const re of patterns) {
      const id = re.exec(html)?.[1]
      if (id) {
        clientIdCache = id
        clientIdAt = Date.now()
        writeClientFile(id, clientIdAt)
        log('[soundcloud] client_id получен со страницы')
        return id
      }
    }
    throw new ProviderError(ErrorCodes.HTML, 'SoundCloud: страница не отдала client_id')
  } catch (e) {
    if (signal?.aborted) throw e
    if (clientIdCache) return clientIdCache
    // первый запуск без кэша: пробуем известный публичный id
    clientIdCache = FALLBACK_CLIENT_ID
    clientIdAt = Date.now() - CLIENT_TTL + 30 * 60_000
    log('[soundcloud] страница недоступна, использую встроенный fallback client_id', `возраст=${Math.round((Date.now() - clientIdAt) / 60_000)} мин`)
    // S15: fallback не пишем в файл — он и так зашит в бинарник, а «возраст»
    // из файла не должен выглядеть как честно полученный id.
    return clientIdCache
  }
}

async function api<T>(path: string, params: Record<string, string | number> = {}, signal?: AbortSignal): Promise<T> {
  const request = async (force: boolean): Promise<{ status: number; body: string }> => {
    // после 401 просим id заново, предварительно обнулив отметку времени
    const id = await getClientId(force, signal)
    const url = new URL(`https://api-v2.soundcloud.com${path}`)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value))
    url.searchParams.set('client_id', id)
    return requestText(url.toString(), 20_000, signal)
  }
  let res = await request(false)
  if (res.status === 401) {
    // 4.7: id мог протухнуть раньше TTL — принудительно перезапрашиваем.
    clientIdCache = null
    clientIdAt = 0
    deleteClientFile()
    res = await request(true)
  }
  if (res.status < 200 || res.status >= 300) {
    throw new ProviderError(
      res.status === 401 ? ErrorCodes.AUTH : res.status === 403 ? ErrorCodes.FORBIDDEN : ErrorCodes.NETWORK,
      `SoundCloud API ${res.status} (${path})`,
      res.status
    )
  }
  // 4.7: вместо ответа может прийти HTML-страница-заглушка — не роняем процесс.
  return parseJson<T>(res.body, path)
}

function toTrack(t: ScTrack): Track | null {
  const id = t.id
  const title = (t.title ?? '').trim()
  if (!id || !title) return null
  const artist = (t.publisher_metadata?.artist || t.user?.username || 'SoundCloud').trim()
  const durationSec = Math.max(0, Math.round((t.full_duration ?? t.duration ?? 0) / 1000))
  const cover = t.artwork_url
    ? t.artwork_url.replace('-large', '-t500x500')
    : t.user?.avatar_url?.replace('-large', '-t500x500')
  return {
    id: `sc:${id}`,
    plays: t.playback_count,
    verified: t.user?.verified === true,
    provider: 'soundcloud',
    title,
    artist,
    album: typeof t.publisher_metadata?.album_title === 'string' ? t.publisher_metadata.album_title : undefined,
    durationSec,
    coverUrl: cover,
    kind: 'song',
    playable: t.streamable !== false && t.policy !== 'BLOCK'
  }
}

export async function search(query: string, limit = 20, offset = 0, signal?: AbortSignal): Promise<Track[]> {
  const term = query.trim()
  if (!term) return []
  const data = await api<{ collection?: ScTrack[] }>(
    '/search/tracks',
    {
      q: term,
      limit: Math.max(1, Math.min(40, limit)),
      offset: Math.max(0, Math.floor(offset) || 0),
      linked_partitioning: 0
    },
    signal
  )
  return (data.collection ?? []).map(toTrack).filter((t): t is Track => Boolean(t))
}

export async function relatedTracks(trackId: string, signal?: AbortSignal): Promise<Track[]> {
  if (!/^sc:\d+$/.test(trackId)) return []
  const data = await api<{ collection?: ScTrack[] } | ScTrack[]>(
    '/tracks/' + trackId.slice(3) + '/related', { limit: 30 }, signal)
  return (Array.isArray(data) ? data : data.collection ?? []).map(toTrack).filter((t): t is Track => Boolean(t))
}

const resolving = new Map<string, Promise<ResolvedStream>>()

export async function resolve(trackId: string, fresh = false, signal?: AbortSignal): Promise<ResolvedStream> {
  const id = trackId.replace(/^sc:/, '')
  if (!/^\d+$/.test(id)) throw new ProviderError(ErrorCodes.NOT_FOUND, 'Некорректный SoundCloud-трек')
  if (fresh) streamCache.delete(id)
  const cached = streamCache.get(id)
  if (cached) return cached
  const pending = resolving.get(id)
  if (pending) return pending
  const job = resolveInner(id, fresh, signal).finally(() => resolving.delete(id))
  resolving.set(id, job)
  return job
}

async function resolveInner(id: string, fresh: boolean, signal?: AbortSignal): Promise<ResolvedStream> {
  const track = await api<ScTrack>(`/tracks/${id}`, {}, signal)
  const list = (track.media?.transcodings ?? []).filter((t) => Boolean(t.url))
  const usable = list.filter((t) => {
    const protocol = t.format?.protocol
    return protocol === 'hls' || protocol === 'progressive'
  })
  if (!usable.length) throw new ProviderError(ErrorCodes.NOT_FOUND, 'SoundCloud не отдал поток для этого трека')
  const rank = (t: ScTranscoding): number => {
    if (t.preset === 'aac_160k') return 0
    if (t.format?.protocol === 'progressive') return 1
    if (t.preset === 'aac_96k') return 2
    return 3
  }
  const chosen = usable.sort((a, b) => rank(a) - rank(b))[0]
  if (!chosen?.url) throw new ProviderError(ErrorCodes.NOT_FOUND, 'SoundCloud не отдал поток для этого трека')
  const res = await requestText(
    `${chosen.url}?client_id=${encodeURIComponent(await getClientId(false, signal))}`,
    20_000,
    signal
  )
  if (res.status < 200 || res.status >= 300) {
    throw new ProviderError(ErrorCodes.NETWORK, `SoundCloud stream ${res.status}`, res.status)
  }
  const data = parseJson<{ url?: string }>(res.body, 'stream')
  if (!data.url) throw new ProviderError(ErrorCodes.NOT_FOUND, 'SoundCloud вернул пустую ссылку')
  const hls = chosen.format?.protocol === 'hls'
  const bitrateKbps = chosen.preset?.includes('160') ? 160 : chosen.preset?.includes('96') ? 96 : undefined
  // S6: TTL из ссылки, если сервер его указал; иначе консервативный HLS_TTL_MS.
  const ttlMs = Math.max(60_000, Math.min(ttlFromExpire(data.url, HLS_TTL_MS) ?? HLS_TTL_MS, HLS_TTL_MS))
  const rawMime = chosen.format?.mime_type ?? 'audio/mpeg'
  const codecMatch = /codecs?\s*=\s*"?([^";]+)/i.exec(rawMime)
  const stream: ResolvedStream = {
    url: data.url,
    mime: hls ? 'application/vnd.apple.mpegurl' : rawMime.split(';')[0],
    bitrateKbps,
    codec: codecMatch ? codecMatch[1] : undefined,
    hls,
    ttlMs,
    source: 'soundcloud'
  }
  streamCache.set(id, stream, ttlMs)
  return stream
}
