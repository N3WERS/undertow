import type { Track } from '../../shared/types'
import {confidenceOf, type FlowSound} from '../../shared/flowSound'

/** Session evidence only. A single deliberate choice takes effect immediately.
 * Passive plays must agree across three distinct recordings before steering. */
export interface Intent {
  focus: Track[]
  passive: Track[]
  cautiousUntil: number
}

export function emptyIntent(): Intent {
  return {focus:[], passive:[], cautiousUntil:0}
}

export function chooseIntent(t: Track): Intent {
  return {...emptyIntent(), focus:[t]}
}

export function passiveIntent(state: Intent, track: Track, read: (t: Track) => FlowSound | undefined,
  identity: (t: Track) => string): Intent {
  const sound = read(track)
  if (!sound || confidenceOf(sound,'energy') < 0.55) return state
  const passive = state.passive.filter(other => {
    if (identity(track) === identity(other)) return false
    const sample = read(other)
    if (!sample || confidenceOf(sample,'energy') < 0.55 || Math.abs(sample.energy - sound.energy) > 0.22) return false
    if ((sample.valenceConfidence ?? 0) >= 0.55 && (sound.valenceConfidence ?? 0) >= 0.55 &&
        sample.valence != null && sound.valence != null && Math.abs(sample.valence - sound.valence) > 0.25) return false
    return true
  })
  passive.push(track)
  return passive.length < 3 ? {...state, passive} : {...state, focus:passive, passive:[]}
}
