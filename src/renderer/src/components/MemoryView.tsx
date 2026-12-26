import { tabKeys } from './tabKeys'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  MemoryArtistInsight,
  MemoryPeriod,
  MemorySearchResult,
  MemorySummary,
  MemoryTrackInsight,
  MemoryTrackStat,
  Track
} from '../../../shared/types'
import { plural } from '../format'
import { IconPlay, IconSearch, IconWave } from './Icons'

interface Props {
  currentId: string | null
  playing: boolean
  onPlay: (track: Track, list: Track[], source?: 'collection') => void
  onToggle: () => void
}

type Detail =
  | { kind: 'track'; data: MemoryTrackInsight }
  | { kind: 'artist'; data: MemoryArtistInsight }

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function ymd(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

/** Год назад по локальному календарю: 29 февраля превращается в 28 февраля. */
function yearAgoKey(date: Date): string {
  const y = date.getFullYear() - 1
  const m = date.getMonth()
  const last = new Date(y, m + 1, 0).getDate()
  const d = Math.min(date.getDate(), last)
  return `${y}-${pad(m + 1)}-${pad(d)}`
}

function humanTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h} ч ${m} мин`
  if (m > 0) return `${m} мин ${s % 60} с`
  return `${s} с`
}

function timeLabel(known: boolean, seconds: number): string {
  return known ? humanTime(seconds) : 'время неизвестно'
}

function humanDate(ts: number | null): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
}

function playsWord(n: number): string {
  return `${n} ${plural(n, 'запуск', 'запуска', 'запусков')}`
}

function pointLabel(date: string): string {
  if (date.length === 7) {
    const [y, m] = date.split('-')
    return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('ru-RU', { month: 'short', year: 'numeric' })
  }
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
}

const MONTH_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const MONTH_FULL = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
// Диапазон, который принимает resolvePeriod в основном процессе.
const MIN_MEMORY_YEAR = 1900
const MAX_MEMORY_YEAR = 2200

/** Стилизованный под приложение выбор месяца вместо системного календаря. */
function MonthPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [open, setOpen] = useState(false)
  const [dropUp, setDropUp] = useState(false)
  const [y, m] = value.split('-').map(Number)
  const [year, setYear] = useState(y)
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const active = wrapRef.current?.querySelector<HTMLButtonElement>('.memory-month-cell.on')
    active?.focus()
  }, [open])

  useEffect(() => {
    if (!open) {
      setYear(y)
      return
    }
    const activeMonth =
      wrapRef.current?.querySelector<HTMLButtonElement>('.memory-month-cell.on') ??
      wrapRef.current?.querySelector<HTMLButtonElement>('.memory-month-cell')
    activeMonth?.focus()
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        btnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, y])

  const pick = (monthIndex: number) => {
    onChange(`${year}-${pad(monthIndex + 1)}`)
    setOpen(false)
    btnRef.current?.focus()
  }

  const toggle = () => {
    if (!open) {
      const rect = btnRef.current?.getBoundingClientRect()
      const roomBelow = window.innerHeight - (rect?.bottom ?? 0) - 96
      setDropUp(roomBelow < 260)
    }
    setOpen((v) => !v)
  }

  const monthName = MONTH_FULL[Math.max(0, Math.min(11, (m || 1) - 1))]
  return (
    <div className="memory-month" ref={wrapRef} onBlur={(e) => {
      if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setOpen(false)
    }}>
      <button
        ref={btnRef}
        type="button"
        className={`ui-field ui-field--input memory-month-btn${open ? ' open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Выбрать месяц: ${monthName} ${y}`}
        onClick={toggle}
      >
        <span>{monthName} {y}</span>
        <i className="memory-month-caret" aria-hidden="true" />
      </button>
      {open ? (
        <div className={`memory-month-pop ui-surface ui-surface--raised${dropUp ? ' up' : ''}`} role="dialog" aria-label="Выбор месяца">
          <div className="memory-month-year">
            <button type="button" className="ui-action ui-action--icon ui-action--compact" aria-label="Предыдущий год" disabled={year <= MIN_MEMORY_YEAR} onClick={() => setYear((v) => Math.max(MIN_MEMORY_YEAR, v - 1))}>‹</button>
            <b>{year}</b>
            <button type="button" className="ui-action ui-action--icon ui-action--compact" aria-label="Следующий год" disabled={year >= MAX_MEMORY_YEAR} onClick={() => setYear((v) => Math.min(MAX_MEMORY_YEAR, v + 1))}>›</button>
          </div>
          <div className="memory-month-grid">
            {MONTH_SHORT.map((label, i) => {
              const key = `${year}-${pad(i + 1)}`
              const active = key === value
              return (
                <button
                  key={label}
                  type="button"
                  className={`ui-chip memory-month-cell${active ? ' on' : ''}`}
                  aria-pressed={active}
                  onClick={() => pick(i)}
                >
                  {label}
                </button>
              )
            })}
          </div>
          <div className="memory-month-foot">
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                onChange(monthKey(new Date()))
                setOpen(false)
                btnRef.current?.focus()
              }}
            >
              Текущий месяц
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function MonthBars({ points }: { points: { month: string; plays: number; seconds: number }[] }) {
  if (!points.length) return <div className="memory-empty ui-empty">Нет данных по месяцам.</div>
  const max = Math.max(1, ...points.map((p) => p.plays))
  const step = Math.max(1, Math.ceil(points.length / 10))
  return (
    <div className="memory-detail-timeline" role="list" aria-label="Динамика по месяцам">
      {points.map((p, i) => (
        <div
          key={p.month}
          role="listitem"
          title={`${pointLabel(p.month)}: ${playsWord(p.plays)}`}
          aria-label={`${pointLabel(p.month)}: ${playsWord(p.plays)}`}
        >
          <i style={{ height: `${p.plays ? Math.max(6, (p.plays / max) * 80) : 0}%` }} />
          <span>{i % step === 0 ? pointLabel(p.month) : ''}</span>
        </div>
      ))}
    </div>
  )
}

function TrackRows({
  rows,
  currentId,
  playing,
  onPlay,
  onOpen,
  list
}: {
  rows: MemoryTrackStat[]
  currentId: string | null
  playing: boolean
  onPlay: (track: Track, list: Track[], source?: 'collection') => void
  onOpen: (trackId: string) => void
  list: Track[]
}) {
  return (
    <div className="memory-tracks">
      {rows.map((row, i) => {
        const t = row.track
        const active = currentId === t.id
        const unavailable = !t.playable
        return (
          <div key={t.id} className={`memory-track ui-row${active ? ' active' : ''}`}>
            <span className="memory-rank">{i + 1}</span>
            <button
              type="button"
              className="memory-track-title"
              onClick={() => onOpen(t.id)}
              title={t.title || 'Без названия'}
            >
              <b>{t.title || 'Без названия'}</b>
              <span>
                {t.artist || 'Неизвестный исполнитель'}
                {row.incomplete ? ' · неполные данные' : ''}
                {unavailable ? ' · недоступен' : ''}
              </span>
            </button>
            <span className="memory-track-meta">
              {playsWord(row.plays)} · {timeLabel(row.secondsKnown, row.seconds)}
            </span>
            <button
              type="button"
              className="memory-play"
              disabled={unavailable}
              title={unavailable ? 'Запись недоступна' : active && playing ? 'Сейчас играет' : 'Включить'}
              aria-label={unavailable ? 'Недоступно' : 'Включить ' + (t.title || 'трек')}
              onClick={() => onPlay(t, list)}
            >
              <IconPlay width={14} height={14} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export default function MemoryView({ currentId, playing, onPlay, onToggle }: Props) {
  const today = new Date()
  const todayKey = ymd(today)
  const [mode, setMode] = useState<'day' | 'month' | 'range'>('month')
  const [day, setDay] = useState(todayKey)
  const [month, setMonth] = useState(monthKey(today))
  const [from, setFrom] = useState(ymd(new Date(today.getFullYear(), today.getMonth(), 1)))
  const [to, setTo] = useState(todayKey)
  const [summary, setSummary] = useState<MemorySummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<MemorySearchResult | null>(null)
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchFailed, setSearchFailed] = useState(false)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const detailRef = useRef<HTMLElement | null>(null)

  const period: MemoryPeriod = useMemo(() => {
    if (mode === 'day') return { kind: 'day', date: day }
    if (mode === 'month') return { kind: 'month', month }
    return { kind: 'range', from, to }
  }, [mode, day, month, from, to])

  const [revision, refresh] = useState(0)
  useEffect(() => {
    setLoading(true)
    setSummary(null)
    setError(null)
  }, [period])
  useEffect(() => {
    const onChanged = () => refresh((n) => n + 1)
    window.addEventListener('undertow:memory-changed', onChanged)
    window.addEventListener('focus', onChanged)
    return () => {
      window.removeEventListener('undertow:memory-changed', onChanged)
      window.removeEventListener('focus', onChanged)
    }
  }, [])

  useEffect(() => {
    let alive = true
    if (period.kind === 'range' && period.from > period.to) {
      setError('Начало периода должно быть не позже его конца.')
      setSummary(null)
      setLoading(false)
      return
    }
    void window.undertow.memorySummary(period)
      .then((value) => {
        if (!alive) return
        setSummary(value)
        setError(null)
      })
      .catch(() => {
        if (!alive) return
        setSummary(null)
        setError('Проверьте даты и выберите период до 10 лет.')
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [period, revision])

  useEffect(() => {
    setSearchFailed(false)
    const q = query.trim()
    if (!q) {
      setSearch(null)
      setSearchBusy(false)
      return
    }
    let alive = true
    setSearchBusy(true)
    const timer = window.setTimeout(() => {
      void window.undertow
        .memorySearch(q)
        .then((value) => {
          if (!alive) return
          setSearch(value)
          setSearchBusy(false)
        })
        .catch(() => {
          if (!alive) return
          setSearch(null)
          setSearchFailed(true)
          setSearchBusy(false)
        })
    }, 220)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, revision])

  const [selection, select] = useState<{ trackId: string } | { artist: string } | null>(null)
  const openTrack = useCallback((trackId: string) => select({ trackId }), [])
  const openArtist = useCallback((artist: string) => select({ artist }), [])
  useEffect(() => {
    setDetail(null)
    setDetailBusy(Boolean(selection))
    if (!selection) return
    let alive = true
    const loadDetail = async (): Promise<Detail | null> => {
      if ('artist' in selection) {
        const data = await window.undertow.memoryArtist(selection.artist)
        return data && { kind: 'artist', data }
      }
      const data = await window.undertow.memoryTrack(selection.trackId)
      return data && { kind: 'track', data }
    }
    void loadDetail()
      .then((value) => { if (alive) setDetail(value) })
      .catch(() => { if (alive) setDetail(null) })
      .finally(() => { if (alive) setDetailBusy(false) })
    return () => { alive = false }
  }, [selection])
  useEffect(() => {
    if (detail) detailRef.current?.scrollIntoView({ block: 'nearest' })
  }, [detail])

  const playablePeriod = useMemo(
    () => (summary ? summary.topTracks.map((s) => s.track).filter((t) => t.playable) : []),
    [summary]
  )
  const playableYearAgo = useMemo(
    () => (summary?.yearAgo ? summary.yearAgo.topTracks.map((s) => s.track).filter((t) => t.playable) : []),
    [summary]
  )

  const pickTimeline = (date: string) => {
    if (date.length === 7) {
      setMode('month')
      setMonth(date)
    } else {
      setMode('day')
      setDay(date)
    }
  }

  const timeline = summary?.timeline ?? []
  const maxPlays = Math.max(1, ...timeline.map((p) => p.plays))
  const labelStep = Math.max(1, Math.ceil(timeline.length / 10))

  const periodLabel = useMemo(() => {
    const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
    if (mode === 'month') {
      const [y, m] = month.split('-').map(Number)
      return cap(new Date(y, m - 1, 1).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }).replace(' г.', ''))
    }
    if (mode === 'day') {
      const [y, m, d] = day.split('-').map(Number)
      return cap(new Date(y, m - 1, d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).replace(' г.', ''))
    }
    const date = (key: string) => humanDate(new Date(key + 'T12:00:00').getTime()).replace(/\sг\.$/, '')
    return date(from) + ' — ' + date(to)
  }, [mode, month, day, from, to])
  const monthWord = useMemo(() => {
    const [y, m] = month.split('-').map(Number)
    return new Date(y, m - 1, 1).toLocaleDateString('ru-RU', { month: 'long' })
  }, [month])


  return (
    <div className="memory-page">
      <header className="memory-head ui-surface ui-surface--panel">
        <div className="memory-head-copy">
          <div className="memory-kicker">
            <IconWave width={14} height={14} /> Музыкальная память
          </div>
          <h1 className="memory-period-title">{periodLabel}</h1>
        </div>
        <div className="memory-actions">
          <button
            type="button"
            className="btn primary ui-action ui-action--primary"
            disabled={loading || !playablePeriod.length}
            onClick={() => playablePeriod.length && onPlay(playablePeriod[0], playablePeriod, 'collection')}
          >
            <IconPlay width={14} height={14} /> {mode === 'month' ? `Вернуться в ${monthWord}` : 'Включить подборку'}
          </button>
          {currentId && playablePeriod.some((track) => track.id === currentId) && (
            <button type="button" className="btn ghost ui-action ui-action--secondary" onClick={onToggle} title="Пауза или продолжить">
              {playing ? 'Пауза' : 'Продолжить'}
            </button>
          )}
        </div>
      </header>

      <section className="memory-controls ui-surface ui-surface--panel surface">
        <div className="memory-modes" role="group" onKeyDown={tabKeys} aria-label="Период">
          {(['day', 'month', 'range'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              className={`memory-mode ui-chip${mode === m ? ' active' : ''}`}
              onClick={() => setMode(m)}
            >
              {m === 'day' ? 'День' : m === 'month' ? 'Месяц' : 'Диапазон'}
            </button>
          ))}
        </div>
        <div className="memory-pickers">
          {mode === 'day' && (
            <label>
              Дата
              <input className="ui-field ui-field--input" type="date" value={day} max="2200-12-31" onChange={(e) => e.target.value && setDay(e.target.value)} />
            </label>
          )}
          {mode === 'month' && (
            <div className="memory-picker">
              <span>Месяц</span>
              <MonthPicker value={month} onChange={setMonth} />
            </div>
          )}
          {mode === 'range' && (
            <>
              <label>
                С
                <input className="ui-field ui-field--input" type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
              </label>
              <label>
                По
                <input className="ui-field ui-field--input" type="date" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} />
              </label>
            </>
          )}
          <button type="button" className="btn ghost ui-action ui-action--secondary memory-quick" onClick={() => { setMode('day'); setDay(ymd(new Date())) }}>
            Сегодня
          </button>
          <button
            type="button"
            className="btn ghost ui-action ui-action--secondary memory-quick"
            onClick={() => {
              setMode('day')
              setDay(yearAgoKey(new Date()))
            }}
          >
            Год назад
          </button>
        </div>
      </section>

      <section className="memory-card ui-surface ui-surface--panel surface memory-search-card">
        <div className="memory-card-head">
          <h2>Поиск по памяти</h2>
          <span>за всё время</span>
        </div>
        <label className="memory-search ui-field ui-field--box">
          <IconSearch width={15} height={15} />
          <input
            value={query}
            onChange={(e) => { setQuery(e.target.value); select(null) }}
            placeholder="Например, название песни или исполнитель"
            maxLength={120}
            aria-label="Поиск по песням и исполнителям"
          />
        </label>
        {searchFailed && <div role="alert" className="memory-error ui-error">Не удалось выполнить поиск.</div>}
        {searchBusy && <div className="memory-empty ui-empty">Ищу…</div>}
        {!searchBusy && search && (
          <div className="memory-search-results">
            {search.tracks.length === 0 && search.artists.length === 0 && (
              <div className="memory-empty ui-empty">Ничего не нашлось в музыкальной памяти.</div>
            )}
            {search.artists.length > 0 && (
              <div className="memory-search-artists">
                {search.artists.map((a) => (
                  <button
                    key={a.name}
                    type="button"
                    className="memory-chip ui-chip"
                    onClick={() => openArtist(a.name)}
                  >
                    {a.name} · {playsWord(a.plays)}
                  </button>
                ))}
              </div>
            )}
            {search.tracks.length > 0 && (
              <TrackRows
                rows={search.tracks}
                currentId={currentId}
                playing={playing}
                onPlay={onPlay}
                onOpen={openTrack}
                list={search.tracks.map((t) => t.track).filter((t) => t.playable)}
              />
            )}
          </div>
        )}
      </section>

      {(detailBusy || detail) && (
        <section ref={detailRef} className="memory-card ui-surface ui-surface--panel surface memory-detail">
          <div className="memory-card-head">
            <h2>
              {detail
                ? detail.kind === 'track'
                  ? detail.data.track.title || 'Без названия'
                  : detail.data.name
                : 'Загружаю статистику…'}
            </h2>
            <button type="button" className="btn ghost ui-action ui-action--secondary" onClick={() => { select(null) }}>
              Закрыть
            </button>
          </div>
          {detail?.kind === 'track' && (
            <>
              <div className="memory-detail-meta">
                <span>{detail.data.track.artist || 'Неизвестный исполнитель'}</span>
                <span>{playsWord(detail.data.plays)}</span>
                <span>{timeLabel(detail.data.secondsKnown, detail.data.seconds)}</span>
                <span>Впервые в истории — {humanDate(detail.data.firstPlayedAt)}</span>
                {detail.data.incomplete && <span>есть неполные данные старой истории</span>}
              </div>
              <h3>Динамика по месяцам</h3>
              <MonthBars points={detail.data.timeline} />
              {!detail.data.track.playable && <div className="memory-note">Запись помечена как недоступная: включить её нельзя.</div>}
            </>
          )}
          {detail?.kind === 'artist' && (
            <>
              <div className="memory-detail-meta">
                <span>Исполнитель</span>
                <span>{playsWord(detail.data.plays)}</span>
                <span>{timeLabel(detail.data.secondsKnown, detail.data.seconds)}</span>
                <span>треков: {detail.data.tracks}</span>
                <span>Впервые в истории — {humanDate(detail.data.firstPlayedAt)}</span>
                {detail.data.incomplete && <span>есть неполные данные старой истории</span>}
                <span>последнее: {humanDate(detail.data.lastPlayedAt)}</span>
              </div>
              <h3>Динамика интереса по месяцам</h3>
              <MonthBars points={detail.data.timeline} />
            </>
          )}
        </section>
      )}

      {loading && <div className="memory-status">Загружаю память…</div>}
      {error && (
        <div className="memory-error ui-error surface">
          <b>Не получилось прочитать память.</b> {error}
          <button type="button" className="btn ghost ui-action ui-action--secondary" onClick={() => refresh((n) => n + 1)}>Повторить</button>
        </div>
      )}

      {!loading && !error && summary && (
        <>
          <section className="memory-summary-line" aria-label="Итоги периода">
            <span><b>{playsWord(summary.totalPlays)}</b></span>
            <i aria-hidden="true">·</i>
            <span>{timeLabel(summary.secondsKnown, summary.totalSeconds)} музыки</span>
            {summary.secondsKnown ? <><i aria-hidden="true">·</i><span>полностью прослушано {summary.completedPlays}</span></> : null}
            <i aria-hidden="true">·</i>
            <span>{summary.uniqueTracks} {plural(summary.uniqueTracks, 'трек', 'трека', 'треков')} · {summary.uniqueArtists} {plural(summary.uniqueArtists, 'исполнитель', 'исполнителя', 'исполнителей')}</span>
            {summary.firstKnownAt ? <><i aria-hidden="true">·</i><span>история с {humanDate(summary.firstKnownAt)}</span></> : null}
          </section>

          {summary.incomplete && (
            <div className="memory-note">
              Из старой истории — {playsWord(summary.legacyPlays)}.
              Для каждой песни известен только последний запуск. Время и предыдущие повторы неизвестны.
            </div>
          )}

          <section className="memory-card ui-surface ui-surface--panel surface memory-timeline-card">
            <div className="memory-card-head">
              <h2>Динамика интереса</h2>
              <span>нажмите на столбец, чтобы открыть день или месяц</span>
            </div>
            {timeline.every((p) => p.plays === 0) ? (
              <div className="memory-empty ui-empty">За выбранный период запусков нет.</div>
            ) : (
              <div className={`memory-timeline${mode === 'range' ? ' months' : ''}`} role="group" aria-label="Запуски по времени">
                {timeline.map((p, i) => (
                  <button
                    key={p.date}
                    type="button"
                    className="memory-bar"
                    onClick={() => pickTimeline(p.date)}
                    title={`${pointLabel(p.date)}: ${playsWord(p.plays)}`}
                    aria-label={`${pointLabel(p.date)}: ${playsWord(p.plays)}`}
                  >
                    <i style={{ height: `${p.plays ? Math.max(4, (p.plays / maxPlays) * 85) : 0}%` }} />
                    <span>{i % labelStep === 0 ? (p.date.length === 7 ? p.date.slice(2).replace('-', '/') : mode === 'range' ? p.date.slice(-2) + '.' + p.date.slice(5, 7) : p.date.slice(-2)) : ''}</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <div className="memory-grid">
            <section className="memory-card ui-surface ui-surface--panel surface">
              <div className="memory-card-head">
                <h2>Топ треков</h2>
                <span>до 40 треков за период</span>
              </div>
              {summary.topTracks.length ? (
                <TrackRows
                  rows={summary.topTracks}
                  currentId={currentId}
                  playing={playing}
                  onPlay={onPlay}
                  onOpen={openTrack}
                  list={playablePeriod}
                />
              ) : (
                <div className="memory-empty ui-empty">В этот период здесь тихо. Попробуйте другой день или диапазон.</div>
              )}
            </section>

            <section className="memory-card ui-surface ui-surface--panel surface">
              <div className="memory-card-head">
                <h2>Топ исполнителей</h2>
                <span>до 20 исполнителей</span>
              </div>
              {summary.topArtists.length ? (
                <div className="memory-artists">
                  {summary.topArtists.map((a, i) => (
                    <button
                      key={a.name}
                      type="button"
                      className="memory-artist"
                      onClick={() => openArtist(a.name)}
                      aria-label={`Открыть исполнителя ${a.name}`}
                    >
                      <span className="memory-rank">{i + 1}</span>
                      <b>{a.name}</b>
                      <span>{playsWord(a.plays)} · {timeLabel(a.secondsKnown, a.seconds)}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="memory-empty ui-empty">Нет данных об исполнителях за этот период.</div>
              )}
            </section>
          </div>

          <section className="memory-card ui-surface ui-surface--panel surface memory-year-ago">
            <div className="memory-card-head">
              <h2>В этот день год назад</h2>
              <span>{summary.yearAgo ? summary.yearAgo.label : '—'}</span>
            </div>
            {summary.yearAgo && summary.yearAgo.totalPlays > 0 ? (
              <>
                <div className="memory-year-summary">
                  <span>{playsWord(summary.yearAgo.totalPlays)}</span>
                  <span>{timeLabel(summary.yearAgo.secondsKnown, summary.yearAgo.totalSeconds)}</span>
                  {playableYearAgo.length > 0 && (
                    <button
                      type="button"
                      className="btn ghost ui-action ui-action--secondary"
                      onClick={() => onPlay(playableYearAgo[0], playableYearAgo, 'collection')}
                    >
                      <IconPlay width={13} height={13} /> Включить тот день
                    </button>
                  )}
                </div>
                <TrackRows
                  rows={summary.yearAgo.topTracks}
                  currentId={currentId}
                  playing={playing}
                  onPlay={onPlay}
                  onOpen={openTrack}
                  list={playableYearAgo}
                />
              </>
            ) : (
              <div className="memory-empty ui-empty">В прошлом году в этот день записей нет.</div>
            )}
          </section>

          <section className="memory-card ui-surface ui-surface--panel surface">
            <div className="memory-card-head">
              <h2>Перестали часто звучать</h2>
              <span>по достоверным запускам без старой истории</span>
            </div>
            {summary.fadedInsufficient ? (
              <div className="memory-empty ui-empty">
                Сравнение появится через 30 дней после первого запуска в новом журнале.
                {summary.fadedReliableDays > 0 ? ` Прошло ${summary.fadedReliableDays} дн.` : ''}
              </div>
            ) : summary.fadedArtists.length ? (
              <div className="memory-faded">
                {summary.fadedArtists.map((a) => (
                  <div key={a.name}>
                    <b>{a.name}</b>
                    <span>
                      {a.previousPlays} → {playsWord(a.recentPlays)} · последний {humanDate(a.lastPlayedAt)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="memory-empty ui-empty">
                Пока нет исполнителей, которые раньше звучали часто, а за последние 30 дней почти исчезли.
              </div>
            )}
            <p className="memory-criteria">
              Сравниваем последние 30 дней с предыдущими 30 днями. Показываем исполнителей, у которых было
              от четырёх запусков, а осталось не больше одной шестой. Старую историю в расчёт не берём.
            </p>
          </section>
        </>
      )}

      <section className="memory-help">
        <h3>Как это считается</h3>
        <p>
          Каждое прослушивание, включая повтор, учитываем в день его начала по местному времени. Обе границы периода включены.
          Время складывается из прослушанных секунд без пауз, перемоток и ожидания загрузки.
          Песни и исполнители отсортированы по числу запусков, при равенстве — по времени прослушивания.
          Для 29 февраля берём 28 февраля прошлого года. Подборка включает доступные записи из топа периода.
          Очистка истории в библиотеке удаляет и музыкальную память.
        </p>
      </section>
    </div>
  )
}
