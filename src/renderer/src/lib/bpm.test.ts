import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { detectTempo, type BeatGrid } from './bpm.ts'

const RATE = 11025

/** Детерминированный ГПСЧ: синтетика не должна зависеть от Math.random. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface ClickOptions {
  sampleRate?: number
  seconds?: number
  /** время первого клика, с */
  offset?: number
  /** амплитуда равномерного шума */
  noise?: number
  seed?: number
}

/**
 * Синтетический ритм: короткие затухающие клики каждый 60/bpm секунд плюс шум.
 * Частота задаётся parametром sampleRate — так проверяем и ресемпл.
 */
function clickTrack(bpm: number, options: ClickOptions = {}): Float32Array {
  const sampleRate = options.sampleRate ?? RATE
  const seconds = options.seconds ?? 24
  const offset = options.offset ?? 0.3
  const noise = options.noise ?? 0.02
  const random = mulberry32(options.seed ?? 1)

  const total = Math.round(seconds * sampleRate)
  const pcm = new Float32Array(total)
  const beatSeconds = 60 / bpm
  const clickLength = Math.round(0.12 * sampleRate)
  const decaySamples = 0.045 * sampleRate

  for (let beatIndex = 0; ; beatIndex++) {
    const start = offset + beatIndex * beatSeconds
    if (start >= seconds) break
    const first = Math.round(start * sampleRate)
    for (let n = 0; n < clickLength && first + n < total; n++) {
      const envelope = Math.exp(-n / decaySamples)
      // «Клик»: низкий удар + щелчок повыше — энергия на атаке, хвост затухает.
      const tone =
        Math.sin((2 * Math.PI * 90 * n) / sampleRate) +
        0.5 * Math.sin((2 * Math.PI * 260 * n) / sampleRate)
      pcm[first + n] += 0.9 * envelope * tone
    }
  }

  if (noise > 0) {
    for (let i = 0; i < total; i++) pcm[i] += (random() * 2 - 1) * noise
  }
  return pcm
}

/** Постоянный шум: ритма нет. */
function noiseTrack(seconds: number, amplitude: number, seed: number): Float32Array {
  const random = mulberry32(seed)
  const pcm = new Float32Array(Math.round(seconds * RATE))
  for (let i = 0; i < pcm.length; i++) pcm[i] = (random() * 2 - 1) * amplitude
  return pcm
}

/** Темп совпал — с поправкой на типичную октавную ошибку half/double. */
function assertTempoClose(actual: number, expected: number): void {
  const tolerance = 2
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= tolerance
  assert.ok(
    near(actual, expected) || near(actual, expected / 2) || near(actual, expected * 2),
    `темп ${actual} не совпал с ${expected} (допускается half/double)`
  )
}

/**
 * Ошибка фазы первой доли. Если детектор ошибся в октаву, сетка всё ещё может
 * начинаться с любой из долей меньше́го периода — проверяем все допустимые фазы.
 */
function offsetError(grid: BeatGrid, expectedOffset: number, expectedBpm: number): number {
  const expectedBeat = 60 / expectedBpm
  let best = Number.POSITIVE_INFINITY
  for (let k = 0; k * expectedBeat <= grid.beat + 1e-9; k++) {
    const want = ((expectedOffset + k * expectedBeat) % grid.beat + grid.beat) % grid.beat
    const diff = Math.abs(grid.offset - want)
    best = Math.min(best, diff, grid.beat - diff)
  }
  return best
}

describe('detectTempo: синтетический ритм', () => {
  const cases: { bpm: number; offset: number }[] = [
    { bpm: 90, offset: 0.3 },
    { bpm: 120, offset: 0.42 },
    { bpm: 128, offset: 0.17 },
    { bpm: 174, offset: 0.5 }
  ]

  for (const { bpm, offset } of cases) {
    it(`${bpm} BPM: темп ±2, offset ±0.1 с, beat = 60/bpm`, () => {
      const grid = detectTempo(clickTrack(bpm, { offset }), RATE)
      assert.ok(grid, 'детектор должен найти темп')
      assertTempoClose(grid.bpm, bpm)
      assert.ok(grid.offset >= 0 && grid.offset < grid.beat, 'offset вне [0, beat)')
      assert.equal(grid.beat, 60 / grid.bpm)
      assert.ok(Math.abs(offsetError(grid, offset, bpm)) <= 0.1, `offset ${grid.offset} далёк от ${offset}`)
      assert.ok(grid.confidence >= 0.12, 'уверенность чистого ритма ниже порога')
    })
  }
})

describe('detectTempo: устойчивость', () => {
  it('октавная поправка не ломает границы 60…200 BPM', () => {
    for (const bpm of [72, 100, 160, 190]) {
      const grid = detectTempo(clickTrack(bpm, { offset: 0.25 }), RATE)
      assert.ok(grid)
      assert.ok(grid.bpm >= 60 && grid.bpm <= 200)
      assertTempoClose(grid.bpm, bpm)
    }
  })

  it('разные частоты дискретизации (22050, 44100) дают тот же темп', () => {
    for (const sampleRate of [22050, 44100]) {
      const grid = detectTempo(clickTrack(120, { sampleRate, offset: 0.35 }), sampleRate)
      assert.ok(grid, `нет детекта при ${sampleRate} Гц`)
      assertTempoClose(grid.bpm, 120)
      assert.ok(Math.abs(offsetError(grid, 0.35, 120)) <= 0.1)
    }
  })

  it('детерминизм: два вызова дают одинаковую сетку', () => {
    const samples = clickTrack(128, { offset: 0.2, noise: 0.03 })
    const first = detectTempo(samples, RATE)
    const second = detectTempo(samples, RATE)
    assert.ok(first && second)
    assert.deepEqual(first, second)
  })

  it('входной массив не мутируется', () => {
    const samples = clickTrack(120, { offset: 0.2 })
    const copy = Float32Array.from(samples)
    detectTempo(samples, RATE)
    assert.deepEqual(samples, copy)
  })
})

describe('detectTempo: отказы', () => {
  it('тишина → null', () => {
    assert.equal(detectTempo(new Float32Array(RATE * 20), RATE), null)
  })

  it('постоянный шум → null или confidence < 0.12', () => {
    for (const seed of [1, 7, 42]) {
      const grid = detectTempo(noiseTrack(20, 0.2, seed), RATE)
      if (grid) assert.ok(grid.confidence < 0.12, `шум прошёл с confidence ${grid.confidence}`)
    }
  })

  it('короче 8 секунд → null', () => {
    const short = clickTrack(120, { seconds: 7.5, offset: 0.1 })
    assert.equal(detectTempo(short, RATE), null)
    // ровно 8 секунд тоже допустимо, но 7.5 — точно нет
    assert.equal(detectTempo(new Float32Array(RATE * 7), RATE), null)
  })

  it('мусорные аргументы не бросают', () => {
    assert.equal(detectTempo(new Float32Array(10), RATE), null)
    assert.equal(detectTempo(new Float32Array(RATE * 10), 0), null)
    assert.equal(detectTempo(new Float32Array(RATE * 10), Number.NaN), null)
  })
})
