/**
 * Разбор HLS-плейлистов для офлайн-сохранения (4.8).
 *
 * Задача узкая: понять, это master-плейлист или медиа-плейлист, выбрать
 * вариант и вытащить список сегментов (с учётом `#EXT-X-BYTERANGE`, который
 * SoundCloud использует в fMP4-потоках). Всё чистое — никакого fs/сети,
 * поэтому разбор легко покрыть тестами.
 */

export interface HlsRange {
  /** Длина куска в байтах. */
  length: number
  /** Смещение от начала ресурса; null — продолжение предыдущего куска. */
  offset: number | null
}

export interface HlsSegment {
  url: string
  /** Байтовый диапазон, если сегмент — часть большого файла. */
  range: HlsRange | null
}

export interface HlsMedia {
  /** init-сегмент (`#EXT-X-MAP`) — нужен для склейки fMP4. */
  init: HlsSegment | null
  segments: HlsSegment[]
  durationSec: number
  /** Поток зашифрован (`#EXT-X-KEY`, кроме METHOD=NONE). */
  encrypted: boolean
  /** Есть `#EXT-X-ENDLIST` — плейлист завершён, а не live. */
  endList: boolean
}

export interface HlsVariant {
  url: string
  bandwidth: number | null
  codecs: string | null
  resolution: string | null
}

/** Разбирает строку атрибутов вида `BANDWIDTH=128000,CODECS="a,b"`. */
export function parseAttributes(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  let key = ''
  let value = ''
  let inQuotes = false
  let hasValue = false
  const flush = (): void => {
    const name = key.trim()
    if (name) out[name] = hasValue ? value : ''
    key = ''
    value = ''
    hasValue = false
  }
  for (const ch of text) {
    if (inQuotes) {
      if (ch === '"') inQuotes = false
      else value += ch
      continue
    }
    if (ch === '"') {
      inQuotes = true
      hasValue = true
      continue
    }
    if (ch === '=' && !hasValue) {
      hasValue = true
      continue
    }
    if (ch === ',') {
      flush()
      continue
    }
    if (hasValue) value += ch
    else key += ch
  }
  flush()
  return out
}

function tagValue(line: string): string {
  const colon = line.indexOf(':')
  return colon >= 0 ? line.slice(colon + 1) : ''
}

function resolveUrl(value: string, base: string): string {
  try {
    return new URL(value, base).toString()
  } catch {
    return value
  }
}

/** `#EXT-X-BYTERANGE:1200@0` → {length:1200, offset:0}; `1200` → offset null. */
export function parseByteRange(value: string): HlsRange | null {
  const m = /^\s*(\d+)(?:@(\d+))?\s*$/.exec(value)
  if (!m) return null
  const length = Number(m[1])
  if (!Number.isFinite(length) || length <= 0) return null
  const offset = m[2] === undefined ? null : Number(m[2])
  return { length, offset: Number.isFinite(offset ?? NaN) ? offset : null }
}

export function isMasterPlaylist(playlist: string): boolean {
  return /^#EXT-X-STREAM-INF:/m.test(playlist)
}

/** Варианты из master-плейлиста; пустой массив, если плейлист не master. */
export function parseMasterPlaylist(playlist: string, baseUrl: string): HlsVariant[] {
  const lines = playlist.replace(/\r/g, '').split('\n')
  const out: HlsVariant[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const attrs = parseAttributes(tagValue(line))
    // URI варианта — следующая непустая некомментарная строка.
    let uri: string | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim()
      if (!next) continue
      if (next.startsWith('#')) continue
      uri = next
      break
    }
    if (!uri) continue
    const bandwidth = Number(attrs.BANDWIDTH ?? attrs['AVERAGE-BANDWIDTH'] ?? NaN)
    out.push({
      url: resolveUrl(uri, baseUrl),
      bandwidth: Number.isFinite(bandwidth) ? bandwidth : null,
      codecs: attrs.CODECS ?? null,
      resolution: attrs.RESOLUTION ?? null
    })
  }
  return out
}

/**
 * Выбор варианта: самый качественный, но не выше лимита (если он задан).
 * Если всё выше лимита — берём самый лёгкий, чтобы сохранение не раздулось.
 */
export function selectVariant(variants: HlsVariant[], maxBandwidth: number | null = null): HlsVariant | null {
  if (!variants.length) return null
  const withBw = variants.filter((v) => v.bandwidth !== null)
  if (!withBw.length) return variants[variants.length - 1]
  const sorted = [...withBw].sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0))
  if (maxBandwidth === null) return sorted[sorted.length - 1]
  const under = sorted.filter((v) => (v.bandwidth ?? 0) <= maxBandwidth)
  return under.length ? under[under.length - 1] : sorted[0]
}

/** Разбирает медиа-плейлист в список сегментов. */
export function parseMediaPlaylist(playlist: string, baseUrl: string): HlsMedia {
  const lines = playlist.replace(/\r/g, '').split('\n')
  const media: HlsMedia = { init: null, segments: [], durationSec: 0, encrypted: false, endList: false }
  let pendingRange: HlsRange | null = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      if (/^#EXT-X-KEY:/i.test(line)) {
        const attrs = parseAttributes(tagValue(line))
        if ((attrs.METHOD ?? '').toUpperCase() !== 'NONE') media.encrypted = true
      } else if (/^#EXT-X-MAP:/i.test(line)) {
        const attrs = parseAttributes(tagValue(line))
        const uri = attrs.URI
        if (uri) {
          const range = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE) : null
          media.init = { url: resolveUrl(uri, baseUrl), range }
        }
      } else if (/^#EXT-X-BYTERANGE:/i.test(line)) {
        pendingRange = parseByteRange(tagValue(line))
      } else if (/^#EXTINF:/i.test(line)) {
        const seconds = Number.parseFloat(tagValue(line))
        if (Number.isFinite(seconds) && seconds > 0) media.durationSec += seconds
      } else if (/^#EXT-X-ENDLIST/i.test(line)) {
        media.endList = true
      }
      continue
    }
    media.segments.push({ url: resolveUrl(line, baseUrl), range: pendingRange })
    pendingRange = null
  }
  return media
}

/** Смещение байтового диапазона для следующего сегмента без `@offset`. */
export function absoluteOffset(prev: HlsRange | null, range: HlsRange): number | null {
  if (range.offset !== null) return range.offset
  if (!prev) return null
  const prevStart = prev.offset ?? 0
  return prevStart + prev.length
}

/** Значение `Range: bytes=…` для curl, если сегмент — кусок ресурса. */
export function rangeHeader(offset: number | null, length: number): string {
  const start = offset ?? 0
  return `${start}-${start + length - 1}`
}
