import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track, FlowRoute } from '../../shared/types'
import { recordingMatch, performanceKind } from '../../shared/match.ts'
import { settings } from '../../shared/flowSettings.ts'
import { activity, outcome, restoreActivity, started, select, summary, influence } from './activity.ts'
import { adjust, consume, controls, moodPlan, type Adjustment } from './mood.ts'
import { AlbumDates, recordings, scoringYear } from './recording.ts'
import { assess, due, overlap } from './rotation.ts'
import { selectAnchors } from './anchors.ts'
import { releasePlan } from './era.ts'

const track=(id:string,year?:string):Track=>({id:'yt:'+id,title:'Song '+id,artist:'Artist '+id,kind:'song',
  durationSec:180,playable:true,provider:'youtube',year})
const sample=track('river','2008')
test('Flow 4 / original and edition stay separate, matching abstains on conflicts',()=>{
  const index=recordings([sample],2026)
  const copy={...sample,id:'yt:new',album:'Greatest Hits',year:'2026',yearSource:'album' as const}
  assert.equal(index.read(copy).original,'2008')
  assert.equal(copy.year,'2026')
  assert.equal(index.read(copy).edition,'2026')
  assert.equal(index.read({...copy,title:sample.title+' (Live)'}).original,undefined)
  assert.equal(index.read({...sample,id:'yt:cover',artist:'Other',title:'River (Cover)',year:'2025'}).original,'2025')
  assert.equal(index.read({...sample,year:'2025'}).source,'conflict')
  assert.equal(scoringYear(index.read(track('future','2027')),2026),undefined)
  assert.equal(index.read({...sample,yearSource:'conflict'}).original,undefined)
  assert.equal(recordingMatch(sample,[sample,{...sample,id:'duplicate'}]),undefined)
  assert.equal(recordingMatch(sample,[{...sample,durationSec:188}]),undefined)
  assert.equal(recordingMatch(sample,[{...sample,artist:'Artist river, Guest'}]),undefined)
  assert.equal(recordingMatch({artist:'Кино',title:'Лето',durationSec:180},
    [{id:'a',artist:'Kino',title:'Leto',durationSec:180}])?.id,'a')
  assert.equal(performanceKind('Концерт № 1 для фортепиано'),'studio')
  assert.equal(performanceKind('Кавер'),'studio')
  for(const word of ['cover','live','acoustic','remix','sped up','remastered'])
    assert.notEqual(performanceKind('Test ('+word+')'),'studio')
})
test('Flow 4 / exact album cache, coalescing, failures, reset and late results',async()=>{
  const cache=new AlbumDates()
  const t={...sample,albumId:'yt-album:MPRtest'}
  let calls=0
  const get=async()=>{calls++;return {tracks:[t],year:'2008'}}
  await Promise.all([cache.load(t.albumId,get,()=>true),cache.load(t.albumId,get,()=>true)])
  assert.equal(calls,1)
  assert.equal(cache.year(t),'2008')
  assert.equal(cache.year({...t,id:'yt:unrelated'}),undefined)
  cache.clear()
  const result=cache.load(t.albumId,get,()=>true)
  cache.clear()
  await result
  assert.equal(cache.year(t),undefined)
  await cache.load(t.albumId,async()=>{throw Error('429')},()=>true)
  await cache.load(t.albumId,get,()=>true)
  assert.equal(calls,1)
})
test('Flow 4 / corrections use independent axes and only consume six automatic starts',()=>{
  const d:{adjustment?:Adjustment;additional:Adjustment[]}={additional:[]}
  const change=(kind:Adjustment['kind'])=>adjust(d,{track:sample,kind,remaining:6})
  change('vibe')
  consume(d)
  change('old')
  change('tired')
  assert.deepEqual(controls(d).map(x=>x.kind),['tired','old','vibe'])
  change('tooCalm')
  change('tooEnergetic')
  assert.deepEqual(controls(d).map(x=>x.kind),['tooEnergetic','tired','old'])
  adjust(d,undefined,'sound')
  assert.deepEqual(controls(d).map(x=>x.kind),['tired','old'])
  for(let i=0;i<6;i++)consume(d)
  assert.deepEqual(controls(d),[])
})
test('Flow 4 / real rolling window ignores unknown dates, any year is neutral',()=>{
  const fresh=track('new','2026')
  const history=[0,0,0,0,0,0,1,1,1,2]
  const normal=releasePlan('auto',[],undefined,2026,history)
  normal.advance(track('unknown'))
  assert.ok(normal.score(sample)<normal.score(fresh))
  assert.equal(normal.score(track('unknown')),0)
  const any=releasePlan('any',[],undefined,2026,history)
  assert.equal(any.score(fresh),any.score(sample))
  assert.ok(any.score(fresh,true)>any.score(sample,true))
})
test('Flow 4 / no fabricated new releases, manual first, no cold import as current mood',()=>{
  const now=Date.now()
  const likes=Array.from({length:600},(_,i)=>({...track('solo'+i,'2001'),artist:'One artist'}))
  const result=selectAnchors({likes,history:[],manual:[sample],likedAt:Object.fromEntries(likes.map(t=>[t.id,now])),
    budget:{recent:true,fresh:t=>t.year==='2026',fit:()=>0},now})
  assert.equal(result.anchors[0].track.id,sample.id)
  assert.equal(result.anchors.length,12)
  assert.ok(!result.anchors.some(a=>['recent','session','release'].includes(a.role)))
})
test('Flow 4 / rotation separates fatigue and sustained success, and ignores manual plays',()=>{
  const a=activity('B')
  for(let i=0;i<8;i++){
    const id=i%2?'good':'weak'
    const play=started(a,'auto',{seed:id,anchorId:id},'t'+i,'t'+i,false)!
    outcome(a,play.track,i%2?'completed':'skipped',i%2?178:4,play.playId)
  }
  started(a,'auto',{seed:'good',anchorId:'good'},'outside','outside',true)
  assert.equal(influence(a,'good').starts,4)
  const good=assess(a,'auto','good',16,0)
  assert.ok(good.fatigue>0)
  assert.ok(good.utility>assess(a,'auto','weak',16,0).utility)
  assert.ok(good.utility>assess(a,'auto','good',16,1).utility)
  assert.equal(overlap(['1','2','3'],['1','1','4']),0.5)
  assert.ok(!due('core',6,'starts')&&due('recent',6,'starts')&&due('core',36,'starts'))
})
test('Flow 4 / snapshot and metrics do not leak identifiers or count failed starts as skips',()=>{
  const a=activity('B',true)
  for(let i=0;i<220;i++){
    const route:FlowRoute={seed:'private',sourceId:'sensitive',anchorId:'private'}
    select(a,route,'auto',settings(),40,4,[])
    const p=started(a,'auto',route,'secret','secret',false,'id'+i)!
    assert.equal(started(a,'auto',route,'secret','secret',false,p.playId),undefined)
    assert.ok(outcome(a,'secret',i%2?'failed':'completed',8,p.playId))
    assert.ok(!outcome(a,'secret','skipped',8,p.playId))
  }
  assert.equal(a.decisions.length,200)
  assert.equal(summary(a).known,110)
  assert.equal(summary(a).early,0)
  assert.doesNotMatch(JSON.stringify(summary(a)),/private|secret|sensitive/)
  assert.equal(restoreActivity({...a,v:5} as unknown as typeof a).variant,'A')
})
test('Flow 4 / alternating states keep the latest coherent direction, no energy proxy for colour',()=>{
  const list=['a','b','c','d'].map(x=>track(x))
  const plan=moodPlan({modern:true,tuning:settings(),feedback:list,latest:[],habitual:[],artist:t=>t.artist,
    read:t=>({energy:list.indexOf(t)%2?0.9:0.1,rhythm:0.8,dynamics:0.8,brightness:0.6,bass:0.4,key:2,bpm:140})})
  const result=plan.describe(list[1],undefined,undefined)
  assert.ok(result.target!.energy>0.85)
  assert.equal(result.target?.valence,undefined)
})
