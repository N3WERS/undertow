import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Track, TrackVersion } from '../../../shared/types'
import type { RepeatMode } from '../audio/engine'
import { fmtTime } from '../format'
import Slider from './Slider'
import TrackVersions from './TrackVersions'
import TrackPanelHeader from './TrackPanelHeader'
import { BrandMark } from './Brand'
import { getProgress, useProgress } from '../audio/progress'
import CoverImage from './CoverImage'
import ArtistLine from './ArtistLine'
import { usePanelOrigin } from './usePanelOrigin'
import { removeOffline, saveTrack, useOffline } from '../offline'
import {
  IconCheck, IconShrink, IconSettings,
  IconDownload,
  IconExpand,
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
  IconRepeat,
  IconSearch,
  IconShuffle,
  IconText,
  IconVolume,
  IconWave
} from './Icons'

interface Props {
  flowActive?: boolean
  onReturn?: () => void
  track: Track | null
  playing: boolean
  resolving: boolean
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
  onSound: () => void
  onFindMusic: () => void
  /** последний DJ-стык (идея 12): короткий бейдж возле качества */
  dj?: {
    state: 'synced' | 'fallback'
    currentBpm?: number
    incomingBpm?: number
    rate?: number
  } | null
  /** закрыть другие поповеры плеера, чтобы открытым был только один */
  onClosePanels: () => void
  /** плеер под модальным оверлеем не должен получать фокус */
  inert?: boolean
}

// Только этот компонент подписан на частые обновления позиции.
function PlayerProgress({ track, resolving, duration: fallbackDuration, onSeek, inert }:
  Pick<Props, 'resolving' | 'duration' | 'onSeek' | 'inert'> & { track: Track }) {
  const live = useProgress()
  const [preview, setPreview] = useState<number | null>(null)
  const drag = useRef<AbortController | null>(null)
  const current = live.trackId === track.id
  const duration = current && Number.isFinite(live.duration) && live.duration > 0
    ? live.duration : Number.isFinite(fallbackDuration) && fallbackDuration > 0 ? fallbackDuration : 0
  const ready = current && !inert && !resolving && duration > 0
  const progress = current && !resolving ? Math.min(duration, Math.max(0, live.time)) : 0
  const dragging = ready && preview != null
  const ratio = dragging ? preview : duration ? progress / duration : 0
  const width = `${ratio * 100}%`
  const time = dragging ? preview * duration : progress

  // Смена трека, версии или окна не должна завершить чужую перемотку.
  useLayoutEffect(() => {
    setPreview(null)
    return () => {
      drag.current?.abort()
      drag.current = null
    }
  }, [track.id, ready, duration])

  const beginDrag = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (!ready || e.button !== 0 || drag.current) return
    e.preventDefault()
    const el = e.currentTarget
    const ratioAt = (x: number) => {
      const box = el.getBoundingClientRect()
      return Math.min(1, Math.max(0, (x - box.left) / Math.max(1, box.width)))
    }
    const controller = new AbortController()
    drag.current = controller
    const options = { signal: controller.signal }
    const cancel = () => {
      controller.abort()
      drag.current = null
      setPreview(null)
    }
    setPreview(ratioAt(e.clientX))
    window.addEventListener('mousemove', ev => setPreview(ratioAt(ev.clientX)), options)
    window.addEventListener('mouseup', ev => {
      if (ev.button !== 0) return
      cancel()
      if (getProgress().trackId === track.id) onSeek(ratioAt(ev.clientX) * duration)
    }, options)
    window.addEventListener('blur', cancel, options)
    document.addEventListener('visibilitychange', cancel, options)
    window.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        ev.stopPropagation()
        cancel()
      }
    }, { ...options, capture: true })
  }

  return (
    <>
      <div className={`player-progress-layer${dragging ? ' dragging' : ''}`} aria-hidden="true">
        <div className="player-progress-fill" style={{ width }} />
        <div className={`player-seek-track${ready ? '' : ' idle'}`}>
          <span className="player-seek-progress" style={{ width }} />
          {dragging && <span className="player-seek-preview" style={{ width }} />}
        </div>
      </div>
      <div
        className={`player-seek${dragging ? ' dragging' : ''}`}
        role="slider"
        aria-label="Прогресс трека"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(time)}
        aria-valuetext={resolving ? 'Загрузка' : duration ? fmtTime(time) + ' из ' + fmtTime(duration) : 'Длительность неизвестна'}
        aria-disabled={!ready}
        tabIndex={ready ? 0 : -1}
        onKeyDown={(e) => {
          if (!ready || dragging || e.altKey || e.ctrlKey || e.metaKey) return
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
            e.preventDefault()
            const target = e.key === 'Home' ? 0 : e.key === 'End' ? duration : progress + (e.key === 'ArrowLeft' ? -5 : 5)
            onSeek(Math.min(duration, Math.max(0, target)))
          }
        }}
        onMouseDown={beginDrag}
      >
        {ready && <span className="player-seek-knob" style={{ left: `clamp(12px, ${width}, 100% - 12px)` }} aria-hidden="true" />}
        {dragging ? (
          <span className="player-progress-tip" style={{ left: width, transform: `translateX(-${width})` }}>
            {fmtTime(time)} / {fmtTime(duration)}
          </span>
        ) : (
          <span className="player-seek-times">
            <span className="player-seek-now">{duration && !resolving ? fmtTime(progress) : '—:—'}</span>
            <span className="player-seek-total">{duration ? fmtTime(duration) : '—:—'}</span>
          </span>
        )}
      </div>
    </>
  )
}

export default function PlayerBar(p: Props) {
  const [more,setMore]=useState(false)
  const moreRef=useRef<HTMLButtonElement>(null)
  const menuRef=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(!more)return
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const outside=(e:Event)=>{
      if(!(e.target as Element).closest('.extras,.more-btn')) setMore(false)
    }
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.stopPropagation();setMore(false);moreRef.current?.focus()}
    }
    document.addEventListener('pointerdown',outside)
    document.addEventListener('focusin',outside)
    document.addEventListener('keydown',escape,true)
    return ()=>{
      document.removeEventListener('pointerdown',outside)
      document.removeEventListener('focusin',outside)
      document.removeEventListener('keydown',escape,true)
    }
  },[more])
  const versionsRef = useRef<HTMLDivElement>(null)
  const [saveError,setSaveError]=useState('')
  useEffect(()=>setSaveError(''),[p.track?.id])
  const offline = useOffline()
  const saveProgress = p.track ? offline.progress[p.track.id] : undefined
  const savedLocal = p.track ? offline.ids.has(p.track.id) : false
  usePanelOrigin(versionsRef, '.more-btn', Boolean(p.versions) && !p.inert)

  // список версий сменился (другой трек или новая загрузка) — фильтр сбрасываем

  // меню версий закрывается Esc: раньше оно «залипало»
  useEffect(() => {
    if (!p.versions || p.inert) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[aria-modal=true],.song-card,.palette')) {p.onVersions();moreRef.current?.focus()}
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [p.versions, p.onVersions,p.inert])

  const showingVersions=Boolean(p.versions)&&!p.inert
  useEffect(()=>{if(showingVersions)versionsRef.current?.querySelector<HTMLButtonElement>('button')?.focus()},[showingVersions])
  if (!p.track) {
    return (
      <footer className="player idle player-empty" inert={p.inert || undefined}>
        <div className="empty-player">
          <span className="empty-player-mark" aria-hidden="true">
            <BrandMark size={32}/>
          </span>
          <div className="empty-player-copy">
            <b>Ничего не играет</b>
            <span>Выбери трек на главной или найди его в поиске</span>
          </div>

          <button className="empty-player-find" onClick={p.onFindMusic}>
            <IconSearch width={15} height={15} />
            Найти музыку
          </button>
          <button className="ui-action ui-action--icon" title="Мини-плеер" onClick={()=>void window.undertow.setMini(true)}><IconShrink/>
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
        if (el.closest('button, a, input, .bar, .player-seek, .vol-bar, .player-tools, .versions-menu')) return
        p.onExpand()
      }}
    >
      <PlayerProgress key={p.track.id} track={p.track} resolving={p.resolving} inert={p.inert} duration={p.duration} onSeek={p.onSeek} />

      <div className={`now${p.track ? '' : ' now-empty'}`}>
        <button
          className="now-media"
          onClick={() => p.track && p.onExpand()}
          disabled={!p.track}
          title={p.track ? 'Открыть плеер' : undefined}
          aria-label="Открыть плеер"
          aria-haspopup="dialog"
        >
          <CoverImage
            key={p.track?.id ?? 'empty'}
            className="now-cover ui-cover"
            src={p.track?.coverUrl}
            seed={p.track?.id || p.track?.title || 'undertow'}
            loading="eager"
          />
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
        <div className="now-text" key={`meta-${p.track?.id ?? 'empty'}`}>
          <button className="now-title open-song-card" title={p.track.title+' · Открыть карточку песни'}
            onClick={()=>window.dispatchEvent(new CustomEvent('undertow:open-song-card',{detail:p.track}))}>{p.track.title}</button>
          <div className="now-artist" title={p.track.artist}><ArtistLine track={p.track} onOpenArtist={p.onOpenArtist}/></div>
        </div>
        {p.onReturn && <button className="water-return" onClick={p.onReturn}>К течению</button>}
        <div className="now-actions">
          <button
            className={`tbtn ui-action ui-action--icon like-tbtn${p.liked ? ' on' : ''}`}
            onClick={p.onLike}
            disabled={!p.track}
            title={p.liked ? 'Убрать из «Мне нравится»' : 'Мне нравится'}
            aria-pressed={p.liked}
          >
            <IconHeart width={15} height={15} filled={p.liked} />
          </button>
        </div>
      </div>

      <div className="transport">
        <div className="transport-row">
          <button
            className={`tbtn ui-action ui-action--icon edge${p.shuffled ? ' on' : ''}`}
            onClick={() => p.onShuffle(!p.shuffled)}
            disabled={p.flowActive || p.queueCount < 2}
            title={p.shuffled ? 'Перемешивание включено' : 'Перемешать очередь'}
            aria-pressed={p.shuffled}
          >
            <IconShuffle width={15} height={15} />
          </button>
          <button className="tbtn ui-action ui-action--icon" onClick={p.onPrev} disabled={!p.track} title="Предыдущий">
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
          <button className="tbtn ui-action ui-action--icon" onClick={p.onNext} disabled={!p.track} title="Следующий">
            <IconNext />
          </button>
          <button
            className={`tbtn ui-action ui-action--icon edge repeat-btn${p.repeat !== 'off' ? ' on' : ''}`}
            onClick={p.onCycleRepeat}
            disabled={!p.track}
            title={
              p.repeat === 'all'
                ? 'Повтор всей очереди — включить повтор текущего трека'
                : p.repeat === 'one'
                  ? 'Повтор текущего трека — выключить'
                  : 'Повтор выключен — включить повтор всей очереди'
            }
            aria-label={p.repeat==='one'?'Повтор одного трека':p.repeat==='all'?'Повтор очереди':'Повтор выключен'}
            aria-pressed={p.repeat !== 'off'}
          >
            <IconRepeat width={17} height={17} />
            {p.repeat === 'one' ? <span className="repeat-one">1</span> : null}
          </button>
        </div>
      </div>
      <div className="player-right">
        <div className="volume" role="group" aria-label="Громкость">
          <button className="icon-btn ui-action ui-action--icon" onClick={()=>p.onVolume(p.volume>0?0:.85)} title="Звук">{p.volume>0?<IconVolume/>:<IconMute/>}</button>
          <Slider knob className="bar vol-bar" label="Громкость" value={p.volume} onChange={p.onVolume}/>
        </div>
        <div className="player-tools">
          <button className="tool-btn queue-btn" title={p.flowActive ? 'История Течения' : `Очередь · ${p.queueCount}`} aria-pressed={p.queueOpen} onClick={p.onToggleQueue}><IconQueue/></button>
          <button className="tool-btn" title="Театр" onClick={p.onExpand}><IconExpand/></button>
          <button className="tool-btn more-btn" title="Ещё" aria-expanded={more} ref={moreRef} onClick={()=>{p.onClosePanels();setMore(!more)}}>•••</button>
        </div>
        {more && <div className="extras" ref={menuRef} onClick={e=>{
          e.stopPropagation()
          if((e.target as Element).closest('button:not(.save-tbtn,.norm-btn)')){setMore(false);moreRef.current?.focus()}
        }}>
          <div className="stream-info">{[p.source,p.quality,p.track.year,p.copyLabel,p.dj && (p.dj.state==='synced' ? 'DJ · '+p.dj.currentBpm+' → '+p.dj.incomingBpm+' BPM':'DJ · плавный переход')].filter(Boolean).join(' · ')}</div>
          <button className="lyrics-btn" disabled={!p.hasLyrics} onClick={p.onToggleLyrics}><IconText/>{p.hasLyrics?'Текст песни':'Текст не найден'}</button>
          <button className="alt-btn" onClick={p.onVersions}><IconLayers/>Другие версии</button>
          <button onClick={()=>window.dispatchEvent(new CustomEvent('undertow:open-song-card',{detail:p.track}))}><IconLayers/>Карточка песни</button>
          {p.track.album && <button onClick={()=>p.onOpenAlbum?.({id:p.track?.albumId,title:p.track!.album!,artist:p.track?.artist,trackTitle:p.track?.title})}><IconListPlus/>Открыть альбом</button>}
          <button onClick={p.onAddToPlaylist}><IconListPlus/>Добавить в плейлист</button>
          <button disabled={p.radioLoading} onClick={p.onRadio}><IconRadio/>{p.radioLoading?'Поиск…':'Радио по треку'}</button>
          <button onClick={p.onFlow}><IconWave/>Течение от трека</button>
          {p.track && !p.track.id.startsWith('local:') ? (
            <button
              className={`save-tbtn${savedLocal ? ' on' : ''}${saveProgress ? ' saving' : ''}`}
              onClick={() => {
                if (!p.track || saveProgress) return
                setSaveError('')
                void (savedLocal ? removeOffline(p.track.id) : saveTrack(p.track)).catch((e:unknown)=>setSaveError(e instanceof Error?e.message:'Повторите попытку'))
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
              {savedLocal?'Удалить локальную копию':'Сохранить локально'}{saveProgress?.percent != null ? (
                <span className="save-percent">{saveProgress.percent}%</span>
              ) : null}
            </button>
          ) : null}

          {saveError && <p role="alert" className="ui-error">{saveError}</p>}
          <button className="norm-btn"  aria-pressed={p.normalize} onClick={()=>p.onNormalize(!p.normalize)}><IconVolume/>Выравнивание {p.normalize?'✓':'выкл.'}</button>
          <button onClick={p.onSound}><IconSettings/>Настройки звука</button>
          <button className="mini-command" onClick={()=>void window.undertow.setMini(true)}><IconShrink/>Мини-плеер</button>
        </div>}
            {p.versions && !p.inert ? (
              <div className="versions-menu track-panel ui-surface ui-surface--raised" ref={versionsRef} role="dialog" aria-label="Версии трека">
                <TrackPanelHeader
                  track={p.track}
                  label="Другие версии"
                  detail={p.versions.loading ? undefined : String(p.versions.list.length)}
                  closeLabel="Закрыть версии"
                  onClose={p.onVersions}
                />
                <div className="alt-body">
                  <TrackVersions
                    track={p.track}
                    versions={p.versions}
                    copyLabel={p.copyLabel}
                    onPick={p.onPickVersion}
                    onAdd={p.onAddVersion}
                    onRestoreOriginal={p.onRestoreOriginal}
                  />
                </div>
              </div>
            ) : null}

      </div>
    </footer>
  )
}
