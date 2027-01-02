// npm test -- scripts/flow-youtube.ts. Each invocation gets a clean Electron stub profile.
import { registerHooks } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track } from '../src/shared/types'
import { seedRandom } from '../src/shared/rng.ts'
import { settings } from '../src/shared/flowSettings.ts'
import { flushJsonWrites } from '../src/main/jsonStore.ts'

import { fixture } from './flow-fixture.ts'
const url = 'data:text/javascript,'+encodeURIComponent(fixture)
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (/\/(flow|flow-sources)\.ts$/.test(context.parentURL ?? '') &&
        ['./providers/youtube','./providers/soundcloud','./providers/yandex','./library','./releases','./recommend','./genres'].includes(specifier))
      return {url, shortCircuit:true}
    return next(specifier,context)
  }
})
const flow = await import('../src/main/flow.ts')
const {configureFlowAccess,gatherFlowSources} = await import('../src/main/flow-sources.ts')
const {calls,likes,song,history,styles,pending,feeds,releases} = await import(url)
hooks.deregister()

test('Flow 3 / standalone YouTube Music',async t=>{
  seedRandom(18)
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

test('Flow / personal course, live reactions, restart and late provider results', async t => {
  const group = (style: string, count: number) => Array.from({length:count}, (_,i) => {
    const track = song(style+i)
    styles.set(track.artist,style)
    return track as Track
  })
  const rock = group('rock',32), pop = group('pop',12), jazz = group('jazz',8)
  likes.splice(0,likes.length,...rock,...pop)
  history.push(...jazz)
  const last = Date.now()-1e5
  const evidence = jazz.map(t=>({id:t.id,last,lastEngaged:last,minutes:null,days:4,finishes:7,seconds:1240}))
  flow.setEvidence(evidence)
  const style = (t: Track) => styles.get(t.artist)
  async function sample(variety: number) {
    seedRandom(52)
    const {tracks} = await flow.start({ tuning: settings({variety}) })
    t.diagnostic('Variety '+variety+' · '+tracks.map(style).join(' '))
    return tracks
  }
  const narrow = await sample(0)
  const broad = await sample(100)
  assert.ok(new Set(broad.map(style)).size > new Set(narrow.map(style)).size)
  const queue = await sample(35)
  assert.ok(queue.some(t => style(t)==='jazz'))
  const first = queue[0]
  const manual = queue[1]
  flow.setQueue(queue,0)
  flow.notePlayed(first)
  const point={id:first.id,position:72.4,listened:12,sessionId:'course',added:[manual.id]}
  flow.setPoint(point)
  const pin = flow.info().anchors[0].track.id
  await flow.anchorAction('pin',pin)
  const before = flow.info()
  const target = before.directions!.find(x=>x.label==='поп')!
  const focus = await flow.revise(first.id,'focus',target.id)
  assert.ok(focus && focus.tracks.length)
  assert.equal(style(focus.tracks[0]),'pop')
  assert.ok(focus.tracks.slice(0,5).filter(t=>style(t)==='pop').length>=3)
  assert.ok(!focus.tracks.some(t=>t.id===manual.id || t.id===first.id))
  flow.setQueue([first,manual,...focus.tracks],0)
  assert.deepEqual(flow.resume(true).point,point)
  assert.deepEqual(flow.info().stats,before.stats)
  flow.flushFlowStores()
  await flushJsonWrites()
  const restored = flow.resume()
  assert.equal(restored.info.course?.id,target.id)
  assert.equal(restored.queue[1].id,manual.id)
  const turn = await flow.revise(first.id,'turn')
  assert.ok(turn && turn.tracks.length)
  assert.notEqual(style(turn.tracks[0]),style(first))
  assert.ok(flow.info().anchors.find(a=>a.track.id===pin)?.pinned)
  const samples = flow.info().diagnostics?.samples
  flow.listen('redirected',first,12)
  assert.equal(flow.info().diagnostics?.samples,samples)
  assert.equal(flow.info().stats.skipped,0)
  assert.equal(flow.info().stats.seconds,12)
  const next = turn.tracks[0]
  flow.setQueue(turn.tracks,0)
  flow.notePlayed(next)
  const subsequent = await flow.revise(next.id,'turn')
  assert.ok(subsequent && subsequent.tracks.length)
  assert.notEqual(style(subsequent.tracks[0]),style(next))
  assert.equal(new Set(subsequent.tracks.map(flow.trackKey)).size,subsequent.tracks.length)
  assert.equal(flow.info().stats.started,2)
  assert.equal(await flow.revise(first.id,'turn'),null)
  flow.tune(settings(),true)
  assert.equal(flow.info().course,undefined)
  styles.clear()
  const outside = song('manual-new')
  const preview = song('manual-preview')
  history.unshift(preview,outside)
  flow.setEvidence([...evidence,
    {id:preview.id,last:Date.now()+2,lastEngaged:last,minutes:null,days:3,finishes:4,seconds:723},
    {id:outside.id,last:Date.now()+1,lastEngaged:Date.now()+1,minutes:null,days:1,finishes:1,seconds:178}])
  flow.resume(true)
  const adapted = await flow.revise(next.id,'adapt')
  assert.ok(adapted?.tracks.slice(0,3).some(t=>flow.route(t.id)?.anchorId===outside.id))
  const slow = song('slow')
  let release!: () => void
  pending.set('slow',new Promise<void>(resolve => { release = resolve }))
  flow.signal('like',slow)
  const request = flow.revise(next.id,'focus',slow.id)
  flow.cancelStart()
  release()
  assert.equal(await request,null)
  assert.equal(flow.info().course,undefined)
  assert.equal(flow.info().stats.started,2)
  // Neither a cached feed full of blocked artists nor a disabled version
  // makes a new direction playable.
  const unavailable = song('empty-direction')
  const hidden = song('hidden')
  feeds.set('empty-direction', [hidden, { ...song('alternate'), title: 'Karaoke' }])
  flow.signal('like',unavailable)
  await flow.seedAction('exclude',hidden.artist)
  assert.deepEqual(await flow.revise(next.id,'focus',unavailable.id),{tracks:[]})
  assert.deepEqual(await flow.revise(next.id,'focus',unavailable.id),{tracks:[]})
  assert.equal(flow.info().course,undefined)
  flow.flushFlowStores()
})

test('Flow / turns with one seed and no tags, early skips release a course',async () => {
  const solo = song('solo')
  likes.splice(0,likes.length,solo)
  history.length = 0
  flow.setEvidence([])
  const {tracks} = await flow.start()
  const current = tracks[0]
  flow.setQueue(tracks,0)
  flow.notePlayed(current)
  const muted = tracks[1]
  await flow.seedAction('exclude', muted.artist)
  const result = await flow.revise(current.id, 'turn')
  assert.ok(result?.tracks.length)
  assert.ok(result.tracks.every(t => t.artist !== muted.artist && t.id !== current.id))
  assert.notEqual(result.label, solo.artist)
  const branch = flow.info().course!.id
  assert.ok(result.tracks.some(t=>flow.route(t.id)?.anchorId === branch))
  flow.listen('redirected',current,4)
  for (let i=0; i<2; i++) {
    flow.setQueue(result.tracks,i)
    flow.notePlayed(result.tracks[i])
    flow.listen('skipped',result.tracks[i],3)
  }
  assert.equal(flow.info().course,undefined)
  assert.equal(flow.info().stats.skipped,2)
  assert.ok(flow.blocked().some(x=>x.toLowerCase()===muted.artist.toLowerCase() || x===muted.artist.toLowerCase().replace('-',' ')))
  flow.flushFlowStores()
})

test('Flow / long listening, queue reordering, refills and rotation retain smaller tastes', async t => {
  const group = (style: string, count: number) => Array.from({ length: count }, (_, i) => {
    const track = song('long-'+style+i)
    styles.set(track.artist,style)
    return track as Track
  })
  likes.splice(0,likes.length,...group('rock',32),...group('pop',12))
  const jazz = group('jazz',8)
  history.splice(0,history.length,...jazz)
  const last = Date.now()-1e5
  flow.setEvidence(jazz.map(t=>({id:t.id,last,lastEngaged:last,minutes:null,days:4,finishes:7,seconds:1240})))
  seedRandom(52)
  const queue = (await flow.start({ tuning: settings({variety:65}) })).tracks.slice()
  const played: Track[] = []
  for (let i=0; i<64; i++) {
    const current = queue[i]
    assert.ok(current)
    played.push(current)
    flow.setQueue(queue,i)
    flow.notePlayed(current)
    if (queue.length-i <= 5) queue.push(...(await flow.more()).tracks)
    const tail = new Map(queue.slice(i+1).map(track=>[track.id,track]))
    const reordered = flow.order([...tail.keys()]).map(id=>tail.get(id)!)
    queue.splice(i+1,tail.size,...reordered)
    flow.listen('completed',current,178)
  }
  const genres = played.map(track=>styles.get(track.artist))
  t.diagnostic('64 plays · '+genres.map(g=>g?.[0] ?? '?').join(''))
  assert.equal(new Set(played.map(flow.trackKey)).size,played.length)
  assert.ok(played.every((track,i) => !i || track.artist !== played[i-1].artist))
  for (const genre of ['rock','jazz','pop']) {
    assert.ok(genres.slice(0,32).includes(genre),genre+' missing before rotation')
    assert.ok(genres.slice(32).includes(genre),genre+' missing after rotation')
  }
  assert.equal(flow.info().stats.started,64)
  flow.flushFlowStores()
})

test('Flow / personal directions include small groups without naming an unverified genre', async () => {
  seedRandom(403)
  const songs = Array.from({length:66},(_,i) => song('sparse'+i) as Track)
  const group = (i: number) => i < 60 ? 0 : i < 64 ? 1 : 2
  likes.length = 0
  history.splice(0,history.length,...songs)
  const last = Date.now()-3600000
  flow.setEvidence(songs.map((t,i) => ({
    id:t.id,last,lastEngaged:last,days:3,finishes:3,seconds:540,
    minutes:[10000,15000,20000].map(time=>time+group(i)*100).join(',')
  })))
  styles.set(songs[0].artist,'rock')
  const {tracks} = await flow.start()
  flow.setQueue(tracks,0)
  const choices = flow.info().directions!
  const small = choices.find(x=>x.id===songs[64].id || x.id===songs[65].id)
  assert.ok(small && small.label===songs.find(t=>t.id===small.id)?.artist)
  assert.equal(new Set(choices.slice(0,3).map(x=>group(songs.findIndex(t=>x.id===t.id)))).size,3)
  assert.ok(choices.some(x=>x.label==='рок'))
  const focused = await flow.revise(tracks[0].id,'focus',small.id)
  assert.ok(focused?.tracks.slice(0,3).some(t=>flow.route(t.id)?.anchorId===small.id))
  flow.flushFlowStores()
})

test('Flow: single releases without row dates reach the selector, even without an album of three tracks', async t => {
  const single = song('one-track-release') as Track
  t.after(() => { releases.length = 0 })
  const year = String(new Date().getFullYear())
  releases.push({id:'s1',albumId:'s1',artist:single.artist,year,album:{title:'Single',tracks:[single]}})
  likes.splice(0,likes.length,{...song('single-seed'),artist:single.artist})
  const sources = await gatherFlowSources(likes,true)
  const release = sources.find(x=>x.kind==='release')
  assert.equal(release?.tracks.length,1)
  assert.equal(release?.tracks[0].year,year)
  history.length = 0
  feeds.set('single-seed',[])
  flow.setEvidence([])
  const {tracks} = await flow.start()
  assert.ok(tracks.some(t=>t.id===single.id && t.year===year),JSON.stringify(tracks))
  flow.flushFlowStores()
})

function seasonalCatalog(prefix: string, measured = true) {
  const year = new Date().getFullYear()
  const years = [year,year-5,year-18].map(String)
  const seeds = Array.from({length:16},(_,i) => song(prefix+i) as Track)
  likes.splice(0,likes.length,...seeds)
  flow.setEvidence([])
  history.length = 0
  styles.clear()
  const intensity = new Map<string, number>()
  const pool = (t: Track, j: number) => {
    t.year = years[j%3]
    const energy = j%2 === 0 ? 0.1 : 0.9
    intensity.set(t.id,energy)
    return t
  }
  seeds.forEach((seed,i)=>{
    pool(seed,i)
    feeds.set(seed.id.slice(3),Array.from({length:18},(_,j)=>pool(song(prefix+i+'x'+j),j)))
  })
  const measure = () => {
    for (const [id,energy] of intensity) flow.rememberSound(id,{
      energy, rhythm:energy, brightness:energy, dynamics:energy, bass:energy, key:3, bpm:energy>0.5?150:80, confidence:1
    })
  }
  if (measured) measure()
  return {years, measure, loud: (track: Track) => intensity.get(track.id)! > 0.5}
}

test('Flow: release preference and mood affect actual choices, changing years without changing titles',async t=>{
  const catalog = seasonalCatalog('season',false)
  async function pick(freshness:string, mood='any'){
    const counts = [0,0,0]
    let loud=0
    for (let i=0;i<8;i++){
      seedRandom(52+i)
      const {tracks} = await flow.start({ tuning: settings({freshness,mood,clock:false}) })
      assert.equal(tracks.length,9)
      assert.equal(new Set(tracks.map(track=>track.artist)).size,9)
      for (const track of tracks) {
        counts[catalog.years.indexOf(track.year!)]++
        if (catalog.loud(track)) loud++
      }
    }
    t.diagnostic(freshness+' / '+mood+' · ages '+counts.join('/')+' · high energy '+loud+'/72')
    return {counts,loud}
  }
  const normal=await pick('auto'), fresh=await pick('fresh'), classic=await pick('classic')
  assert.ok(normal.counts[0]>normal.counts[1] && normal.counts[1]>normal.counts[2])
  assert.ok(fresh.counts[0] > normal.counts[0] && classic.counts[2] > normal.counts[2])
  catalog.measure()
  const low = await pick('auto','calm'), high = await pick('auto','energetic')
  assert.ok(high.loud-low.loud>36)
  flow.flushFlowStores()
})

test('Flow: corrections also take effect after 20s, never train a dislike, and support undo', async () => {
  const {loud} = seasonalCatalog('response')
  seedRandom(108)
  const queue = (await flow.start({tuning:settings({clock:false})})).tracks
  flow.setQueue(queue,0)
  const first = queue[0]
  flow.notePlayed(first)
  const initial = flow.info()
  const year = String(new Date().getFullYear())
  const tail = queue.slice(1)
  const feed = (ids:string[]) => {
    const {extra,ids:order} = flow.recover(ids)
    return [...tail,extra].find(t=>t?.id===order[0])!
  }
  for(const reason of ['old','tooCalm','tooEnergetic','tired','mood'] as const) {
    await flow.feedback('less',first,43,reason)
    assert.deepEqual(flow.info().adjustment,{kind:reason,remaining:6})
    assert.equal(flow.info().diagnostics?.samples,initial.diagnostics?.samples)
    assert.equal(flow.info().stats.skipped,1)
    const next = feed(tail.map(t=>t.id))
    assert.ok(next)
    if(reason==='old') assert.equal(next.year,year)
    if(reason==='tooCalm') assert.ok(loud(next))
    if(reason==='tooEnergetic') assert.ok(!loud(next))
    if(reason==='tired') assert.notEqual(next.artist,first.artist)
    assert.equal(flow.info().adjustment?.remaining,6)
    assert.equal((await flow.feedback('undo',first)).tracks[0].id,first.id)
    assert.equal(flow.info().adjustment,undefined)
    assert.equal(flow.info().stats.skipped,0)
  }
  flow.flushFlowStores()
})

test('Flow: holding a sound keeps the playhead, honours additions and expires after six actual recommendations', async () => {
  const {loud} = seasonalCatalog('hold')
  seedRandom(174)
  const queue = (await flow.start()).tracks
  const first = queue[0], manual=queue[1]
  flow.setQueue(queue,0)
  flow.notePlayed(first)
  const point={id:first.id,position:23,listened:21,sessionId:'hold',added:[manual.id]}
  flow.setPoint(point)
  const stats = flow.info().stats
  const held = await flow.revise(first.id,'vibe')
  assert.ok(held && held.tracks.length>=6)
  assert.ok(held.tracks.slice(0,6).filter(t => loud(t)===loud(first)).length>=4)
  assert.ok(!held.tracks.some(t=>t.id===manual.id || t.id===first.id))
  assert.deepEqual(flow.info().stats,stats)
  assert.deepEqual(flow.info().adjustment,{kind:'vibe',remaining:6})
  flow.order(held.tracks.map(t=>t.id))
  assert.equal(flow.info().adjustment?.remaining,6)
  const active = [first, manual, ...held.tracks]
  flow.setQueue(active,0)
  flow.flushFlowStores()
  await flushJsonWrites()
  const restored = flow.resume()
  assert.deepEqual(restored.point,point)
  assert.equal(restored.info.adjustment?.remaining,6)
  flow.setQueue(active,1)
  flow.notePlayed(manual,true)
  assert.equal(flow.info().adjustment?.remaining,6)
  for(let i=0;i<6;i++){
    flow.setQueue(active,i+2)
    flow.notePlayed(active[i+2])
    assert.equal(flow.info().adjustment?.remaining,i===5?undefined:5-i)
  }
  flow.flushFlowStores()
})

test('Flow: recent deliberate listening steers automatic mood until the listener picks another one', async t => {
  const {loud} = seasonalCatalog('context')
  const now = Date.now()
  const songs = [0,1,2].map(i=>song('evening'+i) as Track)
  history.push(...songs)
  for (const track of songs) {
    feeds.set(track.id.slice(3),[])
    flow.rememberSound(track.id,{
      energy:0.1, rhythm:0.1, brightness:0.1, dynamics:0.1, bass:0.1, key:3, bpm:80, confidence:1
    })
  }
  flow.setEvidence(songs.map((track,i)=>({
    id:track.id,last:now-i*200000,lastEngaged:now-i*200000,seconds:175,finishes:1,days:1,minutes:null
  })))
  const pick = async (mood:string) => {
    seedRandom(59)
    const {tracks} = await flow.start({tuning:settings({mood,clock:false})})
    assert.equal(tracks.length,9)
    return tracks.filter(loud).length
  }
  const auto = await pick('any'), energetic = await pick('energetic')
  t.diagnostic('High energy after three calm songs: auto '+auto+'/9, energetic '+energetic+'/9')
  assert.ok(auto<=3 && energetic>=6)
  flow.flushFlowStores()
})
test('Flow 4 / decision survives fallback, retries, ten queue changes, undo and restart', async()=>{
  seedRandom(18)
  likes.splice(0,likes.length,...Array.from({length:200},(_,i)=>song('trace'+i)))
  history.length=0
  flow.setEvidence([])
  flow.diagnosticsAction('on')
  const queue=(await flow.start()).tracks
  const i=queue.findIndex(t=>flow.route(t.id)?.anchorId)
  assert.ok(i>=0)
  const selected=queue[i]
  const actual={...selected,id:'sc:565656',provider:'soundcloud' as const}
  const route=flow.route(selected.id)!
  const anchor=()=>flow.info().anchors.find(a=>a.track.id===route.anchorId)!.influence!
  assert.equal(anchor().starts,0)
  flow.setQueue(queue,i)
  flow.notePlayed(actual,false,'stable',selected.id)
  flow.notePlayed(actual,false,'stable',selected.id)
  assert.equal(flow.route(actual.id)?.decision,route.decision)
  assert.equal(anchor().starts,1)
  const before=anchor()
  for(let n=0;n<10;n++){
    const tail=queue.slice(i+1).reverse()
    flow.order(tail.map(t=>t.id))
    flow.setQueue([...queue.slice(0,i+1),...tail],i)
  }
  assert.deepEqual(anchor(),before)
  await flow.feedback('less',actual,4,'old','stable')
  flow.listen('skipped',actual,4,'stable')
  assert.equal(anchor().early,1)
  flow.signal('like',actual)
  const sample=flow.info().diagnostics?.samples
  await flow.feedback('undo',actual)
  assert.equal(anchor().likes,1)
  assert.equal(anchor().early,0)
  assert.equal(flow.info().diagnostics?.samples,sample)
  assert.equal(flow.info().stats.skipped,0)
  flow.notePlayed(actual,false,'retry',selected.id)
  flow.listen('failed',actual,2,'retry')
  flow.listen('skipped',actual,2,'retry')
  flow.listen('completed',actual,178,'stable')
  flow.notePlayed(actual,true,'manual',selected.id)
  assert.equal(anchor().starts,2)
  assert.equal(flow.info().stats.skipped,0)
  assert.equal(flow.info().stats.completed,0)
  flow.flushFlowStores()
  await flushJsonWrites()
  flow.resume()
  flow.notePlayed(actual,true,'manual',selected.id)
  assert.equal(flow.info().stats.started,3)
  const report=flow.diagnosticsAction('export')
  assert.ok(!report.includes('trace')&&!report.includes('stable')&&!report.includes('https'))
  assert.equal(JSON.parse(report).current.errors,1)
  flow.diagnosticsAction('clear')
  assert.equal(JSON.parse(flow.diagnosticsAction('export')).current.decisions,0)
  flow.diagnosticsAction('off')
  flow.flushFlowStores()
})
test('Flow 4 / pending replacements respect pins, empty results, pause and newer sessions',async()=>{
  flow.setEvidence([])
  history.length=0
  styles.clear()
  const prepare=async(prefix:string)=>{
    const source=Array.from({length:13},(_,i)=>song(prefix+i))
    likes.splice(0,likes.length,...source)
    const queue=(await flow.start()).tracks
    await new Promise(resolve=>setImmediate(resolve))
    const roots=flow.info().anchors.map(a=>a.track.id)
    const extra=source.find(t=>!roots.includes(t.id))
    assert.ok(extra)
    const first=queue.findIndex(t=>roots.includes(flow.route(t.id)?.anchorId))
    assert.ok(first>=0)
    const current=queue[first]
    const anchor=flow.route(current.id)!.anchorId!
    flow.setQueue(queue,first)
    flow.notePlayed(current,false,'pause-'+prefix)
    const point={id:current.id,position:72.4,listened:12,sessionId:'pause-'+prefix,added:[queue[first+1].id]}
    flow.setPoint(point)
    return {extra,roots,anchor,current,point}
  }
  const {extra,roots,anchor}=await prepare('pin-check')
  let finish!:()=>void
  pending.set(extra.id.slice(3),new Promise<void>(resolve=>{finish=resolve}))
  const pendingRequest=flow.anchorAction('replace',anchor)
  await flow.anchorAction('pin',anchor)
  finish()
  assert.deepEqual((await pendingRequest).anchors.map(a=>a.track.id),roots)
  for(const root of roots) if(root!==anchor)await flow.anchorAction('pin',root)
  const pinned=await flow.anchorAction('refresh','all')
  assert.equal(pinned.review?.changed,0)
  assert.ok(pinned.anchors.every(a=>a.pinned))

  const empty=await prepare('empty-check')
  feeds.set(empty.extra.id.slice(3),[{...song('not-music'),title:'Karaoke'}])
  assert.deepEqual((await flow.anchorAction('replace',empty.anchor)).anchors.map(a=>a.track.id),empty.roots)

  const waiting=await prepare('late-check')
  pending.set(waiting.extra.id.slice(3),new Promise<void>(resolve=>{finish=resolve}))
  const stale=flow.anchorAction('replace',waiting.anchor)
  const paused=await prepare('paused-check')
  finish()
  await stale
  assert.deepEqual(flow.info().anchors.map(a=>a.track.id),paused.roots)
  const notifications=[]
  flow.onFlowChanged(change=>notifications.push(change))
  const original=structuredClone(flow.route(paused.current.id))
  pending.set(paused.extra.id.slice(3),new Promise<void>(resolve=>{finish=resolve}))
  const replace=flow.anchorAction('replace',paused.anchor)
  const prior=flow.info().update!
  finish()
  const after=await replace
  assert.ok(after.anchors.some(a=>a.track.id===paused.extra.id))
  assert.equal(notifications.length,1)
  assert.equal(after.update?.sessionId,prior.sessionId)
  assert.ok(after.update!.revision>prior.revision)
  assert.deepEqual(flow.route(paused.current.id),original)
  flow.flushFlowStores()
  await flushJsonWrites()
  const restored=flow.resume()
  assert.deepEqual(restored.point,paused.point)
  assert.deepEqual(restored.info.anchors,after.anchors)
  assert.equal(restored.info.automatic,1)
  flow.onFlowChanged(()=>{})
})
