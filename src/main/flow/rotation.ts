import type { FlowAnchor, FlowMode } from '../../shared/types'
import type { Activity, Play } from './activity'

export type ReviewReason = 'starts'|'reaction'|'age'|'skips'|'mood'|'empty'|'refresh'
export function due(role: FlowAnchor['role'], n: number, why: ReviewReason) {
  if (role==='manual') return false
  if(why==='refresh' || why==='empty' || why==='skips') return true
  if(why==='reaction') return role==='session'||role==='recent'||role==='adjacent'
  if(why==='age') return role==='release'||role==='forgotten'||role==='adjacent'
  if(why==='mood') return role==='recent'||role==='session'
  if(!n) return false
  if(role==='core'||role==='top'||role==='like') return n%36===0
  if(role==='release') return n%12===0
  if(role==='forgotten'||role==='adjacent'||role==='unexpected') return n%10===0
  return n%6===0
}

export function overlap(left: string[], right: string[]) {
  const keys=new Set(left.slice(0,20))
  const other=new Set(right.slice(0,20))
  let common=0
  for (const key of keys) if(other.has(key)) common++
  return common/Math.max(1,Math.min(keys.size,other.size))
}

function reward(p:Play) {
  if(p.returned || p.liked) return 1
  if(p.outcome==='completed') return 0.8
  if(p.outcome==='skipped') return (p.seconds??0)<20?-1:-0.35
  if(p.outcome==='partial') return 0
}

/** Estimate usefulness independently of how often the scheduler issued a track.
 * A neutral source with no starts gets two review intervals before retirement. */
export function assess(a:Activity, mode:FlowMode, id:string, available:number, shared:number, since=0) {
  const pool=a.plays.filter(p=>!p.manual && p.mode===mode && reward(p)!=null).slice(-60)
  const prior=pool.reduce((sum,p)=>sum+reward(p)!,0)/(pool.length+4)
  const mine=pool.filter(p=>p.anchor===id)
  const posterior=(mine.reduce((sum,p)=>sum+reward(p)!,0)+4*prior)/(mine.length+4)
  const recent=a.plays.filter(p=>!p.manual && p.ordinal>a.automatic-8 && p.anchor===id).length
  const last=mine.filter(p=>reward(p)!>0).at(-1)?.ordinal??since
  const stale=Math.max(0,Math.min(1,(a.automatic-last-12)/12))
  const failure=mine.slice(-2).filter(p=>reward(p)!<0).length
  const fatigue=recent>=2?0.35*(recent-1):0
  const utility=posterior-prior + Math.min(0.35,mine.length*0.1) - 0.45*failure -
    0.7*shared - 0.55*stale - fatigue - (available===0?2:available<3?0.4:0)
  return {utility,posterior,fatigue,stale,failure}
}
