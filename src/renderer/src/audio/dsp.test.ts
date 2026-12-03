import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  crossfadeCurves,
  dbToGain,
  gainToDb,
  LIMITER_INPUT_TRIM_DB,
  LIMITER_MAKEUP_DB,
  MAX_BOOST_DB,
  nextNormalizationDb,
  perceptualVolume,
  SILENCE_FLOOR_DB,
  TARGET_RMS_DB
} from './dsp.ts'

describe('perceptualVolume', () => {
  it('на концах даёт 0 и 1', () => {
    assert.equal(perceptualVolume(0), 0)
    assert.equal(perceptualVolume(1), 1)
  })

  it('квадратичная кривая и защита от мусора', () => {
    assert.equal(perceptualVolume(0.5), 0.25)
    assert.equal(perceptualVolume(-1), 0)
    assert.equal(perceptualVolume(2), 1)
    assert.equal(perceptualVolume(Number.NaN), 0)
  })
})

describe('dB ↔ gain', () => {
  it('переводит туда-обратно', () => {
    assert.ok(Math.abs(dbToGain(-6) - 0.5011872) < 1e-5)
    assert.ok(Math.abs(gainToDb(dbToGain(3)) - 3) < 1e-9)
  })

  it('не уходит в −∞ на нуле', () => {
    assert.ok(Number.isFinite(gainToDb(0)))
  })
})

describe('nextNormalizationDb', () => {
  it('подтягивает тихий трек к цели, но не выше +12 дБ', () => {
    let db = 0
    for (let i = 0; i < 300; i++) db = nextNormalizationDb(db, -40, 0.01)
    assert.ok(Math.abs(db - MAX_BOOST_DB) < 1e-6)
  })

  it('опускает громкий трек, но не ниже −12 дБ', () => {
    let db = 0
    for (let i = 0; i < 300; i++) db = nextNormalizationDb(db, -3, 0.7)
    assert.ok(Math.abs(db + MAX_BOOST_DB) < 1e-6)
  })

  it('сходится к TARGET_RMS_DB для среднего трека', () => {
    let db = 0
    for (let i = 0; i < 600; i++) db = nextNormalizationDb(db, -30, 0.03)
    assert.ok(Math.abs(db - (TARGET_RMS_DB + 30)) < 0.01)
  })

  it('не трогает тишину и невалидные замеры', () => {
    assert.equal(nextNormalizationDb(4, -80, 0), 4)
    assert.equal(nextNormalizationDb(4, SILENCE_FLOOR_DB - 10, 1e-4), 4)
    assert.equal(nextNormalizationDb(4, Number.NaN, 0.1), 4)
  })
})

describe('crossfadeCurves', () => {
  it('равномощная: cos² + sin² = 1 на всём протяжении', () => {
    const { fadeOut, fadeIn } = crossfadeCurves(64)
    assert.equal(fadeOut.length, 64)
    for (let i = 0; i < fadeOut.length; i++) {
      const power = fadeOut[i]! * fadeOut[i]! + fadeIn[i]! * fadeIn[i]!
      assert.ok(Math.abs(power - 1) < 1e-6)
    }
    assert.ok(fadeOut[0]! > 0.999)
    assert.ok(fadeIn[fadeIn.length - 1]! > 0.999)
  })
})

describe('лимитер', () => {
  it('входной трим и компенсация взаимно сокращаются по уровню', () => {
    assert.ok(Math.abs(dbToGain(LIMITER_INPUT_TRIM_DB) * dbToGain(LIMITER_MAKEUP_DB) - 1) < 1e-9)
  })
})
