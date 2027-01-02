import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore, resolvePeriod, yearAgoDate } from './memory'
import type { Track } from '../shared/types'

const song = (id: string, title: string, artist: string, extra: Partial<Track> = {}): Track => ({
  id,
  title,
  artist,
  kind: 'song',
  provider: 'youtube',
  playable: true,
  durationSec: 200,
  ...extra
})

function tempDb(): { store: MemoryStore; file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undertow-memory-'))
  const file = path.join(dir, 'memory.db')
  return { store: new MemoryStore(file), file, dir }
}

function local(y: number, m: number, d: number, h = 12, min = 0): number {
  return new Date(y, m - 1, d, h, min, 0, 0).getTime()
}

test('Memory: legacy history imports once as incomplete without invented durations', () => {
  const { store, dir } = tempDb()
  try {
    const a = song('yt:a', 'Песня', 'Кино')
    const b = song('yt:b', '', '', { durationSec: null, playable: false })
    const entries = [
      { track: a, playedAt: local(2024, 2, 29, 10) },
      { track: b, playedAt: local(2024, 3, 1, 10) }
    ]
    assert.equal(store.importLegacy(entries), 2)
    assert.equal(store.importLegacy(entries), 0, 'repeated import is a no-op')
    const s = store.summary({ kind: 'day', date: '2024-02-29' })
    assert.equal(s.totalPlays, 1)
    assert.equal(s.totalSeconds, 0)
    assert.equal(s.legacyPlays, 1)
    assert.equal(s.secondsKnown, false)
    assert.equal(s.completedPlays, 0)
    assert.equal(store.artist(a.artist)?.incomplete, true)
    assert.equal(s.incomplete, true)
    assert.equal(s.topTracks[0].incomplete, true)
    assert.equal(s.topTracks[0].track.title, 'Песня')
    assert.equal(s.topTracks[0].seconds, 0)
    assert.equal(s.firstKnownAt, local(2024, 2, 29, 10))
    const other = store.summary({ kind: 'day', date: '2024-03-01' })
    assert.equal(other.uniqueArtists, 0)
    assert.equal(other.topTracks[0].track.title, '')
    assert.equal(other.topTracks[0].track.playable, false)
    assert.equal(other.topTracks[0].track.artist, '')

    store.clearAll()
    assert.equal(store.importLegacy(entries), 0, 'cleared history is never re-imported')
    const empty = store.summary({ kind: 'range', from: '2024-01-01', to: '2024-12-31' })
    assert.equal(empty.totalPlays, 0)
    assert.equal(empty.firstKnownAt, null)
    assert.equal(empty.topTracks.length, 0)
    assert.equal(empty.topArtists.length, 0)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: lifecycle is idempotent, keeps absolute max seconds and completion', () => {
  const { store, dir } = tempDb()
  try {
    const t = song('yt:life', 'Long Song', 'Artist', { durationSec: 300 })
    const t0 = local(2025, 7, 1, 9)
    assert.equal(store.start({ sessionId: 's1', track: t, startedAt: t0 }), true)
    assert.equal(store.start({ sessionId: 's1', track: t, startedAt: t0 + 999 }), false)
    assert.equal(store.progress({ sessionId: 's1', listenedSeconds: 40, durationSec: 300 }), true)
    assert.equal(store.progress({ sessionId: 's1', listenedSeconds: 12, durationSec: 300 }), true)
    assert.equal(store.progress({ sessionId: 'unknown', listenedSeconds: 12 }), false)
    assert.equal(
      store.end({ sessionId: 's1', listenedSeconds: 50, endedAt: t0 + 5000, completed: false }),
      true
    )
    let detail = store.track('yt:life')
    assert.equal(detail?.plays, 1)
    assert.equal(detail?.seconds, 50)
    assert.equal(detail?.incomplete, false)
    // Completed session is inferred from real listened seconds.
    store.start({ sessionId: 's2', track: t, startedAt: t0 + 10_000 })
    store.progress({ sessionId: 's2', listenedSeconds: 250 })
    store.end({ sessionId: 's2', listenedSeconds: 250, endedAt: t0 + 20_000 })
    const day = store.summary({ kind: 'day', date: '2025-07-01' })
    assert.equal(day.totalPlays, 2)
    assert.equal(day.totalSeconds, 300)
    assert.equal(day.completedPlays, 1)
    assert.equal(store.progress({ sessionId: 's1', listenedSeconds: 300 }), false)
    assert.equal(store.end({ sessionId: 's1', listenedSeconds: 300 }), false)
    assert.equal(store.track(t.id)?.seconds, 300)
    detail = store.track('yt:life')
    assert.equal(detail?.timeline[0]?.plays, 2)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: local calendar periods, inclusive ranges and leap years', () => {
  const { store, dir } = tempDb()
  try {
    const a = song('yt:a', 'A', 'One')
    const b = song('yt:b', 'B', 'Two')
    store.start({ sessionId: 'jan', track: a, startedAt: local(2024, 1, 31, 23, 59) })
    store.start({ sessionId: 'feb', track: b, startedAt: local(2024, 2, 1, 0, 1) })
    assert.equal(resolvePeriod({ kind: 'month', month: '2024-02' }).days, 29)
    assert.equal(store.summary({ kind: 'day', date: '2024-01-31' }).totalPlays, 1)
    assert.equal(store.summary({ kind: 'month', month: '2024-01' }).totalPlays, 1)
    assert.equal(store.summary({ kind: 'range', from: '2024-01-31', to: '2024-02-01' }).totalPlays, 2)
    assert.equal(store.summary({ kind: 'range', from: '2024-02-02', to: '2024-02-03' }).totalPlays, 0)
    assert.throws(() => resolvePeriod({ kind: 'day', date: '2024-02-30' }))
    assert.throws(() => resolvePeriod({ kind: 'range', from: '2024-02-03', to: '2024-02-01' }))
    assert.equal(yearAgoDate('2024-02-29'), '2023-02-28')
    assert.equal(store.summary({ kind: 'day', date: '2024-02-29' }).yearAgo?.label, '28.02.2023')
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: top charts, timeline, year ago, faded artists and Cyrillic search', () => {
  const { store, dir } = tempDb()
  try {
    const kino = song('yt:kino', 'Звезда по имени Солнце', 'Кино')
    const old = song('yt:old', 'Старый хит', 'Старая группа')
    const active = song('yt:active', 'Новый хит', 'Новая группа')
    const now = local(2025, 6, 15, 12)
    for (let i = 0; i < 3; i++) {
      const at = local(2025, 1, 10, 8 + i)
      store.start({ sessionId: 'k' + i, track: kino, startedAt: at })
      store.end({ sessionId: 'k' + i, listenedSeconds: 100, endedAt: at + 120_000 })
    }
    store.start({ sessionId: 'old1', track: old, startedAt: local(2025, 1, 11, 9) })
    for (let i = 0; i < 8; i++) {
      store.start({
        sessionId: 'prev' + i,
        track: old,
        startedAt: new Date(now - 45 * 86_400_000 + i * 86_400_000).getTime()
      })
      store.start({
        sessionId: 'act' + i,
        track: active,
        startedAt: new Date(now - (i % 5) * 86_400_000).getTime()
      })
    }
    const day = store.summary({ kind: 'day', date: '2025-01-10' }, now)
    assert.equal(day.totalPlays, 3)
    assert.equal(day.totalSeconds, 300)
    assert.equal(day.topTracks[0].track.id, 'yt:kino')
    assert.equal(day.topArtists[0].name, 'Кино')
    assert.equal(day.yearAgo?.totalPlays, 0)
    const march = store.summary({ kind: 'month', month: '2025-01' }, now)
    assert.equal(march.yearAgo?.totalPlays, 0)
    const range = store.summary({ kind: 'range', from: '2025-01-09', to: '2025-01-11' }, now)
    assert.ok(range.timeline.some((p) => p.date === '2025-01-09' && p.plays === 0))
    assert.ok(range.timeline.some((p) => p.date === '2025-01-10' && p.plays === 3))
    const faded = store.summary({ kind: 'month', month: '2025-01' }, now).fadedArtists
    assert.ok(faded.some((a) => a.name === 'Старая группа'))
    assert.ok(!faded.some((a) => a.name === 'Новая группа'))
    assert.equal(store.search('кино').tracks[0]?.track.id, 'yt:kino')
    assert.equal(store.search('ЗВЕЗДА').tracks[0]?.track.id, 'yt:kino')
    assert.ok(store.search('группа').artists.length >= 2)
    assert.deepEqual(store.search(''), { tracks: [], artists: [] })
    assert.equal(store.search('%').tracks.length, 0, 'LIKE wildcards are escaped')
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: sqlite persists across reopen and late events cannot revive cleared history', () => {
  const { store, file, dir } = tempDb()
  try {
    const t = song('yt:reopen', 'Reopen', 'Artist')
    const at = local(2025, 4, 2, 10)
    store.importLegacy([
      { track: t, playedAt: at },
      { track: t, playedAt: at + 5000 },
      { track: t, playedAt: 0 }
    ])
    assert.equal(store.summary({ kind: 'day', date: '2025-04-02' }).totalPlays, 1,
      'duplicate legacy rows keep only one last valid playedAt')
    store.start({ sessionId: 'native', track: t, startedAt: local(2025, 4, 2, 12) })
    store.end({ sessionId: 'native', listenedSeconds: 60, endedAt: local(2025, 4, 2, 12, 2) })
    store.close()
    const reopened = new MemoryStore(file)
    assert.equal(reopened.summary({ kind: 'day', date: '2025-04-02' }).totalPlays, 2)
    assert.equal(reopened.importLegacy([{ track: t, playedAt: at }]), 0)
    const oldId = 'pre-clear'
    reopened.start({ sessionId: oldId, track: t, startedAt: local(2025, 4, 2, 13) })
    reopened.clearAll()
    assert.equal(reopened.progress({ sessionId: oldId, listenedSeconds: 100 }), false)
    assert.equal(reopened.end({ sessionId: oldId, listenedSeconds: 100 }), false)
    assert.equal(reopened.start({ sessionId: 'late', track: t, startedAt: local(2025, 4, 2, 13) }), false,
      'late start from before clear is ignored')
    assert.equal(reopened.summary({ kind: 'range', from: '2025-01-01', to: '2025-12-31' }).totalPlays, 0)
    assert.equal(reopened.importLegacy([{ track: t, playedAt: at }]), 0)
    reopened.close()
    const after = new MemoryStore(file)
    assert.equal(after.summary({ kind: 'range', from: '2025-01-01', to: '2025-12-31' }).totalPlays, 0)
    assert.equal(after.importLegacy([{ track: t, playedAt: at }]), 0)
    after.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: artist detail has first date and monthly dynamics with zero gaps', () => {
  const { store, dir } = tempDb()
  try {
    const a = song('yt:a1', 'Ясный', 'Кино')
    const b = song('yt:a2', 'Звезда', 'Кино')
    store.start({ sessionId: 'a1', track: a, startedAt: local(2025, 1, 5, 10) })
    store.end({ sessionId: 'a1', listenedSeconds: 80, endedAt: local(2025, 1, 5, 10, 2) })
    store.start({ sessionId: 'a2', track: b, startedAt: local(2025, 3, 7, 10) })
    store.end({ sessionId: 'a2', listenedSeconds: 100, endedAt: local(2025, 3, 7, 10, 2) })
    const artist = store.artist('Кино')
    assert.equal(artist?.plays, 2)
    assert.equal(artist?.tracks, 2)
    assert.equal(artist?.firstPlayedAt, local(2025, 1, 5, 10))
    assert.deepEqual(artist?.timeline.map((p) => [p.month, p.plays]), [
      ['2025-01', 1],
      ['2025-02', 0],
      ['2025-03', 1]
    ])
    assert.equal(store.artist('Неизвестно'), null)
    const result = store.search('кино')
    assert.equal(result.artists[0]?.name, 'Кино')
    assert.equal('timeline' in (result.tracks[0] ?? {}), false, 'search does not aggregate monthly series')
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: year ago uses the chosen day or today for month mode, and faded needs enough data', () => {
  const { store, dir } = tempDb()
  try {
    const t = song('yt:y', 'Год', 'Группа', { coverUrl: 'https://cdn.example/cover.jpg?token=secret#frag' })
    store.start({ sessionId: 'old', track: t, startedAt: local(2024, 3, 12, 12) })
    store.end({ sessionId: 'old', listenedSeconds: 50, endedAt: local(2024, 3, 12, 12, 1) })
    store.start({ sessionId: 'today', track: t, startedAt: local(2025, 3, 10, 12) })
    const month = store.summary({ kind: 'month', month: '2025-03' }, local(2025, 3, 12, 12))
    assert.equal(month.yearAgo?.label, '12.03.2024')
    assert.equal(month.yearAgo?.totalPlays, 1)
    assert.equal(month.secondsKnown, true)
    const day = store.summary({ kind: 'day', date: '2025-03-10' }, local(2025, 3, 12, 12))
    assert.equal(day.yearAgo?.label, '10.03.2024')
    assert.equal(day.timeline[0]?.seconds, 0)
    assert.equal(store.track(t.id)?.track.coverUrl, 'https://cdn.example/cover.jpg')
    const fresh = tempDb()
    try {
      const now = Date.now()
      fresh.store.start({ sessionId: 'only', track: t, startedAt: now })
      assert.equal(fresh.store.summary({ kind: 'month', month: '2025-03' }, now).fadedInsufficient, true,
        'less than 30 reliable days is not enough for faded artists')
    } finally {
      fresh.store.close()
      fs.rmSync(fresh.dir, { recursive: true, force: true, maxRetries: 3 })
    }
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Memory: partial months and local midnights do not leak across calendar boundaries', () => {
  const store = new MemoryStore(':memory:')
  try {
    const track = song('yt:months', 'Река', 'Дуэт')
    const from = local(2024, 2, 29, 0)
    const to = local(2024, 7, 2, 0)
    for (const [i, startedAt] of [from - 1, from, to - 1, to].entries()) {
      store.start({ sessionId: String(i), track: i === 3 ? { ...track, artist: '', title: '' } : track, startedAt })
    }
    const result = store.summary({ kind: 'range', from: '2024-02-29', to: '2024-07-01' })
    assert.deepEqual(result.timeline.map(p => p.plays), [1, 0, 0, 0, 0, 1])
    assert.equal(result.totalPlays, 2)
    assert.equal(store.search('РЕКА').tracks[0].plays, 4)
    assert.equal(store.search('Дуэт').artists[0].plays, 4)
  } finally {
    store.close()
  }
})

test('Memory: faded artists compare local midnights and exclude incomplete history', () => {
  const store = new MemoryStore(':memory:')
  try {
    const now = local(2025, 6, 30, 18)
    const track = song('yt:before', 'До', 'Река')
    for (let i = 0; i < 4; i++) {
      store.start({ sessionId: String(i), track, startedAt: local(2025, 5, 2, 0) + i })
    }
    store.importLegacy([{ track, playedAt: local(2025, 6, 20) }])
    const period = { kind: 'month', month: '2025-06' } as const
    assert.equal(store.summary(period, now).fadedArtists[0]?.previousPlays, 4)
    store.start({ sessionId: 'again', track, startedAt: local(2025, 6, 1, 0) })
    assert.equal(store.summary(period, now).fadedArtists.length, 0)
  } finally {
    store.close()
  }
})

test('Memory: aggregate sums shared performance history including legacy without duplicating', () => {
  const { store, dir } = tempDb()
  try {
    const a = song('yt:m1', 'Песня', 'Артист')
    const b = song('sc:m2', 'Песня', 'Артист')
    store.importLegacy([{ track: a, playedAt: local(2024, 1, 1, 12) }])
    store.start({ sessionId: 'n1', track: a, startedAt: local(2025, 1, 1, 12) })
    store.end({ sessionId: 'n1', listenedSeconds: 50, endedAt: local(2025, 1, 1, 12, 1) })
    store.start({ sessionId: 'n2', track: b, startedAt: local(2025, 1, 2, 12) })
    store.end({ sessionId: 'n2', listenedSeconds: 70, endedAt: local(2025, 1, 2, 12, 1) })
    const both = store.aggregate([a.id, b.id])
    assert.equal(both.plays, 3)
    assert.equal(both.legacyPlays, 1)
    assert.equal(both.seconds, 120)
    assert.equal(both.secondsKnown, true)
    assert.equal(both.firstPlayedAt, local(2024, 1, 1, 12))
    const onlyB = store.aggregate([b.id])
    assert.equal(onlyB.plays, 1)
    assert.equal(onlyB.seconds, 70)
    assert.equal(store.aggregate([]).plays, 0)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Flow 3: a resumed play remains one row across restart and manual songs', () => {
  const {store,dir,file}=tempDb()
  const t=song('yt:a','A','artist')
  store.start({sessionId:'a',track:t})
  store.end({sessionId:'a',listenedSeconds:25})
  store.start({sessionId:'b',track:song('yt:b','B','other')})
  store.end({sessionId:'b',listenedSeconds:3})
  store.close()
  const db=new MemoryStore(file)
  try {
    assert.ok(db.start({sessionId:'a',track:t,resume:true}))
    db.end({sessionId:'a',listenedSeconds:175})
    const [row]=db.flowEvidence()
    assert.equal(row.seconds,175)
    assert.equal(row.finishes,1)
    assert.equal(row.lastEngaged,row.last)
    assert.equal(db.flowEvidence().length,1)
    assert.equal(db.track(t.id)?.plays,1)
    db.start({sessionId:'preview',track:t,startedAt:row.last+600000})
    db.end({sessionId:'preview',listenedSeconds:23,endedAt:row.last+623000})
    assert.equal(db.flowEvidence(row.last+590000)[0].last,row.last)
    const [later] = db.flowEvidence(row.last+624000)
    assert.ok(later.last>row.last)
    assert.equal(later.lastEngaged,row.last)
    assert.equal(later.minutes,String(Math.floor(row.last/60000)))
  } finally { db.close(); fs.rmSync(dir,{recursive:true,force:true}) }
})
