import CoverImage from './CoverImage'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Track } from '../../../shared/types'
import { coverAt } from '../covers'
import type { RepeatMode } from '../audio/engine'
import { fmtTime } from '../format'
import { IconClose, IconRepeat, IconShuffle, IconTrash, IconWave } from './Icons'
import { usePanelOrigin } from './usePanelOrigin'

/** Запасная высота строки: фактическую читаем из CSS-переменной `--queue-row`. */
const FALLBACK_ROW_H = 48
/** Сколько строк рисуем сверх окна, чтобы прокрутка не показывала пустоту. */
const OVERSCAN = 6

interface Props {
  actual: Track | null
  historyPanel?: React.ReactNode
  queue: Track[]
  index: number
  shuffled: boolean
  repeat: RepeatMode
  playing: boolean
  /** id треков, которые выдало текущее «Течение» — для бейджа в строке (F1-5). */
  flowIds: ReadonlySet<string>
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
  actual, queue, historyPanel,
  index,
  shuffled,
  repeat,
  playing,
  flowIds,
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
  const [rowH, setRowH] = useState(FALLBACK_ROW_H)
  const [window, setWindow] = useState({ start: 0, end: 40 })
  const [moreBusy, setMoreBusy] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  usePanelOrigin(panelRef, '.queue-btn')

  // высоту строки задаёт CSS (`--queue-row`): раньше ROW_H=48 был хардкодом
  // и расходился с реальной высотой, из-за чего список «уезжал» при прокрутке
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    const raw = getComputedStyle(el).getPropertyValue('--queue-row').trim()
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed > 0) setRowH(parsed)
  }, [])

  // Esc закрывает панель, как и остальные поповеры плеера
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[aria-modal=true],.song-card,.palette')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const [previous,setPrevious]=useState(false)
  const start = previous ? 0 : index+1
  const total = previous ? Math.max(index,0) : queue.length-start
  useLayoutEffect(()=>{
    if (listRef.current) listRef.current.scrollTop=0
  },[start,index])
  useLayoutEffect(()=>{
    panelRef.current?.querySelector<HTMLButtonElement>('[aria-label="Закрыть очередь"]')?.focus()
    return ()=>document.querySelector<HTMLButtonElement>('.queue-btn')?.focus()
  },[])
  useEffect(() => {
    const el = listRef.current
    if (!el || !total) return
    const update = (): void => {
      const h = el.clientHeight || 400
      const first = Math.max(0, Math.floor(el.scrollTop / rowH) - OVERSCAN)
      const last = Math.min(total, first + Math.ceil(h / rowH) + OVERSCAN * 2)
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
  }, [total, rowH])

  if (historyPanel) return <div className="queue-panel queue-page" ref={panelRef} role="dialog" aria-label="История Течения">
    <div className="queue-head"><h1>Течение</h1><button className="ui-action" aria-label="Закрыть очередь" onClick={onClose}><IconClose/></button></div>
    {historyPanel}
  </div>
  const remaining = Math.max(0, queue.length - index - 1)
  const current = actual ?? queue[index]

  return (
    <div
      className="queue-panel queue-page"
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-label="Очередь воспроизведения"
    >
      <div className="queue-head">
        <div><span className="eyebrow">Сейчас играет</span><h1>Очередь</h1></div>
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
            className="icon-btn ui-action ui-action--icon queue-clear"
            onClick={onClear}
            disabled={!queue.length}
            title="Очистить очередь"
            aria-label="Очистить очередь"
          >
            <IconTrash width={14} height={14} />
          </button>
          <button className="icon-btn ui-action ui-action--icon" onClick={onClose} title="Закрыть очередь" aria-label="Закрыть очередь">
            <IconClose width={15} height={15} />
          </button>
        </div>
      </div>

      {current && <button className="current-song" onClick={()=>globalThis.dispatchEvent(new CustomEvent('undertow:open-song-card',{detail:current}))}>
        <CoverImage src={current.coverUrl} seed={current.id} className="queue-cover"/>
        <span className="queue-text"><b>{current.title}</b><span>{current.artist}</span></span>
        <span>{current.durationSec?fmtTime(current.durationSec):'—:—'}</span>
      </button>}
      <div className="queue-order">
        <h2>{previous?'Уже звучали':'Дальше'} · {previous?index:remaining}</h2>
        {(index>0||previous)&&<button className="ui-chip" onClick={()=>setPrevious(!previous)}>{previous?'Дальше':'Уже звучали'}</button>}
      </div>
      {queue.length === 0 ? (
        <div className="queue-empty">Очередь пуста — запусти трек из библиотеки или поиска</div>
      ) : (
        <div className="queue-list" ref={listRef} role="list" aria-label="Треки в очереди">
          <div className="queue-spacer" style={{ height: window.start * rowH }} aria-hidden="true" />
          {queue.slice(start+window.start, start+Math.min(total,window.end)).map((t, offset) => {
            const i = start+window.start + offset
            const isCurrent = i === index
            const played = index >= 0 && i < index
            return (
              <div
                key={`${t.id}-${i}`}
                className={`queue-row ui-row${isCurrent ? ' current' : ''}${played ? ' played' : ''}${
                  overAt === i && dragFrom !== null && dragFrom !== i ? ' drop' : ''
                }`}
                role="listitem"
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
                <span className="queue-grip" title="Перетащи или Alt+↑/↓, чтобы переставить" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <button
                  className="queue-main"
                  onClick={() => onPlay(i)}
                  title={`Играть: ${t.title} — ${t.artist}`}
                  aria-label={`Играть: ${t.title} — ${t.artist}`}
                  aria-current={isCurrent ? 'true' : undefined}
                  onKeyDown={(e) => {
                    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                      e.preventDefault()
                      e.stopPropagation()
                      const to = e.key === 'ArrowUp' ? i - 1 : i + 1
                      if (to >= 0 && to < queue.length) onMove(i, to)
                    }
                  }}
                >
                  <CoverImage className="queue-cover" src={t.coverUrl ? coverAt(t.coverUrl, 80) : undefined} seed={t.id || t.title} />
                  <span className="queue-text">
                    <span className="queue-name">
                      {isCurrent ? (
                        <span className={`eq small${playing ? '' : ' paused'}`} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                      ) : null}
                      <span className="queue-name-text">{t.title}</span>
                      {flowIds.has(t.id) ? (
                        <span className="queue-flow-badge" title="Трек из Течения">
                          <IconWave width={9} height={9} />
                          Течение
                        </span>
                      ) : null}
                    </span>
                    <span className="queue-artist">
                      {t.artist}
                      {t.year ? <span className="track-year inline">{t.year}</span> : null}
                    </span>
                  </span>
                  <span className="queue-time">{fmtTime(t.durationSec)}</span>
                </button>
                <button
                  className="queue-remove"
                  title="Убрать из очереди"
                  aria-label={`Убрать из очереди: ${t.title}`}
                  onClick={() => onRemove(i)}
                >
                  <IconTrash width={13} height={13} />
                </button>
              </div>
            )
          })}
          <div
            className="queue-spacer"
            style={{ height: Math.max(0, total - window.end) * rowH }}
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
