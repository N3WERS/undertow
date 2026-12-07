/**
 * Тесты чистой раскладки «Карты музыки» (идея 9).
 *
 * Держим их рядом с кодом, без DOM и Electron: layoutGraph — обычная функция.
 * Главное, что проверяем: детерминизм (карта не должна «прыгать» между
 * перерисовками), диапазон [0..1], отсутствие NaN и то, что узлы не
 * схлопываются в одну точку даже на разреженном графе.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { layoutGraph } from './mapLayout.ts'

interface Graph {
  nodes: { id: string; weight: number }[]
  edges: [string, string][]
}

/** Кластерный граф: несколько «жанровых» групп плюс связи между ними. */
function clusteredGraph(size: number, clusters = 4): Graph {
  const nodes: { id: string; weight: number }[] = []
  for (let i = 0; i < size; i++) {
    nodes.push({ id: `artist-${i}`, weight: 1 + ((i * 7) % 11) })
  }
  const edges: [string, string][] = []
  for (let i = 0; i < size; i++) {
    const cluster = i % clusters
    for (let step = 1; step <= 2; step++) {
      const next = i + step * clusters
      if (next < size) edges.push([`artist-${i}`, `artist-${next}`])
    }
    // перемычка между кластерами: карта не распадается на острова
    if (i % 9 === 0 && i + clusters * 2 + 1 < size) {
      edges.push([`artist-${i}`, `artist-${(i + clusters * 2 + 1) % size}`])
    }
    // первая группа «дружит» с последней
    if (cluster === 0 && i + size - 1 < size && size > 3) {
      edges.push([`artist-${i}`, `artist-${size - 1}`])
    }
  }
  return { nodes, edges }
}

function assertInRange(points: { x: number; y: number }[]): void {
  for (const point of points) {
    assert.ok(Number.isFinite(point.x), `x не число: ${point.x}`)
    assert.ok(Number.isFinite(point.y), `y не число: ${point.y}`)
    assert.ok(point.x >= 0 && point.x <= 1, `x вне [0..1]: ${point.x}`)
    assert.ok(point.y >= 0 && point.y <= 1, `y вне [0..1]: ${point.y}`)
  }
}

function pairwiseMin(points: { x: number; y: number }[]): number {
  let min = Number.POSITIVE_INFINITY
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const distance = Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y)
      if (distance < min) min = distance
    }
  }
  return min
}

function spread(points: { x: number; y: number }[]): { x: number; y: number } {
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  return { x: Math.max(...xs) - Math.min(...xs), y: Math.max(...ys) - Math.min(...ys) }
}

describe('layoutGraph', () => {
  it('пустой граф даёт пустой массив', () => {
    assert.deepEqual(layoutGraph([], []), [])
  })

  it('детерминизм: один seed — одинаковые координаты', () => {
    const { nodes, edges } = clusteredGraph(48)
    const first = layoutGraph(nodes, edges, { seed: 1234 })
    const second = layoutGraph(nodes, edges, { seed: 1234 })
    assert.deepEqual(first, second)
    assert.equal(first.length, nodes.length)
  })

  it('другой seed даёт другую раскладку', () => {
    const { nodes, edges } = clusteredGraph(30)
    const first = layoutGraph(nodes, edges, { seed: 1 })
    const second = layoutGraph(nodes, edges, { seed: 2 })
    assert.notDeepEqual(first, second)
  })

  it('все точки лежат в [0..1] и не содержат NaN', () => {
    const { nodes, edges } = clusteredGraph(120, 5)
    const points = layoutGraph(nodes, edges)
    assert.equal(points.length, nodes.length)
    assertInRange(points)
    for (const point of points) {
      assert.equal(typeof point.id, 'string')
    }
  })

  it('узлы не схлопываются в одну точку', () => {
    const { nodes, edges } = clusteredGraph(60)
    const points = layoutGraph(nodes, edges)
    const bounds = spread(points)
    assert.ok(bounds.x > 0.5, `разброс по x слишком мал: ${bounds.x}`)
    assert.ok(pairwiseMin(points) > 0.005, `минимальная дистанция: ${pairwiseMin(points)}`)
    const unique = new Set(points.map((point) => `${point.x.toFixed(3)}:${point.y.toFixed(3)}`))
    assert.equal(unique.size, points.length, 'позиции должны быть различимы')
  })

  it('изолированные узлы получают позиции по кольцу', () => {
    const nodes: { id: string; weight: number }[] = []
    const edges: [string, string][] = []
    for (let i = 0; i < 24; i++) nodes.push({ id: `n-${i}`, weight: 1 + (i % 5) })
    for (let i = 0; i < 24; i += 4) {
      edges.push([`n-${i}`, `n-${i + 1}`], [`n-${i + 1}`, `n-${i + 2}`], [`n-${i + 2}`, `n-${i + 3}`])
    }
    const isolatedNames = ['один', 'два', 'три', 'четыре', 'пять', 'шесть']
    for (const [index, name] of isolatedNames.entries()) nodes.push({ id: name, weight: index + 1 })

    const points = layoutGraph(nodes, edges)
    assert.equal(points.length, nodes.length)
    assertInRange(points)

    const byId = new Map(points.map((point) => [point.id, point]))
    const isolatedPoints = isolatedNames.map((name) => byId.get(name)!)
    for (const point of isolatedPoints) {
      assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y))
      // Кольцо вокруг облака: изолированные стоят дальше от центра, чем ядро.
      const distance = Math.hypot(point.x - 0.5, point.y - 0.5)
      assert.ok(distance > 0.4, `изолированный узел слишком близко к центру: ${distance}`)
    }
    assert.ok(pairwiseMin(isolatedPoints) > 0.02, 'изолированные не должны стоять друг на друге')
  })

  it('граф без рёбер тоже раскладывается', () => {
    const nodes = Array.from({ length: 25 }, (_, i) => ({ id: `solo-${i}`, weight: 1 + (i % 4) }))
    const points = layoutGraph(nodes, [])
    assert.equal(points.length, 25)
    assertInRange(points)
    const bounds = spread(points)
    assert.ok(Math.max(bounds.x, bounds.y) > 0.5)
    assert.ok(pairwiseMin(points) > 0.01)
    // тяжёлые узлы ближе к центру спирали, чем лёгкие: solo-3 весит 4, solo-8 — 1
    const heavy = points.find((point) => point.id === 'solo-3')!
    const light = points.find((point) => point.id === 'solo-8')!
    const heavyDistance = Math.hypot(heavy.x - 0.5, heavy.y - 0.5)
    const lightDistance = Math.hypot(light.x - 0.5, light.y - 0.5)
    assert.ok(lightDistance > heavyDistance, 'лёгкие узлы должны быть дальше от центра')
  })

  it('одиночный узел стоит по центру', () => {
    const points = layoutGraph([{ id: 'one', weight: 3 }], [])
    assert.deepEqual(points, [{ id: 'one', x: 0.5, y: 0.5 }])
  })

  it('рёбра на неизвестные id, петли и дубликаты игнорируются', () => {
    const nodes = [
      { id: 'a', weight: 1 },
      { id: 'b', weight: 2 },
      { id: 'c', weight: 3 }
    ]
    const edges: [string, string][] = [
      ['a', 'a'],
      ['a', 'b'],
      ['b', 'a'],
      ['a', 'нет-такого']
    ]
    const points = layoutGraph(nodes, edges)
    assert.equal(points.length, 3)
    assertInRange(points)
  })

  it('вес не ломает раскладку: нулевые и отрицательные веса допустимы', () => {
    const nodes = [
      { id: 'a', weight: 0 },
      { id: 'b', weight: -5 },
      { id: 'c', weight: Number.NaN }
    ]
    const points = layoutGraph(nodes, [['a', 'b']])
    assert.equal(points.length, 3)
    assertInRange(points)
  })

  it('большой граф (600 узлов) раскладывается за разумное время', () => {
    const { nodes, edges } = clusteredGraph(600, 6)
    const startedAt = Date.now()
    const points = layoutGraph(nodes, edges)
    const elapsed = Date.now() - startedAt
    assert.equal(points.length, 600)
    assertInRange(points)
    // Нижняя граница для CI: 600 узлов не должны внезапно стать O(n²) на минуту.
    assert.ok(elapsed < 3000, `раскладка 600 узлов заняла ${elapsed} мс`)
  })
})
