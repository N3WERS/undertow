import test from 'node:test'
import assert from 'node:assert/strict'
import {
  IMMERSION_MODES,
  SignalAnalyzer,
  loadImmersionMode,
  normalizeImmersionMode,
  saveImmersionMode
} from './immersion'

const spectrum = (fill: (i: number) => number): Uint8Array => {
  const bins = new Uint8Array(256)
  for (let i = 0; i < 160; i++) bins[i] = Math.max(0, Math.min(255, Math.round(fill(i))))
  return bins
}

test('Immersion 7: mode validation and persistence between sessions', () => {
  assert.equal(IMMERSION_MODES.length, 5)
  const data = new Map<string, string>()
  const store = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v)
  } as unknown as Storage
  assert.equal(loadImmersionMode(store), 'depth')
  for (const mode of IMMERSION_MODES) {
    saveImmersionMode(mode.id, store)
    assert.equal(loadImmersionMode(store), mode.id)
  }
  saveImmersionMode('broken' as never, store)
  assert.equal(loadImmersionMode(store), 'depth')
  assert.equal(normalizeImmersionMode('aurora'), 'aurora')
  assert.equal(normalizeImmersionMode(null), 'depth')
})

test('Immersion 7: analyzer follows bass, mids, highs, transients and time-based decay', () => {
  const a = new SignalAnalyzer()
  const bassOnly = spectrum((i) => (i < 3 ? 230 : 0))
  const f1 = a.update(bassOnly, 1000)
  assert.ok(f1.present && f1.bass > f1.mid && f1.bass > f1.high)
  assert.ok(f1.transient > 0 && f1.dynamics > 0)
  const f2 = a.update(bassOnly, 1050)
  assert.ok(f2.bass > f1.bass)
  const highOnly = spectrum((i) => (i >= 60 ? 180 : 0))
  let f3 = a.update(highOnly, 1100)
  for (let t = 1150; t < 1700; t += 50) f3 = a.update(highOnly, t)
  assert.ok(f3.high > f3.bass)
  const silence = a.update(spectrum(() => 0), 1700)
  assert.equal(silence.present, false)
  assert.ok(silence.bass < f2.bass)
  for (let t = 1800; t < 4000; t += 100) a.update(spectrum(() => 0), t)
  const quiet = a.update(spectrum(() => 0), 4000)
  assert.ok(quiet.energy < 0.1 && quiet.bass < 0.1 && quiet.transient < 0.1)
})

test('Immersion 7: reset clears state on track change and missing data does not crash', () => {
  const a = new SignalAnalyzer()
  a.update(spectrum(() => 200), 1000)
  a.reset()
  const f = a.update(null, 2000)
  assert.deepEqual(f, { energy: 0, bass: 0, mid: 0, high: 0, transient: 0, dynamics: 0, present: false })
  const empty = a.update(new Uint8Array(4), 2016)
  assert.equal(empty.present, false)
  assert.ok(Number.isFinite(empty.energy))
})

test('Immersion: a steady mid tone settles, a new drum hit raises transient and dynamics', () => {
  const analyzer = new SignalAnalyzer()
  const tone = spectrum(i => i >= 4 && i < 10 ? 200 : 0)
  for (let t = 20; t < 3000; t += 20) analyzer.update(tone, t)
  const steady = analyzer.update(tone, 3000)
  assert.equal(steady.bass, 0)
  assert.ok(steady.mid > 0 && steady.transient < 0.01 && steady.dynamics < 0.01)
  tone.fill(245, 0, 3)
  const hit = analyzer.update(tone, 3020)
  assert.ok(hit.transient > 0.3 && hit.dynamics > 0.1 && hit.bass > steady.bass)
})
