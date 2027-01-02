import type { Track } from '../../shared/types'
import type { FlowSound } from '../../shared/flowSound'
import { similarity } from './ranking'
import { similarity as originalSimilarity } from './control401'

interface Context {
  control401?: boolean
  seeds: Track[]
  feedback: Track[]
  rejected: Track[]
  adjacent: Track[]
  genre: string
  recent: Track[]
  artist(t: Track): string
  tags(t: Track): string[]
  sound(t: Track): FlowSound | undefined
  source(t: Track): string | undefined
  together?(a: string, b: string): number
  weight(t: Track): number
}

// Enough room for the seed/feedback clusters; adjacent anchors are added after
// this cap so a noisy library sample can never crowd out the neighbouring direction.
const PRIMARY_LIMIT = 24

// Unknown evidence is neutral. Avoid merging two styles through a single crossover song.
export function directions(c: Context) {
  const compare = c.control401 ? originalSimilarity : similarity
  const cache = new Map<Track, ReturnType<typeof describe>>()
  function describe(t: Track) {
    return { artist: c.artist(t), tags: c.tags(t), sound: c.sound(t) }
  }
  function profile(t: Track) {
    if (!cache.has(t)) cache.set(t, describe(t))
    return cache.get(t)!
  }
  function affinity(t: Track, other: Track) {
    if (t.id === other.id) return 1
    const a = profile(t),
      b = profile(other)
    const same = a.artist && a.artist === b.artist
    const overlap = a.tags.filter((x) => b.tags.includes(x)).length
    const genre =
      a.tags.length && b.tags.length
        ? overlap
          ? 0.55 + (0.45 * overlap) / Math.max(a.tags.length, b.tags.length)
          : -0.85
        : 0
    const sound = a.sound && b.sound && Math.min(a.sound.confidence ?? 1, b.sound.confidence ?? 1) >= 0.55
      ? Math.max(-1, Math.min(1, (compare(a.sound, b.sound) - 0.68) * 3.5)) : 0
    if (c.control401) return same ? 0.85 + 0.15 * sound : genre && sound ? 0.6 * genre + 0.4 * sound : genre || sound
    if (same) return 0.85 + 0.15 * sound
    if (genre) return genre * 0.9 + sound * 0.1
    const source = c.source(t)
    const related = source && source !== 'shelf' && source === c.source(other) ? 0.7 :
      c.together?.(a.artist, b.artist) ?? 0
    return related + sound * 0.12
  }
  const groups: Track[][] = []
  const adjacentGroup: boolean[] = []
  const seen = new Set<string>()
  function add(t: Track, adjacent: boolean) {
    if (seen.has(t.id)) return
    seen.add(t.id)
    const match = groups.find(
      (g, i) =>
        adjacentGroup[i] === adjacent &&
        affinity(t, g[0]) >= 0.55 &&
        g.slice(1, 4).every((x) => affinity(t, x) > 0)
    )
    if (match) match.push(t)
    else if (adjacent || groups.filter((_, i) => !adjacentGroup[i]).length < PRIMARY_LIMIT) {
      groups.push([t])
      adjacentGroup.push(adjacent)
    }
  }
  const adjacentIds = new Set(c.adjacent.map((t) => t.id))
  for (const t of [...c.seeds, ...c.feedback]) {
    if (!adjacentIds.has(t.id)) add(t, false)
  }
  // Adjacent anchors form their own clusters regardless of the primary group cap.
  for (const t of c.adjacent) add(t, true)
  const fit = (t: Track, g: Track[]) => {
    const sample = g.slice(0, 4)
    return sample.reduce((sum, x) => sum + affinity(t, x), 0) / sample.length
  }
  function priority(g: Track[]) {
    const reactions = Math.min(
      8,
      c.feedback.reduce((n, t, i) => n + fit(t, g) * (i + 1), 0)
    )
    const rejects = Math.min(
      3,
      c.rejected.reduce((n, t) => n + Math.max(0, fit(t, g)), 0)
    )
    const weight = Math.min(30, Math.max(0, ...g.map(c.weight)))
    return (
      Math.log2(1 + g.length) +
      weight +
      reactions * 2 -
      rejects * 8 +
      (c.genre && g.some((t) => profile(t).tags.includes(c.genre)) ? 30 : 0)
    )
  }
  const ranked = groups
    .map((g, i) => ({ g, adjacent: adjacentGroup[i], score: priority(g) }))
    .sort((a, b) => b.score - a.score || Number(a.adjacent) - Number(b.adjacent))
  const home = (ranked.find((x) => !x.adjacent) ?? ranked[0])?.g
  const bridges = ranked
    .filter((x) => x.adjacent && x.g !== home && !c.rejected.some((t) => fit(t, x.g) > 0.4))
    .map((x) => x.g)
  const next = bridges[0]
  const others = ranked.filter((x) => x.g !== home && !bridges.includes(x.g)).map((x) => x.g)
  const tail: Track[] = []
  function advance(t: Track) {
    if (tail.at(-1)?.id !== t.id) tail.push(t)
    if (tail.length > 3) tail.shift()
  }
  c.recent.forEach(advance)
  function measure(t: Track, source: string, anchor?: Track) {
    const link = (x: Track) =>
      Math.max(
        affinity(t, x),
        source && source !== 'shelf' && source === c.source(x) ? 0.65 : -1,
        anchor ? 0.65 * affinity(anchor, x) : -1,
        t.album && x.album && t.album === x.album ? 0.5 : -1
      )
    const continuity = tail.reduce((n, x, i) => n + link(x) * 2 ** i, 0) / Math.max(1, 2 ** tail.length - 1)
    const match = (g?: Track[]) => (g ? Math.max(fit(t, g), anchor ? fit(anchor, g) * 0.65 : -1) : 0)
    const nextFit = bridges.length ? Math.max(...bridges.map((g) => match(g))) : 0
    return {
      continuity,
      home: match(home),
      next: nextFit,
      foreign: others.length ? Math.max(0, ...others.map((g) => fit(t, g))) : 0
    }
  }
  return { advance, measure, count: groups.length, adjacentGroups: bridges.length, next: next?.length }
}

export function transition(m: ReturnType<ReturnType<typeof directions>['measure']>, bridge: number) {
  const crossing = Math.min(m.continuity, m.next)
  // A bridge is only real when the candidate both fits the next cluster and
  // keeps a connection to the last three songs.
  const bonus = bridge > 0 && crossing > 0.25 ? bridge * crossing * 22 : 0
  return {
    score:
      m.continuity * 12 + m.home * (1 - bridge) * 14 + m.next * bridge * 10 + bonus - (m.foreign ?? 0) * 4,
    bridge: bonus > 4
  }
}
