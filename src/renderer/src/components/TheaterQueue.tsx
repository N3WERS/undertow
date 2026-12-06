import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Track } from '../../../shared/types'
import { fmtTime } from '../format'
import { IconTrash, IconWave } from './Icons'

interface Props {
  queue: Track[]
  index: number
  playing: boolean
  /** id треков, которые выдало текущее «Течение» — для бейджа в строке (F1-5). */
  flowIds: ReadonlySet<string>
  onPlay: (at: number) => void
  onMove: (from: number, to: number) => void
  onRemove: (at: number) => void
}

/** Запасная высота строки: фактическую задаёт CSS через `--tp-row`. */
const FALLBACK_ROW_H = 44
const OVERSCAN = 6

/**
 * Очередь прямо в боковой панели полноэкранного плеера.
 * Список виртуализирован: радио и «Течение» дозаправляют очередь бесконечно,
 * и рисовать её целиком в театре так же дорого, как в QueuePanel.
 */
export default memo(function TheaterQueue({ queue, index, playing, flowIds, onPlay, onMove, onRemove }: Props) {
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [overAt, setOverAt] = useState<number | null>(null)
  const [rowH, setRowH] = useState(FALLBACK_ROW_H)
  const [window, setWindow] = useState({ start: 0, end: 40 })
  const listRef = useRef<HTMLDivElement>(null)
  const total = queue.length

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    const raw = getComputedStyle(el).getPropertyValue('--tp-row').trim()
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed > 0) setRowH(parsed)
  }, [])

  useEffect(() => {
    const el = listRef.current
    const scroll = el?.closest('.tp-body') as HTMLElement | null
    if (!el || !scroll || !total) return
    const update = (): void => {
      const listTop = el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      const viewTop = scroll.scrollTop - listTop
      const first = Math.max(0, Math.floor(viewTop / rowH) - OVERSCAN)
      const last = Math.min(total, first + Math.ceil(scroll.clientHeight / rowH) + OVERSCAN * 2)
      setWindow({ start: first, end: last })
    }
    update()
    scroll.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(scroll)
    ro.observe(el)
    return () => {
      scroll.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [total, rowH])

  // при открытии панели показываем играющий трек, а не начало очереди
  useEffect(() => {
    const el = listRef.current
    const scroll = el?.closest('.tp-body') as HTMLElement | null
    if (!el || !scroll || index < 0) return
    const desired = Math.max(0, index * rowH - scroll.clientHeight / 2 + rowH)
    scroll.scrollTop = desired
    // только при первом монтировании/смене трека, не на каждый скролл
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, rowH])

  if (queue.length === 0) {
    return <div className="tp-note">Очередь пуста — запусти трек из библиотеки или поиска</div>
  }

  return (
    <div className="tp-queue" ref={listRef} role="list" aria-label="Треки в очереди" style={{ height: total * rowH }}>
      <div className="tp-spacer" style={{ height: window.start * rowH }} aria-hidden="true" />
      {queue.slice(window.start, window.end).map((t, offset) => {
        const i = window.start + offset
        const current = i === index
        const played = index >= 0 && i < index
        return (
          <div
            key={`${t.id}-${i}`}
            className={`tp-qrow${current ? ' current' : ''}${played ? ' played' : ''}${
              overAt === i && dragFrom !== null && dragFrom !== i ? ' drop' : ''
            }`}
            role="listitem"
            style={{ top: i * rowH, height: rowH }}
            draggable
            onDragStart={(e) => {
              setDragFrom(i)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              if (overAt !== i) setOverAt(i)
            }}
            onDragLeave={() => setOverAt((v) => (v === i ? null : v))}
            onDragEnd={() => {
              setDragFrom(null)
              setOverAt(null)
            }}
            onDrop={(e) => {
              e.preventDefault()
              if (dragFrom !== null && dragFrom !== i) onMove(dragFrom, i)
              setDragFrom(null)
              setOverAt(null)
            }}
          >
            <span className="tp-grip" title="Перетащи или Alt+↑/↓, чтобы переставить" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <button
              className="tp-qmain"
              onClick={() => onPlay(i)}
              title={`Играть: ${t.title} — ${t.artist}`}
              aria-label={`Играть: ${t.title} — ${t.artist}`}
              aria-current={current ? 'true' : undefined}
              onKeyDown={(e) => {
                if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                  e.preventDefault()
                  e.stopPropagation()
                  const to = e.key === 'ArrowUp' ? i - 1 : i + 1
                  if (to >= 0 && to < total) onMove(i, to)
                }
              }}
            >
              {t.coverUrl ? (
                <img className="tp-qcover" src={t.coverUrl} alt="" loading="lazy" />
              ) : (
                <span className="tp-qcover empty">
                  <IconWave width={13} height={13} />
                </span>
              )}
              <span className="tp-qtext">
                <span className="tp-qname">
                  {current ? (
                    <span className={`eq small${playing ? '' : ' paused'}`} aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : null}
                  <span className="tp-qname-text">{t.title}</span>
                  {flowIds.has(t.id) ? (
                    <span className="tp-flow-badge" title="Трек из Течения">
                      <IconWave width={9} height={9} />
                      Течение
                    </span>
                  ) : null}
                </span>
                <span className="tp-qartist">
                  {t.artist}
                  {t.year ? <span className="track-year inline">{t.year}</span> : null}
                </span>
              </span>
              <span className="tp-qtime">{fmtTime(t.durationSec)}</span>
            </button>
            <button
              className="tp-qremove"
              title="Убрать из очереди"
              aria-label={`Убрать из очереди: ${t.title}`}
              onClick={() => onRemove(i)}
            >
              <IconTrash width={13} height={13} />
            </button>
          </div>
        )
      })}
      <div className="tp-spacer" style={{ height: Math.max(0, total - window.end) * rowH }} aria-hidden="true" />
    </div>
  )
})
