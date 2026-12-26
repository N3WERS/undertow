import test from 'node:test'
import assert from 'node:assert/strict'
import { OceanOnset } from './ocean'

const silence = new Uint8Array(256)
const bass = new Uint8Array(256).fill(245, 0, 3)

test('Ocean: один блик на басовый импульс, включая резкий обрыв и затухание', () => {
  const meter = new OceanOnset()
  const tail = bass.slice()
  tail.fill(52, 4, 54)
  const hits: number[] = []
  for (let t = 0; t < 3400; t += 40) {
    const pos = t % 1000
    const bins = pos >= 200 && pos < 440 ? bass : pos === 440 ? tail : silence
    if (meter.update(bins, t)) hits.push(t)
  }
  assert.deepEqual(hits, [200, 1200, 2200, 3200])
})

test('Ocean: продолжение громкого трека, смена трека и пауза не создают удар', () => {
  const meter = new OceanOnset()
  const full = new Uint8Array(256).fill(205)
  assert.equal(meter.update(full, 0), 0)
  assert.equal(meter.update(full, 250), 0)
  assert.equal(meter.update(null, 300), 0)
  assert.equal(meter.update(full, 500), 0)
  meter.reset()
  assert.equal(meter.update(bass, 900), 0)
  assert.equal(meter.update(silence, 1100), 0)
  assert.ok(meter.update(full, 1200) > 0)
  assert.equal(meter.update(full, 1900), 0)
})

test('Ocean: тихий шум игнорируется, удар на верхних частотах виден без баса', () => {
  const meter = new OceanOnset()
  meter.update(silence, 0)
  assert.equal(meter.update(new Uint8Array(256).fill(4), 40), 0)
  assert.ok(meter.update(new Uint8Array(256).fill(160, 54, 160), 400) > 0)
})
