import test from 'node:test'
import assert from 'node:assert/strict'
import { settings } from '../../shared/flowSettings.ts'
import { LocalModel } from './learning.ts'
import { importedLikes, interestProfiles } from './interests.ts'
import { rank, type Candidate } from './ranking.ts'
import type { Track } from '../../shared/types'

const track = (id: string): Track => ({id, title:'Song '+id, artist:'Artist '+id, kind:'song',
  durationSec:180, playable:true, provider:'youtube'})

test('Flow 4.0.1 / separate preferences for sound, age and novelty need independent evidence', () => {
  const now=Date.UTC(2026,1,1)
  const sound=(x:number)=>({energy:x,rhythm:x,brightness:x,bass:x,dynamics:x,bpm:100,key:2,confidence:1})
  const tracks = ['a1','a2','a3','b1','b2','b3','c1','c2','c1'].map(track)
  const options = {
    tracks, now, likes:new Set<string>(), likedAt:{}, choices:new Map(tracks.map(t=>[t.id,2])),
    key:(t:Track)=>t.id, tags:(t:Track)=>[t.id[0]], artist:(t:Track)=>t.artist,
    sound:(t:Track)=>sound(t.id.startsWith('a')?0.1:0.9),
    discovery:(key:string)=>key.startsWith('a') ? {returned:true} : undefined,
    year:(t:Track)=>t.id.startsWith('a')?'2026':'2001', evidence:new Map()
  }
  const p=interestProfiles(options)
  assert.equal(p.size,2)
  for (const [prefix,sign] of [['a',1],['b',-1]] as const) {
    const t={...track(prefix+'4'),year:'2026'}
    const novelty=p.score(t,undefined,true,false,false)
    assert.ok(sign*novelty>0)
    assert.ok(sign*(p.score(t,sound(0.1),true,true,false)-novelty)>0)
    assert.ok(sign*(p.score(t,undefined,true,false,true)-novelty)>0)
    assert.equal(p.score(t,sound(0.1),true,false,false),novelty)
    assert.equal(p.score(t,{...sound(0.1),confidence:0},true,true,false),novelty)
  }
  assert.equal(p.score(track('c3'),sound(0.9),true,true,true),0)
  assert.equal(interestProfiles({...options,tags:()=>[]}).size,0)
})

test('Flow 4.0.1 / import detection includes timestamps across the minute boundary', () => {
  const times=Object.fromEntries(Array.from({length:20},(_,i)=>[String(i),115000+i*500]))
  assert.equal(importedLikes({...times,unrelated:300000}).size,20)
  assert.equal(importedLikes({...times,'0':300000}).size,0)
})

test('Flow 4.0.1 / delayed return is counted only once between days two and seven across restarts', () => {
  const model=new LocalModel()
  const day=86400000
  for (const key of ['chosen','late','boundary']) model.discover(key,{features:[1,0]})
  const at=model.discoveries.get('chosen')!.at
  assert.ok(model.revisit('chosen'))
  const next=new LocalModel(JSON.parse(JSON.stringify(model.save())))
  assert.equal(next.revisit('chosen'),undefined)
  assert.equal(next.delayedReturn('chosen',at+2*day-1),false)
  assert.equal(next.delayedReturn('chosen',at+2*day),true)
  assert.equal(new LocalModel(next.save()).delayedReturn('chosen',at+3*day),false)
  assert.equal(next.delayedReturn('late',next.discoveries.get('late')!.at+7*day+1),false)
  assert.equal(next.delayedReturn('boundary',next.discoveries.get('boundary')!.at+7*day),true)
  assert.equal(next.delayedReturn('unknown'),false)
})

test('Flow 4.0.1 / public play counts do not label a song as a personal favourite', () => {
  const model = new LocalModel()
  const base: Candidate = {
    track:track('one'), known:false, library:false, direct:true, context:false, distant:false, feedback:0,
    artistTaste:0, source:0, recent:0, affinity:0.5, previous:0.5, agreement:0, rank:2, fatigue:0,
    sinceLibrary:0, skippedArtist:false, preferred:false
  }
  function evaluate(popular: boolean, underground=25, feedback=0) {
    return rank({...base,feedback, relative:Number(popular),track:{...base.track,plays:popular ? 10000000 : 0}},
      {mode:'auto',modern:true,tuning:settings({underground,clock:false}),novelty:45,streak:0,position:0,experiments:0},model)!
  }
  assert.deepEqual(evaluate(true).features,evaluate(false).features)
  assert.ok(evaluate(false,25,1).score > evaluate(true).score)
  assert.ok(evaluate(false,100).score > evaluate(true,100).score)
})
