import test from 'node:test'
import assert from 'node:assert/strict'
import { settings, isCorrection, playerSettings, requestedMood } from '../../shared/flowSettings'
import type { Track } from '../../shared/types'
import { musicTrack } from '../providers/youtube'
import { releaseBand, releasePlan, releaseTaste } from './era'
import { artistSounds, blendSound, moodPlan, moodScale } from './mood'
import { listeningPatterns, recentInterest, type ListeningEvidence } from './profile'
import { DAY, moodHint, moodEvidence } from './ranking'
import { LocalModel } from './learning'
import { confidenceOf } from '../../shared/flowSound'

const track = (id: string, year?: string): Track => ({
  id: 'yt:' + id, provider: 'youtube', kind: 'song', title: id, artist: id, year,
  durationSec: 200, playable: true
})
const now = new Date(2026, 8, 24, 21, 0).getTime()
const sample = (energy: number, confidence = 1) => ({
  energy, bass: energy, rhythm: energy, brightness: energy, dynamics: energy, key: 3,
  bpm: energy > 0.5 ? 146 : 82, confidence
})
const evidence = (t: Track, times: number[]): ListeningEvidence => ({
  id: t.id, last: now, lastEngaged: times.at(-1) ?? null, days: times.length,
  finishes: times.length, seconds: times.length * 200,
  minutes: times.map(x => Math.floor(x / 60000)).join(',') || null
})
const artist = (t: Track) => t.artist
const fresh = track('fresh','2025'), mid = track('mid','2020'), old = track('old','1997')

test('Flow / playback migrates unavailable moods and resolves presets consistently', () => {
  const migrated = playerSettings({mood:'melancholy', freshness:'classic', variety:12})
  assert.equal(migrated.mood,'any')
  assert.equal(migrated.freshness,'classic')
  assert.equal(migrated.variety,12)
  assert.equal(requestedMood(migrated,'energetic'),'energetic')
  assert.equal(requestedMood(settings({mood:'atmosphere'}),'calm'),'atmosphere')
  assert.equal(requestedMood(migrated,'discovery'),'any')
})

test('Flow / mood calibration leaves small, unreliable and flat samples alone', () => {
  const soft = sample(0.65)
  const loud = sample(0.96)
  const history = Array.from({length:40}, (_,i) => i%2 ? soft : loud)
  assert.equal(moodScale(history.slice(0,10))(soft)?.energy, 0.65)
  assert.equal(moodScale(history.map(s => ({...s,confidence:0.2})))(soft)?.energy, 0.65)
  assert.equal(moodScale(history.map(() => loud))(soft)?.energy, 0.65)
  const relative = moodScale(history)
  assert.ok(relative(soft)!.energy < 0.3)
  assert.ok(relative(loud)!.energy > 0.7)
  assert.equal(soft.energy,0.65)
  assert.equal(relative(undefined),undefined)
  assert.equal(relative({...soft,confidence:0.3})!.confidence,0.3)
})

test('Flow: old preferences load safely, invalid ages and actions stay neutral', () => {
  assert.equal(settings({ variety: 55 }).freshness, 'auto')
  assert.equal(settings({ freshness: 'broken' }).freshness, 'auto')
  assert.equal(settings({ freshness: 'any' }).freshness, 'any')
  assert.ok(isCorrection('tooCalm') && isCorrection('mood'))
  assert.ok(!isCorrection('toString') && !isCorrection({}) && !isCorrection('genre'))
  const years = ['2027','2026','2024','2023','2019','2018','0000','2024x','',undefined]
  assert.deepEqual(years.map(y => releaseBand(y, 2026)), [undefined,0,0,1,1,2,undefined,undefined,undefined,undefined])
  const mix = releasePlan('auto', [], undefined, 2026)
  assert.equal(mix.score(track('unknown')),0)
  assert.equal(mix.score(track('invalid','0'), true),0)
  const any = releasePlan('any', [old], undefined, 2026)
  assert.equal(any.score(old), any.score(fresh))
  assert.ok(any.score(old,true) < any.score(fresh,true))
})

test('Flow: balance rotates through 50/30/20, adapts only to engaged recordings and tolerates gaps', () => {
  const songs = [fresh, mid, old]
  const mix = releasePlan('auto', [], undefined, 2026)
  const counts = [0,0,0]
  for (let i=0; i<100; i++) {
    const scores = songs.map(t => mix.score(t))
    const pick = scores.indexOf(Math.max(...scores))
    counts[pick]++
    mix.advance(track('unknown'))
    mix.advance(songs[pick])
  }
  assert.deepEqual(counts,[50,30,20])
  const history = new Map([
    [old.id, evidence(old, [now - DAY, now])],
    [mid.id, evidence(mid, [])]
  ])
  assert.deepEqual(releaseTaste(songs, history, 2026), [0,0,1.25])
  assert.ok(releasePlan('auto', [], [0,0,30], 2026).score(old) > releasePlan('auto', [], undefined, 2026).score(old))
  for (const pref of ['fresh','classic'] as const) {
    const p = releasePlan(pref, [], undefined, 2026)
    assert.equal(p.score(old) < p.score(fresh), pref === 'fresh')
  }
})

test('Flow: album dates survive Up Next rows, different album ids never share a date', () => {
  const row = { id: 'abcdefghijk', title:'Title', album:{ id:'MPREtest', name:'Same', year:'2022' } }
  assert.equal(musicTrack(row)?.albumId, 'yt-album:MPREtest')
  assert.equal(musicTrack({...row, album:{ ...row.album, year:'Same' }})?.year,'2022')
  assert.equal(musicTrack({...row, album:{ ...row.album, id:'MPREother', year:'Same' }})?.year,undefined)
  assert.equal(musicTrack({...row, album:{ id:'MPREnumeric', name:'1989', year:'1989' }})?.year,undefined)
})

test('Flow: current day, last week, month and historical interest are separate. A single night is not a habit', () => {
  assert.deepEqual([0,2,10,40].map(age => recentInterest(now - age * DAY, now)), [1,0.65,0.3,0])
  const history = [fresh, mid, old]
  const times = new Map([
    [fresh.id, evidence(fresh, [now-14*DAY,now-7*DAY,now])],
    [mid.id, evidence(mid, [now-2*DAY,now-DAY])],
    [old.id, evidence(old, [now-300000,now-60000,now])]
  ])
  const habits = listeningPatterns(history, times, artist, now)
  assert.equal(habits.at(now).affinity('fresh'),0.75)
  assert.equal(habits.at(now).affinity('mid'),0)
  assert.equal(habits.at(now).affinity('old'),0)
  assert.equal(habits.at(now-12*3600000).examples.length,0)
  assert.equal(habits.interest.get('mid'),0.65)
  assert.equal(listeningPatterns([old],times,artist,now).at(now).examples.length,0)
})

test('Flow: reliable recent sound outweighs a weak last reading and weekly patterns. Corrections spend automatic slots only', () => {
  const calm = sample(0.1), loud = sample(0.9)
  const median = blendSound([calm,calm,calm,sample(0.9,0.1)])!
  assert.ok(median.energy<0.2 && median.bpm<90)
  assert.equal(blendSound([]), undefined)
  const read = (t: Track) => t === fresh ? calm : t === old ? loud : undefined
  const base = { feedback:[fresh], read, latest:[], habitual:[old,old,old], tuning:settings(), artist }
  const plan = moodPlan(base)
  const score = (t: Track) => plan.describe(t,undefined,undefined).bonus
  assert.ok(score(fresh)>score(old))
  assert.equal(score(mid),0)
  assert.ok(plan.describe(mid, fresh, undefined).bonus < score(fresh))
  assert.equal(moodPlan({...base,feedback:[],tuning:settings({clock:false})}).describe(fresh,undefined,undefined).target,undefined)
  const correction = {kind:'tooCalm' as const,track:fresh,remaining:2}
  const directed = moodPlan({...base,adjustment:correction})
  directed.advance(false)
  directed.advance(true)
  assert.equal(directed.describe(old,undefined,undefined).mode,'energetic')
  directed.advance(true)
  assert.equal(directed.current(),undefined)
  assert.equal(correction.remaining,2)
  const hold = moodPlan({...base, adjustment:{...correction,kind:'vibe',track:old}})
  assert.ok(hold.describe(old,undefined,undefined).bonus > hold.describe(fresh,undefined,undefined).bonus)
})

test('Flow: conflicting artist measurements cannot classify an unheard song', () => {
  const a = {...mid, artist:fresh.artist}
  assert.equal(artistSounds([a],artist,()=>sample(0.3)).size,0)
  assert.equal(artistSounds([fresh,a],artist,t=>sample(t===a?0.1:0.9)).size,0)
  const proxy = artistSounds([fresh,a],artist,()=>sample(0.3)).get(a.artist)
  assert.ok(proxy && (proxy.confidence ?? 1) < 0.5)
})

test('Flow: cues from a source are weaker than the track and never override its measurement', () => {
  const soft = {...mid, album:'Акустика'}
  const fast = {...old, title:'Club Mix'}
  assert.equal(moodHint(mid, fresh, 'calm', 0), 0)
  assert.equal(moodHint(mid, soft, 'calm', 1), 0)
  assert.equal(moodHint(soft, fast, 'any', 0), 0)
  assert.ok(moodHint(mid, soft, 'calm', 0) > 0)
  assert.ok(moodHint(soft, fast, 'calm', 0) > moodHint(mid, soft, 'calm', 0))
  assert.ok(moodHint(fast, soft, 'calm', 0) < 0)
  assert.ok(moodHint(fast, soft, 'energetic', 0) > 0)
  assert.ok(moodHint(track('Ambient'), undefined, 'atmosphere', 0) > 0)
  assert.ok(moodHint(track('Грустная'), undefined, 'melancholy', 0) > 0)
})

test('Flow 4.0.1 / weak sources cannot lend a precise valence to another recording', () => {
  const colored = {...sample(0.7), valence:0.1, valenceConfidence:0.95}
  const plan = moodPlan({modern:true, tuning:settings({mood:'melancholy'}), feedback:[],latest:[],habitual:[],
    artist, read:t => t === old ? colored : undefined})
  const inherited = plan.describe(mid, old, undefined).sound!
  assert.ok(inherited.valenceConfidence! <= inherited.confidence!)
  assert.equal(plan.describe(fresh, undefined, undefined).sound?.valence,undefined)
  const byArtist = artistSounds([old,mid], () => 'one', () => colored).get('one')!
  assert.ok(byArtist.valenceConfidence! <= byArtist.confidence!)
})

test('Flow 4.0.1 / independent feature confidence survives a stronger meter reading and restart', () => {
  const local = new LocalModel()
  local.sound('x', {...sample(0.9,0.3), valence:0.1, valenceConfidence:0.8})
  local.sound('x', {...sample(0.2,0.9), reliability:{rhythm:0.1}})
  const read = new LocalModel(local.save()).sounds.get('x')!
  assert.equal(read.energy,0.2)
  assert.equal(confidenceOf(read,'energy'),0.9)
  assert.equal(confidenceOf(read,'rhythm'),0.3)
  assert.equal(moodEvidence('melancholy',read).confidence,0.8)
  assert.equal(moodEvidence('melancholy',sample(0.1)).confidence,0)
  assert.equal(moodEvidence('calm',{...sample(0.1),reliability:{energy:0,rhythm:0}}).confidence,0)
  assert.equal(read.provenance?.energy,'player')
})
