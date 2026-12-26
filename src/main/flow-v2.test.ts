import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track } from '../shared/types'
import { settings } from '../shared/flowSettings'
import { draw, restoreSession, serializeSession, trackKey } from './flow'
import { LocalModel, diagnostics, record } from './flow/learning'
import { rank, cooldown, DAY, type Candidate, type Policy } from './flow/ranking'

const song = (id: string, artist = id): Track => ({
  id,
  artist,
  title: 'Song ' + id,
  kind: 'song',
  provider: 'youtube',
  catalog: true,
  playable: true,
  durationSec: 180
})
const base: Candidate = {
  track: song('test'),
  known: false,
  library: false,
  direct: true,
  context: false,
  distant: false,
  feedback: 0,
  artistTaste: 0,
  source: 0,
  recent: 0,
  affinity: 0.5,
  previous: 0.5,
  agreement: 0,
  rank: 0,
  fatigue: 0,
  sinceLibrary: 0,
  skippedArtist: false,
  preferred: false
}
const policy: Policy = {
  mode: 'auto',
  tuning: settings(),
  novelty: 45,
  streak: 0,
  position: 0,
  experiments: 0
}
const evaluate = (c: Partial<Candidate>, p: Partial<Policy> = {}) =>
  rank({ ...base, ...c }, { ...policy, ...p }, new LocalModel())

test('Flow 2: experiments respect the rolling budget and early skips', () => {
  const distant = { direct: false, distant: true }
  assert.equal(evaluate(distant), null)
  assert.ok(evaluate(distant, { position: 19 })?.experiment)
  assert.equal(evaluate(distant, { position: 20, experiments: 1 }), null)
  assert.equal(evaluate(distant, { position: 99, streak: 2 }), null)
  assert.ok(evaluate({ known: true }, { streak: 3 })!.score > evaluate({ known: true })!.score)
  assert.equal(evaluate({ track: song('remix') }), null)
  assert.ok(evaluate({ track: song('remix') }, { tuning: settings({ versions: true }) }))
  assert.ok(evaluate({ agreement: 2 })!.score > evaluate({})!.score)
  assert.ok(
    evaluate({ track: { ...song('popular'), plays: 2000000 } })!.score >
      evaluate({ track: { ...song('rare'), plays: 8 } })!.score
  )
})

test('Flow 2: learned scores and sound survive restart, bad readings are ignored', () => {
  const m = new LocalModel()
  const sound = { bpm: 145, key: 5, energy: 1, rhythm: 1, bass: 0.7, dynamics: 0.6, brightness: 0.6 }
  assert.ok(evaluate({ sound }, { mode: 'energetic' })!.score > evaluate({ sound }, { mode: 'calm' })!.score)
  m.sound('x', sound)
  m.sound('y', { ...sound, energy: NaN })
  const x = evaluate({ sound })!.features
  m.train(x, 1)
  const restored = new LocalModel(m.save())
  assert.ok(restored.predict(x) > 0.5)
  assert.deepEqual([...restored.sounds.keys()], ['x'])
  restored.train(x, 0, 2)
  assert.ok(restored.predict(x) < 0.5)
  assert.deepEqual(
    [cooldown(0, false, 2), cooldown(0, true, 0), cooldown(0, false, 0), cooldown(-2, false, 0)].map(
      (n) => n / DAY
    ),
    [3, 5, 14, 60]
  )
})

test('Flow 2: diagnostics separate consecutive blocks and reset streak', () => {
  const d = diagnostics()
  for (let i = 0; i < 21; i++) {
    record(d, 'start')
    record(d, i < 20 ? 'early' : 'completed', 5)
  }
  assert.deepEqual(d.windows, [
    { starts: 20, early: 20 },
    { starts: 1, early: 0 }
  ])
  assert.equal(d.streak, 0)
  assert.equal(d.seconds, 105)
})

test('Flow 2: 160 picks with refills and restart keep canonical uniqueness and trusted roots', () => {
  let s = restoreSession({})
  s.anchors = Array.from({ length: 10 }, (_, i) => ({ track: song('root' + i), role: 'like' }))
  s.trackPools = s.anchors.map(({ track }, j) => ({
    id: 'anchor:' + track.id,
    anchor: track,
    source: 'track',
    known: true,
    name: track.artist,
    buckets: { hit: [], recent: [], deep: [] },
    tracks: Array.from({ length: 20 }, (_, i) => song(j + '-' + i, 'artist' + j + '-' + (i % 4)))
  }))
  const first = s.trackPools[0].tracks[0]
  s.trackPools[1].tracks.push({ ...first, id: 'duplicate', provider: 'soundcloud' })
  s.trackPools.push({ ...s.trackPools[0], id: 'chart:ru', tracks: [song('chart')] })
  s.trackPools[0].tracks.push(song('cover'), song('podcast'))
  const songs: Track[] = []
  for (let i = 0; i < 32; i++) {
    if (i === 16) s = restoreSession(JSON.parse(JSON.stringify(serializeSession(s).s)))
    const batch = draw(s, 5)
    assert.equal(batch.length, 5)
    songs.push(...batch)
  }
  assert.equal(new Set(songs.map(trackKey)).size, 160)
  assert.ok(
    songs.every((t, i) => t.artist !== songs[i - 1]?.artist && !['chart', 'cover', 'podcast'].includes(t.id))
  )
  assert.equal(s.direction.experiments, 0)
  assert.equal(s.knownDrawn + s.newDrawn, 160)
})

import { anchorKey, MAX_ANCHORS, pickAnchorReplacement, planRotation, selectAnchors, type AnchorSource } from './flow/anchors'

const ADAY = 86_400_000
const now = 1_800_000_000_000
const tags = (map: Record<string, string[]>) => (t: Track) => map[t.id] ?? []
test('Anchors 2.0: ядро из топа, квоты ролей и без смешивания чужих жанров', () => {
  const rock = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']
  const pop = ['p1', 'p2', 'p3']
  const map: Record<string, string[]> = {}
  for (const id of rock) map[id] = ['rock']
  for (const id of pop) map[id] = ['pop']
  const likes = [...rock, ...pop].map((id, i) => ({ ...song(id, 'artist-' + id), official: i < 2 }))
  const likedAt: Record<string, number> = {}
  rock.forEach((id, i) => (likedAt[id] = now - i * ADAY * 2))
  pop.forEach((id, i) => (likedAt[id] = now - i * ADAY))
  const sel = selectAnchors({
    likes,
    history: [],
    likedAt,
    tagsOf: tags(map),
    now,
    trustedHistory: () => false
  })
  assert.equal(sel.group, 'rock')
  assert.ok(sel.anchors.length <= MAX_ANCHORS)
  assert.equal(sel.anchors.filter((a) => a.role === 'core').length, 4)
  const ids = sel.anchors.map((a) => a.track.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.every((id) => id.startsWith('r')), 'чужой жанр не попал в якоря')
  assert.ok(sel.anchors.some((a) => a.role === 'core' && a.track.id === 'r1'))
})

test('Anchors 2.0: смежная группа подключается только через общий признак', () => {
  const map: Record<string, string[]> = {
    r1: ['rock'], r2: ['rock'], r3: ['rock'], r4: ['rock'],
    i1: ['indie', 'rock'], i2: ['indie', 'rock'],
    j1: ['jazz'], j2: ['jazz']
  }
  const sel = selectAnchors({
    likes: Object.keys(map).map((id) => song(id, 'a-' + id)),
    history: [],
    tagsOf: tags(map),
    now,
    trustedHistory: () => false
  })
  assert.equal(sel.group, 'rock')
  const ids = sel.anchors.map((a) => a.track.id)
  assert.ok(ids.some((id) => id.startsWith('i')), 'смежный indie подключён через rock')
  assert.ok(!ids.some((id) => id.startsWith('j')), 'несвязанный jazz не подмешан')
})

test('Anchors 2.0: пассивная история и автопрослушивания не становятся якорями', () => {
  const map: Record<string, string[]> = { l1: ['rock'], l2: ['rock'] }
  const likes = [song('l1', 'a1'), song('l2', 'a2')]
  const history = [song('h1', 'a3'), song('h2', 'a4'), song('h3', 'a5')]
  for (const id of ['h1', 'h2', 'h3']) map[id] = ['rock']
  const sel = selectAnchors({
    likes,
    history,
    tagsOf: tags(map),
    trustedHistory: (t) => t.id === 'h1',
    playedAt: { h1: now - ADAY, h2: now - ADAY, h3: now - ADAY },
    now
  })
  const ids = sel.anchors.map((a) => a.track.id)
  assert.ok(ids.includes('h1'), 'доверенная история допустима')
  assert.ok(!ids.includes('h2') && !ids.includes('h3'), 'пассивный autoplay отсечён')
})

test('Anchors 2.0: реакции продвигаются в session-слоты, резерв заменяется, удалённое и дубли не возвращаются', () => {
  const map: Record<string, string[]> = {}
  const likes = Array.from({ length: 9 }, (_, i) => {
    const id = 't' + i
    map[id] = ['rock']
    return song(id, 'artist-' + i)
  })
  // дубль того же трека под другим провайдером
  const duplicate = { ...song('dup', 'artist-0'), title: likes[0].title }
  const base = { likes: [...likes, duplicate], history: [], tagsOf: tags(map), now, trustedHistory: () => false }
  const first = selectAnchors(base)
  assert.ok(first.anchors.length <= MAX_ANCHORS)
  const reserve = first.anchors.filter((a) => a.role === 'session')
  assert.equal(reserve.length, 2, 'до реакций session-слоты заняты резервом')
  const reaction = song('react', 'artist-r')
  map['react'] = ['rock']
  const withReaction = selectAnchors({ ...base, reactions: [reaction] })
  assert.ok(withReaction.anchors.some((a) => a.track.id === 'react' && a.role === 'session'))

  const removedId = first.anchors[0].track.id
  const afterRemove = selectAnchors({ ...base, removed: [anchorKey(likes[0]), removedId] })
  assert.ok(!afterRemove.anchors.some((a) => a.track.id === removedId))
  assert.equal(new Set(afterRemove.anchors.map((a) => anchorKey(a.track))).size, afterRemove.anchors.length)

  const plan = planRotation({
    ...base,
    current: first.anchors,
    reactions: [reaction],
    limit: 2,
    anchorScore: new Map([['t0', 5]]),
    anchorYield: new Map([['t0', 8]])
  })
  assert.ok(plan.keep.some((a) => a.track.id === 't0'), 'успешное ядро сохранено')
  assert.ok(plan.replacements.some((r) => r.next.id === 'react' && r.role === 'session'))
})

test('Anchors 2.0: ротация по качеству, pin и пустые пулы, малая библиотека без метаданных', () => {
  const map: Record<string, string[]> = {}
  const likes = Array.from({ length: 8 }, (_, i) => {
    const id = 'x' + i
    map[id] = ['rock']
    return song(id, 'ax-' + i)
  })
  const current = [
    { track: likes[0], role: 'core' as const },
    { track: likes[1], role: 'core' as const },
    { track: likes[2], role: 'recent' as const },
    { track: likes[3], role: 'adjacent' as const }
  ]
  const base = { likes, history: [], tagsOf: tags(map), now, trustedHistory: () => false, current }
  const score = new Map([['x0', 4], ['x1', -3], ['x2', -2], ['x3', 0]])
  const plan = planRotation({
    ...base,
    current,
    anchorScore: score,
    pinned: ['x2'],
    hasPool: (t) => t.id !== 'x4',
    limit: 2
  })
  assert.ok(plan.keep.some((a) => a.track.id === 'x2'), 'pin не трогается')
  assert.ok(!plan.add.some((t) => t.id === 'x4'), 'пустой пул не предлагается')
  assert.ok(plan.replacements.some((r) => r.old.track.id === 'x1' && r.next.id !== 'x4'))

  const small = selectAnchors({
    likes: [song('s1', 'no-meta'), song('s2', 'no-meta')],
    history: [],
    now,
    trustedHistory: () => false
  })
  assert.equal(small.anchors.length, 2, 'малая библиотека без метаданных всё равно даёт якоря')
})

test('Anchors 2.0: длинная серия ротаций не плодит дубли и не возвращает удалённое', () => {
  const map: Record<string, string[]> = {}
  const likes = Array.from({ length: 30 }, (_, i) => {
    const id = 'long' + i
    map[id] = [i < 18 ? 'rock' : 'pop']
    return song(id, 'long-a-' + i)
  })
  const removed = new Set([anchorKey(likes[0])])
  const base: AnchorSource = { likes, history: [], tagsOf: tags(map), now, trustedHistory: () => false, removed }
  let current = selectAnchors(base).anchors
  const pinned = current[0].track.id
  let changes = 0
  for (let round = 0; round < 40; round++) {
    const score = new Map<string, number>()
    const yieldMap = new Map<string, number>()
    for (const a of current) {
      score.set(a.track.id, round % 3 === 0 ? -4 : 1)
      yieldMap.set(a.track.id, round % 2)
    }
    const plan = planRotation({
      ...base,
      current,
      anchorScore: score,
      anchorYield: yieldMap,
      limit: 2,
      pinned: [pinned]
    })
    assert.ok(plan.keep.some(a => a.track.id === pinned))
    changes += plan.replacements.length
    current = [...plan.keep, ...plan.replacements.map((r) => ({ track: r.next, role: r.role }))]
    const ids = current.map((a) => a.track.id)
    assert.ok(ids.length <= MAX_ANCHORS)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(!ids.includes(likes[0].id), 'удалённое не вернулось')
  }
  assert.ok(changes > 0)
  const replacement = pickAnchorReplacement({ ...base, current }, current[0])
  assert.ok(replacement && !current.some((a) => a.track.id === replacement.id))
})

test('Anchors 2.0: без жанров общий резерв, любимый артист первым, замена и ротация вне текущих 12', () => {
  const likes = Array.from({ length: 24 }, (_, i) => song('u' + i, 'Artist ' + (i < 6 ? 0 : i)))
  for (const tagList of [[], ['rock']]) {
    const input = { likes, history: [] as Track[], tagsOf: () => tagList, now, trustedHistory: () => false }
    const sel = selectAnchors(input)
    assert.equal(sel.anchors.length, 12)
    assert.equal(sel.anchors[0].track.artist, 'Artist 0')
    const core = sel.anchors.filter((a) => a.role === 'core')
    assert.equal(core.length, 4)
    assert.equal(new Set(core.map((a) => a.track.artist)).size, core.length, 'в ядре сначала разные исполнители')
    assert.ok(core.some((a) => a.track.artist === 'Artist 0'))
    const replacement = pickAnchorReplacement({ ...input, current: sel.anchors }, sel.anchors[0])
    assert.ok(replacement, 'замена находит резерв за пределами текущих 12')
    assert.ok(!sel.anchors.some((a) => a.track.id === replacement.id))
    const plan = planRotation({
      ...input,
      current: sel.anchors,
      anchorScore: new Map([[sel.anchors[0].track.id, -8]])
    })
    assert.equal(plan.replacements[0]?.old.track.id, sel.anchors[0].track.id, 'слабый якорь ротируется первым')
  }

  const many = Array.from({ length: 2000 }, (_, i) => song('m' + i, 'Artist ' + (i < 6 ? 0 : i)))
  const big = selectAnchors({
    likes: many,
    history: [],
    tagsOf: () => ['rock'],
    now,
    trustedHistory: () => false
  })
  assert.equal(big.anchors[0].track.artist, 'Artist 0', 'на большой библиотеке любимый артист первый')
})

test('Anchors 2.0: реакции строго session, смежные строго adjacent, чужие жанры не подмешиваются', () => {
  const map: Record<string, string[]> = {
    r1: ['rock'], r2: ['rock'], r3: ['rock'], r4: ['rock'], r5: ['rock'],
    i1: ['indie', 'rock'], i2: ['indie', 'rock'],
    p1: ['pop'], p2: ['pop']
  }
  const likes = ['r1', 'r2', 'r3', 'r4', 'r5', 'p1', 'p2'].map((id) => ({ ...song(id, 'a-' + id), official: id === 'r1' }))
  const reaction = song('react', 'a-react')
  map.react = ['rock']
  const sel = selectAnchors({
    likes: [...likes, ...['i1', 'i2'].map((id) => song(id, 'a-' + id))],
    history: [],
    reactions: [reaction],
    tagsOf: tags(map),
    now,
    trustedHistory: () => false
  })
  assert.ok(sel.anchors.some((a) => a.track.id === 'react' && a.role === 'session'))
  assert.ok(!sel.anchors.some((a) => a.track.id === 'react' && a.role === 'core'))
  assert.ok(sel.anchors.filter((a) => a.track.id.startsWith('i')).every((a) => a.role === 'adjacent'))
  assert.ok(!sel.anchors.some((a) => a.track.id.startsWith('p')), 'чужой жанр не попал в якоря')

  const foreign = song('foreign', 'a-foreign')
  map.foreign = ['pop']
  const withForeign = selectAnchors({
    likes,
    history: [],
    reactions: [foreign],
    tagsOf: tags(map),
    now,
    trustedHistory: () => false
  })
  assert.ok(!withForeign.anchors.some((a) => a.track.id === 'foreign'), 'чужая реакция не ломает направление')
})

test('Anchors 2.0: 4/3/2/2/1, ручное направление и реакции после восстановления', () => {
  const likes = Array.from({length: 40}, (_,i) => song('s'+i, 'artist'+i))
  const input = {
    likes, history: [], now, preferredGenres: ['rock'],
    likedAt: Object.fromEntries(likes.map(t => [t.id,now-ADAY])),
    tagsOf: (t: Track) => {
      const i = Number(t.id.slice(1))
      return i < 13 ? ['rock'] : i < 15 ? ['indie','rock'] : ['jazz']
    }
  }
  const selection = selectAnchors(input)
  assert.equal(selection.group,'rock')
  assert.deepEqual(['core','recent','forgotten','session','adjacent'].map(role =>
    selection.anchors.filter(a => a.role === role).length), [4,3,2,2,1])
  const s = restoreSession({})
  s.anchors = selection.anchors
  s.anchorGroup = selection.group
  s.anchorReactions = likes.slice(0,13).filter(t => !s.anchors.some(a => a.track.id === t.id))
  s.removedAnchors.add('removed')
  const restored = restoreSession(JSON.parse(JSON.stringify(serializeSession(s).s)))
  assert.equal(restored.anchorGroup,'rock')
  assert.ok(restored.removedAnchors.has('removed'))
  assert.deepEqual(restored.anchorReactions,s.anchorReactions)
  const plan = planRotation({...input,current:restored.anchors,reactions:restored.anchorReactions,force:true})
  const after = [...plan.keep,...plan.replacements.map(r => ({track:r.next,role:r.role}))]
  assert.equal(after.filter(a => a.role === 'session').length,2)
  assert.equal(after.filter(a => a.role === 'core').length,4)
  assert.ok(after.every(a => Number(a.track.id.slice(1)) < 15))
})

import { chapter, newPlan, targets } from './flow/planning'

test('Flow 3: changes depend on reactions and survive hourly boundaries', () => {
  const plan = newPlan()
  assert.equal(chapter(8*3600,plan).home,1)
  plan.skips = [false,false,false,false]
  plan.acceptedAt = 3500
  assert.ok(chapter(3600,plan).bridge > 0.75)
  assert.ok(Math.abs(chapter(3599,plan).home-chapter(3601,plan).home)<0.01)
  plan.skips.push(true,true,true)
  assert.equal(chapter(3700,plan).home,1)
  plan.skips=[]
  const normal = targets('auto', 40, 35, plan, 0)
  for (const [key, value] of Object.entries({ artist: 0.35, similar: 0.4, favorite: 0.15, bold: 0.1 })) {
    assert.ok(Math.abs(normal[key as keyof typeof normal] - value) < 0.0001)
  }
  assert.ok(targets('familiar', 40, 35, plan, 0).favorite > normal.favorite)
  assert.ok(targets('discovery', 40, 35, plan, 0).similar > normal.similar)
  assert.equal(targets('auto', 40, 0, plan, 0).bold, 0)
  plan.skips = [true, false, true, false, true]
  assert.ok(targets('auto', 40, 35, plan, 0).bold < normal.bold)
  assert.equal(targets('auto', 40, 35, plan, 2).bold, 0)
})

test('Flow 2.1: 6 hours with restart, enough songs in each group and bounded planning history', (ctx) => {
  let s = restoreSession({})
  const counts = { artist: 0, similar: 0, favorite: 0, bold: 0, heard: 0 }
  for (const group of ['artist', 'similar', 'bold', 'favorite']) {
    for (let j = 0; j < 4; j++) {
      const root = song(group + 'root' + j)
      const tracks = Array.from({ length: 18 }, (_, i) => song(group + j + 'song' + i))
      if (group === 'favorite') {
        s.shelf.push(...tracks)
        s.direction.liked.push(...tracks.map((t) => t.id))
        tracks.forEach((t) => s.libraryIds.add(t.id))
      } else {
        s.anchors.push({ track: root, role: group === 'bold' ? 'adjacent' : 'core' })
        s.trackPools.push({
          id: 'anchor:' + root.id,
          anchor: root,
          name: root.artist,
          known: true,
          source: 'track',
          buckets: { hit: [], recent: [], deep: [] },
          tracks
        })
      }
      if (group === 'artist' || group === 'favorite')
        tracks.forEach((t) => s.libraryArtists.add(t.artist.toLowerCase()))
    }
  }
  for (let i = 0; i < 24; i++) {
    if (i === 12) s = restoreSession(JSON.parse(JSON.stringify(serializeSession(s).s)))
    const batch = draw(s, 5)
    assert.equal(batch.length, 5)
    assert.equal(s.stats.seconds, i * 900)
    for (const t of batch) counts[s.routes.get(t.id)!.selection!.group]++
    s.stats.seconds += 900
  }
  ctx.diagnostic(JSON.stringify(counts))
  assert.equal(s.direction.plan.drawn.length, 40)
  for (const [key, n] of Object.entries({ artist: 42, similar: 48, favorite: 18, bold: 12 })) {
    assert.ok(Math.abs(counts[key as keyof typeof counts] - n) <= 6, JSON.stringify(counts))
  }
})

test('Flow 2.1: sparse catalog, heard copies, relative popularity and dubious uploads', () => {
  const sparse = { ...song('sparse'), catalog: false, provider: 'soundcloud' as const }
  assert.ok(evaluate({ track: sparse, rank: 99 }))
  assert.ok(
    evaluate({ track: sparse, relative: 1 })!.score > evaluate({ track: sparse, relative: 0.01 })!.score
  )
  assert.equal(evaluate({ track: { ...sparse, title: 'UnOfficial fan edit' } }), null)
  assert.ok(
    evaluate(
      { track: { ...sparse, title: 'Remix', official: true } },
      { tuning: settings({ versions: true }) }
    )
  )
  const s = restoreSession({})
  s.anchors = [{ track: song('seed'), role: 'core' }]
  s.direction.familiarKeys = [trackKey(sparse)]
  s.trackPools = [
    {
      id: 'one',
      source: 'track',
      anchor: s.anchors[0].track,
      name: 'seed',
      known: true,
      buckets: { hit: [], recent: [], deep: [] },
      tracks: [{ ...sparse, id: 'other-copy' }]
    }
  ]
  assert.equal(draw(s, 8).length, 1)
  assert.equal(s.routes.get('other-copy')?.selection?.group, 'heard')
  assert.deepEqual(draw(s, 8), [])
})

import { musicTrack, relatedTracksFromPage } from './providers/youtube'
import { asTrack } from './validators'

test('Flow 2.1: only labelled YouTube play counts survive IPC and original rank matters', () => {
  const row = {
    id: '12345678901',
    title: 'Track',
    flex_columns: [{ title: 'Track' }, { title: '2026' }, { title: '3:02' }]
  }
  assert.equal(musicTrack(row)?.plays, undefined)
  row.flex_columns.push({ title: '1,2 млн прослушиваний' })
  assert.equal(asTrack(musicTrack(row))?.plays, 1200000)
  assert.ok(
    evaluate({ track: { ...song('top'), catalogRank: 1 } })!.score >
      evaluate({ track: { ...song('deep'), catalogRank: 60 } })!.score
  )
})

test('Flow 2.1: repeated radio feeds count once, another provider confirms a song', () => {
  for (const independent of [false, true]) {
    const s = restoreSession({})
    s.anchors = [0, 1, 2].map((i) => ({ role: 'core', track: song('source' + i) }))
    s.trackPools = s.anchors.map(({ track }, i) => ({
      id: 'anchor:' + track.id,
      source: 'track',
      anchor: track,
      name: track.artist,
      known: true,
      buckets: { hit: [], recent: [], deep: [] },
      tracks: [
        { ...song('match'), id: 'match' + i, provider: i === 2 && independent ? 'soundcloud' : 'youtube' }
      ]
    }))
    const [chosen] = draw(s, 3)
    assert.equal(s.routes.get(chosen.id)?.selection?.agreement, Number(independent))
  }
})

test('Flow 3: 621 YouTube likes, partial tags, featured artists, rotation and pins', () => {
  const likes = Array.from({length:621},(_,i) => song('yt:'+i,'A'+(i<36 ? 0 : 1+(i-36)%351)))
  for (const n of [0,2,352]) {
    const input = {likes,history:[],tagsOf:(t:Track)=>Number(t.artist.slice(1))<n ? ['rock'] : []}
    const selected = selectAnchors(input).anchors
    assert.equal(selected.length,12)
    assert.ok(new Set(selected.map(a=>a.track.artist)).size>=8)
    assert.ok(selected.filter(a=>a.track.artist==='A0').length<=2)
  }
  likes.forEach((t,i)=>{t.artists=[{name:t.artist}, {name:i%3 ? 'Guest' : 'Guest'+i}]})
  const input={likes,history:[]}
  let current=selectAnchors(input).anchors
  const pinned=[current[0].track.id]
  for(let round=0;round<8;round++){
    const plan=planRotation({...input,current,pinned,force:true})
    current=[...plan.keep,...plan.replacements.map(r=>({track:r.next,role:r.role}))]
    assert.ok(current.some(a=>a.track.id===pinned[0]))
    assert.ok(current.filter(a=>a.track.artists?.some(p=>p.name==='Guest')).length<=2)
    assert.ok(new Set(current.map(a=>a.track.artist)).size>=8)
  }
  const solo=likes.slice(0,10)
  assert.equal(selectAnchors({likes:solo,history:[]}).anchors.length,10)
  assert.equal(selectAnchors({...input,manual:solo}).anchors.filter(a=>a.role==='manual').length,10)
})

test('Flow 3: seven feeds, 120 candidates, first ten and rolling windows across refills', () => {
  let s=restoreSession({})
  for(let j=0;j<7;j++){
    const anchor=song('yt:root'+j)
    s.anchors.push({track:anchor,role:'core'})
    s.trackPools.push({id:'anchor:'+anchor.id,anchor,source:'track',known:true,name:anchor.artist,
      buckets:{hit:[],recent:[],deep:[]},tracks:Array.from({length:j===0?18:17},(_,i)=>
        song('yt:'+j+'-'+i,'artist'+((j*17+i)%85)))})
  }
  s.anchorScore.set('yt:root0',100)
  const sources:string[]=[]
  for(let batch=0;batch<16;batch++){
    if(batch===6) s=restoreSession(JSON.parse(JSON.stringify(serializeSession(s).s)))
    for(const t of draw(s,5)){
      const id=s.routes.get(t.id)?.anchorId
      assert.ok(id)
      sources.push(id)
      assert.ok(sources.slice(-8).filter(v=>v===id).length<=2)
    }
  }
  assert.equal(sources.length,80)
  assert.ok(new Set(sources.slice(0,10)).size>=4)
})

import { confirmedImports } from './youtubeImport'
test('Flow 3: imported IDs require a unique matching original and version', () => {
  const copy = song('yt:example0001','Artist')
  const original:Track = {...copy,id:'ym:1',provider:'yandex'}
  const hit = {at:Date.now(),track:copy}
  const entries = {'ym:1':hit}
  assert.deepEqual(confirmedImports([copy],[original],entries),[original])
  assert.deepEqual(confirmedImports([copy],[],entries),[])
  assert.deepEqual(confirmedImports([copy],[{...original,durationSec:230}],entries),[])
  assert.deepEqual(confirmedImports([{...copy,title:copy.title+' Live'}],[original],entries),[])
  assert.deepEqual(confirmedImports([copy],[original,{...original,id:'ym:2'}],{...entries,'ym:2':hit}),[])
})

test('Flow 3: single artist album relaxes spacing without bypassing a block', () => {
  const s=restoreSession({})
  s.shelf=Array.from({length:6},(_,i)=>({...song('solo'+i,'Solo'),album:'Album'}))
  s.direction.liked=s.shelf.map(t=>t.id)
  assert.equal(draw(s,3).length,3)
  s.blocked.add('solo')
  assert.deepEqual(draw(s,3),[])
})

test('Flow 3: original dates outrank a bulk import and identify forgotten favorites', () => {
  const likes=Array.from({length:50},(_,i)=>song('bulk'+i))
  const likedAt=Object.fromEntries(likes.map(t=>[t.id,now]))
  for(const i of [1,2,3]) likedAt['bulk'+i]=now-i*ADAY
  for(const i of [4,5]) likedAt['bulk'+i]=now-100*ADAY
  const {anchors}=selectAnchors({likes,likedAt,history:[],now})
  assert.deepEqual(anchors.filter(a=>a.role==='recent').map(a=>a.track.id),['bulk1','bulk2','bulk3'])
  assert.deepEqual(new Set(anchors.filter(a=>a.role==='forgotten').map(a=>a.track.id)),new Set(['bulk4','bulk5']))
})

test('Flow 3: related sections exclude messages, non-tracks, the original and duplicates', () => {
  const row = { id: 'example0001', title: 'One', item_type: 'song' }
  const seed = 'example0002'
  assert.deepEqual(relatedTracksFromPage({ text: 'Unavailable' }, seed), [])
  const page = { contents: [
    { contents: [null, row, { ...row, id: seed }, { ...row, id: 'example0003', item_type: 'album' }] },
    { contents: [row, { id: 'x' }] }, {}
  ] }
  assert.deepEqual(relatedTracksFromPage(page, seed).map(t => t.id), ['yt:' + row.id])
})
