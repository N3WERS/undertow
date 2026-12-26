/**
 * Локальный аудио-прокси.
 *
 * Зачем: ни googlevideo.com, ни Яндекс не отдают Access-Control-Allow-Origin,
 * а Web Audio (MediaElementAudioSourceNode) требует CORS, иначе в граф приходит
 * тишина. Поэтому аудио идёт через 127.0.0.1, где мы сами ставим CORS-заголовки,
 * пробрасываем Range (перемотка) и отдаём корректный Content-Type.
 *
 * Бонус: здесь же позже появится расшифровка lossless (transport: encraw).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { log } from './log'
import { LruCache } from '../shared/lru'

/**
 * 4.5: ре-резолв по 403.
 *
 * googlevideo подписывает ссылку под конкретный набор параметров и IP; спустя
 * время (или после смены сети) она начинает отвечать 403/410. Хуже того,
 * протухшая ссылка кэшируется, и повторный resolve отдаёт её же, поэтому
 * ретрай в UI упирался в ту же стену.
 *
 * Здесь main сам замечает «ссылка протухла»: удаляет её из кэша, один раз
 * пере-резолвит трек той же свежей ссылкой (никогда не повторяет мёртвую) и
 * заодно чистит кэш при возврате 403 при probe-запросе. UI-ретрай тогда
 * получает живой URL с первой попытки.
 */
const STALE_CODES = new Set([403, 410, 404])
const replacements = new LruCache<string>({ max: 500, ttlMs: 2 * 60_000 })
const pendingReresolve = new Map<string, Promise<ResolvedStream | null>>()
/** Не долбим один и тот же трек бесконечно, если у источника протухли все ссылки. */
const reResolveBudget = new LruCache<number>({ max: 500, ttlMs: 2 * 60_000 })

type ResolvedStream = import('../shared/types').ResolvedStream
type Track = import('../shared/types').Track

let holder: StaleStreamHooks | null = null

/** Подключается из ipc.ts: у прокси не должно быть циклического импорта провайдеров. */
export interface StaleStreamHooks {
  /** Чистый ре-резолв из живых источников (мимо кэша протухшей ссылки). */
  reResolve: (trackId: string, meta?: Track, exact?: boolean) => Promise<ResolvedStream>
}

export function setStaleStreamHooks(hooks: StaleStreamHooks | null): void {
  holder = hooks
}

/** Запоминаем, какая ссылка какому треку принадлежит, чтобы найти его заново. */
const ownerOf = new LruCache<{ track: Track; stream: ResolvedStream }>({ max: 500 })
/** Уже отданные «мёртвые» URL: по ним больше не ходим, ждём пере-резолва. */
const deadUrls = new LruCache<true>({ max: 500, ttlMs: 10 * 60_000 })

/** Запоминает трек за прямой ссылкой на его поток (вызывается при resolve). */
export function rememberStreamOwner(track: Track, stream: ResolvedStream): void {
  if (stream.source === 'local' || !/^https?:/i.test(stream.url)) return
  if (stream.url.startsWith('http://127.0.0.1:')) return
  ownerOf.set(keyOf(stream.url), { track, stream })
}

/**
 * Один автоматический пере-резолв протухшей ссылки (4.5).
 * Возвращает свежий прямой URL или null, если пере-резолв не удался/не положен.
 */
export async function reResolveStale(url: string): Promise<string | null> {
  url = keyOf(url)
  const cached = replacements.get(url)
  if (cached && !deadUrls.peek(cached)) return cached
  const own = ownerOf.get(url)
  if (!own || !holder) return null
  const track = own.track
  const pending = pendingReresolve.get(track.id)
  if (pending) {
    const st = await pending
    if (!st || st.url === url) return null
    replacements.set(url, st.url)
    return st.url
  }
  if ((reResolveBudget.get(track.id) ?? 0) > 0) return null
  reResolveBudget.set(track.id, 1)
  const job = holder
    .reResolve(track.id, track, Boolean(own.stream.actualTrack))
    .then((st) => {
      const fresh = keyOf(st.url)
      if (deadUrls.peek(fresh)) return null
      ownerOf.set(fresh, { track, stream: { ...st, actualTrack: own.stream.actualTrack } })
      return { ...st, url: fresh }
    })
    .catch((e) => {
      log('reresolve err', track.id, e instanceof Error ? e.message.slice(0, 120) : String(e))
      return null
    })
    .finally(() => pendingReresolve.delete(track.id))
  pendingReresolve.set(track.id, job)
  const st = await job
  if (!st) return null
  // Старую ссылку больше не отдаём: иначе следующий resolve из UI-ретрая
  // снова возьмёт её из кэша.
  if (st.url === url) return null
  replacements.set(url, st.url)
  return st.url
}

function isStaleStatus(code: number): boolean {
  return STALE_CODES.has(code)
}

/**
 * Записывает в кэш «эта ссылка мёртвая» — по ней больше не ходим.
 *
 * A-10: ownerOf здесь НЕ удаляем. reResolveStale ищет трек по ownerOf.get(url),
 * поэтому удаление делало превентивный re-resolve невозможным: любая ссылка,
 * помеченная markDead, уже не находила свой трек, и быстрый путь «ссылка
 * мёртвая → сразу свежий URL» не срабатывал. Запись вытеснится LRU/пере-резолвом.
 */
function markDead(url: string): void {
  deadUrls.set(url, true)
}

const ALLOWED_HOSTS = [
  '.googlevideo.com',
  'googlevideo.com',
  '.yandex.net',
  'yandex.net',
  '.yandex.ru',
  'yandex.ru',
  '.soundcloud.cloud',
  '.sndcdn.com'
]

/**
 * MIME, которые прокси имеет право отдать браузеру.
 *
 * Раньше `ct` из query подставлялся как есть: подсунув `text/html`, можно было
 * заставить Chromium интерпретировать звуковой поток как документ с активным
 * содержимым — это прямой путь к XSS из чужого ответа.
 */
const ALLOWED_MIME = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/flac',
  'audio/wav',
  'audio/x-flac',
  'audio/x-m4a',
  'audio/x-wav',
  'video/mp4',
  'video/webm',
  'application/octet-stream'
])

const FALLBACK_MIME = 'application/octet-stream'

function sanitizeMime(value: string | null): string | null {
  if (!value) return null
  const base = value.split(';')[0]!.trim().toLowerCase()
  return ALLOWED_MIME.has(base) ? base : null
}

/** первые 1 МиБ быстрой ссылки; дальше подставляем полный yt-dlp-URL */
const FAST_CHUNK = 1024 * 1024

/**
 * Опознавательные признаки формата в googlevideo-ссылке.
 *
 * A-03: первые 1 МиБ идут с быстрой IOS-ссылки, остальное — с независимо
 * добытой yt-dlp-ссылки. Если это разные itag/размеры файла, на границе 1 МиБ
 * получается склейка двух разных потоков. Сверяем то, что видно прямо в URL.
 */
interface FastStreamIdentity {
  itag: number | null
  clen: number | null
}

interface FallbackEntry {
  promise: Promise<string>
  expires: number
  /** признаки быстрой ссылки — по ним проверяем, что полная ссылка про тот же файл */
  fast: FastStreamIdentity
}

const fallbacks = new Map<string, FallbackEntry>()

function identityOfUrl(url: URL): FastStreamIdentity {
  const itag = Number(url.searchParams.get('itag'))
  const clen = Number(url.searchParams.get('clen'))
  return {
    itag: Number.isFinite(itag) && itag > 0 ? itag : null,
    clen: Number.isFinite(clen) && clen > 0 ? clen : null
  }
}

/** Разбирает itag/clen из ссылки на поток (нет параметров — null'ы). */
export function parseStreamIdentity(url: string): FastStreamIdentity {
  try {
    return identityOfUrl(new URL(url))
  } catch {
    return { itag: null, clen: null }
  }
}

/**
 * Причина не склеивать fast-поток с полным или null, если признаки совместимы.
 * Если хотя бы одна сторона не сообщила itag/clen, склейка разрешается — это не
 * хуже прежнего поведения (там проверок не было вовсе).
 */
export function streamMismatchReason(fast: FastStreamIdentity, full: FastStreamIdentity): string | null {
  if (fast.itag !== null && full.itag !== null && fast.itag !== full.itag) {
    return `itag ${fast.itag}≠${full.itag}`
  }
  if (fast.clen !== null && full.clen !== null && fast.clen !== full.clen) {
    return `clen ${fast.clen}≠${full.clen}`
  }
  return null
}

/** Полный размер файла из ответа апстрима (Content-Range/Content-Length). */
function responseTotalBytes(up: IncomingMessage): number | null {
  const range = up.headers['content-range']
  if (typeof range === 'string') {
    const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(range.trim())
    if (m) {
      const total = Number(m[1])
      return Number.isFinite(total) && total > 0 ? total : null
    }
  }
  if ((up.statusCode ?? 0) === 200) {
    const length = up.headers['content-length']
    if (typeof length === 'string') {
      const total = Number(length)
      return Number.isFinite(total) && total > 0 ? total : null
    }
  }
  return null
}

let server: Server | null = null
let secret = ''
let port = 0
/** папка, из которой разрешено отдавать локальные файлы (сохранённые треки) */
let localRoot = ''
// Диалог выбора в main выдаёт доступ ровно к одному файлу вне каталога offline.
// В URL нет пути. Подмена параметра не расширяет доступ к файловой системе.
const selectedFiles = new LruCache<string>({ max: 256 })

/**
 * Канонический путь для выданных файлов.
 *
 * Нативный realpath, потому что JS-версия (`fs.realpathSync`) не разворачивает
 * короткие 8.3-имена Windows (RUNNER~1), а `fs.promises.realpath` — разворачивает.
 * Раньше ссылка выдавалась через один, а проверялась через другой, и на машинах
 * с такими путями локальный трек получал 403.
 */
function canonicalPath(file: string): string {
  return fs.realpathSync.native(file)
}

/** Windows сравнивает пути без учёта регистра, поэтому и мы так же. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function proxifySelected(file: string, mime: string): string {
  if (!port) throw new Error('Локальный плеер ещё не готов')
  const key = randomBytes(24).toString('hex')
  selectedFiles.set(key, canonicalPath(file))
  return 'http://127.0.0.1:' + port + '/f?s=' + secret + '&selected=' + key + '&ct=' + encodeURIComponent(mime)
}

/**
 * Диагностика выданного ключа `selected`: что лежит в кэше выбранных файлов,
 * существует ли путь и что даёт повторный `realpath`. Нужна в сообщениях об
 * ошибке, когда прокси по неизвестной причине отвечает 403.
 */
export async function inspectSelection(key: string): Promise<{
  allowed: string | null
  realpath: string | null
  exists: boolean
  secretLen: number
}> {
  const allowed = selectedFiles.get(key) ?? null
  if (!allowed) return { allowed: null, realpath: null, exists: false, secretLen: secret.length }
  let realpath: string | null = null
  try {
    realpath = canonicalPath(allowed)
  } catch {
    realpath = null
  }
  return { allowed, realpath, exists: fs.existsSync(allowed), secretLen: secret.length }
}

function hostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return ALLOWED_HOSTS.some((suffix) => (suffix.startsWith('.') ? h.endsWith(suffix) : h === suffix))
}

/** Сравнение секрета без короткого замыкания — чтобы не утекала длина префикса. */
function secretMatches(value: string | null): boolean {
  if (!value || !secret) return false
  const a = Buffer.from(value)
  const b = Buffer.from(secret)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function setCors(res: ServerResponse, origin: string | undefined): void {
  // `*` ослаблял границу: любой сайт в браузере мог дёрнуть локальный прокси
  // и прочитать ответ. Приложение живёт на `file://` (Origin: null) или на
  // dev-сервере, поэтому отражаем только эти два случая.
  const allow = originToken(origin)
  if (allow) res.setHeader('Access-Control-Allow-Origin', allow)
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'range, content-type')
  res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges, content-type')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  // Отдаваемый поток не должен ничего исполнять и не должен видеть нас как referrer.
  res.setHeader('Content-Security-Policy', "default-src 'none'; media-src 'none'")
  res.setHeader('Referrer-Policy', 'no-referrer')
}

const devOrigin = process.env['ELECTRON_RENDERER_URL']
  ? (() => {
      try {
        return new URL(process.env['ELECTRON_RENDERER_URL'] as string).origin
      } catch {
        return null
      }
    })()
  : null

/**
 * `null` для `file://` (Chromium присылает `Origin: null`) и origin dev-сервера.
 * Всё остальное (обычные сайты) получает пустой CORS — браузер не отдаст им ответ.
 */
function originToken(origin: string | undefined): string | null {
  if (!origin) return null
  if (origin === 'null') return 'null'
  if (devOrigin && origin === devOrigin) return origin
  return null
}

function isTrustedOrigin(origin: string | undefined): boolean {
  // Запросы без Origin (медиаэлемент, curl) не считаем чужими: секрет всё равно
  // проверяется отдельно, а `Origin` у медиа-тега Chromium не выставляет.
  if (!origin) return true
  return originToken(origin) !== null
}

/**
 * Разбирает один Range для локального файла.
 * Возвращает null для невалидного/неудовлетворимого диапазона (→ 416).
 */
export function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  if (!Number.isFinite(size) || size <= 0) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (!m[1] && !m[2])) return null
  let start: number
  let end: number
  if (!m[1]) {
    // suffix-range `bytes=-N`: последние N байт файла
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start < 0 || start > end || start >= size) return null
  return { start, end }
}

async function serveLocal(req: IncomingMessage, res: ServerResponse, parsed: URL): Promise<void> {
  if (!secretMatches(parsed.searchParams.get('s'))) {
    res.writeHead(403).end()
    return
  }
  let file: string
  const key = parsed.searchParams.get('selected')
  if (key !== null) {
    const allowed = selectedFiles.get(key)
    let current: string | null = null
    if (allowed) {
      try {
        current = canonicalPath(allowed)
      } catch {
        current = null
      }
    }
    if (!allowed || current === null || !samePath(current, allowed)) {
      res.writeHead(403).end()
      return
    }
    file = allowed
  } else {
    if (!localRoot) {
      res.writeHead(403).end()
      return
    }
    const requested = Buffer.from(parsed.searchParams.get('p') ?? '', 'base64url').toString('utf8')
    const root = await fs.promises.realpath(localRoot).catch(() => null)
    const resolved = await fs.promises.realpath(requested).catch(() => null)
    if (!root || !resolved || !resolved.startsWith(root + path.sep)) {
      res.writeHead(403).end()
      return
    }
    file = resolved
  }

  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(file)
  } catch {
    res.writeHead(404).end()
    return
  }
  if (!stat.isFile()) {
    res.writeHead(404).end()
    return
  }

  const ct = sanitizeMime(parsed.searchParams.get('ct')) ?? FALLBACK_MIME
  res.setHeader('Content-Type', ct)
  res.setHeader('Accept-Ranges', 'bytes')
  const range = req.headers.range
  if (range) {
    const parsedRange = parseByteRange(range, stat.size)
    if (!parsedRange) {
      res.statusCode = 416
      res.setHeader('Content-Range', `bytes */${stat.size}`)
      res.end()
      return
    }
    const { start, end } = parsedRange
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`)
    res.setHeader('Content-Length', end - start + 1)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    streamFile(file, { start, end }, res)
    return
  }
  res.setHeader('Content-Length', stat.size)
  res.statusCode = 200
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  streamFile(file, {}, res)
}

/**
 * Отдаёт файл через `pipeline`.
 *
 * Было: `fs.createReadStream(file).pipe(res)` без обработчика ошибок.
 * Удаление/блокировка файла во время воспроизведения или выход за границу
 * давали `error` без слушателя — uncaughtException и падение main-процесса.
 */
function streamFile(
  file: string,
  options: { start?: number; end?: number },
  res: ServerResponse
): void {
  const stream = fs.createReadStream(file, options)
  pipeline(stream, res, (error) => {
    if (error && !res.destroyed) {
      log('proxy local stream error', path.basename(file), error.message.slice(0, 120))
      res.destroy(error)
    }
  })
}


/**
 * googlevideo для некоторых клиентов (например, IOS/VISIONOS) отдаёт 403 на
 * открытый Range `bytes=0-` и на запрос без Range. Ограниченный диапазон
 * работает, поэтому открытый хвост режем на куски по 1 МиБ; медиаэлемент
 * затем дозапрашивает следующие диапазоны.
 */
function keyOf(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

/** Регистрирует полный URL, которым прокси продолжит быстрый первый МиБ. */
export function registerStreamFallback(fastUrl: string, fullUrl: Promise<string>): void {
  const key = keyOf(fastUrl)
  const promise = fullUrl
    .then((u) => keyOf(u))
    .catch((e) => {
      log('proxy fallback err', e instanceof Error ? e.message.slice(0, 120) : String(e))
      throw e
    })
  promise.catch(() => {})
  // Признаки быстрой ссылки фиксируем сейчас: дальше по ключу уже не понять,
  // какой именно itag/размер относится к первому МиБ (A-03).
  fallbacks.set(key, { promise, expires: Date.now() + 4 * 60 * 60_000, fast: parseStreamIdentity(fastUrl) })
  if (fallbacks.size > 512) {
    const oldest = [...fallbacks.entries()].sort((a, b) => a[1].expires - b[1].expires)[0]
    if (oldest) fallbacks.delete(oldest[0])
  }
}

function rangeStart(range: string | undefined): number {
  if (!range) return 0
  const m = /^bytes=(\d+)-/.exec(range)
  return m ? Number(m[1]) : 0
}

function rangeEnd(range: string | undefined): number | null {
  if (!range) return null
  const m = /^bytes=\d+-(\d*)$/.exec(range)
  if (!m || !m[1]) return null
  return Number(m[1])
}

/** Быстрая ссылка отдаёт только первые 1 МиБ. */
function boundFastRange(range: string | undefined): string {
  if (!range) return 'bytes=0-1048575'
  const m = /^bytes=(\d+)-(\d*)$/.exec(range)
  if (!m) return range
  const start = Number(m[1])
  if (start >= FAST_CHUNK) return range
  const end = m[2] ? Math.min(Number(m[2]), FAST_CHUNK - 1) : FAST_CHUNK - 1
  return `bytes=${start}-${end}`
}

function boundOpenRange(range: string | undefined, upstream: URL): string | undefined {
  // В googlevideo-URL есть clen — полный размер файла. Если запрошен
  // открытый хвост, просим сразу весь остаток: иначе Chromium после первого
  // куска делает второй range-запрос, а CDN отдаёт его обрезанным.
  const clen = Number(upstream.searchParams.get('clen'))
  const fullEnd = Number.isFinite(clen) && clen > 0 ? clen - 1 : null
  if (!range) return fullEnd !== null ? `bytes=0-${fullEnd}` : 'bytes=0-1048575'
  const m = /^bytes=(\d+)-$/.exec(range)
  if (!m) return range
  const start = Number(m[1])
  if (fullEnd !== null && start <= fullEnd) return `bytes=${start}-${fullEnd}`
  return `bytes=${start}-${start + 1048575}`
}

/**
 * Начинается ли запрошенный диапазон за концом файла (если размер известен из
 * clen). Такой запрос заведомо даст 416, поэтому после пере-резолва лучше
 * сразу вернуть 502 — движок сделает fresh-резолв с нуля.
 */
function rangePastEnd(range: string | undefined, upstream: URL): boolean {
  const clen = Number(upstream.searchParams.get('clen'))
  if (!Number.isFinite(clen) || clen <= 0) return false
  return rangeStart(range) >= clen
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
  setCors(res, origin)
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  // Запрос из чужой вкладки браузера не обслуживаем даже при валидном по форме URL.
  if (!isTrustedOrigin(origin)) {
    res.writeHead(403).end()
    return
  }

  const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (parsed.pathname === '/f') {
    await serveLocal(req, res, parsed)
    return
  }
  if (parsed.pathname !== '/a') {
    res.writeHead(404).end()
    return
  }
  if (!secretMatches(parsed.searchParams.get('s'))) {
    res.writeHead(403).end()
    return
  }

  const encoded = parsed.searchParams.get('u')
  if (!encoded) {
    res.writeHead(400).end()
    return
  }

  let upstream: URL
  try {
    upstream = new URL(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    res.writeHead(400).end()
    return
  }
  if (upstream.protocol !== 'https:' || !hostAllowed(upstream.hostname)) {
    res.writeHead(403).end()
    return
  }

  const ctrl = new AbortController()
  let up: IncomingMessage | null = null
  res.on('close', () => {
    ctrl.abort()
    up?.destroy()
  })

  // 4.5: ссылка уже признана мёртвой — не ходим по ней ещё раз, сразу
  // достаём свежую. Так UI-ретрай после 403 получает живой URL с первого шага.
  if (deadUrls.peek(upstream.href)) {
    const oldKey = upstream.href
    const freshUrl = await reResolveStale(oldKey)
    if (freshUrl) {
      try {
        upstream = new URL(freshUrl)
      } catch {
        res.writeHead(502).end()
        return
      }
      if (upstream.protocol !== 'https:' || !hostAllowed(upstream.hostname)) {
        res.writeHead(403).end()
        return
      }
      // Следующие Range-запросы плеера всё ещё используют старый URL.
    }
  }

  try {
    const rangeHeader = req.headers.range
    let range = boundOpenRange(rangeHeader, upstream)
    /** признаки fast-части, если для этого запроса склеивали бы два потока */
    let fastPart: FastStreamIdentity | null = null
    const fallback = fallbacks.get(keyOf(upstream.href))
    if (fallback && fallback.expires > Date.now()) {
      const start = rangeStart(rangeHeader)
      const end = rangeEnd(rangeHeader)
      // Первый МиБ — с быстрой ссылки, всё дальше (и любой range за её
      // пределом) — с полного URL, который уже добывает yt-dlp в фоне.
      if (start >= FAST_CHUNK || (end !== null && end >= FAST_CHUNK)) {
        try {
          const full = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('fallback timeout')), 8_000)
            fallback.promise.then(
              (u) => {
                clearTimeout(timer)
                resolve(u)
              },
              (e) => {
                clearTimeout(timer)
                reject(e)
              }
            )
          })
          log('proxy fallback', upstream.hostname, start)
          const fullUrl = new URL(full)
          // Полный URL приходит от yt-dlp: проверяем его так же строго, как и
          // быструю ссылку, иначе подмена здесь обходит белый список хостов.
          if (fullUrl.protocol !== 'https:' || !hostAllowed(fullUrl.hostname)) {
            throw new Error('fallback на неразрешённый хост')
          }
          // A-03: не склеиваем разные форматы. Fast-ссылка выбиралась по max
          // bitrate, yt-dlp-ссылка — по своей эвристике; при разных itag/clen
          // на границе 1 МиБ Chromium видел несовпадающий total size и рвал
          // декодирование. Честнее 502: движок сделает fresh-резолв (fresh=true
          // идёт сразу в yt-dlp, мимо быстрого пути).
          const mismatch = streamMismatchReason(fallback.fast, identityOfUrl(fullUrl))
          if (mismatch) {
            log('proxy fallback mismatch', upstream.hostname, mismatch)
            if (!res.headersSent) {
              res.writeHead(502, { 'X-Undertow-Stream-Mismatch': '1', 'Content-Type': 'text/plain' })
              res.end('fast/slow stream mismatch')
            }
            return
          }
          const owner = ownerOf.get(upstream.href)
          if (owner) ownerOf.set(fullUrl.href, owner)
          upstream = fullUrl
          // У полного URL другой clen: открытый хвост снова ограничиваем,
          // иначе googlevideo может ответить 403 или обрезать поток.
          range = boundOpenRange(rangeHeader, upstream)
          fastPart = fallback.fast
        } catch (e) {
          log('proxy fallback miss', upstream.hostname, e instanceof Error ? e.message : String(e))
          // A-04: за пределами первого МиБ быстрая ссылка гарантированно
          // отвечает 403. Раньше после 8-секундного таймаута клиенту всё равно
          // отдавали fast-ссылку — гарантированная ошибка элемента. Теперь для
          // start >= 1 МиБ сразу 502, чтобы движок сделал fresh-резолв.
          if (start >= FAST_CHUNK) {
            if (!res.headersSent) {
              res.writeHead(502, { 'X-Undertow-Fallback-Miss': '1', 'Content-Type': 'text/plain' })
              res.end('fallback miss')
            }
            return
          }
          range = boundFastRange(rangeHeader)
        }
      } else {
        range = boundFastRange(rangeHeader)
      }
    }
    try {
      up = await openUpstream(upstream, range, ctrl.signal, 0)
    } catch (e) {
      if (ctrl.signal.aborted) throw e
      // Один быстрый повтор: тот же URL может попасть на другой IP/узел,
      // а жёсткий таймер уже отсекает совсем мёртвый connect.
      log('proxy retry', upstream.hostname, e instanceof Error ? e.message.slice(0, 80) : String(e))
      await new Promise((r) => setTimeout(r, 120))
      up = await openUpstream(upstream, range, ctrl.signal, 0)
    }

    let source = up
    if (!source) throw new Error('upstream не открылся')
    // 4.5: 403/410/404 от CDN — почти всегда протухшая подпись, а не битый
    // трек. Запоминаем URL мёртвым и один раз пере-резолвим, отдавая клиенту
    // свежую ссылку. Если не вышло — честно возвращаем код апстрима, чтобы
    // движок показал свой ретрай.
    if (isStaleStatus(source.statusCode ?? 0)) {
      source.resume()
      const code = source.statusCode ?? 0
      log('proxy stale', upstream.hostname, 'status=' + code)
      markDead(upstream.href)
      const freshUrl = await reResolveStale(upstream.href)
      if (!freshUrl) {
        if (!res.headersSent) res.writeHead(code).end()
        return
      }
      try {
        const fresh = new URL(freshUrl)
        if (fresh.protocol !== 'https:' || !hostAllowed(fresh.hostname)) throw new Error('Недопустимый адрес потока')
        if (fastPart && streamMismatchReason(fastPart, identityOfUrl(fresh))) throw new Error('Формат потока изменился')
        upstream = fresh
        // A-20: range считался от СТАРОЙ ссылки (её clen). У свежего URL
        // размер/формат могут быть другими — пересчитываем диапазон от него,
        // иначе просим хвост за концом файла и получаем 416/обрезку.
        range = boundOpenRange(rangeHeader, upstream)
        if (rangePastEnd(range, upstream)) {
          log('proxy fresh range beyond end', upstream.hostname)
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }).end()
          return
        }
        up = await openUpstream(upstream, range, ctrl.signal, 0)
        source = up
      } catch (e) {
        log('proxy fresh open err', e instanceof Error ? e.message.slice(0, 120) : String(e))
        if (!res.headersSent) res.writeHead(502).end()
        return
      }
    }
    // A-03: даже если URL yt-dlp не содержал clen, сверяем фактический размер
    // полного файла из Content-Range с размером быстрой части.
    if ((source.statusCode === 200 || source.statusCode === 206) && fastPart && fastPart.clen !== null) {
      const total = responseTotalBytes(source)
      if (total !== null && total !== fastPart.clen) {
        source.resume()
        log('proxy fallback size mismatch', upstream.hostname, total, fastPart.clen)
        if (!res.headersSent) {
          res.writeHead(502, { 'X-Undertow-Stream-Mismatch': '1', 'Content-Type': 'text/plain' })
          res.end('fast/slow stream size mismatch')
        }
        return
      }
    }
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const v = source.headers[h]
      if (typeof v === 'string') res.setHeader(h, v)
    }
    const upstreamCt = source.headers['content-type']
    // В `ct` верим только как подсказке для известного набора типов; значение
    // из URL никогда не уходит клиенту сырым (см. ALLOWED_MIME).
    const knownCt = sanitizeMime(parsed.searchParams.get('ct'))
    const upstreamSafe = sanitizeMime(upstreamCt ?? null)
    // Яндекс отдаёт mp3 как application/octet-stream — подменяем на известный тип,
    // иначе браузерный декодер может отказаться от потока
    const ct =
      knownCt && (!upstreamSafe || upstreamSafe === 'application/octet-stream')
        ? knownCt
        : upstreamSafe ?? FALLBACK_MIME
    res.setHeader('Content-Type', ct)
    res.writeHead(source.statusCode ?? 502)

    if (req.method === 'HEAD') {
      source.resume()
      res.end()
      return
    }

    source.setTimeout(20_000, () => {
      log('proxy stall', upstream.hostname)
      source.destroy(new Error('upstream stalled'))
    })
    pipeline(source, res, (error) => {
      // Ошибка апстрима (обрыв CDN) — обычная ситуация, но раньше она
      // оставалась без обработчика и валила процесс.
      if (error && !res.destroyed) {
        log('proxy stream error', upstream.hostname, error.message.slice(0, 120))
        res.destroy(error)
      }
    })
  } catch (e) {
    if (res.destroyed) return
    log('proxy FAIL', upstream.hostname, (e instanceof Error ? e.message : String(e)).slice(0, 160))
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end(`upstream error: ${e instanceof Error ? e.message : String(e)}`)
    } else {
      res.end()
    }
  }
}

/**
 * Качает googlevideo через штатный node:https, а не через fetch/undici.
 * Undici иногда упирается в 10-секундный connect timeout на отдельные
 * rr-хосты, хотя обычный TLS к тому же IP открывается за десятки мс.
 * Заодно вручную ведём redirect: location может увести на другой rr-хост.
 */
function openUpstream(
  url: URL,
  range: string | undefined,
  signal: AbortSignal,
  depth: number
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const req = httpsRequest(
      url,
      {
        method: 'GET',
        headers: {
          ...(range ? { Range: range } : {}),
          // Без браузерного User-Agent googlevideo отвечает 302 на
          // случайный rr-хост, и часть таких хостов недоступна.
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: 'https://www.youtube.com/'
        },
        signal,
        // Не переиспользуем сокеты: после сброса на rr-хосте глобальный
        // keep-alive агент может отдавать мёртвое соединение повторно.
        agent: false,
        timeout: 3_500,
        // ClientHello TLS 1.3 у Node бывает слишком большим и не помещается
        // в один TCP-сегмент: наш SNI-парсер не видит его и DPI сбрасывает
        // соединение. TLS 1.2 даёт компактный hello, который делится штатно.
        maxVersion: 'TLSv1.2'
      },
      (up) => {
        if (timer) clearTimeout(timer)
        const status = up.statusCode ?? 0
        const location = up.headers.location
        if (status >= 300 && status < 400 && location) {
          up.resume()
          if (depth >= 4) {
            reject(new Error('слишком много редиректов'))
            return
          }
          let next: URL
          try {
            next = new URL(location, url)
          } catch {
            reject(new Error('некорректный редирект'))
            return
          }
          if (next.protocol !== 'https:' || !hostAllowed(next.hostname)) {
            reject(new Error('редирект на неразрешённый хост'))
            return
          }
          resolve(openUpstream(next, range, signal, depth + 1))
          return
        }
        resolve(up)
      }
    )
    // timeout в опциях срабатывает только на уже открытом сокете; на
    // «залипшем» connect нужен жёсткий таймер.
    timer = setTimeout(() => req.destroy(new Error('upstream timeout')), 3_500)
    req.on('error', (e) => {
      if (timer) clearTimeout(timer)
      reject(e)
    })
    req.end()
  })
}

/**
 * Быстрая проверка, что ссылка реально отдаёт звук, а не только заголовки:
 * некоторые rr-хосты принимают TLS, отдают 206 и первые килобайты, после
 * чего сбрасывают поток. Ждём всего 1,2 с и 8 КБ — хороший узел успевает
 * прислать больше, мёртвый отсекается почти сразу.
 */
export async function probeStream(
  url: string,
  bytes = 8 * 1024,
  timeout = 1200,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false
  const started = Date.now()
  let host = ''
  try {
    host = new URL(url).hostname
  } catch {
    return false
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  // Внешняя отмена (проигравший кандидат, ушедший трек) гасит проверку сразу,
  // а не ждёт таймаута: иначе при быстром переключении треков копятся
  // десятки параллельных запросов к заведомо ненужным ссылкам.
  const onAbort = (): void => ctrl.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  let status = 0
  let got = 0
  let error = ''
  try {
    const up = await openUpstream(new URL(url), `bytes=0-${bytes - 1}`, ctrl.signal, 0)
    status = up.statusCode ?? 0
    if (!status || status >= 400) {
      up.resume()
      // A-09: раньше здесь был ранний выход, а markDead стоял ниже в ветке
      // «status < 400, но данных мало» — до неё 403/410 не доходили, и probe
      // никогда не помечал протухшую ссылку мёртвой. Переносим сюда.
      if (isStaleStatus(status)) {
        log('probe stale', host, 'status=' + status)
        markDead(url)
      }
      log('probe dead', host, 'status=' + (status || 'none'), '0B', Date.now() - started + 'ms')
      return false
    }
    got = await new Promise<number>((resolve) => {
      let total = 0
      const finish = (): void => {
        up.off('data', onData)
        up.off('end', finish)
        up.off('error', finish)
        up.off('aborted', finish)
        up.destroy()
        resolve(total)
      }
      const onData = (chunk: Buffer): void => {
        total += chunk.length
        if (total >= bytes) finish()
      }
      up.on('data', onData)
      up.on('end', finish)
      up.on('error', (e) => {
        error = e.message
        finish()
      })
      up.on('aborted', () => {
        error = 'aborted'
        finish()
      })
    })
    const ok = got >= 1024
    if (!ok) log('probe dead', host, 'status=' + status, got + 'B', Date.now() - started + 'ms', error)
    return ok
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    log('probe dead', host, 'status=' + (status || 'none'), got + 'B', Date.now() - started + 'ms', error.slice(0, 100))
    return false
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function startAudioProxy(): Promise<number> {
  if (server) return port
  secret = randomBytes(16).toString('hex')
  server = createServer((req, res) => {
    void handle(req, res)
  })
  server.requestTimeout = 0
  server.headersTimeout = 30_000

  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject)
    server!.listen(0, '127.0.0.1', () => resolve())
  })

  // Окна Electron управляют сроком жизни приложения.
  server.unref()
  port = (server.address() as AddressInfo).port
  return port
}

export function setLocalRoot(dir: string): void {
  localRoot = dir
}

/** Оборачивает путь к сохранённому файлу в локальный прокси. */
export function proxifyLocal(filePath: string, mime?: string): string {
  if (!port) return filePath
  const encoded = Buffer.from(filePath, 'utf8').toString('base64url')
  const ct = mime ? `&ct=${encodeURIComponent(mime)}` : ''
  return `http://127.0.0.1:${port}/f?s=${secret}&p=${encoded}${ct}`
}

/** Оборачивает прямой URL в локальный прокси. */
export function proxify(upstreamUrl: string, mime?: string): string {
  if (!port) return upstreamUrl
  const encoded = Buffer.from(upstreamUrl, 'utf8').toString('base64url')
  const ct = mime ? `&ct=${encodeURIComponent(mime)}` : ''
  return `http://127.0.0.1:${port}/a?s=${secret}&u=${encoded}${ct}`
}
