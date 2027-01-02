import { randomUUID } from 'node:crypto'
import type { FlowInfluence, FlowListenAction, FlowMode, FlowRoute, FlowSkipReason } from '../../shared/types'
import type { FlowSettings } from '../../shared/flowSettings'

export type Variant = 'A' | 'B'
export function switches(variant: Variant) {
  const b = variant === 'B'
  const flag = (key: string) => b && process.env['UNDERTOW_FLOW_' + key] !== '0'
  return { quotas: b && process.env.UNDERTOW_FLOW_QUOTAS==='1', rotation: flag('ROTATION'), dates: flag('DATES'),
    mood: flag('MOOD'), transitions: flag('TRANSITIONS'), external: false }
}
export type Factors = { candidate: number; score: number; priority?:number; mood: number; age: number; source: number; repeats: number; confidence: number }
interface Decision {
  id: number
  queue: number
  mode: FlowMode
  mood: FlowSettings['mood']
  age: FlowSettings['freshness']
  considered: number
  eligible: number
  top: Factors[]
  shadow?: number
  state: 'selected' | 'displaced' | 'started' | 'failed'
}
export interface Play {
  playId: string
  decision?: number
  queue: number
  mode: FlowMode
  track: string
  original: string
  anchor?: string
  manual: boolean
  at: number
  outcome?: FlowListenAction | 'undone'
  reason?: FlowSkipReason
  seconds?: number
  liked?: boolean
  returned?: boolean
  band?: number
  before?: number
  candidatesBefore?: number
  reliableBefore?: number
  length?: number
  artist?: number
  participants?: string[]
  genre?: string
  mood?: FlowSettings['mood']
  energy?: number
  rhythm?: number
  dynamics?: number
  valence?: number
  year?: number
  newTrack?: boolean
  ordinal: number
}
export interface Activity {
  v: 4
  control401?: boolean
  variant: Variant
  sessionId: string
  revision: number
  queue: number
  serial: number
  automatic: number
  plays: Play[]
  debug: boolean
  decisions: Decision[]
  errors: number
  displaced: number
  interruptions: number
  additions: number
  reviews: { at: number; reason: string; changed: number }[]
  rating?: { first: number; overall: number }
}

export function activity(variant: Variant, debug = false): Activity {
  return { v: 4, variant, sessionId: randomUUID(), revision: 0, queue: 0, serial: 0, automatic: 0,
    plays: [], debug, decisions: [], errors: 0, displaced: 0, interruptions: 0, additions: 0, reviews: [] }
}

export function restoreActivity(value?: Activity) {
  if (value?.v !== 4 || !Array.isArray(value.plays) || !Array.isArray(value.decisions) ||
      !Array.isArray(value.reviews) || !['A','B'].includes(value.variant)) return activity('A')
  return value
}
export function select(a: Activity, route: FlowRoute, mode: FlowMode, tuning: FlowSettings,
    considered: number, eligible: number, top: Factors[], shadow?: number) {
  route.decision = ++a.serial
  if (!a.debug) return
  a.decisions.push({id:a.serial, mode, mood:tuning.mood, age:tuning.freshness, queue:a.queue+1,
    considered, eligible, top, shadow, state:'selected'})
  if (a.decisions.length>200) a.decisions.shift()
}

export function mark(a: Activity, route: FlowRoute | undefined, state: Decision['state']) {
  if (!route?.decision) return
  const decision = a.decisions.find(d=>d.id===route.decision)
  if (decision && decision.state !== 'started') decision.state=state
}

export function started(a: Activity, mode: FlowMode, route: FlowRoute | undefined,
  track: string, original: string, manual: boolean, playId = randomUUID() as string) {
  if (a.plays.some(p=>p.playId===playId)) return
  if (!manual) {
    a.automatic++
    mark(a,route,'started')
  }
  const play: Play = {playId, queue:a.queue, mode, track, original, manual, at:Date.now(), ordinal:a.automatic,
    anchor:manual?undefined:route?.anchorId, decision:manual?undefined:route?.decision}
  a.plays.push(play)
  if(a.plays.length>1000) a.plays.shift()
  return play
}

export function outcome(a: Activity, id: string, action: FlowListenAction, seconds: number,
  playId?: string, reason?: FlowSkipReason) {
  const play=a.plays.slice().reverse().find(p=>playId?p.playId===playId:p.track===id)
  // Older sessions can lack a play id. Never match a stale explicit event by track.
  if (!play) return !playId
  if ((play.outcome && (playId || play.outcome!=='undone')) || (play.track!==id && play.original!==id)) return false
  Object.assign(play,{outcome:action,seconds,reason})
  return true
}

export function influence(a: Activity, id: string): FlowInfluence {
  const stats: FlowInfluence = {starts:0,recent:0,latest:0,completed:0,early:0,likes:0,returns:0}
  for (const p of a.plays) {
    if(p.anchor!==id || p.manual) continue
    stats.starts++
    if (p.ordinal>a.automatic-20) stats.recent++
    if (p.ordinal>a.automatic-10) stats.latest++
    stats.lastAt=p.at
    if (p.outcome==='completed') stats.completed++
    if (p.outcome==='skipped' && (p.seconds??0)<20) stats.early++
    if (p.liked) stats.likes++
    if (p.returned) stats.returns++
    if (p.liked || p.returned || p.outcome==='completed') stats.lastSuccess=p.ordinal
  }
  return stats
}

/** A measured change in the requested direction is distinct from listener approval. */
function corrected(reason: FlowSkipReason, from: Play, to: Play): boolean | undefined {
  if (to.outcome === 'skipped') return false
  if (to.outcome !== 'completed' && to.outcome !== 'partial') return
  switch (reason) {
    case 'tired':
      if (from.participants?.length && to.participants?.length)
        return !from.participants.some(name => to.participants!.includes(name))
      if (from.artist != null && to.artist != null) return from.artist !== to.artist
      return
    case 'old':
      if (from.year && to.year) return to.year > from.year
      if (from.band != null && to.band != null) return to.band < from.band
      return
    case 'tooCalm':
    case 'tooEnergetic':
      if (from.energy == null || to.energy == null) return
      return (to.energy - from.energy) * (reason === 'tooCalm' ? 1 : -1) >= 0.1
    case 'genre':
      if (from.genre && to.genre) return from.genre !== to.genre
      return
    case 'mood':
      if (from.mood === 'calm' && to.energy != null) return to.energy < 0.5
      if (from.mood === 'energetic' && to.energy != null) return to.energy > 0.5
      if (from.mood === 'melancholy' && to.valence != null) return to.valence < 0.5
      if (from.mood === 'atmosphere' && to.rhythm != null && to.dynamics != null)
        return to.rhythm < 0.5 && to.dynamics < 0.5
      return
    case 'other':
      return to.liked || to.returned || undefined
  }
}

export function measures(a:Activity) {
  const starts=a.plays.filter(p=>!p.manual)
  const known=starts.filter(p=>p.outcome && ['skipped','partial','completed'].includes(p.outcome))
  const corrections:Record<string,{attempts:number;hit:number;confirmed:number;pending:number;unknown:number;miss:number}>={}
  for(const [i,p] of starts.entries()) if(p.reason && p.outcome==='skipped'){
    const reason = p.reason
    const result=corrections[reason]??={attempts:0,hit:0,confirmed:0,pending:0,unknown:0,miss:0}
    const next=starts.slice(i+1,i+3)
    const changes = next.map(t => corrected(reason, p, t))
    if (changes.includes(true)) {
      result.hit++
      if (next.some((t,j) => changes[j] && (t.liked || t.returned))) result.confirmed++
    } else if (next.length < 2 || next.some(t => !t.outcome)) result.pending++
    else if (changes.includes(undefined)) result.unknown++
    else result.miss++
    result.attempts++
  }
  const last=starts.slice(-20)
  const peak=(key:'artist'|'anchor')=>Math.max(0,...last.map(p=>p[key]!=null ? last.filter(x=>x[key]===p[key]).length:0))
  const discoveries=starts.filter(p=>p.newTrack)
  const mature=discoveries.filter(p=>Date.now()-p.at>=7*86400000)
  return {starts:starts.length,known:known.length,early:known.filter(p=>p.outcome==='skipped' && (p.seconds??0)<20).length,
    measuredBefore:starts.filter(p => (p.before ?? 0) >= 0.55).length,
    candidatesBefore:starts.reduce((total,p)=>total+(p.candidatesBefore??0),0),
    reliableBefore:starts.reduce((total,p)=>total+(p.reliableBefore??0),0),
    weakBefore:starts.filter(p => p.before && p.before < 0.55).length,
    corrections,unknown:starts.filter(p=>p.band==null).length,oldPairs:starts.filter((p,i)=>p.band===2 && starts[i-1]?.band===2).length,
    oldComplaints:starts.filter(p=>p.reason==='old').length,
    discoveries:discoveries.length,mature:mature.length,converted:mature.filter(p=>p.liked||p.returned).length,
    last20:last.length,peakSource:peak('anchor'),peakArtist:peak('artist'),artists:new Set(last.map(x=>x.artist)).size}
}

// Only numeric aggregates leave the diagnostics panel. No provider ids, names or URLs.
export function summary(a: Activity) {
  const auto=a.plays.filter(p=>!p.manual)
  const known=auto.filter(p=>p.outcome && ['skipped','partial','completed'].includes(p.outcome))
  const observed=a.decisions.filter(d=>d.shadow!==undefined)
  return {version:a.v, formula:a.control401?'4.0.1-control':a.variant==='B'?'4.0.1':'3.0', switches:switches(a.variant),
    decisions:a.decisions.length, considered:a.decisions.reduce((n,d)=>n+d.considered,0),
    eligible:a.decisions.reduce((n,d)=>n+d.eligible,0), noAlternative:a.decisions.filter(d=>d.eligible<2).length,
    shadow:observed.length, different:observed.filter(d=>d.shadow!==d.top[0]?.candidate).length,
    ...measures(a),
    completed:known.filter(p=>p.outcome==='completed').length, manual:a.plays.length-auto.length,
    displaced:a.displaced, errors:a.errors, interruptions:a.interruptions, additions:a.additions,
    withAnchor:auto.filter(p=>p.anchor).length, sources:new Set(auto.map(p=>p.anchor).filter(Boolean)).size,
    replacements:a.reviews.reduce((n,r)=>n+r.changed,0), rating:a.rating}
}
