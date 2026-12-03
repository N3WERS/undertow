import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dedupeBy, depthFor, paginate, searchDepth } from './paginate.ts'

test('searchDepth: не меньше запроса и с запасом', () => {
  assert.equal(searchDepth(24), 48)
  assert.equal(searchDepth(1), 9)
  assert.equal(searchDepth(100), 120)
  assert.equal(searchDepth(1000), 120)
})

test('depthFor: покрывает offset + size, но не больше потолка', () => {
  assert.equal(depthFor(0, 20, 24), 28)
  assert.equal(depthFor(40, 20, 20), 68)
  assert.equal(depthFor(100, 20, 20), 120)
  assert.equal(depthFor(-5, 0, 20), 9)
})

test('4.2: offset 40..59 отдаёт непустую страницу, а не пустоту', () => {
  // 120 уникальных записей — как честно может вернуть youtubei.js
  const all = Array.from({ length: 120 }, (_, i) => ({ id: `yt:${i}` }))
  const page = paginate(all, 40, 20, 120)
  assert.equal(page.items.length, 20)
  assert.equal(page.items[0].id, 'yt:40')
  assert.equal(page.items[19].id, 'yt:59')
  assert.equal(page.hasMore, true)
})

test('4.2: край выдачи честно сообщает, что дальше ничего нет', () => {
  const all = Array.from({ length: 50 }, (_, i) => ({ id: `yt:${i}` }))
  const page = paginate(all, 40, 20, 120)
  assert.equal(page.items.length, 10)
  assert.equal(page.hasMore, false)
})

test('4.2: упёрлись в потолок глубины — hasMore остаётся правдой', () => {
  const all = Array.from({ length: 120 }, (_, i) => ({ id: `yt:${i}` }))
  const page = paginate(all, 100, 20, 120)
  assert.equal(page.items.length, 20)
  assert.equal(page.hasMore, true)
})

test('4.2: пустой offset за концом известного списка — пустая страница без ошибки', () => {
  const page = paginate([{ id: 'a' }], 40, 20, 120)
  assert.deepEqual(page.items, [])
  assert.equal(page.hasMore, false)
})

test('dedupeBy сохраняет порядок и выкидывает дубли', () => {
  const out = dedupeBy([{ id: 'b' }, { id: 'a' }, { id: 'b' }, { id: 'c' }], (x) => x.id)
  assert.deepEqual(
    out.map((x) => x.id),
    ['b', 'a', 'c']
  )
})
