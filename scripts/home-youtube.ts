// npm test -- scripts/home-youtube.ts — isolated Electron stub, only provider responses are mocked.
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { app } from 'electron'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

assert.ok(app.getPath('userData').includes('undertow-tests-'))
process.env.UNDERTOW_NO_YANDEX = '1'
const fixture = `
export const calls=[]
export const song=(id,artist)=>({id:'yt:'+String(id).padStart(11,'0'),artist,title:'Title '+id,kind:'song',durationSec:180,playable:true,catalog:true,provider:'youtube'})
export const explore=async()=>Array.from({length:4},(_,i)=>({id:'explore-'+i,title:'Shelf '+i,layout:'list',items:[song('explore'+i,'Test')]}))
export const relatedTracks=async id=>Array.from({length:30},(_,i)=>song(id+'-'+i,'New '+i))
export const musicArtist=async({name,id},brief)=>{
 calls.push({name,id,brief})
 if(globalThis.offline) throw new Error('offline')
 return {id:id || name,name,tracks:Array.from({length:18},(_,i)=>song(name+'__'+i,name)),albums:[
 {id:name+'a',title:'January Record',year:name==='A1'?'2018':'2026'},
 {id:name+'b',title:'December Single',year:name==='A1'?'2018':'2026',type:'single'},
 {id:name+'c',title:'October EP',year:'2026',type:'ep'}],related:[{id:'other',name:'Other'}]}
}
`
const url = 'data:text/javascript,' + encodeURIComponent(fixture)
registerHooks({
  resolve(s, c, next) {
    if (
      (/\/(homeFeed|releases)\.ts$/.test(c.parentURL ?? '') && s === './providers/youtube') ||
      (/\/providers\/index\.ts$/.test(c.parentURL ?? '') && s === './youtube')
    )
      return { url, shortCircuit: true }
    return next(s, c)
  }
})
const { calls, song } = await import(url)
const { home, homePreview, closeMemory } = await import('../src/main/providers/index.ts')
const { mergeLikes, addHistory } = await import('../src/main/library.ts')
const { list } = await import('../src/main/releases.ts')
const { flushJsonWrites } = await import('../src/main/jsonStore.ts')

test('Home and releases / YouTube, partial cache, 352 artists and offline recovery', async (t) => {
  t.after(closeMemory)
  t.mock.method(Date, 'now', () => Date.parse('2026-12-26T12:00:00Z'))
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    assert.equal(url.host, 'itunes.apple.com')
    const artistName = url.searchParams.get('term')
    const year = artistName === 'A1' ? '2018' : '2026'
    return {
      ok: true,
      json: async () => ({
        results: [
          { artistName, collectionName: 'January Record', releaseDate: year + '-01-03' },
          { artistName, collectionName: 'October EP', releaseDate: '2026-10-12' },
          { artistName, collectionName: 'December Single', releaseDate: year + '-12-01' }
        ]
      })
    }
  })
  const original = globalThis.setTimeout
  const queue = []
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 10000) return original(fn, ms, ...args)
    queue.push(fn)
    return { unref() {} }
  })
  async function drain() {
    await setImmediate()
    let steps = 0
    while (queue.length) {
      assert.ok(++steps < 200)
      queue.shift()()
      await setImmediate()
    }
    await flushJsonWrites()
    return list(false, true)
  }
  assert.equal((await home()).length, 4)
  assert.equal((await list()).artists, 0)
  for (let i = 0; i < 8; i++) addHistory(song('history' + i, 'H' + i))
  assert.equal(homePreview()[0].items.length, 8)
  const like = (from, count) =>
    mergeLikes(
      Array.from({ length: count }, (_, i) => ({
        track: {
          ...song(from + i, 'A' + ((from + i) % 352)),
          ...((from + i) % 352 === 0 ? { artistId: 'UC' + 'a'.repeat(22) } : {})
        }
      }))
    )
  like(0, 14)
  assert.equal((await home())[0].id, 'rec-resume')
  like(14, 1)
  assert.ok((await home()).some((s) => s.id === 'rec-daily'))
  like(15, 606)
  const rows = await home()
  const personal = rows.filter((s) => s.id.startsWith('rec-'))
  const ids = personal.flatMap((s) => s.items.map((t) => t.id))
  assert.equal(ids.length, new Set(ids).size)
  assert.ok(!rows.some((s) => s.id === 'rec-forgotten'))
  assert.ok(rows.some((s) => s.id === 'rec-similar'))
  assert.ok(rows.some((s) => s.id === 'rec-discover' && s.items.every((t) => t.artist.startsWith('New '))))
  assert.ok(rows.some((s) => s.id === 'rec-albums'))
  const before = calls.length
  addHistory(song('latest', 'New Artist'))
  const updated = await home(true)
  assert.ok(calls.length > before)
  assert.equal(updated[0].items[0].id, song('latest', 'New Artist').id)
  assert.notDeepEqual(
    rows.find((s) => s.id === 'rec-daily').items,
    updated.find((s) => s.id === 'rec-daily').items
  )
  calls.length = 0
  const initial = await list(true)
  assert.ok(initial.checking)
  assert.equal(calls.length, 2)
  const all = await drain()
  assert.equal(all.checking, false)
  assert.equal(all.checked, 352)
  assert.equal(all.artists, 352)
  assert.equal(calls.find((c) => c.name === 'A0').id, 'UC' + 'a'.repeat(22))
  assert.equal(calls.length, 353)
  assert.ok(all.items.some((i) => i.suggested && i.artist === 'Other'))
  assert.equal(all.items.filter((r) => !r.suggested && r.date === '2026-12-01').length, 351)
  assert.equal(all.items.filter((r) => !r.suggested && r.date === '2026-10-12').length, 352)
  assert.ok(all.items.every((i) => !i.plays && i.date >= '2026-10-01'))
  const first = all.items[0]
  addHistory({ ...song('played', first.artist), albumId: first.id })
  assert.equal((await list(false, true)).items.find((i) => i.id === first.id)?.unheard, false)
  globalThis.offline = true
  await list(true)
  const saved = await drain()
  assert.equal(saved.items.length, all.items.length)
  assert.ok(saved.partial && !saved.checking)
  globalThis.offline = false
  const { create } = await import('../src/main/playlists.ts')
  const { save } = await import('../src/main/savedAlbums.ts')
  const { configureDiscovery, listener, DAY } = await import('../src/main/discovery.ts')
  await create('Session', [song('pl', 'Band'), song('other', 'Duo')])
  await save({
    kind: 'album',
    title: 'Sea',
    id: 'yt-album:test',
    subtitle: 'Island',
    tracks: [song('record', 'Island')]
  })
  const plays = [4, 5, 6].map((i) => ({
    id: song(i, 'A' + i).id,
    last: Date.now(),
    days: 4,
    finishes: 5,
    seconds: 900
  }))
  configureDiscovery(() => ({ plays, taste: [{ key: 'a4', score: 4 }], blocked: ['a2'] }))
  const profile = listener()
  assert.ok(profile.ranked.some((a) => a.name === 'Band') && profile.ranked.some((a) => a.name === 'Island'))
  assert.ok(!profile.artists.has('a2'))
  assert.equal(profile.ranked[0].name, 'A4')
  assert.ok(homePreview().some((s) => s.id === 'rec-current' && s.items.length === 3))
  const actualNow = Date.now()
  t.mock.method(Date, 'now', () => actualNow - 100 * DAY)
  for (const name of ['Old1', 'Old2']) {
    const track = song(name, name)
    mergeLikes([{ track }])
    addHistory(track)
  }
  t.mock.method(Date, 'now', () => actualNow)
  for (let i = 0; i < 12; i++) addHistory(song('recent' + i, 'Recent' + i))
  const forgotten = homePreview().find((s) => s.id === 'rec-forgotten')
  assert.deepEqual(forgotten?.items.map((t) => t.artist).sort(), ['Old1', 'Old2'])
  await flushJsonWrites()
  t.diagnostic(
    '352 artists, 353 profiles including similar, ' + all.items.length + ' releases, offline cache retained'
  )
})
