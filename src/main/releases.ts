import { app } from 'electron'
import path from 'node:path'
import { readJson, writeJson } from './jsonStore'
import { DAY, listener, mainArtist, nameKey, type Listener } from './discovery'
import { snapshot } from './library'
import * as youtube from './providers/youtube'
import type { ReleaseFeed, ReleaseItem } from '../shared/types'
export type { ReleaseItem }
export type ReleaseType = ReleaseItem['type']

type Target = { name: string; id?: string; suggested?: boolean }
type Entry = {
  checked: number
  failed?: number
  items: ReleaseItem[]
  related: Target[]
}
type Store = { v: 2; entries: Record<string, Entry> }
const file = () => path.join(app.getPath('userData'), 'releases.json')
let cache: Store | undefined
const RETRY = 5 * 60000
const MAX_AGE = 90 * DAY
function store() {
  if (!cache) {
    const data = readJson<Partial<Store>>(file(), { fallback: {} }).value
    cache = { v: 2, entries: Object.create(null) }
    if (data?.v === 2 && data.entries) {
      for (const [k, v] of Object.entries(data.entries)) {
        if (v && Array.isArray(v.items) && Array.isArray(v.related) && Number.isFinite(v.checked))
          cache.entries[k] = v
      }
    }
  }
  return cache
}

interface ItunesAlbum {
  collectionName: string
  artistName: string
  releaseDate?: string
  trackCount?: number
  artworkUrl100?: string
}

const titleKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\s*-\s*(single|ep)\s*$/i, '')
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
function matchesName(artist: string, got: string) {
  return (
    nameKey(artist) === nameKey(got) ||
    got.split(/,| & | feat\. /i).some((s) => nameKey(artist) === nameKey(s))
  )
}
function dateKey(d: Date) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')
  ].join('-')
}
function fresh(date: string, now: number) {
  if (/^\d{4}$/.test(date)) return date === String(new Date(now).getFullYear())
  const day = Date.parse(date + 'T00:00:00Z')
  const today = Date.parse(dateKey(new Date(now)) + 'T00:00:00Z')
  return (
    Number.isFinite(day) &&
    day <= today &&
    today - day <= MAX_AGE &&
    new Date(day).toISOString().slice(0, 10) === date
  )
}

// YouTube owns the release identity. Apple only supplies metadata on a reliable match.
export function artistReleases(profile: youtube.YmArtistProfile, albums: ItunesAlbum[], now = Date.now()) {
  const result: ReleaseItem[] = []
  for (const ref of profile.albums) {
    const key = titleKey(ref.title)
    const matched = albums.filter(
      (a) =>
        a.artistName &&
        a.collectionName &&
        a.releaseDate &&
        matchesName(profile.name, a.artistName) &&
        key &&
        titleKey(a.collectionName) === key &&
        (!ref.year || a.releaseDate.slice(0, 4) === ref.year) &&
        !(ref.type === 'album' && /-\s*(single|ep)$/i.test(a.collectionName)) &&
        !(ref.type === 'single' && (a.trackCount ?? 1) > 3)
    )
    const exact = new Set(matched.map((a) => a.releaseDate?.slice(0, 10))).size === 1 ? matched[0] : undefined
    const date = exact?.releaseDate?.slice(0, 10) || ref.year
    if (!date || !fresh(date, now)) continue
    const type = /-\s*ep$/i.test(exact?.collectionName ?? '')
      ? 'ep'
      : exact?.trackCount === 1 || /-\s*single$/i.test(exact?.collectionName ?? '')
        ? 'single'
        : (ref.type ?? 'album')
    result.push({
      id: 'yt-album:' + ref.id,
      albumId: ref.id,
      title: ref.title,
      artist: profile.name,
      artistId: 'yt-artist:' + profile.id,
      date,
      year: date.slice(0, 4),
      type,
      coverUrl:
        ref.coverUrl ?? exact?.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.') ?? profile.coverUrl,
      trackCount: exact?.trackCount,
      dateSource: exact ? 'Apple Music' : 'YouTube Music',
      source: exact ? 'itunes' : 'youtube'
    })
  }
  return result.sort((a, b) => b.date!.localeCompare(a.date!))
}

async function metadata(name: string): Promise<ItunesAlbum[]> {
  const url =
    'https://itunes.apple.com/search?term=' + encodeURIComponent(name) + '&entity=album&limit=50&country=RU'
  const response = await fetch(url, { signal: AbortSignal.timeout(6000) })
  if (!response.ok) return []
  const data = (await response.json()) as { results?: ItunesAlbum[] }
  return Array.isArray(data.results) ? data.results : []
}

const identity = (a: Target) => (a.id ? 'channel:' + a.id : 'artist:' + nameKey(a.name))
let targets: Target[] = []
let audience: Listener | undefined
let pending: Target[] = []
let running = false
const active = new Set<string>()
let timer: ReturnType<typeof setTimeout> | undefined
let failures = 0

function suggestions(profile: Listener) {
  const result = new Map<string, Target>()
  for (const artist of profile.ranked.slice(0, 12)) {
    const related = store().entries[identity(artist)]?.related ?? []
    for (const r of related) {
      const key = nameKey(r.name)
      if (!key || profile.blocked.has(key) || profile.artists.has(key) || result.has(key)) continue
      result.set(key, { ...r, suggested: true })
      break
    }
    if (result.size >= 6) break
  }
  return [...result.values()]
}

async function checkArtist(a: Target) {
  const entries = store().entries
  const key = identity(a)
  const prev = entries[key]
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const profile = await Promise.race([
      youtube.musicArtist(a, true),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('timeout')), 13000)
      })
    ])
    if (
      !profile ||
      (profile.id !== a.id && nameKey(a.name) !== nameKey(profile.name)) ||
      audience?.blocked.has(nameKey(profile.name))
    )
      throw new Error('unknown artist')
    const minYear = new Date(Date.now() - MAX_AGE).getFullYear()
    const possible = profile.albums.some((r) => !r.year || Number(r.year) >= minYear)
    const extra = possible ? await metadata(profile.name).catch(() => []) : []
    const items = artistReleases(profile, extra)
    // Keep confirmed dates if the optional metadata service is down.
    for (const old of prev?.items ?? []) {
      if (old.date?.length !== 10 || !fresh(old.date, Date.now())) continue
      const index = items.findIndex((r) => r.id === old.id)
      if (index < 0) items.push(old)
      else if (items[index].date?.length !== 10) items[index] = old
    }
    entries[key] = {
      checked: Date.now(),
      items,
      related: (profile.related ?? []).slice(0, 6).map(({ name, id }) => ({ name, id }))
    }
    return true
  } catch {
    entries[key] = { ...(prev ?? { checked: 0, items: [], related: [] }), failed: Date.now() }
    return false
  } finally {
    clearTimeout(timeout)
  }
}

function enqueue(list: Target[], force: boolean) {
  const now = Date.now()
  const entries = store().entries
  const due = list.filter((a, i) => {
    const row = entries[identity(a)]
    if (active.has(identity(a))) return false
    if (force || !row) return true
    if (row.failed) return now - row.failed >= RETRY
    return now - row.checked >= (i < 25 ? DAY / 4 : DAY)
  })
  // Each artist gets a turn before a previous batch can repeat.
  pending = [...new Map(due.map((a) => [identity(a), a])).values()]
}

async function batch() {
  if (running || !pending.length) return
  running = true
  try {
    const tasks = pending.splice(0, 2)
    tasks.forEach((a) => active.add(identity(a)))
    const ok = await Promise.all(tasks.map(checkArtist))
    failures = ok.some(Boolean) ? 0 : failures + 1
    if (audience) {
      const related = suggestions(audience)
      const seen = new Set(targets.map(identity))
      const add = related.filter((a) => !seen.has(identity(a)))
      targets.push(...add)
      pending.splice(6, 0, ...add.filter((a) => !store().entries[identity(a)]))
    }
    if (failures >= 3) pending = []
    const data = store()
    const keep = new Set(targets.map(identity))
    for (const [key, row] of Object.entries(data.entries)) {
      if (!keep.has(key) && Date.now() - (row.failed || row.checked) > 7 * DAY) delete data.entries[key]
    }
    void writeJson(file(), data).catch(() => undefined)
  } finally {
    active.clear()
    running = false
    if (pending.length) {
      timer = setTimeout(() => {
        timer = undefined
        void batch()
      }, 10000)
      timer.unref()
    }
  }
}

function feed(): ReleaseFeed {
  const now = Date.now()
  const entries = store().entries
  const history = snapshot().history
  const heard = new Set(history.flatMap((t) => (t.albumId ? [t.albumId] : [])))
  const songs = new Set(history.map((t) => nameKey(mainArtist(t)) + '|' + titleKey(t.title)))
  const heardAlbums = new Set(
    history.filter((t) => t.album).map((t) => nameKey(mainArtist(t)) + '|' + titleKey(t.album!))
  )
  const items: ReleaseItem[] = []
  const ids = new Set<string>()
  const keys = new Set<string>()
  let updatedAt = 0,
    checked = 0,
    partial = false
  for (const target of targets) {
    const row = entries[identity(target)]
    if (!row) continue
    if (row.failed) partial = true
    if (!target.suggested && row.checked) checked++
    updatedAt = Math.max(updatedAt, row.checked)
    for (const item of row.items) {
      if (audience?.blocked.has(nameKey(item.artist))) continue
      const key = nameKey(item.artist) + '|' + titleKey(item.title)
      if (!item.date || !fresh(item.date, now) || ids.has(item.id) || keys.has(key + '|' + item.type))
        continue
      ids.add(item.id)
      keys.add(key + '|' + item.type)
      const unheard =
        !heard.has(item.id) &&
        !heard.has(item.albumId ?? '') &&
        !heardAlbums.has(key) &&
        !(item.type === 'single' && songs.has(key))
      items.push({ ...item, unheard, suggested: target.suggested })
    }
  }
  items.sort((a, b) => b.date!.localeCompare(a.date!) || a.artist.localeCompare(b.artist))
  return {
    items,
    artists: audience?.ranked.length ?? 0,
    updatedAt,
    checked,
    partial,
    checking: running || pending.length > 0
  }
}

// Return the saved feed immediately. Polling observes progress without restarting the scan.
export async function list(force = false, statusOnly = false): Promise<ReleaseFeed> {
  if (!statusOnly || !audience) {
    const next = listener()
    const nextTargets: Target[] = [...next.ranked.map(({ name, id }) => ({ name, id })), ...suggestions(next)]
    const changed =
      targets.length !== nextTargets.length ||
      targets.some((a, i) => identity(a) !== identity(nextTargets[i]))
    audience = next
    targets = nextTargets
    if (force || changed || (!running && !pending.length)) {
      failures = 0
      enqueue(targets, force)
    }
    if (timer && !pending.length) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!timer && !running && pending.length) void batch()
  }
  return feed()
}
