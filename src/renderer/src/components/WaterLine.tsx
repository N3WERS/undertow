import { useEffect, useRef } from 'react'
import type { JSX } from 'react'

export interface WaterLineProps {
  /** кадр частот из движка; false — нет данных (пауза, буферизация) */
  getSpectrum: (out: Uint8Array) => boolean
  /** высота полосы воды в CSS px (по умолчанию 74) */
  height?: number
  className?: string
  /**
   * Зеркальный режим для «отражения в стекле»: тот же контур воды, но без
   * пузырьков, блёсток и каустик — только тело и гребень, чтобы отражение
   * оставалось тихим и не спорило с настоящей водой.
   */
  reflection?: boolean
}

/** Длина буфера движка: `fftSize = 512` → 256 бинов. */
const BIN_COUNT = 256
/** Дальше ~14 кГц только «воздух», волне он не нужен. */
const TOP_BIN = 150
/** Опорных точек поверхности. */
const POINTS = 84
const LOW_ZONE = 14
const MAX_DPR = 2
const LEVEL_EPS = 1e-3
/** Вода спокойнее огня: подъём мягкий, спад долгий — как настоящая зыбь. */
const ATTACK_TAU = 0.13
const RELEASE_TAU = 0.42
/** prefer-reduced-motion: ~10 кадров в секунду. */
const REDUCED_FRAME_MS = 100
/** Пузырьки и блёстки на гребне. */
const MAX_BUBBLES = 44
const BUBBLE_RISE = 24
const BUBBLE_LIFE = 2.8
const SPARKLES = 26

type Color = readonly [number, number, number]

/** Палитра воды приложения: бирюза → синий → фиолет. */
const TEAL: Color = [64, 224, 216]
const BLUE: Color = [111, 140, 255]
const VIOLET: Color = [160, 132, 250]
const FOAM: Color = [226, 255, 253]

/** Биты: onset ловим по скачку низа, темп оцениваем по медиане интервалов. */
const BPM_MIN = 70
const BPM_MAX = 180
const BEAT_REFRACTORY = 0.24
const BEAT_PULSE_DECAY = 0.34
/** Планктон: сколько светящихся точек дрейфует в воде. */
const PLANKTON = 30

function rgba(c: Color, a: number): string {
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`
}

/** Раскладка бинов: низ — по бину, верх — логарифм, как у спектра. */
function buildRanges(count: number): { starts: Int32Array; ends: Int32Array } {
  const starts = new Int32Array(count)
  const ends = new Int32Array(count)
  const maxBin = Math.max(2, Math.min(TOP_BIN, BIN_COUNT - 1))
  const low = Math.max(1, Math.min(LOW_ZONE, count - 1))
  for (let i = 0; i < low; i++) {
    starts[i] = i
    ends[i] = i + 1
  }
  const rest = count - low
  const ratio = Math.pow(maxBin / low, 1 / rest)
  for (let i = 0; i < rest; i++) {
    const idx = low + i
    const s = Math.floor(low * Math.pow(ratio, i))
    const e = Math.floor(low * Math.pow(ratio, i + 1))
    starts[idx] = Math.min(maxBin - 1, Math.max(low, s))
    ends[idx] = Math.max(starts[idx] + 1, Math.min(maxBin, e))
  }
  return { starts, ends }
}

interface Bubble {
  x: number
  y: number
  r: number
  vy: number
  t: number
  life: number
}

/** Фиксированная блёстка на гребне: своя фаза мерцания и позиция. */
interface Sparkle {
  u: number
  phase: number
  size: number
  drift: number
}

/** Светящаяся точка планктона: медленно плывёт по течению и вспыхивает. */
interface Plankton {
  x: number
  y: number
  r: number
  speed: number
  wobble: number
  phase: number
  flash: number
}

/** Круг на воде от удара: расходится от гребня и гаснет. */
interface Ripple {
  u: number
  age: number
  life: number
  strength: number
}

type Gradients = [CanvasGradient, CanvasGradient, CanvasGradient]

interface Layout {
  cssW: number
  cssH: number
  baseline: number
  maxH: number
  step: number
  starts: Int32Array
  ends: Int32Array
  /** Тела трёх слоёв воды: дальний → ближний. */
  bodies: Gradients
  crest: CanvasGradient
}

function buildLayout(ctx: CanvasRenderingContext2D, cssW: number, cssH: number): Layout {
  const baseline = cssH
  const maxH = Math.max(10, Math.round(cssH * 0.78))

  /** Слой воды: мягкая заливка от гребня к дну, цвет и плотность разные. */
  const layer = (c: Color, topA: number, bottomA: number): CanvasGradient => {
    const g = ctx.createLinearGradient(0, baseline - maxH, 0, baseline)
    g.addColorStop(0, rgba(c, topA))
    g.addColorStop(0.38, rgba(c, (topA + bottomA) * 0.42))
    g.addColorStop(0.78, rgba(c, bottomA * 0.82))
    g.addColorStop(1, rgba(c, bottomA))
    return g
  }

  const bodies: Gradients = [
    layer(VIOLET, 0.008, 0.055),
    layer(BLUE, 0.015, 0.08),
    layer(TEAL, 0.022, 0.1)
  ]

  const crest = ctx.createLinearGradient(0, 0, cssW, 0)
  crest.addColorStop(0, rgba(TEAL, 0.06))
  crest.addColorStop(0.18, rgba(FOAM, 0.55))
  crest.addColorStop(0.5, rgba(TEAL, 0.66))
  crest.addColorStop(0.8, rgba(BLUE, 0.52))
  crest.addColorStop(1, rgba(VIOLET, 0.07))

  const { starts, ends } = buildRanges(POINTS)
  return { cssW, cssH, baseline, maxH, step: cssW / (POINTS - 1), starts, ends, bodies, crest }
}

/** Энергия точки из спектра: низ — крупная зыбь, верх — мелкая рябь. */
function readLevel(out: Uint8Array, layout: Layout, i: number): number {
  let sum = 0
  const end = layout.ends[i]
  for (let b = layout.starts[i]; b < end; b++) sum += out[b]
  const raw = sum / ((end - layout.starts[i]) * 255)
  const u = POINTS > 1 ? i / (POINTS - 1) : 0.5
  // верхи у музыки тише — поднимаем, иначе волна живёт только слева
  return Math.min(1, Math.pow(raw, 1.6) * (0.7 + 1.05 * u))
}

/** Сглаживание высот соседями: поверхность остаётся жидкой, без «пилы». */
function smooth(heights: Float32Array): void {
  const src = heights.slice()
  for (let i = 0; i < src.length; i++) {
    const a = src[Math.max(0, i - 1)]
    const b = src[i]
    const c = src[Math.min(src.length - 1, i + 1)]
    heights[i] = a * 0.25 + b * 0.5 + c * 0.25
  }
}

/** Гладкая кривая по точкам поверхности: квадратичные сегменты по серединам. */
function traceSurface(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  heights: Float32Array,
  xShift: number
): void {
  const { step, baseline, cssW } = layout
  ctx.moveTo(0, baseline - heights[0])
  for (let i = 1; i < POINTS; i++) {
    const x = i * step + xShift
    const y = baseline - heights[i]
    const px = (i - 1) * step + xShift
    const py = baseline - heights[i - 1]
    ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2)
  }
  ctx.lineTo(cssW + Math.abs(xShift) + 1, baseline - heights[POINTS - 1])
  ctx.lineTo(cssW + Math.abs(xShift) + 1, baseline + 1)
  ctx.lineTo(-Math.abs(xShift) - 1, baseline + 1)
  ctx.closePath()
}

/** Только линия гребня — без замыкания по дну. */
function traceCrest(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  heights: Float32Array,
  xShift: number
): void {
  const { step, baseline, cssW } = layout
  ctx.moveTo(0, baseline - heights[0])
  for (let i = 1; i < POINTS; i++) {
    const x = i * step + xShift
    const y = baseline - heights[i]
    const px = (i - 1) * step + xShift
    const py = baseline - heights[i - 1]
    ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2)
  }
  ctx.lineTo(cssW + Math.abs(xShift) + 1, baseline - heights[POINTS - 1])
}

/**
 * Поверхность воды на дне плеера.
 *
 * Три слоя с разной высотой, скоростью и цветом дают глубину: дальняя вода
 * отстаёт по фазе, ближняя бежит быстрее, по гребню скачут блёстки, внутри
 * пересекаются каустики, из глубины поднимаются пузырьки. Всё реагирует на
 * реальный спектр: низы — зыбь, верхи — рябь.
 */
export default function WaterLine({
  getSpectrum,
  height = 74,
  className,
  reflection = false
}: WaterLineProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const getSpectrumRef = useRef(getSpectrum)
  const reducedRef = useRef(false)

  useEffect(() => {
    getSpectrumRef.current = getSpectrum
  }, [getSpectrum])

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

    const levels = new Float32Array(POINTS)
    const heights = new Float32Array(POINTS)
    const out = new Uint8Array(BIN_COUNT)
    const bubbles: Bubble[] = []
    const sparkles: Sparkle[] = Array.from({ length: SPARKLES }, () => ({
      u: Math.random(),
      phase: Math.random() * Math.PI * 2,
      size: 0.7 + Math.random() * 1.5,
      drift: 0.6 + Math.random() * 1.6
    }))
    const plankton: Plankton[] = Array.from({ length: PLANKTON }, () => ({
      x: Math.random(),
      y: 0.15 + Math.random() * 0.85,
      r: 0.5 + Math.random() * 1.1,
      speed: 2.5 + Math.random() * 7,
      wobble: 0.5 + Math.random() * 1.4,
      phase: Math.random() * Math.PI * 2,
      flash: 0
    }))
    let layout: Layout | null = null
    let raf = 0
    let last = 0
    let lastDrawn = 0
    let spawnAcc = 0
    let idleFrames = 0

    /* --- ритм и прилив (идеи 1 и 2) --- */
    let lowPrev = 0
    let lowEnv = 0
    let highEnv = 0
    /** Прилив: 0 — спокойная вода, 1 — накат на низах. */
    let tide = 0
    /** Оценка интервала между ударами, секунды. */
    let beatInterval = 0.5
    let lastBeat = -10
    /** 1 сразу после удара, гаснет за ~0.34 с. */
    let beatPulse = 0
    /** Сглаженная версия удара: без рывка амплитуды на самом onset. */
    let pulseEnv = 0
    /** Сглаженный темп: фазы интегрируются, поэтому резких подмен нет. */
    let tempoSmooth = 1
    /** Накопленные фазы слоёв: волна не прыгает при смене темпа. */
    const phases = [0, 0, 0]
    const onsetGaps: number[] = []
    const ripples: Ripple[] = []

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
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      layout = buildLayout(ctx, cssW, cssH)
    }

    const spawnBubble = (l: Layout, energy: number): void => {
      if (bubbles.length >= MAX_BUBBLES) return
      bubbles.push({
        x: Math.random() * l.cssW,
        y: l.baseline - 2 - Math.random() * 5,
        r: 0.8 + Math.random() * 2 * (0.6 + energy),
        vy: BUBBLE_RISE * (0.55 + Math.random() * 0.85),
        t: 0,
        life: BUBBLE_LIFE * (0.7 + Math.random() * 0.6)
      })
    }

    /** Высота поверхности для слоя: гармоники + энергия + прилив и бит. */
    const shapeLayer = (layer: number, energyScale: number): void => {
      const l = layout
      if (!l) return
      // фаза накоплена из dt: при плавной смене темпа волна не прыгает
      const phase = phases[layer]
      // удар сглажен — амплитуда подрастает, но без рывка
      const pulse = 0.94 + pulseEnv * 0.12
      // прилив поднимает всю толщу воды, а не только гребень
      const tideLift = tide * 8.5
      const beatLift = pulseEnv * 1.7
      for (let i = 0; i < POINTS; i++) {
        const u = POINTS > 1 ? i / (POINTS - 1) : 0.5
        const lvl = levels[i]
        // фазы бегут по течению: волна едет вправо, а не просто пульсирует
        const swell =
          Math.sin(phase * (0.55 + layer * 0.12) - u * (5.4 + layer * 1.3) + layer * 2.1) *
            (2.4 + lvl * 2.9) +
          Math.sin(phase * (0.93 + layer * 0.2) - u * (9.7 + layer * 2.4)) *
            (1.25 + lvl * 1.7) +
          Math.sin(phase * (1.9 + layer * 0.35) - u * (17.5 + layer * 4.1)) *
            (0.55 + lvl * 1.05)
        heights[i] = Math.min(
          // выше этого гребень упрётся в край холста — амплитуда больше не нужна
          l.maxH * 0.97,
          Math.max(
            1.2,
            2.4 +
              tideLift +
              beatLift * Math.sin(u * Math.PI) +
              swell * pulse * (0.8 + layer * 0.17) +
              lvl * l.maxH * energyScale * (0.95 - layer * 0.15)
          )
        )
      }
      smooth(heights)
      smooth(heights)
    }

    const paint = (now: number, dt: number, hasData: boolean, energy: number): void => {
      const l = layout
      if (!l) return
      ctx.clearRect(0, 0, l.cssW, l.cssH)
      const t = now / 1000
      // фазы двигаем один раз за кадр: все слои живут в одном ритме
      phases[0] += dt * tempoSmooth
      phases[1] += dt * tempoSmooth
      phases[2] += dt * tempoSmooth
      ctx.globalCompositeOperation = 'lighter'

      // 1. дальний → ближний слой: заливки тел и гребень только у ближнего
      const shifts = [7, 4.5, 2.2]
      for (let layer = 0; layer < 3; layer++) {
        shapeLayer(layer, 1)
        ctx.beginPath()
        traceSurface(ctx, l, heights, shifts[layer])
        ctx.fillStyle = l.bodies[layer]
        ctx.fill()
      }

      // 2. гребень ближней воды: широкое свечение + тонкая яркая кромка
      shapeLayer(2, 1)
      ctx.beginPath()
      traceCrest(ctx, l, heights, shifts[2])
      ctx.strokeStyle = l.crest
      ctx.globalAlpha = 0.13 + energy * 0.18
      ctx.lineWidth = 3.4
      ctx.stroke()
      ctx.globalAlpha = 0.34 + energy * 0.25
      ctx.lineWidth = 1.05
      ctx.stroke()
      ctx.globalAlpha = 1

      if (reflection) {
        // отражению хватает тела и гребня: никаких пузырьков и каустик,
        // иначе на стекле получается вторая, шумная вода
        ctx.globalCompositeOperation = 'source-over'
        if (!hasData && energy < LEVEL_EPS) idleFrames += 1
        else idleFrames = 0
        return
      }

      // 3. каустики: сетка световых нитей внутри воды, едет с течением
      for (let k = 0; k < 3; k++) {
        ctx.beginPath()
        for (let i = 0; i < POINTS; i++) {
          const u = POINTS > 1 ? i / (POINTS - 1) : 0.5
          const x = i * l.step
          const y =
            l.baseline -
            heights[i] * (0.34 + k * 0.22) -
            Math.sin(t * (0.9 + k * 0.35) - u * (9 + k * 4) + k * 2.3) * 3.6
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = rgba(FOAM, 0.024 + energy * 0.04)
        ctx.lineWidth = 1.2
        ctx.stroke()
      }

      // 3.5 круги на воде от ударов: расходятся от гребня и гаснут
      for (let i = ripples.length - 1; i >= 0; i--) {
        const r = ripples[i]
        r.age += dt
        if (r.age >= r.life) {
          ripples.splice(i, 1)
          continue
        }
        const progress = r.age / r.life
        const idx = Math.min(POINTS - 1, Math.max(0, Math.round(r.u * (POINTS - 1))))
        const y = l.baseline - heights[idx] * 0.99
        const rx = 4 + progress * 74
        const a = Math.pow(1 - progress, 2) * 0.2 * r.strength * (0.55 + energy)
        ctx.strokeStyle = rgba(FOAM, a)
        ctx.lineWidth = 1.1
        for (let ring = 0; ring < 2; ring++) {
          const scale = ring === 0 ? 1 : 0.58
          ctx.beginPath()
          ctx.ellipse(r.u * l.cssW, y, rx * scale, rx * scale * 0.22, 0, 0, Math.PI * 2)
          ctx.stroke()
        }
      }

      // 4. блёстки на гребне: короткие вспышки, привязанные к громкости
      for (let i = 0; i < sparkles.length; i++) {
        const s = sparkles[i]
        const idx = Math.min(POINTS - 1, Math.max(0, Math.round(s.u * (POINTS - 1))))
        const flicker = 0.5 + 0.5 * Math.sin(t * s.drift * 2.4 + s.phase)
        const a = (0.08 + energy * 0.4) * flicker
        if (a < 0.03) continue
        const x = s.u * l.cssW
        const y =
          l.baseline -
          heights[idx] +
          1.5 +
          Math.sin(t * 1.7 + s.phase) * 1.2
        ctx.beginPath()
        ctx.arc(x, y, s.size, 0, Math.PI * 2)
        ctx.fillStyle = rgba(FOAM, a)
        ctx.fill()
      }

      // 4.5 планктон: точки плывут по течению и биолюминесцируют на верхах
      for (let i = 0; i < plankton.length; i++) {
        const p = plankton[i]
        p.x += (p.speed * dt) / l.cssW
        if (p.x > 1.02) p.x -= 1.04
        p.flash = Math.max(0, p.flash - dt * 1.7)
        // вспышка случайна и тем вероятнее, чем больше «воздуха» в звуке
        if (highEnv > 0.08 && Math.random() < dt * highEnv * 9) p.flash = 1
        const depth = 0.18 + p.y * 0.6
        const y =
          l.baseline -
          depth * l.maxH +
          Math.sin(t * p.wobble + p.phase) * (1.8 + p.flash * 1.2)
        const x = p.x * l.cssW
        const a = 0.045 + p.flash * 0.2
        ctx.beginPath()
        ctx.arc(x, y, p.r + p.flash * 0.6, 0, Math.PI * 2)
        ctx.fillStyle = rgba(TEAL, a)
        ctx.fill()
        if (p.flash > 0.15) {
          ctx.beginPath()
          ctx.arc(x, y, (p.r + 0.4) * 1.7, 0, Math.PI * 2)
          ctx.fillStyle = rgba(FOAM, p.flash * 0.05)
          ctx.fill()
        }
      }

      // 5. пузырьки: поднимаются из глубины к поверхности и гаснут
      spawnAcc += dt * (3.2 + energy * 15)
      while (spawnAcc >= 1) {
        spawnAcc -= 1
        spawnBubble(l, energy)
      }
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const b = bubbles[i]
        b.t += dt
        b.y -= b.vy * dt
        const surface = l.baseline - Math.max(8, l.maxH * 0.55)
        if (b.t >= b.life || b.y < surface) {
          bubbles.splice(i, 1)
          continue
        }
        const fade = Math.sin(Math.min(1, b.t / b.life) * Math.PI)
        ctx.beginPath()
        ctx.arc(b.x + Math.sin(t * 1.4 + b.t * 2.2) * 1.6, b.y, b.r, 0, Math.PI * 2)
        ctx.fillStyle = rgba(FOAM, 0.03 + fade * 0.11)
        ctx.fill()
      }

      ctx.globalCompositeOperation = 'source-over'
      if (!hasData && energy < LEVEL_EPS) idleFrames += 1
      else idleFrames = 0
    }

    const tick = (now: number): void => {
      raf = requestAnimationFrame(tick)
      const l = layout
      if (!l || !canvas.isConnected) return
      if (reducedRef.current && now - lastDrawn < REDUCED_FRAME_MS - 2) return

      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60
      last = now
      lastDrawn = now

      let hasData = false
      try {
        hasData = getSpectrumRef.current(out) === true
      } catch {
        hasData = false
      }

      const attack = 1 - Math.exp(-dt / ATTACK_TAU)
      const release = 1 - Math.exp(-dt / RELEASE_TAU)
      let energy = 0
      for (let i = 0; i < POINTS; i++) {
        const target = hasData ? readLevel(out, l, i) : 0
        const k = target > levels[i] ? attack : release
        levels[i] += (target - levels[i]) * k
        if (levels[i] > energy) energy = levels[i]
      }

      /* --- идея 2: прилив по низам --- */
      let low = 0
      for (let b = 1; b <= 8; b++) low += out[b]
      low = hasData ? low / (8 * 255) : 0
      const highBins = 81
      let high = 0
      for (let b = 60; b < 60 + highBins; b++) high += out[b]
      high = hasData ? high / (highBins * 255) : 0
      highEnv += (high - highEnv) * (1 - Math.exp(-dt / 0.25))

      const tideTarget = Math.min(1, Math.pow(low, 1.35) * 1.9)
      // накат быстрый, откат медленный — как настоящий прилив
      const tideK = tideTarget > tide ? 1 - Math.exp(-dt / 0.55) : 1 - Math.exp(-dt / 2.6)
      tide += (tideTarget - tide) * tideK

      /* --- идея 1: удар и оценка темпа --- */
      const nowSec = now / 1000
      const flux = Math.max(0, low - lowPrev)
      lowPrev = low
      lowEnv += (flux - lowEnv) * (1 - Math.exp(-dt / 1.2))
      if (hasData && flux > Math.max(0.012, lowEnv * 1.6) && nowSec - lastBeat > BEAT_REFRACTORY) {
        if (lastBeat > 0) {
          const gap = nowSec - lastBeat
          if (gap > 0.28 && gap < 1.05) {
            onsetGaps.push(gap)
            if (onsetGaps.length > 12) onsetGaps.shift()
          }
          if (onsetGaps.length >= 5) {
            const sorted = [...onsetGaps].sort((a, b) => a - b)
            let median = sorted[Math.floor(sorted.length / 2)]
            // октавная коррекция: держим темп в 70…180 BPM
            const minGap = 60 / BPM_MAX
            const maxGap = 60 / BPM_MIN
            while (median < minGap) median *= 2
            while (median > maxGap) median /= 2
            beatInterval += (median - beatInterval) * 0.3
          }
        }
        lastBeat = nowSec
        beatPulse = 1
        // круг на воде от удара — мягкий, на один удар
        if (!reflection && ripples.length < 7) {
          ripples.push({
            u: 0.08 + Math.random() * 0.84,
            age: 0,
            life: 1.2 + Math.random() * 0.5,
            strength: 0.45 + Math.random() * 0.5
          })
        }
      }
      beatPulse = Math.max(0, beatPulse - dt / BEAT_PULSE_DECAY)

      // сглаживаем удар и темп: амплитуда и фаза не должны прыгать
      pulseEnv += (beatPulse - pulseEnv) * (1 - Math.exp(-dt / 0.07))
      const tempoTarget = Math.min(1.55, Math.max(0.8, 60 / Math.max(0.3, beatInterval) / 120))
      tempoSmooth += (tempoTarget - tempoSmooth) * (1 - Math.exp(-dt / 0.7))

      // совсем тихо и данных нет: дорисовываем спокойную воду и замираем
      if (!hasData && energy < LEVEL_EPS && idleFrames > 2) return
      paint(now, dt, hasData, energy)
    }

    const start = (): void => {
      if (raf || document.hidden) return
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
  }, [height])

  return (
    <div
      ref={hostRef}
      className={className ? `water-line ${className}` : 'water-line'}
      style={{ height: `${height}px` }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="water-line-canvas" />
    </div>
  )
}
