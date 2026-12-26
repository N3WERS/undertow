import CoverImage from './CoverImage'
import { useCallback, useEffect, useState } from 'react'
import type { FlowReport } from '../../../shared/types'

/**
 * F2-2/F2-6: «Течение за неделю» — локальный отчёт без внешней аналитики.
 *
 * Данные берутся из `flowReport(7)` (flow-metrics.json: треки, секунды,
 * исходы по дням) и `flowDiscoveries()` (артисты, которых поток открыл).
 * Графики — обычные div-полосы: новых зависимостей и SVG-библиотек нет.
 */

interface Discovered {
  name: string
  coverUrl?: string
  at: number
}

/** Отчёт всегда за неделю: так совпадают и подпись, и число дней в барах. */
const WEEK_DAYS = 7

interface ViewState {
  loading: boolean
  error: string | null
  report: FlowReport | null
  discoveries: Discovered[]
}

const INITIAL: ViewState = { loading: true, error: null, report: null, discoveries: [] }

/** `2026-12-06` → `06.12` — короткая подпись под баром. */
function dayLabel(date: string): string {
  const [, month, day] = date.split('-')
  return month && day ? `${day}.${month}` : date
}

/** Минуты: до часа — «42 мин», дальше — «2 ч 15 мин». */
function fmtMinutes(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return '0 мин'
  if (minutes < 60) return `${minutes} мин`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`
}

/** Доли сервер отдаёт как 0..1 — показываем проценты и не выходим за 0..100. */
function fmtPercent(rate: number): string {
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

export default function FlowReportPanel() {
  const [state, setState] = useState<ViewState>(INITIAL)
  const [exporting, setExporting] = useState(false)
  const [exportNote, setExportNote] = useState<string | null>(null)

  const load = useCallback(async () => {
    setState((prev) => ({ ...prev, loading: true, error: null }))
    try {
      // открытия — необязательная часть: их сбой не должен ронять отчёт
      const [report, discoveries] = await Promise.all([
        window.undertow.flowReport(WEEK_DAYS),
        window.undertow.flowDiscoveries().catch<Discovered[]>(() => [])
      ])
      setState({ loading: false, error: null, report, discoveries: discoveries ?? [] })
    } catch (e) {
      setState({
        loading: false,
        error: e instanceof Error ? e.message : String(e),
        report: null,
        discoveries: []
      })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const exportFlow = useCallback(async () => {
    setExporting(true)
    setExportNote(null)
    try {
      const tracks = await window.undertow.flowTracks()
      if (!tracks.length) {
        setExportNote('В текущем потоке пока нет треков')
        return
      }
      const stamp = new Date().toLocaleDateString('ru-RU')
      const playlist = await window.undertow.playlistCreate(`Течение · отчёт · ${stamp}`)
      const added = await window.undertow.playlistAdd(playlist.id, tracks)
      setExportNote(`Сохранено в плейлист: ${added} треков`)
    } catch (e) {
      setExportNote(e instanceof Error ? e.message : String(e))
    } finally {
      setExporting(false)
    }
  }, [])

  const { loading, error, report, discoveries } = state
  const totals = report?.totals
  const hasData = Boolean(
    report && (report.daysActive > 0 || (totals && (totals.tracks > 0 || totals.sessions > 0)))
  )

  /** Дни от старого к сегодняшнему — так бары читаются слева направо как неделя. */
  const days = report ? [...report.days].reverse() : []
  const maxSeconds = Math.max(1, ...days.map((day) => day.seconds))
  // Открытия фильтруем тем же окном, что и отчёт: иначе в «неделю» попадут старые.
  const weekAgo = Date.now() - WEEK_DAYS * 86_400_000
  const topDiscoveries = discoveries.filter((artist) => artist.at >= weekAgo).slice(0, 6)

  return (
    <section className="panel ui-surface ui-surface--panel flow-report-panel">
      <div className="panel-head">
        <div>
          <h2>Течение за неделю</h2>
          <p>
            Локальный отчёт: сколько слушали, что дослушивали и каких артистов
            открыли. Считается на этом устройстве и никуда не отправляется.
          </p>
        </div>
        <span className={`pill ui-badge${hasData ? ' ok' : ' off'}`}>
          {report?.daysActive ? `${report.daysActive}/${WEEK_DAYS} дней` : 'нет данных'}
        </span>
      </div>

      {loading && !report ? (
        <div className="flow-report-skeleton" aria-live="polite" aria-busy="true">
          <span className="flow-skeleton flow-report-skeleton-line" />
          <span className="flow-skeleton flow-report-skeleton-line short" />
          <span className="flow-skeleton flow-report-skeleton-line" />
          <span className="flow-report-skeleton-text">Собираю отчёт…</span>
        </div>
      ) : error ? (
        <div className="flow-report-error" role="alert">
          <span>Не удалось собрать отчёт: {error}</span>
          <button type="button" onClick={() => void load()}>
            Повторить
          </button>
        </div>
      ) : !hasData ? (
        <div className="flow-report-empty">
          <b>На этой неделе поток ещё не запускался</b>
          <span>Запустите «Течение» — здесь появятся минуты, дослушивания и открытия.</span>
        </div>
      ) : (
        <>
          <div className="flow-report-stats" aria-label="Итоги недели">
            <span>
              <b>{fmtMinutes(totals?.seconds ?? 0)}</b>
              <i>прослушано</i>
            </span>
            <span>
              <b>{totals?.tracks ?? 0}</b>
              <i>{plural(totals?.tracks ?? 0, 'трек', 'трека', 'треков')}</i>
            </span>
            <span>
              <b>{fmtPercent(report?.completionRate ?? 0)}</b>
              <i>дослушано</i>
            </span>
            <span>
              <b>{fmtPercent(report?.skipRate ?? 0)}</b>
              <i>пропущено</i>
            </span>
            <span>
              <b>
                {report?.daysActive ?? 0}/{WEEK_DAYS}
              </b>
              <i>дней с потоком</i>
            </span>
            <span>
              <b>{Math.round(report?.averageSessionMinutes ?? 0)} мин</b>
              <i>средняя сессия</i>
            </span>
            <span>
              <b>{report?.newArtists ?? 0}</b>
              <i>{plural(report?.newArtists ?? 0, 'новый артист', 'новых артиста', 'новых артистов')}</i>
            </span>
          </div>

          <div className="flow-report-chart" aria-label="Минуты прослушивания по дням">
            <div className="flow-report-chart-head">
              <b>По дням</b>
              <span>минуты прослушивания</span>
            </div>
            {days.map((day, i) => {
              const width = Math.round((day.seconds / maxSeconds) * 100)
              const minutes = Math.round(day.seconds / 60)
              const isToday = i === days.length - 1
              return (
                <div className={`flow-report-day${isToday ? ' today' : ''}`} key={day.date}>
                  <span className="flow-report-day-label">
                    {dayLabel(day.date)}
                    {isToday ? <em>сегодня</em> : null}
                  </span>
                  <span className="flow-report-day-track">
                    <i
                      style={{ width: `${day.seconds > 0 ? Math.max(3, width) : 0}%` }}
                      title={`${dayLabel(day.date)}: ${fmtMinutes(day.seconds)}, треков ${day.tracks}`}
                    />
                  </span>
                  <span className="flow-report-day-value">
                    {day.seconds > 0 ? `${minutes} мин` : '—'}
                  </span>
                </div>
              )
            })}
          </div>

          {/* F2-6: компактная статистика «как работает поток» — без отдельного экрана. */}
          <div className="flow-report-outcomes">
            <div className="flow-report-outcomes-head">
              <b>Как работает поток</b>
              <span>что было с треками за неделю</span>
            </div>
            <div className="flow-report-outcome-grid">
              <span>
                <b>{totals?.completed ?? 0}</b>
                <i>дослушано</i>
              </span>
              <span>
                <b>{totals?.skipped ?? 0}</b>
                <i>пропущено</i>
              </span>
              <span>
                <b>{totals?.partial ?? 0}</b>
                <i>частично</i>
              </span>
              <span>
                <b>
                  {report?.daysActive ?? 0}/{WEEK_DAYS}
                </b>
                <i>дней с потоком</i>
              </span>
              <span>
                <b>{totals?.sessions ?? 0}</b>
                <i>{plural(totals?.sessions ?? 0, 'сессия', 'сессии', 'сессий')}</i>
              </span>
            </div>
          </div>

          {topDiscoveries.length > 0 ? (
            <div className="flow-report-discoveries">
              <div className="flow-report-chart-head">
                <b>Открытия недели</b>
                <span>артисты, которых вы ещё не слушали</span>
              </div>
              <div className="flow-report-discovery-list">
                {topDiscoveries.map((artist) => (
                  <span className="flow-report-discovery" key={artist.name} title={artist.name}>
                    <span className="flow-report-discovery-avatar">
                      {artist.coverUrl ? (
                        <CoverImage src={artist.coverUrl} seed={artist.name} />
                      ) : (
                        artist.name.charAt(0).toUpperCase()
                      )}
                    </span>
                    <span className="flow-report-discovery-name">{artist.name}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}

      <div className="panel-foot">
        <button
          className="link-btn"
          type="button"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? 'Обновляю…' : 'Обновить'}
        </button>
        <button
          className="link-btn"
          type="button"
          disabled={exporting}
          onClick={() => void exportFlow()}
          title="Сохранить треки текущего/прошлого потока в новый плейлист"
        >
          {exporting ? 'Сохраняю…' : 'Сохранить поток в плейлист'}
        </button>
        <span className="settings-hint">
          {exportNote ?? 'Данные только этого устройства · окно 7 дней'}
        </span>
      </div>
    </section>
  )
}
