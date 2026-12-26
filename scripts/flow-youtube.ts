// npm test -- scripts/flow-youtube.ts. Each invocation gets a clean Electron stub profile.
import { registerHooks } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track } from '../src/shared/types'

const fixture = `
export const calls = []
export const likes = []
export const song = id => ({id:'yt:'+id,artist:'Artist '+id,title:'Song '+id,kind:'song',durationSec:180,playable:true,catalog:true,provider:'youtube'})
export const snapshot = () => ({likes,history:[],likedAt:{},playedAt:{}})
export const topChart = async () => ({items:Array.from({length:8},(_,i)=>song('chart'+i))})
export const relatedTracks = async id => {
  calls.push(id.startsWith('sc:') ? 'soundcloud' : 'UpNext')
  return Array.from({length:24},(_,i)=>song(id+'-'+i))
}
export const relatedSections = async () => {calls.push('Related'); return []}
export const musicSearchArtist = async () => null
export const musicSearchAll = async () => ({tracks:[song('genre')]})
export const musicArtist = async () => null
export const fillYears = async () => {calls.push('years');throw Error('must not wait for years')}
export const localSections = () => []
export const list = async () => ({items:[]})
export const similarTracks = async () => {calls.push('yandex');return []}
export const similarArtists = async () => {calls.push('yandex');return []}
`
const url = 'data:text/javascript,'+encodeURIComponent(fixture)
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (/\/(flow|flow-sources)\.ts$/.test(context.parentURL ?? '') &&
        ['./providers/youtube','./providers/soundcloud','./providers/yandex','./library','./releases','./recommend'].includes(specifier))
      return {url, shortCircuit:true}
    return next(specifier,context)
  }
})
const flow = await import('../src/main/flow.ts')
const {configureFlowAccess,gatherFlowSources} = await import('../src/main/flow-sources.ts')
const {calls,likes,song} = await import(url)
hooks.deregister()

test('Flow 3 / standalone YouTube Music',async t=>{
  const cold = await flow.start()
  assert.equal(cold.tracks.length,9)
  assert.ok(cold.tracks.every(t=>t.provider==='youtube'))
  assert.deepEqual(flow.timeline(),[])
  likes.push(...Array.from({length:621},(_,i)=>({...song('like'+i),artist:'A'+(i<36 ? 0 : 1+(i-36)%351)})))
  const first = await flow.start()
  const queue = first.tracks.slice()
  assert.equal(new Set(flow.info().anchors.map(a=>a.track.artist)).size,12)
  const roots=new Set(flow.info().anchors.map(a=>a.track.id))
  const attributed=queue.map(t=>flow.route(t.id)?.anchorId).filter(id=>id && roots.has(id))
  t.diagnostic('First 9 songs: '+attributed.length+' from '+new Set(attributed).size+' direct anchors')
  assert.ok(attributed.length>0)
  for(let i=0;i<30;i++){
    const current = queue[i]
    flow.setQueue(queue,i)
    flow.notePlayed(current)
    flow.listen(i<10?'skipped':'completed',current,i<10?2:178)
    if (queue.length-i<=5) queue.push(...(await flow.more()).tracks)
  }
  assert.equal(flow.timeline().length,30)
  assert.equal(flow.info().stats.skipped,10)
  assert.equal(flow.info().stats.completed,20)
  const point={id:queue[29].id,position:72.4,listened:12,sessionId:'abc',added:[]}
  flow.setPoint(point)
  flow.signal('like',song('manual'))
  assert.deepEqual(flow.resume(true).point,point)
  assert.equal(flow.timeline().length,30)
  const pending=flow.start({startTracks:[song('delayed')]})
  flow.cancelStart()
  await assert.rejects(pending)
  assert.deepEqual(flow.resume(true).point,point)
  const genre=await flow.start({startGenre:'rock'})
  assert.ok(genre.tracks.length)
  assert.ok(flow.info().anchors.some(a=>a.track.id==='yt:genre'))
  assert.ok(!calls.includes('years') && !calls.includes('yandex'))
  t.diagnostic('YouTube only: '+JSON.stringify({upNext:calls.filter((s:string)=>s==='UpNext').length,years:0,yandex:0,starts:30}))
  assert.ok(!calls.includes('soundcloud'))
  const sc:Track={...song('sc'),provider:'soundcloud',id:'sc:123'}
  await flow.start({startTracks:[sc]})
  assert.ok(calls.includes('soundcloud'))
  const ym:Track={...song('test'),provider:'yandex',id:'ym:123'}
  configureFlowAccess(()=> 'fixture')
  await gatherFlowSources([ym],true)
  const count=calls.filter((s:string)=>s==='yandex').length
  assert.ok(count>0)
  configureFlowAccess(()=>null)
  await gatherFlowSources([ym])
  assert.equal(calls.filter((s:string)=>s==='yandex').length,count)
  flow.flushFlowStores()
})
