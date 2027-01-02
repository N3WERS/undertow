import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { Track } from '../../shared/types'
import * as flow from '../flow'
import { flushJsonWrites } from '../jsonStore'
import { listenResult } from '../../shared/flowSettings'
import { seedRandom } from '../../shared/rng'

function catalog(prefix: string, count = 45) {
  const song = (i: number): Track => ({
    id: 'yt:' + prefix + i, title: 'Track ' + prefix + i, artist: 'Artist ' + prefix + i,
    playable: true, durationSec: 180, provider: 'youtube', kind: 'song', catalog: true
  })
  const s = flow.restoreSession({})
  s.activity.variant = process.env.UNDERTOW_FLOW === 'B' ? 'B' : 'A'
  s.activity.debug = true
  s.trackPools = Array.from({ length: 5 }, (_, i) => {
    const anchor = song(1000 + i)
    s.anchors.push({ track: anchor, role: 'core' })
    return { id: 'anchor:' + anchor.id, name: anchor.artist, source: 'track', known: true, anchor,
      buckets: { hit: [], recent: [], deep: [] },
      tracks: Array.from({length: count}, (_, j) => j).filter(j => j % 5 === i).map(song) }
  })
  return s
}

const dir = app.getPath('userData')
assert.equal(app.getVersion(), '0.0.0-test')
assert.match(dir, /undertow-tests-[^/\\]+[/\\]undertow-test-stub$/)
const file = join(dir, 'flow-session.json')
async function flush() {
  flow.flushFlowStores()
  await flushJsonWrites()
}
async function open(s: flow.Session, queue: Track[]) {
  await flush()
  mkdirSync(dir, {recursive:true})
  writeFileSync(file, JSON.stringify({...flow.serializeSession(s), queue, index:0, events:[]}))
  flow.resume()
  flow.setQueue(queue, 0)
}
async function saved() {
  await flush()
  return flow.restoreSession(JSON.parse(readFileSync(file, 'utf8')).s)
}

test('Flow 4.0.1 / queue selection, failed load, actual start and outcome are distinct', async () => {
  const s = catalog('life')
  const queue = flow.draw(s, 9)
  assert.equal(queue.length, 9)
  assert.equal(s.stream.length, 0)
  assert.equal(s.anchorYield.size, 0)
  assert.equal(s.used.size, 0)
  await open(s, queue)
  const [failed, original] = queue
  flow.listen('failed', failed)
  flow.listen('failed', failed)
  flow.setQueue(queue, 1)
  const actual = {...original, id:'sc:actual', provider:'soundcloud' as const}
  flow.notePlayed(actual, false, 'start-1', original.id)
  flow.notePlayed(actual, false, 'start-1', original.id)
  flow.listen('completed', actual, 177, 'start-1')
  flow.listen('skipped', actual, 2, 'start-1')
  flow.listen('completed', queue[3], 177)
  const data = await saved()
  assert.equal(data.activity.errors, 1)
  assert.equal(data.activity.automatic, 1)
  assert.equal(data.stats.completed, 1)
  assert.equal(data.stats.skipped, 0)
  assert.deepEqual(data.stream.map(t => t.id), [actual.id])
  assert.equal(data.anchorYield.get(s.routes.get(original.id)!.anchorId!), 1)
  assert.equal(flow.timeline().length, 1)
  assert.equal(flow.resume().info.stats.started, 1)
})

test('Flow 4.0.1 / no legacy feedback on an unplayed reservation', async () => {
  const s = catalog('pending')
  const queue = flow.draw(s, 9)
  await open(s, queue)
  const samples = flow.info().diagnostics?.samples
  await flow.feedback('less',queue[2],4,'other')
  assert.equal(flow.info().stats.skipped,0)
  assert.equal(flow.info().diagnostics?.samples,samples)
})

test('Flow 4.0.1 / a manual insertion with an older client has no automatic outcome', async () => {
  const s = catalog('fixed')
  const queue = flow.draw(s,9)
  await open(s,queue)
  flow.notePlayed(queue[0],true)
  const samples=flow.info().diagnostics?.samples
  flow.listen('completed',queue[0],178)
  assert.equal(flow.info().automatic,0)
  assert.equal(flow.info().diagnostics?.samples,samples)
  assert.equal(flow.info().stats.seconds,178)
})

test('Flow 4.0.1 / six paused mood changes keep all 45 recordings through resume', async () => {
  const s = catalog('paused')
  s.activity.variant = 'B'
  const queue = flow.draw(s, 9)
  await open(s, queue)
  flow.notePlayed(queue[0], false, 'paused-0')
  for (let i = 0; i < 6; i++) {
    flow.tune({...s.direction.tuning, mood:i % 2 ? 'calm' : 'energetic'}, false)
    const result = await flow.revise(queue[0].id, 'tune')
    assert.ok(result?.tracks.length)
    queue.splice(1, Infinity, ...result.tracks)
    flow.setQueue(queue, 0)
  }
  await flush()
  assert.equal(flow.resume().info.automatic, 1)
  const data = await saved()
  assert.equal(data.reservations.size, queue.length - 1)
  const available = [...queue, ...flow.draw(data, 45)]
  assert.equal(new Set(available.map(flow.trackKey)).size, 45)
  assert.equal(data.activity.plays.length, 1)
  assert.equal(data.stats.skipped, 0)
  // Drain via the same revision, queue and start calls as the player, with no network refill.
  for (let i = 1; i < 45; i++) {
    if (!queue[i]) {
      const next = await flow.revise(queue[i-1].id, 'tune')
      assert.ok(next?.tracks.length)
      queue.push(...next.tracks)
    }
    flow.setQueue(queue, i)
    flow.notePlayed(queue[i], false, 'paused-' + i)
  }
  assert.equal(new Set(flow.timeline().map(e => flow.trackKey(e.track))).size, 45)
  assert.equal(flow.info().automatic, 45)
  await flush()
})

test('Flow / changing mood rebuilds six upcoming slots in a full queue with a manual insertion', async () => {
  const s = catalog('moods', 90)
  seedRandom(92)
  const queue = flow.draw(s, 9)
  const manual = {...queue[0], id:'yt:fixed-mood', title:'Added manually'}
  queue.splice(1, 0, manual)
  await open(s, queue)
  flow.notePlayed(queue[0], false, 'mood-start')
  flow.setPoint({sessionId:'mood-start', id:queue[0].id, added:[manual.id], position:31, listened:30})
  const groups = new Map<string,string>()
  for (const [i,t] of s.trackPools.flatMap(pool => pool.tracks).entries()) {
    const [mood,energy,rhythm,dynamics] = ([
      ['calm',0.61,0.28,0.58], ['energetic',0.98,0.69,0.56], ['atmosphere',0.86,0.12,0.13]
    ] as const)[i % 3]
    flow.rememberSound(t.id, {energy,rhythm,dynamics,bass:0.1,brightness:0.88,key:-1,bpm:0,confidence:1})
    groups.set(t.id,mood)
  }
  for (const mood of ['calm','energetic','atmosphere','calm'] as const) {
    flow.tune({...s.direction.tuning, mood}, false)
    const result = await flow.revise(queue[0].id, 'tune')
    assert.ok(result && result.tracks.length >= 6)
    assert.ok(result.tracks.every(t => t.id !== manual.id && t.id !== queue[0].id))
    const first = result.tracks.slice(0,6).map(t => groups.get(t.id))
    assert.deepEqual(first, Array(6).fill(mood))
    queue.splice(2, Infinity, ...result.tracks)
    flow.setQueue(queue,0)
    assert.deepEqual(flow.info().upcomingMood, {mood, total:6, measured:6, related:0, metadata:0})
    assert.equal(flow.info().automatic, 1)
  }
  const continued = flow.resume(true)
  assert.equal(continued.point?.position, 31)
  assert.equal(continued.queue[1].id, manual.id)
  assert.equal(continued.info.stats.skipped, 0)
  await flush()
})

test('Flow / a measured radio seed guides unknown tracks without claiming a direct measurement', async () => {
  const s = catalog('radios', 80)
  const queue = flow.draw(s,9)
  await open(s,queue)
  flow.notePlayed(queue[0], false, 'radio-start')
  const energyByTrack = new Map<string, number>()
  for (const [i,pool] of s.trackPools.entries()) {
    const energy = i%2 ? 0.99 : 0.48
    for (const track of pool.tracks) energyByTrack.set(track.id,energy)
    flow.rememberSound(pool.anchor!.id, {energy, rhythm:energy,dynamics:0.4,
      bass:0.2,brightness:0.85,key:-1,bpm:0,confidence:1})
  }
  for (const mood of ['calm','energetic'] as const) {
    flow.tune({...s.direction.tuning,mood}, false)
    const next = await flow.revise(queue[0].id,'tune')
    assert.ok(next && next.tracks.length >= 6)
    const hits = next.tracks.slice(0,6).filter(t => energyByTrack.get(t.id) === (mood==='calm'?0.48:0.99))
    assert.ok(hits.length >= 4, mood + ' matches ' + hits.length)
    queue.splice(1, Infinity, ...next.tracks)
    flow.setQueue(queue,0)
    assert.deepEqual(flow.info().upcomingMood, {mood, total:6, measured:0, related:hits.length, metadata:0})
  }
  await flush()
})

test('Flow / fast skips leave unstarted rows behind the playhead, never in the next refill', async () => {
  const s = catalog('jump', 18)
  const queue = flow.draw(s, 13)
  await open(s, queue)
  // The player can jump over several rows before the first playing event.
  // They are neither plays nor skips, but appendQueue still knows their ids.
  flow.setQueue(queue, queue.length - 1)
  flow.notePlayed(queue.at(-1)!, false, 'jump-1')
  const past = new Set(queue.map(t => t.id))
  const batch = await flow.more()
  assert.equal(batch.tracks.length, 5)
  assert.ok(batch.tracks.every(t => !past.has(t.id)))
  assert.equal(flow.info().automatic, 1)
  assert.equal(flow.info().stats.skipped, 0)
  flow.setQueue(queue, queue.length - 1)
  const recovered = flow.recover([])
  assert.ok(recovered.extra && !past.has(recovered.extra.id))
  await flush()
})

test('Flow 4.0.1 / the final gate checks the original, alternate, guests and provider', async () => {
  const s = catalog('block')
  const queue = flow.draw(s, 9)
  await open(s, queue)
  const [current, blocked, safe] = queue
  flow.notePlayed(current, false, 'block-1')
  assert.ok(flow.canStart(blocked))
  flow.tasteSet(blocked.artist, 'block')
  flow.listen('partial', current, 30, 'block-1')
  assert.equal(flow.canStart(blocked, safe), false)
  assert.equal(flow.canStart(safe, blocked), false)
  assert.equal(flow.canStart(safe, {...safe, artists:[{name:safe.artist},{name:blocked.artist}]}), false)
  assert.equal(flow.canStart(safe, {...safe, id:'ym:12345', provider:'yandex'}), false)
  assert.deepEqual(flow.recover([blocked.id,safe.id]).ids, [safe.id])
  assert.ok(flow.canStart(safe))
  flow.tasteSet(blocked.artist, 'reset')
  assert.ok(flow.canStart(blocked))
  await flush()
})

test('Flow 4.0.1 / saving two rejected songs to a playlist does not train either one', async () => {
  const providers = await import('../providers/index')
  const s = catalog('save')
  const queue = flow.draw(s, 9)
  await open(s, queue)
  for (const i of [0,1]) {
    flow.setQueue(queue, i)
    flow.notePlayed(queue[i], false, 'save-' + i)
    flow.listen('skipped', queue[i], 4, 'save-' + i)
  }
  const before = flow.info().diagnostics
  const list = await providers.playlistCreate('Flow history')
  assert.equal(await providers.playlistAdd(list.id, flow.stream()), 2)
  assert.equal(flow.info().diagnostics?.samples, before?.samples)
  assert.equal(flow.info().diagnostics?.streak, 2)
  const single = await providers.playlistCreate('One history entry')
  const picker = await providers.playlistCreate('Deliberate choice')
  await providers.playlistAdd(single.id, [queue[0]])
  assert.equal(flow.info().diagnostics?.samples, before?.samples)
  await providers.playlistAdd(picker.id, [queue[0]], true)
  await providers.playlistAdd(picker.id, [queue[0]], true)
  assert.equal(flow.info().diagnostics!.samples, before!.samples + 1)
  await flush()
})

test('Flow 4.0.1 / undo of Next after 30 seconds removes the rejection and preserves listening time', async () => {
  const s = catalog('undo')
  const queue = flow.draw(s, 9)
  await open(s, queue)
  const [first, second] = queue
  flow.notePlayed(first, false, 'late-1')
  const samples = flow.info().diagnostics!.samples
  assert.equal(listenResult(30, 180, false, false), 'partial')
  flow.listen(listenResult(30, 180, true, false), first, 30, 'late-1')
  assert.equal(flow.info().stats.skipped, 1)
  assert.equal(flow.info().diagnostics!.samples, samples + 1)
  flow.setQueue(queue, 1)
  flow.notePlayed(second, false, 'late-2')
  const result = await flow.feedback('undo', first)
  assert.equal(result.tracks[0]?.id, first.id)
  assert.equal(flow.info().diagnostics!.samples, samples)
  assert.equal(flow.info().stats.seconds, 30)
  assert.equal(flow.info().stats.skipped, 0)
  assert.equal(flow.info().stats.partial, 1)
  assert.equal(flow.tasteList().find(a => a.name === first.artist)?.score ?? 0, 0)
  assert.equal((await saved()).activity.plays[0].outcome, 'undone')
  assert.equal((await flow.feedback('undo', first)).tracks.length, 0)
})
