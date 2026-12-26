/** Чистая обработка спектра для режимов «Театра» (пункт 7). */
export type ImmersionMode = 'depth' | 'aurora' | 'vinyl' | 'cinema' | 'minimal'

export const IMMERSION_MODES: { id: ImmersionMode; label: string; hint: string }[] = [
  { id: 'depth', label: 'Глубина', hint: 'подводные лучи, слои и частицы' },
  { id: 'aurora', label: 'Полярное сияние', hint: 'плавные цветные волны света' },
  { id: 'vinyl', label: 'Винил', hint: 'вращающаяся пластинка с обложкой' },
  { id: 'cinema', label: 'Кино', hint: 'размытая обложка и крупный текст' },
  { id: 'minimal', label: 'Минимализм', hint: 'название, исполнитель и лёгкое движение' }
]

const STORAGE_KEY = 'undertow.theaterImmersion'

export function normalizeImmersionMode(value: unknown): ImmersionMode {
  return IMMERSION_MODES.some((m) => m.id === value) ? (value as ImmersionMode) : 'depth'
}

export function loadImmersionMode(storage?: Pick<Storage, 'getItem'> | null): ImmersionMode {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    return normalizeImmersionMode(store?.getItem(STORAGE_KEY))
  } catch {
    return 'depth'
  }
}

export function saveImmersionMode(mode: ImmersionMode, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    store?.setItem(STORAGE_KEY, normalizeImmersionMode(mode))
  } catch {
    /* приватный режим */
  }
}

export interface SignalFrame {
  energy: number
  bass: number
  mid: number
  high: number
  transient: number
  dynamics: number
  present: boolean
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

/**
 * Сглаживание с учётом времени: быстрая атака, мягкое затухание.
 * Нулевой/пустой спектр плавно гасит все признаки; смена трека вызывает reset().
 */
export class SignalAnalyzer {
  private bass = 0
  private mid = 0
  private high = 0
  private energy = 0
  private transient = 0
  private slow = 0
  private prevEnergy = 0
  private last = 0

  reset(): void {
    this.bass = 0
    this.mid = 0
    this.high = 0
    this.energy = 0
    this.transient = 0
    this.slow = 0
    this.prevEnergy = 0
    this.last = 0
  }

  update(bins: Uint8Array | null | undefined, timeMs: number): SignalFrame {
    const dt = this.last > 0 ? Math.max(0, Math.min(0.2, (timeMs - this.last) / 1000)) : 1 / 60
    this.last = timeMs
    let present = false
    let bassRaw = 0
    let midRaw = 0
    let highRaw = 0
    if (bins && bins.length >= 16) {
      const n = Math.min(bins.length, 160)
      // При fftSize 512 шаг ~93.75 Гц; бас — первые три бина (~0–280 Гц).
      const bassEnd = 3
      const midEnd = Math.min(n, 54)
      let b = 0
      let m = 0
      let h = 0
      for (let i = 0; i < n; i++) {
        const v = clamp01((bins[i] ?? 0) / 255)
        if (v > 0.015) present = true
        if (i < bassEnd) b += v
        else if (i < midEnd) m += v
        else h += v
      }
      bassRaw = b / bassEnd
      midRaw = m / Math.max(1, midEnd - bassEnd)
      highRaw = h / Math.max(1, n - midEnd)
    }
    const alpha = (tau: number, attack: boolean) => {
      const a = 1 - Math.exp(-dt / Math.max(0.01, tau))
      return attack ? a : a * 0.7
    }
    const up = (prev: number, target: number, attackTau: number, releaseTau: number) => {
      const targetClamped = clamp01(target)
      const tau = targetClamped > prev ? attackTau : releaseTau
      return prev + (targetClamped - prev) * alpha(tau, targetClamped > prev)
    }
    if (!present) {
      bassRaw = 0
      midRaw = 0
      highRaw = 0
    }
    this.bass = up(this.bass, bassRaw, 0.035, 0.36)
    this.mid = up(this.mid, midRaw, 0.05, 0.28)
    this.high = up(this.high, highRaw, 0.06, 0.32)
    const rawEnergy = present ? clamp01(bassRaw * 0.5 + midRaw * 0.35 + highRaw * 0.15) : 0
    this.energy = up(this.energy, rawEnergy, 0.045, 0.3)
    const rise = Math.max(0, rawEnergy - this.prevEnergy)
    this.transient = Math.max(up(this.transient, Math.min(1, rise * 2.6 + Math.max(0, bassRaw - this.bass) * 0.8), 0.02, 0.16), 0)
    this.prevEnergy = rawEnergy
    this.slow = up(this.slow, this.energy, 0.4, 0.7)
    return {
      energy: clamp01(this.energy),
      bass: clamp01(this.bass),
      mid: clamp01(this.mid),
      high: clamp01(this.high),
      transient: clamp01(this.transient),
      dynamics: clamp01(Math.abs(this.energy - this.slow) * 1.8),
      present
    }
  }
}
