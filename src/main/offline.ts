/**
 * Локальные копии треков.
 *
 * Файл качается в `%APPDATA%/Undertow/offline`, рядом лежит `offline.json`
 * с метаданными. Плеер всегда предпочитает локальную копию: она не зависит
 * от Плюса, протухших ссылок googlevideo и доступна без сети.
 *
 * Индекс пишется только через jsonStore (очередь записей + tmp + fsync + `.bak`):
 * при двух одновременных загрузках устаревший снимок больше не «воскрешает»
 * удалённую запись. `entry.file` при загрузке и при удалении проходит
 * containment-проверку — правка offline.json не должна давать удалить файл
 * за пределами offline-каталога.
 */
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ResolvedStream, Track } from './providers/types'
import { ytDownload } from './ytdlp'
import { quarantineCorrupt, readJson, writeJson } from './jsonStore'
import {
  absoluteOffset,
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  rangeHeader,
  selectVariant,
  type HlsRange,
  type HlsSegment
} from '../shared/hls'

export interface OfflineEntry {
  track: Track
  /** имя файла внутри папки offline */
  file: string
  mime: string
  bytes: number
  bitrateKbps?: number
  savedAt: number
  source: 'yandex' | 'youtube' | 'soundcloud'
}

export interface OfflineSnapshot {
  items: OfflineEntry[]
  count: number
  bytes: number
}

export interface OfflineProgress {
  id: string
  received: number
  total: number
  /** 0..100, null если сервер не сообщил размер */
  percent: number | null
  status: 'downloading' | 'done' | 'error'
  error?: string
}

/** Потолок на скачивание одного файла по прямой ссылке (4.11). */
const FETCH_TIMEOUT_MS = 10 * 60_000

const INDEX_VERSION = 1
let loaded = false
let entries = new Map<string, OfflineEntry>()
let dir = ''

function rootDir(): string {
  if (!dir) dir = path.join(app.getPath('userData'), 'offline')
  return dir
}

function indexPath(): string {
  return path.join(app.getPath('userData'), 'offline.json')
}

function safeTrack(track: Track): Track {
  // храним полную копию метаданных: трек должен открываться и быть подписан
  // даже если исходный каталог потом изменится
  return JSON.parse(JSON.stringify(track)) as Track
}

/**
 * Проверяет, что `file` — путь внутри offline-каталога `root`.
 * Отсекаем абсолютные пути, `..`, пустые имена и (если файл уже есть)
 * симлинки, ведущие наружу. Возвращает нормализованный абсолютный путь
 * или `null`, если путь небезопасен.
 */
export function resolveOfflineFile(root: string, file: unknown): string | null {
  if (typeof file !== 'string' || !file.trim()) return null
  const raw = file.trim()
  // внутри каталога хранятся плоские имена файлов; слеш — уже подозрительно
  if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || path.isAbsolute(raw)) return null
  const base = path.resolve(root)
  const full = path.resolve(base, raw)
  if (!full.startsWith(base + path.sep)) return null
  try {
    // существующий симлинк может уводить за пределы каталога
    if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) {
      const real = fs.realpathSync(full)
      const realRoot = fs.realpathSync(base)
      if (!real.startsWith(realRoot + path.sep)) return null
    }
  } catch {
    return null
  }
  return full
}

/** Запись индекса валидна, если её файл лежит внутри offline-каталога. */
export function validateOfflineEntry(entry: unknown, root: string): entry is OfflineEntry {
  const e = entry as Partial<OfflineEntry> | null
  if (!e || typeof e !== 'object') return false
  if (!e.track || typeof e.track !== 'object' || !e.track.id) return false
  return resolveOfflineFile(root, e.file) !== null
}

async function ensureDir(): Promise<void> {
  await fsp.mkdir(rootDir(), { recursive: true })
}

/** Сериализованное сохранение индекса: снимок строится на момент записи. */
function writeIndex(): Promise<void> {
  const data = {
    v: INDEX_VERSION,
    items: [...entries.values()].sort((a, b) => b.savedAt - a.savedAt)
  }
  return writeJson(indexPath(), data)
}

export async function init(): Promise<void> {
  if (loaded) return
  loaded = true
  await ensureDir()
  const result = readJson<{ v?: number; items?: OfflineEntry[] }>(indexPath(), {
    fallback: { v: INDEX_VERSION, items: [] },
    validate: (value) => {
      const v = value as { v?: number; items?: unknown } | null
      return Boolean(v && typeof v === 'object' && Array.isArray(v.items))
    }
  })
  if (result.corrupt && result.corruptRaw) {
    // индекс испорчен — сохраняем его для разбора, но файлы на диске не трогаем
    quarantineCorrupt(indexPath(), result.corruptRaw)
  }
  const next = new Map<string, OfflineEntry>()
  for (const entry of result.value.items ?? []) {
    if (!validateOfflineEntry(entry, rootDir())) continue
    const full = resolveOfflineFile(rootDir(), entry.file)
    if (!full || !fs.existsSync(full)) continue
    next.set(entry.track.id, entry)
  }
  entries = next
  // в файле были записи, которых больше нет на диске (или они небезопасны)
  if (next.size !== (result.value.items ?? []).length) await writeIndex()
}

export async function list(): Promise<OfflineSnapshot> {
  await init()
  const items = [...entries.values()].sort((a, b) => b.savedAt - a.savedAt)
  return {
    items,
    count: items.length,
    bytes: items.reduce((sum, e) => sum + (e.bytes || 0), 0)
  }
}

export async function entryFor(id: string): Promise<OfflineEntry | null> {
  await init()
  const entry = entries.get(id)
  if (!entry) return null
  const full = resolveOfflineFile(rootDir(), entry.file)
  if (!full || !fs.existsSync(full)) return null
  return entry
}

/** Локальный поток для плеера (путь отдаёт audioProxy). */
export async function localStream(id: string): Promise<(ResolvedStream & { filePath: string }) | null> {
  const entry = await entryFor(id)
  if (!entry) return null
  const full = resolveOfflineFile(rootDir(), entry.file)
  if (!full) return null
  return {
    url: '',
    mime: entry.mime,
    bitrateKbps: entry.bitrateKbps,
    ttlMs: Number.MAX_SAFE_INTEGER,
    source: 'local',
    filePath: full
  }
}

export function extensionFor(mime: string, fallback = 'webm'): string {
  const m = mime.toLowerCase()
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a'
  if (m.includes('flac')) return 'flac'
  if (m.includes('ogg') || m.includes('opus')) return 'ogg'
  if (m.includes('webm')) return 'webm'
  return fallback
}

function mimeOf(ext: string): string {
  if (ext === 'mp3') return 'audio/mpeg'
  if (ext === 'm4a') return 'audio/mp4'
  if (ext === 'flac') return 'audio/flac'
  if (ext === 'ogg') return 'audio/ogg'
  return 'audio/webm'
}

function runCurl(url: string, timeoutMs: number, range?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'curl.exe',
      [
        '-sS',
        '-L',
        '--compressed',
        '--max-time',
        String(Math.max(5, Math.round(timeoutMs / 1000))),
        // 4.8: кусок большого ресурса по #EXT-X-BYTERANGE
        ...(range ? ['-H', `Range: bytes=${range}`] : []),
        '-A',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Undertow/1.0',
        url
      ],
      { encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, windowsHide: true, timeout: timeoutMs + 2_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`сегмент не скачался: ${String(stderr || error.message).trim().slice(0, 100)}`))
          return
        }
        resolve(stdout)
      }
    )
  })
}

/**
 * SoundCloud отдаёт только HLS: fMP4-плейлист из init-сегмента и кусочков.
 * Скачиваем их по порядку и склеиваем в один m4a — это валидный MP4.
 *
 * 4.8: две дыры, которые были здесь раньше:
 *  - URL мог указывать на MASTER-плейлист (`#EXT-X-STREAM-INF`) — тогда
 *    «сегментами» становились сами варианты, и файл получался битым;
 *  - `#EXT-X-BYTERANGE` игнорировался, а SoundCloud режет fMP4 именно так —
 *    каждый кусок скачивался целиком, и склейка была мусором.
 */
async function downloadHls(
  url: string,
  target: string,
  bitrateKbps: number | undefined,
  report: (received: number, total: number, status: OfflineProgress['status']) => void,
  signal?: AbortSignal
): Promise<{ bytes: number; total: number }> {
  const first = (await runCurl(url, 30_000)).toString('utf8')
  if (!first.includes('#EXTM3U')) throw new Error('SoundCloud вернул не HLS-плейлист')

  // master → выбираем вариант по битрейту, с которым трек пришёл из резолва
  let playlist = first
  if (isMasterPlaylist(first)) {
    const variant = selectVariant(parseMasterPlaylist(first, url), bitrateKbps ? bitrateKbps * 1000 : null)
    if (!variant) throw new Error('В HLS master-плейлисте нет вариантов')
    playlist = (await runCurl(variant.url, 30_000)).toString('utf8')
  }
  const media = parseMediaPlaylist(playlist, url)
  if (media.encrypted) throw new Error('HLS-поток зашифрован — сохранение не поддерживается')
  if (!media.segments.length) throw new Error('В HLS-плейлисте нет сегментов')

  const expected = bitrateKbps
    ? Math.round((media.durationSec * bitrateKbps * 1000) / 8)
    : media.segments.length * 180_000
  let received = 0
  report(0, expected, 'downloading')

  // #EXT-X-BYTERANGE: реальное смещение считается по цепочке, а не по одному
  // тегу — у SoundCloud продолжения идут вообще без `@offset`.
  let prevRange: HlsRange | null = null
  const fetchPart = async (part: HlsSegment, timeout = 45_000): Promise<Buffer> => {
    if (signal?.aborted) throw new Error('сохранение отменено')
    const offset = part.range ? absoluteOffset(prevRange, part.range) : null
    if (part.range) prevRange = { length: part.range.length, offset }
    return part.range ? runCurl(part.url, timeout, rangeHeader(offset, part.range.length)) : runCurl(part.url, timeout)
  }

  prevRange = null
  if (media.init) {
    const head = await fetchPart(media.init, 30_000)
    await fsp.writeFile(target, head)
    received += head.length
    report(received, expected, 'downloading')
  } else {
    await fsp.writeFile(target, Buffer.alloc(0))
  }

  prevRange = media.init?.range ? { length: media.init.range.length, offset: media.init.range.offset } : null
  for (const segment of media.segments) {
    const chunk = await fetchPart(segment)
    await fsp.appendFile(target, chunk)
    received += chunk.length
    report(received, expected, 'downloading')
  }
  if (received < 20_000) throw new Error('Файл получился слишком маленьким')
  return { bytes: received, total: Math.max(expected, received) }
}

/** Удаляет файл копии, только если путь прошёл containment-проверку. */
async function removeFile(file: string): Promise<boolean> {
  const full = resolveOfflineFile(rootDir(), file)
  if (!full) return false
  await fsp.rm(full, { force: true }).catch(() => undefined)
  return true
}

/** Удаляет локальную копию трека. */
export async function remove(id: string): Promise<boolean> {
  await init()
  const entry = entries.get(id)
  if (!entry) return false
  entries.delete(id)
  await writeIndex()
  await removeFile(entry.file)
  return true
}

/** Удаляет все сохранённые копии. */
export async function clearAll(): Promise<number> {
  await init()
  const items = [...entries.values()]
  entries = new Map()
  await writeIndex()
  await Promise.all(items.map((e) => removeFile(e.file)))
  return items.length
}

/**
 * Скачивает уже разрешённый поток. Разрешение ссылки делает вызывающая
 * сторона (providers), чтобы здесь не было циклического импорта.
 */
export async function save(
  track: Track,
  stream: ResolvedStream,
  onProgress?: (progress: OfflineProgress) => void,
  signal?: AbortSignal
): Promise<OfflineEntry> {
  await init()
  const existing = await entryFor(track.id)
  if (existing) return existing
  await ensureDir()

  const ext = stream.hls ? 'm4a' : extensionFor(stream.mime)
  const hash = createHash('sha1').update(track.id).digest('hex').slice(0, 20)
  let file = `${hash}.${ext}`
  let target = path.join(rootDir(), file)
  const tmp = `${target}.part`

  const report = (received: number, total: number, status: OfflineProgress['status'], error?: string) => {
    onProgress?.({
      id: track.id,
      received,
      total,
      percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null,
      status,
      error
    })
  }

  const fetchToFile = async (): Promise<{ bytes: number; total: number }> => {
    let bytes = 0
    let size = 0
    // 4.11: и отмена, и таймаут. Без таймаута подвисший CDN держал слот
    // навсегда; без signal отмена скачивания не останавливала поток.
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const res = await fetch(stream.url, {
      headers: {
        // googlevideo не любит пустой User-Agent, а Яндекс спокойно отдаёт файл
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Undertow/1.0',
        Accept: '*/*'
      },
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (!res.ok || !res.body) throw new Error(`Сервер отдал ${res.status}`)
    size = Number(res.headers.get('content-length') ?? 0) || 0
    report(0, size, 'downloading')

    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length
        report(bytes, size, 'downloading')
        cb(null, chunk)
      }
    })
    await pipeline(Readable.fromWeb(res.body as never), meter, fs.createWriteStream(tmp))
    if (bytes < 20_000) throw new Error('Файл получился слишком маленьким')
    return { bytes, total: size }
  }

  let received = 0
  let total = 0
  try {
    if (stream.hls) {
      const got = await downloadHls(stream.url, tmp, stream.bitrateKbps, (bytes, size, status) => {
        received = bytes
        total = size
        report(bytes, size, status)
      }, signal)
      received = got.bytes
      total = got.total
      await fsp.rename(tmp, target)
    } else if (stream.videoId) {
      // YouTube отдаёт одиночное соединение очень медленно — качаем через yt-dlp
      // кусками, а если он недоступен, откатываемся на прямую ссылку
      try {
        const base = `${hash}.dl`
        const got = await ytDownload(stream.videoId, rootDir(), base, (pct) => report(pct, 100, 'downloading'), undefined, undefined, undefined, signal)
        const gotExt = path.extname(got.file).slice(1).toLowerCase() || ext
        file = `${hash}.${gotExt}`
        target = path.join(rootDir(), file)
        await fsp.rename(got.file, target)
        received = got.bytes
        total = got.bytes
      } catch (e) {
        console.log(
          '[offline] yt-dlp не скачал, пробую прямую ссылку:',
          e instanceof Error ? e.message : String(e)
        )
        const leftovers = (await fsp.readdir(rootDir())).filter((f) => f.startsWith(`${hash}.dl`))
        await Promise.all(leftovers.map((f) => fsp.rm(path.join(rootDir(), f), { force: true }).catch(() => undefined)))
        const got = await fetchToFile()
        received = got.bytes
        total = got.total
        await fsp.rename(tmp, target)
      }
    } else {
      const got = await fetchToFile()
      received = got.bytes
      total = got.total
      await fsp.rename(tmp, target)
    }

    const entry: OfflineEntry = {
      track: safeTrack(track),
      file,
      mime: mimeOf(path.extname(file).slice(1)) || stream.mime,
      bytes: received,
      bitrateKbps: stream.bitrateKbps,
      savedAt: Date.now(),
      source:
        stream.source === 'yandex'
          ? 'yandex'
          : stream.source === 'soundcloud'
            ? 'soundcloud'
            : 'youtube'
    }
    entries.set(track.id, entry)
    await writeIndex()
    report(received, total || received, 'done')
    return entry
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined)
    const message = e instanceof Error ? e.message : String(e)
    report(received, total, 'error', message)
    throw e
  }
}

export function localRoot(): string {
  return rootDir()
}
