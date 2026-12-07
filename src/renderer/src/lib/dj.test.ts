import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BeatGrid } from './bpm.ts'
import {
  DJ_PRESETS,
  beatBoundary,
  djCrossfadeSec,
  normalizeDjIntensity,
  rateRamp,
  syncRate,
  type DjIntensity
} from './dj.ts'

const INTENSITIES: DjIntensity[] = ['light', 'medium', 'hard']

/** Сетка с долей 60/BPM и заданным смещением первой доли. */
function grid(bpm: number, offset = 0): BeatGrid {
  const beat = 60 / bpm
  return { bpm, beat, offset: offset % beat, confidence: 0.9 }
}

function close(actual: number, expected: number, eps = 1e-9, message = ''): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message} ожидалось ${expected}, получено ${actual}`
  )
}

describe('dj: пресеты силы подгонки', () => {
  it('ставки темпа и длины стыка соответствуют силе', () => {
    assert.deepEqual(
      INTENSITIES.map((id) => DJ_PRESETS[id].maxRateDelta),
      [0.04, 0.06, 0.08]
    )
    assert.deepEqual(
      INTENSITIES.map((id) => DJ_PRESETS[id].crossfadeSec),
      [6, 10, 14]
    )
    assert.deepEqual(
      INTENSITIES.map((id) => DJ_PRESETS[id].bassDb),
      [-9, -12, -15]
    )
    assert.deepEqual(
      INTENSITIES.map((id) => DJ_PRESETS[id].rateRestoreSec),
      [6, 7, 8]
    )
  })

  it('допуск темпа ровно ±4/6/8 %', () => {
    for (const intensity of INTENSITIES) {
      const delta = DJ_PRESETS[intensity].maxRateDelta
      close(
        syncRate(100 * (1 + delta), 100, intensity),
        1 + delta,
        1e-12,
        `${intensity} вверх`
      )
      close(
        syncRate(100 * (1 - delta), 100, intensity),
        1 - delta,
        1e-12,
        `${intensity} вниз`
      )
      // куда бы ни ушёл трек — ускорение не больше ставки
      close(syncRate(200, 50, intensity), 1 + delta, 1e-12, `${intensity} потолок`)
      close(syncRate(50, 200, intensity), 1 - delta, 1e-12, `${intensity} пол`)
    }
  })
})

describe('dj: синхронизация темпа', () => {
  it('подгоняет входящий под текущий и клампится в обе стороны', () => {
    for (const intensity of INTENSITIES) {
      const delta = DJ_PRESETS[intensity].maxRateDelta
      close(syncRate(130, 100, intensity), 1 + delta, 1e-12, `${intensity}: 130/100`)
      close(syncRate(100, 130, intensity), 1 - delta, 1e-12, `${intensity}: 100/130`)
      // в пределах допуска отношение сохраняется без обрезки
      close(syncRate(102, 100, intensity), 1.02, 1e-12, `${intensity}: 102/100`)
    }
  })

  it('при равных BPM всегда ровно 1', () => {
    for (const intensity of INTENSITIES) {
      close(syncRate(128, 128, intensity), 1, 0, `${intensity}: равные BPM`)
      close(syncRate(60, 60, intensity), 1, 0, `${intensity}: 60 BPM`)
    }
  })

  it('невалидные BPM не трогают темп', () => {
    assert.equal(syncRate(Number.NaN, 120, 'medium'), 1)
    assert.equal(syncRate(120, Number.NaN, 'medium'), 1)
    assert.equal(syncRate(0, 120, 'medium'), 1)
    assert.equal(syncRate(120, 0, 'medium'), 1)
    assert.equal(syncRate(-120, 120, 'medium'), 1)
  })
})

describe('dj: фаза по бит-сетке', () => {
  it('beatBoundary на 120 BPM / offset 0.25', () => {
    const g = grid(120, 0.25)
    close(g.beat, 0.5)

    // до ближайшей доли 0.45 с: фаза 0.05
    const a = beatBoundary(g, 0.3)
    close(a.phase, 0.05)
    close(a.nextBeatIn, 0.45)
    assert.equal(a.beatIndex, 0)

    // ровно на доле: стартовать можно сразу
    const b = beatBoundary(g, 0.75)
    close(b.phase, 0)
    close(b.nextBeatIn, 0)
    assert.equal(b.beatIndex, 1)

    // середина второй доли
    const c = beatBoundary(g, 1.0)
    close(c.phase, 0.25)
    close(c.nextBeatIn, 0.25)
    assert.equal(c.beatIndex, 1)
  })

  it('phase и nextBeatIn всегда в пределах доли', () => {
    const g = grid(128, 0.17)
    for (let t = 0; t < 20; t += 0.013) {
      const b = beatBoundary(g, t)
      assert.ok(b.phase >= 0 && b.phase < g.beat, `phase=${b.phase} при t=${t}`)
      assert.ok(b.nextBeatIn >= 0 && b.nextBeatIn < g.beat, `next=${b.nextBeatIn} при t=${t}`)
      // вместе фаза и остаток дают ровно одну долю
      close(b.phase + b.nextBeatIn, b.phase === 0 ? 0 : g.beat, 1e-9, `t=${t}`)
    }
  })

  it('детерминирован и терпит битую сетку', () => {
    const g = grid(120, 0.25)
    assert.deepEqual(beatBoundary(g, 3.13), beatBoundary(g, 3.13))

    // beat испорчен — выводим из bpm: 120 BPM всё те же 0.5 с
    const fromBpm = beatBoundary({ ...g, beat: 0 }, 1.55)
    close(fromBpm.phase, 0.3)
    close(fromBpm.nextBeatIn, 0.2)
    assert.equal(fromBpm.beatIndex, 2)

    // совсем мусор — рабочий дефолт, а не NaN
    const broken = beatBoundary({ bpm: Number.NaN, beat: Number.NaN, offset: Number.NaN, confidence: 0 }, Number.NaN)
    assert.ok(Number.isFinite(broken.phase))
    assert.ok(Number.isFinite(broken.nextBeatIn))
    assert.ok(Number.isFinite(broken.beatIndex))
  })
})

describe('dj: длина стыка', () => {
  it('не длиннее остатка и не длиннее пресета', () => {
    close(djCrossfadeSec('light', 30), 6)
    close(djCrossfadeSec('medium', 30), 10)
    close(djCrossfadeSec('hard', 30), 14)
    // остаток меньше пресета — режем по остатку
    close(djCrossfadeSec('medium', 3), 3)
    close(djCrossfadeSec('hard', 4.5), 4.5)
    // остаток больше пресета — режем по пресету
    close(djCrossfadeSec('light', 120), 6)
  })

  it('не короче двух секунд и не длиннее остатка (для remain ≥ 2)', () => {
    for (const intensity of INTENSITIES) {
      for (const remain of [2, 2.5, 5, 9.5, 30]) {
        const dur = djCrossfadeSec(intensity, remain)
        assert.ok(dur >= 2, `${intensity}/${remain}: ${dur} < 2`)
        assert.ok(dur <= remain + 1e-9, `${intensity}/${remain}: ${dur} > remain`)
      }
      // у совсем короткого остатка приоритет у минимальной длины
      assert.equal(djCrossfadeSec(intensity, 0.5), 2)
      assert.equal(djCrossfadeSec(intensity, Number.NaN), DJ_PRESETS[intensity].crossfadeSec)
    }
  })
})

describe('dj: возврат темпа', () => {
  it('содержит from, заканчивается единицей и идёт монотонно', () => {
    const down = rateRamp(1.06, 8)
    assert.equal(down.length, 8)
    close(down[0], 1.06)
    close(down[down.length - 1], 1, 0)
    for (let i = 1; i < down.length; i++) {
      assert.ok(down[i] <= down[i - 1] + 1e-12, `не монотонно вниз: ${down.join(', ')}`)
      assert.ok(down[i] >= 1 - 1e-12, 'темп не должен уходить ниже 1')
    }

    const up = rateRamp(0.94, 7)
    assert.equal(up.length, 7)
    close(up[0], 0.94)
    close(up[up.length - 1], 1, 0)
    for (let i = 1; i < up.length; i++) {
      assert.ok(up[i] >= up[i - 1] - 1e-12, `не монотонно вверх: ${up.join(', ')}`)
      assert.ok(up[i] <= 1 + 1e-12, 'темп не должен уходить выше 1')
    }
  })

  it('дефолт — 8 шагов; из 1.0 кривая плоская; мусор не ломает', () => {
    const def = rateRamp(1.08)
    assert.equal(def.length, 8)
    close(def[def.length - 1], 1, 0)
    assert.ok(def.every((value) => Math.abs(value - 1) <= 1e-12) === false)
    assert.deepEqual(rateRamp(1), [1, 1, 1, 1, 1, 1, 1, 1])
    const broken = rateRamp(Number.NaN, Number.NaN)
    assert.equal(broken.length, 8)
    assert.ok(broken.every((value) => Number.isFinite(value)))
  })
})

describe('dj: нормализация силы', () => {
  it('валидные строки проходят, мусор превращается в medium', () => {
    assert.equal(normalizeDjIntensity('light'), 'light')
    assert.equal(normalizeDjIntensity('medium'), 'medium')
    assert.equal(normalizeDjIntensity('hard'), 'hard')
    assert.equal(normalizeDjIntensity(' HARD '), 'hard')
    assert.equal(normalizeDjIntensity('Light'), 'light')
    for (const junk of [null, undefined, 42, {}, [], true, '', 'heavy', 'средний']) {
      assert.equal(normalizeDjIntensity(junk), 'medium', `мусор ${String(junk)}`)
    }
  })
})
