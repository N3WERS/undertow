import { BRAND_PATHS } from './brand'
/**
 * Процедурные пейзажи «Глубины» и стабильные заглушки обложек.
 * Один и тот же идентификатор всегда даёт один и тот же рисунок.
 */

function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Варианты: 0 ночное море, 1 закатные гряды, 2 лёд, 3 сияние, 4 сумерки. */
export function drawLandscape(canvas: HTMLCanvasElement, variant: number, seedKey = 'undertow'): void {
  const g = canvas.getContext('2d')
  if (!g) return
  const w = canvas.width
  const h = canvas.height
  const wide = w > h
  let seed = (hashString(seedKey) + variant * 9973) >>> 0
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const mix = (colors: string[], x = 0, y = 0, xx = 0, yy = h) => {
    const a = g.createLinearGradient(x, y, xx, yy)
    colors.forEach((v, i) => a.addColorStop(i / (colors.length - 1), v))
    return a
  }
  const glow = (x: number, y: number, r: number, col: string) => {
    const a = g.createRadialGradient(x, y, 0, x, y, r)
    a.addColorStop(0, col)
    a.addColorStop(1, col.slice(0, 7) + '00')
    g.fillStyle = a
    g.fillRect(x - r, y - r, 2 * r, 2 * r)
  }
  const disk = (x: number, y: number, r: number, col: string) => {
    g.fillStyle = col
    g.beginPath()
    g.arc(x, y, r, 0, Math.PI * 2)
    g.fill()
  }
  const rect = (color: string | CanvasGradient, x = 0, y = 0, ww = w, hh = h) => {
    g.fillStyle = color
    g.fillRect(x, y, ww, hh)
  }

  const n = ((variant % 5) + 5) % 5
  if (n === 0 || n === 2 || n === 4) {
    const dusk = n === 4
    const ice = n === 2
    const X = w * (wide ? 0.728 : dusk ? 0.33 : 0.58)
    const Y = h * (dusk ? 0.42 : 0.335)
    rect(
      mix(
        dusk
          ? ['#442541', '#f48564', '#ffcf81', '#923e4a']
          : ice
            ? ['#496473', '#c0d0cf', '#e6dec4', '#6c9194']
            : ['#041326', '#155466', '#74c1c8', '#10293c']
      )
    )
    if (!ice) for (let i = 0; i < 320; i++) disk(rnd() * w, rnd() * h * 0.53, rnd() * 1.25, '#efffff88')
    glow(X, Y, h * 0.56, dusk ? '#ffcd70cc' : '#85f0f7aa')
    glow(X, Y, h * 0.21, dusk ? '#ffdb93cc' : '#b2ffff99')
    disk(X, Y, h * (dusk ? 0.21 : ice ? 0.073 : 0.092), dusk ? '#ffedaa' : '#e2ffff')
    for (let i = 0; i < 80; i++) {
      const x = w * rnd()
      const y = h * (0.13 + rnd() * 0.41)
      rect('#cdf1ff09', x, y, w * 0.2 * rnd(), rnd() * 3)
    }
    const sea = h * (ice ? 0.83 : 0.623)
    for (let j = 0; j < 5; j++) {
      g.beginPath()
      g.moveTo(0, sea + 2)
      let drift = 0
      for (let i = 0; i <= w; i += 2) {
        const u = i / w
        const dist = Math.abs(u - X / w)
        drift = 0.89 * drift + (rnd() - 0.5) * 0.009
        const z = 0.06 * Math.sin(10 * u + j * 2) + 0.034 * Math.cos(23 * u + j) + 0.014 * Math.sin(56 * u - 2 * j) + drift
        const y = ice
          ? 0.18 + 0.129 * j + z * 1.6 + 0.11 * Math.cos(12 * u + j)
          : 0.47 + 0.053 * j + (0.46 - dist) * 0.4 + z - (wide ? 0.07 : 0)
        g.lineTo(i, h * y)
      }
      g.lineTo(w, sea + 2)
      g.closePath()
      g.fillStyle = (
        dusk
          ? ['#c76851', '#a04549', '#582943', '#351c36', '#1c1728']
          : ice
            ? ['#e3e1cf', '#aabbb5', '#65868a', '#254b58', '#102835']
            : ['#427b88', '#27596a', '#123c52', '#092539', '#051322']
      )[j]
      g.fill()
    }
    rect(mix(dusk ? ['#ee9966', '#643452', '#181225'] : ['#2d7183', '#0e354e', '#040e20'], 0, sea, 0, h), 0, sea, w, h - sea)
    for (let j = 0; j < 3600; j++) {
      const v = rnd()
      const x = rnd() * w
      const y = sea + (h - sea) * v
      const lit = Math.abs(x - X) < h * (0.04 + v * 0.23) * rnd()
      g.globalAlpha = rnd() * (lit ? 0.75 : 0.22) * (1 - v * 0.65)
      rect(lit ? (dusk ? '#fff5b0' : '#b6ffff') : rnd() > 0.5 ? '#b4e0ff' : '#041223', x, y, (3 + 20 * v) * rnd(), 0.5 + rnd() * 1.5)
    }
    g.globalAlpha = 1
    if (wide) rect(mix(['#080f16', '#080f16bb', '#080f1600'], 0, 0, w * 0.7, 0), 0, 0, w * 0.7, h)
  } else if (n === 1) {
    rect(mix(['#231118', '#bf432b', '#f89251'], 0, 0, w * 0.75, h))
    for (let i = 0; i < 48; i++) {
      g.beginPath()
      g.moveTo(0, h)
      g.bezierCurveTo(w * 0.37, h * (0.05 + i * 0.02), w * 0.45, h * (1.08 - i * 0.02), w * (0.56 + 0.014 * i), -h * 0.1)
      g.lineTo(w, h)
      g.closePath()
      g.fillStyle = mix([i % 6 === 0 ? '#fee0a5' : '#e6633b', '#511e30', '#110d1b'], 0, 0, w * 0.55, h)
      g.fill()
    }
    disk(w * 0.28, h * 0.28, w * 0.12, '#ffecb6')
  } else {
    rect(mix(['#0b0c21', '#1e1947', '#0d0e19']))
    for (let i = 0; i < 330; i++) disk(rnd() * w, rnd() * h, rnd() * 1.3, '#ecddff99')
    g.globalCompositeOperation = 'lighter'
    for (let j = 0; j < 3; j++) {
      const col = ['#7755ed', '#389cce', '#dd62af'][j]
      for (let i = 0; i < w; i++) {
        const u = i / w
        const y = h * (0.38 + 0.14 * j + 0.16 * Math.sin(u * 6 + j * 1.25) + 0.07 * Math.sin(u * 15 + j * 0.8))
        g.globalAlpha = 0.4 + 0.2 * Math.cos(u * 11) + rnd() * 0.11
        rect(mix([col + '00', col + '11', col + '77', col, col + '00'], 0, y - h * 0.58, 0, y + h * 0.09), i, y - h * 0.58, 1, h * 0.67)
      }
    }
    g.globalCompositeOperation = 'source-over'
    g.globalAlpha = 1
  }
  for (let i = 0; i < w * h * 0.08; i++) rect(rnd() > 0.5 ? '#ffffff0d' : '#00000012', rnd() * w, rnd() * h, 1.3, 1.3)
}

export function proceduralVariant(key: string): number {
  return hashString(key) % 5
}

const cache = new Map<string, string>()
const CACHE_LIMIT = 160

/** ?????? ????????????????? SVG-???????? ??????? (??? canvas ? ??????? ?????????). */
export function proceduralCover(key: string, explicitVariant?: number): string {
  const cacheKey = key + ':' + (explicitVariant ?? '')
  const hit = cache.get(cacheKey)
  if (hit) {
    cache.delete(cacheKey)
    cache.set(cacheKey, hit)
    return hit
  }
  const v = ((explicitVariant ?? proceduralVariant(key)) % 5 + 5) % 5
  const h = hashString(key)
  const palettes = [
    ['#041326', '#155466', '#74c1c8', '#e2ffff'],
    ['#241118', '#bf432b', '#f89251', '#ffecb6'],
    ['#344d5b', '#a9c0c2', '#e6dec4', '#f8fff7'],
    ['#0b0c21', '#4c39a0', '#8a67e8', '#e3d5ff'],
    ['#2a1833', '#a84e63', '#f5a26b', '#fff0c2']
  ]
  const [a, b, c, moon] = palettes[v]
  const mx = 270 + (h % 80)
  const my = 85 + ((h >> 3) % 50)
  const ridge = 250 + ((h >> 5) % 40)
  const wave = 292 + ((h >> 7) % 24)
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + a + '"/><stop offset=".58" stop-color="' + b + '"/><stop offset="1" stop-color="' + c + '"/></linearGradient></defs>' +
    '<rect width="360" height="360" fill="url(#g)"/>' +
    '<circle cx="' + mx + '" cy="' + my + '" r="44" fill="' + moon + '" opacity=".82"/>' +
    '<circle cx="' + mx + '" cy="' + my + '" r="82" fill="' + moon + '" opacity=".1"/>' +
    '<path d="M0 ' + ridge + ' Q80 ' + (ridge - 46) + ' 165 ' + (ridge - 6) + ' T360 ' + (ridge - 18) + ' V360 H0Z" fill="#06111b" opacity=".62"/>' +
    '<path d="M0 ' + wave + ' Q90 ' + (wave - 20) + ' 190 ' + (wave + 7) + ' T360 ' + (wave - 12) + ' V360 H0Z" fill="#040b13" opacity=".8"/>' +
    '<path d="M0 ' + (wave + 30) + ' Q110 ' + (wave + 8) + ' 230 ' + (wave + 34) + ' T360 ' + (wave + 22) + ' V360 H0Z" fill="' + c + '" opacity=".25"/>' +
    '<g transform="translate(129 126) scale(.8)" opacity=".84"><path fill="#94f4ff" d="'+BRAND_PATHS.left+'"/><path fill="#55dfff" d="'+BRAND_PATHS.wave+'"/><path fill="#456aff" d="'+BRAND_PATHS.base+'"/></g></svg>'
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  cache.set(cacheKey, url)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return url
}


export function coverOf(track: { id?: string; coverUrl?: string; albumId?: string; title?: string } | null | undefined): string {
  if (!track) return ''
  if (track.coverUrl) return track.coverUrl
  return proceduralCover(track.id || track.albumId || track.title || 'undertow')
}
