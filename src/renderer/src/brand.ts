/**
 * Фирменный знак Undertow «Гребень» — единый источник геометрии для заставки,
 * навигации, окна, трея и генерируемых иконок. Геометрия взята из
 * утверждённого эталона docs/REDESIGN-1.3.5.md / undertow-signature.html.
 */

export const BRAND_AQUA = '#5AF3FF'
export const BRAND_BLUE = '#466bf5'

export const BRAND_PATHS = {
  left: 'M20 24C42 30 43 40 44 55C45 70 55 74 68 74C46 87 20 71 20 48Z',
  leftShade: 'M20 24C27 61 38 51 46 68C50 74 58 76 68 74C44 86 20 68 20 48Z',
  wave: 'M20 62C35 89 77 87 83 61C85 48 71 42 61 55C61 31 91 34 104 15C106 37 118 68 98 91C76 117 27 114 20 62Z',
  base: 'M20 62C37 107 114 91 104 15C115 57 114 93 79 105C51 115 21 94 20 62Z',
  light: 'M61 55C75 30 99 43 104 15C99 38 76 26 61 55Z',
  curl: 'M61 55C75 42 85 52 83 61C78 82 48 87 31 74C54 95 89 80 92 58C94 41 72 35 61 55Z',
  bodyUnder: 'M25 81C48 106 98 100 109 50C110 94 52 120 25 81Z',
  drop: 'M59 37C55 25 69 21 75 20C72 30 66 29 59 37Z'
} as const

type Ctx = CanvasRenderingContext2D

export interface BrandShape {
  leaf?: boolean
  body?: boolean
  shape?: (x: number, y: number) => [number, number]
}

function palette(g: Ctx) {
  const linear = (x: number, y: number, a: number, b: number, cs: string[]) => {
    const grad = g.createLinearGradient(x, y, a, b)
    cs.forEach((v, i) => grad.addColorStop(i / (cs.length - 1), v))
    return grad
  }
  return {
    box: linear(24, 0, 85, 120, ['#162f46', '#081a2b', '#04111f', '#050c1b']),
    leaf: linear(32, 21, 49, 89, ['#ecffff', BRAND_AQUA, '#1adaca', '#139dce', '#174eaf', '#162966']),
    shade: linear(20, 27, 42, 81, ['#2bc9e0', '#175997', '#171b7c']),
    body: linear(46, 107, 94, 20, [BRAND_BLUE, '#108dee', '#24dbe5', BRAND_AQUA, '#edffff']),
    deep: linear(38, 57, 79, 115, ['#12cdec', '#2864ed', '#5644e7', '#9980ff']),
    rim: linear(81, 40, 60, 107, ['#88fff6', '#dffeff', '#50c9fa', '#7779ff']),
    fold: linear(86, 87, 97, 32, ['#0a3688', '#0071cf', '#2eceea', '#ccfff4'])
  }
}

function warpPath(d: string, shape?: (x: number, y: number) => [number, number]): string {
  if (!shape) return d
  return d.replace(/(-?[0-9]+) (-?[0-9]+)/g, (_, x, y) => shape(Number(x), Number(y)).join(' '))
}

export function drawBrandArtwork(g: Ctx, o: BrandShape = {}): void {
  const pal = palette(g)
  const detail = g.canvas.width >= 40
  const fill = (d: string, col: string | CanvasGradient) => {
    g.fillStyle = col
    g.fill(new Path2D(d))
  }
  const line = (d: string, col: string | CanvasGradient, width: number) => {
    g.strokeStyle = col
    g.lineWidth = width
    g.lineCap = 'round'
    g.stroke(new Path2D(d))
  }
  if (o.leaf !== false) {
    fill(BRAND_PATHS.left, pal.leaf)
    fill(BRAND_PATHS.leftShade, pal.shade)
    if (detail) line('M21 26Q40 34 42 48C44 71 55 72 62 74', '#f0ffffaa', 1)
  }
  if (o.body !== false) {
    const w = (d: string) => warpPath(d, o.shape)
    fill(w(BRAND_PATHS.wave), pal.body)
    fill(w(BRAND_PATHS.light), '#e4ffff')
    fill(w(BRAND_PATHS.curl), pal.fold)
    if (detail) {
      line(w('M62 54C78 34 96 46 104 20'), '#c9fff4ed', 1.45)
      line(w('M28 73C52 96 85 77 86 59C87 48 76 42 66 50'), '#b1ffffbb', 1)
    }
    fill(w(BRAND_PATHS.base), pal.deep)
    fill(w(BRAND_PATHS.bodyUnder), pal.body)
    if (detail) {
      line(w('M22 67C42 105 110 88 106 34'), pal.rim, 1.3)
      line(w('M43 101C79 121 112 86 109 48'), '#80a9ffda', 0.9)
    }
  }
}

/**
 * Рисует знак в квадрат canvas. `box: true` — иконка приложения с подложкой,
 * `box: false` — прозрачный знак для навигации/заставки.
 */
export function drawBrandMark(canvas: HTMLCanvasElement, opts: { box?: boolean; pad?: number } = {}): void {
  const g = canvas.getContext('2d')
  if (!g) return
  const w = canvas.width
  const h = canvas.height
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.clearRect(0, 0, w, h)
  if (opts.box) {
    const rad = w * 0.245
    g.fillStyle = palette(g).box
    g.beginPath()
    g.roundRect(0, 0, w, h, rad)
    g.fill()
    g.strokeStyle = '#4a75948c'
    g.lineWidth = Math.max(1, w / 64)
    g.stroke()
    const scale = (w / 128) * 0.86
    const off = (w - 128 * scale) / 2
    g.setTransform(scale, 0, 0, scale, off, off)
    drawBrandArtwork(g)
  } else {
    const scale = w / 128
    g.setTransform(scale, 0, 0, scale, 0, 0)
    drawBrandArtwork(g)
  }
}

/** Упрощённый знак для трея 16–24 px: узнаваемая U-капля без мелких слоёв. */
export function drawTrayMark(canvas: HTMLCanvasElement): void {
  const g = canvas.getContext('2d')
  if (!g) return
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.clearRect(0, 0, canvas.width, canvas.height)
  const s = canvas.width / 128
  g.setTransform(s, 0, 0, s, 0, 0)
  g.fillStyle = BRAND_AQUA
  g.fill(
    new Path2D(
      'M8 16Q38 22 40 45Q40 65 57 72Q8 71 8 40Z M8 64C24 96 89 86 90 55Q87 40 65 54Q68 33 113 10C144 123 31 148 8 64Z'
    )
  )
}

function smooth(a: number, b: number, x: number): number {
  const u = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return u * u * (3 - 2 * u)
}

function illuminate(g: Ctx, x: number, y: number, r: number, amount: number): void {
  g.save()
  const a = g.createRadialGradient(x, y, 0, x, y, r)
  a.addColorStop(0, '#dbfffb')
  a.addColorStop(0.28, '#60fff98c')
  a.addColorStop(1, '#00bfff00')
  g.fillStyle = a
  g.globalCompositeOperation = 'lighter'
  g.globalAlpha *= amount
  g.fillRect(x - r, y - r, 2 * r, 2 * r)
  g.restore()
}

function shine(g: Ctx, u: number, silhouette: Path2D): void {
  if (u <= 0 || u >= 1) return
  g.save()
  g.clip(silhouette)
  const x = -10 + u * 168
  const a = g.createLinearGradient(x - 23, 60, x + 23, 77)
  a.addColorStop(0, '#ffffff00')
  a.addColorStop(0.5, '#c7ffff74')
  a.addColorStop(1, '#ffffff00')
  g.globalCompositeOperation = 'lighter'
  g.fillStyle = a
  g.fillRect(0, 0, 128, 128)
  g.restore()
}

const silhouettePath = (): Path2D => {
  const p = new Path2D()
  for (const d of [BRAND_PATHS.left, BRAND_PATHS.wave, BRAND_PATHS.base]) p.addPath(new Path2D(d))
  return p
}

function drawPour(g: Ctx, u: number, silhouette: Path2D): void {
  const rise = smooth(0.018, 0.895, u)
  const h = 111 - 107 * rise
  const amp = 7 * (0.44 + 0.56 * Math.sin(Math.PI * rise))
  const tau = Math.PI * 2
  const surface = (k: number) => {
    const p = new Path2D()
    for (let x = 0; x <= 128; x++) {
      const a = x * 0.073 - u * tau * 2.15 + k
      const y =
        h + amp * (Math.sin(a) + 0.32 * Math.sin(x * 0.149 + u * tau * 1.52 + k * 0.8) + 0.22 * Math.cos(a * 2.5)) - 0.75 * k
      if (x === 0) p.moveTo(0, y)
      else p.lineTo(x, y)
    }
    return p
  }
  const pool = (p: Path2D) => {
    const r = new Path2D(p)
    r.lineTo(129, 129)
    r.lineTo(-1, 129)
    r.closePath()
    return r
  }
  const front = surface(0)
  const back = surface(2.7)
  g.save()
  g.globalAlpha = 0.12 * smooth(0, 0.1, u)
  drawBrandArtwork(g)
  g.restore()
  g.save()
  g.clip(silhouette)
  g.fillStyle = '#2679ca9e'
  g.fill(pool(back))
  g.lineWidth = 0.85
  g.strokeStyle = '#84faff9e'
  g.stroke(back)
  g.restore()
  g.save()
  g.clip(pool(front))
  drawBrandArtwork(g)
  g.clip(silhouette)
  const meniscus = g.createLinearGradient(0, h - 4, 0, h + 17)
  meniscus.addColorStop(0, '#c6fffed6')
  meniscus.addColorStop(0.46, '#3ae7ff50')
  meniscus.addColorStop(1, '#65daf500')
  g.globalCompositeOperation = 'screen'
  g.fillStyle = meniscus
  g.fillRect(0, h - 16, 128, 40)
  g.restore()
  g.save()
  g.clip(silhouette)
  g.lineWidth = 1.35
  g.strokeStyle = '#d2fffa'
  g.stroke(front)
  illuminate(g, 64 + 40 * Math.sin(u * 11), h, 19, 0.76)
  g.restore()
  shine(g, smooth(0.68, 1, u), silhouette)
}

function drawDrops(g: Ctx, t: number): void {
  if (t <= 0) return
  const a = smooth(0.69, 0.94, t)
  const b = smooth(0.74, 0.99, t)
  if (a === 0) return
  g.save()
  g.fillStyle = BRAND_AQUA
  g.globalAlpha = a
  g.translate(12 * (1 - a), 14 * (1 - a) - 4 * Math.sin(a * Math.PI))
  g.fill(new Path2D(BRAND_PATHS.drop))
  g.restore()
  g.save()
  g.globalAlpha = b
  g.fillStyle = BRAND_AQUA
  g.beginPath()
  g.arc(53 + 16 * (1 - b), 23 + 16 * (1 - b) - 6 * Math.sin(b * Math.PI), 2 * b, 0, Math.PI * 2)
  g.fill()
  g.restore()
}

/**
 * Кадр заставки «Налив» на 0…1. В конце проявляются две капли.
 * При reduced motion рисуется готовый знак без движения.
 */
export function drawBrandSplash(canvas: HTMLCanvasElement, progress: number): void {
  const g = canvas.getContext('2d')
  if (!g) return
  const t = Math.max(0, Math.min(1, progress))
  const r = canvas.width / 128
  g.setTransform(r, 0, 0, r, 0, 0)
  g.clearRect(0, 0, 128, 128)
  const silhouette = silhouettePath()
  if (t >= 1) drawBrandArtwork(g)
  else drawPour(g, t, silhouette)
  drawDrops(g, t)
}
