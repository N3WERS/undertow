import { useEffect, useRef } from 'react'
import type { JSX } from 'react'
import '../styles/spectrum.css'

export interface SpectrumProps {
  /** нарисовать кадр частот; false — нет данных (пауза/движок не готов) */
  getSpectrum: (out: Uint8Array) => boolean
  /** число столбиков, по умолчанию 48 */
  bars?: number
  /** высота в CSS px, по умолчанию 64 */
  height?: number
  className?: string
  /** пауза рендера извне (например, окно скрыто) */
  paused?: boolean
  /**
   * Зеркальное отражение под столбиками (по умолчанию есть). Для волны у
   * нижней кромки плеера его выключаем: иначе столбики стоят на 6–7 px выше
   * низа холста — ровно там, где резервируется отражение.
   */
  mirror?: boolean
}

/**
 * Длина буфера для getSpectrum. В движке анализатор собран с `fftSize = 512`,
 * значит `frequencyBinCount = 256` — ровно столько бинов и отдаёт колбэк.
 */
const BIN_COUNT = 256
/** Верхняя значимая частота: bin 150 ≈ 14 кГц при 48 кГц (дальше только «воздух»). */
const TOP_BIN = 150
/**
 * На низах чистый логарифм не работает: бинов на 0…750 Гц всего восемь, и
 * несколько первых столбиков читали бы один и тот же бин одинаковой высотой.
 * Поэтому низкая зона идёт по бину на столбик, а выше — логарифм.
 */
const LOW_ZONE_BARS = 8
const LOW_ZONE_SHARE = 0.17
/** Кривая громкости: анализатор отдаёт 0…255 в дБ-шкале, прижимаем к 0…1. */
const SHAPE = 1.9
/** Наклон в пользу верхов: у музыки там на 20–30 дБ меньше энергии. */
const BASE_TILT = 0.85
const TILT_GAIN = 1.7
/** Экспоненциальное сглаживание: вверх быстро, вниз мягко. */
const ATTACK_TAU = 0.045
const RELEASE_TAU = 0.16
/** Скорость падения «шапок» (в единицах уровня за секунду). */
const PEAK_FALL = 0.35
/** Без данных шапки гаснут проворнее, чтобы не висели после паузы. */
const PEAK_FALL_IDLE = 0.9
/** Доля высоты под зеркальное отражение и зазор до него. */
const REFLECT_FRACTION = 0.2
const REFLECT_ALPHA = 0.2
const BASELINE_GAP = 2
const MIN_BAR_HEIGHT = 2
/** prefer-reduced-motion: лимит ~10 кадров в секунду. */
const REDUCED_FRAME_MS = 100
/** Выше 2x DPR пикселей вчетверо больше, а разницы не видно. */
const MAX_DPR = 2
const LEVEL_EPS = 1e-4
const MIN_BARS = 4
const MAX_BARS = 240

type Color = readonly [number, number, number]

const TEAL: Color = [55, 214, 207]
const BLUE: Color = [111, 140, 255]
const VIOLET: Color = [141, 124, 246]

function mixColor(a: Color, b: Color, t: number): Color {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ]
}

/** Тил → синий → фиолет: спокойный градиент приложения, без «дискотеки». */
function paletteAt(u: number): Color {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u
  return t < 0.55 ? mixColor(TEAL, BLUE, t / 0.55) : mixColor(BLUE, VIOLET, (t - 0.55) / 0.45)
}

function rgba(c: Color, a: number): string {
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`
}

/** Шапка пика — тот же цвет, но подсвеченный к белому. */
function capColor(u: number): string {
  const c = paletteAt(u)
  return rgba(mixColor(c, [255, 255, 255], 0.42), 0.72)
}

function clampBars(n: number): number {
  if (!Number.isFinite(n)) return 48
  return Math.min(MAX_BARS, Math.max(MIN_BARS, Math.round(n)))
}

/** Буферы столбиков переживают смену пропсов: старые уровни копируем в новую длину. */
function rebuffer(prev: Float32Array | null, count: number): Float32Array {
  const next = new Float32Array(count)
  if (prev) next.set(prev.subarray(0, Math.min(prev.length, count)))
  return next
}

/**
 * Раскладка бинов по столбикам: нижняя зона — по одному бину (там логарифм
 * схлопывается), выше — логарифмическая шкала, чтобы верхи не сбивались в
 * один узкий столбик. Диапазон одинаков при любом числе столбиков.
 */
function buildRanges(count: number): { starts: Int32Array; ends: Int32Array } {
  const starts = new Int32Array(count)
  const ends = new Int32Array(count)
  const maxBin = Math.max(2, Math.min(TOP_BIN, BIN_COUNT - 1))
  const lowBars = Math.max(
    1,
    Math.min(Math.round(count * LOW_ZONE_SHARE), LOW_ZONE_BARS, count - 1, Math.floor(maxBin * 0.3))
  )
  // bin 0 — саб 0…94 Гц, он же первый столбик
  for (let i = 0; i < lowBars; i++) {
    starts[i] = i
    ends[i] = i + 1
  }
  const rest = count - lowBars
  const ratio = Math.pow(maxBin / lowBars, 1 / rest)
  for (let i = 0; i < rest; i++) {
    const idx = lowBars + i
    const s = Math.floor(lowBars * Math.pow(ratio, i))
    const e = Math.floor(lowBars * Math.pow(ratio, i + 1))
    starts[idx] = Math.min(maxBin - 1, Math.max(lowBars, s))
    ends[idx] = Math.max(starts[idx] + 1, Math.min(maxBin, e))
  }
  return { starts, ends }
}

function buildTilt(count: number): Float32Array {
  const tilt = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const u = count > 1 ? i / (count - 1) : 0.5
    tilt[i] = BASE_TILT + TILT_GAIN * Math.pow(u, 1.55)
  }
  return tilt
}

interface Layout {
  cssW: number
  cssH: number
  count: number
  slot: number
  barW: number
  radius: number
  capH: number
  minBarH: number
  mainH: number
  baselineY: number
  reflectGap: number
  reflectH: number
  barGrad: CanvasGradient
  lineGrad: CanvasGradient
  refGrads: CanvasGradient[]
  caps: string[]
  starts: Int32Array
  ends: Int32Array
  tilt: Float32Array
}

/** Геометрия и градиенты считаются только при resize — в кадре никаких аллокаций. */
function buildLayout(
  ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
  count: number,
  mirror: boolean
): Layout {
  const reflectH = mirror ? Math.max(6, Math.round(cssH * REFLECT_FRACTION)) : 0
  const reflectGap = mirror ? (cssH >= 28 ? BASELINE_GAP : 1) : 0
  // без отражения базовая линия — самый низ холста: столбики касаются края
  const baselineY = mirror ? Math.max(3, cssH - reflectH - reflectGap) : cssH
  const mainH = Math.max(1, baselineY - 1)
  const slot = cssW / count
  const barW = Math.max(0.75, Math.min(slot * 0.55, slot - 0.5))
  const radius = Math.min(barW / 2, 2.5)
  const capH = Math.min(2.5, Math.max(1.5, mainH * 0.04))
  const minBarH = Math.min(MIN_BAR_HEIGHT, mainH)

  const barGrad = ctx.createLinearGradient(0, 0, cssW, 0)
  barGrad.addColorStop(0, '#37d6cf')
  barGrad.addColorStop(0.55, '#6f8cff')
  barGrad.addColorStop(1, '#8d7cf6')

  const lineGrad = ctx.createLinearGradient(0, 0, cssW, 0)
  lineGrad.addColorStop(0, 'rgba(55, 214, 207, 0)')
  lineGrad.addColorStop(0.16, 'rgba(55, 214, 207, 0.22)')
  lineGrad.addColorStop(0.84, 'rgba(141, 124, 246, 0.22)')
  lineGrad.addColorStop(1, 'rgba(141, 124, 246, 0)')

  const refGrads: CanvasGradient[] = []
  const caps: string[] = []
  const reflY = baselineY + reflectGap
  for (let i = 0; i < count; i++) {
    const u = count > 1 ? i / (count - 1) : 0.5
    const c = paletteAt(u)
    const g = ctx.createLinearGradient(0, reflY, 0, reflY + reflectH)
    g.addColorStop(0, rgba(c, REFLECT_ALPHA))
    g.addColorStop(0.45, rgba(c, REFLECT_ALPHA * 0.45))
    g.addColorStop(1, rgba(c, 0))
    refGrads.push(g)
    caps.push(capColor(u))
  }

  const { starts, ends } = buildRanges(count)
  return {
    cssW,
    cssH,
    count,
    slot,
    barW,
    radius,
    capH,
    minBarH,
    mainH,
    baselineY,
    reflectGap,
    reflectH,
    barGrad,
    lineGrad,
    refGrads,
    caps,
    starts,
    ends,
    tilt: buildTilt(count)
  }
}

function fillBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2))
  ctx.fill()
}

/** Один столбик: взять максимум в его полосе бинов. Максимум «читается» живее среднего. */
function barTarget(out: Uint8Array, s: number, e: number, tilt: number): number {
  const lim = Math.min(e, out.length)
  let m = 0
  for (let b = s; b < lim; b++) {
    const v = out[b]
    if (v > m) m = v
  }
  const v = Math.pow(m / 255, SHAPE) * tilt
  return v > 1 ? 1 : v
}

/**
 * Сглаживание уровня и «шапок». Шаг зависит от dt, поэтому и 60, и 10 кадров в
 * секунду (reduced motion) выглядят одинаково плавно, без зависимости от FPS.
 */
function updateLevels(
  out: Uint8Array,
  hasData: boolean,
  dt: number,
  layout: Layout,
  levels: Float32Array,
  peaks: Float32Array
): void {
  const fall = hasData ? PEAK_FALL : PEAK_FALL_IDLE
  for (let i = 0; i < layout.count; i++) {
    const target = hasData ? barTarget(out, layout.starts[i], layout.ends[i], layout.tilt[i]) : 0
    const k = 1 - Math.exp(-dt / (target > levels[i] ? ATTACK_TAU : RELEASE_TAU))
    let next = levels[i] + (target - levels[i]) * k
    if (next < LEVEL_EPS) next = 0
    levels[i] = next
    if (next >= peaks[i]) {
      peaks[i] = next
    } else {
      const p = peaks[i] - fall * dt
      peaks[i] = p > next ? p : next
    }
  }
}

/** Кадр: отражение → столбики → шапки пиков → линия горизонта. */
function paint(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  levels: Float32Array,
  peaks: Float32Array
): void {
  ctx.clearRect(0, 0, layout.cssW, layout.cssH)
  const base = layout.baselineY
  const reflTop = base + layout.reflectGap

  // 1. отражение: тихое и затухающее вниз, чтобы не спорить со столбиками
  for (let i = 0; layout.reflectH > 0 && i < layout.count; i++) {
    const reflH = Math.min(levels[i] * layout.mainH * 0.45, layout.reflectH)
    if (reflH < 0.7) continue
    ctx.fillStyle = layout.refGrads[i]
    fillBar(
      ctx,
      i * layout.slot + (layout.slot - layout.barW) / 2,
      reflTop,
      layout.barW,
      reflH,
      layout.radius
    )
  }

  // 2. столбики стоят на базовой линии и растут вверх от неё
  ctx.fillStyle = layout.barGrad
  for (let i = 0; i < layout.count; i++) {
    const h = Math.max(layout.minBarH, levels[i] * layout.mainH)
    fillBar(
      ctx,
      i * layout.slot + (layout.slot - layout.barW) / 2,
      base - h,
      layout.barW,
      h,
      layout.radius
    )
  }

  // 3. шапки: маленькие, отдельные от столбика, падают медленно
  for (let i = 0; i < layout.count; i++) {
    if (peaks[i] < 0.02) continue
    const y = Math.max(
      0.5,
      base - peaks[i] * layout.mainH - layout.capH - 1.5
    )
    ctx.fillStyle = layout.caps[i]
    fillBar(
      ctx,
      i * layout.slot + (layout.slot - layout.barW) / 2,
      y,
      layout.barW,
      layout.capH,
      layout.capH / 2
    )
  }

  // 4. тонкий горизонт под столбиками: держит композицию, когда звук тихий
  ctx.fillStyle = layout.lineGrad
  ctx.fillRect(0, base, layout.cssW, 1)
}

/**
 * Живой визуализатор спектра (идея 1).
 *
 * Кадры считаются в rAF и рисуются в canvas: React не перерисовывается ни на
 * одном кадре — уровни, буферы и геометрия живут в refs. `getSpectrum` кладётся
 * в ref, поэтому новый колбэк из родителя не перезапускает цикл.
 *
 * Когда колбэк вернул false (пауза, движок не готов), столбики не сбрасываются
 * рывком, а плавно гаснут по экспоненте до нуля и дальше rAF только опрашивает
 * данные, не рисуя. На скрытом окне (`document.hidden`) и при `paused` цикл
 * полностью останавливается, а при `prefers-reduced-motion: reduce` рисуем
 * ~10 кадров в секунду.
 */
export default function Spectrum({
  getSpectrum,
  bars = 48,
  height = 64,
  className,
  paused = false,
  mirror = true
}: SpectrumProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const getSpectrumRef = useRef(getSpectrum)
  const reducedRef = useRef(false)
  const levelsRef = useRef<Float32Array | null>(null)
  const peaksRef = useRef<Float32Array | null>(null)

  // Колбэк — в ref: смена функции в пропсах не должна рвать rAF-цикл.
  useEffect(() => {
    getSpectrumRef.current = getSpectrum
  }, [getSpectrum])

  // Системное «меньше движения»: не выключаем визуализатор, но роняем FPS.
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return
    const mq = matchMedia('(prefers-reduced-motion: reduce)')
    reducedRef.current = mq.matches
    const onChange = (): void => {
      reducedRef.current = mq.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    if (!host || !canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const count = clampBars(bars)
    const levels = rebuffer(levelsRef.current, count)
    const peaks = rebuffer(peaksRef.current, count)
    levelsRef.current = levels
    peaksRef.current = peaks
    const out = new Uint8Array(BIN_COUNT)

    let layout: Layout | null = null
    let raf = 0
    let last = 0
    let lastDrawn = 0
    // кадр уже пустой (звука нет): не перерисовываем, только опрашиваем данные
    let settled = false

    const readSpectrum = (): boolean => {
      // требование API: не трогаем движок, если холст не в документе
      if (!canvas.isConnected) return false
      try {
        return getSpectrumRef.current(out) === true
      } catch {
        return false
      }
    }

    const isSilent = (): boolean => {
      for (let i = 0; i < count; i++) {
        if (levels[i] > LEVEL_EPS || peaks[i] > LEVEL_EPS) return false
      }
      return true
    }

    const resize = (): void => {
      const rect = host.getBoundingClientRect()
      const cssW = Math.max(1, Math.round(rect.width))
      const cssH = Math.max(1, Math.round(rect.height || height))
      const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1)
      const pxW = Math.max(1, Math.round(cssW * dpr))
      const pxH = Math.max(1, Math.round(cssH * dpr))
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW
        canvas.height = pxH
      }
      // дальше рисуем в CSS-пикселях, DPR остаётся только в трансформе
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      layout = buildLayout(ctx, cssW, cssH, count, mirror)
      paint(ctx, layout, levels, peaks)
      settled = isSilent()
    }

    const tick = (now: number): void => {
      raf = requestAnimationFrame(tick)
      const l = layout
      if (!l || !canvas.isConnected) return

      // reduced motion: пропускаем кадры, но сглаживание остаётся dt-зависимым
      if (reducedRef.current && now - lastDrawn < REDUCED_FRAME_MS - 2) return

      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60
      last = now
      lastDrawn = now

      const hasData = readSpectrum()
      if (hasData) settled = false
      updateLevels(out, hasData, dt, l, levels, peaks)

      if (!hasData && settled) return
      paint(ctx, l, levels, peaks)
      if (!hasData && isSilent()) settled = true
    }

    const start = (): void => {
      if (raf || document.hidden || paused) return
      last = 0
      lastDrawn = 0
      raf = requestAnimationFrame(tick)
    }

    const stop = (): void => {
      if (!raf) return
      cancelAnimationFrame(raf)
      raf = 0
    }

    const onVisibility = (): void => {
      if (document.hidden) stop()
      else start()
    }

    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
    ro?.observe(host)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('resize', resize)
    resize()
    start()

    return () => {
      stop()
      ro?.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('resize', resize)
    }
  }, [bars, height, paused, mirror])

  return (
    <div
      ref={hostRef}
      className={className ? `spectrum ${className}` : 'spectrum'}
      style={{ height: `${height}px` }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="spectrum-canvas" />
    </div>
  )
}
