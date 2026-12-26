import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { combineSound, FlowSoundMeter } from './flowSound.ts'

const SR = 44100
const N = 1024
const BIN_HZ = SR / (2 * N)
const FRAME_MS = 1000 / 30

function addTone(spec: Uint8Array, freq: number, amp: number): void {
  const center = freq / BIN_HZ
  const lo = Math.max(1, Math.floor(center) - 1)
  const hi = Math.min(N - 1, Math.ceil(center) + 1)
  for (let i = lo; i <= hi; i++) {
    const v = Math.round(amp * Math.max(0, 1 - Math.abs(i - center)))
    if (v > spec[i]) spec[i] = v
  }
}

function tone(...freqs: number[]): Uint8Array {
  const spec = new Uint8Array(N)
  for (const f of freqs) addTone(spec, f, 230)
  return spec
}

// Точный бин для каждого класса высоты: без размазывания по соседним бинам.
const PC_BIN: number[] = []
for (let pc = 0; pc < 12; pc++) {
  for (let i = 20; i < 120; i++) {
    const midi = 69 + 12 * Math.log2((i * BIN_HZ) / 440)
    if (Math.abs(midi - Math.round(midi)) < 0.1 && ((Math.round(midi) % 12) + 12) % 12 === pc) {
      PC_BIN[pc] = i
      break
    }
  }
}

function pcTone(...pcs: number[]): Uint8Array {
  const spec = new Uint8Array(N)
  for (const pc of pcs) spec[PC_BIN[pc]] = 230
  return spec
}

function broadband(level: number, seed = 1): Uint8Array {
  const spec = new Uint8Array(N)
  let s = seed >>> 0 || 1
  for (let i = 1; i < N; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const r = s / 0xffffffff
    spec[i] = Math.min(255, Math.round(level * (0.6 + 0.4 * r)))
  }
  return spec
}

function feed(
  meter: FlowSoundMeter,
  make: (t: number) => Uint8Array,
  durationMs: number,
  startMs = 0,
  nextStepMs?: (k: number) => number
): number {
  let now = startMs
  let k = 0
  const end = startMs + durationMs
  while (now < end) {
    meter.sample(make(now - startMs), SR, now)
    k++
    now += nextStepMs ? nextStepMs(k) : FRAME_MS
  }
  return now
}

function feedPulses(
  meter: FlowSoundMeter,
  bpm: number,
  durationMs: number,
  startMs = 0,
  nextStepMs?: (k: number) => number
): number {
  const period = 60000 / bpm
  const loud = broadband(225, 7)
  const quiet = broadband(45, 11)
  return feed(
    meter,
    (t) => (t % period < 110 ? loud : quiet),
    durationMs,
    startMs,
    nextStepMs
  )
}

function assertRanges(r: NonNullable<ReturnType<FlowSoundMeter['result']>>): void {
  for (const k of ['energy', 'bass', 'brightness', 'dynamics', 'rhythm'] as const) {
    assert.ok(Number.isFinite(r[k]) && r[k] >= 0 && r[k] <= 1, `${k}=${r[k]}`)
  }
  assert.ok(Number.isFinite(r.bpm) && r.bpm >= 0 && r.bpm <= 210, `bpm=${r.bpm}`)
  assert.ok(Number.isInteger(r.key) && r.key >= -1 && r.key <= 11, `key=${r.key}`)
}

describe('FlowSoundMeter', () => {
  it('возвращает null до накопления валидных данных и игнорирует мусор', () => {
    const meter = new FlowSoundMeter()
    assert.equal(meter.result(), null)
    meter.sample(new Uint8Array(0), SR, 0)
    meter.sample(new Uint8Array(N), 0, 10)
    meter.sample(new Uint8Array(N), -1, 20)
    meter.sample(new Uint8Array(N), SR, Number.NaN)
    meter.sample(new Uint8Array(N), SR, Number.POSITIVE_INFINITY)
    assert.equal(meter.result(), null)

    const before = meter.result()
    meter.sample(broadband(160), SR, 0)
    meter.sample(broadband(160), SR, 0) // дубликат времени
    meter.sample(broadband(160), SR, -5) // немонотонное время
    assert.equal(before, null)
    for (let i = 1; i < 4; i++) meter.sample(broadband(160), SR, i * FRAME_MS)
    assert.equal(meter.result(), null, 'слишком мало кадров/времени')
  })

  it('тишина даёт нули, bpm 0 и key -1', () => {
    const meter = new FlowSoundMeter()
    const silence = new Uint8Array(N)
    feed(meter, () => silence, 3000)
    const r = meter.result()
    assert.ok(r)
    assert.equal(r.energy, 0)
    assert.equal(r.bass, 0)
    assert.equal(r.brightness, 0)
    assert.equal(r.dynamics, 0)
    assert.equal(r.rhythm, 0)
    assert.equal(r.bpm, 0)
    assert.equal(r.key, -1)
  })

  it('определяет тональность по хроме (C dur и D dur)', () => {
    const cMeter = new FlowSoundMeter()
    feed(cMeter, () => pcTone(0, 4, 7), 2000)
    const c = cMeter.result()
    assert.ok(c)
    assertRanges(c)
    assert.equal(c.key, 0)
    assert.ok(c.energy > 0.05 && c.energy <= 1, `energy=${c.energy}`)

    const dMeter = new FlowSoundMeter()
    feed(dMeter, () => pcTone(2, 6, 9), 2000)
    const d = dMeter.result()
    assert.ok(d)
    assert.equal(d.key, 2)
  })

  it('разделяет бас и яркость', () => {
    const low = new FlowSoundMeter()
    feed(low, () => tone(60, 120), 2000)
    const l = low.result()
    assert.ok(l)
    assertRanges(l)
    assert.ok(l.bass > 0.8, `bass=${l.bass}`)
    assert.ok(l.brightness < 0.4, `brightness=${l.brightness}`)

    const high = new FlowSoundMeter()
    feed(high, () => broadband(170, 3), 2000)
    const h = high.result()
    assert.ok(h)
    assertRanges(h)
    assert.ok(h.bass < 0.15, `bass=${h.bass}`)
    assert.ok(h.brightness > 0.65, `brightness=${h.brightness}`)
    assert.ok(h.energy > 0.6, `energy=${h.energy}`)
    assert.ok(h.brightness > l.brightness)
  })

  it('оценивает темп 120 и 90 BPM по пульсам', () => {
    const m120 = new FlowSoundMeter()
    feedPulses(m120, 120, 6000)
    const r120 = m120.result()
    assert.ok(r120)
    assertRanges(r120)
    assert.ok(Math.abs(r120.bpm - 120) <= 4, `bpm=${r120.bpm}`)
    assert.ok(r120.rhythm > 0.5, `rhythm=${r120.rhythm}`)

    const m90 = new FlowSoundMeter()
    feedPulses(m90, 90, 7000)
    const r90 = m90.result()
    assert.ok(r90)
    assert.ok(Math.abs(r90.bpm - 90) <= 4, `bpm=${r90.bpm}`)
    assert.ok(r90.rhythm > 0.5, `rhythm=${r90.rhythm}`)
  })

  it('устойчив к неравномерному шагу времени и джиттеру', () => {
    const meter = new FlowSoundMeter()
    let seed = 12345
    const jitter = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return 20 + (seed / 0xffffffff) * 28
    }
    feedPulses(meter, 120, 6000, 0, jitter)
    const r = meter.result()
    assert.ok(r)
    assertRanges(r)
    assert.ok(Math.abs(r.bpm - 120) <= 5, `bpm=${r.bpm}`)
  })

  it('переживает разрыв времени (пауза/перемотка) и снова находит темп', () => {
    const meter = new FlowSoundMeter()
    const afterFirst = feedPulses(meter, 120, 4000)
    const resumedAt = afterFirst + 8000
    const loud = broadband(225, 7)
    const quiet = broadband(45, 11)
    meter.sample(loud, SR, resumedAt)
    const period = 500
    feed(
      meter,
      (t) => ((t + 300) % period < 110 ? loud : quiet),
      5000,
      resumedAt + FRAME_MS
    )
    const r = meter.result()
    assert.ok(r)
    assertRanges(r)
    assert.ok(Math.abs(r.bpm - 120) <= 5, `bpm=${r.bpm}`)
  })

  it('пауза после музыки обнуляет темп и тональность', () => {
    const meter = new FlowSoundMeter()
    const end = feedPulses(meter, 120, 4000)
    const silence = new Uint8Array(N)
    feed(meter, () => silence, 3000, end)
    const r = meter.result()
    assert.ok(r)
    assertRanges(r)
    assert.equal(r.bpm, 0)
    assert.equal(r.rhythm, 0)
    assert.equal(r.key, -1)
    assert.ok(r.energy < 0.05, `energy=${r.energy}`)
  })

  it('динамика растёт от контраста громкости и мала у ровного сигнала', () => {
    const steady = new FlowSoundMeter()
    const constant = broadband(150, 5)
    feed(steady, () => constant, 4000)
    const s = steady.result()
    assert.ok(s)
    assert.ok(s.dynamics < 0.15, `dynamics=${s.dynamics}`)

    const varied = new FlowSoundMeter()
    const loud = broadband(230, 5)
    const soft = broadband(55, 9)
    feed(varied, (t) => (Math.floor(t / 1000) % 2 === 0 ? loud : soft), 6000)
    const v = varied.result()
    assert.ok(v)
    assertRanges(v)
    assert.ok(v.dynamics > 0.4, `dynamics=${v.dynamics}`)
  })

  it('reset очищает состояние, метрика пригодна к повторному использованию', () => {
    const meter = new FlowSoundMeter()
    feedPulses(meter, 120, 4000)
    assert.ok(meter.result())
    meter.reset()
    assert.equal(meter.result(), null)
    feedPulses(meter, 120, 5000)
    const r = meter.result()
    assert.ok(r)
    assertRanges(r)
    assert.ok(Math.abs(r.bpm - 120) <= 5, `bpm=${r.bpm}`)
  })

  it('не падает на коротком спектре и экстремальных значениях', () => {
    const meter = new FlowSoundMeter()
    const tiny = new Uint8Array([0, 255])
    const full = new Uint8Array(N).fill(255)
    feed(meter, (t) => (Math.floor(t / 200) % 2 === 0 ? tiny : full), 1000)
    const r = meter.result()
    assert.ok(r)
    assertRanges(r)
  })
})

it('Flow 3: separate windows raise confidence without inventing a steady pitch', () => {
  const section = {energy:0.2,bass:0.2,brightness:0.6,dynamics:0.2,rhythm:0.6,key:5,bpm:100}
  const first = combineSound([section])!
  const full = combineSound([section,{...section,energy:0.8,key:1},{...section,energy:0.5,bpm:155}])!
  assert.ok(first.confidence! < full.confidence!)
  assert.equal(full.energy,0.5)
  assert.equal(full.bpm,0)
  assert.equal(full.key,-1)
})
