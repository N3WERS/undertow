/**
 * Ambient-подсветка от обложки (идея 2).
 *
 * Один раз на трек считаем палитру из миниатюры обложки (32×32) и кладём её
 * в CSS-переменные `--ambient-a/b/c`. Дальше всё рисует `styles/ambient.css`:
 * мягкие радиальные слои на плеере, театре, мини-плеере и шапке «Течения».
 *
 * Почему через main (`imageProxy`), а не `<img>`: обложки приходят с чужих
 * CDN, и `drawImage` + `getImageData` на «грязном» canvas бросает SecurityError.
 * Байты через IPC уже чистые, поэтому CORS не мешает.
 *
 * Палитра нормализуется под тёмную тему: почти чёрные, почти белые и серые
 * пиксели отбрасываются, оставшиеся цвета подтягиваются по яркости и
 * насыщенности — иначе на `#070a0e` подсветки просто не видно.
 */

export interface AmbientPalette {
  /** Цвета в формате "r,g,b" — под `rgba(var(--ambient-a), 0.12)`. */
  a: string
  b: string
  c: string
}

/** Размер миниатюры для квантования: 1024 точки — быстро и достаточно. */
const SAMPLE = 32
/** Сколько палитр помним (url → палитра): переключение треков туда-обратно. */
const CACHE_LIMIT = 50
/** Пиксели прозрачнее — это letterbox/артефакт, в палитру не берём. */
const MIN_ALPHA = 200
/** Почти чёрный: на тёмном фоне не виден, только грязь. */
const MIN_LUMA = 28
/** Почти белый: даёт мутную подсветку. */
const MAX_LUMA = 235
/** max−min меньше — серый пиксель, оттенка у него нет. */
const MIN_CHROMA = 24
/** 24 сектора по 15°: тепло/холод и «настоящие» разные оттенки ловятся. */
const HUE_SECTORS = 24
/** Минимальная разница оттенков, чтобы считать цвета разными. */
const MIN_HUE_GAP = 30
/** Куда тянем светлоту: цвет виден на тёмной теме, но не «кислота». */
const OUT_L_MIN = 0.58
const OUT_L_MAX = 0.74
/** Куда тянем насыщенность. */
const OUT_S_MIN = 0.4
const OUT_S_MAX = 0.72
/** Итоговая яркость (0…255): нижняя граница — видимость, верхняя — не слепит. */
const OUT_LUMA_MIN = 96
const OUT_LUMA_MAX = 208

interface Rgb {
  r: number
  g: number
  b: number
}

interface Bucket {
  /** Средний оттенок сектора, 0…360. */
  hue: number
  /** Сколько пикселей в секторе — вес при выборе. */
  weight: number
  /** Средний цвет сектора. */
  color: Rgb
}

const cache = new Map<string, AmbientPalette | null>()
const pending = new Map<string, Promise<AmbientPalette | null>>()

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/** Воспринимаемая яркость (Rec. 709), 0…255. */
function luma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Оттенок в HSV, 0…360. Вызывать только для несерых цветов. */
function hueOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const chroma = max - min
  if (chroma === 0) return 0
  let hue: number
  if (max === r) hue = ((g - b) / chroma) % 6
  else if (max === g) hue = (b - r) / chroma + 2
  else hue = (r - g) / chroma + 4
  hue *= 60
  return hue < 0 ? hue + 360 : hue
}

function hueGap(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360
  return diff > 180 ? 360 - diff : diff
}

function rgbToHsl(color: Rgb): { h: number; s: number; l: number } {
  const r = color.r / 255
  const g = color.g / 255
  const b = color.b / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const chroma = max - min
  if (chroma === 0) return { h: 0, s: 0, l }
  const s = chroma / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === r) h = ((g - b) / chroma) % 6
  else if (max === g) h = (b - r) / chroma + 2
  else h = (r - g) / chroma + 4
  h *= 60
  if (h < 0) h += 360
  return { h, s, l }
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const chroma = (1 - Math.abs(2 * l - 1)) * s
  const hue = (((h % 360) + 360) % 360) / 60
  const x = chroma * (1 - Math.abs((hue % 2) - 1))
  let r = 0
  let g = 0
  let b = 0
  if (hue < 1) {
    r = chroma
    g = x
  } else if (hue < 2) {
    r = x
    g = chroma
  } else if (hue < 3) {
    g = chroma
    b = x
  } else if (hue < 4) {
    g = x
    b = chroma
  } else if (hue < 5) {
    r = x
    b = chroma
  } else {
    r = chroma
    b = x
  }
  const m = l - chroma / 2
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 }
}

/**
 * Нормализация под тёмную тему: поднимаем светлоту и насыщенность, но
 * клампим — цвет должен светиться на `#070a0e`, а не выжигать глаза.
 */
function normalizeColor(color: Rgb): Rgb {
  const hsl = rgbToHsl(color)
  const s = clamp(hsl.s, OUT_S_MIN, OUT_S_MAX)
  let l = clamp(hsl.l, OUT_L_MIN, OUT_L_MAX)
  let out = hslToRgb(hsl.h, s, l)

  const lum = luma(out.r, out.g, out.b)
  if (lum < OUT_LUMA_MIN) {
    // синие и фиолетовые при той же L темнее остальных — поднимаем точечно
    l = clamp(l + (OUT_LUMA_MIN - lum) / 255, OUT_L_MIN, 0.88)
    out = hslToRgb(hsl.h, s, l)
  } else if (lum > OUT_LUMA_MAX) {
    l = clamp(l - (lum - OUT_LUMA_MAX) / 255, 0.5, OUT_L_MAX)
    out = hslToRgb(hsl.h, s, l)
  }

  return {
    r: clamp(out.r, 0, 255),
    g: clamp(out.g, 0, 255),
    b: clamp(out.b, 0, 255)
  }
}

/** Сдвиг оттенка — градация одного цвета, когда разных оттенков не набралось. */
function shiftHue(color: Rgb, degrees: number): Rgb {
  const hsl = rgbToHsl(color)
  const hue = (hsl.h + degrees + 360) % 360
  return hslToRgb(
    hue,
    clamp(hsl.s, OUT_S_MIN, OUT_S_MAX),
    clamp(hsl.l, OUT_L_MIN, OUT_L_MAX)
  )
}

function toCss(color: Rgb): string {
  return `${Math.round(color.r)},${Math.round(color.g)},${Math.round(color.b)}`
}

/**
 * Чистая функция: из RGBA-пикселей выбрать 3 цвета, пригодных для тёмной темы
 * (без почти чёрных/белых/серых).
 *
 * Квантование по оттенку (24 сектора) → топ по числу пикселей → выбор трёх
 * с различимыми оттенками. Если разных оттенков не хватает, добираем
 * градации уже выбранного цвета (сдвиг по кругу). Одинаковые пиксели всегда
 * дают одинаковый результат: сортировка детерминированная, все округления
 * целочисленные.
 */
export function paletteFromPixels(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): AmbientPalette | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null
  }
  if (!pixels || pixels.length < width * height * 4) return null

  const zeros = (): number[] => Array.from({ length: HUE_SECTORS }, () => 0)
  const counts = zeros()
  const sumR = zeros()
  const sumG = zeros()
  const sumB = zeros()
  const sectorWidth = 360 / HUE_SECTORS

  const total = width * height
  for (let i = 0; i < total; i++) {
    const offset = i * 4
    const r = pixels[offset]
    const g = pixels[offset + 1]
    const b = pixels[offset + 2]
    const a = pixels[offset + 3]
    if (a < MIN_ALPHA) continue

    const lum = luma(r, g, b)
    if (lum < MIN_LUMA || lum > MAX_LUMA) continue

    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    if (max - min < MIN_CHROMA) continue

    const sector = Math.min(HUE_SECTORS - 1, Math.floor(hueOf(r, g, b) / sectorWidth))
    counts[sector] += 1
    sumR[sector] += r
    sumG[sector] += g
    sumB[sector] += b
  }

  const buckets: Bucket[] = []
  for (let sector = 0; sector < HUE_SECTORS; sector++) {
    const weight = counts[sector]
    if (weight === 0) continue
    buckets.push({
      hue: sector * sectorWidth + sectorWidth / 2,
      weight,
      color: { r: sumR[sector] / weight, g: sumG[sector] / weight, b: sumB[sector] / weight }
    })
  }
  if (buckets.length === 0) return null

  // Сначала самые «весомые» оттенки, при равенстве — по порядку секторов.
  const sorted = buckets.slice().sort((x, y) => y.weight - x.weight || x.hue - y.hue)

  const picked: Bucket[] = []
  for (const bucket of sorted) {
    if (picked.length === 3) break
    if (picked.every((other) => hueGap(other.hue, bucket.hue) >= MIN_HUE_GAP)) picked.push(bucket)
  }
  // Разных оттенков мало (обложка в одной гамме) — добираем градациями.
  for (const bucket of sorted) {
    if (picked.length === 3) break
    if (!picked.includes(bucket)) picked.push(bucket)
  }

  const colors = picked.map((bucket) => normalizeColor(bucket.color))
  while (colors.length < 3) {
    const anchor = colors[colors.length - 1]
    colors.push(shiftHue(anchor, colors.length === 1 ? 34 : -30))
  }

  return { a: toCss(colors[0]), b: toCss(colors[1]), c: toCss(colors[2]) }
}

type SampleContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

/** 32×32 canvas: OffscreenCanvas, если браузер умеет, иначе обычный. */
function createSampleContext(): SampleContext | null {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(SAMPLE, SAMPLE)
    return canvas.getContext('2d', { willReadFrequently: true })
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = SAMPLE
    canvas.height = SAMPLE
    return canvas.getContext('2d', { willReadFrequently: true })
  }
  return null
}

/**
 * Скачать и декодировать обложку. Бросает на сетевой/декодерной ошибке —
 * её перехватывает `paletteFromUrl` и НЕ кэширует (следующая попытка может
 * пройти). `null` — валидный результат «подходящих цветов нет», его кэшируем.
 */
async function decodePalette(url: string): Promise<AmbientPalette | null> {
  const api = typeof window === 'undefined' ? null : window.undertow
  if (!api || typeof api.imageProxy !== 'function') return null

  const bytes = await api.imageProxy(url)
  if (!bytes || bytes.length === 0) return null
  if (typeof createImageBitmap !== 'function' || typeof Blob !== 'function') return null

  // Копия в ArrayBuffer-массив: BlobPart не любит views с ArrayBufferLike.
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)

  const bitmap = await createImageBitmap(new Blob([copy]))
  try {
    const context = createSampleContext()
    if (!context) return null
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, SAMPLE, SAMPLE)
    const data = context.getImageData(0, 0, SAMPLE, SAMPLE).data
    return paletteFromPixels(data, SAMPLE, SAMPLE)
  } finally {
    bitmap.close()
  }
}

function remember(url: string, palette: AmbientPalette | null): void {
  if (!cache.has(url) && cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(url, palette)
}

/**
 * Загрузить обложку через `window.undertow.imageProxy`, декодировать
 * (createImageBitmap → canvas 32×32), вернуть палитру. Кэш по url; при любой
 * ошибке — `null`, без throw. Одинаковый url, запрошенный параллельно,
 * декодируется один раз.
 */
export async function paletteFromUrl(url: string): Promise<AmbientPalette | null> {
  const key = typeof url === 'string' ? url.trim() : ''
  if (!key) return null

  if (cache.has(key)) return cache.get(key) ?? null

  const running = pending.get(key)
  if (running) return running

  const task = decodePalette(key)
    .then((palette) => {
      remember(key, palette)
      return palette
    })
    .catch(() => null)

  pending.set(key, task)
  try {
    return await task
  } finally {
    pending.delete(key)
  }
}

/**
 * Поставить CSS-переменные `--ambient-a/b/c` и класс `ambient-on` на `<html>`.
 * `null` — выключить подсветку (то же, что `clearPalette`).
 */
export function applyPalette(palette: AmbientPalette | null): void {
  if (!palette) {
    clearPalette()
    return
  }
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty('--ambient-a', palette.a)
  root.style.setProperty('--ambient-b', palette.b)
  root.style.setProperty('--ambient-c', palette.c)
  // G7: акцент текущего трека — палитра, подмешанная к фирменным цветам,
  // иначе на тёмной обложке акцент терял контраст.
  root.style.setProperty('--accent-track', mixWithBrand(palette.a, [55, 214, 207], 0.45))
  root.style.setProperty('--accent-track-2', mixWithBrand(palette.b, [111, 140, 255], 0.45))
  root.classList.add('ambient-on')
}

/** "r,g,b" палитры → смешение с фирменным цветом (t — доля фирменного). */
function mixWithBrand(pair: string, brand: [number, number, number], t: number): string {
  const parts = pair.split(',').map((part) => Number(part.trim()))
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return brand.join(',')
  const fix = (n: number): number => Math.min(255, Math.max(0, Math.round(n)))
  return [
    fix(parts[0] * (1 - t) + brand[0] * t),
    fix(parts[1] * (1 - t) + brand[1] * t),
    fix(parts[2] * (1 - t) + brand[2] * t)
  ].join(',')
}

/** Снять класс и переменные: `html:not(.ambient-on)` не рисует ни одного слоя. */
export function clearPalette(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.remove('ambient-on')
  root.style.removeProperty('--ambient-a')
  root.style.removeProperty('--ambient-b')
  root.style.removeProperty('--ambient-c')
  root.style.removeProperty('--accent-track')
  root.style.removeProperty('--accent-track-2')
}

/** Только для тестов: очищает кэш палитр и «в полёте». */
export function resetAmbientCacheForTests(): void {
  cache.clear()
  pending.clear()
}
