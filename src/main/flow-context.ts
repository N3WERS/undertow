import type { FlowTier } from '../shared/types'

export type FlowMode = 'auto' | 'calm' | 'energetic' | 'discovery' | 'familiar'

export interface FlowModePreset {
  /** как назвать режим в UI */
  label: string
  novelty?: number
  /** множители целевых весов tier'ов */
  tierScale?: Partial<Record<FlowTier, number>>
  maxDurationSec?: number
  minDurationSec?: number
  /** множитель частоты «своих» треков из библиотеки */
  shelfScale?: number
  trackShare?: number
}

/** F2-4: режимы потока — пресеты поверх новизны, без отдельных алгоритмов. */
export const FLOW_MODES: Record<FlowMode, FlowModePreset> = {
  auto: { label: 'Авто' },
  calm: {
    label: 'Спокойное',
    novelty: 25,
    tierScale: { hit: 0.8, recent: 1.1, deep: 1.2 },
    maxDurationSec: 420,
    shelfScale: 1.3
  },
  energetic: {
    label: 'Энергичное',
    novelty: 45,
    tierScale: { hit: 1.4, recent: 1.2, deep: 0.6 },
    maxDurationSec: 300,
    shelfScale: 0.6
  },
  discovery: { label: 'Открытия', novelty: 80, tierScale: { hit: 0.7, recent: 1.2, deep: 1.5 } },
  familiar: {
    label: 'Знакомое',
    novelty: 15,
    tierScale: { hit: 1.5, recent: 1.1, deep: 0.7 },
    shelfScale: 1.6
  }
}

export function normalizeMode(value: unknown): FlowMode {
  return typeof value === 'string' && value in FLOW_MODES ? (value as FlowMode) : 'auto'
}

/** Применяет множители режима к весам tier'ов и снова нормирует сумму. */
export function applyModeWeights(
  weights: Record<FlowTier, number>,
  mode: FlowMode
): Record<FlowTier, number> {
  const scale = FLOW_MODES[mode].tierScale
  if (!scale) return weights
  const hit = weights.hit * (scale.hit ?? 1)
  const recent = weights.recent * (scale.recent ?? 1)
  const deep = weights.deep * (scale.deep ?? 1)
  const sum = hit + recent + deep
  if (sum <= 0) return weights
  return { hit: hit / sum, recent: recent / sum, deep: deep / sum }
}

/**
 * F1-4: контекст потока — время суток и длина сессии.
 *
 * Без сети и без ML: только сигналы, которые уже есть локально. Утром и ночью
 * тянет к новому (меньше знакомого шума), вечером — к знакомым хитам; после
 * сотни треков длинная сессия сама уходит в глубину, а не крутит одно и то же.
 */
export type DayPart = 'night' | 'morning' | 'day' | 'evening'

export function dayPart(hour: number): DayPart {
  const h = ((Math.round(hour) % 24) + 24) % 24
  if (h < 6) return 'night'
  if (h < 11) return 'morning'
  if (h < 17) return 'day'
  if (h < 22) return 'evening'
  return 'night'
}

/** Поправка новизны под время суток: вечером знакомое, ночью и утром новое. */
export function contextNovelty(base: number, hour: number): number {
  const part = dayPart(hour)
  const delta = part === 'morning' ? 4 : part === 'day' ? 0 : part === 'evening' ? -6 : 8
  return Math.max(0, Math.min(100, Math.round(base + delta)))
}

/**
 * Длинная сессия устаёт от хитов: после 120 треков доля глубины растёт
 * плавно, но не больше +0.12 (чтобы поток не превратился в сплошную глухоту).
 */
export function longSessionWeights(
  weights: Record<FlowTier, number>,
  drawn: number
): Record<FlowTier, number> {
  if (drawn < 120) return weights
  const shift = Math.min(0.12, (drawn - 120) * 0.0005)
  const deep = Math.min(0.6, weights.deep + shift)
  const hit = Math.max(0.1, weights.hit - shift)
  return { hit, deep, recent: Math.max(0, 1 - hit - deep) }
}
