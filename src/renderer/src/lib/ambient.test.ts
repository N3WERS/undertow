import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPalette,
  clearPalette,
  paletteFromPixels,
  paletteFromUrl,
  resetAmbientCacheForTests,
  type AmbientPalette
} from './ambient.ts'

const CHANNEL = /^\d{1,3},\d{1,3},\d{1,3}$/

function makePixels(
  width: number,
  height: number,
  paint: (index: number) => [number, number, number, number?]
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const [r, g, b, a = 255] = paint(i)
    pixels[i * 4] = r
    pixels[i * 4 + 1] = g
    pixels[i * 4 + 2] = b
    pixels[i * 4 + 3] = a
  }
  return pixels
}

function solid(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  return makePixels(width, height, () => [r, g, b])
}

function channels(css: string): [number, number, number] {
  const [r, g, b] = css.split(',').map((part) => Number(part))
  return [r, g, b]
}

function colorLuma(css: string): number {
  const [r, g, b] = channels(css)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function colorHue(css: string): number {
  const [r, g, b] = channels(css)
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

function hueGap(a: string, b: string): number {
  const diff = Math.abs(colorHue(a) - colorHue(b)) % 360
  return diff > 180 ? 360 - diff : diff
}

function assertValidPalette(palette: AmbientPalette): void {
  for (const color of [palette.a, palette.b, palette.c]) {
    assert.match(color, CHANNEL)
    const [r, g, b] = channels(color)
    assert.ok(r >= 0 && r <= 255, `канал r вне диапазона: ${color}`)
    assert.ok(g >= 0 && g <= 255, `канал g вне диапазона: ${color}`)
    assert.ok(b >= 0 && b <= 255, `канал b вне диапазона: ${color}`)
  }
}

beforeEach(() => {
  resetAmbientCacheForTests()
})

describe('paletteFromPixels', () => {
  it('почти чёрная обложка не даёт палитры', () => {
    const pixels = makePixels(8, 8, (i) => (i % 3 === 0 ? [4, 5, 8] : [12, 10, 16]))
    assert.equal(paletteFromPixels(pixels, 8, 8), null)
  })

  it('пересвеченная и серо-бежевая обложка — тоже null', () => {
    const white = solid(8, 8, 244, 244, 246)
    const beige = solid(8, 8, 238, 232, 220)
    const mixed = makePixels(8, 8, (i) => (i % 2 === 0 ? [241, 240, 238] : [236, 233, 225]))
    assert.equal(paletteFromPixels(white, 8, 8), null)
    assert.equal(paletteFromPixels(beige, 8, 8), null)
    assert.equal(paletteFromPixels(mixed, 8, 8), null)
  })

  it('серый шум без оттенка — null, даже если яркость в норме', () => {
    // детерминированный «шум»: каналы совпадают, насыщенность нулевая
    const gray = makePixels(16, 16, (i) => {
      const v = 40 + ((i * 37) % 160)
      return [v, v, v]
    })
    assert.equal(paletteFromPixels(gray, 16, 16), null)
  })

  it('тёмная, но цветная обложка поднимает яркость под тёмную тему', () => {
    const pixels = solid(8, 8, 18, 60, 40)
    const palette = paletteFromPixels(pixels, 8, 8)
    assert.ok(palette)
    assertValidPalette(palette)
    // исходный цвет тёмный; после нормализации все три цвета видны
    for (const color of [palette.a, palette.b, palette.c]) {
      const lum = colorLuma(color)
      assert.ok(lum >= 85, `цвет остался тёмным: ${color} (luma ${lum.toFixed(1)})`)
      assert.ok(lum <= 220, `цвет пересвечен: ${color}`)
    }
  })

  it('из двух разных цветов берёт оба оттенка', () => {
    const pixels = makePixels(16, 16, (i) => (i % 2 === 0 ? [220, 60, 60] : [60, 80, 220]))
    const palette = paletteFromPixels(pixels, 16, 16)
    assert.ok(palette)
    assertValidPalette(palette)
    assert.ok(hueGap(palette.a, palette.b) >= 60, 'ведущие цвета должны быть разными оттенками')
  })

  it('три цвета обложки остаются различимыми', () => {
    const pixels = makePixels(12, 12, (i) => {
      const band = i % 3
      return band === 0 ? [230, 50, 50] : band === 1 ? [40, 220, 80] : [50, 90, 230]
    })
    const palette = paletteFromPixels(pixels, 12, 12)
    assert.ok(palette)
    assertValidPalette(palette)
    const colors = [palette.a, palette.b, palette.c]
    for (let i = 0; i < colors.length; i++) {
      for (let j = i + 1; j < colors.length; j++) {
        assert.ok(
          hueGap(colors[i], colors[j]) >= 30,
          `цвета ${colors[i]} и ${colors[j]} слишком похожи`
        )
      }
    }
  })

  it('детерминизм: одинаковые пиксели → одинаковая палитра', () => {
    const paint = (i: number): [number, number, number] => {
      const r = 30 + ((i * 53) % 200)
      const g = 40 + ((i * 97) % 190)
      const b = 60 + ((i * 29) % 180)
      return [r, g, b]
    }
    const clamped = makePixels(24, 24, paint)
    const plain = new Uint8Array(clamped)
    const first = paletteFromPixels(clamped, 24, 24)
    const second = paletteFromPixels(clamped, 24, 24)
    const third = paletteFromPixels(plain, 24, 24)
    assert.ok(first)
    assert.deepEqual(first, second)
    assert.deepEqual(first, third)
  })

  it('пустые и битые пиксели — null, без исключений', () => {
    assert.equal(paletteFromPixels(new Uint8ClampedArray(0), 0, 0), null)
    assert.equal(paletteFromPixels(new Uint8ClampedArray(0), 8, 8), null)
    // буфер меньше, чем width*height*4
    assert.equal(paletteFromPixels(new Uint8ClampedArray(10), 8, 8), null)
    // дробные размеры и отрицательная высота
    assert.equal(paletteFromPixels(solid(4, 4, 200, 60, 60), 4.5, 4), null)
    assert.equal(paletteFromPixels(solid(4, 4, 200, 60, 60), 4, -4), null)
  })
})

describe('paletteFromUrl и apply/clear', () => {
  it('без префлоада/декодера возвращает null и не бросает', async () => {
    assert.equal(await paletteFromUrl(''), null)
    assert.equal(await paletteFromUrl('   '), null)
    // в node нет window.undertow — мост недоступен, но исключения быть не должно
    assert.equal(await paletteFromUrl('https://example.com/cover.jpg'), null)
  })

  it('applyPalette/clearPalette в среде без document — no-op без исключений', () => {
    const palette: AmbientPalette = { a: '55,214,207', b: '141,124,246', c: '37,84,178' }
    assert.doesNotThrow(() => applyPalette(palette))
    assert.doesNotThrow(() => applyPalette(null))
    assert.doesNotThrow(() => clearPalette())
  })
})
