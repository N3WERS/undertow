import { useCallback, useEffect, useRef, useState } from 'react'
import type { SongCardData, SongCardVariant, Track } from '../../../shared/types'
import { fmtTime } from '../format'
import { samePerformance } from '../../../shared/songCard'
import { IconClose, IconHeart, IconPlay } from './Icons'
import CoverImage from './CoverImage'

interface Props {
  track: Track
  currentId: string | null
  onPlay: (track: Track) => void
  onClose: () => void
  onChange: () => void
  onLike: (track: Track) => Promise<void>
}

const SOURCE_LABEL: Record<SongCardVariant['source'], string> = {
  youtube: 'YouTube Music',
  soundcloud: 'SoundCloud',
  yandex: 'Яндекс Музыка',
  local: 'Локальный файл'
}

export default function SongCard({ track, currentId, onPlay, onChange, onLike, onClose }: Props) {
  const [data, setData] = useState<SongCardData | null>(null)
  const [focus, setFocus] = useState(track)
  const [finding, setFinding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  const closeRef = useRef<HTMLButtonElement>(null)

  const request = useCallback(async (target: Track, call: () => Promise<SongCardData>, search = false) => {
    const id = ++seq.current
    setFinding(search)
    setError(null)
    try {
      const result = await call()
      if (id !== seq.current) return
      setData(result)
      setFocus(target)
    } catch (e) {
      if (id === seq.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (id === seq.current) setFinding(false)
    }
  }, [])

  useEffect(() => {
    const previous = document.activeElement
    closeRef.current?.focus()
    void request(track, () => window.undertow.songCard(track))
    return () => {
      seq.current++
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [track, request])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
      if (e.key === 'Tab') {
        const buttons = closeRef.current?.closest('section')?.querySelectorAll('button:not(:disabled)')
        if (!buttons?.length) return
        const first = buttons[0] as HTMLElement
        const last = buttons[buttons.length - 1] as HTMLElement
        if (document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault()
          const next = e.shiftKey ? last : first
          next.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const choose = (variant: Track | null) => {
    const target = !data?.sharedStats && variant ? variant : focus
    void request(target, async () => {
      const result = await window.undertow.songCardPreferred(target, variant)
      onChange()
      return result
    })
  }
  const setShared = (shared: boolean, target = focus) => {
    void request(target, async () => {
      const result = await window.undertow.songCardShared(target, shared)
      onChange()
      return result
    })
  }
  const like = (variant: Track) => request(focus, async () => {
    await onLike(variant)
    return window.undertow.songCard(focus)
  })
  const missing = data?.variants.find(v => v.preferred && !v.available)
  const cover = data?.variants.find((v) => v.id === track.id)?.track.coverUrl ?? track.coverUrl
  return (
    <div className="song-card-backdrop ui-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <section className="song-card ui-surface ui-surface--raised" role="dialog" aria-modal="true" aria-label="Единая карточка песни">
        <header className="song-card-head">
          <div className="song-card-art ui-cover"><CoverImage src={cover} seed={track.id || track.title} loading="eager" /></div>
          <div className="song-card-title">
            <span className="song-card-kicker">Единая карточка песни</span>
            <h2>{data?.title || track.title || 'Без названия'}</h2>
            <p>{data?.artist || track.artist || 'Неизвестный исполнитель'} · {data?.versionLabel || 'Версия'}</p>
          </div>
          <button type="button" ref={closeRef} className="song-card-close ui-action ui-action--icon ui-action--compact" onClick={onClose} aria-label="Закрыть карточку">
            <IconClose width={16} height={16} />
          </button>
        </header>

        {!data && !error && <div className="song-card-note">Собираю известные варианты…</div>}
        {error && <div className="song-card-error ui-error">{error}</div>}
        {data && (
          <>
            <div className="song-card-stats">
              <div><span>Запусков</span><b>{data.stats.plays}</b></div>
              <div><span>Время</span><b>{data.stats.secondsKnown ? fmtTime(data.stats.seconds) : 'неизвестно'}</b></div>
              <div><span>Лайков</span><b>{data.stats.likes}</b></div>
              <div><span>Вариантов</span><b>{data.variants.length}</b></div>
            </div>
            {data.stats.legacyPlays > 0 && (
              <div className="song-card-note">Старая история неполна. Запусков без данных о времени — {data.stats.legacyPlays}.</div>
            )}
            <div className="song-card-modes" role="group" aria-label="Статистика песни">
              <button
                type="button"
                className={`ui-chip${data.sharedStats ? ' on' : ''}`}
                aria-pressed={data.sharedStats}
                onClick={() => setShared(true)}
              >
                Общая статистика песни
              </button>
              <button
                type="button"
                className={`ui-chip${!data.sharedStats ? ' on' : ''}`}
                aria-pressed={!data.sharedStats}
                onClick={() => setShared(false)}
              >
                Только это исполнение
              </button>
            </div>
            {data.stats.firstPlayedAt > 0 && (
              <div className="song-card-note">
                Первый известный запуск · {new Date(data.stats.firstPlayedAt).toLocaleDateString('ru-RU')}
                {'   ·   '}Последний · {new Date(data.stats.lastPlayedAt).toLocaleDateString('ru-RU')}
              </div>
            )}
            {missing && !data.suggestion && (
              <div className="song-card-suggestion">Предпочтительная запись недоступна. Других доступных вариантов пока нет.</div>
            )}
            {data.suggestion && (
              <div className="song-card-suggestion">
                <div>
                  <b>Предпочтительная запись сейчас недоступна.</b>
                  <span>{data.suggestion.note} · {data.suggestion.track.title} · {SOURCE_LABEL[data.suggestion.source]}</span>
                </div>
                <button type="button" className="song-card-btn primary ui-action ui-action--primary" onClick={() => onPlay(data.suggestion!.track)}>
                  <IconPlay width={13} height={13} /> Включить предложенную
                </button>
              </div>
            )}
            <div className="song-card-actions">
              <button type="button" className="song-card-btn ui-action ui-action--secondary ui-action--compact" onClick={() => request(focus, () => window.undertow.songCardAttachLocal(focus))}>Добавить свой файл</button>
              <button type="button" className="song-card-btn ui-action ui-action--secondary ui-action--compact" onClick={() => request(focus, () => window.undertow.songCardFind(focus), true)} disabled={finding}>
                {finding ? 'Ищу варианты…' : 'Найти ещё варианты'}
              </button>
              {data.preferredTrackId && (
                <button type="button" className="song-card-btn ui-action ui-action--secondary ui-action--compact" onClick={() => choose(null)}>
                  Сбросить предпочтение
                </button>
              )}
            </div>
            <div className="song-card-list">
              {data.variants.map((v) => {
                const active = currentId === v.track.id
                const selected = samePerformance(v.track, focus)
                return (
                  <article key={v.id} className={`song-card-variant${v.preferred ? ' preferred' : ''}${!v.available ? ' unavailable' : ''}`}>
                    <div className="song-card-variant-main">
                      <b>{v.track.title || 'Без названия'}</b>
                      <span>{v.track.artist || 'Неизвестный исполнитель'} · {SOURCE_LABEL[v.source]} · {v.versionLabel}</span>
                      <span>
                        {v.track.durationSec ? fmtTime(v.track.durationSec) : 'длительность неизвестна'}
                        {v.note ? ` · ${v.note}` : ''}
                        {v.preferred ? ' · предпочтительная' : ''}
                        {!data.sharedStats && selected ? ' · в статистике' : ''}
                        {!v.available ? ' · недоступна' : ''}
                      </span>
                    </div>
                    <div className="song-card-variant-actions ui-action-row">
                      <button type="button" className="song-card-btn ui-action ui-action--secondary ui-action--compact song-heart" aria-pressed={v.liked}
                        title={v.liked ? 'Убрать лайк' : 'Поставить лайк'} onClick={() => like(v.track)}>
                        <IconHeart filled={v.liked} width={14} height={14} />
                      </button>
                      {!data.sharedStats && !selected && (
                        <button className="song-card-btn ui-action ui-action--secondary ui-action--compact" onClick={() => setShared(false, v.track)}>Статистика</button>
                      )}
                      <button
                        type="button"
                        className="song-card-btn primary ui-action ui-action--primary"
                        disabled={!v.available}
                        onClick={() => onPlay(v.track)}
                      >
                        <IconPlay width={12} height={12} /> {active ? 'Сначала' : 'Играть'}
                      </button>
                      {!v.available && v.track.playable && (
                        <button className="song-card-btn ui-action ui-action--secondary ui-action--compact" onClick={() => onPlay(v.track)}>Повторить</button>
                      )}
                      {!v.preferred && v.available && (
                        <button type="button" className="song-card-btn ui-action ui-action--secondary ui-action--compact song-choose" onClick={() => choose(v.track)}>
                          Сделать основной
                        </button>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
            <p className="song-card-help">
              {data.sharedStats
                ? 'История и лайки собраны по всей песне. Основная запись будет запускаться для всех её версий.'
                : 'У каждого исполнения свои история, лайки и основная запись. Общий выбор сохранён.'}
              {' '}Свой файл добавляется к исполнению в заголовке.
            </p>
          </>
        )}
      </section>
    </div>
  )
}
