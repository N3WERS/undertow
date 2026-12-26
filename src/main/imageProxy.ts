/**
 * Идея 2: байты обложки для палитры.
 *
 * Рендерер рисует обложку в canvas и берёт из неё цвета. Напрямую из <img>
 * нельзя: картинки приходят с чужих доменов без CORS, и canvas становится
 * «испорченным» (getImageData бросает). Поэтому обложку скачивает main и
 * отдаёт как Uint8Array — renderer декодирует её через createImageBitmap.
 *
 * Заодно это защита от SSRF: пускаем только http(s) и только публичные хосты.
 */
import { net } from 'electron'
import { log } from './log'

const MAX_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 10_000
const TTL_MS = 30 * 60_000
const MAX_ENTRIES = 80

const cache = new Map<string, { data: Uint8Array; mime: string; at: number }>()

/** Локальные/приватные адреса в обложках не нужны — и опасны. */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h.includes(':')) {
    // IPv6: loopback, unspecified, ULA, link-local и IPv4-mapped.
    if (h === '::1' || h === '::') return true
    if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true
    if (/^fe[89a-f][0-9a-f]?:/.test(h)) return true
    if (h.startsWith('::ffff:')) {
      const tail = h.slice(7)
      if (tail.includes('.')) return isPrivateHost(tail)
      const mapped = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
      if (!mapped) return true
      const hi = parseInt(mapped[1], 16)
      const lo = parseInt(mapped[2], 16)
      return isPrivateHost([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'))
    }
    return false
  }
  const parts = h.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function cached(url: string): { data: Uint8Array; mime: string } | null {
  const entry = cache.get(url)
  if (!entry) return null
  if (Date.now() - entry.at > TTL_MS) {
    cache.delete(url)
    return null
  }
  // продлеваем жизнь в LRU-порядке
  cache.delete(url)
  cache.set(url, entry)
  return { data: entry.data, mime: entry.mime }
}

function remember(url: string, data: Uint8Array, mime: string): void {
  cache.set(url, { data, mime, at: Date.now() })
  while (cache.size > MAX_ENTRIES) {
    const first = cache.keys().next().value
    if (first === undefined) break
    cache.delete(first)
  }
}

function parse(url: string): URL | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (isPrivateHost(parsed.hostname)) return null
    return parsed
  } catch {
    return null
  }
}

export async function fetchImage(url: string): Promise<{ data: Uint8Array; mime: string }> {
  const parsed = parse(url)
  if (!parsed) throw new Error('Некорректный адрес обложки')
  const hit = cached(url)
  if (hit) return hit

  let current = parsed
  for (let hop = 0; hop <= 5; hop++) {
    const response = await net.fetch(current.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error('Обложка: редирект без адреса')
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        throw new Error('Обложка: некорректный редирект')
      }
      // Каждый шаг редиректа проверяем заново, иначе публичный URL
      // мог бы увести запрос на localhost/метаданные облака.
      const checked = parse(next.toString())
      if (!checked) throw new Error('Обложка: редирект на недопустимый адрес')
      current = checked
      continue
    }
    if (!response.ok) throw new Error(`Обложка не скачалась: ${response.status}`)
    const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim()
    if (!mime.startsWith('image/')) throw new Error('Ответ не является изображением')
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > MAX_BYTES) throw new Error('Обложка слишком большая')

    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength > MAX_BYTES) throw new Error('Обложка слишком большая')
    remember(url, buffer, mime)
    log('image proxy', { host: current.hostname, bytes: buffer.byteLength })
    return { data: buffer, mime }
  }
  throw new Error('Обложка: слишком много редиректов')
}

export function clearImageCache(): void {
  cache.clear()
}
