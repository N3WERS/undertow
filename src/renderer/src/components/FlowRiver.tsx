import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, JSX, KeyboardEvent } from 'react'
import type { FlowRoute, FlowTier, FlowTimelineItem } from '../../../shared/types'
import { plural } from '../format'
import { IconPlay, IconPlus, IconWave } from './Icons'
import '../styles/river.css'

/**
 * Идея 4: «Река сессии» — визуальный таймлайн сыгранных треков «Течения».
 *
 * Данные приходят готовыми из main (`window.undertow.flowTimeline(limit)`):
 * порядок хронологический, поэтому река течёт слева направо (в узком окне —
 * сверху вниз). Маршрут (`item.route`) у старых сессий может отсутствовать —
 * такой трек честно подписываем «без маршрута», а не выдумываем причину.
 *
 * Компонент не знает о плеере: запуск и очередь — через `onPlay`/`onQueue`.
 */

export interface FlowRiverProps {
  items: FlowTimelineItem[]
  loading: boolean
  error?: string | null
  /** id играющего сейчас трека, если он есть в списке */
  currentId?: string | null
  playing?: boolean
  onRetry: () => void
  /** запустить трек сейчас (в контексте потока) */
  onPlay: (item: FlowTimelineItem) => void
  /** добавить в очередь */
  onQueue: (item: FlowTimelineItem) => void
  /** переход на экран «Течение» из пустого состояния */
  onGoFlow?: () => void
}

/** Подписи уровней — те же слова, что и в карточке «сейчас играет». */
const TIER_LABEL: Record<FlowTier, string> = {
  hit: 'хит',
  recent: 'новинка',
  deep: 'глубина'
}

/** Легенда объясняет, почему точки разного размера: без неё размер — загадка. */
const TIER_ORDER: FlowTier[] = ['hit', 'recent', 'deep']

/** Причина появления трека в потоке: короткий ярлык + подробность. */
interface Reason {
  chip: string
  detail: string | null
}

/**
 * Разбор маршрута в человеческую причину. Порядок проверок повторяет
 * FlowView: сначала библиотека, затем прямой шаг / второй шаг по графу,
 * и только потом «похоже на» и сырое семя.
 */
function describeRoute(route?: FlowRoute): Reason {
  if (!route) {
    return { chip: 'без маршрута', detail: 'поток не запомнил, откуда он пришёл' }
  }
  if (route.library) {
    return { chip: 'из библиотеки', detail: 'трек из вашей библиотеки' }
  }
  if (route.hop === 2) {
    return {
      chip: 'через соседа',
      detail: route.via ? `сосед — «${route.via}»` : 'второй шаг по похожим трекам'
    }
  }
  if (route.hop === 1) {
    return { chip: 'прямой', detail: route.seed ? `от «${route.seed}»` : 'прямо от опорного трека' }
  }
  if (route.anchor) {
    return { chip: 'похоже на', detail: `«${route.anchor}»` }
  }
  if (route.via) {
    return { chip: 'через соседа', detail: `сосед — «${route.via}»` }
  }
  if (route.seed) {
    return { chip: 'от трека', detail: `«${route.seed}»` }
  }
  return { chip: 'без маршрута', detail: 'поток не запомнил, откуда он пришёл' }
}

/** Время точки на оси: `14:03`; `playedAt = 0` — время неизвестно, «—». */
function fmtClock(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

/** Возраст записи для карточки: «только что», «5 минут назад», «2 часа назад». */
function fmtAgo(ts: number, now: number): string | null {
  if (!ts || !Number.isFinite(ts)) return null
  const diff = now - ts
  if (diff < 0) return 'только что'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'только что'
  if (minutes < 60) return `${minutes} ${plural(minutes, 'минуту', 'минуты', 'минут')} назад`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${plural(hours, 'час', 'часа', 'часов')} назад`
  const days = Math.floor(hours / 24)
  return `${days} ${plural(days, 'день', 'дня', 'дней')} назад`
}

/** Суммарная длительность треков реки: «42 минуты» / «2 часа 15 минут». */
function fmtSpan(seconds: number): string {
  const total = Math.round(seconds / 60)
  if (total < 1) return 'меньше минуты'
  if (total < 60) return `${total} ${plural(total, 'минута', 'минуты', 'минут')}`
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  const hourPart = `${hours} ${plural(hours, 'час', 'часа', 'часов')}`
  return minutes > 0 ? `${hourPart} ${minutes} мин` : hourPart
}

export default function FlowRiver({
  items,
  loading,
  error,
  currentId,
  playing = false,
  onRetry,
  onPlay,
  onQueue,
  onGoFlow
}: FlowRiverProps): JSX.Element {
  /** Выбранная пользователем точка; `null` — карточка следует за текущим треком. */
  const [picked, setPicked] = useState<number | null>(null)
  /** Относительное время («5 минут назад») пересчитываем раз в минуту. */
  const [now, setNow] = useState(() => Date.now())

  const stripRef = useRef<HTMLDivElement | null>(null)
  /** Кнопки-точки по индексу: нужны для автоскролла и стрелок. */
  const nodeRefs = useRef(new Map<number, HTMLButtonElement>())
  /** Первый показ: сразу к концу реки, без плавной прокрутки и без прыжка страницы. */
  const firstDraw = useRef(true)
  const lastCurrent = useRef<string | null | undefined>(undefined)

  /** Текущий трек — последнее вхождение в реку: трек может играть дважды. */
  const currentIndex = useMemo(() => {
    if (!currentId) return -1
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i].track.id === currentId) return i
    }
    return -1
  }, [items, currentId])

  /** Активная точка: выбор пользователя, иначе текущий, иначе последний сыгранный. */
  const activeIndex =
    picked !== null && picked >= 0 && picked < items.length
      ? picked
      : currentIndex >= 0
        ? currentIndex
        : items.length - 1

  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined
  const playingItem = currentIndex >= 0 ? items[currentIndex] : undefined
  const activeIsCurrent = currentIndex >= 0 && activeIndex === currentIndex

  // смена текущего трека возвращает карточку к жизни: река сама ведёт читателя
  useEffect(() => {
    const next = currentId ?? null
    if (lastCurrent.current === next) return
    lastCurrent.current = next
    setPicked(null)
  }, [currentId])

  // список укоротился (лимит, новая сессия) — выбор за его пределами сбрасываем
  useEffect(() => {
    if (picked !== null && picked >= items.length) setPicked(null)
  }, [items.length, picked])

  // относительное время не должно «замерзать» на открытом экране
  useEffect(() => {
    if (!items.length) return
    const timer = window.setInterval(() => {
      if (document.hidden) return
      setNow(Date.now())
    }, 60_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [items.length])

  // автоскролл к текущей точке: скроллится только полоса, страница не прыгает
  useEffect(() => {
    const strip = stripRef.current
    if (!strip || activeIndex < 0) return
    if (firstDraw.current) {
      firstDraw.current = false
      strip.scrollLeft = strip.scrollWidth
      return
    }
    nodeRefs.current
      .get(activeIndex)
      ?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [activeIndex])

  /** Навигация стрелками: двигаем и фокус, и выбор — как в списке. */
  const focusStop = useCallback(
    (index: number) => {
      if (!items.length) return
      const next = Math.max(0, Math.min(items.length - 1, index))
      setPicked(next)
      const node = nodeRefs.current.get(next)
      if (!node) return
      node.focus({ preventScroll: true })
      node.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
    },
    [items.length]
  )

  const onTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault()
        focusStop(activeIndex + 1)
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault()
        focusStop(activeIndex - 1)
        break
      case 'Home':
        event.preventDefault()
        focusStop(0)
        break
      case 'End':
        event.preventDefault()
        focusStop(items.length - 1)
        break
      default:
        break
    }
  }

  const totalSeconds = useMemo(
    () => items.reduce((sum, item) => sum + (item.track.durationSec ?? 0), 0),
    [items]
  )

  // «пройденная» часть реки: от начала до текущей точки
  const progressRatio =
    items.length > 1 && currentIndex >= 0 ? (currentIndex + 1) / items.length : 1
  const trackStyle = { '--river-progress-ratio': String(progressRatio) } as CSSProperties

  const activeClock = activeItem ? fmtClock(activeItem.playedAt) : '—'
  const activeAgo = activeItem ? fmtAgo(activeItem.playedAt, now) : null
  const activeReason = describeRoute(activeItem?.route)
  const activeTier = activeItem?.route?.tier
  const hasItems = items.length > 0
  const showEmpty = !loading && !hasItems && !error
  const showSkeleton = loading && !hasItems

  /**
   * Перетаскивание реки левой кнопкой мыши.
   *
   * Нативный горизонтальный скролл в ленте неудобен, поэтому «схватил и
   * потянул» работает так же, как в таймлайнах. Клик по точке отличается от
   * перетаскивания порогом 4 px: после реального drag выбор трека не срабатывает.
   */
  const dragRef = useRef<{ startX: number; startScroll: number; moved: boolean } | null>(null)
  const suppressClickRef = useRef(false)

  const onStripPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    // тач листает ленту сам; «хватание» включаем только для мыши/пера
    if (e.button !== 0 || e.pointerType === 'touch') return
    const strip = stripRef.current
    if (!strip) return
    dragRef.current = { startX: e.clientX, startScroll: strip.scrollLeft, moved: false }
  }

  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return
    // колесо над рекой листает её по горизонтали — так удобнее, чем тащить
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey) return
      const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      if (!delta) return
      e.preventDefault()
      strip.scrollLeft += delta
    }
    const onMove = (e: PointerEvent): void => {
      const drag = dragRef.current
      if (!drag) return
      const dx = e.clientX - drag.startX
      if (!drag.moved && Math.abs(dx) < 4) return
      drag.moved = true
      strip.scrollLeft = drag.startScroll - dx
      strip.classList.add('dragging')
    }
    const onUp = (): void => {
      if (dragRef.current?.moved) {
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
      }
      dragRef.current = null
      strip.classList.remove('dragging')
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      strip.removeEventListener('wheel', onWheel)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [hasItems])

  return (
    <section
      className={`scroll river-page${playing && currentIndex >= 0 ? ' is-playing' : ''}`}
      aria-labelledby="river-title"
    >
      <header className="river-head">
        <div className="river-head-text">
          <span className="river-kicker">история потока</span>
          <h2 className="river-title" id="river-title">
            Река сессии
          </h2>
          <p className="river-lead">
            Каждая точка — трек, который уже сыграл в этом потоке. Нажмите на точку,
            чтобы увидеть, откуда он пришёл, и поставить его снова.
          </p>
        </div>
        <div className="river-legend" aria-label="Что означают точки">
          {TIER_ORDER.map((tier) => (
            <span className="river-legend-item" key={tier}>
              <i className={`river-dot river-dot-${tier}`} aria-hidden="true" />
              {TIER_LABEL[tier]}
            </span>
          ))}
        </div>
      </header>

      {/* Скринридер узнаёт о смене текущего трека, не дожидаясь фокуса. */}
      <p className="river-sr" aria-live="polite" aria-atomic="true">
        {playingItem
          ? `${playing ? 'Сейчас играет' : 'На паузе'}: ${playingItem.track.title} — ${
              playingItem.track.artist
            }`
          : ''}
      </p>

      {hasItems ? (
        <div className="river-summary">
          <span>
            <b>{items.length}</b> {plural(items.length, 'трек', 'трека', 'треков')} в реке
          </span>
          {totalSeconds > 0 ? (
            <span>
              <b>{fmtSpan(totalSeconds)}</b> звучания
            </span>
          ) : null}
          {loading ? <span className="river-summary-note">обновляю…</span> : null}
          <span className="river-drag-hint">потяните реку, чтобы пролистать</span>
        </div>
      ) : null}

      {error ? (
        <div className="river-error" role="alert">
          <span>Не удалось прочитать реку сессии: {error}</span>
          <button type="button" onClick={() => onRetry()}>
            Повторить
          </button>
        </div>
      ) : null}

      {showSkeleton ? (
        <div className="river-loading" aria-live="polite" aria-busy="true">
          <span className="river-sr">Собираю реку сессии…</span>
          <div className="river-skeleton" aria-hidden="true">
            <div className="river-skeleton-strip">
              {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                <span className="river-skeleton-dot" key={i} />
              ))}
            </div>
            <div className="river-skeleton-card">
              <span className="river-skeleton-cover" />
              <div className="river-skeleton-lines">
                <span className="river-skeleton-line short" />
                <span className="river-skeleton-line" />
                <span className="river-skeleton-line narrow" />
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {showEmpty ? (
        <div className="river-empty surface-hero surface-deep">
          <span className="river-empty-art" aria-hidden="true">
            <IconWave width={24} height={24} />
          </span>
          <div className="river-empty-text">
            <b>Здесь появится история потока</b>
            <p>Запустите Течение — и увидите, как оно течёт.</p>
          </div>
          {onGoFlow ? (
            <button type="button" className="play-btn river-empty-btn" onClick={onGoFlow}>
              Перейти в Течение
            </button>
          ) : null}
        </div>
      ) : null}

      {hasItems ? (
        <>
          <div className="river-stage">
            <div
              className="river-strip"
              ref={stripRef}
              onPointerDown={onStripPointerDown}
              onClickCapture={(e) => {
                // после перетаскивания клик по точке не должен выбирать трек
                if (!suppressClickRef.current) return
                e.preventDefault()
                e.stopPropagation()
              }}
            >
              <div
                className="river-track"
                role="list"
                aria-label="Сыгранные треки потока"
                style={trackStyle}
                onKeyDown={onTrackKeyDown}
              >
              {items.map((item, index) => {
                const track = item.track
                const tier = item.route?.tier
                const reason = describeRoute(item.route)
                const clock = fmtClock(item.playedAt)
                const isCurrent = index === currentIndex
                const isActive = index === activeIndex
                const label = [
                  `${track.title} — ${track.artist}`,
                  clock === '—' ? 'время неизвестно' : `сыграл в ${clock}`,
                  tier ? TIER_LABEL[tier] : null,
                  reason.chip,
                  isCurrent ? 'сейчас играет' : null
                ]
                  .filter(Boolean)
                  .join(', ')

                return (
                  <div
                    className="river-stop"
                    role="listitem"
                    key={`${track.id}-${index}`}
                  >
                    <button
                      type="button"
                      ref={(node) => {
                        if (node) nodeRefs.current.set(index, node)
                        else nodeRefs.current.delete(index)
                      }}
                      className={`river-node${isActive ? ' active' : ''}${
                        isCurrent ? ' current' : ''
                      }`}
                      aria-label={label}
                      aria-current={isCurrent ? 'true' : undefined}
                      title={`${track.title} — ${track.artist}`}
                      onClick={() => setPicked(index)}
                    >
                      <span className="river-lane">
                        <span className={`river-dot river-dot-${tier ?? 'plain'}`} />
                      </span>
                      <span className={`river-tick${item.playedAt ? '' : ' unknown'}`}>
                        {clock}
                      </span>
                      <span className="river-node-text">
                        <b>{track.title}</b>
                        <i>{track.artist}</i>
                      </span>
                      {isCurrent ? <span className="river-now-tag">сейчас</span> : null}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
          </div>

          {activeItem ? (
            <article
              className="river-card surface-hero surface-deep"
              aria-labelledby="river-card-title"
            >
              <div className="river-card-cover">
                {activeItem.track.coverUrl ? (
                  <img src={activeItem.track.coverUrl} alt="" loading="lazy" />
                ) : (
                  <span aria-hidden="true">
                    {activeItem.track.artist.slice(0, 1).toUpperCase()}
                  </span>
                )}
              </div>
              <div className="river-card-body">
                <span className="river-card-kicker">
                  {activeIsCurrent
                    ? playing
                      ? 'играет сейчас'
                      : 'на паузе'
                    : 'выбрано из реки'}
                </span>
                <h3 className="river-card-title" id="river-card-title">
                  {activeItem.track.title}
                </h3>
                <p className="river-card-artist">
                  {activeItem.track.artist}
                  {activeItem.track.year ? (
                    <span className="track-year inline">{activeItem.track.year}</span>
                  ) : null}
                </p>
                <div className="river-card-meta">
                  <span className="river-card-time">
                    {activeClock === '—' ? 'время неизвестно' : `сыграл в ${activeClock}`}
                  </span>
                  {activeAgo ? <span className="river-card-ago">{activeAgo}</span> : null}
                  {activeTier ? (
                    <span className={`flow-tier flow-tier-${activeTier}`}>
                      {TIER_LABEL[activeTier]}
                    </span>
                  ) : null}
                  <span className="river-card-reason">
                    <b>{activeReason.chip}</b>
                    {activeReason.detail ? <i>{activeReason.detail}</i> : null}
                  </span>
                </div>
                <div className="river-card-actions">
                  <button
                    type="button"
                    className="play-btn river-play"
                    onClick={() => onPlay(activeItem)}
                  >
                    <IconPlay width={14} height={14} />
                    Играть сейчас
                  </button>
                  <button
                    type="button"
                    className="river-queue"
                    onClick={() => onQueue(activeItem)}
                  >
                    <IconPlus width={13} height={13} />
                    В очередь
                  </button>
                </div>
              </div>
            </article>
          ) : null}
        </>
      ) : null}
    </section>
  )
}
