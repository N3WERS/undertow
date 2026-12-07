/**
 * Идея 9: «Карта музыки» — детерминированная раскладка графа артистов.
 *
 * Main отдаёт только граф (узлы-артисты и рёбра «общий жанр / один плейлист»),
 * координаты считает рендерер: так алгоритм можно менять без перезапуска main и
 * покрывать тестами. Модуль чистый — без DOM и без глобального состояния, кроме
 * seed-потока RNG, который выставляется в начале каждого расчёта.
 *
 * Алгоритм:
 *  1. узлы, у которых есть рёбра, раскладываются force-directed симуляцией:
 *     отталкивание по пространственной сетке (без O(n²) на больших графах),
 *     пружины по рёбрам и слабое притяжение к центру; вес артиста — «масса»:
 *     частые артисты смещаются меньше;
 *  2. изолированные узлы не участвуют в симуляции: они встают кольцом вокруг
 *     основного облака, а если рёбер нет совсем — спиралью «подсолнуха»;
 *  3. результат нормализуется в квадрат [0..1] с полями, слишком близкие пары
 *     расталкиваются, чтобы узлы не схлопывались в одну точку.
 *
 * Детерминизм: одинаковый граф + seed → одинаковые координаты. Поэтому карта
 * не «прыгает» между перерисовками и тесты могут сравнивать массивы целиком.
 */
import { random, seedRandom } from '../../../shared/rng'

/** Точка раскладки: координаты в единичном квадрате [0..1] × [0..1]. */
export interface MapPoint {
  id: string
  x: number
  y: number
}

/** Опции раскладки. Обе необязательны — значения по умолчанию стабильны. */
export interface LayoutGraphOptions {
  /** Число итераций симуляции (по умолчанию 140). */
  iterations?: number
  /** Seed детерминированного RNG (по умолчанию фиксированный). */
  seed?: number
}

const DEFAULT_ITERATIONS = 140
const DEFAULT_SEED = 20_260_209
/** Предел числа итераций: больше — только трата времени, карта не меняется. */
const MAX_ITERATIONS = 400
/** Мягкая граница мира симуляции: удерживает точки от разлёта. */
const WORLD_LIMIT = 2
/** Отступ от края карты после нормализации. */
const PAD = 0.02
/** Угол золотого сечения — равномерная спираль без «лучей». */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
/** Радиус кольца изолированных узлов вокруг основного облака. */
const RING_RADIUS = 0.45
/** Ширина полосы, если изолированных узлов хватает на несколько колец. */
const RING_BAND = 0.045
/** Сколько изолированных узлов максимум ставим на одно кольцо. */
const RING_CAPACITY = 48
/** Минимальный квадрат расстояния, ниже которого направление считается «нулевым». */
const MIN_GAP = 1e-9

interface SimResult {
  xs: Float64Array
  ys: Float64Array
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

/** Детерминированный 32-битный хеш пары индексов → угол в [0, 2π). */
function pairAngle(i: number, j: number): number {
  let hash = Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(j + 1, 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d)
  hash ^= hash >>> 12
  return ((hash >>> 0) / 4_294_967_296) * Math.PI * 2
}

/**
 * Force-directed симуляция только для связной части графа.
 * Координаты живут вокруг нуля (не в [0..1]) — нормализуем их в конце.
 */
function simulate(
  connected: number[],
  weights: number[],
  adjacency: number[][],
  iterations: number,
  seed: number
): SimResult {
  const m = connected.length
  const xs = new Float64Array(m)
  const ys = new Float64Array(m)
  if (m === 0) return { xs, ys }

  // Масса растёт логарифмически: частый артист двигается меньше, но не «прилипает».
  const invMass = new Float64Array(m)
  for (let i = 0; i < m; i++) {
    const weight = weights[connected[i]]
    const mass = 1 + Math.log1p(Math.max(0, weight - 1)) / 2.5
    invMass[i] = 1 / mass
  }

  // Стартовая раскладка: детерминированный «диск» — не точка и не идеальная
  // окружность, иначе симуляция застревает в симметричных конфигурациях.
  seedRandom(seed)
  for (let i = 0; i < m; i++) {
    const angle = random() * Math.PI * 2
    const radius = 0.38 * Math.sqrt(random())
    xs[i] = Math.cos(angle) * radius
    ys[i] = Math.sin(angle) * radius
  }
  if (m === 1 || iterations <= 0) return { xs, ys }

  // Локальные индексы и пары рёбер: каждая пружина должна сработать ровно раз.
  const localOf = new Map<number, number>()
  for (let i = 0; i < m; i++) localOf.set(connected[i], i)
  const pairs: [number, number][] = []
  for (let i = 0; i < m; i++) {
    const neighbours = adjacency[connected[i]]
    for (let b = 0; b < neighbours.length; b++) {
      const local = localOf.get(neighbours[b])
      if (local !== undefined && i < local) pairs.push([i, local])
    }
  }

  // k — «идеальная» дистанция, как в Fruchterman–Reingold: площадь 1 на n узлов.
  const k = 1 / Math.sqrt(m)
  const cutoff = 3 * k
  const cutoff2 = cutoff * cutoff
  const cell = cutoff
  const gravity = 0.018
  const temperature0 = 0.16

  const dispX = new Float64Array(m)
  const dispY = new Float64Array(m)
  const buckets = new Map<number, number[]>()

  for (let iteration = 0; iteration < iterations; iteration++) {
    dispX.fill(0)
    dispY.fill(0)

    // Пространственная сетка: отталкивание считаем только для соседей 3×3.
    buckets.clear()
    for (let i = 0; i < m; i++) {
      const gx = Math.floor(xs[i] / cell)
      const gy = Math.floor(ys[i] / cell)
      const key = (gx + 4096) * 8192 + (gy + 4096)
      const bucket = buckets.get(key)
      if (bucket) bucket.push(i)
      else buckets.set(key, [i])
    }

    for (let i = 0; i < m; i++) {
      const gx = Math.floor(xs[i] / cell)
      const gy = Math.floor(ys[i] / cell)
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = buckets.get((gx + ox + 4096) * 8192 + (gy + oy + 4096))
          if (!bucket) continue
          for (let b = 0; b < bucket.length; b++) {
            const j = bucket[b]
            if (j <= i) continue
            let dx = xs[i] - xs[j]
            let dy = ys[i] - ys[j]
            let d2 = dx * dx + dy * dy
            if (d2 > cutoff2) continue
            if (d2 < MIN_GAP) {
              // Точки совпали: направление берём из индексов, чтобы результат
              // оставался детерминированным.
              const angle = pairAngle(i, j)
              dx = Math.cos(angle) * 1e-3
              dy = Math.sin(angle) * 1e-3
              d2 = 1e-6
            }
            const share = (0.5 * k * k) / d2
            dispX[i] += dx * share * invMass[i]
            dispY[i] += dy * share * invMass[i]
            dispX[j] -= dx * share * invMass[j]
            dispY[j] -= dy * share * invMass[j]
          }
        }
      }
    }

    // Пружины по рёбрам: чем дальше, тем сильнее тянет.
    for (let p = 0; p < pairs.length; p++) {
      const a = pairs[p][0]
      const b = pairs[p][1]
      const dx = xs[b] - xs[a]
      const dy = ys[b] - ys[a]
      const distance = Math.sqrt(dx * dx + dy * dy) + 1e-9
      const factor = (0.5 * distance) / k
      dispX[a] += dx * factor * invMass[a]
      dispY[a] += dy * factor * invMass[a]
      dispX[b] -= dx * factor * invMass[b]
      dispY[b] -= dy * factor * invMass[b]
    }

    // Слабое притяжение к центру не даёт одиноким «хвостам» улететь далеко.
    for (let i = 0; i < m; i++) {
      dispX[i] -= xs[i] * gravity
      dispY[i] -= ys[i] * gravity
    }

    // Температура линейно падает: в начале — быстрые перестановки, в конце — доводка.
    const temperature = Math.max(0.0015, temperature0 * (1 - iteration / iterations))
    for (let i = 0; i < m; i++) {
      const length = Math.sqrt(dispX[i] * dispX[i] + dispY[i] * dispY[i])
      if (!Number.isFinite(length)) {
        dispX[i] = 0
        dispY[i] = 0
        continue
      }
      const shorten = length > temperature ? temperature / length : 1
      xs[i] = clamp(xs[i] + dispX[i] * shorten, -WORLD_LIMIT, WORLD_LIMIT)
      ys[i] = clamp(ys[i] + dispY[i] * shorten, -WORLD_LIMIT, WORLD_LIMIT)
    }
  }

  return { xs, ys }
}

/**
 * Расталкивает пары ближе minSep. Нужен после нормализации: если симуляция
 * свела две точки почти в одну, масштабирование не увеличит зазор.
 */
function separate(
  pointX: Float64Array,
  pointY: Float64Array,
  connected: number[],
  minSep: number,
  lo: number,
  hi: number
): void {
  const m = connected.length
  for (let pass = 0; pass < 3; pass++) {
    let moved = false
    for (let i = 0; i < m; i++) {
      const gi = connected[i]
      for (let j = i + 1; j < m; j++) {
        const gj = connected[j]
        const dx = pointX[gi] - pointX[gj]
        const dy = pointY[gi] - pointY[gj]
        const distance = Math.sqrt(dx * dx + dy * dy)
        if (distance >= minSep) continue
        moved = true
        let ux: number
        let uy: number
        if (distance > 1e-9) {
          ux = dx / distance
          uy = dy / distance
        } else {
          const angle = pairAngle(i, j)
          ux = Math.cos(angle)
          uy = Math.sin(angle)
        }
        const push = (minSep - Math.min(distance, minSep)) / 2
        pointX[gi] = clamp(pointX[gi] + ux * push, lo, hi)
        pointY[gi] = clamp(pointY[gi] + uy * push, lo, hi)
        pointX[gj] = clamp(pointX[gj] - ux * push, lo, hi)
        pointY[gj] = clamp(pointY[gj] - uy * push, lo, hi)
      }
    }
    if (!moved) break
  }
}

/**
 * Детерминированная force-directed раскладка в квадрате [0..1] × [0..1].
 *
 * @param nodes узлы графа: id артиста и его вес (сколько раз встречается в библиотеке)
 * @param edges пары id; рёбра с неизвестными id, петли и дубликаты игнорируются
 * @param opts iterations (по умолчанию 140) и seed (фиксированный по умолчанию)
 */
export function layoutGraph(
  nodes: { id: string; weight: number }[],
  edges: [string, string][],
  opts: { iterations?: number; seed?: number } = {}
): MapPoint[] {
  // 1. Уникальные узлы в порядке первого появления: id — ключ карты.
  const ids: string[] = []
  const weights: number[] = []
  const seen = new Set<string>()
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const id = typeof node?.id === 'string' ? node.id : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    weights.push(Math.max(0.0001, finiteOr(node.weight, 1)))
  }
  const n = ids.length
  if (n === 0) return []

  // 2. Рёбра в индексы: без петель, дубликатов и ссылок на выброшенные узлы.
  const indexOf = new Map<string, number>()
  for (let i = 0; i < n; i++) indexOf.set(ids[i], i)
  const adjacency: number[][] = []
  for (let i = 0; i < n; i++) adjacency.push([])
  const seenEdges = new Set<number>()
  for (let e = 0; e < edges.length; e++) {
    const edge = edges[e]
    if (!Array.isArray(edge) || edge.length < 2) continue
    const a = indexOf.get(edge[0])
    const b = indexOf.get(edge[1])
    if (a === undefined || b === undefined || a === b) continue
    const key = a < b ? a * 1_000_003 + b : b * 1_000_003 + a
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    adjacency[a].push(b)
    adjacency[b].push(a)
  }

  const connected: number[] = []
  const isolated: number[] = []
  for (let i = 0; i < n; i++) {
    if (adjacency[i].length > 0) connected.push(i)
    else isolated.push(i)
  }

  // 3. Симуляция связной части.
  const seed = finiteOr(opts.seed ?? DEFAULT_SEED, DEFAULT_SEED)
  const iterations = clamp(Math.round(finiteOr(opts.iterations ?? DEFAULT_ITERATIONS, DEFAULT_ITERATIONS)), 0, MAX_ITERATIONS)
  const sim = simulate(connected, weights, adjacency, iterations, seed)

  const pointX = new Float64Array(n)
  const pointY = new Float64Array(n)
  const m = connected.length

  // 4. Нормализация связной части: чем больше изолированных, тем компактнее
  //    облако, чтобы кольцо вокруг него не пересекалось с узлами.
  const hasIsolated = isolated.length > 0
  const lo = hasIsolated ? 0.18 : 0.06
  const hi = hasIsolated ? 0.82 : 0.94
  if (m > 0) {
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (let i = 0; i < m; i++) {
      if (sim.xs[i] < minX) minX = sim.xs[i]
      if (sim.xs[i] > maxX) maxX = sim.xs[i]
      if (sim.ys[i] < minY) minY = sim.ys[i]
      if (sim.ys[i] > maxY) maxY = sim.ys[i]
    }
    const spanX = maxX - minX
    const spanY = maxY - minY
    // Минимальный зазор в единичных координатах: ~9px на карте шириной 800px.
    const minSep = Math.min(0.028, 0.34 / Math.sqrt(m))
    const usable = Math.max(0.02, hi - lo - 2 * minSep)

    if (spanX < 1e-4 && spanY < 1e-4) {
      // Крайний случай: все точки сошлись в одну — раскладываем микро-кругом.
      const radius = m === 1 ? 0 : Math.min(0.3, 0.05 * Math.sqrt(m))
      for (let i = 0; i < m; i++) {
        const angle = i * GOLDEN_ANGLE
        pointX[connected[i]] = 0.5 + Math.cos(angle) * radius
        pointY[connected[i]] = 0.5 + Math.sin(angle) * radius
      }
    } else {
      // Сохраняем пропорции облака: одинаковый масштаб по осям, центрирование в 0.5.
      const scaleX = spanX > 1e-4 ? usable / spanX : Number.POSITIVE_INFINITY
      const scaleY = spanY > 1e-4 ? usable / spanY : Number.POSITIVE_INFINITY
      const scale = Math.min(scaleX, scaleY)
      const midX = (minX + maxX) / 2
      const midY = (minY + maxY) / 2
      for (let i = 0; i < m; i++) {
        pointX[connected[i]] = 0.5 + (sim.xs[i] - midX) * scale
        pointY[connected[i]] = 0.5 + (sim.ys[i] - midY) * scale
      }
    }

    separate(pointX, pointY, connected, minSep, lo, hi)
    for (let i = 0; i < m; i++) {
      const global = connected[i]
      pointX[global] = clamp(pointX[global], lo, hi)
      pointY[global] = clamp(pointY[global], lo, hi)
    }
  }

  // 5. Изолированные узлы.
  if (m === 0) {
    // Рёбер нет совсем — «подсолнух»: тяжёлые артисты ближе к центру.
    const order: number[] = []
    for (let i = 0; i < n; i++) order.push(i)
    order.sort((a, b) => weights[b] - weights[a] || ids[a].localeCompare(ids[b]))
    for (let rank = 0; rank < n; rank++) {
      const index = order[rank]
      if (n === 1) {
        pointX[index] = 0.5
        pointY[index] = 0.5
        continue
      }
      const radius = 0.45 * Math.sqrt((rank + 0.5) / n)
      const angle = rank * GOLDEN_ANGLE
      pointX[index] = clamp(0.5 + Math.cos(angle) * radius, PAD, 1 - PAD)
      pointY[index] = clamp(0.5 + Math.sin(angle) * radius, PAD, 1 - PAD)
    }
  } else if (hasIsolated) {
    // Кольца вокруг облака; соседние кольца смещены на полшага.
    const count = isolated.length
    const rings = Math.max(1, Math.ceil(count / RING_CAPACITY))
    for (let k = 0; k < count; k++) {
      const ring = Math.floor(k / RING_CAPACITY)
      const ringStart = ring * RING_CAPACITY
      const inRing = Math.min(RING_CAPACITY, count - ringStart)
      const slot = k - ringStart
      const radius = rings > 1 ? RING_RADIUS + RING_BAND * (ring / (rings - 1)) : RING_RADIUS
      const phase = ring % 2 === 0 ? 0 : Math.PI / Math.max(1, inRing)
      const angle = phase + (slot / inRing) * Math.PI * 2
      const index = isolated[k]
      pointX[index] = clamp(0.5 + Math.cos(angle) * radius, PAD, 1 - PAD)
      pointY[index] = clamp(0.5 + Math.sin(angle) * radius, PAD, 1 - PAD)
    }
  }

  // 6. Возвращаем точки в порядке узлов на входе (после дедупликации).
  const points: MapPoint[] = []
  for (let i = 0; i < n; i++) {
    points.push({ id: ids[i], x: pointX[i], y: pointY[i] })
  }
  return points
}
