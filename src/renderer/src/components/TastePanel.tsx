import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { TasteArtist } from '../../../shared/types'
import { IconSearch } from './Icons'

/**
 * Идея 10: «Вкусы» — то, что «Течение» запомнило об артистах, и ручная
 * правка этого списка. Данные и правки живут на сервисной стороне
 * (`flowTasteList` / `flowTasteSet`), здесь только представление.
 */

interface TastePanelProps {
  onToast: (text: string, kind?: 'info' | 'error') => void
}

type TasteValue = -2 | -1 | 0 | 1 | 2
type TasteAction = number | 'block' | 'reset'

/** Больше 200 строк в настройках не нужно: сервер и так отдаёт не больше. */
const MAX_ROWS = 200

/** Свёрнутый список показывает только верхушку вкусов, чтобы настройки не растягивались. */
const TOP_ROWS = 10

/** Пять позиций «реже ↔ чаще». 0 — вернуть артиста авто-обучению. */
const VALUES: TasteValue[] = [-2, -1, 0, 1, 2]

/** Короткая цифра в кнопке + человеческое описание для скринридера. */
const VALUE_ARIA: Record<TasteValue, string> = {
  [-2]: 'намного реже',
  [-1]: 'реже',
  [0]: 'нейтрально, вернуть авто-обучению',
  [1]: 'чаще',
  [2]: 'намного чаще'
}

/** «+6» / «−3»: типографский минус, как в остальных подписях приложения. */
function fmtScore(score: number): string {
  const value = Math.round(score * 10) / 10
  if (value > 0) return `+${value}`
  if (value < 0) return `−${Math.abs(value)}`
  return '0'
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

/** Какая позиция сегмента подсвечена: ручная оценка кратна трём. */
function manualValue(artist: TasteArtist): TasteValue | null {
  if (!artist.manual || artist.blocked) return null
  const value = Math.max(-2, Math.min(2, Math.round(artist.score / 3)))
  return value as TasteValue
}

function toastForValue(name: string, value: number): string {
  if (value > 0) return `${name} будет звучать чаще`
  if (value < 0) return `${name} будет звучать реже`
  return `${name} снова под управлением Течения`
}

export default function TastePanel({ onToast }: TastePanelProps): JSX.Element {
  const [artists, setArtists] = useState<TasteArtist[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const alive = useRef(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await window.undertow.flowTasteList()
      if (!alive.current) return
      setArtists(list.slice(0, MAX_ROWS))
    } catch (e) {
      if (!alive.current) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
    }
  }, [load])

  /**
   * Одна правка = один запрос. Пока он идёт, строка disabled; после ответа
   * список берём из ответа сервера — повторного `flowTasteList` нет.
   */
  const change = async (artist: TasteArtist, value: TasteAction, message: string) => {
    if (loading || resetting || busy.size > 0) return
    setBusy((prev) => new Set(prev).add(artist.key))
    try {
      const list = await window.undertow.flowTasteSet(artist.name, value)
      if (!alive.current) return
      setArtists(list.slice(0, MAX_ROWS))
      onToast(message)
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      if (alive.current) {
        setBusy((prev) => {
          const next = new Set(prev)
          next.delete(artist.key)
          return next
        })
      }
    }
  }

  /** Фильтр на клиенте: 200 строк — это дёшево, запросов к серверу не нужно. */
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return artists
    return artists.filter((artist) => artist.name.toLowerCase().includes(needle))
  }, [artists, query])

  /** Свернуто: только топ-10 (или первые 10 найденных), развёрнуто — весь список. */
  const shown = expanded ? visible : visible.slice(0, TOP_ROWS)
  const hiddenCount = visible.length - shown.length

  /** Полный сброс вкусов потока (тот же, что в настройках Течения): оценки, ручные правки, запреты. */
  const resetAll = async () => {
    if (resetting || loading || busy.size > 0) return
    if (!confirmReset) {
      setConfirmReset(true)
      return
    }
    setResetting(true)
    try {
      await window.undertow.flowResetTaste()
      if (!alive.current) return
      setConfirmReset(false)
      setQuery('')
      setExpanded(false)
      onToast('Вкусы потока сброшены: артисты и пропущенные треки снова доступны')
      await load()
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      if (alive.current) setResetting(false)
    }
  }

  const hasArtists = artists.length > 0
  const countLabel = hasArtists
    ? `${artists.length} ${plural(artists.length, 'артист', 'артиста', 'артистов')}`
    : 'пусто'

  return (
    <section className="panel ui-surface ui-surface--panel taste-panel">
      <div className="panel-head">
        <div>
          <h2>Вкусы</h2>
          <p>Что Течение запомнило и чему вы можете научить его вручную</p>
        </div>
        <span className={`pill ui-badge${hasArtists ? ' ok' : ' off'}`}>{countLabel}</span>
      </div>

      <p className="taste-hint">Изменения применяются к следующему запуску Течения</p>

      {error ? (
        <div className="taste-error" role="alert">
          <span>Не удалось загрузить вкусы: {error}</span>
          <button type="button" onClick={() => void load()} disabled={loading || resetting || busy.size > 0}>
            Повторить
          </button>
        </div>
      ) : null}

      {hasArtists ? (
        <div className="taste-toolbar">
          <div className="taste-search ui-field ui-field--box">
            <IconSearch aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Найти артиста"
              aria-label="Поиск по имени артиста"
              spellCheck={false}
              autoComplete="off"
            />
            {query ? (
              <button
                type="button"
                className="taste-search-clear"
                aria-label="Очистить поиск"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            ) : null}
          </div>
          {query.trim() ? (
            <span className="taste-count">
              {visible.length ? `найдено: ${visible.length}` : 'ничего не найдено'}
            </span>
          ) : null}
        </div>
      ) : null}

      {loading && !hasArtists ? (
        <div className="taste-skeleton" role="status" aria-label="Загружаю список артистов" aria-busy="true">
          {[0, 1, 2, 3, 4].map((row) => (
            <div className="taste-skeleton-row" key={row}>
              <span className="taste-skeleton-line taste-skeleton-name" />
              <span className="taste-skeleton-line taste-skeleton-seg" />
            </div>
          ))}
        </div>
      ) : !hasArtists && !error ? (
        <div className="taste-empty">
          <b>Пока пусто</b>
          <span>Запустите Течение, и здесь появятся артисты</span>
        </div>
      ) : hasArtists && !visible.length ? (
        <div className="taste-empty">
          <b>Никого не нашли</b>
          <span>Попробуйте другое имя или очистите поиск</span>
        </div>
      ) : hasArtists ? (
        <ul className={`taste-list${loading ? ' is-loading' : ''}`} role="list" aria-busy={loading}>
          {shown.map((artist) => {
            const rowBusy = busy.has(artist.key)
            const actionsDisabled = loading || resetting || busy.size > 0
            const current = manualValue(artist)
            const scoreTone = artist.score > 0 ? ' plus' : artist.score < 0 ? ' minus' : ' zero'
            return (
              <li className={`taste-row${rowBusy ? ' busy' : ''}`} key={artist.key} role="listitem" aria-busy={rowBusy}>
                <div className="taste-main">
                  <span className="taste-name" title={artist.name}>
                    {artist.name}
                  </span>
                  <span className={`taste-score${scoreTone}`} title="Оценка в Течении">
                    {fmtScore(artist.score)}
                  </span>
                  {artist.manual ? <span className="taste-badge manual">вручную</span> : null}
                  {artist.blocked ? <span className="taste-badge blocked">не ставить</span> : null}
                </div>

                <div className="taste-controls">
                  <div className="taste-seg" role="group" aria-label={`Оценка артиста ${artist.name}`}>
                    {VALUES.map((value) => {
                      const active = current === value
                      const tone = value > 0 ? 'pos' : value < 0 ? 'neg' : 'zero'
                      return (
                        <button
                          key={value}
                          type="button"
                          className={`taste-seg-btn ui-chip ${tone}${active ? ' on' : ''}`}
                          aria-pressed={active}
                          aria-label={`${artist.name}: ${VALUE_ARIA[value]}`}
                          title={VALUE_ARIA[value]}
                          disabled={actionsDisabled}
                          onClick={() => void change(artist, value, toastForValue(artist.name, value))}
                        >
                          {fmtScore(value)}
                        </button>
                      )
                    })}
                  </div>

                  <div className="taste-actions">
                    <button
                      type="button"
                      className={`taste-action${artist.blocked ? ' on' : ''}`}
                      aria-pressed={artist.blocked}
                      aria-label={`${artist.blocked ? 'Разрешить' : 'Не ставить'} ${artist.name}`}
                      disabled={actionsDisabled}
                      onClick={() =>
                        void change(
                          artist,
                          artist.blocked ? 'reset' : 'block',
                          artist.blocked ? `${artist.name} снова в игре` : `Больше не ставим ${artist.name}`
                        )
                      }
                    >
                      {artist.blocked ? 'разрешить' : 'не ставить'}
                    </button>
                    {artist.manual || artist.blocked ? (
                      <button
                        type="button"
                        className="taste-action ghost"
                        aria-label={`Сбросить настройку для ${artist.name}`}
                        disabled={actionsDisabled}
                        onClick={() =>
                          void change(
                            artist,
                            'reset',
                            artist.blocked
                              ? `${artist.name} снова в игре`
                              : `${artist.name} снова под управлением Течения`
                          )
                        }
                      >
                        сбросить
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}

      {hasArtists && visible.length > TOP_ROWS ? (
        <div className="taste-more">
          <button
            type="button"
            className="ui-action ui-action--secondary ui-action--compact taste-more-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? 'Свернуть до 10' : `Показать все (${visible.length})`}
            {!expanded && hiddenCount > 0 ? <span className="taste-more-hint">ещё {hiddenCount}</span> : null}
          </button>
        </div>
      ) : null}

      <div className="panel-foot">
        <button className="link-btn" type="button" disabled={loading || resetting || busy.size > 0} onClick={() => void load()}>
          {loading ? 'Обновляю…' : 'Обновить'}
        </button>
        <button
          type="button"
          className={`ui-action ui-action--danger ui-action--compact${confirmReset ? ' confirm' : ''}`}
          disabled={loading || resetting || busy.size > 0 || !hasArtists}
          title="Сбросить все вкусы Течения: оценки артистов, ручные правки, запреты и пропуски"
          onClick={() => void resetAll()}
          onBlur={() => setConfirmReset(false)}
        >
          {resetting ? 'Сбрасываю…' : confirmReset ? 'Точно сбросить?' : 'Сбросить вкусы'}
        </button>
        <span className="taste-foot-hint">Правки хранятся на этом устройстве</span>
      </div>
    </section>
  )
}
