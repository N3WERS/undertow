import { useEffect, useRef, useState } from 'react'
import type { Track } from '../../../shared/types'
import { coverAt } from '../covers'
import type { RepeatMode } from '../audio/engine'
import { fmtTime } from './TrackList'
import { IconClose, IconRepeat, IconShuffle, IconTrash, IconWave } from './Icons'
import { usePanelOrigin } from './usePanelOrigin'

/** Высота строки очереди в CSS (`--queue-row` не задан, row ≈ 48px): окно виртуализации. */
const ROW_H = 48
/** Сколько строк рисуем сверх окна, чтобы прокрутка не показывала пустоту. */
const OVERSCAN = 6

interface Props {
  queue: Track[]
  index: number
  shuffled: boolean
  repeat: RepeatMode
  playing: boolean
  onClose: () => void
  onPlay: (at: number) => void
  onMove: (from: number, to: number) => void
  onRemove: (at: number) => void
  onShuffle: (on: boolean) => void
  onCycleRepeat: () => void
  onClear: () => void
  /** «Показать ещё»: подгрузить старые треки из истории (когда очередь обрезана) */
  onMore?: () => Promise<void> | void
}

/**
 * Очередь воспроизведения: можно переставлять перетаскиванием, убирать
 * треки и включать перемешивание. Сыгранное показываем приглушённо,
 * чтобы не терять контекст, но не даём его двигать.
 *
 * Список виртуализирован по окну прокрутки: радио дозаправляет очередь
 * бесконечно, и рисовать сотни невидимых строк на каждый тик — дорого.
 */
export default function QueuePanel({
  queue,
  index,
  shuffled,
  repeat,
  playing,
  onClose,
  onPlay,
  onMove,
  onRemove,
  onShuffle,
  onCycleRepeat,
  onClear,
  onMore
}: Props) {
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [overAt, setOverAt] = useState<number | null>(null)
  const [window, setWindow] = useState({ start: 0, end: 40 })
  const [moreBusy, setMoreBusy] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  usePanelOrigin(panelRef, '.queue-btn')

  const total = queue.length
  // текущий трек всегда в окне: при переключении автопрокрутка не нужна
  useEffect(() => {
    const el = listRef.current
    if (!el || !total) return
    const update = (): void => {
      const h = el.clientHeight || 400
      const first = Math.max(0, Math.floor(el.scrollTop / ROW_H) - OVERSCAN)
      const last = Math.min(total, first + Math.ceil(h / ROW_H) + OVERSCAN * 2)
      setWindow({ start: first, end: last })
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [total])

  useEffect(() => {
    // держим играющий трек в окне при смене
    const el = listRef.current
    if (!el || index < 0) return
    const top = index * ROW_H
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight
  }, [index])

  const remaining = Math.max(0, queue.length - index - 1)
  const current = index >= 0 ? queue[index] : null

  return (
    <div className="queue-panel" ref={panelRef}>
      <div className="queue-head">
        <span className={`panel-art${current?.coverUrl ? '' : ' empty'}`}>
          {current?.coverUrl ? (
            <img src={coverAt(current.coverUrl, 160)} alt="" />
          ) : (
            <IconWave width={18} height={18} />
          )}
        </span>
        <div className="panel-head-text queue-head-text">
          <span className="panel-kicker">
            Очередь
            <span className="panel-bars" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </span>
          <b>{current ? current.title : 'Пока пусто'}</b>
          <span className="queue-count">
            {index >= 0 ? `${remaining} дальше · ${queue.length} всего` : `${queue.length} треков`}
          </span>
        </div>
        <div className="queue-actions">
          <button
            className={`queue-repeat${repeat !== 'off' ? ' on' : ''}`}
            onClick={onCycleRepeat}
            title={
              repeat === 'all'
                ? 'Повтор всей очереди — включить повтор текущего трека'
                : repeat === 'one'
                  ? 'Повтор текущего трека — выключить'
                  : 'Повтор выключен — включить повтор всей очереди'
            }
            aria-label="Повтор"
            aria-pressed={repeat !== 'off'}
          >
            <IconRepeat width={14} height={14} />
            {repeat === 'one' ? <span className="repeat-one">1</span> : null}
          </button>
          <button
            className={`queue-shuffle${shuffled ? ' on' : ''}`}
            onClick={() => onShuffle(!shuffled)}
            title={shuffled ? 'Перемешивание включено' : 'Перемешать очередь'}
            aria-pressed={shuffled}
          >
            <IconShuffle width={14} height={14} />
            <span>перемешать</span>
          </button>
          <button
            className="icon-btn queue-clear"
            onClick={onClear}
            disabled={!queue.length}
            title="Очистить очередь"
          >
            <IconTrash width={14} height={14} />
          </button>
          <button className="icon-btn" onClick={onClose} title="Закрыть очередь">
            <IconClose width={15} height={15} />
          </button>
        </div>
      </div>

      {queue.length === 0 ? (
        <div className="queue-empty">Очередь пуста — запусти трек из библиотеки или поиска</div>
      ) : (
        <div className="queue-list" ref={listRef}>
          <div className="queue-spacer" style={{ height: window.start * ROW_H }} aria-hidden="true" />
          {queue.slice(window.start, window.end).map((t, offset) => {
            const i = window.start + offset
            const current = i === index
            const played = index >= 0 && i < index
            return (
              <div
                key={`${t.id}-${i}`}
                className={`queue-row${current ? ' current' : ''}${played ? ' played' : ''}${
                  overAt === i && dragFrom !== null && dragFrom !== i ? ' drop' : ''
                }`}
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
                onClick={() => onPlay(i)}
              >
                <span className="queue-grip" title="Перетащи, чтобы переставить">
                  <i />
                  <i />
                  <i />
                </span>
                {t.coverUrl ? <img className="queue-cover" src={coverAt(t.coverUrl, 80)} alt="" loading="lazy" decoding="async" /> : <span className="queue-cover" />}
                <span className="queue-text">
                  <span className="queue-name">
                    {current ? <span className={`eq small${playing ? '' : ' paused'}`}><i /><i /><i /></span> : null}
                    <span className="queue-name-text">{t.title}</span>
                  </span>
                  <span className="queue-artist">
                    {t.artist}
                    {t.year ? <span className="track-year inline">{t.year}</span> : null}
                  </span>
                </span>
                <span className="queue-time">{fmtTime(t.durationSec)}</span>
                <button
                  className="queue-remove"
                  title="Убрать из очереди"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemove(i)
                  }}
                >
                  <IconTrash width={13} height={13} />
                </button>
              </div>
            )
          })}
          <div
            className="queue-spacer"
            style={{ height: Math.max(0, total - window.end) * ROW_H }}
            aria-hidden="true"
          />
        </div>
      )}
      {onMore ? (
        <button
          className="queue-more"
          disabled={moreBusy}
          onClick={() => {
            setMoreBusy(true)
            void Promise.resolve(onMore()).finally(() => setMoreBusy(false))
          }}
        >
          {moreBusy ? 'Загружаю…' : 'Показать ещё из истории'}
        </button>
      ) : null}
    </div>
  )
}
