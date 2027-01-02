import type { Track } from '../../shared/types'
import { DAY } from './ranking'
import { COURSE_CHOICES } from './course'

export type ListeningEvidence = ReturnType<import('../memory').MemoryStore['flowEvidence']>[number]

// Keep the evidence for long-term affinity, but give recent deliberate listens
// a separate, bounded role. A later preview must not refresh an old preference.
export function recentInterest(lastEngaged: number | null | undefined, now: number): number {
  if (!lastEngaged || lastEngaged > now) return 0
  const age = now - lastEngaged
  return age < DAY ? 1 : age < 7 * DAY ? 0.65 : age < 30 * DAY ? 0.3 : 0
}

interface Period {
  dates: Set<string>
  artists: Map<string, Set<string>>
  examples: Map<string, Track>
}

/** Rebuild from local, engaged plays on start/resume. Count distinct days so
 * one long evening cannot teach a habit. Never store this index in a session. */
export function listeningPatterns(
  history: Track[], evidence: ReadonlyMap<string, ListeningEvidence>, artist: (t: Track) => string, now: number
) {
  const periods = new Map<string, Period>()
  const interest = new Map<string, number>()
  const latest: Track[] = []
  function slots(time: Date) {
    const h = time.getHours()
    const part = h < 6 ? 'night' : h < 12 ? 'morning' : h < 18 ? 'day' : 'evening'
    return [part + time.getDay(), part]
  }
  for (const t of history) {
    const play = evidence.get(t.id)
    if (!play?.lastEngaged || play.lastEngaged > now) continue
    const key = artist(t)
    if (!key) continue
    const recent = recentInterest(play.lastEngaged, now)
    interest.set(key, Math.max(recent, interest.get(key) ?? 0))
    if (now - play.lastEngaged < 6 * 3600000) latest.push(t)
    const minutes = play.minutes?.split(',').map(Number) ?? [Math.floor(play.lastEngaged / 60000)]
    for (const minute of minutes) {
      if (!Number.isFinite(minute) || minute * 60000 > now || now - minute * 60000 > 90 * DAY) continue
      const time = new Date(minute * 60000)
      const date = time.toDateString()
      for (const slot of slots(time)) {
        let period = periods.get(slot)
        if (!period) {
          period = { dates: new Set(), artists: new Map(), examples: new Map() }
          periods.set(slot, period)
        }
        period.dates.add(date)
        const days = period.artists.get(key) ?? new Set<string>()
        days.add(date)
        period.artists.set(key, days)
        if (period.examples.size < 60) period.examples.set(t.id, t)
      }
    }
  }
  latest.sort((a,b) => evidence.get(a.id)!.lastEngaged! - evidence.get(b.id)!.lastEngaged!)
  return {
    interest,
    latest: latest.slice(-5),
    at(time: number) {
      const slot = slots(new Date(time)).map(key => periods.get(key)).find(p => p && p.dates.size >= 3)
      return {
        examples: slot ? [...slot.examples.values()] : [],
        affinity(key: string) {
          const days = slot?.artists.get(key)?.size ?? 0
          return days < 2 ? 0 : Math.min(1, days / 4)
        }
      }
    }
  }
}

/** Repeatedly choosing two artists close together can connect sparse feeds.
 * A single party or album play should not turn into a permanent association. */
export function sharedListening(
  history: Track[], evidence: ReadonlyMap<string, ListeningEvidence>, artist: (t: Track) => string
) {
  const times = new Map<string, number[]>()
  for (const t of history) {
    const play = evidence.get(t.id)
    if (!play?.lastEngaged) continue
    const key = artist(t)
    if (!key) continue
    const minutes = play.minutes?.split(',').map(Number) ?? [Math.floor(play.lastEngaged / 60000)]
    times.set(key, [...new Set([...(times.get(key) ?? []), ...minutes])].sort((a,b) => b-a).slice(0,32))
  }
  return (a: string, b: string) => {
    const left = times.get(a), right = times.get(b)
    if (!left || !right) return 0
    let i = 0, j = 0, pairs = 0
    let first = 0, last = 0
    while (i < left.length && j < right.length) {
      const gap = left[i] - right[j]
      if (gap > 25) i++
      else if (gap < -25) j++
      else {
        last = Math.min(left[i++], right[j++])
        if (pairs === 0) first = last
        pairs++
      }
    }
    if (!pairs) return 0
    const ratio = pairs / Math.sqrt(left.length * right.length)
    return first - last < 12*60 ? 0.28 * ratio : Math.min(0.8, 0.4 + 0.5 * ratio)
  }
}

// Replaying a whole album on one day is weaker evidence than coming back to
// the same music on different days. A brief start alone adds no weight.
export function listeningWeight(
  t: Track, play: ListeningEvidence | undefined, choices: number, recent: boolean, now: number
): number {
  const deliberate = Math.min(2, Math.log2(1 + choices))
  if (!play) return deliberate
  const depth = Math.min(1, play.seconds / (Math.max(1, play.days) * (t.durationSec || 180)))
  const support = Math.log2(1 + play.days) * 1.6 + Math.log2(1 + play.finishes)
  const freshness = recent ? 0.65 + 0.7 * recentInterest(play.lastEngaged, now) : 1
  return Math.min(9, deliberate + support * Math.max(depth, play.finishes ? 0.7 : 0) * freshness)
}

// Retain a representative of each taste, including smaller styles late in
// the library. Unknown tags must not collapse unrelated artists into one style.
export function representatives(
  tracks: Track[], artist: (t: Track) => string, tags: (t: Track) => string[],
  weight: (t: Track) => number, limit = 48,
  spread?: (tracks: Track[], limit: number) => Track[]
): Track[] {
  const strongest = new Map<string, { track: Track; weight: number }>()
  for (const track of tracks) {
    const key = artist(track)
    if (!key) continue
    const score = weight(track)
    if ((strongest.get(key)?.weight ?? -Infinity) < score) strongest.set(key, { track, weight: score })
  }
  const ranked = [...strongest.values()].sort((a, b) => b.weight - a.weight)
  const styles = new Set<string>()
  const result = new Set<Track>()
  for (const { track } of ranked) {
    const tag = tags(track)[0]
    if (!tag || styles.has(tag)) continue
    styles.add(tag)
    result.add(track)
    if (result.size === limit) break
  }
  // Reserve room for small untagged groups before truncating a large import.
  if (spread && result.size < limit) {
    const options = [...result, ...ranked.map(item => item.track).filter(t => !tags(t).length)]
    for (const t of spread(options, Math.min(limit, result.size + COURSE_CHOICES))) {
      if (result.size >= limit) break
      result.add(t)
    }
  }
  for (const { track } of ranked) {
    if (result.size === limit) break
    result.add(track)
  }
  return [...result]
}
