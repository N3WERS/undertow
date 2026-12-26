import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { Track } from '../shared/types'
import type { FlowSound } from '../shared/flowSound'
import { directions, transition } from './flow/directions'
import { LocalModel } from './flow/learning'
import { flushJsonWrites } from './jsonStore'
import { nextGap, recall } from './flow/planning'
import {
  draw,
  flushFlowStores,
  info,
  listen,
  notePlayed,
  order,
  resetTaste,
  resume,
  restoreSession,
  serializeSession,
  signal,
  trackKey
} from './flow'

const song = (id: string, artist = id, extra: Partial<Track> = {}): Track => ({
  id,
  artist,
  title: 'Song ' + id,
  kind: 'song',
  provider: 'youtube',
  catalog: true,
  playable: true,
  durationSec: 180,
  ...extra
})

const sound = (energy = 0.7): FlowSound => ({
  energy,
  bass: 0.5,
  brightness: 0.6,
  rhythm: 0.6,
  dynamics: 0.5,
  key: 5,
  bpm: 120
})

function dna(input: {
  seeds: Track[]
  feedback?: Track[]
  adjacent?: Track[]
  rejected?: Track[]
  recent?: Track[]
  weight?: (t: Track) => number
  tags: Record<string, string[]>
  sounds?: Record<string, FlowSound>
}) {
  return directions({
    seeds: input.seeds,
    feedback: input.feedback ?? [],
    rejected: input.rejected ?? [],
    adjacent: input.adjacent ?? [],
    genre: '',
    recent: input.recent ?? [],
    artist: (t) => t.artist.toLowerCase(),
    tags: (t) => input.tags[t.id] ?? [],
    sound: (t) => input.sounds?.[t.id],
    source: () => undefined,
    weight: input.weight ?? (() => 1)
  })
}

test('Flow 2.2: DNA keeps separate groups, context choice and incompatible favourites apart', () => {
  const rock = ['r1', 'r2', 'r3'].map((id) => song(id, 'rock-' + id))
  const jazz = ['j1', 'j2'].map((id) => song(id, 'jazz-' + id))
  const electronic = [song('e1', 'elec-1'), song('e2', 'elec-2')]
  const tags: Record<string, string[]> = {
    r1: ['rock'],
    r2: ['rock'],
    r3: ['rock'],
    j1: ['jazz'],
    j2: ['jazz'],
    e1: ['electronic'],
    e2: ['electronic'],
    'new-rock': ['rock'],
    'new-jazz': ['jazz'],
    'new-elec': ['electronic']
  }
  const sounds: Record<string, FlowSound> = {
    r1: sound(0.8),
    r2: sound(0.82),
    j1: sound(0.2),
    j2: sound(0.22),
    e1: sound(0.6),
    e2: sound(0.62)
  }
  const d = dna({
    seeds: [...rock, ...jazz],
    feedback: [rock[0]],
    adjacent: electronic,
    recent: [rock[1], rock[2]],
    tags,
    sounds,
    weight: (t) => (t.artist.startsWith('rock') ? 24 : 5)
  })
  assert.ok(d.count >= 3, 'rock, jazz and adjacent electronic are separate groups')
  assert.equal(d.adjacentGroups, 1)
  const rockCandidate = d.measure(song('new-rock'), 'anchor:r1')
  const jazzCandidate = d.measure(song('new-jazz'), 'anchor:j1')
  assert.ok(rockCandidate.home > jazzCandidate.home, 'context picks the weighted rock group')
  assert.ok(jazzCandidate.home < 0, 'an unrelated favourite group is not mixed into home')
  const homeFit = transition(rockCandidate, 0)
  const foreignFit = transition(jazzCandidate, 0)
  assert.ok(homeFit.score > foreignFit.score, 'incompatible favourite is penalised')
  const adjacentCandidate = d.measure(song('new-elec'), 'anchor:e1')
  assert.ok(adjacentCandidate.next > 0.4, 'adjacent direction remains reachable')
})

test('Flow 2.2: adjacent anchors survive the primary group cap', () => {
  const tags: Record<string, string[]> = {}
  const seeds = Array.from({ length: 40 }, (_, i) => {
    const id = 'seed' + i
    tags[id] = ['tag-' + i]
    return song(id, 'seed-a-' + i)
  })
  const adjacent = ['adj1', 'adj2'].map((id, i) => {
    tags[id] = ['adj-tag-' + i]
    return song(id, 'adj-a-' + i)
  })
  tags['bridge-candidate'] = ['adj-tag-0']
  const d = dna({
    seeds,
    adjacent,
    tags,
    weight: (t) => (t.id.startsWith('adj') ? 0 : 5),
    recent: [seeds[39]]
  })
  assert.ok(d.count <= 26, 'primary clusters are bounded')
  assert.equal(d.adjacentGroups, 2, 'both neighbouring anchors keep their own groups')
  assert.ok(d.measure(song('bridge-candidate'), 'anchor:adj1').next > 0.4)
})

test('Flow 2.2: transition bridge needs both next direction and continuity with last three songs', () => {
  const tags: Record<string, string[]> = {
    r1: ['rock'],
    r2: ['rock'],
    r3: ['rock'],
    e1: ['electronic'],
    reach: ['electronic', 'rock'],
    far: ['electronic']
  }
  const seeds = ['r1', 'r2', 'r3'].map((id) => song(id, 'rock-' + id))
  const adjacent = ['e1'].map((id) => song(id, 'elec-' + id))
  const d = dna({
    seeds,
    adjacent,
    recent: seeds,
    tags,
    weight: () => 5
  })
  const reachable = d.measure(song('reach'), 'anchor:E')
  const unreachable = d.measure(song('far'), 'anchor:E')
  assert.ok(reachable.continuity > 0.25 && reachable.next > 0.25)
  assert.ok(unreachable.continuity < 0.25 && unreachable.next > 0.25)
  assert.equal(transition(reachable, 1).bridge, true)
  assert.equal(transition(unreachable, 1).bridge, false)
  assert.ok(transition(reachable, 1).score > transition(reachable, 0).score)
  // Manual context is protected from bridge experiments in the planner path.
  const s = restoreSession({})
  s.anchors = [{ track: song('root', 'Root'), role: 'manual' }]
  s.trackPools = [
    {
      id: 'anchor:root',
      source: 'track',
      anchor: s.anchors[0].track,
      name: 'Root',
      known: true,
      buckets: { hit: [], recent: [], deep: [] },
      tracks: [song('a1', 'A'), song('a2', 'B'), song('a3', 'C')]
    }
  ]
  const first = draw(s, 2)
  const before = serializeSession(s).s
  const ids = first.map((t) => t.id)
  const root = path.join(process.env.TEMP || '.', 'undertow-test-stub')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'flow-session.json'),
    JSON.stringify({ v: 1, at: Date.now(), s: before, queue: first, index: 0 }),
    'utf8'
  )
  resume()
  const reordered = order([...ids].reverse())
  assert.deepEqual(new Set(reordered), new Set(ids))
  assert.deepEqual(order(ids), order(ids))
  const after = serializeSession(s).s as { direction: { plan: { drawn: unknown } }; stream: unknown }
  const prior = before as { direction: { plan: { drawn: unknown } }; stream: unknown }
  assert.deepEqual(after.direction.plan.drawn, prior.direction.plan.drawn)
  assert.deepEqual(after.stream, prior.stream)
})

test('Flow 2.2: fatigue decays, reactions and manual repeats lower it, temporary skips do not persist', async () => {
  const now = 1_800_000_000_000
  const m = new LocalModel()
  const x = sound()
  m.sound('x', x)
  for (let i = 0; i < 4; i++) m.update('x', 'artist', 'start', now)
  const fresh = m.fatigue('x', 'artist', now)
  assert.ok(fresh > 10)
  const week = m.fatigue('x', 'artist', now + 7 * 86_400_000)
  const month = m.fatigue('x', 'artist', now + 28 * 86_400_000)
  assert.ok(week > 0 && week < fresh, 'weekly decay is gradual')
  assert.ok(month < week, 'fatigue keeps fading over time')
  m.update('x', 'artist', 'skip', now)
  const afterSkip = m.fatigue('x', 'artist', now)
  assert.ok(afterSkip > fresh)
  m.update('x', 'artist', 'good', now)
  const afterGood = m.fatigue('x', 'artist', now)
  assert.ok(afterGood < afterSkip, 'a positive reaction eases cooling')
  m.update('x', 'artist', 'manual', now)
  assert.ok(m.fatigue('x', 'artist', now) < afterGood, 'manual replay lowers fatigue')

  const root = path.join(process.env.TEMP || '.', 'undertow-test-stub')
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, 'flow-session.json')
  const modelFile = path.join(root, 'flow-model.json')
  const temp = song('yt:v22-temp', 'Temp Artist')
  flushFlowStores()
  await flushJsonWrites()
  fs.writeFileSync(
    file,
    JSON.stringify({ v: 1, at: Date.now(), s: { stream: [temp] }, queue: [temp], index: 0 }),
    'utf8'
  )
  resume()
  resetTaste()
  flushFlowStores()
  await flushJsonWrites()
  listen('skipped', temp, 3)
  flushFlowStores()
  await flushJsonWrites()
  const quick = JSON.parse(fs.readFileSync(modelFile, 'utf8')) as { exposure: [string, unknown][] }
  assert.equal(quick.exposure.some(([id]) => id === 't:' + trackKey(temp)), false)
  notePlayed(temp)
  listen('skipped', temp, 45)
  flushFlowStores()
  await flushJsonWrites()
  const cooled = JSON.parse(fs.readFileSync(modelFile, 'utf8')) as {
    exposure: [string, { cooling: number }][]
  }
  const entry = cooled.exposure.find(([id]) => id === 't:' + trackKey(temp))
  assert.ok(entry && entry[1].cooling > 0, 'a real skip still cools track and artist')
})

test('Flow 2.2: recall is attainable for forgotten favourites and cannot repeat back-to-back', () => {
  const base = {
    group: 'favorite' as const,
    gap: 9,
    streak: 0,
    manual: false,
    forgotten: true,
    home: 0.5,
    continuity: 0.5,
    fatigue: 0
  }
  assert.equal(recall(base), true)
  assert.equal(recall({ ...base, gap: 8 }), false)
  assert.equal(recall({ ...base, streak: 1 }), false)
  assert.equal(recall({ ...base, manual: true }), false)
  assert.equal(recall({ ...base, fatigue: 3 }), false)
  assert.equal(recall({ ...base, continuity: -0.8 }), false)
  assert.equal(recall({ ...base, home: 0.2, continuity: 0.1 }), false)
  let gap = 9
  gap = nextGap(gap, true)
  assert.equal(recall({ ...base, gap }), false, 'the recalled song resets the gap')
  for (let i = 0; i < 9; i++) gap = nextGap(gap, false)
  assert.equal(recall({ ...base, gap }), true)
})

test('Flow 2.2: replay is a one-time signal tied to the original flow origin', () => {
  const m = new LocalModel()
  const key = 'track-key'
  m.discover(key, { features: [1, 0, 1], anchor: 'anchor-1', source: 'catalog:1' })
  const restored = new LocalModel(m.save())
  const origin = restored.revisit(key)
  assert.equal(origin?.anchor, 'anchor-1')
  assert.equal(origin?.source, 'catalog:1')
  assert.deepEqual(origin?.features, [1, 0, 1])
  const before = restored.predict([1, 0, 1])
  restored.train(origin!.features, 1, 6)
  assert.ok(restored.predict([1, 0, 1]) > before)
  assert.equal(restored.revisit(key), undefined, 'origin is consumed once')
})

test('Flow 2.2: flow replay ignores undiscovered tracks and updates its history once', async () => {
  const root = path.join(process.env.TEMP || '.', 'undertow-test-stub')
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, 'flow-session.json')
  const learnedFile = path.join(root, 'flow-learned.json')
  const track = song('yt:v22-replay', 'Replay Artist')
  const other = song('yt:v22-unknown', 'Unknown Artist')
  const route = () => ({
    seed: 'anchor',
    anchorId: 'anchor-v22',
    sourceId: 'anchor:seed-v22',
    selection: { group: 'similar' }
  })
  flushFlowStores()
  await flushJsonWrites()
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      at: Date.now(),
      queue: [track, other],
      index: 0,
      s: {
        stream: [track, other],
        routes: [
          [track.id, route()],
          [other.id, route()]
        ],
        direction: {
          features: [
            [track.id, [1, 0, 1, 0]],
            [other.id, [1, 0, 1, 0]]
          ],
          liked: [],
          last: []
        }
      }
    }),
    'utf8'
  )
  resume()
  resetTaste()
  notePlayed(track)
  assert.equal(info().diagnostics!.replays, 0)
  signal('replay', track)
  assert.equal(info().diagnostics!.replays, 1)
  flushFlowStores()
  await flushJsonWrites()
  const firstLearned = JSON.parse(fs.readFileSync(learnedFile, 'utf8')) as {
    anchors: Record<string, { score: number }>
    sources: Record<string, { score: number }>
  }
  assert.ok((firstLearned.anchors['anchor-v22']?.score ?? 0) > 0)
  assert.ok((firstLearned.sources['anchor:seed-v22']?.score ?? 0) > 0)
  // Second manual replay and an unrelated manual start must not count again.
  signal('replay', track)
  signal('replay', other)
  assert.equal(info().diagnostics!.replays, 1)
  flushFlowStores()
  await flushJsonWrites()
  const saved = new LocalModel(JSON.parse(fs.readFileSync(path.join(root, 'flow-model.json'), 'utf8')))
  assert.equal(saved.choices.get(track.id), 2)
  assert.equal(saved.choices.get(other.id), 1)
  assert.equal(saved.examples, 1, 'only the discovery return trained the original features')
  const secondLearned = JSON.parse(fs.readFileSync(learnedFile, 'utf8')) as {
    anchors: Record<string, { score: number }>
  }
  assert.equal(secondLearned.anchors['anchor-v22']?.score, firstLearned.anchors['anchor-v22']?.score)
})
