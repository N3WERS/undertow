/**
 * Единая карточка песни: независимая от Track.id идентификация песни и исполнения.
 * Правила консервативные: сомнительные или пустые метаданные не склеиваются.
 */
import { foldText, translit } from './match'

export type SongVersionKind =
  | 'studio'
  | 'live'
  | 'acoustic'
  | 'remix'
  | 'cover'
  | 'instrumental'
  | 'other'

export interface SongVersionInfo {
  kind: SongVersionKind
  label: string | null
  slug: string
  baseTitle: string
}

export interface SongIdentity {
  songId: string
  versionId: string
  version: SongVersionInfo
  artistKey: string
  titleKey: string
  weak: boolean
}

const SERVICE_ONLY =
  /^(official\s*(video|audio|music video)?|lyric(s)?(\s*video)?|visuali[sz]er|topic|hd|hq|4k|mv|m\/v|premiere|клип|премьера|премьера клипа|премьера песни|премьера трека|explicit|clean|цензура|нецензурная|audio|аудио|video|видео|color coded|цветные полосы|с текстом|translated|remaster(ed)?(\s*\d{4})?|ремастер|ремастеринг)$/i

const FEATURE_RE = /[([](?:feat|ft|prod|при уч)\.?\s+[^\])]*[\])]/gi
const GENERIC_ARTISTS = new Set([
  '',
  'unknown',
  'unknown artist',
  'неизвестный исполнитель',
  'неизвестный артист',
  'неизвестно',
  'unknown uploader',
  'va',
  'various artists',
  'сборник',
  'topic'
])

function squash(text: string): string {
  return foldText(text).replace(/[а-яё]+/gi, part => translit(part))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function bracketSegments(input: string): { text: string; inside: boolean }[] {
  const out: { text: string; inside: boolean }[] = []
  const re = /[([{]([^)\]}]*)[)\]}]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(input))) {
    if (m.index > last) out.push({ text: input.slice(last, m.index), inside: false })
    out.push({ text: m[1] ?? '', inside: true })
    last = m.index + m[0].length
  }
  if (last < input.length) out.push({ text: input.slice(last), inside: false })
  return out
}

function detectKind(marker: string): { kind: SongVersionKind; label: string } | null {
  const raw = String(marker ?? '').replace(FEATURE_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!raw) return null
  const t = raw.toLowerCase()
  const hit = (re: RegExp) => re.test(t)
  if (hit(/(?<![a-zа-яё])(live|концерт[а-яё]*|лайв|in\s+concert|unplugged)(?![a-zа-яё])/iu)) {
    if (/unplugged/i.test(t)) return { kind: 'acoustic', label: raw }
    return { kind: 'live', label: raw }
  }
  if (hit(/(?<![a-zа-яё])(acoustic|акустич[а-яё]*|акустик[а-яё]*)(?![a-zа-яё])/iu)) return { kind: 'acoustic', label: raw }
  if (hit(/(?<![a-zа-яё])(cover|кавер[а-яё]*|tribute|трибьют)(?![a-zа-яё])/iu)) return { kind: 'cover', label: raw }
  if (hit(/(?<![a-zа-яё])(instrumental|karaoke|минус[а-яё]*|без слов)(?![a-zа-яё])/iu))
    return { kind: 'instrumental', label: raw }
  if (hit(/(?<![a-zа-яё])(remix|ремикс[а-яё]*|rework|bootleg|mashup|мэшап|club mix|dub mix|extended mix|radio edit)(?![a-zа-яё])/iu))
    return { kind: 'remix', label: raw }
  if (hit(/(?<![a-zа-яё])(slowed|reverb|nightcore|sped\s*up|speed\s*up|8d|bass boosted|demo|демо)(?![a-zа-яё])/iu))
    return { kind: 'other', label: raw }
  return null
}
export function parseSongVersion(title: string, subtitle?: string | null): SongVersionInfo {
  const raw = String(title ?? '').replace(FEATURE_RE, ' ').replace(/\s+/g, ' ').trim()
  const finalSegs = bracketSegments(raw)
  const markers: string[] = []
  let baseRaw = ''
  for (const seg of finalSegs) {
    const content = seg.text.trim()
    if (seg.inside) {
      if (!content || SERVICE_ONLY.test(content)) continue
      const kind = detectKind(content)
      if (kind) markers.push(content)
      else baseRaw += ` ${content} `
    } else {
      const dashParts = seg.text.split(/\s+[-—–]\s+/)
      baseRaw += dashParts[0]
      for (const tail of dashParts.slice(1)) {
        const kind = detectKind(tail)
        if (kind) markers.push(tail.trim())
        else if (!SERVICE_ONLY.test(tail.trim())) baseRaw += ` ${tail} `
      }
    }
  }
  // Маркер после тире в subtitle тоже учитываем, но не склеиваем разные концерты.
  if (!markers.length && subtitle) {
    const tail = String(subtitle).split(/\s+[-—–]\s+/).at(-1)
    if (tail && detectKind(tail)) markers.push(tail.trim())
  }
  const marker = markers.join(' / ')
  const kind = marker ? detectKind(marker) : null
  const cleaned = baseRaw
    .replace(/\s+(official\s*(music\s*)?(video|audio)|lyrics?\s*video|visuali[sz]er|remaster(ed)?(\s*\d{4})?|hd|hq|4k)\s*$/i, '')
    .replace(/\s+/g, ' ').trim()
  const base = cleaned || raw
  const label = kind ? marker || kind.label : null
  const genericMarker = /^(?:live|лайв|концерт(?:ная версия)?|acoustic|акустика|акустическая версия|cover|кавер|instrumental|remix|ремикс)$/i
  const slug = kind && genericMarker.test(marker) ? kind.kind : kind ? `${kind.kind}:${squash(label ?? kind.kind)}` : 'studio'
  return { kind: kind?.kind ?? 'studio', label, slug, baseTitle: base }
}
function artistKey(artist: string): string {
  const base = String(artist ?? '').replace(/\s+[-—–]\s+Topic$/i, '').trim()
  return GENERIC_ARTISTS.has(foldText(base)) ? '' : squash(base)
}

export function songIdentity(track: {
  id?: string
  provider?: string
  title?: string | null
  artist?: string | null
  subtitle?: string | null
  durationSec?: number | null
}): SongIdentity {
  const rawTitle = String(track.title ?? '').trim()
  const artist = String(track.artist ?? '').trim()
  const aKey = artistKey(artist)
  let title = rawTitle
  // «Исполнитель — Название» в одном поле: убираем префикс, только если он точно совпал с исполнителем.
  const dash = rawTitle.match(/^(.{1,120}?)\s+[-—–]\s+(.+)$/)
  if (dash && aKey && artistKey(dash[1]) === aKey) title = dash[2].trim()
  const version = parseSongVersion(title, track.subtitle)
  const titleKey = squash(version.baseTitle)
  if (!aKey || titleKey.length < 2 || /^(unknown|untitled|без названия|неизвестный трек)$/i.test(version.baseTitle)) {
    const weak = `weak:${track.provider ?? 'x'}:${track.id ?? titleKey ?? 'unknown'}`
    return {
      songId: weak,
      versionId: `${weak}|${version.slug}`,
      version,
      artistKey: aKey,
      titleKey,
      weak: true
    }
  }
  const songId = `${aKey}|${titleKey}`
  return {
    songId,
    versionId: `${songId}|${version.slug}`,
    version,
    artistKey: aKey,
    titleKey,
    weak: false
  }
}

export function sameSong(
  a: { id?: string; provider?: string; title?: string | null; artist?: string | null; subtitle?: string | null },
  b: { id?: string; provider?: string; title?: string | null; artist?: string | null; subtitle?: string | null }
): boolean {
  const ia = songIdentity(a)
  const ib = songIdentity(b)
  return !ia.weak && !ib.weak && ia.songId === ib.songId
}

/** Одно и то же исполнение: совпадает песня, метка версии и (если известны) длительности. */
export function samePerformance(
  a: {
    id?: string
    provider?: string
    title?: string | null
    artist?: string | null
    subtitle?: string | null
    durationSec?: number | null
  },
  b: {
    id?: string
    provider?: string
    title?: string | null
    artist?: string | null
    subtitle?: string | null
    durationSec?: number | null
  }
): boolean {
  if (a.id && b.id && a.id === b.id) return true
  const ia = songIdentity(a)
  const ib = songIdentity(b)
  if (ia.weak || ib.weak || ia.songId !== ib.songId) return false
  if (ia.version.slug !== ib.version.slug) return false
  const da = Number(a.durationSec)
  const db = Number(b.durationSec)
  if (da > 0 && db > 0) {
    const tolerance = Math.max(8, Math.min(20, Math.max(da, db) * 0.06))
    if (Math.abs(da - db) > tolerance) return false
  }
  return true
}

export function versionDisplayLabel(version: SongVersionInfo): string {
  if (version.kind === 'studio' || !version.label) return 'Студийная версия'
  return version.label
}
