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
const PRIVATE_HOST =
  /^(localhost|127\.|0\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[::1\]|::1)/i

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
    if (PRIVATE_HOST.test(parsed.hostname)) return null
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

  const response = await net.fetch(parsed.toString(), {
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`Обложка не скачалась: ${response.status}`)
  const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim()
  if (!mime.startsWith('image/')) throw new Error('Ответ не является изображением')
  const length = Number(response.headers.get('content-length') ?? 0)
  if (length > MAX_BYTES) throw new Error('Обложка слишком большая')

  const buffer = new Uint8Array(await response.arrayBuffer())
  if (buffer.byteLength > MAX_BYTES) throw new Error('Обложка слишком большая')
  remember(url, buffer, mime)
  log('image proxy', { host: parsed.hostname, bytes: buffer.byteLength })
  return { data: buffer, mime }
}

export function clearImageCache(): void {
  cache.clear()
}
