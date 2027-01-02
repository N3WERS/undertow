import type { FlowSettings } from '../../shared/flowSettings'
import type { Track } from '../../shared/types'
import type { ListeningEvidence } from './profile'

type Band = 0 | 1 | 2
type Mix = [number, number, number]

export function releaseBand(year: string | undefined, currentYear: number): Band | undefined {
  if (!year || !/^(19|20)\d{2}$/.test(year)) return
  const age = currentYear - Number(year)
  if (age < 0) return
  return age < 3 ? 0 : age <= 7 ? 1 : 2
}

/** One vote per engaged recording, with a small bonus for returns on other days.
 * A large import or playing a single favourite on repeat cannot set the mix. */
export function releaseTaste(history: Track[], evidence: ReadonlyMap<string, ListeningEvidence>, year: number): Mix {
  const count: Mix = [0, 0, 0]
  for (const t of history) {
    const band = releaseBand(t.year, year)
    const play = evidence.get(t.id)
    if (band != null && play?.lastEngaged) count[band] += Math.min(1.5, 0.75 + 0.25 * play.days)
  }
  return count
}

/** Aim for proportions among dated recommendations. No hard filter, and no
 * invented dates for unknown releases. The cursor is local to this ranking pass. */
export function releasePlan(
  preference: FlowSettings['freshness'], history: Track[], taste: Mix = [0, 0, 0],
  year = new Date().getFullYear(), played?: number[]
) {
  const base: Mix = [0.5, 0.3, 0.2]
  const total = taste[0] + taste[1] + taste[2]
  const blend = Math.min(0.35, total / 60)
  const target = preference === 'fresh' ? [0.8, 0.15, 0.05]
    : preference === 'classic' ? [0.1, 0.2, 0.7]
    : base.map((share, i) => share * (1 - blend) + blend * taste[i] / Math.max(1, total))
  const recent: Band[] = []
  const counts: Mix = [0, 0, 0]
  function add(band: Band) {
    recent.push(band)
    counts[band]++
    if (recent.length > (played ? 10 : 9)) counts[recent.shift()!]--
  }
  function advance(t:Track) {
    const band=releaseBand(t.year,year)
    if (band!=null) add(band)
  }
  if(played) for(const band of played.slice(-10)) {if(band===0||band===1||band===2)add(band)}
  history.forEach(advance)
  return {
    advance,
    score(t: Track, newer = false) {
      const band = releaseBand(t.year, year)
      if (band == null) return 0
      if (newer) return [42, 4, -52][band]
      if (preference === 'any') return 0
      const dropping=played && recent.length===10
      const deficit = Math.min(10,recent.length + 1) * target[band] - counts[band] + Number(!!dropping&&recent[0]===band)
      const balance = Math.max(-1, Math.min(1, deficit)) * 22
      const streak = band === 2 && recent.at(-1) === 2 && preference !== 'classic'
      const opening=played && preference==='fresh' && recent.length<3 && band===0?18:0
      return balance + (target[band] - 1 / 3) * 22 - (streak ? played?64:15 : 0)+opening
    }
  }
}
