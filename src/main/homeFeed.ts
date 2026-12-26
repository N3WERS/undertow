import type { Section, Track } from '../shared/types'
import { LruCache } from '../shared/lru'
import * as youtube from './providers/youtube'
import { DAY, listener, mainArtist, nameKey, type Listener } from './discovery'

type Feed = { source?: Track; tracks: Track[]; profile?: youtube.YmArtistProfile }
const cache = new LruCache<Feed>({ max: 48, ttlMs: 2 * 60 * 60_000 })
const pending = new Map<string, Promise<Feed>>()
let rotation = 0
let generation = 0

function shuffleKey(id: string, day: number) {
  let n = day | 0
  for (const c of id) n = Math.imul(n ^ c.charCodeAt(0), 16777619)
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b)
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296
}

function songKey(t: Track) {
  return nameKey(mainArtist(t)) + '|' + t.title.toLowerCase().replace(/\s+/g, ' ').trim()
}

function compose(p: Listener, feeds: Feed[], day: number, withYandex: boolean) {
  const sections: Section[] = []
  const used = new Set<string>()
  const local = new Set([...p.known.values()].map(songKey))
  const valid = (t: Track) => t.playable && (withYandex || t.provider !== 'yandex') && p.allowed(t)
  const unseen = (t: Track) => !p.known.has(t.id) && !local.has(songKey(t))
  function add(id: string, title: string, pool: Track[], limit: number, perArtist: number, min = 2) {
    const counts = new Map<string, number>()
    const selected = new Set<string>()
    const items: Track[] = []
    for (const t of pool) {
      if (!valid(t)) continue
      const key = songKey(t)
      const artist = nameKey(mainArtist(t))
      const count = counts.get(artist) ?? 0
      if (count >= perArtist || used.has(t.id) || used.has(key) || selected.has(key) || selected.has(t.id))
        continue
      selected.add(t.id)
      selected.add(key)
      counts.set(artist, count + 1)
      items.push(t)
      if (items.length >= limit) break
    }
    if (items.length < min) return
    selected.forEach((k) => used.add(k))
    sections.push({ id, title, items, layout: 'list' })
  }
  add('rec-resume', 'Недавно слушали', p.lib.history, 12, 12, 1)
  const rank = (t: Track) =>
    (p.weights.get(t.id) ?? 0) +
    Math.min(3, Math.max(-5, (p.taste.get(nameKey(mainArtist(t))) ?? 0) / 2)) +
    shuffleKey(t.id, day) * 5
  const sorted = (list: Track[]) =>
    list
      .map((t) => ({ t, score: rank(t) }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.t)
  const old: Track[] = [],
    current: Track[] = [],
    rest: Track[] = []
  for (const t of p.known.values()) {
    const last = Math.max(p.plays.get(t.id)?.last ?? 0, p.lib.playedAt?.[t.id] ?? 0)
    const added = p.lib.likedAt?.[t.id]
    if (p.liked.has(t.id) && last && last < p.now - 90 * DAY && (!added || added < p.now - 30 * DAY))
      old.push(t)
    else if (p.liked.has(t.id) && (p.plays.get(t.id)?.last ?? 0) > p.now - 14 * DAY) current.push(t)
    else if (p.liked.has(t.id) || !last || p.plays.has(t.id)) rest.push(t)
  }
  add('rec-current', 'Сейчас в избранном', sorted(current), 10, 3)
  add('rec-forgotten', 'Давно не слушали', sorted(old), 10, 2)
  const familiar = sorted([...rest, ...current, ...old])
  const suggestions: Track[] = []
  for (let i = 0; i < 32; i++)
    for (const f of feeds) {
      const t = f.tracks[i]
      if (t && unseen(t) && (p.taste.get(nameKey(mainArtist(t))) ?? 0) > -5) suggestions.push(t)
    }
  const fresh = suggestions.filter((t) => mainArtist(t) && !p.artists.has(nameKey(mainArtist(t))))
  const mix: Track[] = []
  for (let i = 0; i < Math.max(familiar.length, suggestions.length); i++) {
    if (familiar[i]) mix.push(familiar[i])
    if (suggestions[i]) mix.push(suggestions[i])
  }
  add('rec-daily', 'Для вас сегодня', mix, 16, 2)
  add('rec-discover', 'Открытия', fresh, 12, 1)
  for (const f of feeds) {
    const source = f.source
    if (!source) continue
    const before = sections.length
    add(
      'rec-similar',
      'Похожие на «' + source.title + '»',
      f.tracks.filter((t) => unseen(t) && nameKey(mainArtist(t)) !== nameKey(mainArtist(source))),
      10,
      2,
      3
    )
    if (sections.length > before) break
  }
  const albums: Track[] = []
  const skip = new Set(p.saved.map((a) => a.id.replace(/^yt-album:/, '')))
  for (const f of feeds) {
    if (!f.profile || p.blocked.has(nameKey(f.profile.name))) continue
    let count = 0
    for (const album of f.profile.albums) {
      if (!album.id || skip.has(album.id) || album.type === 'single') continue
      skip.add(album.id)
      albums.push({
        id: 'yt:' + album.id,
        kind: 'album',
        title: album.title,
        artist: f.profile.name,
        playable: false,
        durationSec: null,
        coverUrl: album.coverUrl,
        provider: 'youtube'
      })
      if (++count === 2) break
    }
  }
  if (albums.length)
    sections.push({ id: 'rec-albums', title: 'Альбомы для вас', layout: 'grid', items: albums })
  const order = [
    'rec-resume',
    'rec-daily',
    'rec-discover',
    'rec-current',
    'rec-forgotten',
    'rec-similar',
    'rec-albums'
  ]
  return sections.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
}

function sources(p: Listener, day: number) {
  const top = p.ranked.filter((a) => a.score >= 1 && a.affinity > -5).slice(0, 32)
  const artists = top
    .map((a, i) => ({ a, score: shuffleKey(a.name, day) * 12 - i * 0.48 }))
    .sort((a, b) => b.score - a.score)
    .map((a) => a.a)
  const tasks: { key: string; load: () => Promise<Feed> }[] = []
  const seen = new Set<string>()
  for (const a of artists) {
    const source = a.seed
    if (!source || seen.has(source.id)) continue
    seen.add(source.id)
    tasks.push({
      key: source.id,
      load: async () => ({ source, tracks: await youtube.relatedTracks(source.id.slice(3), 32) })
    })
    if (tasks.length >= 4) break
  }
  for (const a of artists.slice(0, 4)) {
    tasks.push({
      key: 'profile:' + (a.id || a.name),
      load: async () => {
        const profile = await youtube.musicArtist({ id: a.id, name: a.name })
        if (profile.id !== a.id && nameKey(profile.name) !== nameKey(a.name)) return { tracks: [] }
        return { profile, tracks: profile.tracks }
      }
    })
  }
  return tasks
}

export function preview(withYandex: boolean) {
  const p = listener()
  const day = Math.floor(p.now / DAY) + rotation
  const feeds = sources(p, day).flatMap((t) => cache.get(t.key) ?? [])
  return compose(p, feeds, day, withYandex)
}

export async function personalHome(force: boolean, withYandex: boolean) {
  const p = listener()
  if (force) {
    rotation++
    generation++
    cache.clear()
    pending.clear()
  }
  const version = generation
  const day = Math.floor(p.now / DAY) + rotation
  const tasks = sources(p, day)
  const feeds: Feed[] = []
  let cursor = 0
  const worker = async () => {
    while (cursor < tasks.length && generation === version) {
      const i = cursor++
      const task = tasks[i]
      const hit = cache.get(task.key)
      if (hit) {
        feeds[i] = hit
        continue
      }
      let request = pending.get(task.key)
      if (!request) {
        let deadline: ReturnType<typeof setTimeout>
        request = Promise.race([
          task.load(),
          new Promise<Feed>((resolve) => {
            deadline = setTimeout(() => resolve({ tracks: [] }), 12000)
          })
        ])
          .catch(() => ({ tracks: [] }))
          .then((feed) => {
            clearTimeout(deadline)
            if (version === generation) {
              pending.delete(task.key)
              if (feed.tracks.length || 'profile' in feed) cache.set(task.key, feed)
            }
            return feed
          })
        pending.set(task.key, request)
      }
      feeds[i] = await request
    }
  }
  let timeout: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all([worker(), worker(), worker()]),
    new Promise((resolve) => {
      timeout = setTimeout(resolve, 6500)
    })
  ])
  clearTimeout(timeout)
  return compose(p, feeds.filter(Boolean), day, withYandex)
}
