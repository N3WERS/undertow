/**
 * Детектор темпа и бит-сетки (идея 12 — будущий DJ-режим).
 *
 * Модуль чистый: `detectTempo` работает с моно-сэмплами и не знает ни про DOM,
 * ни про Web Audio, поэтому его можно покрывать обычными node:test-тестами.
 * `analyzeBuffer` — тонкая обёртка для браузера: даунмикс в моно, ресемпл в
 * 11025 Гц и вызов чистого детектора.
 *
 * Алгоритм (без внешних зависимостей):
 *  1. нормализация по пику, первые 45 секунд, ресемпл в 11025 Гц;
 *  2. onset-функция: энергия кадров 1024/хоп 256 (~43 кадра в секунду),
 *     положительная разность энергии, вычитание локального среднего,
 *     полуволновое выпрямление — получается «удары поверх фона»;
 *  3. темп: нормированная автокорреляция onset-огибающей на лагах,
 *     соответствующих 60…200 BPM, сглаживание и параболическое уточнение
 *     пика; ошибочная октава (half/double) исправляется проверкой гармоник;
 *  4. фаза: гистограмма фаз onset-кадров по выбранному периоду — самая
 *     населённая фаза и есть первая сильная доля.
 *
 * Детерминизм: никаких случайных чисел и обращений к времени/глобальному
 * состоянию — одинаковые сэмплы всегда дают одинаковую сетку.
 */

/** Бит-сетка трека: то, что нужно DJ-режиму для синхронизации. */
export interface BeatGrid {
  /** ударов в минуту, 60…200 */
  bpm: number
  /** секунд на долю: 60 / bpm */
  beat: number
  /** секунда первой сильной доли от начала файла, 0 ≤ offset < beat */
  offset: number
  /** 0…1, уверенность детекта */
  confidence: number
}

/** Частота анализа: на ней кадр 1024 даёт onset-огибающую ~43 Гц. */
const ANALYSIS_RATE = 11025
/** Больше 45 секунд не слушаем: темпа в первых 45 с достаточно. */
const MAX_ANALYSIS_SECONDS = 45
/** Короче 8 секунд статистики на темп не хватает — null. */
const MIN_ANALYSIS_SECONDS = 8
/** Кадр onset-функции (~93 мс при 11025 Гц). */
const FRAME_SIZE = 1024
/** Хоп onset-функции (~23 мс): частота кадров 43.07 Гц. */
const HOP_SIZE = 256
/** Частота onset-кадров, Гц. */
const FRAME_RATE = ANALYSIS_RATE / HOP_SIZE
/** Границы выходного темпа по контракту. */
const MIN_BPM = 60
const MAX_BPM = 200
/** «Базовый» диапазон: за его пределами октаву правим по гармоникам. */
const PREFERRED_MIN_BPM = 70
const PREFERRED_MAX_BPM = 180
/** Ниже этой уверенности трек считается неритмичным. */
const MIN_CONFIDENCE = 0.12
/** Тише этого RMS — тишина. */
const SILENCE_RMS = 1e-4
/** Окно локального среднего onset-огибающей (~0.5 с). */
const LOCAL_MEAN_SECONDS = 0.5
/** Радиус сглаживания автокорреляции, лагов. */
const ACF_SMOOTH_RADIUS = 1
/** Сколько секунд начала файла используем для фазы: меньше дрейф при ошибке темпа. */
const OFFSET_WINDOW_SECONDS = 16
/** Бинов на долю в гистограмме фаз: разрешение ~7 мс при 120 BPM. */
const OFFSET_BINS = 64
/** Во сколько раз гармоника может быть слабее основного пика при смене октавы. */
const OCTAVE_HARMONIC_RATIO = 0.55
/** Максимальный номер гармоники, до которого считаем автокорреляцию. */
const MAX_HARMONIC = 4

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * Привести сигнал к 11025 Гц: при даунсэмплинге — среднее по блокам (простое
 * и без алиасинга на энергетической огибающей), при апсэмплинге — линейная
 * интерполяция. Выход не длиннее входа по времени.
 */
function resampleToAnalysisRate(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === ANALYSIS_RATE) return input
  const ratio = inputRate / ANALYSIS_RATE
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Float32Array(outputLength)

  if (ratio >= 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let n = start; n < end; n++) sum += input[n]
      output[i] = sum / (end - start)
    }
    return output
  }

  for (let i = 0; i < outputLength; i++) {
    const position = i * ratio
    const first = Math.floor(position)
    const frac = position - first
    const a = input[first] ?? 0
    const b = input[Math.min(input.length - 1, first + 1)] ?? a
    output[i] = a + (b - a) * frac
  }
  return output
}

/**
 * Нормализация по пику + отсечение по времени + ресемпл.
 * Возвращает моно-сигнал 11025 Гц или null, если слушать нечего.
 */
function prepareSamples(samples: Float32Array, sampleRate: number): Float32Array | null {
  if (!samples || typeof samples.length !== 'number') return null
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null
  if (samples.length < sampleRate * MIN_ANALYSIS_SECONDS) return null

  const limit = Math.min(samples.length, Math.floor(sampleRate * MAX_ANALYSIS_SECONDS))
  let peak = 0
  let sumSquares = 0
  for (let i = 0; i < limit; i++) {
    const value = samples[i]
    if (!Number.isFinite(value)) continue
    const magnitude = value < 0 ? -value : value
    if (magnitude > peak) peak = magnitude
    sumSquares += value * value
  }
  if (peak <= 0) return null
  const rms = Math.sqrt(sumSquares / limit)
  if (!Number.isFinite(rms) || rms < SILENCE_RMS) return null

  const normalized = new Float32Array(limit)
  const scale = 1 / peak
  for (let i = 0; i < limit; i++) {
    const value = samples[i]
    normalized[i] = Number.isFinite(value) ? value * scale : 0
  }
  return resampleToAnalysisRate(normalized, sampleRate)
}

/**
 * onset-огибающая: энергия кадров → положительный прирост → минус локальное
 * среднее → полуволновое выпрямление. Нормируется по максимуму.
 */
function computeOnsetEnvelope(pcm: Float32Array): Float64Array | null {
  const frameCount = Math.floor((pcm.length - FRAME_SIZE) / HOP_SIZE) + 1
  if (frameCount < 16) return null

  const energy = new Float64Array(frameCount)
  for (let frame = 0; frame < frameCount; frame++) {
    const base = frame * HOP_SIZE
    let sum = 0
    for (let n = 0; n < FRAME_SIZE; n++) {
      const value = pcm[base + n]
      sum += value * value
    }
    energy[frame] = sum
  }

  const flux = new Float64Array(frameCount)
  for (let frame = 1; frame < frameCount; frame++) {
    const delta = energy[frame] - energy[frame - 1]
    if (delta > 0) flux[frame] = delta
  }

  // Префиксные суммы — чтобы локальное среднее считалось за O(1).
  const prefix = new Float64Array(frameCount + 1)
  for (let frame = 0; frame < frameCount; frame++) prefix[frame + 1] = prefix[frame] + flux[frame]

  const halfWindow = Math.max(1, Math.round((LOCAL_MEAN_SECONDS * FRAME_RATE) / 2))
  const onset = new Float64Array(frameCount)
  let peak = 0
  for (let frame = 0; frame < frameCount; frame++) {
    const lo = frame > halfWindow ? frame - halfWindow : 0
    const hi = Math.min(frameCount, frame + halfWindow + 1)
    const mean = (prefix[hi] - prefix[lo]) / (hi - lo)
    const value = flux[frame] - mean
    if (value <= 0) continue
    onset[frame] = value
    if (value > peak) peak = value
  }
  if (peak <= 1e-12) return null

  const scale = 1 / peak
  for (let frame = 0; frame < frameCount; frame++) onset[frame] *= scale
  return onset
}

/**
 * Нормированная автокорреляция onset-огибающей (Пирсон по перекрытию).
 * Нормировка убирает затухание к большим лагам из-за меньшего перекрытия.
 */
function normalizedAutocorrelation(onset: Float64Array, maxLag: number): Float64Array {
  const count = onset.length
  const acf = new Float64Array(maxLag + 1)
  if (count < 2) return acf

  let mean = 0
  for (let i = 0; i < count; i++) mean += onset[i]
  mean /= count

  const centered = new Float64Array(count)
  for (let i = 0; i < count; i++) centered[i] = onset[i] - mean

  for (let lag = 1; lag <= maxLag && lag < count; lag++) {
    const overlap = count - lag
    let numerator = 0
    let energyA = 0
    let energyB = 0
    for (let i = 0; i < overlap; i++) {
      const a = centered[i]
      const b = centered[i + lag]
      numerator += a * b
      energyA += a * a
      energyB += b * b
    }
    const denominator = Math.sqrt(energyA * energyB)
    acf[lag] = denominator > 1e-12 ? numerator / denominator : 0
  }
  return acf
}

/** Скользящее среднее по лагам — пики становятся шире и устойчивее. */
function smoothAcf(acf: Float64Array, radius: number): Float64Array {
  const smoothed = new Float64Array(acf.length)
  for (let lag = 1; lag < acf.length; lag++) {
    const lo = Math.max(1, lag - radius)
    const hi = Math.min(acf.length - 1, lag + radius)
    let sum = 0
    for (let i = lo; i <= hi; i++) sum += acf[i]
    smoothed[lag] = sum / (hi - lo + 1)
  }
  return smoothed
}

/** Значение автокорреляции на дробном лаге — линейная интерполяция. */
function acfAt(acf: Float64Array, lag: number): number {
  if (!Number.isFinite(lag)) return 0
  const clamped = clamp(lag, 1, acf.length - 1)
  const index = Math.floor(clamped)
  const frac = clamped - index
  const a = acf[index] ?? 0
  const b = acf[Math.min(acf.length - 1, index + 1)] ?? 0
  return a + (b - a) * frac
}

/** Параболическое уточнение пика до долей лага — иначе BPM «прыгает» на ±2. */
function refineLag(acf: Float64Array, lag: number): number {
  if (lag < 1 || lag >= acf.length - 1) return lag
  const left = acf[lag - 1] ?? 0
  const center = acf[lag] ?? 0
  const right = acf[lag + 1] ?? 0
  const denominator = left - 2 * center + right
  if (!(denominator < 0)) return lag
  const shift = (0.5 * (left - right)) / denominator
  return lag + clamp(shift, -0.5, 0.5)
}

/** Лаг (дробный) самого сильного пика автокорреляции в диапазоне. */
function strongestLag(acf: Float64Array, minLag: number, maxLag: number): number {
  const lo = Math.max(1, Math.floor(minLag))
  const hi = Math.min(acf.length - 1, Math.ceil(maxLag))
  if (hi < lo) return -1
  let bestLag = lo
  let best = -Infinity
  for (let lag = lo; lag <= hi; lag++) {
    const value = acf[lag] ?? 0
    if (value > best) {
      best = value
      bestLag = lag
    }
  }
  return refineLag(acf, bestLag)
}

/**
 * Октавная поправка по гармоникам. Сильный пик автокорреляции может стоять не
 * на периоде доли, а на 2×/3×/4× периоде (медленный «фоновый» ритм) или на
 * его доле (дробный пульс). Октаву/гармонику меняем только если пик на
 * настоящем периоде не слабее найденного — иначе трек действительно 60…70 BPM
 * или 180…200 BPM.
 */
function correctOctave(acf: Float64Array, lag: number): number {
  if (lag <= 0) return lag
  const peak = acfAt(acf, lag)
  if (!(peak > 0)) return lag
  const bpm = (60 * FRAME_RATE) / lag
  const threshold = OCTAVE_HARMONIC_RATIO * peak

  if (bpm < PREFERRED_MIN_BPM) {
    // Найден слишком длинный период: ищем настоящую долю среди lag/2, lag/3, lag/4.
    let bestLag = lag
    let bestValue = threshold
    for (let divisor = 2; divisor <= MAX_HARMONIC; divisor++) {
      const candidateLag = lag / divisor
      if (candidateLag < 1) break
      const candidateBpm = bpm * divisor
      if (candidateBpm > MAX_BPM) continue
      const value = acfAt(acf, candidateLag)
      if (value >= bestValue) {
        bestValue = value
        bestLag = refineLag(acf, Math.round(candidateLag))
      }
    }
    return bestLag
  }

  if (bpm > PREFERRED_MAX_BPM) {
    // Найден слишком короткий период: проверяем «двойной» период и его гармоники.
    let bestLag = lag
    let bestValue = threshold
    for (let multiple = 2; multiple <= MAX_HARMONIC; multiple++) {
      const candidateLag = lag * multiple
      if (candidateLag > acf.length - 1) break
      const candidateBpm = bpm / multiple
      if (candidateBpm < MIN_BPM) continue
      const value = acfAt(acf, candidateLag)
      if (value >= bestValue) {
        bestValue = value
        bestLag = refineLag(acf, Math.round(candidateLag))
      }
    }
    return bestLag
  }

  return lag
}

/** Медиана сглаженной автокорреляции по рабочему диапазону лагов. */
function medianAcf(acf: Float64Array, minLag: number, maxLag: number): number {
  const lo = Math.max(1, Math.floor(minLag))
  const hi = Math.min(acf.length - 1, Math.ceil(maxLag))
  if (hi < lo) return 0
  const values = acf.slice(lo, hi + 1)
  values.sort()
  const middle = values.length >> 1
  return values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle]
}

/** Уверенность: высота пика и его отрыв от медианы автокорреляции. */
function confidenceOf(peak: number, median: number): number {
  if (!(peak > 0)) return 0
  const contrast = clamp01((peak - median) / peak)
  return clamp01(peak * contrast)
}

/**
 * Фаза удара: гистограмма onset-кадров по фазе внутри доли. Берём первые
 * секунды трека — при небольшой ошибке темпа фаза не успевает «уплыть».
 */
function estimateOffset(onset: Float64Array, beat: number): number {
  if (!(beat > 0)) return 0
  const frames = Math.min(onset.length, Math.ceil(OFFSET_WINDOW_SECONDS * FRAME_RATE))
  if (frames < 1) return 0

  const histogram = new Float64Array(OFFSET_BINS)
  for (let frame = 0; frame < frames; frame++) {
    const weight = onset[frame]
    if (weight <= 0) continue
    // Время центра кадра: клик попадает в кадр раньше, чем его центр, поэтому
    // центр окна — менее смещённая оценка времени удара.
    const time = (frame * HOP_SIZE + FRAME_SIZE / 2) / ANALYSIS_RATE
    const phase = (time % beat) / beat
    const bin = Math.min(OFFSET_BINS - 1, Math.floor(phase * OFFSET_BINS))
    histogram[bin] += weight
  }

  // Круговое сглаживание ±2 бина: точнее максимум при размазанных кликах.
  const smoothed = new Float64Array(OFFSET_BINS)
  const radius = 2
  for (let bin = 0; bin < OFFSET_BINS; bin++) {
    let sum = 0
    for (let k = -radius; k <= radius; k++) {
      sum += histogram[(bin + k + OFFSET_BINS) % OFFSET_BINS]
    }
    smoothed[bin] = sum
  }

  let bestBin = 0
  let best = -Infinity
  for (let bin = 0; bin < OFFSET_BINS; bin++) {
    if (smoothed[bin] > best) {
      best = smoothed[bin]
      bestBin = bin
    }
  }

  const offset = ((bestBin + 0.5) / OFFSET_BINS) * beat
  return offset >= beat ? 0 : offset
}

/**
 * Чистая функция: моно-сэмплы → бит-сетка. Никаких DOM API.
 *
 * @param samples моно-сэмплы (могут быть любой частоты дискретизации)
 * @param sampleRate частота дискретизации сэмплов, Гц
 * @returns сетка или null, если трек короче 8 с, тихий или неритмичный
 */
export function detectTempo(samples: Float32Array, sampleRate: number): BeatGrid | null {
  const pcm = prepareSamples(samples, sampleRate)
  if (!pcm) return null

  const onset = computeOnsetEnvelope(pcm)
  if (!onset) return null

  // Лаги: 60…200 BPM. Гармоники считаем до 4× максимального периода.
  const framesPerMinute = 60 * FRAME_RATE
  const minLag = framesPerMinute / MAX_BPM
  const maxLag = framesPerMinute / MIN_BPM
  const acfLimit = Math.min(onset.length - 2, Math.ceil(maxLag * MAX_HARMONIC) + 2)
  if (acfLimit < Math.ceil(maxLag) + 1) return null

  const rawAcf = normalizedAutocorrelation(onset, acfLimit)
  const acf = smoothAcf(rawAcf, ACF_SMOOTH_RADIUS)

  const rawLag = strongestLag(acf, minLag, maxLag)
  if (!(rawLag > 0)) return null
  const lag = correctOctave(acf, rawLag)
  if (!(lag > 0)) return null

  let bpm = framesPerMinute / lag
  if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) return null
  // Два знака достаточно: DJ-сетке точнее не нужно, а тесты стабильнее.
  bpm = Math.round(bpm * 100) / 100
  const beat = 60 / bpm

  const peak = acfAt(acf, lag)
  const confidence = confidenceOf(peak, medianAcf(acf, minLag, maxLag))
  if (!(confidence >= MIN_CONFIDENCE)) return null

  const offset = estimateOffset(onset, beat)
  return { bpm, beat, offset, confidence }
}

/**
 * AudioBuffer → бит-сетка: даунмикс в моно, ресемпл в 11025 Гц, detectTempo.
 * Никогда не бросает — на любом мусоре в буфере возвращает null.
 */
export function analyzeBuffer(buffer: AudioBuffer): BeatGrid | null {
  try {
    if (!buffer || typeof buffer.getChannelData !== 'function') return null
    const sampleRate = buffer.sampleRate
    const channels = buffer.numberOfChannels
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null
    if (!Number.isFinite(channels) || channels < 1) return null
    if (buffer.length < sampleRate * MIN_ANALYSIS_SECONDS) return null

    const limit = Math.min(buffer.length, Math.floor(sampleRate * MAX_ANALYSIS_SECONDS))
    const mono = new Float32Array(limit)
    const scale = 1 / channels
    for (let channel = 0; channel < channels; channel++) {
      const data = buffer.getChannelData(channel)
      if (!data || data.length < limit) return null
      for (let i = 0; i < limit; i++) mono[i] += data[i] * scale
    }

    const pcm = resampleToAnalysisRate(mono, sampleRate)
    if (pcm.length < ANALYSIS_RATE * MIN_ANALYSIS_SECONDS) return null
    return detectTempo(pcm, ANALYSIS_RATE)
  } catch {
    return null
  }
}
