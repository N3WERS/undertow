import type { Track } from '../../shared/types'
import { foldText, performanceKind, recordingMatch, translit } from '../../shared/match'
import { releaseBand } from './era'
import type { FlowSound } from '../../shared/flowSound'

export function reissue(t:Track) {
  return performanceKind(t.title)==='remaster' ||
    /\b(remaster(ed)?|compilation|anthology|greatest hits|best of|anniversary|reissue|collection)\b|сборник|лучшее|ремастер|переиздани/i.test(t.album??'')
}
export interface Recording {
  v:1
  id:string
  artists:string[]
  duration:number|null
  kind:ReturnType<typeof performanceKind>
  original?:string
  edition?:string
  source:'row'|'album'|'library'|'unknown'|'conflict'
  sound?:{source:'player';model:1;features:FlowSound}
}

function key(t:Track) {
  return translit(foldText(t.artist+' '+t.title)).replace(/[^a-z0-9]/g,'')
}
export function recordings(tracks:Track[],year=new Date().getFullYear()){
  const byId=new Map<string,Track[]>(), byName=new Map<string,Track[]>()
  function index(t:Track) {
    if(releaseBand(t.year,year)==null || t.yearSource==='conflict'||reissue(t))return
    const name=key(t)
    for(const [map,id] of [[byId,t.id],[byName,name]] as const) {
      const bucket=map.get(id)??[]
      if(!bucket.some(x=>x.id===t.id && x.year===t.year)) bucket.push(t)
      map.set(id,bucket)
    }
  }
  tracks.forEach(index)
  function read(t:Track, sound?:FlowSound):Recording {
    const edition=releaseBand(t.year,year)==null?undefined:t.year
    const card:Recording={v:1,id:t.id,artists:t.artists?.map(a=>a.name)??[t.artist],duration:t.durationSec,
      kind:performanceKind(t.title), edition,source:edition?'album':'unknown',
      sound:sound && {source:'player',model:1,features:sound}}
    if(t.yearSource==='conflict')return {...card,source:'conflict'}
    const same=(byId.get(t.id)??[]).filter(row=>performanceKind(row.title)===card.kind && row.yearSource!=='album')
    const direct=edition && !reissue(t) && t.yearSource!=='album'
    const values=new Set(same.map(x=>x.year))
    if(direct)values.add(edition)
    if(values.size>1)return {...card,source:'conflict'}
    if(direct) return {...card,source:'row',original:edition}
    // Text alone cannot backdate a new performance. Require the exact credits,
    // a known duration, a unique version and explicit evidence of a reissue.
    const options=(byName.get(key(t))??[]).filter(x=>x.yearSource!=='album' && x.year && (!edition || x.year<edition))
    const match=reissue(t)&&card.kind==='studio' && new Set(options.map(x=>x.year)).size===1 ?
      recordingMatch(t,options):undefined
    const original=same[0]?.year ?? match?.year
    if(original && (!edition||original<=edition)) return {...card,source:'library',original}
    return card
  }
  return {index,read}
}
export function scoringYear(card:Recording,year:number) {
  if(card.source==='conflict')return
  // An old edition is a reliable upper bound. A recent compilation is not.
  return card.original ?? (releaseBand(card.edition,year)===2?card.edition:undefined)
}

/** Process-local cache. One exact album lookup at a time, never on the audio path. */
export class AlbumDates {
  private cache=new Map<string,{until:number;years:Map<string,string>}>()
  private pending=new Map<string,Promise<void>>()
  private pause=0
  private chain=Promise.resolve()
  clear(){
    this.cache.clear()
    this.pending.clear()
    this.pause=0
  }
  year(t:Track) {
    const hit=t.albumId && this.cache.get(t.albumId)
    if(hit && hit.until>Date.now())return hit.years.get(t.id)
  }
  load(id:string, fetch:(key:string)=>Promise<{tracks:Track[];year?:string}>, valid:()=>boolean) {
    if(!/^yt-album:MPR[\w-]+$/.test(id) || (this.cache.get(id)?.until??0)>Date.now())return
    if(this.pending.has(id))return this.pending.get(id)
    if(this.pending.size>=6)return
    const job=this.chain.then(async()=>{
      if(!valid() || Date.now()<this.pause || this.pending.get(id)!==job)return
      const years=new Map<string,string>()
      try {
        const album=await fetch(id)
        for(const row of album.tracks) {
          const value=row.year??album.year
          if(value && row.yearSource!=='conflict' && releaseBand(value,new Date().getFullYear())!=null) years.set(row.id,value)
        }
      } catch {this.pause=Date.now()+60_000}
      if(!valid() || this.pending.get(id)!==job)return
      this.cache.set(id,{years,until:Date.now()+(years.size?86400000:600000)})
      if(this.cache.size>256)this.cache.delete(this.cache.keys().next().value!)
    }).finally(()=>{if(this.pending.get(id)===job)this.pending.delete(id)})
    this.pending.set(id,job)
    this.chain=job
    return job
  }
}
