import type { Track } from '../../shared/types'
import { confidenceOf, type FlowSound } from '../../shared/flowSound'
import { releaseBand } from './era'
import type { ListeningEvidence } from './profile'

/** Treat 20 or more likes in any one-minute window as a batch, including a minute boundary. */
export function importedLikes(times: Record<string, number>) {
  const sorted = Object.entries(times).filter(([,at]) => Number.isFinite(at) && at>0).sort((a,b)=>a[1]-b[1])
  const batch = new Set<string>()
  let left = 0, marked = 0
  for (let right=0; right<sorted.length; right++) {
    while (sorted[right][1]-sorted[left][1]>=60000) left++
    if (right-left<19) continue
    for (marked=Math.max(left,marked); marked<=right; marked++) batch.add(sorted[marked][0])
  }
  return batch
}

interface Inputs {
  tracks: Track[]
  likedAt: Record<string,number>
  likes: ReadonlySet<string>
  evidence: ReadonlyMap<string,ListeningEvidence>
  choices: ReadonlyMap<string,number>
  key(t: Track): string
  tags(t: Track): string[]
  artist(t: Track): string
  sound(t: Track): FlowSound | undefined
  year(t: Track): string | undefined
  discovery(key: string): {returned?:boolean} | undefined
  now: number
}

const axes = ['energy','rhythm','brightness'] as const
const axis = () => ({sum:0, weight:0, count:0})
function profile() {
  return {count:0, energy:axis(), rhythm:axis(), brightness:axis(), age:axis(), novelty:axis()}
}
function vote(a: ReturnType<typeof axis>, value: number, weight: number) {
  a.sum += (value - 0.5) * 2 * weight
  a.weight += weight
  a.count++
}
function fit(a: ReturnType<typeof axis>, value:number) {
  return a.count>=2 ? (value-0.5)*2*a.sum/Math.max(3,a.weight) : 0
}

/** Rebuild from local evidence on start/resume. A recording has one vote in its primary
 * direction, independent of how many copies and automatic plays are in the history. */
export function interestProfiles(input: Inputs) {
  const batch = importedLikes(input.likedAt)
  const currentYear = new Date(input.now).getFullYear()
  const {tags,artist} = input
  const direction = (t: Track) => {
    const genre = tags(t)[0]
    const name = artist(t)
    return genre ? 'g:'+genre : name ? 'a:'+name : ''
  }
  const unique = new Map<string,{t:Track; weight:number; novel?:boolean}>()
  for (const t of input.tracks) {
    const key = input.key(t)
    if (!key) continue
    const play = input.evidence.get(t.id)
    const like = input.likes.has(t.id) && !batch.has(t.id) && input.likedAt[t.id]>0 && input.likedAt[t.id]<=input.now
    const repeat = (input.choices.get(t.id) ?? 0)>=2
    const regular = play && play.days>=2 && play.seconds>=60 && play.finishes>0
    const discovery = input.discovery(key)
    const weight = discovery?.returned ? 2 : repeat ? 1.5 : like ? 1 : regular ? 0.5 : 0
    if (weight <= (unique.get(key)?.weight ?? 0)) continue
    // A library like alone tells us nothing about the listener's appetite for discoveries.
    const novel = discovery && (like || repeat || discovery.returned) ? true : repeat && !discovery ? false : undefined
    unique.set(key,{t,weight,novel})
  }
  const all = new Map<string,ReturnType<typeof profile>>()
  for (const {t,weight,novel} of unique.values()) {
    const id = direction(t)
    if (!id) continue
    const p = all.get(id) ?? profile()
    all.set(id,p)
    p.count++
    const sound = input.sound(t)
    if (sound) for (const field of axes) {
      const confidence = confidenceOf(sound,field)
      if (confidence>=0.55) vote(p[field],sound[field],weight*confidence)
    }
    const band = releaseBand(input.year(t),currentYear)
    if (band!=null) vote(p.age,band/2,weight)
    if (novel!=null) vote(p.novelty,Number(novel),weight)
  }
  for (const [id,p] of all) if (p.count<3) all.delete(id)
  return {
    size:all.size,
    score(t:Track, sound:FlowSound|undefined, novel:boolean, allowSound:boolean, autoAge:boolean) {
      const p = all.get(direction(t))
      if (!p) return 0
      let score = 2*fit(p.novelty,Number(novel))
      if (sound && allowSound)
        for (const field of axes) score += 2*fit(p[field],sound[field])*confidenceOf(sound,field)
      const band = autoAge ? releaseBand(t.year,currentYear) : undefined
      if (band!=null) score += 2*fit(p.age,band/2)
      return score
    }
  }
}
