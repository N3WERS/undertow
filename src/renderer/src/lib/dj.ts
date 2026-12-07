/**
 * DJ-режим (идея 12): чистая математика стыка, без DOM и Web Audio.
 *
 * Здесь живёт только то, что можно проверить юнит-тестами:
 *  - пресеты силы подгонки (насколько можно ускорить/замедлить входящий трек);
 *  - коэффициент темпа `syncRate` (подгонка входящего под текущий);
 *  - фаза текущего трека по бит-сетке `beatBoundary`;
 *  - длина DJ-стыка `djCrossfadeSec`;
 *  - кривая возврата темпа к 1.0 `rateRamp`.
 *
 * Сам движок (audio/engine.ts) применяет эти числа к `playbackRate` элементов
 * и к low-shelf фильтрам баса. Модуль детерминирован: те же входы всегда дают
 * те же выходы, никаких обращений к времени и случайным числам.
 */
import type { BeatGrid } from './bpm'

/** Сила подгонки: от «чуть подтолкнуть» до «жёстко свести». */
export type DjIntensity = 'light' | 'medium' | 'hard'

/** Параметры DJ-стыка для одной силы подгонки. */
export interface DjPreset {
  /** максимальное отклонение темпа входящего от 1.0 (0.04 = ±4 %) */
  maxRateDelta: number
  /** целевая длина стыка, секунд */
  crossfadeSec: number
  /** на сколько дБ режется бас у проигрывающего трека, отрицательное */
  bassDb: number
  /** за сколько секунд после стыка темп входящего возвращается к 1.0 */
  rateRestoreSec: number
}

/** Пресеты стабильны: их значения проверяют тесты и читает UI. */
export const DJ_PRESETS: Record<DjIntensity, DjPreset> = {
  light: { maxRateDelta: 0.04, crossfadeSec: 6, bassDb: -9, rateRestoreSec: 6 },
  medium: { maxRateDelta: 0.06, crossfadeSec: 10, bassDb: -12, rateRestoreSec: 7 },
  hard: { maxRateDelta: 0.08, crossfadeSec: 14, bassDb: -15, rateRestoreSec: 8 }
}

/** Минимальная длительность DJ-стыка: короче — это уже не сведение. */
const MIN_CROSSFADE_SEC = 2
/** Шагов в кривой возврата темпа по умолчанию. */
const DEFAULT_RAMP_STEPS = 8
/** Ограничения Web Audio на playbackRate: значения вне диапазона браузер не любит. */
const MIN_RATE = 0.5
const MAX_RATE = 2

/** Границы по умолчанию, если сетка пришла битой. */
const FALLBACK_BEAT_SEC = 0.5
const FALLBACK_OFFSET_SEC = 0.25

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * Нормализует значение из настроек/локального хранилища. Строка сравнивается
 * без учёта регистра и пробелов; всё остальное (null, число, объект, опечатка)
 * превращается в 'medium' — DJ-режим не должен падать из-за мусора в настройках.
 */
export function normalizeDjIntensity(value: unknown): DjIntensity {
  if (typeof value !== 'string') return 'medium'
  const key = value.trim().toLowerCase()
  if (key === 'light' || key === 'medium' || key === 'hard') return key
  return 'medium'
}

/**
 * Темп входящего под текущий: отношение BPM, зажатое в 1 ± maxRateDelta.
 * 120 против 100 при light даёт 1.04 (медленнее ускорить нельзя),
 * 100 против 120 — 0.96. Невалидные BPM не трогают темп (1.0).
 */
export function syncRate(currentBpm: number, incomingBpm: number, intensity: DjIntensity): number {
  const preset = DJ_PRESETS[normalizeDjIntensity(intensity)]
  if (!Number.isFinite(currentBpm) || !Number.isFinite(incomingBpm)) return 1
  if (currentBpm <= 0 || incomingBpm <= 0) return 1
  const ratio = currentBpm / incomingBpm
  const rate = clamp(ratio, 1 - preset.maxRateDelta, 1 + preset.maxRateDelta)
  return clamp(rate, MIN_RATE, MAX_RATE)
}

/**
 * Положение времени внутри бит-сетки.
 *
 * `phase` — сколько секунд прошло от последнего удара (0 ≤ phase < beat);
 * `nextBeatIn` — сколько секунд до ближайшего удара (0 ≤ nextBeatIn < beat;
 * ровно на ударе это 0 — стартовать можно прямо сейчас);
 * `beatIndex` — номер доли от начала файла (для времени до offset — 0).
 */
export function beatBoundary(
  grid: BeatGrid,
  time: number
): { phase: number; nextBeatIn: number; beatIndex: number } {
  const rawBeat = Number(grid?.beat)
  const rawBpm = Number(grid?.bpm)
  const beat =
    Number.isFinite(rawBeat) && rawBeat > 0
      ? rawBeat
      : Number.isFinite(rawBpm) && rawBpm > 0
        ? 60 / rawBpm
        : FALLBACK_BEAT_SEC
  const offset = Number.isFinite(grid?.offset) ? Math.max(0, grid.offset) : FALLBACK_OFFSET_SEC
  const at = Number.isFinite(time) ? Math.max(0, time) : 0

  const position = at - offset
  const rawIndex = Math.floor(position / beat)
  // phase всегда в [0, beat), даже при отрицательной позиции (до первого удара)
  let phase = position - rawIndex * beat
  if (!(phase >= 0)) phase = 0
  if (phase >= beat) phase = 0
  const nextBeatIn = phase > 0 ? beat - phase : 0
  return { phase, nextBeatIn, beatIndex: rawIndex < 0 ? 0 : rawIndex }
}

/**
 * Длительность DJ-стыка: не длиннее остатка трека и не длиннее пресета,
 * но не меньше двух секунд — иначе сведение не успевает «сесть» в долю.
 */
export function djCrossfadeSec(intensity: DjIntensity, remain: number): number {
  const preset = DJ_PRESETS[normalizeDjIntensity(intensity)]
  const left = Number.isFinite(remain) ? remain : preset.crossfadeSec
  return Math.max(MIN_CROSSFADE_SEC, Math.min(left, preset.crossfadeSec))
}

/**
 * Кривая возврата темпа: `steps` значений от `from` к ровно 1.0.
 * Последний элемент — всегда 1 (тембр/высота возвращаются к нормальным),
 * движение монотонное: вверх, если темп был ниже, и вниз — если выше.
 */
export function rateRamp(from: number, steps = DEFAULT_RAMP_STEPS): number[] {
  const start = Number.isFinite(from) ? clamp(from, MIN_RATE, MAX_RATE) : 1
  const count = Number.isFinite(steps) ? Math.max(2, Math.floor(steps)) : DEFAULT_RAMP_STEPS
  const ramp: number[] = []
  for (let i = 0; i < count; i++) {
    const progress = i / (count - 1)
    ramp.push(start + (1 - start) * progress)
  }
  // гарантируем точную единицу в конце: накопленная погрешность не должна
  // оставлять трек с темпом 0.9999999999999999
  ramp[count - 1] = 1
  return ramp
}
