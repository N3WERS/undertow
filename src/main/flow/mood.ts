import { requestedMood, type FlowCorrection, type FlowSettings } from '../../shared/flowSettings'
import { confidenceOf, inferredSound, type FlowSound } from '../../shared/flowSound'
import type { FlowMode, Track } from '../../shared/types'
import { similarity } from './ranking'
import { similarity as originalSimilarity } from './control401'

export interface Adjustment {
  kind: FlowCorrection | 'vibe'
  track: Track
  remaining: number
}

interface Control { adjustment?: Adjustment; additional: Adjustment[] }
function axis(kind:Adjustment['kind']) {
  return kind==='old' || kind==='tired' ? kind : 'sound'
}
export function controls(d:Control) {
  return d.adjustment ? [d.adjustment,...d.additional] : d.additional
}
export function adjust(d:Control, change?:Adjustment, clear?:'old'|'sound') {
  const keep=controls(d).filter(x=>change ? axis(x.kind)!==axis(change.kind) : clear && axis(x.kind)!==clear)
  const [main,...rest]=change?[change,...keep]:keep
  d.adjustment=main
  d.additional=rest
}
export function consume(d:Control) {
  const [main,...rest]=controls(d).filter(x=>x.remaining>1).map(x=>({...x,remaining:x.remaining-1}))
  d.adjustment=main
  d.additional=rest
}

type ReadSound = (t: Track) => FlowSound | undefined

/** The meter reports spectral energy, not a probability that a song is
 * energetic. Centre each axis on the listener's reliable range. A tiny or
 * nearly uniform history cannot define that range. Raw measurements, their
 * confidence and the similarity model are left untouched. */
export function moodScale(history: Iterable<FlowSound>) {
  const rows = [...history]
  function axis(field: 'energy' | 'rhythm' | 'dynamics') {
    const values = rows.filter(s => confidenceOf(s, field) >= 0.55 &&
      (!s.provenance?.[field] || s.provenance[field] === 'player'))
      .map(s => s[field]).sort((a,b) => a - b)
    const low = values[Math.floor(values.length * 0.1)]
    const high = values[Math.ceil(values.length * 0.9) - 1]
    if (values.length < 20 || high - low < 0.15) return (x: number) => x
    const middle = (low + high) / 2
    const scale = 0.8 / Math.max(0.35, high - low)
    return (x: number) => Math.min(1, Math.max(0, 0.5 + (x - middle) * scale))
  }
  const energy = axis('energy'), rhythm = axis('rhythm'), dynamics = axis('dynamics')
  const cache = new WeakMap<FlowSound, FlowSound>()
  return (sound?: FlowSound) => {
    if (!sound) return
    let result = cache.get(sound)
    if (!result) {
      result = {...sound, energy:energy(sound.energy), rhythm:rhythm(sound.rhythm), dynamics:dynamics(sound.dynamics)}
      cache.set(sound, result)
    }
    return result
  }
}

/** A short, recency-weighted profile, not a copy of the last track. Missing
 * tempo and conflicting key readings are unknown, not zero BPM or C major. */
export function blendSound(sounds: FlowSound[], decay = 0.74): FlowSound | undefined {
  let total = 0, tempoWeight = 0, confidence = 0
  let color=0, colorWeight=0
  const result: FlowSound = { energy: 0, bass: 0, brightness: 0, rhythm: 0, dynamics: 0, key: -1, bpm: 0 }
  for (let i = sounds.length - 1; i >= 0; i--) {
    const sound = sounds[i]
    const reliability = sound.confidence ?? 1
    if (reliability <= 0) continue
    const weight = decay ** (sounds.length - 1 - i) * reliability
    if(sound.valence!=null && sound.valenceConfidence) {
      const w=decay**(sounds.length-1-i)*sound.valenceConfidence
      color+=sound.valence*w
      colorWeight+=w
    }
    if (!total) result.key = sound.key
    else if (result.key !== sound.key) result.key = -1
    for (const k of ['energy', 'bass', 'brightness', 'rhythm', 'dynamics'] as const) {
      result[k] += sound[k] * weight
    }
    if (sound.bpm) {
      result.bpm += sound.bpm * weight
      tempoWeight += weight
    }
    confidence += reliability * weight
    total += weight
  }
  if (!total) return
  if(colorWeight) {
    result.valence=color/colorWeight
    result.valenceConfidence=Math.min(1,colorWeight/total)
  }
  result.bpm /= tempoWeight || 1
  for (const k of ['energy', 'bass', 'brightness', 'rhythm', 'dynamics'] as const) result[k] /= total
  result.confidence = Math.min(1, confidence / total)
  return result
}

export function artistSounds(tracks: Track[], artist: (t: Track) => string, read: ReadSound) {
  const sources = new Map<string, FlowSound[]>()
  for (const t of tracks) {
    const sound = read(t)
    if (!sound || (sound.confidence ?? 1) < 0.55) continue
    const key = artist(t)
    const group = sources.get(key) ?? []
    if (key && group.length < 6) {
      group.push(sound)
      sources.set(key, group)
    }
  }
  const sounds = new Map<string, FlowSound>()
  for (const [key, group] of sources) {
    if (group.length < 2) continue
    const sound = blendSound(group, 1)!
    // A varied artist is a poor proxy for an unfamiliar recording.
    const consistent = group.every(s => Math.abs(s.energy - sound.energy) < 0.25)
    if (consistent) sounds.set(key, inferredSound(sound, 'artist', 0.38))
  }
  return sounds
}

function samples(tracks: Track[], read: ReadSound) {
  return tracks.flatMap(t => read(t) ?? [])
}

export function moodPlan(input: {
  modern?: boolean
  control401?: boolean
  intent?: Track[]
  feedback: Track[]
  latest: Track[]
  habitual: Track[]
  tuning: FlowSettings
  mode?: FlowMode
  adjustment?: Adjustment
  read: ReadSound
  byArtist?: Map<string, FlowSound>
  artist(t: Track): string
}) {
  const { read, artist, adjustment } = input
  const compare = input.control401 ? originalSimilarity : similarity
  const explicit = requestedMood(input.tuning, input.mode) !== 'any'
  const recent = [...new Map([...input.feedback].reverse().map(t => [t.id, t])).values()].slice(0, 5).reverse()
  const engaged = samples(input.intent ?? recent, read)
  const latest = input.tuning.recent ? samples(input.latest, read) : []
  const habits = input.tuning.clock ? samples(input.habitual, read) : []
  // Keep the most recent coherent branch when two opposing moods alternate.
  function coherent(list:FlowSound[]) {
    if(!input.modern || list.length<3) return list
    const branch=list.filter(x=>Math.abs(x.energy-list.at(-1)!.energy)<0.34)
    if(branch.length>=2)return branch
    return list.slice(0,-1)
  }
  const baseline = engaged.length ? blendSound(coherent(engaged)) : latest.length >= 2 ? blendSound(coherent(latest.slice(-5)))
    : habits.length >= 3 ? blendSound(habits, 1) : undefined
  const held = adjustment && read(adjustment.track)
  const established = (engaged.length >= (input.intent ? 1 : 2) || (!engaged.length && latest.length >= 2)) &&
    (baseline?.confidence ?? 0) >= 0.55
  let remaining = adjustment?.remaining ?? 0
  const inherited = new Map<string, FlowSound>()

  return {
    advance(automatic: boolean) {
      if (automatic) remaining--
    },
    current() {
      return remaining > 0 ? adjustment : undefined
    },
    keepSound() {
      const kind = remaining > 0 ? adjustment?.kind : undefined
      return explicit || kind === 'vibe' || kind === 'tooCalm' || kind === 'tooEnergetic' ||
        (established && kind !== 'mood')
    },
    describe(track: Track, anchor: Track | undefined, previous: Track | undefined) {
      const measured = read(track)
      const nearby = anchor && read(anchor)
      if (anchor && nearby && !inherited.has(anchor.id))
        inherited.set(anchor.id, inferredSound(nearby, 'anchor', 0.32))
      const sound = measured ?? input.byArtist?.get(artist(track)) ?? (anchor && inherited.get(anchor.id))
      const kind = remaining > 0 ? adjustment?.kind : undefined
      const steering = kind === 'tooCalm' || kind === 'tooEnergetic' || kind === 'mood'
      const target = kind === 'vibe' ? held ?? baseline : steering ? undefined
        : baseline ?? ((!input.modern || input.control401) && previous ? read(previous) : undefined)
      const mode: 'calm' | 'energetic' | undefined =
        kind === 'tooCalm' ? 'energetic' : kind === 'tooEnergetic' ? 'calm' : undefined
      const match = compare(sound, target)
      const weight = kind === 'vibe' ? 100 : explicit ? 6 : engaged.length ? 48 : 22
      // Only a confident match justifies a positive bonus. In particular,
      // missing audio stays neutral and must not be described as a match.
      let bonus = (match - 0.5) * weight
      if(input.modern && sound) {
        const desired=steering?held:target
        if(desired?.valence!=null && sound.valence!=null && kind!=='mood') {
          const reliability=Math.min(desired.valenceConfidence??0,sound.valenceConfidence??0)
          bonus+=(0.5-Math.abs(desired.valence-sound.valence))*reliability*(kind==='vibe'?84:30)
        }
        if(mode && held) {
          const shift=(sound.energy-held.energy)*(mode==='calm'?-1:1)
          bonus+=Math.max(-1,Math.min(1,shift*3))*30*Math.min(confidenceOf(held,'energy'),confidenceOf(sound,'energy'))
        }
        if(target && !explicit && !steering && (established||kind==='vibe')) {
          const delta=Math.abs(target.energy-sound.energy)
          bonus+=(0.24-delta)*Math.min(confidenceOf(sound,'energy'),confidenceOf(target,'energy'))*90
        }
      }
      if (kind === 'mood' && held) bonus -= Math.max(0, compare(sound, held) - 0.64) * 100
      return { sound, target, bonus, mode }
    }
  }
}
