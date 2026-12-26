import test from 'node:test'
import assert from 'node:assert/strict'
import { BRAND_AQUA, BRAND_PATHS } from './brand'
import { coverOf, proceduralVariant } from './art'

test('Redesign 1: Гребень uses approved geometry and water color', () => {
  assert.equal(BRAND_AQUA, '#5AF3FF')
  assert.equal(BRAND_PATHS.left, 'M20 24C42 30 43 40 44 55C45 70 55 74 68 74C46 87 20 71 20 48Z')
  assert.equal(BRAND_PATHS.wave, 'M20 62C35 89 77 87 83 61C85 48 71 42 61 55C61 31 91 34 104 15C106 37 118 68 98 91C76 117 27 114 20 62Z')
  assert.equal(BRAND_PATHS.base, 'M20 62C37 107 114 91 104 15C115 57 114 93 79 105C51 115 21 94 20 62Z')
})

test('Redesign 2: procedural cover variant is stable for the same record and differs across ids', () => {
  const ids = ['track-1', 'track-2', 'album:42', 'artist:7', 'local:file-9']
  for (const id of ids) {
    const v = proceduralVariant(id)
    assert.ok(v >= 0 && v < 5)
    assert.equal(proceduralVariant(id), v)
  }
  assert.notEqual(new Set(ids.map(proceduralVariant)).size, 1)
})

test('Redesign 3: existing cover is preserved, missing cover falls back without DOM crash', () => {
  assert.equal(coverOf({ id: 'a', coverUrl: 'data:image/png;base64,AAA' }), 'data:image/png;base64,AAA')
  const fallback = coverOf({ id: 'a', title: 'Без обложки' })
  assert.ok(fallback.startsWith('data:image/svg+xml'))
  assert.equal(fallback, coverOf({ id: 'a', title: 'Без обложки' }))
  assert.equal(coverOf(null), '')
})
