import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track } from '../../shared/types'
import { neighborhood, stylePlan, COURSE_LENGTH } from './course'
import { directions } from './directions'
import { listeningWeight, representatives, sharedListening } from './profile'
import { selectAnchors, planRotation } from './anchors'
import { DAY } from './ranking'

const song = (id: string, artist = id): Track => ({
  id: 'yt:' + id, title: 'Track ' + id, artist, kind: 'song', provider: 'youtube',
  playable: true, durationSec: 180
})
const artist = (t: Track) => t.artist
const tags = (t: Track) => [t.artist.split('-')[0]]
const songs = (style: string, n: number) => Array.from({ length: n }, (_, i) => song(style + '-' + i))
const rock = songs('rock', 60), jazz = songs('jazz', 10), pop = songs('pop', 9)
const net = neighborhood({ pools: [], origin: () => undefined, artist, tags, sound: () => undefined })

test('Flow: repeated listening across days outweighs previews and one session, even far down the library', () => {
  const now = 1800000000000
  const weight = (days: number, finishes: number, seconds: number, age = 0, recent = true) =>
    listeningWeight(jazz[0], { id: jazz[0].id, days, finishes, seconds,
      last: now, lastEngaged: now - age * DAY, minutes: null }, 0, recent, now)
  assert.ok(weight(4, 4, 700) > weight(1, 4, 700))
  assert.ok(weight(1, 1, 170) > weight(1, 0, 20))
  assert.ok(weight(2, 2, 350) > weight(2, 2, 350, 50))
  assert.equal(weight(2, 2, 350, 0, false), weight(2, 2, 350, 50, false))
  const reps = representatives([...rock, ...pop, ...jazz, song('repeat', 'rock-0')], artist, tags,
    t => t === jazz[8] ? weight(4, 4, 700) : 1)
  assert.equal(new Set(reps.map(artist)).size, 48)
  assert.ok(reps.includes(jazz[8]) && reps.includes(pop[0]))
})

test('Flow: frequent listening companions matter more than a single shared session without genre tags', () => {
  const history = [rock[0], rock[1], jazz[0], pop[0], rock[2]]
  const minutes = ['10000,15000,20000', '20012,9990,15004', '20002,20009,20015', '8100,9000', null]
  const evidence = new Map(history.map((track,i) => [track.id, {
    id:track.id, last:20000*60000, lastEngaged:minutes[i] ? 20000*60000 : null, minutes:minutes[i],
    days:3, finishes:3, seconds:500
  }]))
  const together = sharedListening(history, evidence, artist)
  assert.ok(together(rock[0].artist, rock[1].artist) >= 0.7)
  assert.ok(together(rock[0].artist, jazz[0].artist) < 0.3)
  assert.equal(together(rock[0].artist, pop[0].artist), 0)
  assert.equal(together(rock[0].artist, rock[2].artist), 0)
  const blind = neighborhood({ pools: [], artist, tags: () => [], together,
    origin: t => t === rock[3] ? rock[0] : undefined, sound: () => undefined })
  assert.equal(blind.choose([rock[1], pop[0]], [rock[3]], [], t => t === rock[1] ? 6 : 1)[0],pop[0])
})

test('Flow: secondary styles have real sources at start and after rotation, themed starts stay focused', () => {
  const library = { likes: [...rock, ...pop], history: jazz, tagsOf: tags, variety: 35,
    interest: (t: Track) => jazz.includes(t) ? 8 : 0 }
  const { anchors, group } = selectAnchors(library)
  assert.equal(selectAnchors({ ...library, interest: () => 0 }).group, 'rock')
  assert.equal(group, 'jazz')
  assert.equal(anchors.length, 12)
  assert.ok(anchors.slice(0, 5).some(a => jazz.includes(a.track)))
  assert.ok(anchors.some(a => pop.includes(a.track)))
  const focus = selectAnchors({ ...library, manual: [rock[1]], preferredGenres: ['rock'] })
  assert.ok(focus.anchors.every(a => rock.includes(a.track)))
  const old = anchors.find(a => pop.includes(a.track))!
  const plan = planRotation({ ...library, current: anchors, force: true, limit: 1,
    anchorScore: { [old.track.id]: -2 } })
  assert.equal(plan.replacements[0]?.old.track.id, old.track.id)
  assert.ok(pop.includes(plan.replacements[0].next))
})

test('Flow: matching works without tags, using shared artist neighborhoods and measured audio', () => {
  const cluster = (s: string) => [song('shared'), ...songs(s, 9)]
  const sound = (level: number) => ({ energy: level, bass: level, brightness: level,
    rhythm: level, dynamics: level, key: 3, bpm: 120, confidence: 1 })
  const blind = neighborhood({
    pools: [
      { anchor: rock[0], tracks: cluster('a') }, { anchor: rock[1], tracks: cluster('a') },
      { anchor: pop[0], tracks: cluster('b') }, { anchor: jazz[0], tracks: cluster('c') }
    ],
    artist, tags: () => [], origin: t => t === rock[4] ? rock[0] : undefined,
    links: t => [rock[0], rock[9]].includes(t) ? ['list:late'] : [],
    sound: t => t === jazz[4] ? sound(0.1) : t === rock[7] || t === pop[7] ? sound(0.9) : undefined
  })
  const compare = (a: Track, b: Track) => blind.match(blind.describe(a), blind.describe(b))
  assert.ok(compare(rock[4], rock[1]) > 0.7)
  assert.ok(compare(rock[4], rock[9]) >= 0.55)
  assert.ok(compare(rock[4], jazz[0]) < 0.2)
  assert.equal(compare(pop[3], jazz[4]), 0)
  assert.ok(compare(rock[7], pop[7]) > compare(rock[7], jazz[4]))
  assert.equal(blind.choose([rock[1], jazz[0]], [rock[4]], [], () => 1)[0], jazz[0])
})

test('Flow 4.0.1 / identical sound without a style link keeps two directions available', () => {
  const sound = () => ({energy:0.2, rhythm:0.3, bass:0.2, brightness:0.25, dynamics:0.3, bpm:80, key:3})
  const context = {artist, tags:() => [], sound}
  const blind = neighborhood({...context, pools:[], origin:() => undefined})
  const a = rock[0], b = jazz[0]
  assert.ok(blind.match(blind.describe(a),blind.describe(b)) < 0.55)
  const groups = directions({...context, seeds:[a,b], feedback:[], rejected:[], adjacent:[],
    recent:[], genre:'', source:() => undefined, weight:() => 1})
  assert.equal(groups.count,2)
})

test('Flow: direction choices reach smaller groups beyond the first 48 artists with sparse or absent tags', () => {
  for (const partial of [false, true]) {
    const tag = (t: Track) => partial && t === rock[0] ? ['rock'] : []
    const blind = neighborhood({ pools: [], artist, tags: tag, origin: () => undefined,
      sound: () => undefined, links: t => ['list:' + t.artist.split('-')[0]] })
    const reps = representatives([...rock, ...pop, ...jazz], artist, tag, () => 1, 48, blind.spread)
    assert.equal(reps.length,48)
    const choices = blind.spread([...rock.slice(0, 9), ...reps.slice(9), ...reps.slice(0, 9)], 6)
    assert.deepEqual(choices.slice(0,3).map(t => tags(t)[0]), ['rock','pop','jazz'])
    assert.deepEqual(blind.spread(rock, 6),rock.slice(0,6))
  }
})

test('Flow: untagged feeds keep a single shared popular artist from hiding distinct directions', () => {
  const options = [...rock.slice(0,8), jazz[0], pop[0]]
  const blind = neighborhood({
    pools: options.map(anchor => ({anchor, tracks: [song('shared'), ...songs('pool'+tags(anchor)[0],10)]})),
    artist, tags: () => [], origin: () => undefined, sound: () => undefined
  })
  assert.deepEqual(blind.spread(options, 3), [rock[0],jazz[0],pop[0]])
})

test('Flow: consecutive turns leave even a very strong previous style, including on pause', () => {
  const options = [...rock, ...pop, ...jazz]
  const rank = (prev: Track[], current = rock[0]) =>
    net.choose(options,current === rock[0] ? [current] : [rock[0],current],prev,t => pop.includes(t) ? 20 : 0)[0]
  const first = rank([])
  assert.ok(pop.includes(first))
  assert.ok(jazz.includes(rank([first])))
  assert.ok(jazz.includes(rank([first],first)))
  assert.ok(rock.includes(rank([first,jazz[0]],jazz[0])))
  assert.ok(pop.includes(rank([first,jazz[0]],rock[0])))
})

test('Flow: style fatigue scales with variety, reacts to skips and never spends a turn on a preview', () => {
  const base = { recent: rock.slice(0, 5), feedback: rock.slice(1, 3), rejected: [], variety: 35, thematic: false }
  const narrow = stylePlan(net, { ...base, variety: 0 })
  const broad = stylePlan(net, { ...base, variety: 100 })
  assert.ok(narrow.score(rock[6]).score > broad.score(rock[6]).score)
  assert.ok(broad.score(pop[1]).score > broad.score(rock[6]).score)
  assert.ok(stylePlan(net, { ...base, rejected: [jazz[1]] }).score(jazz[4]).score < stylePlan(net, base).score(jazz[4]).score)
  const course = { target: jazz[0], seeds: [jazz[0].id], remaining: COURSE_LENGTH, label: 'джаз', from: base.recent }
  const plan = stylePlan(net, { ...base, course })
  assert.ok(plan.score(jazz[3]).score > plan.score(pop[1]).score)
  plan.advance(rock[7], undefined, false)
  for (let i = 0; i < COURSE_LENGTH; i++) {
    assert.ok(plan.score(jazz[8]).directed)
    plan.advance(jazz[i])
  }
  assert.ok(!plan.score(jazz[8]).directed)
  assert.equal(course.remaining, COURSE_LENGTH)
  assert.equal(net.choose([rock[0], pop[0], jazz[1]], base.recent, [jazz[0]], () => 1)[0], pop[0])
})
