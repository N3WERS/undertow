import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { clearYandexToken } from './providers/index.ts'
import { loadLibrary } from './library.ts'
import { flushJsonWrites, jsonTransactions, writeJson } from './jsonStore.ts'
import { flushFlowStores, lastFlow, resume, info, recover, setQueue, setPoint, timeline, listen, feedback, notePlayed } from './flow.ts'
import { parseQueueFile } from './queueStore.ts'
import * as albums from './savedAlbums.ts'
import * as playlists from './playlists.ts'
import * as downloads from './downloads.ts'
import * as offline from './offline.ts'
import { MAX_OFFLINE_BYTES, checkOfflineSize, OfflineLimitError } from './offlineLimit.ts'
import { rememberStreamOwner, reResolveStale, setStaleStreamHooks } from './audioProxy.ts'
import { ListeningClock } from '../shared/listening.ts'
import type { Track } from '../shared/types.ts'

function track(id: string): Track {
  return { id, title: id, artist: 'Artist', provider: 'youtube', kind: 'song', playable: true, durationSec: 180 }
}

const root = app.getPath('userData')
assert.equal(app.getVersion(), '0.0.0-test')
assert.match(root, /undertow-tests-[^/\\]+[/\\]undertow-test-stub$/)
fs.mkdirSync(root, { recursive: true })
const prepare = (name: string, value: unknown) =>
  fs.writeFileSync(join(root, name), JSON.stringify(value), { flag: 'wx' })

describe('Windows client regressions', () => {
  it('retains the selected track beyond the 500th position', () => {
    const tracks = Array.from({ length: 600 }, (_, i) => track(String(i + 1)))
    const saved = parseQueueFile({ at: Date.now(), v: 1, index: 549, tracks })
    assert.ok(saved)
    assert.equal(saved.tracks.length, 500)
    assert.equal(saved.tracks[saved.index].id, '550')
  })

  it('keeps the last good backup after recovering an incomplete library', async () => {
    const file = join(root, 'partial.json')
    prepare('partial.json', { likes: [] })
    const good = { version: 1, likes: [], history: [{ track: track('sc:1'), playedAt: 1 }] }
    prepare('partial.json.bak', good)
    const result = loadLibrary(file)
    assert.equal(result.blocked, false)
    assert.equal(result.data.history[0].track.provider, 'soundcloud')
    await writeJson(file, result.data)
    assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), good)
  })

  it('salvages valid entries when both arrays cannot be recovered', () => {
    prepare('damaged.json', { history: [null, { track: null }, { track: track('sc:2') }] })
    const result = loadLibrary(join(root, 'damaged.json'))
    assert.equal(result.blocked, true)
    assert.deepEqual(result.data.likes, [])
    assert.deepEqual(result.data.history.map(e => e.track.id), ['sc:2'])
  })

  it('reports an account removal failure when the profile cannot be written', async () => {
    const file = join(root, 'secrets.json')
    fs.mkdirSync(file)
    try {
      await assert.rejects(clearYandexToken(), /Не удалось удалить токен/)
    } finally {
      fs.rmdirSync(file)
    }
  })

  it('failed writes never commit and subsequent transactions see the last good state', async () => {
    let current = [1]
    prepare('blocker', {})
    let file = join(root, 'blocker', 'invalid')
    const change = jsonTransactions(() => file, () => current, next => { current = next })
    await assert.rejects(change(next => next.push(2)))
    assert.deepEqual(current, [1])
    file = join(root, 'tx.json')
    await Promise.all([change(next => next.push(3)), change(next => next.push(4))])
    assert.deepEqual(current, [1, 3, 4])
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), current)
  })

  it('keeps all 201 playlists and reports only newly added tracks', async () => {
    const items = Array.from({ length: 199 }, (_, i) => ({ id: String(i), title: 'P', tracks: [] }))
    prepare('playlists.json', { v: 1, items })
    const p = await playlists.create('200', [track('sc:1')])
    assert.equal(p.tracks[0].provider, 'soundcloud')
    assert.equal(playlists.list().length, 200)
    await playlists.create('201')
    const added = await playlists.addTracks(p.id, [track('sc:1'), track('sc:2')])
    assert.deepEqual(added.map(t => t.id), ['sc:2'])
    const disk = JSON.parse(fs.readFileSync(join(root, 'playlists.json'), 'utf8'))
    assert.equal(disk.items.length, 201)
    for (const item of items) assert.ok(playlists.get(item.id))
  })

  it('keeps all 501 saved albums on disk', async () => {
    const items = Array.from({ length: 499 }, (_, i) => ({ id: String(i), title: 'Album', artist: 'A', tracks: [] }))
    prepare('albums.json', { version: 1, items })
    for (const id of ['500', '501']) {
      const result = await albums.save({ kind: 'album', id, title: id, subtitle: 'A', tracks: [track('sc:1')] })
      assert.equal(result.length, Number(id))
    }
    const disk = JSON.parse(fs.readFileSync(join(root, 'albums.json'), 'utf8'))
    assert.equal(disk.items.length, 501)
    for (const item of items) assert.ok(albums.has(item.id))
  })

  it('preserves locked entries, requeues deleted copies and merges concurrent additions', async (t) => {
    const response = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(30000), {
      headers: { 'content-type': 'audio/mp4', 'content-length': '30000' }
    }))
    const stream = { url: 'https://example.test/ok.m4a', ttlMs: 120000, mime: 'audio/mp4' }
    const locked = await offline.save(track('locked'), stream)
    const ok = await offline.save(track('ok'), stream)
    response.mock.restore()
    prepare('downloads.json', { v: 1, paused: true, items: [{ ...ok, id: 'ok', status: 'done' }] })
    const original = fs.promises.rm
    const mock = t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof original>) => {
      if (args[0] === join(offline.localRoot(), locked.file)) throw Object.assign(Error('locked'), { code: 'EBUSY' })
      return original(...args)
    })
    try {
      assert.equal((await downloads.enqueue([track('ok')])).added, 0)
      assert.equal(await offline.remove('locked'), false)
      assert.equal(await offline.clearAll(), 1)
      assert.ok(await offline.entryFor('locked'))
      assert.equal((await offline.list()).count, 1)
      const results = await Promise.all([downloads.enqueue([track('ok')]), downloads.enqueue([track('ok')])])
      assert.equal(results.reduce((sum, s) => sum + (s.added ?? 0), 0), 1)
      const snapshot = await downloads.list()
      assert.equal(snapshot.items.length, 1)
      assert.equal(snapshot.queued, 1)
      await downloads.flush()
    } finally {
      mock.mock.restore()
    }
  })

  it('rejects a large direct download without creating a local entry', async t => {
    const response = t.mock.method(globalThis, 'fetch', async () => new Response('body', {
      headers: { 'content-length': String(MAX_OFFLINE_BYTES + 1) }
    }))
    try {
      await assert.rejects(offline.save(track('too-big'), {
        url: 'https://example.test/large.mp4', ttlMs: 120000, mime: 'audio/mp4'
      }), OfflineLimitError)
      assert.equal(await offline.entryFor('too-big'), null)
    } finally {
      response.mock.restore()
    }
  })

  it('persists flow position, counts one manual skip and accepts undo', async () => {
    const first = track('yt:one')
    const file = join(root, 'flow-session.json')
    await flushJsonWrites()
    await writeJson(file, { v: 1, at: Date.now(), s: { stream: [first] }, queue: [first], index: 0 })
    resume()
    notePlayed(first)
    await feedback('less', first, 5)
    listen('skipped', first, 5)
    assert.equal(info().stats.skipped, 1)
    assert.equal(info().stats.seconds, 5)
    assert.equal((await feedback('undo', first)).tracks[0].id, first.id)
    assert.equal(info().stats.skipped, 0)
    setQueue(Array.from({ length: 600 }, (_, i) => track(String(i + 1))), 549)
    flushFlowStores()
    await flushJsonWrites()
    const saved = resume()
    assert.equal(saved.queue[saved.index].id, '550')
    const queued = saved.queue[saved.index]
    notePlayed(queued)
    notePlayed(queued)
    const point = { id:queued.id,position:83.25,listened:12,sessionId:'saved',added:['551'] }
    setPoint(point)
    flushFlowStores()
    await flushJsonWrites()
    assert.deepEqual(resume().point,point)
    assert.equal(lastFlow().paused?.track.id, queued.id)
    assert.equal(lastFlow().paused?.position, point.position)
    assert.deepEqual(timeline(2).map(row=>row.track.id),['550','550'])
    assert.ok(!timeline(200).some(row=>row.track.id==='551'))
  })

  it('Flow 2.1: recovery uses queued alternatives, saves a streak and pulls a missing favorite once', async () => {
    const make = (name: string) => ({ ...track('yt:recovery-' + name), artist: name })
    const [same, other, known, favorite, alternate] = [
      'same',
      'other',
      'trusted',
      'favorite',
      'alternate'
    ].map(make)
    const skips = Array.from({ length: 5 }, (_, i) => make('skip' + i))
    const queue = [...skips, same, other, known, alternate]
    await flushJsonWrites()
    await writeJson(join(root, 'flow-session.json'), {
      v: 1,
      at: Date.now(),
      queue,
      index: 0,
      s: {
        stream: queue,
        shelf: [favorite],
        libraryArtists: ['trusted', 'alternate', 'favorite'],
        libraryIds: [favorite.id],
        direction: { liked: [favorite.id] },
        routes: queue.map((t) => [
          t.id,
          { seed: t.artist, sourceId: t === other || t === alternate ? 'different' : 'original' }
        ])
      }
    })
    resume()
    const samples = info().diagnostics!.samples
    for (const [i, t] of skips.entries()) {
      notePlayed(t)
      if (i === 1) await feedback('less', t, 3, 'mood')
      listen('skipped', t, 3)
      if (i === 1) {
        flushFlowStores()
        await flushJsonWrites()
        resume()
        listen('skipped', t, 3)
      }
      assert.equal(info().diagnostics!.streak, i + 1)
      assert.equal(info().stats.seconds, (i + 1) * 3)
      assert.equal(info().diagnostics!.samples, samples)
      if (i === 0) assert.equal(recover([same.id, other.id]).ids[0], other.id)
      if (i === 1) assert.equal(recover([other.id, known.id]).ids[0], known.id)
      if (i === 2) {
        const result = recover([known.id, other.id])
        assert.equal(result.extra?.id, favorite.id)
        assert.equal(result.ids[0], favorite.id)
        assert.equal(recover(result.ids).extra, undefined)
      }
      if (i === 4) assert.equal(recover([known.id, alternate.id]).ids[0], alternate.id)
    }
    notePlayed(alternate)
    listen('completed', alternate, 179)
    assert.equal(info().diagnostics!.streak, 0)
    assert.equal(info().stats.seconds, 194)
  })

  it('enforces the offline size boundary', () => {
    checkOfflineSize(MAX_OFFLINE_BYTES)
    assert.throws(() => checkOfflineSize(MAX_OFFLINE_BYTES + 1), OfflineLimitError)
  })

  it('shares one successful refresh between concurrent and later range requests', async () => {
    const old = { url: 'https://example.invalid/old', mime: 'audio/webm', ttlMs: 120000 }
    const fresh = { ...old, url: 'https://example.invalid/fresh' }
    let calls = 0
    rememberStreamOwner(track('stale'), old)
    setStaleStreamHooks({ reResolve: async () => { calls++; return fresh } })
    try {
      assert.deepEqual(await Promise.all([reResolveStale(old.url), reResolveStale(old.url)]), [fresh.url, fresh.url])
      assert.equal(await reResolveStale(old.url), fresh.url)
      assert.equal(calls, 1)
    } finally {
      setStaleStreamHooks(null)
    }
  })

  it('counts playback without paused time, buffering or seeking', () => {
    const clock = new ListeningClock()
    clock.sample(0, true, 0)
    clock.sample(4, true, 4000)
    clock.sample(4, false, 4000)
    clock.sample(100, true, 12000)
    clock.sample(100, true, 15000)
    clock.sample(102, true, 17000)
    assert.equal(clock.seconds, 6)
    clock.reset()
    assert.equal(clock.seconds, 0)
  })
})
