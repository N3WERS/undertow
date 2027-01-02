import type { Track } from '../../shared/types'
import type { FlowSound } from '../../shared/flowSound'
import { similarity } from './ranking'
import { similarity as originalSimilarity } from './control401'

export const COURSE_LENGTH = 6
export const COURSE_CHOICES = 6
export const STYLE_MATCH = 0.55

export interface Course {
  target: Track
  seeds: string[]
  from: Track[]
  remaining: number
  label: string
}

interface Context {
  control401?: boolean
  pools: { anchor?: Track; tracks: Track[] }[]
  origin(t: Track): Track | undefined
  artist(t: Track): string
  tags(t: Track): string[]
  links?(t: Track): string[]
  together?(a: string, b: string): number
  sound(t: Track): FlowSound | undefined
}

/** A local substitute for missing genre tags. Compare the artists recommended
 * around two songs. Ubiquitous artists give little evidence of a shared style. */
export function neighborhood(c: Context) {
  const compare = c.control401 ? originalSimilarity : similarity
  const neighbors = new Map<string, Set<string>>()
  const frequency = new Map<string, number>()
  for (const { anchor, tracks } of c.pools) {
    if (!anchor || neighbors.has(anchor.id)) continue
    const artists = new Set(tracks.slice(0, 30).map(c.artist).filter(Boolean))
    neighbors.set(anchor.id, artists)
    for (const artist of artists) frequency.set(artist, (frequency.get(artist) ?? 0) + 1)
  }
  const overlaps = new Map<string, number>()
  function overlap(a: string, b: string) {
    const left = neighbors.get(a), right = neighbors.get(b)
    if (!left || !right) return 0
    const key = a < b ? a + '\n' + b : b + '\n' + a
    const cached = overlaps.get(key)
    if (cached != null) return cached
    let shared = 0
    for (const artist of left) {
      if (right.has(artist)) shared += 1 / Math.sqrt(Math.max(1, (frequency.get(artist) ?? 2) - 1))
    }
    const strength = Math.min(0.85, 2 * shared / Math.max(6, Math.sqrt(left.size * right.size)))
    overlaps.set(key, strength)
    return strength
  }

  const roots = new Map<string, { artist: string; links: string[] }>()
  function describe(track: Track, root = c.origin(track) ?? track) {
    let source = roots.get(root.id)
    if (!source) {
      source = { artist: c.artist(root), links: c.links?.(root) ?? [] }
      roots.set(root.id, source)
    }
    const tags = c.tags(track)
    const sound = c.sound(track)
    return {
      id: track.id, artist: c.artist(track), root: root.id, seed: source.artist, links: source.links,
      tags: tags.length ? tags : c.tags(root),
      sound: sound ?? c.sound(root),
      proxy: !sound && root !== track
    }
  }
  type Style = ReturnType<typeof describe>
  function match(a: Style, b: Style, audioOnlyWeight = 1): number {
    if (a.id === b.id || (a.artist && a.artist === b.artist)) return 1
    const same = a.root === b.root || (a.seed && a.seed === b.seed)
    const tagged = a.tags.length && b.tags.length
    const measured = a.sound && b.sound && Math.min(a.sound.confidence ?? 1, b.sound.confidence ?? 1) >= 0.55
    const sound = measured ? Math.max(-1, Math.min(1, (compare(a.sound, b.sound) - 0.69) * 3.8)) : 0
    if (tagged) {
      if (!a.tags.some(tag => b.tags.includes(tag))) return same ? 0.16 : -0.55 + sound * 0.25
      return 0.82 + sound * 0.18
    }
    if (same) return 0.9
    const related = neighbors.get(a.root)?.has(b.artist) || neighbors.get(b.root)?.has(a.artist)
    // The listener's small playlists and album memberships can connect two
    // seeds even when one has no radio feed. Explicit genre conflicts win.
    const shared = a.links.some(link => b.links.includes(link))
    const link = Math.max(shared ? 0.6 : related ? 0.53 : 0, overlap(a.root, b.root),
      c.together?.(a.seed, b.seed) ?? 0)
    if (c.control401) return link ? link + sound * 0.12 : sound * (a.proxy || b.proxy ? 0.58 : 0.85) * audioOnlyWeight
    // Audio can break ties for transitions. A common tempo alone must never
    // cross STYLE_MATCH or turn two independent scenes into one direction.
    return link ? link + sound * 0.08 : sound * (a.proxy || b.proxy ? 0.06 : 0.12) * audioOnlyWeight
  }

  /** One representative per distinct neighborhood first. Keep other artists
   * as alternatives when the listener has fewer styles than there are slots. */
  function spread(ranked: Track[], limit: number) {
    const styles: Style[] = []
    const distinct: Track[] = [], similar: Track[] = []
    for (const t of ranked) {
      if (distinct.length >= limit) break
      const style = describe(t, t)
      if (styles.some(other => match(style, other) >= STYLE_MATCH)) {
        if (similar.length < limit) similar.push(t)
      } else {
        distinct.push(t)
        styles.push(style)
      }
    }
    return [...distinct, ...similar.slice(0, limit - distinct.length)]
  }

  /** Prefer an underplayed part of this library over a random new genre. */
  function choose(options: Track[], recent: Track[], previous: Track[], weight: (t: Track) => number) {
    const tail = recent.slice(-5).reverse().map(t => describe(t))
    const visited = previous.slice(-3).reverse().map(t => describe(t, t))
    // On pause the playhead stays still. Treat the most recent request as
    // the current direction so a second turn cannot pick its sibling again.
    const recentStyles = [...visited.slice(0, 1), ...tail.slice(0, 1), ...visited.slice(1), ...tail.slice(1, 3)]
    return options.map(t => {
      const style = describe(t, t)
      const distance = tail.reduce((sum, x, i) => sum - match(style, x) * 0.64 ** i, 0)
      const repeat = [...tail, ...visited].some(x => x.root === t.id || x.artist === style.artist || x.seed === style.artist)
      const familiar = visited.reduce((sum, x, i) => sum + Math.max(0, match(style, x)) * 0.65 ** i, 0)
      const last = recentStyles.findIndex(x => match(style, x) >= STYLE_MATCH)
      const age = last < 0 ? recentStyles.length : last
      return { t, age, score: weight(t) + distance * 10 - familiar * 12 - (repeat ? 35 : 0) }
    }).sort((a, b) => b.age - a.age || b.score - a.score).map(x => x.t)
  }
  return { describe, match, choose, spread }
}

/** The same style score is used for fresh candidates and for preloaded songs.
 * The preview cursor advances locally; only real starts spend a course. */
export function stylePlan(net: ReturnType<typeof neighborhood>, input: {
  recent: Track[]
  feedback: Track[]
  rejected: Track[]
  course?: Course
  variety: number
  thematic: boolean
}) {
  const { describe, match } = net
  const tail = input.recent.slice(-10).map(t => describe(t))
  const good = input.feedback.slice(-4).reverse().map(t => describe(t))
  const bad = input.rejected.slice(-3).reverse().map(t => describe(t))
  const target = input.course && describe(input.course.target, input.course.target)
  const from = input.course?.from.map(t => describe(t)) ?? []
  let remaining = input.course?.remaining ?? 0
  const variety = input.variety / 100
  const tolerance = 3.55 - 2.45 * Math.sqrt(variety)
  return {
    advance(t: Track, anchor?: Track, automatic = true) {
      if (tail.at(-1)?.id !== t.id) tail.push(describe(t, anchor))
      if (tail.length > 10) tail.shift()
      if (automatic) remaining--
    },
    score(t: Track, anchor?: Track, keepSound = false) {
      const style = describe(t, anchor)
      const strength = target && remaining > 0 ? Math.min(1, remaining / 4) : 0
      const support = good.reduce((n, x, i) => n + match(style, x) * 0.55 ** i, 0)
      const skipped = bad.reduce((n, x, i) => n + Math.max(0, match(style, x)) * 0.6 ** i, 0)
      // Gradually release continuity after several similar songs. At high
      // variety a change can happen earlier, without forcing a fixed cycle.
      // Fade the last ten positions. A hard five-song cut-off tends to
      // alternate two equal-length blocks forever, starving smaller styles.
      let similar = 0
      // Similar energy alone is weak evidence of repetition when the listener
      // asks for a mood. Artist, seed and genre matches still count in full.
      for (const x of tail) similar = 0.84 * similar + Math.max(0, match(style, x, keepSound ? 0.2 : 1))
      const pressure = Math.max(0, similar - tolerance) * (49 + 18 * variety)
      const overlooked = anchor && style.tags.length && !input.thematic && !bad.length
        ? Math.max(0, 1 - similar) * Math.max(0, (tail.length - 5) / 5) * variety * 75
        : 0
      // When genre metadata is absent, give the next artist room sooner.
      // Reusing a seed is fine after exploring other sources.
      const consecutive = tail.at(-1)?.root === style.root
      const repeated = consecutive ? 12 + 30 * variety : 0
      const repetition = (pressure * (input.thematic ? 0.25 : 1) + repeated) * (1 - 0.85 * strength)
      const fit = target ? match(style, target) : 0
      const returning = Math.max(0, ...from.map(x => match(style, x)))
      const steer = strength * (fit * 78 + (style.root === target?.root ? 15 : 0) - returning * 35)
      return {
        score: (support * (9 - 5 * variety) + overlooked) * (1 - strength) - skipped * 15 - repetition + steer,
        directed: strength > 0 && fit > 0.45
      }
    }
  }
}
