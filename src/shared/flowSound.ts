/**
 * Локальный анализ звука для Undertow Flow 2.0.
 *
 * Чистый TypeScript без DOM и зависимостей: потребитель передаёт байтовые
 * магнитуды AnalyserNode (fftSize 2048, длина spectrum = 1024) примерно 30 раз
 * в секунду с монотонными метками времени в миллисекундах.
 *
 * Память ограничена фиксированными буферами: кольцевой конверт на 512 кадров
 * сетки 32 Гц (16 с), хрома-аккумулятор на 12 классов высоты и один рабочий
 * буфер для автокорреляции. Временная сетка выравнивает неравномерные вызовы,
 * разрывы и паузы сбрасывают конверт/хрому, тишина обнуляет тональность.
 */

export const soundFields = ['energy','bass','brightness','dynamics','rhythm','key','bpm','valence'] as const
export type SoundField = typeof soundFields[number]
export type SoundSource = 'player' | 'recording' | 'artist' | 'anchor' | 'neighbors'

export interface FlowSound {
  reliability?: Partial<Record<SoundField,number>>
  provenance?: Partial<Record<SoundField,SoundSource>>
  /** Optional, independently measured. The local energy meter cannot infer valence. */
  valence?: number
  valenceConfidence?: number
  confidence?: number
  bpm: number
  energy: number
  bass: number
  brightness: number
  dynamics: number
  rhythm: number
  key: number
}

export function confidenceOf(sound: FlowSound | undefined, field: SoundField) {
  if (!sound || sound[field] == null || (field === 'bpm' && !sound.bpm) || (field === 'key' && sound.key < 0)) return 0
  if (field === 'valence') return sound.valenceConfidence ?? 0
  return sound.reliability?.[field] ?? sound.confidence ?? 1
}

export function inferredSound(sound: FlowSound, source: SoundSource, factor: number): FlowSound {
  const reliability: FlowSound['reliability'] = {}
  const provenance: FlowSound['provenance'] = {}
  for (const field of soundFields) {
    const confidence = confidenceOf(sound,field) * factor
    reliability[field] = confidence
    if (confidence) provenance[field] = source
  }
  return {...sound, confidence:(sound.confidence ?? 1) * factor, valenceConfidence:reliability.valence, reliability, provenance}
}

const GRID_HZ = 32
const GRID_STEP_MS = 1000 / GRID_HZ
const ENV_SIZE = 512
const TEMPO_WINDOW = 256
const MIN_TEMPO_FRAMES = 96
const DYNAMICS_WINDOW = 128
const DYNAMICS_SCALE = 0.3

const GAP_MS = 1500
const SILENCE_RESET_MS = 1200
const MIN_VALID_FRAMES = 6
const MIN_SPAN_MS = 250
const RAW_SILENCE_FLOOR = 0.01

const BPM_MIN = 50
const BPM_MAX = 210
const LAG_MIN = Math.max(2, Math.floor((60 * GRID_HZ) / BPM_MAX))
const LAG_MAX = Math.ceil((60 * GRID_HZ) / BPM_MIN)
const MIN_CORR = 0.12
const KEY_CORR_MIN = 0.25

const CHROMA_DECAY_MS = 2000
const SMOOTH_TAU_MS = 180

const CHROMA_MIN_HZ = 55
const CHROMA_MAX_HZ = 5000
const BASS_LO_HZ = 20
const BASS_HI_HZ = 250
const BRIGHT_MIN_HZ = 50
const BRIGHT_MAX_HZ = 8000

// Классические профили Крамхансла для мажора и минора (тоника в индексе 0).
const KEY_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
const KEY_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function silentResult(): FlowSound {
  return { bpm: 0, energy: 0, bass: 0, brightness: 0, dynamics: 0, rhythm: 0, key: -1 }
}

export class FlowSoundMeter {
  private env = new Float32Array(ENV_SIZE)
  private envWrite = 0
  private envCount = 0
  private tempoScratch = new Float64Array(TEMPO_WINDOW)
  private tempoN = 0

  private chroma = new Float32Array(12)
  private chromaFrame = new Float32Array(12)

  private binPitch = new Int8Array(0)
  private mapLen = 0
  private mapRate = 0
  private bassLo = 1
  private bassHi = 0

  private lastNow: number | null = null
  private firstNow: number | null = null
  private prevRaw = 0
  private nextGridTime = 0

  private frameRaw = 0
  private frameBass = 0
  private frameBright = 0

  private energySmooth = 0
  private bassSmooth = 0
  private brightSmooth = 0

  private silenceMs = 0
  private silenceCleared = false
  private validFrames = 0

  sample(spectrum: Uint8Array, sampleRate: number, nowMs: number): void {
    if (!spectrum || spectrum.length < 2) return
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return
    if (!Number.isFinite(nowMs)) return

    const last = this.lastNow
    if (last !== null && nowMs <= last) return

    this.ensureMap(spectrum.length, sampleRate)
    this.analyze(spectrum)
    const raw = this.frameRaw

    if (last === null) {
      this.firstNow = nowMs
      this.lastNow = nowMs
      this.prevRaw = raw
      this.pushGrid(raw)
      this.nextGridTime = nowMs + GRID_STEP_MS
      this.energySmooth = raw
      this.bassSmooth = this.frameBass
      this.brightSmooth = this.frameBright
    } else {
      const dt = nowMs - last
      if (dt > GAP_MS) {
        this.clearTransient()
        this.lastNow = nowMs
        this.prevRaw = raw
        this.pushGrid(raw)
        this.nextGridTime = nowMs + GRID_STEP_MS
        this.energySmooth = raw
        this.bassSmooth = this.frameBass
        this.brightSmooth = this.frameBright
      } else {
        while (this.nextGridTime <= nowMs) {
          const frac = clamp01((this.nextGridTime - last) / dt)
          this.pushGrid(this.prevRaw + (raw - this.prevRaw) * frac)
          this.nextGridTime += GRID_STEP_MS
        }
        this.lastNow = nowMs
        this.prevRaw = raw
        const alpha = 1 - Math.exp(-dt / SMOOTH_TAU_MS)
        this.energySmooth += (raw - this.energySmooth) * alpha
        this.bassSmooth += (this.frameBass - this.bassSmooth) * alpha
        this.brightSmooth += (this.frameBright - this.brightSmooth) * alpha
      }

      // Хрома затухает по времени; после разрыва уже очищена.
      const gap = dt > GAP_MS
      if (!gap) {
        const decay = Math.exp(-dt / CHROMA_DECAY_MS)
        for (let k = 0; k < 12; k++) this.chroma[k] *= decay
      }

      if (raw < RAW_SILENCE_FLOOR) {
        this.silenceMs += dt
        if (this.silenceMs >= SILENCE_RESET_MS && !this.silenceCleared) {
          this.clearEnvelope()
          this.chroma.fill(0)
          this.silenceCleared = true
        }
      } else {
        this.silenceMs = 0
        this.silenceCleared = false
      }
    }

    for (let k = 0; k < 12; k++) this.chroma[k] += this.chromaFrame[k]
    this.validFrames++
  }

  result(): FlowSound | null {
    if (this.validFrames < MIN_VALID_FRAMES) return null
    if (this.lastNow === null || this.firstNow === null) return null
    if (this.lastNow - this.firstNow < MIN_SPAN_MS) return null

    const hasSignal = this.envCount > 0 && this.chroma.some((v) => v > 1e-9)
    if (!hasSignal && this.energySmooth < RAW_SILENCE_FLOOR) {
      return silentResult()
    }

    const tempo = this.computeTempo()
    return {
      bpm: tempo.bpm,
      energy: clamp01(this.energySmooth),
      bass: clamp01(this.bassSmooth),
      brightness: clamp01(this.brightSmooth),
      dynamics: this.computeDynamics(),
      rhythm: tempo.rhythm,
      key: this.computeKey()
    }
  }

  reset(): void {
    this.env.fill(0)
    this.envWrite = 0
    this.envCount = 0
    this.tempoScratch.fill(0)
    this.tempoN = 0
    this.chroma.fill(0)
    this.chromaFrame.fill(0)
    this.binPitch = new Int8Array(0)
    this.mapLen = 0
    this.mapRate = 0
    this.bassLo = 1
    this.bassHi = 0
    this.lastNow = null
    this.firstNow = null
    this.prevRaw = 0
    this.nextGridTime = 0
    this.frameRaw = 0
    this.frameBass = 0
    this.frameBright = 0
    this.energySmooth = 0
    this.bassSmooth = 0
    this.brightSmooth = 0
    this.silenceMs = 0
    this.silenceCleared = false
    this.validFrames = 0
  }

  private ensureMap(len: number, sampleRate: number): void {
    if (this.mapLen === len && this.mapRate === sampleRate) return
    this.mapLen = len
    this.mapRate = sampleRate
    if (this.binPitch.length !== len) this.binPitch = new Int8Array(len)
    const binHz = sampleRate / (2 * len)
    for (let i = 0; i < len; i++) {
      const f = i * binHz
      if (f >= CHROMA_MIN_HZ && f <= CHROMA_MAX_HZ) {
        const midi = 69 + 12 * Math.log2(f / 440)
        this.binPitch[i] = ((Math.round(midi) % 12) + 12) % 12
      } else {
        this.binPitch[i] = -1
      }
    }
    this.bassLo = Math.max(1, Math.ceil(BASS_LO_HZ / binHz))
    this.bassHi = Math.min(len - 1, Math.floor(BASS_HI_HZ / binHz))
  }

  private analyze(spectrum: Uint8Array): void {
    const len = spectrum.length
    const binHz = this.mapRate / (2 * len)
    const cf = this.chromaFrame
    cf.fill(0)

    let total = 0
    let bass = 0
    let centroidNum = 0
    for (let i = 1; i < len; i++) {
      const v = spectrum[i]
      if (v === 0) continue
      const m = v / 255
      const p = m * m
      total += p
      if (i >= this.bassLo && i <= this.bassHi) bass += p
      centroidNum += p * i * binHz
      const pc = this.binPitch[i]
      if (pc >= 0) cf[pc] += p
    }

    if (total <= 1e-12) {
      this.frameRaw = 0
      this.frameBass = 0
      this.frameBright = 0
      return
    }

    const rms = Math.sqrt(total / (len - 1))
    this.frameRaw = clamp01(rms * 2.4)
    this.frameBass = clamp01(bass / total)
    const centroid = centroidNum / total
    this.frameBright = clamp01(
      Math.log(centroid / BRIGHT_MIN_HZ) / Math.log(BRIGHT_MAX_HZ / BRIGHT_MIN_HZ)
    )
  }

  private pushGrid(value: number): void {
    this.env[this.envWrite] = value
    this.envWrite = (this.envWrite + 1) % ENV_SIZE
    if (this.envCount < ENV_SIZE) this.envCount++
  }

  private clearEnvelope(): void {
    this.env.fill(0)
    this.envWrite = 0
    this.envCount = 0
  }

  private clearTransient(): void {
    this.clearEnvelope()
    this.chroma.fill(0)
    this.silenceMs = 0
    this.silenceCleared = false
  }

  private computeDynamics(): number {
    const n = Math.min(this.envCount, DYNAMICS_WINDOW)
    if (n < 8) return 0
    const start = (this.envWrite - n + ENV_SIZE) % ENV_SIZE
    let sum = 0
    for (let i = 0; i < n; i++) sum += this.env[(start + i) % ENV_SIZE]
    const mean = sum / n
    let variance = 0
    for (let i = 0; i < n; i++) {
      const d = this.env[(start + i) % ENV_SIZE] - mean
      variance += d * d
    }
    const std = Math.sqrt(variance / n)
    return clamp01(std / DYNAMICS_SCALE)
  }

  private lagCorr(lag: number): number {
    const x = this.tempoScratch
    const n = this.tempoN - lag
    let num = 0
    let aa = 0
    let bb = 0
    for (let i = 0; i < n; i++) {
      const a = x[i]
      const b = x[i + lag]
      num += a * b
      aa += a * a
      bb += b * b
    }
    const denom = Math.sqrt(aa * bb)
    return denom > 1e-12 ? num / denom : 0
  }

  private computeTempo(): { bpm: number; rhythm: number } {
    const n = Math.min(this.envCount, TEMPO_WINDOW)
    if (n < MIN_TEMPO_FRAMES) return { bpm: 0, rhythm: 0 }

    const x = this.tempoScratch
    const start = (this.envWrite - n + ENV_SIZE) % ENV_SIZE
    let mean = 0
    for (let i = 0; i < n; i++) {
      const v = this.env[(start + i) % ENV_SIZE]
      x[i] = v
      mean += v
    }
    mean /= n
    let denom = 0
    for (let i = 0; i < n; i++) {
      const d = x[i] - mean
      x[i] = d
      denom += d * d
    }
    if (denom / n < 1e-4) return { bpm: 0, rhythm: 0 }
    this.tempoN = n

    const maxLag = Math.min(LAG_MAX, n - 8)
    let bestLag = 0
    let bestR = 0
    let bestScore = 0
    for (let lag = LAG_MIN; lag <= maxLag; lag++) {
      const r = this.lagCorr(lag)
      const bpm = (60 * GRID_HZ) / lag
      const octave = Math.log2(bpm / 120) / 1.5
      const prior = Math.exp(-0.5 * octave * octave)
      const score = r * prior
      if (score > bestScore) {
        bestScore = score
        bestLag = lag
        bestR = r
      }
    }
    if (bestLag === 0 || bestR < MIN_CORR) {
      return { bpm: 0, rhythm: clamp01(Math.max(0, bestR)) }
    }

    let refined = bestLag
    if (bestLag > LAG_MIN && bestLag < maxLag) {
      const rPrev = this.lagCorr(bestLag - 1)
      const rNext = this.lagCorr(bestLag + 1)
      const curvature = rPrev - 2 * bestR + rNext
      if (Math.abs(curvature) > 1e-9) {
        const delta = (0.5 * (rPrev - rNext)) / curvature
        if (delta > -0.5 && delta < 0.5) refined = bestLag + delta
      }
    }

    let bpm = (60 * GRID_HZ) / refined
    if (bpm < BPM_MIN) bpm = BPM_MIN
    if (bpm > BPM_MAX) bpm = BPM_MAX
    return { bpm: Math.round(bpm * 10) / 10, rhythm: clamp01(bestR) }
  }

  private computeKey(): number {
    const c = this.chroma
    let total = 0
    for (let k = 0; k < 12; k++) total += c[k]
    if (total <= 1e-8) return -1

    const mean = 1 / 12
    const norm = new Float64Array(12)
    let cVar = 0
    for (let k = 0; k < 12; k++) {
      const v = c[k] / total - mean
      norm[k] = v
      cVar += v * v
    }
    if (cVar < 1e-4) return -1

    let bestKey = -1
    let bestCorr = KEY_CORR_MIN
    for (let tonic = 0; tonic < 12; tonic++) {
      for (const profile of [KEY_MAJOR, KEY_MINOR]) {
        let pMean = 0
        for (let k = 0; k < 12; k++) pMean += profile[(k - tonic + 12) % 12]
        pMean /= 12
        let pVar = 0
        let cov = 0
        for (let k = 0; k < 12; k++) {
          const p = profile[(k - tonic + 12) % 12] - pMean
          pVar += p * p
          cov += norm[k] * p
        }
        const denom = Math.sqrt(cVar * pVar)
        if (denom <= 1e-12) continue
        const r = cov / denom
        if (r > bestCorr) {
          bestCorr = r
          bestKey = tonic
        }
      }
    }
    return bestKey
  }
}

export function combineSound(samples: FlowSound[]): FlowSound | undefined {
  if (!samples.length) return
  const result = {...samples[0]}
  for (const field of ['energy','bass','brightness','dynamics','rhythm'] as const) {
    result[field] = samples.reduce((sum,s) => sum + s[field],0)/samples.length
  }
  result.bpm = samples.find(s => s.bpm && samples.every(t => !t.bpm || Math.abs(t.bpm-s.bpm)<8))?.bpm ?? 0
  if (samples.some(t => t.key !== result.key)) result.key = -1
  result.confidence = Math.min(1,samples.reduce((sum,s) => sum + (s.confidence ?? 1),0)/3)
  const measured = inferredSound(result, 'player', 1)
  // A changing section reduces certainty for that feature only.
  for (const field of ['energy','bass','brightness','dynamics','rhythm'] as const) {
    const values = samples.map(s => s[field])
    measured.reliability![field] = result.confidence * (1 - (Math.max(...values) - Math.min(...values)) * 0.6)
  }
  return measured
}
