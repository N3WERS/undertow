import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { LRU_SWEEP_EVERY, LruCache, LruSet, ttlFromExpire } from './lru.ts'

describe('LruCache', () => {
  it('держит размер под лимитом при 1000 вставках', () => {
    const cache = new LruCache<number>({ max: 50 })
    for (let i = 0; i < 1000; i++) cache.set(`k${i}`, i)
    assert.equal(cache.size, 50)
    assert.equal(cache.get('k999'), 999)
    assert.equal(cache.get('k0'), undefined)
    assert.ok(cache.limit <= 50)
  })

  it('вытесняет самую давно использованную, а не самую старую по вставке', () => {
    const cache = new LruCache<string>({ max: 3 })
    cache.set('a', 'a')
    cache.set('b', 'b')
    cache.set('c', 'c')
    cache.get('a') // «a» стала свежей
    cache.set('d', 'd')
    assert.equal(cache.get('b'), undefined)
    assert.equal(cache.get('a'), 'a')
    assert.equal(cache.get('d'), 'd')
  })

  it('не отдаёт протухшие записи и удаляет их', () => {
    let now = 0
    const cache = new LruCache<number>({ max: 10, ttlMs: 100, now: () => now })
    cache.set('x', 1)
    now = 50
    assert.equal(cache.get('x'), 1)
    now = 200
    assert.equal(cache.get('x'), undefined)
    assert.equal(cache.size, 0)
  })

  it('поддерживает отдельный TTL записи', () => {
    let now = 0
    const cache = new LruCache<number>({ max: 10, ttlMs: 1000, now: () => now })
    cache.set('short', 1, 10)
    now = 50
    assert.equal(cache.get('short'), undefined)
  })

  it('peek не меняет порядок вытеснения', () => {
    const cache = new LruCache<string>({ max: 2 })
    cache.set('a', 'a')
    cache.set('b', 'b')
    cache.peek('a')
    cache.set('c', 'c')
    assert.equal(cache.get('a'), undefined)
    assert.equal(cache.get('b'), 'b')
  })

  it('prune чистит протухшее пачкой, не дожидаясь чтения', () => {
    let now = 0
    const cache = new LruCache<number>({ max: 100, ttlMs: 100, now: () => now })
    for (let i = 0; i < 10; i++) cache.set(`k${i}`, i)
    now = 500
    assert.equal(cache.prune(), 10)
    assert.equal(cache.size, 0)
  })

  it('периодически чистит просроченное прямо в set(), не дожидаясь get (A-11)', () => {
    let now = 0
    const cache = new LruCache<number>({ max: 200, ttlMs: 100, now: () => now })
    cache.set('old', 1)
    now = 500
    // до порога чистки запись остаётся в Map, хоть и протухла
    for (let i = 0; i < LRU_SWEEP_EVERY - 2; i++) cache.set(`k${i}`, i)
    assert.ok(cache.keys().includes('old'))
    // пороговая вставка запускает прореживание — «old» исчезает без чтения
    cache.set('last', 1)
    assert.equal(cache.keys().includes('old'), false)
    assert.equal(cache.size, LRU_SWEEP_EVERY - 1)
  })

  it('prune находит протухшие и после чтения, сдвинувшего порядок', () => {
    // get() переносит запись в конец Map, но её время остаётся старым: ранний
    // break в обходе пропустил бы такую запись, поэтому обход должен быть полным
    let now = 0
    const cache = new LruCache<number>({ max: 10, ttlMs: 100, now: () => now })
    cache.set('a', 1)
    now = 40
    cache.set('b', 2)
    now = 60
    cache.get('a') // «a» стала последней в Map, но протухнет раньше «b»
    now = 120
    cache.get('b') // «b» ещё жива — передвигаем её в конец
    now = 150
    assert.equal(cache.prune(), 2)
    assert.equal(cache.size, 0)
  })
})

describe('LruSet', () => {
  it('ограничивает число «плохих» видео', () => {
    const set = new LruSet<string>(3)
    for (let i = 0; i < 20; i++) set.add(`v${i}`)
    assert.equal(set.size, 3)
    assert.equal(set.has('v19'), true)
    assert.equal(set.has('v0'), false)
  })

  it('как Set: повторное добавление и удаление', () => {
    const set = new LruSet<string>(2)
    set.add('a')
    set.add('a')
    assert.equal(set.size, 1)
    assert.equal(set.delete('a'), true)
    assert.equal(set.has('a'), false)
  })
})

describe('ttlFromExpire', () => {
  const now = 1_700_000_000_000

  it('читает unix-секунды и не превышает потолок', () => {
    // expire на час вперёд
    const url = `https://rr1.googlevideo.com/videoplayback?expire=${Math.floor(now / 1000) + 3600}`
    const ttl = ttlFromExpire(url, 4 * 60 * 60_000, now)
    assert.ok(ttl !== null && ttl > 3_500_000 && ttl <= 3_600_000)
  })

  it('не даёт TTL больше потолка', () => {
    const url = `https://host/x?expire=${Math.floor(now / 1000) + 100_000}`
    const ttl = ttlFromExpire(url, 60_000, now)
    assert.equal(ttl, 60_000)
  })

  it('возвращает 0 для просроченной ссылки и null без параметра', () => {
    assert.equal(ttlFromExpire(`https://h/x?expire=${Math.floor(now / 1000) - 10}`, 60_000, now), 0)
    assert.equal(ttlFromExpire('https://h/x?other=1', 60_000, now), null)
    assert.equal(ttlFromExpire('not a url expire=abc', 60_000, now), null)
  })
})
