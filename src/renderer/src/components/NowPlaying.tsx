import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Lyrics, Track, TrackVersion } from '../../../shared/types'
import { fmtTime } from '../format'
import { useProgress } from '../audio/progress'
import { useFocusTrap } from '../useFocusTrap'
import Slider from './Slider'
import ArtistLine from './ArtistLine'
import TheaterPanel, { type TheaterTab } from './TheaterPanel'
import ImmersionBackdrop from './ImmersionBackdrop'
import { IMMERSION_MODES, loadImmersionMode, saveImmersionMode, type ImmersionMode } from '../audio/immersion'
import { proceduralCover } from '../art'
import { animateCoverIn, animateCoverOut, cancelCoverTransition, animateFallbackOut } from './coverTransition'
import { removeOffline, saveTrack, useOffline } from '../offline'
import {
  IconCheck,
  IconDownload,
  IconHeart,
  IconLayers,
  IconListPlus,
  IconMute,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconQueue,
  IconRadio,
  IconText,
  IconVolume,
  IconWave,
  IconX
} from './Icons'

interface Props {
  track: Track
  playing: boolean
  resolving: boolean
  duration: number
  /** Спектр текущего аудиопотока. */
  getSpectrum: (out: Uint8Array) => boolean
  volume: number
  quality: string | null
  source: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null
  copyLabel: string | null
  versions: { loading: boolean; list: TrackVersion[] } | null
  onVersions: () => void
  onPickVersion: (v: TrackVersion) => void
  onAddVersion: (v: TrackVersion) => void
  onRestoreOriginal: () => void
  historyPanel?: React.ReactNode
  queue: Track[]
  queueIndex: number
  queueShuffled: boolean
  /** id треков Течения — бейджи в theater-очереди (F1-5). */
  flowIds: ReadonlySet<string>
  onQueuePlay: (at: number) => void
  onQueueMove: (from: number, to: number) => void
  onQueueRemove: (at: number) => void
  onQueueShuffle: (on: boolean) => void
  onQueueClear: () => void
  queueOpen: boolean
  onToggleQueue: () => void
  lyricsOpen: boolean
  onToggleLyrics: () => void
  hasLyrics: boolean
  normalize: boolean
  onNormalize: (v: boolean) => void
  liked: boolean
  onLike: () => void
  onToggle: () => void
  onNext: () => void
  onPrev: () => void
  onSeek: (sec: number) => void
  onVolume: (v: number) => void
  onOpenArtist?: (target: { id?: string; name: string }) => void
  onOpenAlbum?: (target: { id?: string; title: string; artist?: string; trackTitle?: string }) => void
  onRadio: () => void
  onFlow: () => void
  radioLoading?: boolean
  onAddToPlaylist: () => void
  /** пока открыт модальный диалог, Esc не должен закрывать плеер */
  escBlocked?: boolean
  onClose: () => void
}

function sourceShort(source: Props['source']): string {
  if (source === 'yandex') return 'YM'
  if (source === 'local') return 'LOCAL'
  if (source === 'soundcloud') return 'SC'
  return 'YT'
}


/**
 * Прогресс театра живёт в отдельном компоненте: подписка на 10 Гц не должна
 * перерисовывать весь оверлей (обложку, очередь, панели) ради полосы.
 */
function Scrubbar(props: {
  resolving?: boolean
  trackId?: string | null
  fallbackDuration: number
  onSeek: (sec: number) => void
}): React.JSX.Element {
  const live = useProgress()
  const sameTrack = Boolean(props.trackId) && live.trackId === props.trackId
  const progress = sameTrack ? live.time : 0
  const duration = (sameTrack && live.duration > 0 ? live.duration : 0) || props.fallbackDuration
  return (
    <div className="theater-scrub">
      <span>{fmtTime(progress)}</span>
      <Slider
        className={`bar${props.resolving ? ' loading' : ''}`}
        fillClassName="bar-fill progress-fill"
        label="Прогресс трека"
        value={duration > 0 ? progress / duration : 0}
        valueText={`${fmtTime(progress)} / ${fmtTime(duration)}`}
        step={0.02}
        disabled={duration <= 0}
        onChange={(ratio) => {
          if (duration > 0) props.onSeek(ratio * duration)
        }}
      />
      <span>{fmtTime(duration)}</span>
    </div>
  )
}

/** Отдельная подписка, чтобы при смене строки не обновлять весь Театр. */
function CinemaLyric({ track }: { track: Track }) {
  const [lyrics, setLyrics] = useState<Lyrics | null>(null)
  useEffect(() => {
    let alive = true
    void window.undertow.lyrics(track)
      .then((result) => { if (alive) setLyrics(result) })
      .catch(() => { if (alive) setLyrics(null) })
    return () => { alive = false }
  }, [track])

  if (lyrics && !lyrics.instrumental && !lyrics.synced && lyrics.lines.some((line) => line.text.trim())) {
    return (
      <div className="cinema-lyric plain" tabIndex={0} role="region" aria-label="Текст песни">
        {lyrics.lines.map((line) => line.text).join('\n')}
      </div>
    )
  }
  return <SyncedLine lyrics={lyrics} track={track} />
}

function SyncedLine({ lyrics, track }: { lyrics: Lyrics | null; track: Track }) {
  const progress = useProgress()
  let text = ''
  if (lyrics?.synced && !lyrics.instrumental && progress.trackId === track.id) {
    for (const line of lyrics.lines) {
      if (line.t > progress.time + 0.25) break
      text = line.text.trim()
    }
  }
  return <h1 className="cinema-lyric" title={text || track.title}>{text || track.title}</h1>
}

/** Полноэкранный «сейчас играет»: крупный трек, нижняя панель и док действий. */
export default function NowPlaying(p: Props) {
  const offline = useOffline()
  const saveProgress = offline.progress[p.track.id]
  const savedLocal = offline.ids.has(p.track.id)
  const rootRef = useRef<HTMLElement>(null)
  const [immersion, setImmersion] = useState<ImmersionMode>(() => loadImmersionMode())
  useEffect(() => saveImmersionMode(immersion), [immersion])
  const [failedCover, setFailedCover] = useState<string>()
  const playRef = useRef<HTMLButtonElement>(null)
  // театр — модальный оверлей: Tab не должен уходить в скрытый PlayerBar/список.
  // Пока открыт выбор плейлиста, ловушка уступает фокус модалке поверх.
  useFocusTrap(rootRef, !p.escBlocked)

  const panel: TheaterTab | null = p.versions
    ? 'versions'
    : p.lyricsOpen
      ? 'lyrics'
      : p.queueOpen
        ? 'queue'
        : null

  useEffect(() => {
    // фокус — на «плей», а не на крестике: Space в театре должен ставить паузу,
    // а не закрывать оверлей
    if (playRef.current && !playRef.current.disabled) playRef.current.focus()
    else rootRef.current?.focus()
  }, [])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const target = root.querySelector<HTMLElement>('.theater-art-wrap .theater-art, .vinyl-wrap .vinyl-label')
    const source = document.querySelector<HTMLElement>('.player .now-cover')
    if (target && source) animateCoverIn(source, target)
    else cancelCoverTransition()
  }, [])

  const closeTheater = () => {
    const root = rootRef.current
    const target = root?.querySelector<HTMLElement>('.theater-art-wrap .theater-art, .vinyl-wrap .vinyl-label') ?? null
    const playerCover = document.querySelector<HTMLElement>('.player .now-cover')
    if (target && playerCover) animateCoverOut(target, playerCover)
    else animateFallbackOut(playerCover)
    p.onClose()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || p.escBlocked) return
      if (panel === 'versions') p.onVersions()
      else if (panel === 'lyrics') p.onToggleLyrics()
      else if (panel === 'queue') p.onToggleQueue()
      else closeTheater()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panel, p.escBlocked, p.onClose, p.onVersions, p.onToggleLyrics, p.onToggleQueue])

  const closePanel = () => {
    if (panel === 'versions') p.onVersions()
    else if (panel === 'lyrics') p.onToggleLyrics()
    else if (panel === 'queue') p.onToggleQueue()
  }

  const cover = p.track.coverUrl && p.track.coverUrl !== failedCover ? p.track.coverUrl : proceduralCover(p.track.id || p.track.title || 'undertow')

  return (
    <section
      ref={rootRef}
      className={`theater immersion-mode-${immersion}${panel ? ' has-panel' : ''}${p.playing ? '' : ' paused'}`}
      role="dialog"
      aria-modal="true"
      aria-label="Плеер"
      tabIndex={-1}
    >
      <ImmersionBackdrop mode={immersion} track={p.track} playing={p.playing} getSpectrum={p.getSpectrum} />

      <div className="theater-inner">
        <header className="theater-top">
          <span className="theater-kicker" title={p.track.title}>
            <i />
            {immersion === 'cinema' ? p.track.title : 'сейчас играет'}
          </span>
          <div
            className="immersion-switch"
            role="radiogroup"
            aria-label="Оформление театра"
            onKeyDown={(e) => {
              if (e.altKey || e.ctrlKey || e.metaKey) return
              const current = IMMERSION_MODES.findIndex((m) => m.id === immersion)
              let next = current
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (current + 1) % IMMERSION_MODES.length
              else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (current - 1 + IMMERSION_MODES.length) % IMMERSION_MODES.length
              else if (e.key === 'Home') next = 0
              else if (e.key === 'End') next = IMMERSION_MODES.length - 1
              else return
              e.preventDefault()
              e.stopPropagation()
              const id = IMMERSION_MODES[next].id
              setImmersion(id)
              e.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${id}"]`)?.focus()
            }}
          >
            {IMMERSION_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                data-mode={m.id}
                tabIndex={immersion === m.id ? 0 : -1}
                aria-checked={immersion === m.id}
                className={`immersion-switch-btn ui-chip${immersion === m.id ? ' active' : ''}`}
                title={m.hint}
                onClick={() => setImmersion(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>
          <button
            className="theater-close"
            onClick={closeTheater}
            title="Закрыть плеер (Esc)"
            aria-label="Закрыть плеер"
          >
            <IconX width={18} height={18} />
          </button>
        </header>

        <div className="theater-main">
          {immersion === 'vinyl' ? (
            <div className="theater-art-wrap vinyl-wrap">
              <div className="vinyl-record" key={p.track.id}>
                <div className="vinyl-grooves" />
                <div className="vinyl-label">
                  <img key={cover} src={cover} alt="" onError={() => { if (p.track.coverUrl) setFailedCover(p.track.coverUrl) }} />
                  {!p.track.coverUrl || p.track.coverUrl === failedCover ? <IconWave className="vinyl-fallback-icon" width={40} height={40} /> : null}
                </div>
                <div className="vinyl-shine" />
                <div className="vinyl-spindle" />
              </div>
              <div className="vinyl-tonearm" aria-hidden="true" />
              <div className="theater-badges">
                {p.source ? <span className={`src-pill ui-badge ${p.source}`}>{sourceShort(p.source)}</span> : null}
                {p.quality ? <span className="quality">{p.quality}</span> : null}
                {p.track.year ? <span className="year-pill ui-badge">{p.track.year}</span> : null}
              </div>
            </div>
          ) : immersion === 'minimal' || immersion === 'cinema' ? null : (
            <div className="theater-art-wrap">
              <div className={`theater-art${cover ? '' : ' empty'}`}>
                <img key={cover} src={cover} alt="" onError={() => { if (p.track.coverUrl) setFailedCover(p.track.coverUrl) }} />
              </div>
              <div className="theater-badges">
                {p.source ? <span className={`src-pill ui-badge ${p.source}`}>{sourceShort(p.source)}</span> : null}
                {p.quality ? <span className="quality">{p.quality}</span> : null}
                {p.track.year ? <span className="year-pill ui-badge">{p.track.year}</span> : null}
              </div>
            </div>
          )}

          <div className={`theater-info immersion-info-${immersion}`}>
            {immersion === 'minimal' ? (
              <div className="minimal-hero">
                <h1 className="minimal-title" title={p.track.title}>{p.track.title}</h1>
                <div className="minimal-artist"><ArtistLine track={p.track} onOpenArtist={p.onOpenArtist} /></div>
              </div>
            ) : immersion === 'cinema' ? (
              <>
                <CinemaLyric key={p.track.id} track={p.track} />
                <div className="cinema-meta">
                  <span className="cinema-artist"><ArtistLine track={p.track} onOpenArtist={p.onOpenArtist} /></span>
                  {p.track.album ? (
                    <button className="theater-album" onClick={() => p.onOpenAlbum?.({ id: p.track.albumId, title: p.track.album as string, artist: p.track.artist, trackTitle: p.track.title })} disabled={!p.onOpenAlbum} title="Открыть альбом">{p.track.album}</button>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <h1 className="theater-title" title={p.track.title}>{p.track.title}</h1>
                <div className="theater-artist"><ArtistLine track={p.track} onOpenArtist={p.onOpenArtist} /></div>
                {p.track.album ? (
                  <button className="theater-album" onClick={() => p.onOpenAlbum?.({ id: p.track.albumId, title: p.track.album as string, artist: p.track.artist, trackTitle: p.track.title })} disabled={!p.onOpenAlbum} title="Открыть альбом">{p.track.album}</button>
                ) : null}
              </>
            )}
            {p.copyLabel ? <div className="theater-copy">{p.copyLabel}</div> : null}

            <Scrubbar
              resolving={p.resolving}
              trackId={p.track.id}
              fallbackDuration={p.duration}
              onSeek={p.onSeek}
            />
            <div className="theater-transport">
              <button className="theater-step" onClick={p.onPrev} title="Предыдущий">
                <IconPrev width={22} height={22} />
              </button>
              <button
                ref={playRef}
                className="theater-play"
                onClick={p.onToggle}
                disabled={p.resolving}
                title={p.playing ? 'Пауза (Space)' : 'Играть (Space)'}
                aria-label={p.playing ? 'Пауза' : 'Играть'}
              >
                {p.resolving ? (
                  <span className="spinner" />
                ) : p.playing ? (
                  <IconPause width={26} height={26} />
                ) : (
                  <IconPlay width={26} height={26} />
                )}
              </button>
              <button className="theater-step" onClick={p.onNext} title="Следующий">
                <IconNext width={22} height={22} />
              </button>
            </div>

            <div className="theater-foot">
              <div className="theater-volume">
                <button
                  className="theater-step small"
                  onClick={() => p.onVolume(p.volume > 0 ? 0 : 0.85)}
                  title="Звук"
                >
                  {p.volume > 0 ? <IconVolume width={18} height={18} /> : <IconMute width={18} height={18} />}
                </button>
                <Slider
                  className="bar"
                  label="Громкость"
                  value={p.volume}
                  onChange={p.onVolume}
                  fineStep={0.01}
                />
              </div>
            </div>
          </div>

        </div>

        {panel ? (
          <TheaterPanel
            mode={panel}
            track={p.track}
            versions={p.versions}
            copyLabel={p.copyLabel}
            historyPanel={p.historyPanel} queue={p.queue}
            queueIndex={p.queueIndex}
            queueShuffled={p.queueShuffled}
            flowIds={p.flowIds}
            playing={p.playing}
            onClose={closePanel}
            onSeek={p.onSeek}
            onPickVersion={p.onPickVersion}
            onAddVersion={p.onAddVersion}
            onRestoreOriginal={p.onRestoreOriginal}
            onQueuePlay={p.onQueuePlay}
            onQueueMove={p.onQueueMove}
            onQueueRemove={p.onQueueRemove}
            onQueueShuffle={p.onQueueShuffle}
            onQueueClear={p.onQueueClear}
          />
        ) : null}

        <nav className="theater-dock" aria-label="Действия и окна плеера">
          <div className="theater-dock-group">
            <button
              className={`theater-dock-btn${p.liked ? ' on like' : ''}`}
              onClick={p.onLike}
              title={p.liked ? 'Убрать из «Мне нравится»' : 'Мне нравится'}
              aria-pressed={p.liked}
            >
              <IconHeart width={17} height={17} filled={p.liked} />
              <span>{p.liked ? 'в избранном' : 'нравится'}</span>
            </button>
            <button
              className={`theater-dock-btn${savedLocal ? ' on' : ''}${saveProgress ? ' saving' : ''}`}
              onClick={() => {
                if (saveProgress) return
                if (savedLocal) void removeOffline(p.track.id).catch(() => undefined)
                else void saveTrack(p.track).catch(() => undefined)
              }}
              disabled={Boolean(saveProgress)}
              title={
                saveProgress
                  ? `Сохраняю… ${saveProgress.percent ?? 0}%`
                  : savedLocal
                    ? 'Удалить локальную копию'
                    : 'Сохранить трек локально'
              }
              aria-pressed={savedLocal}
            >
              {savedLocal ? <IconCheck width={17} height={17} /> : <IconDownload width={17} height={17} />}
              <span>{saveProgress ? `${saveProgress.percent ?? 0}%` : savedLocal ? 'сохранено' : 'сохранить'}</span>
            </button>
            <button
              className={`theater-dock-btn${p.normalize ? ' on' : ''}`}
              onClick={() => p.onNormalize(!p.normalize)}
              title="Выравнивание громкости"
              aria-pressed={p.normalize}
            >
              <span className="theater-dock-hq">HQ</span>
              <span>звук</span>
            </button>
          </div>

          <span className="theater-dock-sep" aria-hidden="true" />

          <div className="theater-dock-group">
            <button className="theater-dock-btn" onClick={p.onFlow} title="Течение от этого трека">
              <IconWave width={17} height={17} />
              <span>течение</span>
            </button>
            <button
              className={`theater-dock-btn${p.radioLoading ? ' busy' : ''}`}
              onClick={p.onRadio}
              disabled={p.radioLoading}
              title="Запустить радио по этому треку"
            >
              {p.radioLoading ? <span className="spinner" /> : <IconRadio width={17} height={17} />}
              <span>{p.radioLoading ? 'ищу…' : 'радио'}</span>
            </button>
            <button
              className="theater-dock-btn"
              onClick={p.onAddToPlaylist}
              title="Добавить трек в плейлист"
            >
              <IconListPlus width={17} height={17} />
              <span>в плейлист</span>
            </button>
          </div>

          <span className="theater-dock-sep" aria-hidden="true" />

          <div className="theater-dock-group">
            <button
              className={`theater-dock-btn dock-tab${panel === 'versions' ? ' on' : ''}`}
              onClick={p.onVersions}
              title="Другие версии трека"
              aria-pressed={panel === 'versions'}
            >
              <IconLayers width={17} height={17} />
              <span>версии</span>
            </button>
            {p.hasLyrics ? (
              <button
                className={`theater-dock-btn dock-tab${panel === 'lyrics' ? ' on' : ''}`}
                onClick={p.onToggleLyrics}
                title="Текст песни"
                aria-pressed={panel === 'lyrics'}
              >
                <IconText width={17} height={17} />
                <span>текст</span>
              </button>
            ) : null}
            <button
              className={`theater-dock-btn dock-tab${panel === 'queue' ? ' on' : ''}`}
              onClick={p.onToggleQueue}
              title={p.historyPanel ? 'История Течения' : 'Очередь воспроизведения'}
              aria-pressed={panel === 'queue'}
            >
              <IconQueue width={17} height={17} />
              <span>очередь</span>
            </button>
          </div>
        </nav>
      </div>
    </section>
  )
}
