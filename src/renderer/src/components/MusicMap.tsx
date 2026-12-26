/**
 * Идея 9: «Карта музыки» — 2D-карта артистов из библиотеки.
 *
 * Рисуем на canvas, а не DOM-элементами: карта может содержать до 900 узлов и
 * тысячи рёбер, и 900 div-ов с подписями убили бы прокрутку и анимации.
 * Layout считается один раз на данные (mapLayout, чистые функции), а сам рендер
 * идёт только по rAF и только при изменениях — постоянного цикла кадров нет.
 *
 * Взаимодействия:
 *  • колесо — зум к курсору, перетаскивание — панорама, двойной клик — сброс;
 *  • поиск по имени подсвечивает найденных и центрирует камеру на первом;
 *  • клик по узлу открывает панель с жанрами, весом и действиями;
 *  • hover — подпись в подсказке и «pointer» над узлом.
 *
 * Состояния экрана: скелетон карты, пустое состояние с повтором, баннер ошибки.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JSX, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import type { MusicMap, MusicMapNode } from '../../../shared/types'
import { layoutGraph } from '../lib/mapLayout'
import type { MapPoint } from '../lib/mapLayout'
import { IconMap, IconSearch, IconX } from './Icons'

export interface MusicMapProps {
  data: MusicMap | null
  loading: boolean
  error?: string | null
  onRetry: () => void
  onOpenArtist: (node: MusicMapNode) => void
  onStartFlow: (node: MusicMapNode) => void
}

interface ViewState {
  zoom: number
  panX: number
  panY: number
}

interface HoverState {
  id: string
  x: number
  y: number
}

interface DragState {
  pointerId: number
  lastX: number
  lastY: number
  moved: boolean
}

interface MapItem {
  point: MapPoint
  node: MusicMapNode
}

const EMPTY_NODES: MusicMapNode[] = []
const EMPTY_POINTS: MapPoint[] = []
const MIN_ZOOM = 0.55
const MAX_ZOOM = 6
/** Какую долю меньшей стороны занимает карта при zoom = 1. */
const MAP_FILL = 0.86
/** «Палитра по жанру»: цвета взяты из переменных flow.css и общей темы. */
const GENRE_COLORS = ['#37d6cf', '#6f8cff', '#8d7cf6', '#5eead4', '#a99bff', '#ff9b73', '#7ceee6']
const NEUTRAL_COLOR = '#8fa3bb'
const LABEL_FONT = '600 11px Inter, "Segoe UI", system-ui, sans-serif'
/** Сколько подписей рисуем при разном зуме: иначе карта превращается в кашу. */
const LABEL_LIMITS = { far: 18, mid: 44, near: 80 }
/** Детерминированные точки для скелетона: не зависим от Math.random. */
const SKELETON_DOTS = Array.from({ length: 30 }, (_, index) => ({
  left: 6 + ((index * 37 + 11) % 88),
  top: 8 + ((index * 53 + 7) % 80),
  size: 5 + (index % 5) * 2.2,
  delay: (index % 10) * 0.12
}))

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function baseScaleFor(width: number, height: number): number {
  return Math.max(1, Math.min(width, height)) * MAP_FILL
}

function hashString(value: string): number {
  let hash = 2_166_136_261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16_777_619)
  }
  return hash >>> 0
}

function nodeColor(node: MusicMapNode): string {
  if (node.liked) return '#37d6cf'
  const genre = node.genres[0]
  if (!genre) return NEUTRAL_COLOR
  return GENRE_COLORS[hashString(genre) % GENRE_COLORS.length]
}

/** Радиус точки от веса: sqrt, чтобы «тяжёлые» не съедали карту. */
function nodeRadius(weight: number, maxWeight: number): number {
  if (!Number.isFinite(weight) || maxWeight <= 0) return 3
  const ratio = Math.sqrt(clamp(weight / maxWeight, 0, 1))
  return 2.6 + 6.4 * ratio
}

function normalizeQuery(value: string): string {
  return value.toLowerCase().replace(/ё/g, 'е').trim()
}

function plural(count: number, one: string, few: string, many: string): string {
  const abs = Math.abs(count) % 100
  const last = abs % 10
  if (abs > 10 && abs < 20) return many
  if (last === 1) return one
  if (last >= 2 && last <= 4) return few
  return many
}

export default function MusicMap({
  data,
  loading,
  error,
  onRetry,
  onOpenArtist,
  onStartFlow
}: MusicMapProps): JSX.Element {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const viewRef = useRef<ViewState>({ zoom: 1, panX: 0, panY: 0 })
  const sizeRef = useRef({ width: 0, height: 0 })
  const dragRef = useRef<DragState | null>(null)
  const frameRequestRef = useRef<number | null>(null)
  const drawRef = useRef<() => void>(() => undefined)

  const [size, setSize] = useState({ width: 0, height: 0 })
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hover, setHover] = useState<HoverState | null>(null)
  const [cursor, setCursor] = useState<'grab' | 'grabbing' | 'pointer'>('grab')
  sizeRef.current = size

  const nodes = data?.nodes ?? EMPTY_NODES

  const nodeById = useMemo(() => {
    const map = new Map<string, MusicMapNode>()
    for (const node of nodes) map.set(node.id, node)
    return map
  }, [nodes])

  // Раскладка считается только при смене данных: seed фиксирован, поэтому
  // повторный рендер не двигает карту.
  const points = useMemo(() => {
    if (!data || data.nodes.length === 0) return EMPTY_POINTS
    return layoutGraph(
      data.nodes.map((node) => ({ id: node.id, weight: node.weight })),
      data.edges
    )
  }, [data])

  const items = useMemo(() => {
    const list: MapItem[] = []
    for (const point of points) {
      const node = nodeById.get(point.id)
      if (node) list.push({ point, node })
    }
    return list
  }, [points, nodeById])

  const itemIndexById = useMemo(() => {
    const map = new Map<string, number>()
    items.forEach((item, index) => map.set(item.point.id, index))
    return map
  }, [items])

  const edgePairs = useMemo(() => {
    if (!data) return [] as [number, number][]
    const pairs: [number, number][] = []
    for (const [a, b] of data.edges) {
      const ia = itemIndexById.get(a)
      const ib = itemIndexById.get(b)
      if (ia !== undefined && ib !== undefined && ia !== ib) pairs.push([ia, ib])
    }
    return pairs
  }, [data, itemIndexById])

  const maxWeight = useMemo(() => {
    let max = 1
    for (const node of nodes) {
      if (Number.isFinite(node.weight) && node.weight > max) max = node.weight
    }
    return max
  }, [nodes])

  /** Порядок подписей: сначала самые весомые артисты. */
  const labelOrder = useMemo(() => {
    const order = items.map((item, index) => ({ index, weight: item.node.weight }))
    order.sort((a, b) => b.weight - a.weight)
    return order.slice(0, 140).map((entry) => entry.index)
  }, [items])

  const matches = useMemo(() => {
    const needle = normalizeQuery(query)
    if (!needle) return [] as MusicMapNode[]
    const found = nodes.filter((node) => normalizeQuery(node.name).includes(needle))
    found.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))
    return found
  }, [nodes, query])
  const matchIds = useMemo(() => new Set(matches.map((node) => node.id)), [matches])
  const firstMatch = matches[0] ?? null
  const firstMatchId = firstMatch?.id ?? null

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null
  const hoverNode = hover ? nodeById.get(hover.id) ?? null : null
  const hoverId = hover?.id ?? null

  const skeleton = !data && !error
  const failed = !data && Boolean(error)
  const showCanvas = items.length > 0

  const scheduleDraw = useCallback(() => {
    if (frameRequestRef.current !== null) return
    frameRequestRef.current = requestAnimationFrame(() => {
      frameRequestRef.current = null
      drawRef.current()
    })
  }, [])

  useEffect(() => {
    return () => {
      if (frameRequestRef.current !== null) cancelAnimationFrame(frameRequestRef.current)
      frameRequestRef.current = null
    }
  }, [])

  // Размер холста: ResizeObserver, потому что карта живёт в адаптивной странице.
  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const measure = (): void => {
      const rect = frame.getBoundingClientRect()
      const width = Math.max(1, Math.round(rect.width))
      const height = Math.max(1, Math.round(rect.height))
      setSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height }
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  // Новые данные — сбрасываем камеру и выбор: старые координаты уже неактуальны.
  useEffect(() => {
    viewRef.current = { zoom: 1, panX: 0, panY: 0 }
    setSelectedId(null)
    setHover(null)
    scheduleDraw()
  }, [data, scheduleDraw])

  useEffect(() => {
    if (selectedId && !nodeById.has(selectedId)) setSelectedId(null)
  }, [nodeById, selectedId])

  // Поиск: камера наводится на первого найденного, даже если он был за экраном.
  useEffect(() => {
    if (!firstMatchId) return
    const item = items.find((candidate) => candidate.point.id === firstMatchId)
    const { width, height } = sizeRef.current
    if (!item || width < 2 || height < 2) return
    const scale = baseScaleFor(width, height)
    const zoom = Math.max(1.25, viewRef.current.zoom)
    viewRef.current = {
      zoom,
      panX: -((item.point.x - 0.5) * scale * zoom),
      panY: -((item.point.y - 0.5) * scale * zoom)
    }
    scheduleDraw()
  }, [firstMatchId, items, scheduleDraw])

  // Рисуем только по запросу: при смене данных, размера, выбора, hover и поиска.
  useEffect(() => {
    scheduleDraw()
  }, [scheduleDraw, points, size, selectedId, hoverId, matchIds])

  const drawScene = (): void => {
    const canvas = canvasRef.current
    const { width, height } = size
    if (!canvas || width < 2 || height < 2) return
    const context = canvas.getContext('2d')
    if (!context) return

    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
    const pixelWidth = Math.round(width * dpr)
    const pixelHeight = Math.round(height * dpr)
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth
      canvas.height = pixelHeight
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.clearRect(0, 0, width, height)

    const view = viewRef.current
    const scale = baseScaleFor(width, height) * view.zoom
    const originX = width / 2 + view.panX
    const originY = height / 2 + view.panY
    const screenX = new Float32Array(items.length)
    const screenY = new Float32Array(items.length)
    for (let i = 0; i < items.length; i++) {
      screenX[i] = originX + (items[i].point.x - 0.5) * scale
      screenY[i] = originY + (items[i].point.y - 0.5) * scale
    }

    const searching = matchIds.size > 0
    const highlightedId = selectedId ?? hoverId
    const highlightedIndex = highlightedId !== null ? itemIndexById.get(highlightedId) ?? -1 : -1

    // --- глубина: мягкое свечение в центре карты, к краям — ночное море ---
    const depth = context.createRadialGradient(
      width * 0.5,
      height * 0.42,
      0,
      width * 0.5,
      height * 0.42,
      Math.max(width, height) * 0.8
    )
    depth.addColorStop(0, 'rgba(30, 92, 112, 0.13)')
    depth.addColorStop(0.5, 'rgba(16, 38, 58, 0.1)')
    depth.addColorStop(1, 'rgba(4, 7, 10, 0)')
    context.fillStyle = depth
    context.fillRect(0, 0, width, height)

    // --- рёбра-реки: слегка изогнутые линии; при поиске приглушаем ---
    // изгиб считаем на месте, без объектов на каждое ребро (карта рисуется часто)
    context.globalAlpha = searching ? 0.5 : 1
    context.lineWidth = 1
    context.strokeStyle = 'rgba(146, 166, 194, 0.13)'
    context.beginPath()
    for (const [a, b] of edgePairs) {
      const dx = screenX[b] - screenX[a]
      const dy = screenY[b] - screenY[a]
      const len = Math.hypot(dx, dy) || 1
      const bend = ((a * 7 + b * 13) % 7) / 7 - 0.5
      const offset = Math.min(14, len * 0.12) * bend
      context.moveTo(screenX[a], screenY[a])
      context.quadraticCurveTo(
        (screenX[a] + screenX[b]) / 2 - (dy / len) * offset,
        (screenY[a] + screenY[b]) / 2 + (dx / len) * offset,
        screenX[b],
        screenY[b]
      )
    }
    context.stroke()
    context.globalAlpha = 1

    if (highlightedIndex >= 0) {
      context.lineWidth = 1.6
      context.strokeStyle = 'rgba(55, 214, 207, 0.5)'
      context.beginPath()
      for (const [a, b] of edgePairs) {
        if (a !== highlightedIndex && b !== highlightedIndex) continue
        const dx = screenX[b] - screenX[a]
        const dy = screenY[b] - screenY[a]
        const len = Math.hypot(dx, dy) || 1
        const bend = ((a * 7 + b * 13) % 7) / 7 - 0.5
        const offset = Math.min(14, len * 0.12) * bend
        context.moveTo(screenX[a], screenY[a])
        context.quadraticCurveTo(
          (screenX[a] + screenX[b]) / 2 - (dy / len) * offset,
          (screenY[a] + screenY[b]) / 2 + (dx / len) * offset,
          screenX[b],
          screenY[b]
        )
      }
      context.stroke()
    }

    // --- «мели»: одно кольцо на все крупные узлы, одним путём ---
    const radiusBoost = Math.pow(view.zoom, 0.32)
    if (!searching) {
      context.beginPath()
      for (let i = 0; i < items.length; i++) {
        const radius = nodeRadius(items[i].node.weight, maxWeight) * radiusBoost
        if (radius > 2.2) {
          context.moveTo(screenX[i] + radius + 2.6, screenY[i])
          context.arc(screenX[i], screenY[i], radius + 2.6, 0, Math.PI * 2)
        }
      }
      context.strokeStyle = 'rgba(55, 214, 207, 0.075)'
      context.lineWidth = 1
      context.stroke()
    }

    // --- узлы ---
    for (let i = 0; i < items.length; i++) {
      const node = items[i].node
      const id = items[i].point.id
      const isSelected = id === selectedId
      const isHovered = id === hoverId
      const isMatch = searching && matchIds.has(id)
      const radius = nodeRadius(node.weight, maxWeight) * radiusBoost
      context.globalAlpha = searching && !isMatch ? 0.16 : 1

      // Выбранный/наведённый узел светится: свечение только для одной-двух точек,
      // поэтому shadowBlur не бьёт по производительности при сотнях узлов.
      if (isSelected || isHovered) {
        context.shadowColor = isSelected ? 'rgba(143, 245, 238, 0.8)' : 'rgba(55, 214, 207, 0.55)'
        context.shadowBlur = isSelected ? 16 : 10
      }
      context.beginPath()
      context.arc(
        screenX[i],
        screenY[i],
        isSelected ? radius + 2.5 : isHovered ? radius + 1.4 : radius,
        0,
        Math.PI * 2
      )
      context.fillStyle = nodeColor(node)
      context.fill()
      context.shadowBlur = 0
      context.shadowColor = 'transparent'

      // У любимых — светлое ядро: цвет остаётся бирюзовым, но точка «звенит».
      if (node.liked) {
        context.beginPath()
        context.arc(screenX[i], screenY[i], Math.max(1, radius * 0.4), 0, Math.PI * 2)
        context.fillStyle = 'rgba(234, 253, 251, 0.9)'
        context.fill()
      }

      if (isMatch) {
        context.beginPath()
        context.arc(screenX[i], screenY[i], radius + 4.5, 0, Math.PI * 2)
        context.strokeStyle = 'rgba(111, 140, 255, 0.9)'
        context.lineWidth = 1.5
        context.stroke()
      }

      if (isSelected || isHovered) {
        context.beginPath()
        context.arc(screenX[i], screenY[i], radius + 5, 0, Math.PI * 2)
        context.strokeStyle = isSelected ? 'rgba(255, 255, 255, 0.9)' : 'rgba(55, 214, 207, 0.7)'
        context.lineWidth = 1.4
        context.stroke()
      }
    }
    context.globalAlpha = 1

    // --- подписи: только крупные/при зуме, при hover и выборе — всегда ---
    context.font = LABEL_FONT
    context.textAlign = 'center'
    context.textBaseline = 'bottom'

    const drawLabel = (index: number, emphasis: boolean): void => {
      const node = items[index].node
      const x = screenX[index]
      const y = screenY[index]
      if (x < -80 || x > width + 80 || y < 0 || y > height + 24) return
      const radius = nodeRadius(node.weight, maxWeight) * radiusBoost
      const text = node.name.length > 26 ? `${node.name.slice(0, 25)}…` : node.name
      const labelY = y - radius - 5
      context.strokeStyle = 'rgba(7, 10, 14, 0.82)'
      context.lineWidth = 3
      context.strokeText(text, x, labelY)
      context.fillStyle = emphasis ? 'rgba(234, 253, 251, 0.98)' : 'rgba(216, 228, 240, 0.9)'
      context.fillText(text, x, labelY)
    }

    const forced: number[] = []
    for (const id of [hoverId, selectedId, firstMatchId]) {
      if (!id) continue
      const index = itemIndexById.get(id)
      if (index !== undefined && !forced.includes(index)) forced.push(index)
    }
    for (const index of forced) drawLabel(index, true)

    const labelLimit =
      view.zoom >= 2.4
        ? LABEL_LIMITS.near
        : view.zoom >= 1.6
          ? LABEL_LIMITS.mid
          : LABEL_LIMITS.far
    let labelsDrawn = 0
    for (const index of labelOrder) {
      if (labelsDrawn >= labelLimit) break
      if (forced.includes(index)) continue
      const node = items[index].node
      if (nodeRadius(node.weight, maxWeight) < 4.2 && view.zoom < 1.8) continue
      if (searching && !matchIds.has(node.id) && view.zoom < 1.6) continue
      drawLabel(index, false)
      labelsDrawn += 1
    }
  }
  // «Последняя версия» рендера для rAF: кадр всегда рисует актуальные данные.
  drawRef.current = drawScene

  const hitTest = useCallback(
    (localX: number, localY: number): string | null => {
      const { width, height } = sizeRef.current
      if (width < 2 || height < 2) return null
      const view = viewRef.current
      const scale = baseScaleFor(width, height) * view.zoom
      const originX = width / 2 + view.panX
      const originY = height / 2 + view.panY
      const radiusBoost = Math.pow(view.zoom, 0.32)
      let best: string | null = null
      let bestDistance = Number.POSITIVE_INFINITY
      for (const item of items) {
        const x = originX + (item.point.x - 0.5) * scale
        const y = originY + (item.point.y - 0.5) * scale
        const radius = Math.max(9, nodeRadius(item.node.weight, maxWeight) * radiusBoost + 6)
        const distance = Math.hypot(localX - x, localY - y)
        if (distance <= radius && distance < bestDistance) {
          bestDistance = distance
          best = item.point.id
        }
      }
      return best
    },
    [items, maxWeight]
  )

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false
    }
    setCursor('grabbing')
    setHover(null)
  }, [])

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const rect = event.currentTarget.getBoundingClientRect()
      const localX = event.clientX - rect.left
      const localY = event.clientY - rect.top
      const drag = dragRef.current
      if (drag) {
        const dx = event.clientX - drag.lastX
        const dy = event.clientY - drag.lastY
        if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true
        if (drag.moved) {
          drag.lastX = event.clientX
          drag.lastY = event.clientY
          const view = viewRef.current
          viewRef.current = { zoom: view.zoom, panX: view.panX + dx, panY: view.panY + dy }
          scheduleDraw()
        }
        return
      }
      const id = hitTest(localX, localY)
      setCursor(id ? 'pointer' : 'grab')
      setHover((previous) => {
        if (!id) return previous === null ? previous : null
        if (
          previous &&
          previous.id === id &&
          Math.abs(previous.x - localX) < 3 &&
          Math.abs(previous.y - localY) < 3
        ) {
          return previous
        }
        return { id, x: localX, y: localY }
      })
    },
    [hitTest, scheduleDraw]
  )

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current
      dragRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      setCursor('grab')
      if (!drag || drag.moved) return
      const rect = event.currentTarget.getBoundingClientRect()
      const id = hitTest(event.clientX - rect.left, event.clientY - rect.top)
      setSelectedId(id)
      if (!id) setHover(null)
    },
    [hitTest]
  )

  const handlePointerCancel = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setCursor('grab')
  }, [])

  const handlePointerLeave = useCallback(() => {
    if (dragRef.current) return
    setHover(null)
    setCursor('grab')
  }, [])

  const handleDoubleClick = useCallback(() => {
    viewRef.current = { zoom: 1, panX: 0, panY: 0 }
    scheduleDraw()
  }, [scheduleDraw])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (event.key !== 'Escape') return
    setSelectedId(null)
    setHover(null)
    setQuery('')
  }, [])

  // Колесо слушаем нативно: React не умеет passive: false, без него страница скроллится.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const { width, height } = sizeRef.current
      if (width < 2 || height < 2) return
      const view = viewRef.current
      const nextZoom = clamp(view.zoom * Math.exp(-event.deltaY * 0.0015), MIN_ZOOM, MAX_ZOOM)
      if (Math.abs(nextZoom - view.zoom) < 0.0001) return
      const rect = canvas.getBoundingClientRect()
      const localX = event.clientX - rect.left
      const localY = event.clientY - rect.top
      const scale = baseScaleFor(width, height)
      const worldX = (localX - width / 2 - view.panX) / (scale * view.zoom) + 0.5
      const worldY = (localY - height / 2 - view.panY) / (scale * view.zoom) + 0.5
      viewRef.current = {
        zoom: nextZoom,
        panX: localX - width / 2 - (worldX - 0.5) * scale * nextZoom,
        panY: localY - height / 2 - (worldY - 0.5) * scale * nextZoom
      }
      scheduleDraw()
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  }, [scheduleDraw])

  const summary =
    items.length > 0
      ? `${items.length} ${plural(items.length, 'артист', 'артиста', 'артистов')} · ${edgePairs.length} ${plural(edgePairs.length, 'связь', 'связи', 'связей')}`
      : 'Артисты из истории, любимых треков и ваших плейлистов'

  const tooltipStyle =
    hover && hoverNode
      ? {
          left: clamp(hover.x, 72, Math.max(72, size.width - 72)),
          top: Math.max(26, hover.y - 12)
        }
      : undefined

  return (
    <section className="scroll music-map" aria-busy={loading}>
      <header className="music-map-head">
        <div className="music-map-heading">
          <h2 className="music-map-title">Карта музыки</h2>
          <p className="music-map-sub">{summary}</p>
        </div>
        <div className="music-map-tools">
          <label className="music-map-search ui-field ui-field--box">
            <IconSearch width={13} height={13} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Найти артиста"
              aria-label="Поиск артиста на карте"
              spellCheck={false}
              disabled={!showCanvas}
            />
            {query ? (
              <button
                type="button"
                className="music-map-search-clear"
                onClick={() => setQuery('')}
                aria-label="Очистить поиск"
              >
                <IconX width={12} height={12} aria-hidden="true" />
              </button>
            ) : null}
          </label>
          {loading && data ? <span className="music-map-refreshing">обновляем…</span> : null}
        </div>
      </header>

      {query && !skeleton && matches.length === 0 ? (
        <p className="music-map-hint" role="status">
          Никого не нашли — попробуйте другое имя.
        </p>
      ) : null}

      {error && data ? (
        <div className="music-map-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={onRetry}>
            Повторить
          </button>
        </div>
      ) : null}

      <div className="music-map-frame" ref={frameRef}>
        <canvas
          ref={canvasRef}
          className="music-map-canvas"
          style={{ cursor }}
          role="img"
          aria-label="Карта артистов: точки — артисты, линии — общие жанры и плейлисты"
          tabIndex={showCanvas ? 0 : -1}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={handlePointerLeave}
          onDoubleClick={handleDoubleClick}
          onKeyDown={handleKeyDown}
        />

        {skeleton ? (
          <div className="music-map-skeleton" aria-hidden="true">
            {SKELETON_DOTS.map((dot, index) => (
              <span
                key={index}
                className="music-map-skeleton-dot"
                style={{
                  left: `${dot.left}%`,
                  top: `${dot.top}%`,
                  width: dot.size,
                  height: dot.size,
                  animationDelay: `${dot.delay}s`
                }}
              />
            ))}
            <span className="music-map-skeleton-note">Собираем карту…</span>
          </div>
        ) : null}

        {failed ? (
          <div className="music-map-state" role="alert">
            <span className="music-map-state-icon is-error">!</span>
            <h3>Не удалось загрузить карту</h3>
            <p>{error}</p>
            <button type="button" className="music-map-retry" onClick={onRetry}>
              Повторить
            </button>
          </div>
        ) : null}

        {!skeleton && !failed && data && items.length === 0 ? (
          <div className="music-map-state">
            <span className="music-map-state-icon">
              <IconMap width={26} height={26} aria-hidden="true" />
            </span>
            <h3>Карта пока пуста</h3>
            <p>
              Карта появится, когда в библиотеке будут прослушивания: мы соберём артистов из
              истории, любимых треков и ваших плейлистов.
            </p>
            <button type="button" className="music-map-retry" onClick={onRetry}>
              Обновить
            </button>
          </div>
        ) : null}

        {showCanvas && hoverNode && tooltipStyle ? (
          <div className="music-map-tooltip" style={tooltipStyle} aria-hidden="true">
            {hoverNode.name}
          </div>
        ) : null}

        {selectedNode ? (
          <aside className="music-map-panel ui-surface ui-surface--raised" aria-label={`Артист ${selectedNode.name}`}>
            <button
              type="button"
              className="music-map-panel-close"
              onClick={() => setSelectedId(null)}
              aria-label="Закрыть карточку артиста"
            >
              <IconX width={13} height={13} aria-hidden="true" />
            </button>
            <div className="music-map-panel-head">
              {selectedNode.coverUrl ? (
                <img
                  className="music-map-panel-avatar"
                  src={selectedNode.coverUrl}
                  alt=""
                  loading="lazy"
                  draggable={false}
                  onError={(event) => {
                    event.currentTarget.style.display = 'none'
                  }}
                />
              ) : (
                <span className="music-map-panel-avatar is-letter" aria-hidden="true">
                  {selectedNode.name.trim().charAt(0).toUpperCase() || '?'}
                </span>
              )}
              <div className="music-map-panel-copy">
                <b>{selectedNode.name}</b>
                <span>{selectedNode.liked ? 'Есть в любимых' : 'Из вашей библиотеки'}</span>
              </div>
            </div>

            {selectedNode.genres.length > 0 ? (
              <div className="music-map-chips">
                {selectedNode.genres.slice(0, 8).map((genre) => (
                  <span key={genre} className="music-map-chip ui-chip">
                    {genre}
                  </span>
                ))}
                {selectedNode.genres.length > 8 ? (
                  <span className="music-map-chip ui-chip is-more">+{selectedNode.genres.length - 8}</span>
                ) : null}
              </div>
            ) : (
              <p className="music-map-panel-muted">Жанры пока неизвестны</p>
            )}

            <p className="music-map-panel-weight">
              Встречается в библиотеке {selectedNode.weight}{' '}
              {plural(selectedNode.weight, 'раз', 'раза', 'раз')}
            </p>

            <div className="music-map-panel-actions">
              <button
                type="button"
                className="music-map-btn is-primary ui-action ui-action--primary"
                onClick={() => onOpenArtist(selectedNode)}
              >
                Открыть артиста
              </button>
              <button type="button" className="music-map-btn ui-action ui-action--secondary ui-action--compact" onClick={() => onStartFlow(selectedNode)}>
                Течение от артиста
              </button>
            </div>
          </aside>
        ) : null}

        {showCanvas ? (
          <div className="music-map-legend" aria-hidden="true">
            <span>
              <i className="music-map-dot is-liked" /> любимые
            </span>
            <span>
              <i className="music-map-dot" /> из библиотеки
            </span>
          </div>
        ) : null}

        {showCanvas ? (
          <p className="music-map-help" aria-hidden="true">
            Колесо — зум · перетаскивание — сдвиг · двойной клик — сброс
          </p>
        ) : null}
      </div>
    </section>
  )
}
