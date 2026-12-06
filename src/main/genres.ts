/**
 * Жанры артиста для чипа на странице артиста (S20: жанровый поток не подключён).
 *
 * Жанр в музыкальных API есть только на уровне артиста/альбома, поэтому
 * рулим артистами, а не отдельными треками. Источников два, гибрид:
 *   • iTunes Search API — есть всегда, отдаёт человеческие русские жанры
 *     («Хип-хоп», «Хард-рок»), но не знает часть нишевых артистов;
 *   • Яндекс (`/artists/{id}.genres`) — только при сохранённом токене,
 *     отдаёт слуги вроде `foreignrap`, зато это сам Яндекс.
 *
 * Всё сводится к фиксированным корзинам (`BUCKETS`), чтобы в чипах не
 * появлялись «Зимние праздники».
 *
 * Кэш: `%APPDATA%/Undertow/genres.json`, живёт 120 дней.
 */
import { app } from 'electron'
import path from 'node:path'
import { readJson, writeJson } from './jsonStore'
import { getYandexToken } from './store'
import * as yandex from './providers/yandex'

interface Bucket {
  id: string
  name: string
  words: string[]
}

/** Порядок важен: «инди-рок» должен попасть в инди, а не в рок. */
const BUCKETS: Bucket[] = [
  {
    id: 'hiphop',
    name: 'хип-хоп',
    words: ['хип-хоп', 'хип хоп', 'хипхоп', 'рэп', 'rap', 'hip hop', 'hip-hop', 'hiphop', 'trap', 'трэп', 'drill']
  },
  { id: 'indie', name: 'инди', words: ['инди', 'indie'] },
  {
    id: 'rock',
    name: 'рок',
    words: ['рок', 'rock', 'метал', 'metal', 'панк', 'punk', 'альтернатив', 'alternative', 'гранж', 'grunge']
  },
  {
    id: 'pop',
    name: 'поп',
    words: ['поп', 'pop', 'вокал', 'vocal', 'танцевальная поп', 'dance pop', 'dancepop']
  },
  {
    id: 'electronic',
    name: 'электроника',
    words: [
      'электрон',
      'electronic',
      'electro',
      'techno',
      'техно',
      'house',
      'хаус',
      'trance',
      'транс',
      'dubstep',
      'дабстеп',
      'ambient',
      'эмбиент',
      'dance',
      'танцевальн',
      'idm',
      'edm',
      'synth'
    ]
  },
  {
    id: 'rnb',
    name: 'R&B и соул',
    words: ['r&b', 'rnb', 'r n b', 'соул', 'soul', 'фанк', 'funk', 'госпел', 'gospel']
  },
  { id: 'jazz', name: 'джаз', words: ['джаз', 'jazz'] },
  { id: 'classical', name: 'классика', words: ['классик', 'classical', 'опера', 'opera'] },
  { id: 'soundtrack', name: 'саундтреки', words: ['саундтрек', 'soundtrack', 'score', 'ost'] },
  {
    id: 'folk',
    name: 'фолк',
    words: ['фолк', 'folk', 'этно', 'ethno', 'кантри', 'country', 'авторская']
  },
  { id: 'reggae', name: 'регги', words: ['регги', 'reggae', 'ска', 'ska'] },
  { id: 'latin', name: 'латина', words: ['латин', 'latin'] },
  { id: 'blues', name: 'блюз', words: ['блюз', 'blues'] },
  { id: 'chanson', name: 'шансон', words: ['шансон', 'chanson'] }
]

const BUCKET_BY_ID = new Map(BUCKETS.map((b) => [b.id, b]))

/**
 * Жанр конкретного артиста для чипа на странице артиста.
 *
 * S20: жанровый поток («Течение по жанрам») так и не был подключён, поэтому
 * мёртвые экспорты `ensure/list/known/matches/nameOf` удалены — остался
 * единственный используемый путь: `forArtist` для чипа в шапке страницы.
 */
const TTL_MS = 120 * 24 * 60 * 60 * 1000
const CACHE_VERSION = 4

export interface GenreTag {
  id: string
  name: string
}
interface Entry {
  at: number
  genres: string[]
  source: 'itunes' | 'yandex' | 'both'
}

interface CacheFile {
  v: number
  artists: Record<string, Entry>
}

let cache: Map<string, Entry> | null = null
let dirty = false

function cachePath(): string {
  return path.join(app.getPath('userData'), 'genres.json')
}

function key(name: string): string {
  return name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Первый исполнитель в строке «A, B» — по нему и ищем жанр. */
function primary(name: string): string {
  return name.split(',')[0].trim()
}

function bucketOf(label: string): string | null {
  const l = label.toLowerCase().replace(/ё/g, 'е')
  for (const b of BUCKETS) {
    if (b.words.some((w) => l.includes(w))) return b.id
  }
  return null
}

function loadFile(): void {
  if (cache) return
  cache = new Map()
  const result = readJson<Partial<CacheFile>>(cachePath(), {
    fallback: { v: CACHE_VERSION, artists: {} },
    validate: (value) => {
      const parsed = value as Partial<CacheFile> | null
      return Boolean(parsed && typeof parsed === 'object' && parsed.artists && typeof parsed.artists === 'object')
    }
  })
  // другая версия формата — просто начинаем кэш заново, файл не трогаем
  if (result.value.v !== CACHE_VERSION || !result.value.artists) return
  for (const [name, entry] of Object.entries(result.value.artists)) {
    if (entry && Array.isArray(entry.genres)) cache.set(name, entry)
  }
}

function saveFile(): void {
  if (!cache || !dirty) return
  dirty = false
  const data: CacheFile = { v: CACHE_VERSION, artists: Object.fromEntries(cache) }
  // jsonStore: очередь записей по файлу, уникальный tmp, fsync и `.bak`
  void writeJson(cachePath(), data)
}

function fresh(entry: Entry | undefined): boolean {
  return Boolean(entry && Date.now() - entry.at < TTL_MS)
}

/* -------------------------------- источники ------------------------------- */

interface ItunesAlbum {
  artistName?: string
  primaryGenreName?: string
}

function nameScore(wanted: string, got: string): number {
  const a = key(wanted)
  const b = key(got)
  if (!a || !b) return 0
  if (a === b) return 100
  if (b.startsWith(`${a} `)) return 80
  return 0
}

async function itunesGenres(name: string): Promise<string[]> {
  const url =
    'https://itunes.apple.com/search?term=' +
    encodeURIComponent(name) +
    '&entity=album&limit=50&country=RU'
  const res = await fetch(url, { signal: AbortSignal.timeout(9000) })
  if (!res.ok) return []
  const data = (await res.json()) as { results?: ItunesAlbum[] }
  const counts = new Map<string, number>()
  for (const album of data.results ?? []) {
    if (nameScore(name, String(album.artistName ?? '')) < 80) continue
    const bucket = bucketOf(String(album.primaryGenreName ?? ''))
    if (!bucket) continue
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
  }
  // только самый частый жанр: второй часто оказывается случайным
  // («регги» у рэпера из-за одного альбома-однофамильца)
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
  if (!best) return []
  // одно совпадение принимаем (у многих артистов всего один релиз в iTunes),
  // но если альбомов несколько, жанр должен подтвердиться хотя бы дважды
  const matched = [...counts.values()].reduce((a, b) => a + b, 0)
  if (matched > 1 && best[1] < 2) return []
  return [best[0]]
}

/** Один артист: гибрид iTunes + Яндекс, результат кладётся в общий кэш. */
async function tagOne(name: string, ymId: string | undefined, token: string | null): Promise<Entry> {
  const [fromItunes, fromYandex] = await Promise.all([
    itunesGenres(name).catch(() => [] as string[]),
    ymId && token ? yandex.artistGenres(token, ymId).catch(() => [] as string[]) : Promise.resolve([])
  ])
  // Если артист есть в Яндексе, верим его первому жанру: iTunes часто
  // находит однофамильца и приносит «регги» рэперу. iTunes — только когда
  // Яндекса нет или он ничего не сказал.
  const ym = fromYandex.map(bucketOf).filter((x): x is string => Boolean(x)).slice(0, 1)
  const genres = ym.length ? ym : fromItunes.slice(0, 1)
  const source: Entry['source'] =
    fromItunes.length && ym.length ? 'both' : ym.length ? 'yandex' : 'itunes'
  return { at: Date.now(), genres, source }
}

/* --------------------------------- публичное ------------------------------- */

/** Человеческое название корзины по её id (внутренний хелпер чипа). */
function nameOf(id: string): string {
  return BUCKET_BY_ID.get(id)?.name ?? id
}

function tagsOf(ids: string[] | undefined): GenreTag[] {
  return (ids ?? [])
    .map((id) => ({ id, name: nameOf(id) }))
    .filter((g) => g.name !== g.id)
    .slice(0, 2)
}

/**
 * Жанр конкретного артиста для шапки страницы. Если тега нет — спрашиваем
 * iTunes (и Яндекс, если известен его id). Результат кладём в общий кэш,
 * поэтому повторно сеть не дёргается.
 */
export async function forArtist(name: string, yandexId?: string): Promise<GenreTag[]> {
  loadFile()
  const k = key(name)
  const previous = cache?.get(k)
  if (fresh(previous)) return tagsOf(previous?.genres)

  const entry = await tagOne(primary(name), yandexId, getYandexToken())
  if (!cache) cache = new Map()
  if (entry.genres.length || !previous?.genres.length) {
    cache.set(k, entry)
    dirty = true
    saveFile()
  }
  return tagsOf(cache.get(k)?.genres)
}

/** F2-1: жанры артиста только из кэша, без сети (для запуска потока по жанру). */
export function cachedTagsOf(name: string): GenreTag[] {
  loadFile()
  const entry = cache?.get(key(name))
  return fresh(entry) ? tagsOf(entry?.genres) : []
}

/** F2-1: артисты из кэша с указанным жанром (id бакета или название). */
export function cachedArtistsByGenre(genre: string): string[] {
  loadFile()
  if (!cache) return []
  const bucket = bucketOf(genre) ?? BUCKET_BY_ID.get(genre)?.id ?? null
  if (!bucket) return []
  const artists: string[] = []
  for (const [name, entry] of cache) {
    if (!fresh(entry)) continue
    if (entry.genres.includes(bucket)) artists.push(name)
  }
  return artists
}
