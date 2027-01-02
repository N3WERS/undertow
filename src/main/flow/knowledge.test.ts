import test from 'node:test'
import assert from 'node:assert/strict'
import type {Track} from '../../shared/types'
import {neighborSounds, soundLibrary} from './knowledge'
import {confidenceOf} from '../../shared/flowSound'

const track = (id: string): Track => ({id, title:'Song '+id, artist:'Name '+id, playable:true,
  kind:'song', durationSec:180, provider:'youtube'})
const sound = (energy:number) => ({energy,rhythm:energy,bass:0.2,dynamics:0.2,brightness:0.2,key:3,bpm:95,confidence:1})

test('Flow knowledge / exact duration, version, credits and unique cross-catalog match', () => {
  const original = track('one')
  const target: Track = {...original, id:'other',provider:'soundcloud'}
  const sources = new Map([[original.id,sound(0.1)]])
  const index = soundLibrary([original], sources)
  assert.equal(index.read(target)?.provenance?.energy,'recording')
  assert.equal(index.read({...target,id:'bad',durationSec:190}),undefined)
  assert.equal(index.read({...target,id:'live',title:target.title+' (Live)'}),undefined)
  assert.equal(index.read({...target,id:'guest',artists:[{name:target.artist},{name:'Guest'}]}),undefined)
  sources.set('two',sound(0.2))
  index.add({...original, id:'two'})
  assert.equal(index.read(target),undefined)
  sources.set(target.id,sound(0.8))
  assert.equal(index.read(target)?.energy,0.8)
})

test('Flow knowledge / consistent neighbors, independent providers, disagreement and missing color', () => {
  const candidate = track('new')
  const songs = [track('a'),track('b'),track('c')]
  const read = (t:Track) => t === candidate ? undefined : sound(t.artist.startsWith('Loud') ? 0.95 : 0.1)
  const feed = {id:'radio:1',source:'track' as const,anchor:track('root'),tracks:[...songs,candidate]}
  const other = {...feed, id:'radio:2',anchor:track('second')}
  const score = (second: typeof feed) => neighborSounds([feed,second],read).get(candidate.id)
  assert.ok(confidenceOf(score(other),'energy') < 0.55)
  const independent = {...other, anchor:{...other.anchor,provider:'soundcloud' as const}}
  assert.ok(confidenceOf(score(independent),'energy') >= 0.55)
  assert.equal(score(independent)?.valence,undefined)
  assert.equal(score({...independent,tracks:[...songs.map(t=>({...t,artist:'Loud '+t.artist})),candidate]}),undefined)
  assert.equal(neighborSounds([{...feed,tracks:[songs[0],songs[0],songs[0],candidate]}],read).size,0)
})
