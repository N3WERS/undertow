import { useEffect, useRef, useState } from 'react'
import type { Track, TrackVersion } from '../../../shared/types'
import type { RepeatMode } from '../audio/engine'
import { fmtTime } from '../format'
import Slider from './Slider'
import WaterLine from './WaterLine'
import { useProgress } from '../audio/progress'
import { coverAt } from '../covers'
import ArtistLine from './ArtistLine'
import { usePanelOrigin } from './usePanelOrigin'
import { removeOffline, saveTrack, useOffline } from '../offline'
import { bandLabel, EQ_BANDS, EQ_PRESETS, presetFor, type EqSettings } from '../audio/eq'
import {
  IconCheck,
  IconDownload,
  IconEq,
  IconExpand,
  IconHeart,
  IconLayers,
  IconListPlus,
  IconMute,
  IconNext,
  IconPause,
  IconPlus,
  IconPlay,
  IconPrev,
  IconQueue,
  IconRadio,
  IconRepeat,
  IconSearch,
  IconShuffle,
  IconText,
  IconVolume,
  IconWave,
  IconX
} from './Icons'

interface Props {
  track: Track | null
  playing: boolean
  resolving: boolean
  progress: number
  duration: number
  volume: number
  quality: string | null
  source: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null
  /** название играющей копии, если она отличается от трека в очереди */
  copyLabel: string | null
  versions: { loading: boolean; list: TrackVersion[] } | null
  onVersions: () => void
  onPickVersion: (v: TrackVersion) => void
  onAddVersion: (v: TrackVersion) => void
  onRestoreOriginal: () => void
  onOpenArtist?: (target: { id?: string; name: string }) => void
  onOpenAlbum?: (target: { id?: string; title: string; artist?: string; trackTitle?: string }) => void
  queueCount: number
  queueOpen: boolean
  onToggleQueue: () => void
  shuffled: boolean
  onShuffle: (on: boolean) => void
  repeat: RepeatMode
  onCycleRepeat: () => void
  lyricsOpen: boolean
  onToggleLyrics: () => void
  /** слова реально нашлись — иначе кнопку не показываем */
  hasLyrics: boolean
  onRadio: () => void
  onFlow: () => void
  radioLoading?: boolean
  onAddToPlaylist: () => void
  /** RMS текущего трека 0…1 — «дыхание» подсветки */
  level?: number
  normalize: boolean
  onNormalize: (v: boolean) => void
  liked: boolean
  onLike: () => void
  onToggle: () => void
  onNext: () => void
  onPrev: () => void
  onSeek: (sec: number) => void
  onVolume: (v: number) => void
  /** открыть полноэкранный плеер */
  onExpand: () => void
  /** перейти в поиск, когда очередь пуста */
  onFindMusic: () => void
  eq: EqSettings
  onEq: (v: EqSettings) => void
  /** последний DJ-стык (идея 12): короткий бейдж возле качества */
  dj?: {
    state: 'synced' | 'fallback'
    currentBpm?: number
    incomingBpm?: number
    rate?: number
  } | null
  /** данные спектра для живой волны на «полу» плеера */
  getSpectrum: (out: Uint8Array) => boolean
  /** закрыть другие поповеры плеера, чтобы открытым был только один */
  onClosePanels: () => void
  /** плеер под модальным оверлеем не должен получать фокус */
  inert?: boolean
}

interface ProgressProps {
  track: Track | null
  resolving: boolean
  fallbackProgress: number
  fallbackDuration: number
  onSeek: (sec: number) => void
}

/** Только полоска прогресса подписана на 10 Гц. Остальной плеер не перерисовывается. */
function PlayerProgress({ track, resolving, fallbackProgress, fallbackDuration, onSeek }: ProgressProps) {
  const live = useProgress()
  const progressRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{ x: number; sec: number } | null>(null)
  const progress = track ? (live.trackId === track.id ? live.time : 0) : fallbackProgress
  const duration = (live.trackId === track?.id ? live.duration : 0) || fallbackDuration
  const pct = duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0

  const seekAt = (clientX: number): void => {
    const el = progressRef.current
    if (!el || duration <= 0) return
    const r = el.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    onSeek(ratio * duration)
  }
  const hoverAt = (clientX: number): void => {
    const el = progressRef.current
    if (!el || duration <= 0) return
    const r = el.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    setHover({ x: Math.min(Math.max(ratio * r.width, 38), r.width - 38), sec: ratio * duration })
  }

  return (
    <div
      className={`player-progress${!track ? ' idle' : ''}${resolving ? ' loading' : ''}`}
      ref={progressRef}
      role="slider"
      aria-label="Прогресс трека"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(progress)}
      tabIndex={track ? 0 : -1}
      onKeyDown={(e) => {
        if (!track || duration <= 0) return
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const delta = e.key === 'ArrowLeft' ? -5 : 5
          onSeek(Math.min(duration, Math.max(0, progress + delta)))
        }
      }}
      onMouseMove={(e) => hoverAt(e.clientX)}
      onMouseLeave={() => setHover(null)}
      onMouseDown={(e) => {
        if (!track || duration <= 0) return
        seekAt(e.clientX)
        const move = (ev: MouseEvent): void => {
          seekAt(ev.clientX)
          hoverAt(ev.clientX)
        }
        const up = (): void => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
        }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
      }}
    >
      <div className="player-progress-track">
        <div
          className="player-progress-fill"
          style={resolving ? undefined : { transform: `scaleX(${pct / 100})` }}
        />
      </div>
      {hover && track ? (
        <span className="player-progress-tip" style={{ left: `${hover.x}px` }}>
          {fmtTime(hover.sec)} <i>/</i> {fmtTime(duration)}
        </span>
      ) : null}
    </div>
  )
}

/** Меняет только CSS-переменную «дыхания» обложки, без перерисовки плеера. */
function RmsBinder({ level }: { level?: number }) {
  const live = useProgress()
  const last = useRef(-1)
  const lastAt = useRef(0)
  useEffect(() => {
    const value = Math.min(1, Math.max(0, level ?? live.rms))
    const now = performance.now()
    // Меняем переменную только на обложке и не чаще 5 раз в секунду:
    // иначе style recalc расходится по всему плееру.
    if (now - lastAt.current < 200 && level === undefined) return
    if (Math.abs(value - last.current) < 0.025 && level === undefined) return
    lastAt.current = now
    last.current = value
    const el = document.querySelector<HTMLElement>('.now-media')
    if (el) el.style.setProperty('--rms', value.toFixed(3))
  }, [level, live.rms])
  return null
}

export default function PlayerBar(p: Props) {
  const versionsRef = useRef<HTMLDivElement>(null)
  const eqRef = useRef<HTMLDivElement>(null)
  const eqWrapRef = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState<string | null>(null)
  const [eqOpen, setEqOpen] = useState(false)
  const eqPreset = presetFor(p.eq.gains)
  const offline = useOffline()
  const saveProgress = p.track ? offline.progress[p.track.id] : undefined
  const savedLocal = p.track ? offline.ids.has(p.track.id) : false
  usePanelOrigin(versionsRef, '.alt-btn', Boolean(p.versions))
  usePanelOrigin(eqRef, '.eq-btn', eqOpen)

  // список версий сменился (другой трек или новая загрузка) — фильтр сбрасываем
  useEffect(() => setFilter(null), [p.versions, p.track?.id])
  useEffect(() => {
    if (p.queueOpen || p.versions) setEqOpen(false)
  }, [p.queueOpen, p.versions])
  useEffect(() => {
    if (!eqOpen) return
    const onDown = (e: MouseEvent) => {
      if (!eqWrapRef.current?.contains(e.target as Node)) setEqOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEqOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [eqOpen])

  // меню версий тоже закрывается Esc, как и эквалайзер: раньше оно «залипало»
  useEffect(() => {
    if (!p.versions) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') p.onVersions()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [p.versions, p.onVersions])

  const counts = new Map<string, number>()
  for (const v of p.versions?.list ?? []) counts.set(v.label, (counts.get(v.label) ?? 0) + 1)
  const chips = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const shown = (p.versions?.list ?? []).filter((v) => !filter || v.label === filter)
  if (!p.track) {
    return (
      <footer className="player idle player-empty" inert={p.inert || undefined}>
        <div className="empty-player">
          <span className="empty-player-mark" aria-hidden="true">
            <span className="idle-bars">
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </span>
          </span>
          <div className="empty-player-copy">
            <b>Ничего не играет</b>
            <span>Выбери трек на главной или найди его в поиске</span>
          </div>
          <span className="empty-player-state">очередь пуста</span>
          <button className="empty-player-find" onClick={p.onFindMusic}>
            <IconSearch width={15} height={15} />
            Найти трек
          </button>
        </div>
      </footer>
    )
  }

  return (
    <footer
      className={`player${p.track && p.playing ? ' playing' : ''}${!p.track ? ' idle' : ''}${
        p.track && !p.playing ? ' paused' : ''
      }`}
      inert={p.inert || undefined}
      onClick={(e) => {
        if (!p.track) return
        const el = e.target as HTMLElement
        if (el.closest('button, a, input, .bar, .player-progress, .vol-bar, .player-tools, .alt-menu')) return
        p.onExpand()
      }}
    >
      <RmsBinder level={p.level} />
      <WaterLine getSpectrum={p.getSpectrum} height={74} className="player-water" />
      <WaterLine
        getSpectrum={p.getSpectrum}
        height={27}
        reflection
        className="player-water-reflection"
      />
      <PlayerProgress
        track={p.track}
        resolving={p.resolving}
        fallbackProgress={p.progress}
        fallbackDuration={p.duration}
        onSeek={p.onSeek}
      />

      <div className={`now${p.track ? '' : ' now-empty'}`}>
        <button
          className="now-media"
          onClick={() => p.track && p.onExpand()}
          disabled={!p.track}
          title={p.track ? 'Открыть плеер' : undefined}
          aria-label="Открыть плеер"
          aria-haspopup="dialog"
        >
          {p.track?.coverUrl ? (
            <img className="now-cover" src={coverAt(p.track.coverUrl, 160)} alt="" />
          ) : (
            <span className="now-cover idle-cover" aria-hidden="true">
              <IconWave width={24} height={24} />
            </span>
          )}
          <span className={`now-eq${p.track && p.playing ? ' on' : ''}`} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {p.track ? (
            <span className="now-expand" aria-hidden="true">
              <IconExpand width={17} height={17} />
            </span>
          ) : null}
        </button>
        <div className="now-text">
          <div className="now-title-row">
            <span className="now-title-wrap" data-full={p.track?.title ?? 'Ничего не играет'}>
              <span className="now-title">{p.track?.title ?? 'Ничего не играет'}</span>
            </span>
            {p.track ? (
              <>
                {p.source && (
                  <span
                    className={`src-pill ${p.source}`}
                    title={
                      p.source === 'yandex'
                        ? 'Играет с Яндекс.Музыки'
                        : p.source === 'local'
                          ? 'Играет локальная копия'
                          : p.source === 'soundcloud'
                            ? 'Играет с SoundCloud'
                            : 'Играет с YouTube'
                    }
                  >
                    {p.source === 'yandex'
                      ? 'YM'
                      : p.source === 'local'
                        ? 'LOCAL'
                        : p.source === 'soundcloud'
                          ? 'SC'
                          : 'YT'}
                  </span>
                )}
                {p.quality && (
                  <span className="quality" title="Формат и битрейт текущего потока">
                    {p.quality}
                  </span>
                )}
                {p.dj ? (
                  <span
                    className={`dj-chip${p.dj.state === 'synced' ? ' synced' : ''}`}
                    title={
                      p.dj.state === 'synced'
                        ? `DJ-переход: темп ×${(p.dj.rate ?? 1).toFixed(3)}`
                        : 'DJ-режим: для стыка не хватило BPM, прошёл обычный кроссфейд'
                    }
                  >
                    {p.dj.state === 'synced' && p.dj.currentBpm && p.dj.incomingBpm
                      ? `DJ ${p.dj.currentBpm}→${p.dj.incomingBpm}`
                      : p.dj.state === 'synced'
                        ? 'DJ'
                        : 'DJ без BPM'}
                  </span>
                ) : null}
                {p.track.year ? (
                  <span className="year-pill" title="Год выпуска">
                    {p.track.year}
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="now-artist">
            {p.track ? (
              <>
                <ArtistLine track={p.track} onOpenArtist={p.onOpenArtist} />
                {p.track.album && p.onOpenAlbum ? (
                  <>
                    <span className="now-sep"> · </span>
                    <button
                      className="artist-link"
                      title={`Открыть альбом: ${p.track.album}`}
                      onClick={() =>
                        p.onOpenAlbum?.({
                          id: p.track?.albumId,
                          title: p.track?.album as string,
                          artist: p.track?.artist,
                          trackTitle: p.track?.title
                        })
                      }
                    >
                      {p.track.album}
                    </button>
                  </>
                ) : null}
              </>
            ) : (
              'Выбери трек на главной или найди его в поиске'
            )}
          </div>
          {p.track && p.copyLabel ? (
            <div className="now-copy" title={p.copyLabel}>
              {p.copyLabel}
            </div>
          ) : null}
        </div>
        <span className="player-divider now-divider" aria-hidden="true" />
        <div className="now-actions">
          <button
            className={`tbtn like-tbtn${p.liked ? ' on' : ''}`}
            onClick={p.onLike}
            disabled={!p.track}
            title={p.liked ? 'Убрать из «Мне нравится»' : 'Мне нравится'}
            aria-pressed={p.liked}
          >
            <IconHeart width={15} height={15} filled={p.liked} />
          </button>
          {p.track ? (
            <button
              className={`tbtn save-tbtn${savedLocal ? ' on' : ''}${saveProgress ? ' saving' : ''}`}
              onClick={() => {
                if (!p.track || saveProgress) return
                if (savedLocal) void removeOffline(p.track.id).catch(() => undefined)
                else void saveTrack(p.track).catch(() => undefined)
              }}
              disabled={!p.track || Boolean(saveProgress)}
              title={
                saveProgress
                  ? `Сохраняю… ${saveProgress.percent ?? 0}%`
                  : savedLocal
                    ? 'Удалить локальную копию'
                    : 'Сохранить трек локально'
              }
              aria-pressed={savedLocal}
            >
              {savedLocal ? <IconCheck width={15} height={15} /> : <IconDownload width={15} height={15} />}
              {saveProgress?.percent != null ? (
                <span className="save-percent">{saveProgress.percent}%</span>
              ) : null}
            </button>
          ) : null}
        </div>
      </div>

      <div className="transport">
        <div className="transport-row">
          <button
            className={`tbtn edge${p.shuffled ? ' on' : ''}`}
            onClick={() => p.onShuffle(!p.shuffled)}
            disabled={p.queueCount < 2}
            title={p.shuffled ? 'Перемешивание включено' : 'Перемешать очередь'}
            aria-pressed={p.shuffled}
          >
            <IconShuffle width={15} height={15} />
          </button>
          <button className="tbtn" onClick={p.onPrev} disabled={!p.track} title="Предыдущий">
            <IconPrev />
          </button>
          <button
            className="tbtn main"
            onClick={p.onToggle}
            disabled={!p.track || p.resolving}
            title={p.playing ? 'Пауза (Space)' : 'Играть (Space)'}
          >
            {p.resolving ? <span className="spinner" /> : p.playing ? <IconPause /> : <IconPlay />}
          </button>
          <button className="tbtn" onClick={p.onNext} disabled={!p.track} title="Следующий">
            <IconNext />
          </button>
          <button
            className={`tbtn edge repeat-btn${p.repeat !== 'off' ? ' on' : ''}`}
            onClick={p.onCycleRepeat}
            disabled={!p.track}
            title={
              p.repeat === 'all'
                ? 'Повтор всей очереди — включить повтор текущего трека'
                : p.repeat === 'one'
                  ? 'Повтор текущего трека — выключить'
                  : 'Повтор выключен — включить повтор всей очереди'
            }
            aria-label="Повтор"
            aria-pressed={p.repeat !== 'off'}
          >
            <IconRepeat width={17} height={17} />
            {p.repeat === 'one' ? <span className="repeat-one">1</span> : null}
          </button>
        </div>

        {!p.track ? (
          <div className="idle-strip" aria-hidden="true">
            <span className="idle-bars">
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </span>
            <span>выбери трек — и волна подхватит</span>
          </div>
        ) : null}
      </div>
      <div className="player-right">
        {p.track ? (
          <div className="player-tools">
          {p.track && p.hasLyrics ? (
            <button
              className={`tool-btn lyrics-btn${p.lyricsOpen ? ' open' : ''}`}
              onClick={p.onToggleLyrics}
              title="Текст песни (LRCLIB)"
              aria-label="Текст песни"
              aria-pressed={p.lyricsOpen}
            >
              <IconText width={14} height={14} />
            </button>
          ) : null}
          {p.track ? (
            <div className="alt-wrap">
              <button
                className={`tool-btn alt-btn${p.versions ? ' open' : ''}`}
                onClick={p.onVersions}
                title="Другие версии: ремиксы, каверы, оркестр…"
                aria-label="Другие версии"
                aria-expanded={Boolean(p.versions)}
              >
                <IconLayers width={14} height={14} />
                {p.versions?.list.length ? (
                  <span className="tool-count">{p.versions.list.length}</span>
                ) : null}
              </button>
            {p.versions ? (
              <div className="alt-menu versions-menu" ref={versionsRef} role="dialog" aria-label="Версии трека">
                <div className="alt-head">
                  <span className={`panel-art${p.track.coverUrl ? '' : ' empty'}`}>
                    {p.track.coverUrl ? (
                      <img src={coverAt(p.track.coverUrl, 160)} alt="" />
                    ) : (
                      <IconLayers width={18} height={18} />
                    )}
                  </span>
                  <div className="panel-head-text">
                    <span className="panel-kicker">
                      Версии трека
                      <span className="panel-bars" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                    </span>
                    <b>{p.track.title}</b>
                    <span>
                      {p.track.artist} ·{' '}
                      {p.versions.loading ? 'ищу варианты…' : `всего ${p.versions.list.length}`}
                    </span>
                  </div>
                  <button className="icon-btn" onClick={p.onVersions} title="Закрыть версии">
                    <IconX width={14} height={14} />
                  </button>
                </div>
                <div className="alt-body">
                {p.copyLabel ? (
                  <button className="alt-item alt-restore" onClick={p.onRestoreOriginal}>
                    <span className="alt-title">↩ вернуть исходную запись</span>
                    <span className="alt-meta">играть оригинал из источника, а не копию</span>
                  </button>
                ) : null}
                {p.versions.loading ? (
                  <div className="alt-empty">
                    <span className="spinner" /> ищу ремиксы и каверы…
                  </div>
                ) : p.versions.list.length === 0 ? (
                  <div className="alt-empty">Других версий не нашлось</div>
                ) : (
                  <>
                    <div className="alt-chips">
                      <button
                        className={`alt-chip${filter ? '' : ' on'}`}
                        onClick={() => setFilter(null)}
                      >
                        все <i>{p.versions.list.length}</i>
                      </button>
                      {chips.map(([label, n]) => (
                        <button
                          key={label}
                          className={`alt-chip${filter === label ? ' on' : ''}`}
                          onClick={() => setFilter(filter === label ? null : label)}
                        >
                          {label} <i>{n}</i>
                        </button>
                      ))}
                    </div>
                    {shown.length === 0 ? (
                      <div className="alt-empty">
                        В этой категории пусто —{' '}
                        <button className="alt-link" onClick={() => setFilter(null)}>
                          показать все
                        </button>
                      </div>
                    ) : (
                      shown.map((v) => (
                        <div key={v.videoId} className="alt-version-row">
                          <button className="alt-main" onClick={() => p.onPickVersion(v)}>
                            <span className="alt-title">{v.title}</span>
                            <span className="alt-meta">
                              <span className="version-tag">{v.label}</span>
                              {v.channel} · {fmtTime(v.durationSec ?? 0)}
                            </span>
                          </button>
                          <button
                            className="alt-add"
                            onClick={() => p.onAddVersion(v)}
                            title="Добавить версию в очередь"
                          >
                            <IconPlus width={13} height={13} />
                          </button>
                        </div>
                      ))
                    )}
                  </>
                )}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
          <button
            className="tool-btn flow-btn"
            onClick={p.onFlow}
            disabled={!p.track}
            title="Течение от этого трека"
            aria-label="Течение от этого трека"
          >
            <IconWave width={14} height={14} />
          </button>
          <button
            className={`tool-btn radio-btn${p.radioLoading ? ' busy' : ''}`}
            onClick={p.onRadio}
            disabled={p.radioLoading || !p.track}
            title={p.radioLoading ? 'Ищу похожие треки…' : 'Радио по этому треку'}
            aria-label="Радио по этому треку"
          >
            {p.radioLoading ? <span className="spinner" /> : <IconRadio width={14} height={14} />}
          </button>
          <button
            className="tool-btn"
            onClick={p.onAddToPlaylist}
            title="Добавить трек в плейлист"
            aria-label="Добавить в плейлист"
          >
            <IconListPlus width={14} height={14} />
          </button>
          <div className="eq-wrap" ref={eqWrapRef}>
            <button
              className={`tool-btn eq-btn${p.eq.enabled ? ' on' : ''}${eqOpen ? ' open' : ''}`}
              onClick={() => {
                const next = !eqOpen
                if (next) p.onClosePanels()
                setEqOpen(next)
              }}
              title="Эквалайзер"
              aria-label="Эквалайзер"
              aria-haspopup="dialog"
              aria-expanded={eqOpen}
            >
              <IconEq width={15} height={15} />
              {p.eq.enabled && !eqOpen ? <span className="eq-on-dot" aria-hidden="true" /> : null}
            </button>
            {eqOpen ? (
              <div className="eq-pop" ref={eqRef} role="dialog" aria-label="Эквалайзер">
                <div className="alt-head eq-pop-head">
                  <span className="panel-art eq-art" aria-hidden="true">
                    <IconEq width={19} height={19} />
                  </span>
                  <div className="panel-head-text">
                    <span className="panel-kicker">
                      Эквалайзер
                      <span className="panel-bars" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                    </span>
                    <b>{eqPreset?.label ?? 'Свой'}</b>
                    <span>
                      10 полос · Preamp {p.eq.preamp > 0 ? `+${p.eq.preamp}` : p.eq.preamp} дБ
                    </span>
                  </div>
                  <div className="eq-pop-actions">
                    <button
                      className={`eq-power${p.eq.enabled ? ' on' : ''}`}
                      onClick={() => p.onEq({ ...p.eq, enabled: !p.eq.enabled })}
                      aria-pressed={p.eq.enabled}
                    >
                      {p.eq.enabled ? 'вкл' : 'выкл'}
                    </button>
                    <button
                      className="icon-btn eq-close"
                      onClick={() => setEqOpen(false)}
                      title="Закрыть эквалайзер"
                      aria-label="Закрыть эквалайзер"
                    >
                      <IconX width={15} height={15} />
                    </button>
                  </div>
                </div>

                <div className="eq-pop-body">
                  <div className="eq-presets eq-pop-presets">
                    {EQ_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        className={`alt-chip eq-pop-preset${eqPreset?.id === preset.id ? ' on' : ''}`}
                        onClick={() => p.onEq({ ...p.eq, enabled: true, gains: [...preset.gains] })}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <div className={`eq-bands eq-pop-bands${p.eq.enabled ? '' : ' is-off'}`}>
                    {EQ_BANDS.map((hz, i) => (
                      <label className="eq-band" key={hz}>
                        <span className="eq-gain">
                          {p.eq.gains[i] > 0 ? `+${p.eq.gains[i]}` : p.eq.gains[i]}
                        </span>
                        <input
                          type="range"
                          min={-12}
                          max={12}
                          step={1}
                          value={p.eq.gains[i]}
                          aria-label={`${hz} Гц`}
                          onChange={(e) => {
                            const gains = [...p.eq.gains]
                            gains[i] = Number(e.target.value)
                            p.onEq({ ...p.eq, enabled: true, gains })
                          }}
                        />
                        <span className="eq-hz">{bandLabel(hz)}</span>
                      </label>
                    ))}
                  </div>

                  <div className="eq-pop-foot">
                    <div className="eq-preamp eq-pop-preamp">
                      <label htmlFor="eq-preamp-pop">Preamp</label>
                      <input
                        id="eq-preamp-pop"
                        type="range"
                        min={-12}
                        max={0}
                        step={1}
                        value={p.eq.preamp}
                        onChange={(e) =>
                          p.onEq({ ...p.eq, enabled: true, preamp: Number(e.target.value) })
                        }
                      />
                      <b>{p.eq.preamp} дБ</b>
                    </div>
                    <button
                      className="eq-reset"
                      onClick={() => p.onEq({ ...p.eq, preamp: 0, gains: EQ_BANDS.map(() => 0) })}
                    >
                      Сброс
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
          <span className="tool-sep" aria-hidden="true" />
          <button
            className={`tool-btn norm-btn${p.normalize ? ' on' : ''}`}
            onClick={() => p.onNormalize(!p.normalize)}
            title={
              p.normalize
                ? 'HQ: выравнивание громкости включено — нажми, чтобы выключить'
                : 'HQ: выравнивание громкости выключено — нажми, чтобы включить'
            }
            aria-pressed={p.normalize}
          >
            HQ
          </button>
          <button
            className={`tool-btn queue-btn${p.queueOpen ? ' open' : ''}`}
            onClick={p.onToggleQueue}
            title="Очередь воспроизведения"
            aria-pressed={p.queueOpen}
          >
            <IconQueue width={15} height={15} />
            {p.queueCount > 0 ? <span className="queue-btn-count">{p.queueCount}</span> : null}
          </button>
          </div>
        ) : null}
        {p.track ? <span className="player-divider" /> : null}
          <div
            className="volume"
            role="group"
            aria-label="Громкость"
          >
            <button className="icon-btn" onClick={() => p.onVolume(p.volume > 0 ? 0 : 0.85)} title="Звук">
              {p.volume > 0 ? <IconVolume /> : <IconMute />}
            </button>
            <Slider className="bar vol-bar" label="Громкость" value={p.volume} onChange={p.onVolume} />
          </div>
      </div>
    </footer>
  )
}
