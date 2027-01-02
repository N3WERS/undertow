import type { Track } from '../../shared/types'
import { foldText, recordingMatch, translit } from '../../shared/match'
import { confidenceOf, inferredSound, type FlowSound } from '../../shared/flowSound'
import { blendSound } from './mood'

const normalize = (s: string) => translit(foldText(s)).replace(/[^a-z0-9]/g, '')
const key = (t: Track) => normalize(t.artist) + '/' + normalize(t.title)
const credits = (t: Track) => (t.artists?.length ? t.artists.map(a => a.name) : [t.artist]).map(normalize).sort().join('/')

/** The index contains only local measurements. Never turn an inference into a new measurement. */
export function soundLibrary(library: Track[], measured: ReadonlyMap<string, FlowSound>) {
  const sources = new Map<string, Map<string, Track>>()
  const cache = new Map<string, FlowSound | undefined>()
  function add(track: Track) {
    if (!measured.has(track.id) || !track.durationSec) return
    const name = key(track)
    let rows = sources.get(name)
    if (!rows) sources.set(name, rows = new Map())
    rows.set(track.id, track)
    cache.clear()
  }
  library.forEach(add)
  function read(track: Track) {
    const direct = measured.get(track.id)
    if (direct || !sources.size || !track.durationSec) return direct
    if (cache.has(track.id)) return cache.get(track.id)
    const rows = sources.get(key(track))
    let result: FlowSound | undefined
    if (rows) {
      const match = recordingMatch(track, [...rows.values()].filter(t =>
        t.provider !== track.provider && credits(t) === credits(track)))
      const source = match && measured.get(match.id)
      if (source) result = inferredSound(source, 'recording', 0.9)
    }
    if (cache.size >= 3000) cache.delete(cache.keys().next().value!)
    cache.set(track.id, result)
    return result
  }
  return {add, read}
}

interface Feed {
  id: string
  tracks: Track[]
  anchor?: Track
  source: 'track' | 'artist'
}

/** A homogeneous neighborhood is weak evidence. Separate catalogs may
 * corroborate it. Multiple radio feeds of one provider count as one vote. */
export function neighborSounds(pools: Feed[], read: (track: Track) => FlowSound | undefined) {
  const candidates = new Map<string, Map<string, FlowSound[]>>()
  const consistent = (sounds: FlowSound[]) => {
    const energy = sounds.map(x => x.energy)
    const rhythm = sounds.map(x => x.rhythm)
    return Math.max(...energy) - Math.min(...energy) <= 0.28 &&
      Math.max(...rhythm) - Math.min(...rhythm) <= 0.34
  }
  for (const pool of pools) {
    const unique = new Map<string, FlowSound>()
    for (const t of pool.tracks) {
      const s = read(t)
      if (s && confidenceOf(s,'energy') >= 0.55 && confidenceOf(s,'rhythm') >= 0.55)
        unique.set(key(t),s)
      if (unique.size === 12) break
    }
    const sounds = [...unique.values()]
    if (sounds.length < 3 || !consistent(sounds)) continue
    const sound = blendSound(sounds,1)
    if (!sound) continue
    // Emotion requires its own observations. One colored example cannot label a feed.
    const colored = sounds.filter(x => confidenceOf(x,'valence') >= 0.55).map(x => x.valence!)
    if (colored.length < 3 || Math.max(...colored) - Math.min(...colored) > 0.25) {
      delete sound.valence
      delete sound.valenceConfidence
    }
    const family = pool.anchor ? pool.anchor.provider + ':radio' : pool.source + ':' + pool.id.split(':')[0]
    for (const t of pool.tracks) {
      if (read(t)) continue
      let groups = candidates.get(t.id)
      if (!groups) candidates.set(t.id, groups = new Map())
      const group = groups.get(family) ?? []
      group.push(sound)
      groups.set(family, group)
    }
  }
  const inferred = new Map<string, FlowSound>()
  for (const [id, groups] of candidates) {
    const votes = [...groups.values()].map(group => blendSound(group,1)!)
    if (!consistent([...groups.values()].flat())) continue
    const blend = blendSound(votes,1)!
    const colors = votes.flatMap(x => x.valence ?? [])
    if (colors.length !== votes.length || Math.max(...colors) - Math.min(...colors) > 0.25) {
      delete blend.valence
      delete blend.valenceConfidence
    }
    inferred.set(id,inferredSound(blend,'neighbors',groups.size >= 2 ? 0.6 : 0.42))
  }
  return inferred
}
