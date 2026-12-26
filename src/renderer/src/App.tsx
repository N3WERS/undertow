import { queueWindow } from '../../shared/queueWindow'
import { Activity, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Ocean from './components/Ocean'
import Navigation, { type View } from './components/Sidebar'
import HomeView from './components/Home'
import FlowHistory from './components/FlowHistory'
const FlowView = lazy(() => import('./components/FlowView'))
const SearchViewBase = lazy(() => import('./components/SearchView'))
const CommandPalette = lazy(() => import('./components/CommandPalette'))
const Settings = lazy(() => import('./components/Settings'))
import LibraryView from './components/LibraryView'
const SavedView = lazy(() => import('./components/SavedView'))
const QueuePanel = lazy(() => import('./components/QueuePanel'))
const BrowseView = lazy(() => import('./components/BrowseView'))
const ReleasesViewBase = lazy(() => import('./components/ReleasesView'))
const PlaylistsView = lazy(() => import('./components/PlaylistsView'))
const PlaylistPicker = lazy(() => import('./components/PlaylistPicker'))
const LyricsPanel = lazy(() => import('./components/LyricsPanel'))
const FlowRiver = lazy(() => import('./components/FlowRiver'))
const MusicMapView = lazy(() => import('./components/MusicMap'))
const MemoryView = lazy(() => import('./components/MemoryView'))
const SongCard = lazy(() => import('./components/SongCard'))
import PlayerBar from './components/PlayerBar'
const NowPlaying = lazy(() => import('./components/NowPlaying'))
const MiniPlayer = lazy(() => import('./components/MiniPlayer'))
import CloseDialog from './components/CloseDialog'

import { Splash } from './components/Brand'
import { createMemoryRecorder } from './audio/memory'
import { AudioEngine, type RepeatMode, type Snapshot } from './audio/engine'
import { loadSoundSettings, normalizeOutputDevices, currentOutput, saveSoundSettings, type OutputDeviceInfo, type SoundSettings } from './audio/sound'
import { getProgress, setProgress } from './audio/progress'
import { fmtDayShort, tracksCount } from './format'
import { onNotify } from './notify'
import { applyPalette, clearPalette, paletteFromUrl } from './lib/ambient'
import { applyMotionSetting, loadMotionEnabled, saveMotionEnabled } from './lib/motion'
import type { DjIntensity } from './components/DjPanel'
import type {
  AudioInfo,
  BrowsePage,
  LibrarySnapshot,
  ProviderState,
  ReleaseFeed,
  ReleaseItem,
  SavedAlbum,
  ChartScope,
  DpiStatus,
  FlowMode,
  FlowOptions,
  FlowRoute,
  FlowSkipReason,
  FlowTimelineItem,
  MusicMap,
  MusicMapNode,
  Section,
  TopChart,
  Track,
  TrackVersion,
  YoutubeImportProgress,
} from '../../shared/types'

// лента и поиск не должны перерисовываться 10 раз в секунду из-за прогресса плеера
const Home = memo(HomeView)
const SearchView = memo(SearchViewBase)
const ReleasesView = memo(ReleasesViewBase)

interface Toast {
  id: number
  text: string
  kind: 'info' | 'error'
  action?: { label: string; run: () => void }
}

let toastSeq = 0

const readNum = (key: string, fallback: number) => {
  const raw = localStorage.getItem(key)
  const n = raw === null ? NaN : Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/** F2-4: режим, выбранный на экране «Течения», действует на любой запуск. */
const FLOW_MODES: readonly FlowMode[] = ['moment', 'auto', 'calm', 'energetic', 'discovery', 'familiar']

function savedFlowMode(): FlowMode | undefined {
  try {
    const raw = localStorage.getItem('undertow.flowMode')
    return raw && (FLOW_MODES as readonly string[]).includes(raw) ? (raw as FlowMode) : undefined
  } catch {
    return undefined
  }
}

const EMPTY_SNAP: Snapshot = {
  playing: false,
  time: 0,
  duration: 0,
  rms: 0,
  gainDb: 0,
  trackId: null,
  buffering: false
}

type RadioSeed = { id?: string; name: string }

export default function App() {
  const [view, setView] = useState<View>('home')
  const [theaterOpen, setTheaterOpen] = useState(false)
  const previousView = useRef<View>('home')
  const browseTrigger = useRef<HTMLElement|null>(null)
  useEffect(()=>{
    if(view!=='search')previousView.current=view
  },[view])
  const theaterTrigger = useRef<HTMLElement|null>(null)
  useEffect(()=>{
    if(!theaterOpen && theaterTrigger.current){
      theaterTrigger.current.focus({preventScroll:true})
      theaterTrigger.current=null
    }
  },[theaterOpen])
  const [wave, setWave] = useState(() => Math.min(100, Math.max(0, readNum('undertow.wave',100))))
  const [scrolled, setScrolled] = useState(false)

  /** Вкладки библиотеки: сами треки, «Река» и «Карта» (были отдельными экранами). */
  const [libView, setLibView] = useState<'tracks' | 'river' | 'map'>('tracks')
  const [pickerTrack, setPickerTrack] = useState<Track | null>(null)
  const [lyricsOpen, setLyricsOpen] = useState(false)
  const [hasLyrics, setHasLyrics] = useState(false)
  const [sections, setSections] = useState<Section[]>([])
  const [chart, setChart] = useState<TopChart | null>(null)
  const [chartScope, setChartScope] = useState<ChartScope>(() => {
    const saved = localStorage.getItem('undertow.chartScope')
    return saved === 'world' || saved === 'us' ? saved : 'ru'
  })
  const currentScope = useRef(chartScope)
  currentScope.current = chartScope
  const [chartLoading, setChartLoading] = useState(true)
  const [loading, setLoading] = useState(true)
  const [homeError, setHomeError] = useState<string | null>(null)
  const [state, setState] = useState<ProviderState | null>(null)
  const [dpi, setDpi] = useState<DpiStatus | null>(null)
  const [settingsFocus, setSettingsFocus] = useState<'dpi' | 'updates' | 'sound' | null>(null)
  const dpiAutoTried = useRef(false)
  const [toasts, setToasts] = useState<Toast[]>([])

  const [snap, setSnap] = useState<Snapshot>(EMPTY_SNAP)
  const [track, setTrack] = useState<Track | null>(null)
  const [quality, setQuality] = useState<string | null>(null)
  const [source, setSource] = useState<'yandex' | 'youtube' | 'local' | 'soundcloud' | null>(null)
  const [versions, setVersions] = useState<{ loading: boolean; list: TrackVersion[] } | null>(null)
  /** исходный трек, от которого ищем версии: переживает переключение на версию */
  const versionBaseRef = useRef<Track | null>(null)
  /** поколение запроса версий: ответ для прошлого трека не должен открыть чужой список */
  const versionSeq = useRef(0)
  /** id треков из открытого списка версий: их переключение панель не закрывает */
  const versionIdsRef = useRef<Set<string>>(new Set())
  /** какая копия играет: показываем отдельной строкой под названием */
  const [copyLabel, setCopyLabel] = useState<string | null>(null)
  const [queueState, setQueueState] = useState<{ queue: Track[]; index: number; shuffled: boolean }>({
    queue: [],
    index: -1,
    shuffled: false
  })
  const [queueOpen, setQueueOpen] = useState(false)

  const [repeat, setRepeat] = useState<RepeatMode>('off')
  const [mini, setMini] = useState(false)
  const [closeAsk, setCloseAsk] = useState(false)
  const [palette, setPalette] = useState<'all' | 'library' | null>(null)
  const [resolving, setResolving] = useState(false)
  useEffect(() => {
    if (!track && theaterOpen) setTheaterOpen(false)
  }, [track, theaterOpen])

  useEffect(() => {
    let alive = true
    void window.undertow
      .miniState()
      .then((on) => {
        if (alive) setMini(on)
      })
      .catch(() => undefined)
    const off = window.undertow.onMiniChange((on) => setMini(on))
    return () => {
      alive = false
      off()
    }
  }, [])

  // Скрытое окно не должно крутить декоративные CSS-анимации.
  useEffect(() => {
    const sync = () => document.documentElement.classList.toggle('app-hidden', document.hidden)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      document.documentElement.classList.remove('app-hidden')
    }
  }, [])

  useEffect(() => {
    let alive = true
    const refresh = () => {
      void window.undertow
        .dpiStatus()
        .then((next) => {
          if (!alive) return
          setDpi(next)
          // Если обход был включён в прошлый раз — включаем его снова, иначе
          // после перезапуска YouTube снова едет на 20 секунд.
          //
          // Только в режиме службы: без неё включение идёт через запрос UAC, и
          // автовключение показывало бы системное окно прав при каждом старте.
          // Без службы пользователь включает обход вручную (один UAC-запрос).
          if (
            !dpiAutoTried.current &&
            next.state === 'off' &&
            next.mode === 'service' &&
            localStorage.getItem('undertow.dpi') === 'on'
          ) {
            dpiAutoTried.current = true
            void window.undertow
              .dpiSet(true)
              .then((after) => {
                if (alive) setDpi(after)
              })
              .catch(() => undefined)
          }
        })
        .catch(() => undefined)
    }
    refresh()
    const timer = window.setInterval(refresh, 15000)
    window.addEventListener('focus', refresh)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  useEffect(() => {
    const offRequest = window.undertow.onCloseRequest(() => setCloseAsk(true))
    const offDismiss = window.undertow.onCloseDismiss(() => setCloseAsk(false))
    return () => {
      offRequest()
      offDismiss()
    }
  }, [])

  const closeAction = useCallback((action: 'tray' | 'quit' | 'cancel') => {
    setCloseAsk(false)
    window.undertow.closeAction(action)
  }, [])

  useEffect(() => {
    if (!mini) return
    setTheaterOpen(false)
    setQueueOpen(false)
    setLyricsOpen(false)
    setVersions(null)
    setPickerTrack(null)
  }, [mini])
  const [volume, setVolume] = useState(() => readNum('undertow.volume', 0.85))
  const [crossfade, setCrossfade] = useState(() =>
    Math.max(0, Math.min(15, Math.round(readNum('undertow.crossfade', 0))))
  )
  const [normalize, setNormalize] = useState(() => localStorage.getItem('undertow.normalize') !== '0')
  const [ambient, setAmbient] = useState(() => localStorage.getItem('undertow.ambient') !== '0')
  const [motionEnabled, setMotionEnabled] = useState(() => loadMotionEnabled())
  useEffect(() => {
    applyMotionSetting(motionEnabled)
    saveMotionEnabled(motionEnabled)
  }, [motionEnabled])
  // Идея 12: DJ-режим и его интенсивность.
  const [dj, setDj] = useState(() => localStorage.getItem('undertow.dj') === '1')
  const [djIntensity, setDjIntensity] = useState<DjIntensity>(() => {
    const saved = localStorage.getItem('undertow.djIntensity')
    return saved === 'light' || saved === 'hard' ? saved : 'medium'
  })
  /** последний DJ-стык — для короткого бейджа в плеере */
  const [djStatus, setDjStatus] = useState<{
    state: 'synced' | 'fallback'
    currentBpm?: number
    incomingBpm?: number
    rate?: number
  } | null>(null)
  const djStatusTimer = useRef<number | null>(null)
  /** Один стабильный колбэк спектра: движок читается по ref. */
  const getSpectrum = useCallback(
    (out: Uint8Array): boolean => engineRef.current?.getSpectrum(out) ?? false,
    []
  )
  const [sound, setSound] = useState<SoundSettings>(() => loadSoundSettings())
  const [devices, setDevices] = useState<OutputDeviceInfo[]>([])
  const outputDeviceId = sound.outputDeviceId
  const deviceSupported = typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype && devices.some(d => !d.isDefault)
  const [audioInfo, setAudioInfo] = useState<AudioInfo | null>(null)
  const [songCardTrack, setSongCardTrack] = useState<Track | null>(null)
  const [defaultOutput, setDefaultOutput] = useState<{ id: string; name: string }>({ id: '', name: '' })
  // Идея 4: «Река сессии» — лента сыгранного и её состояния.
  const [river, setRiver] = useState<{
    items: FlowTimelineItem[]
    loading: boolean
    error: string | null
  }>({ items: [], loading: false, error: null })
  // Идея 9: «Карта музыки».
  const [mapData, setMapData] = useState<MusicMap | null>(null)
  const [mapLoading, setMapLoading] = useState(false)
  const [mapError, setMapError] = useState<string | null>(null)

  const [lib, setLib] = useState<LibrarySnapshot>({ likes: [], history: [], stats: { likes: 0, history: 0, updatedAt: null } })
  const [savedAlbums, setSavedAlbums] = useState<SavedAlbum[]>([])
  const [importing, setImporting] = useState(false)
  const [importingYoutube, setImportingYoutube] = useState(false)
  const [importProgress, setImportProgress] = useState<YoutubeImportProgress | null>(null)

  // живой прогресс переноса Яндекса в YouTube (оба вида импорта)
  useEffect(() => window.undertow.onImportProgress(setImportProgress), [])

  const engineRef = useRef<AudioEngine | null>(null)
  const adaptFlow = useCallback(() => {
    if (flowRef.current) void engineRef.current?.reorderFlow().catch(()=>undefined)
  }, [])
  useEffect(()=>{
    window.addEventListener('undertow:flow-reorder',adaptFlow)
    return ()=>window.removeEventListener('undertow:flow-reorder',adaptFlow)
  },[adaptFlow])
  const toastRef = useRef<(text: string, kind?: Toast['kind'], action?: Toast['action']) => void>(() => undefined)
  const currentId = track?.id ?? null
  // кнопка «текст» появляется только там, где LRCLIB реально что-то отдал
  useEffect(() => {
    let alive = true
    if (!track) {
      setHasLyrics(false)
      return
    }
    setHasLyrics(false)
    void window.undertow
      .lyricsHas(track)
      .then((yes) => {
        if (!alive) return
        setHasLyrics(yes)
        if (!yes) setLyricsOpen(false)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.id])

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info', action?: Toast['action']) => {
    const id = ++toastSeq
    setToasts((prev) => [...prev.filter(t=>t.text!==text).slice(-2), { id, text, kind, action }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), action ? 12000 : 5200)
  }, [])
  toastRef.current = toast
  // события из любых модулей (например, сохранение трека в TrackList)
  useEffect(() => onNotify((text, kind) => toast(text, kind)), [toast])

  /* ---------------------------- лента и состояние -------------------------- */

  const homeRequest = useRef(0)
  const loadHome = useCallback(async (background = false) => {
    const request = ++homeRequest.current
    if (!background) setLoading(true)
    if (!background)
      void window.undertow
        .homePreview?.()
        .then((rows) => {
          if (request === homeRequest.current && rows.length)
            setSections((prev) => (prev.length ? prev : rows))
        })
        .catch(() => undefined)
    try {
      const result = await window.undertow.home()
      if (request !== homeRequest.current) return
      setHomeError(null)
      setSections(result)
    } catch (e) {
      if (request === homeRequest.current) setHomeError(e instanceof Error ? e.message : String(e))
    } finally {
      if (request === homeRequest.current) setLoading(false)
    }
  }, [])

  // чарт грузим отдельно: если YouTube его не отдал, главная всё равно работает
  useEffect(() => {
    let alive = true
    setChartLoading(true)
    window.undertow
      .topChart(chartScope)
      .then((value) => {
        if (alive) setChart(value)
      })
      .catch(() => {
        // при смене региона не показываем чарт другой страны под новым заголовком
        if (alive) setChart((prev) => (prev?.scope === chartScope ? prev : null))
      })
      .finally(() => {
        if (alive) setChartLoading(false)
      })
    return () => {
      alive = false
    }
  }, [chartScope])

  const changeChartScope = useCallback((scope: ChartScope) => {
    localStorage.setItem('undertow.chartScope', scope)
    setChartScope(scope)
  }, [])

  /** Куда ведёт переход: id (Яндекс) или имя (YouTube-страница без id). */
  interface BrowseTarget {
    kind: 'artist' | 'album' | 'playlist'
    id?: string
    name?: string
    title: string
    artist?: string
    trackTitle?: string
  }

  const [browse, setBrowse] = useState<BrowseTarget | null>(null)
  const [browsePage, setBrowsePage] = useState<BrowsePage | null>(null)
  const [browseLoading, setBrowseLoading] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)

  // стек переходов: артист → альбом → назад возвращает на артиста, а не на главную
  const browseStack = useRef<BrowseTarget[]>([])
  /** Поколение запросов страницы: поздний ответ старого перехода не должен перетереть новый. */
  const pageSeq = useRef(0)

  const loadPage = useCallback(async (target: BrowseTarget) => {
    const seq = ++pageSeq.current
    setBrowsePage(null)
    setBrowseError(null)
    setBrowseLoading(true)
    try {
      const page =
        target.kind === 'artist'
          ? await window.undertow.artistPage({ id: target.id, name: target.name ?? target.title })
          : target.kind === 'playlist'
            ? await window.undertow.playlistPage(target.id ?? '')
            : await window.undertow.albumPage({
                id: target.id,
                title: target.title,
                artist: target.artist,
                trackTitle: target.trackTitle
              })
      if (seq !== pageSeq.current) return
      setBrowsePage(page)
    } catch (e) {
      if (seq !== pageSeq.current) return
      setBrowseError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === pageSeq.current) setBrowseLoading(false)
    }
  }, [])

  const openPage = useCallback(
    (target: BrowseTarget) => {
      if(!browseStack.current.length && document.activeElement instanceof HTMLElement)browseTrigger.current=document.activeElement
      setQueueOpen(false)
      browseStack.current.push(target)
      setBrowse(target)
      void loadPage(target)
    },
    [loadPage]
  )

  const openArtist = useCallback(
    (target: { id?: string; name: string }) =>
      openPage({ kind: 'artist', id: target.id, name: target.name, title: target.name }),
    [openPage]
  )
  const openAlbum = useCallback(
    (target: { id?: string; title: string; artist?: string; trackTitle?: string }) =>
      openPage({
        kind: 'album',
        id: target.id,
        title: target.title,
        artist: target.artist,
        trackTitle: target.trackTitle
      }),
    [openPage]
  )
  const openPlaylist = useCallback(
    (target: { id: string; title: string }) =>
      openPage({ kind: 'playlist', id: target.id, title: target.title }),
    [openPage]
  )

  /**
   * Страница уже загружена по ссылке из буфера — открываем её без повторного
   * запроса (main отдал готовый BrowsePage вместе с треками и id).
   */
  const openResolvedPage = useCallback((page: BrowsePage) => {
    pageSeq.current += 1
    browseStack.current.push({ kind: page.kind, id: page.id, title: page.title })
    setBrowseError(null)
    setBrowseLoading(false)
    setBrowse({ kind: page.kind, id: page.id, title: page.title })
    setBrowsePage(page)
  }, [])

  const closeBrowse = useCallback(() => {
    // отсекаем ответы уже закрытой страницы: они не должны «всплыть» позже
    pageSeq.current += 1
    browseStack.current = []
    setBrowse(null)
    setBrowsePage(null)
    setBrowseError(null)
  }, [])

  const backFromBrowse = useCallback(() => {
    browseStack.current.pop()
    const prev = browseStack.current[browseStack.current.length - 1]
    if (!prev) {
      closeBrowse()
      requestAnimationFrame(()=>browseTrigger.current?.focus({preventScroll:true}))
      return
    }
    setBrowse(prev)
    void loadPage(prev)
  }, [closeBrowse, loadPage])

  // секции, которые пользователь убрал с главной (живут в main, rec-prefs.json)
  const [hidden, setHidden] = useState<string[]>([])
  const hideSection = useCallback(
    async (sectionId: string) => {
      try {
        setHidden(await window.undertow.hideSection(sectionId))
        setSections((prev) => prev.filter((s) => s.id !== sectionId))
        toast('Секция скрыта')
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), 'error')
      }
    },
    [toast]
  )
  const restoreHidden = useCallback(async () => {
    try {
      await window.undertow.clearHiddenSections()
      setHidden([])
      await loadHome()
      toast('Скрытые секции вернулись')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    }
  }, [loadHome, toast])

  const [refreshing, setRefreshing] = useState(false)
  const refreshHome = useCallback(async () => {
    const request = ++homeRequest.current
    setRefreshing(true)
    setLoading(false)
    const chartRefresh = window.undertow
      .topChart(chartScope, true)
      .then((value) => {
        if (currentScope.current === chartScope) setChart(value)
      })
      .catch(() => undefined)
    try {
      const rows = await window.undertow.refreshHome()
      if (request !== homeRequest.current) return
      setHomeError(null)
      setLoading(false)
      setSections(rows)
      toast('Подборка пересобрана')
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      await chartRefresh
      setRefreshing(false)
    }
  }, [toast, chartScope])

  const reloadLibrary = useCallback(async () => {
    try {
      setLib(await window.undertow.library())
    } catch {
      // библиотека не критична для воспроизведения
    }
  }, [])

  // main дозаполнил длительности старых треков — перечитываем главную и
  // библиотеку, иначе в «Продолжить слушать» так и висело бы «—»
  useEffect(() => {
    const off = window.undertow.onDurations?.(() => {
      void loadHome()
      void reloadLibrary()
    })
    return off
  }, [loadHome, reloadLibrary])

  useEffect(() => {
    void reloadLibrary()
    void window.undertow.albumsList().then(setSavedAlbums).catch(() => setSavedAlbums([]))
    void window.undertow.hiddenSections().then(setHidden).catch(() => setHidden([]))
    void window.undertow.state().then(setState).catch(() => setState(null))

    // Обогащение библиотеки ходит в Яндекс пачками и не нужно для первого
    // кадра: даём главной и плееру спокойно появиться.
    const timer = window.setTimeout(() => {
      void window.undertow
        .enrichLibrary()
        .then((snap) => setLib(snap))
        .catch(() => {
          /* без Яндекса обогащать нечем */
        })
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [loadHome, reloadLibrary])

  const likedIds = useMemo(() => new Set(lib.likes.map((t) => t.id)), [lib.likes])
  const closePalette = useCallback(() => setPalette(null), [])
  const paletteNavigate = useCallback(
    (v: View) => {
      closeBrowse()
      setQueueOpen(false)
      setView(v)
    },
    [closeBrowse]
  )
  const paletteArtist = useCallback((name: string, id?: string) => void openArtist({ id, name }), [openArtist])
  const paletteAlbum = useCallback(
    (album: { id?: string; title: string; artist?: string }) => void openAlbum(album),
    [openAlbum]
  )
  const palettePlaylist = useCallback((id: string, title: string) => void openPlaylist({ id, title }), [openPlaylist])
  const paletteMini = useCallback(() => void window.undertow.setMini(true).then(setMini), [])


  // Первый запуск с подключённым Яндексом и пустой библиотекой: подтягиваем лайки сами
  useEffect(() => {
    if (autoImported.current) return
    if (!state?.yandex.active) return
    if (lib.likes.length > 0) return
    autoImported.current = true
    void importLikesRef.current?.()
  }, [state?.yandex.active, lib.likes.length])

  const toggleLike = useCallback(
    (t: Track) => {
      const liked = !likedIds.has(t.id)
      // оптимистично: сердечко реагирует сразу, main подтверждает запись
      setLib((prev) => ({
        ...prev,
        likes: liked ? [t, ...prev.likes.filter((x) => x.id !== t.id)] : prev.likes.filter((x) => x.id !== t.id),
        stats: { ...prev.stats, likes: liked ? prev.stats.likes + 1 : Math.max(0, prev.stats.likes - 1) }
      }))
      return window.undertow
        .like(t, liked)
        .then((res) => {
          if (liked) adaptFlow()
          if (res.syncError) toast(`Локально сохранено, Яндекс не принял: ${res.syncError}`, 'error')
        })
        .catch((e: Error) => toast(`Не сохранилось: ${e.message}`, 'error'))
    },
    [likedIds, toast]
  )

  const autoImported = useRef(false)
  const importLikesRef = useRef<null | (() => Promise<void>)>(null)
  const importYoutube = useCallback(async () => {
    setImportingYoutube(true)
    setImportProgress(null)
    try {
      const res = await window.undertow.importYandexToYoutube()
      await reloadLibrary()
      const left = res.cancelled
        ? `, остановлено, осталось ${res.remaining}`
        : res.remaining
          ? `, осталось ещё ${res.remaining}`
          : ''
      toast(
        res.imported > 0
          ? `Перенёс ${res.imported} треков из Яндекса в YouTube${left}`
          : `Не нашёл новых соответствий на YouTube${left}`
      )
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setImportingYoutube(false)
      setImportProgress(null)
    }
  }, [reloadLibrary, toast])
  const cancelImportYoutube = useCallback(() => {
    void window.undertow.cancelImportYoutube().catch(() => undefined)
  }, [])
  const importLikes = useCallback(async () => {
    setImporting(true)
    setImportProgress(null)
    try {
      const res = await window.undertow.importYandexLikes()
      await reloadLibrary()
      const failed = res.skipped > 0 ? `, не нашёл ${res.skipped}` : ''
      toast(
        res.imported > 0
          ? `Перенёс ${res.imported} лайков из Яндекса в YouTube${failed} — всего в библиотеке ${res.localTotal}`
          : `Новых YouTube-копий нет${failed} (в Яндексе ${res.total})`
      )
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setImporting(false)
      setImportProgress(null)
    }
  }, [reloadLibrary, toast])
  importLikesRef.current = importLikes

  /* --------------------------- сохранённые альбомы -------------------------- */

  const pageArtist =
    browsePage?.tracks[0]?.artist || browsePage?.subtitle?.split(' · ')[0] || ''
  const savedAlbum = useMemo(() => {
    if (!browsePage || browsePage.kind !== 'album') return null
    const sameTitle = (a: SavedAlbum) =>
      a.title.trim().toLowerCase() === browsePage.title.trim().toLowerCase() &&
      a.artist.trim().toLowerCase() === pageArtist.trim().toLowerCase()
    return savedAlbums.find((a) => a.id === browsePage.id || sameTitle(a)) ?? null
  }, [browsePage, pageArtist, savedAlbums])

  const toggleSavedAlbum = useCallback(async () => {
    if (!browsePage || browsePage.kind !== 'album') return
    try {
      if (savedAlbum) {
        setSavedAlbums(await window.undertow.albumsRemove(savedAlbum.id))
        toast(`Альбом убран из библиотеки: ${savedAlbum.title}`)
      } else {
        setSavedAlbums(await window.undertow.albumsSave(browsePage))
        toast(`Альбом сохранён в библиотеку: ${browsePage.title}`)
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    }
  }, [browsePage, savedAlbum, toast])

  const removeSavedAlbum = useCallback(
    async (album: SavedAlbum) => {
      try {
        setSavedAlbums(await window.undertow.albumsRemove(album.id))
        toast(`Альбом убран из библиотеки: ${album.title}`)
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), 'error')
      }
    },
    [toast]
  )

  /* ------------------- очередь между запусками (queue.json) ----------------- */

  // Сохранение на диск уже отложено в main. IPC отправляем при каждой правке.
  const persistQueue = useCallback((queue: Track[], index: number, shuffled: boolean) => {
    const snapshot = queueWindow(queue, index)
    const visible = flowRef.current && queue[index] ? {tracks:[queue[index],...(engineRef.current?.additions() ?? [])],index:0} : snapshot
    void window.undertow.queueSave({ ...visible, shuffled, flow:flowRef.current }).catch(() => undefined)
    return snapshot
  }, [])

  /* ------------------------------ движок звука ---------------------------- */

  const [pausedFlow, setPausedFlow] = useState<{ track: Track; position: number }>()
  const [canReturn, setCanReturn] = useState(false)
  const pendingReturn = useRef<import('../../shared/types').FlowPoint | undefined>(undefined)
  const checkpoint = useRef<() => void>(() => {})
  const flowRef = useRef(false)
  const lastListenRef = useRef<{ track: Track; duration: number; epoch: number; sessionId: string; offset: number } | null>(null)
  /**
   * Позиция для системных интеграций (SMTC/Discord/оверлей Windows).
   * `snap` намеренно не хранит время — иначе весь App перерисовывался бы 10 раз
   * в секунду; обновляем ref в onSnapshot и шлём его по троттлингу ~1 Гц.
   */
  const positionRef = useRef(0)
  // Ручной пропуск уже учтён в flow.feedback — не считаем его второй раз.
  const suppressSkipRef = useRef<string | null>(null)

  // Прогрев — это несколько тяжёлых resolve. Держим поколение: при смене
  // очереди старые таймеры больше не стреляют и не отбирают слоты у нового трека.
  const prewarmGen = useRef(0)
  const prewarmTimers = useRef<number[]>([])
  const cancelPrewarm = useCallback(() => {
    prewarmGen.current += 1
    for (const timer of prewarmTimers.current) window.clearTimeout(timer)
    prewarmTimers.current = []
  }, [])
  const schedulePrewarm = useCallback((t: Track, delay: number) => {
    if (document.hidden) return
    const gen = prewarmGen.current
    const timer = window.setTimeout(() => {
      prewarmTimers.current = prewarmTimers.current.filter((id) => id !== timer)
      if (gen !== prewarmGen.current) return
      void window.undertow.prewarm(t).catch(() => undefined)
    }, delay)
    prewarmTimers.current.push(timer)
  }, [])

  // Запрос нового Течения закрывает обучение предыдущего, но пока собирается
  // очередь, плеер продолжает звучать и время в памяти продолжает идти.
  const finishFlowListen = useCallback((seconds: number) => {
    const prev = lastListenRef.current
    lastListenRef.current = null
    if (!prev || prev.epoch !== flowEpochRef.current) return
    if (suppressSkipRef.current === prev.track.id) {
      suppressSkipRef.current = null
      return
    }
    seconds += prev.offset
    const duration = prev.duration
    const completed = duration > 0 && (seconds >= duration * 0.8 || duration - seconds <= 3)
    const skipped = seconds < (duration > 0 ? Math.min(20, duration * 0.25) : 20)
    const outcome = completed ? 'completed' : skipped ? 'skipped' : 'partial'
    void window.undertow.flowListen(outcome, prev.track, seconds).catch(() => undefined)
  }, [])

  useEffect(() => {
    let warned = false
    const memory = createMemoryRecorder(() => {
      if (!warned) toast('Не удалось сохранить прослушивание в музыкальной памяти', 'error')
      warned = true
    })
    let savedAt = 0
    checkpoint.current = () => {
      const active = lastListenRef.current
      const id = engine.queueTrack()?.id
      if (!active || !id || !flowRef.current) return
      savedAt = performance.now()
      void window.undertow.flowPoint({ id, sessionId: active.sessionId, position: engine.position(),
        listened: active.offset + engine.listenedSeconds(), added: engine.additions().map(t => t.id) }).catch(() => undefined)
    }
    void window.undertow.flowLast().then(last => {
      if (last?.available) {
        setCanReturn(true)
        setPausedFlow(prev => prev ?? last.paused)
      }
    }).catch(() => undefined)
    const engine = new AudioEngine({
      onSnapshot: (s) => {
        const current = lastListenRef.current
        if (current && s.duration > 0) current.duration = s.duration
        memory.update(s, engine)
        if (current && performance.now() - savedAt > 5000) checkpoint.current()
        positionRef.current = s.time
        setProgress(s.time, s.duration, s.rms, s.trackId)
        // в state попадают только редкие поля: время и уровень громкости идут
        // через отдельный стор, чтобы не перерисовывать списки на каждом тике
        setSnap((prev) =>
          prev.playing === s.playing &&
          prev.trackId === s.trackId &&
          prev.duration === s.duration &&
          Boolean(prev.buffering) === Boolean(s.buffering)
            ? prev
            : {
                ...prev,
                playing: s.playing,
                trackId: s.trackId,
                duration: s.duration,
                buffering: Boolean(s.buffering)
              }
        )
        if (s.duration > 0 && !flowRef.current) setResolving(false)
      },
      onSongUnavailable: t => {
        setResolving(false)
        setTrack(t)
        setSongCardTrack(t)
      },
      onFinished: (seconds) => {
        void memory.finish(seconds)
        finishFlowListen(seconds)
      },
      onStarted: (t, manual) => {
        setTrack(t)
        setResolving(false)
        const resume = flowRef.current && pendingReturn.current?.id === engine.queueTrack()?.id ? pendingReturn.current : undefined
        pendingReturn.current = undefined
        const sessionId = memory.start(t, resume)
        if (flowRef.current) {
          setCanReturn(true)
          lastListenRef.current = { track: t, duration: t.durationSec ?? 0, epoch: flowEpochRef.current,
            sessionId, offset: resume?.listened ?? 0 }
          checkpoint.current()
          if (resume) {
            // Preferences can change while a different source is playing.
            // Send them before the reorder IPC, without delaying audio.
            try {
              const tuning = JSON.parse(localStorage.getItem('undertow.flowTuning') ?? 'null')
              const novelty = JSON.parse(localStorage.getItem('undertow.flowOptions') ?? '{}')?.novelty
              if (tuning) void window.undertow.flowTune(tuning, false, savedFlowMode()).catch(() => undefined)
              if (Number.isFinite(novelty)) void window.undertow.flowNovelty(novelty).catch(() => undefined)
            } catch { /* Keep the saved session settings. */ }
            adaptFlow()
            return
          }
        }
        void window.undertow.addHistory(t).catch(() => undefined)
        if (manual) void window.undertow.flowSignal('replay', t).catch(() => undefined)
        if (flowRef.current) {
          void window.undertow.flowPlayed(t).then(adaptFlow).catch(() => undefined)
        }
        setLib((prev) =>
          prev.history[0]?.id === t.id
            ? prev
            : { ...prev, history: [t, ...prev.history.filter((x) => x.id !== t.id)].slice(0, 2000) }
        )
      },
      onTrackChange: (t) => {
        if (flowRef.current && t && lastListenRef.current?.track.id !== t.id) {
          setResolving(true)
          return
        }
        positionRef.current = 0
        setTrack(t)
        // полоска не должна показывать позицию прошлого трека, пока грузится новый
        setProgress(0, t?.durationSec ?? 0, 0, t?.id ?? null)
        setSnap((prev) => ({ ...prev, duration: t?.durationSec ?? 0, trackId: t?.id ?? null }))
        setResolving(false)
      },
      onQueue: (queue, index, shuffled) => {
        setQueueState({ queue, index, shuffled })
        const saved = persistQueue(queue, index, shuffled)
        // F1-5: правки очереди (удаление/перестановка/очистка/дозаправка) сразу
        // уходят в сессию Течения, чтобы main знал фактическую очередь.
        if (flowRef.current) {
          void window.undertow.flowQueue(saved.tracks, saved.index).catch(() => undefined)
          checkpoint.current()
        }
        refillRadio(queue.length, index)
        refillFlow(queue.length, index)
      },
      onRepeat: setRepeat,
      onError: (m, retry) => {
        // раньше `resolving` снимался только при успешном старте: ошибка резолва
        // оставляла кнопку play неактивной до следующей смены трека
        setResolving(false)
        toastRef.current(m, 'error', retry ? { label: 'Повторить', run: retry } : undefined)
      },
      onQuality: setQuality,
      onAudioInfo: setAudioInfo,
      onDj: (info) => {
        setDjStatus(info)
        if (djStatusTimer.current !== null) window.clearTimeout(djStatusTimer.current)
        // бейдж живёт пару секунд после стыка и не мешает слушать
        djStatusTimer.current = info
          ? window.setTimeout(() => setDjStatus(null), 9000)
          : null
      },
      onCopy: (sub, kind, approximate, main) => {
        setCopyLabel(sub)
        if (!sub || !main) return
        toastRef.current(
          kind === 'variant'
            ? `Играю выбранный вариант: ${main}`
            : approximate
              ? `Точной копии нет — играю похожий вариант с YouTube: ${main}`
              : `Яндекс недоступен — играю копию с YouTube: ${main}`
        )
      },
      onSource: (src, fb) => {
        setSource(src)
        if (!fb) setVersions(null)
      }
    })
    engine.setOptions({ volume, crossfadeSec: crossfade, normalization: normalize })
    engineRef.current = engine
    // для диагностики из CDP (spikes/cdp.mjs) — только в dev, в проде
    // window не должен давать доступ к движку и аудио-графу
    if (__DEV__) {
      ;(window as unknown as { __engine?: AudioEngine }).__engine = engine
    }
    const disconnectMemory = memory.connect(engine, () => checkpoint.current())
    return () => {
      disconnectMemory()
      if (__DEV__) {
        delete (window as unknown as { __engine?: AudioEngine }).__engine
      }
      engine.destroy()
      engineRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // возвращаем очередь с прошлого запуска: трек в плеере, звук — по кнопке play
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const saved = await window.undertow.queueGet()
        const engine = engineRef.current
        if (!alive || !engine || !saved?.tracks.length || playGen.current || engine.getQueue().length) return
        const flow = saved.flow ? await window.undertow.flowResume().catch(()=>null) : null
        if (!alive || playGen.current || engine.getQueue().length) return
        const queue = flow?.queue.length ? flow.queue : saved.tracks
        const index = flow?.queue.length ? flow.index : saved.index
        const track = queue[index]
        if (flow) {
          flowRef.current = true
          pendingReturn.current = flow.point
          setFlowActive(true)
          setCanReturn(true)
        }
        void engine.restore(queue,index,saved.shuffled,false,flow?.point)
        setProgress(flow?.point?.position ?? 0, track?.durationSec ?? 0, 0, track?.id ?? null)
        setTrack(track ?? null)
        setQueueState({ queue, index, shuffled: saved.shuffled })
        setSnap({
          playing: false,
          time: 0,
          duration: track?.durationSec ?? 0,
          rms: 0,
          gainDb: 0,
          trackId: track?.id ?? null,
          buffering: false
        })
        setResolving(false)
        setSource(track?.provider ?? null)
        toastRef.current('Продолжим с того места — нажми ▶')
        // пока пользователь читает экран, готовим только текущий и следующий:
        // остальные вперёд греет сам движок, когда трек уже играет
        if (track) schedulePrewarm(track, 500)
        const nextTrack = saved.tracks[saved.index + 1]
        if (nextTrack) schedulePrewarm(nextTrack, 2500)
      } catch {
        /* сохранённой очереди нет — обычный пустой старт */
      }
    })()
    return () => {
      alive = false
      cancelPrewarm()
    }
  }, [cancelPrewarm, schedulePrewarm])

  useEffect(() => {
    engineRef.current?.setOptions({ crossfadeSec: crossfade })
    localStorage.setItem('undertow.crossfade', String(crossfade))
  }, [crossfade])

  // Идея 12: DJ-режим живёт в localStorage и передаётся движку как опция.
  useEffect(() => {
    engineRef.current?.setOptions({ dj, djIntensity })
    localStorage.setItem('undertow.dj', dj ? '1' : '0')
    localStorage.setItem('undertow.djIntensity', djIntensity)
  }, [dj, djIntensity])

  // клик вне открытого окна закрывает его — так же, как эквалайзер
  useEffect(() => {
    if (theaterOpen || (!queueOpen && !versions && !lyricsOpen)) return
    const onDown = (e: MouseEvent) => {
      const target = e.target
      if (!(target instanceof Element) || target.closest('[aria-modal=true],.ui-backdrop,.theater')) return
      if (queueOpen && !target.closest('.queue-panel') && !target.closest('.player')) {
        setQueueOpen(false)
      }
      if (versions && !target.closest('.versions-menu') && !target.closest('.alt-btn')) {
        setVersions(null)
      }
      if (lyricsOpen && !target.closest('.lyrics-panel') && !target.closest('.lyrics-btn')) {
        setLyricsOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [queueOpen, versions, lyricsOpen,theaterOpen])

  useEffect(() => {
    engineRef.current?.setOptions({ normalization: normalize })
    localStorage.setItem('undertow.normalize', normalize ? '1' : '0')
  }, [normalize])

  useEffect(() => {
    engineRef.current?.setSound(sound.profiles[sound.activeRole])
    saveSoundSettings(sound)
  }, [sound])

  useEffect(() => {
    let alive = true
    void window.undertow.defaultOutput().then((info) => { if (alive) setDefaultOutput(info) }).catch(() => undefined)
    const off = window.undertow.onDefaultOutput((info) => setDefaultOutput(info))
    return () => { alive = false; off() }
  }, [])

  useEffect(() => {
    const md = navigator.mediaDevices
    if (!md?.enumerateDevices) return
    let generation = 0
    const refresh = async () => {
      const current = ++generation
      try {
        const list = await md.enumerateDevices()
        if (generation === current) setDevices(normalizeOutputDevices(list))
      } catch {
        if (generation === current) setDevices([])
      }
    }
    void refresh()
    md.addEventListener('devicechange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      md.removeEventListener('devicechange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  useEffect(() => {
    const available = devices.some(d => d.deviceId === outputDeviceId && !d.isDefault)
    engineRef.current?.setOutputDevice(available ? outputDeviceId : '')
  }, [devices, outputDeviceId])

  const outputRole = currentOutput(devices, defaultOutput, sound, audioInfo?.output).role
  useEffect(() => {
    setSound(prev => prev.activeRole === outputRole ? prev : { ...prev, activeRole: outputRole })
  }, [outputRole, sound.activeRole])

  useEffect(() => {
    const openCard = (e: Event) => {
      const t = (e as CustomEvent<Track>).detail
      if (!t || !t.id) return
      versionSeq.current++
      setQueueOpen(false)
      setLyricsOpen(false)
      setVersions(null)
      setPickerTrack(null)
      setSongCardTrack(t)
    }
    window.addEventListener('undertow:open-song-card', openCard)
    return () => window.removeEventListener('undertow:open-song-card', openCard)
  }, [])

  useEffect(() => {
    engineRef.current?.setOptions({ volume })
    localStorage.setItem('undertow.volume', String(volume))
  }, [volume])

  /* ------------------------------ управление ------------------------------ */

  // активное радио: пока оно задано, очередь дозаправляется само
  const radioRef = useRef<RadioSeed | null>(null)
  const radioBusy = useRef(false)

  const refillRadio = useCallback((len: number, index: number) => {
    const radio = radioRef.current
    if (!radio || radioBusy.current) return
    const active = () => radioRef.current === radio
    if (index < 0 || len === 0 || index < len - 4) return
    radioBusy.current = true
    void window.undertow
      .radioMore({ id: radio.id, name: radio.name })
      .then((tracks) => {
        if (!active()) return
        if (!tracks.length) {
          // похожие кончились — радио закончилось, очередь остаётся как есть
          radioRef.current = null
          return
        }
        engineRef.current?.appendQueue(tracks)
      })
      .catch(() => {
        if (active()) radioRef.current = null
      })
      .finally(() => {
        if (active() || !radioRef.current) radioBusy.current = false
      })
  }, [])

  // «Течение»: пока оно активно, очередь дозаправляется после каждого трека
  const flowBusy = useRef(false)
  const flowRetryTimer = useRef<number | null>(null)
  const flowRetryCount = useRef(0)
  const startSeqRef = useRef(0)
  const flowEpochRef = useRef(0)
  const [flowActive, setFlowActive] = useState(false)
  /** Почему поток закончился: «всё кончилось» и «сеть подвела» — разные сообщения. */
  const [flowEnded, setFlowEnded] = useState<'exhausted' | 'error' | null>(null)
  const [routeEntry, setFlowRoute] = useState<{id:string;route:FlowRoute | null} | null>(null)
  const flowRoute = routeEntry?.id === track?.id ? routeEntry?.route ?? null : null
  const [flowSaving, setFlowSaving] = useState(false)
  const [releases, setReleases] = useState<(ReleaseFeed & {loading:boolean}) | null>(null)
  const [flowLoading, setFlowLoading] = useState(false)

  // Спринт 2: пока Течение играет, заранее резолвим следующие 2–3 трека.
  const stopFlowRetry = useCallback(() => {
    if (flowRetryTimer.current !== null) {
      window.clearTimeout(flowRetryTimer.current)
      flowRetryTimer.current = null
    }
    flowRetryCount.current = 0
  }, [])

  const refillFlow = useCallback(
    (len: number, index: number) => {
      if (!flowRef.current || flowBusy.current) return
      if (index < 0 || len === 0 || len-index-1 > 4) return
      if (flowRetryTimer.current !== null) {
        window.clearTimeout(flowRetryTimer.current)
        flowRetryTimer.current = null
      }
      const retry = (): void => {
        flowBusy.current = false
        if (!flowRef.current) return
        const attempt = flowRetryCount.current + 1
        if (attempt > 3) {
          flowRetryCount.current = 0
          setFlowEnded('error')
          return
        }
        flowRetryCount.current = attempt
        const delay = attempt === 1 ? 2500 : attempt === 2 ? 5000 : 9000
        if (attempt === 1) toast('Не получилось добрать треки — попробую ещё раз')
        flowRetryTimer.current = window.setTimeout(() => {
          flowRetryTimer.current = null
          refillFlow(len, index)
        }, delay)
      }
      flowBusy.current = true
      const epoch = flowEpochRef.current
      void window.undertow
        .flowMore()
        .then((result) => {
          // пока refill был в пути, поток могли перезапустить или остановить
          if (epoch !== flowEpochRef.current || !flowRef.current) return
          const tracks = result?.tracks ?? []
          if (tracks.length) {
            flowBusy.current = false
            flowRetryCount.current = 0
            setFlowEnded(null)
            engineRef.current?.appendQueue(tracks)
            adaptFlow()
            return
          }
          flowBusy.current = false
          if (result?.retryable) {
            retry()
            return
          }
          // действительно кончились кандидаты
          flowRetryCount.current = 0
          setFlowEnded('exhausted')
        })
        .catch(() => {
          if (epoch !== flowEpochRef.current || !flowRef.current) return
          retry()
        })
    },
    [toast]
  )

  /**
   * Поколение воспроизведения: растёт на каждом ручном/программном старте.
   * Асинхронные сценарии (радио, похожее, релиз, Течение) запоминают номер до
   * await и после ответа сверяются с ним — иначе поздний ответ перетирал
   * очередь и играл чужой трек поверх выбора пользователя.
   */
  const playGen = useRef(0)

  const cancelStart = useCallback(() => {
    startSeqRef.current++
    setFlowLoading(false)
    void window.undertow.flowCancelStart().catch(()=>undefined)
  }, [])
  const playTrackNow = useCallback((t: Track, list: Track[], radio?: RadioSeed, inFlow = false, collection = false, exact = false) => {
    if (!inFlow) { cancelStart(); setFlowEnded(null) }
    playGen.current += 1
    radioBusy.current = false
    flowBusy.current = false
    stopFlowRetry()
    cancelPrewarm()
    const playable = list.filter((x) => x.playable)
    const at = playable.findIndex((x) => x.id === t.id)
    if (!inFlow) setTrack(t)
    else if (!flowRef.current) setTrack(null)
    setQuality(null)
    setResolving(true)
    if (flowRef.current) {
      if (!inFlow) {
        const interrupted = lastListenRef.current?.track ?? engineRef.current?.queueTrack()
        if (interrupted) setPausedFlow({ track: interrupted, position: engineRef.current?.position() ?? 0 })
        checkpoint.current()
      }
      lastListenRef.current = null
    }
    pendingReturn.current = undefined
    engineRef.current?.finishListening()
    engineRef.current?.flowQueue(inFlow)
    flowEpochRef.current += 1
    radioRef.current = radio ?? null
    flowRef.current = inFlow
    setFlowActive(inFlow)
    void engineRef.current?.setQueue(playable, at >= 0 ? at : 0, at >= 0 && !inFlow && !collection, exact)
  }, [cancelPrewarm, stopFlowRetry, cancelStart])


  const playTrack = useCallback(
    (t: Track, list: Track[], source?: RadioSeed | 'collection', exact = false) => {
      const radio = source === 'collection' ? undefined : source
      const collection = source !== undefined

      playTrackNow(t, list, radio, false, collection, exact)
    },
    [playTrackNow]
  )



  /**
   * Открыть страницу по вставленной ссылке.
   *
   * «Включить то, что по ссылке»: для плейлиста и альбома сразу запускаем
   * первый трек (страница при этом открыта), страницу исполнителя просто
   * показываем — там нечего играть автоматически.
   */
  const openLinkPage = useCallback(
    (page: BrowsePage) => {
      openResolvedPage(page)
      const first = page.tracks.find((t) => t.playable)
      if (page.kind !== 'artist' && first) playTrack(first, page.tracks, 'collection')
    },
    [openResolvedPage, playTrack]
  )

  const playSavedAlbum = useCallback(
    (album: SavedAlbum) => {
      const tracks = album.tracks.filter((t) => t.playable)
      if (!tracks.length) {
        toast(`В альбоме «${album.title}» нет доступных треков`, 'error')
        return
      }
      playTrack(tracks[0], tracks, 'collection')
    },
    [playTrack, toast]
  )

  const releaseRequest = useRef(0)
  const loadReleases = useCallback(
    async (force = false, status = false) => {
      const request = ++releaseRequest.current
      if (!status) setReleases((prev) => ({ items: [], updatedAt: 0, artists: 0, ...prev, loading: true }))
      try {
        const feed = await window.undertow.releases(force, status)
        if (request === releaseRequest.current) setReleases({ ...feed, loading: false })
      } catch (e) {
        if (request !== releaseRequest.current) return
        setReleases((prev) => (prev ? { ...prev, loading: false, checking: false, partial: true } : null))
        if (force) toast(`Не получил новинки: ${(e as Error).message}`, 'error')
      }
    },
    [toast]
  )

  useEffect(() => {
    if (view === 'home') void loadHome()
    if (view !== 'home' && view !== 'releases') return
    void loadReleases()
    const timer = window.setInterval(() => {
      if (document.hidden) return
      if (view === 'home') void loadHome(true)
      void loadReleases()
    }, 5 * 60_000)
    return () => window.clearInterval(timer)
  }, [view, loadHome, loadReleases])

  const libraryRevision = useRef({ likes: lib.likes, history: lib.history, savedAlbums })
  useEffect(() => {
    const prev = libraryRevision.current
    libraryRevision.current = { likes: lib.likes, history: lib.history, savedAlbums }
    if (prev.likes === lib.likes && prev.history === lib.history && prev.savedAlbums === savedAlbums) return
    if (view !== 'home' && view !== 'releases') return
    const timer = window.setTimeout(() => {
      if (view === 'home' && !refreshing) void loadHome(true)
      void loadReleases()
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [view, lib.likes, lib.history, savedAlbums, refreshing, loadHome, loadReleases])

  useEffect(() => {
    if (!releases?.checking || releases.loading || (view !== 'releases' && view !== 'home')) return
    const delay = view === 'home' && releases.items.length > 5 ? 30000 : 4000
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadReleases(false, true)
    }, delay)
    return () => window.clearInterval(timer)
  }, [view, releases, loadReleases])

  const openReleaseAlbum = useCallback(
    (rel: ReleaseItem) => openAlbum({ id: rel.albumId ? `yt-album:${rel.albumId}` : undefined, title: rel.title, artist: rel.artist }),
    [openAlbum]
  )

  const playRelease = useCallback(
    async (rel: ReleaseItem) => {
      const gen = playGen.current
      try {
        const page = await window.undertow.albumPage({
          id: rel.albumId ? `yt-album:${rel.albumId}` : undefined,
          title: rel.title,
          artist: rel.artist
        })
        // пока листали альбом, пользователь мог уже включить другой трек
        if (gen !== playGen.current) return
        if (!page.tracks.length) {
          toast('В этом релизе нет доступных треков', 'error')
          return
        }
        playTrack(page.tracks[0], page.tracks, 'collection')
      } catch (e) {
        if (gen !== playGen.current) return
        toast(`Не открылся релиз: ${(e as Error).message}`, 'error')
      }
    },
    [playTrack, toast]
  )

  const startFlow = useCallback(async (options?: FlowOptions): Promise<boolean> => {
    const gen = playGen.current
    radioRequest.current++
    setRadioLoading(false)
    const seq = ++startSeqRef.current
    stopFlowRetry()
    setFlowLoading(true)
    setFlowEnded(null)
    // F2-4: если экран не задал режим сам, берём выбранный в настройках Течения.
    const merged: FlowOptions = { ...options }
    try {
      merged.tuning ??= JSON.parse(localStorage.getItem('undertow.flowTuning') ?? 'null') ?? undefined
      merged.novelty ??= JSON.parse(localStorage.getItem('undertow.flowOptions') ?? '{}').novelty
    } catch { /* use provider defaults */ }
    if (!merged.mode) {
      const mode = savedFlowMode()
      if (mode) merged.mode = mode
    }
    try {

      const flow = await window.undertow.flowStart(merged)
      // пока собирали поток, пользователь мог запустить другое — это не ошибка
      if (seq !== startSeqRef.current || gen !== playGen.current) return false
      if (!flow.tracks.length) throw new Error('Не получилось собрать поток')
      // это запуск Течения, а не ручной выбор: диалог «Остановить?» не нужен
      playTrackNow(flow.tracks[0], flow.tracks, undefined, true)
      setFlowEnded(null)
      setCanReturn(true)
      return true
    } catch {
      if (seq !== startSeqRef.current || gen !== playGen.current) return false
      setFlowEnded('error')
      toast('Не удалось загрузить музыку', 'error')
      return false
    } finally {
      if (seq === startSeqRef.current) setFlowLoading(false)
    }
  }, [playTrackNow, stopFlowRetry, toast])

  const resumeFlow = useCallback(async () => {
    if (flowRef.current) {
      if (flowEnded) {
        const engine = engineRef.current
        if (engine) refillFlow(engine.getQueue().length,engine.getIndex())
      } else void engineRef.current?.toggle()
      return
    }
    if (!canReturn) {
      const generation = playGen.current
      const available = await window.undertow.flowLast().catch(()=>null)
      if (generation !== playGen.current) return
      if (!available?.available) { await startFlow(); return }
      setCanReturn(true)
    }
    const gen = playGen.current
    radioRequest.current++
    setRadioLoading(false)
    const seq = ++startSeqRef.current
    const valid = () => seq === startSeqRef.current && gen === playGen.current
    setFlowLoading(true)
    setFlowEnded(null)
    try {
      const flow = await window.undertow.flowResume()
      if (!valid()) return
      const queue = flow.queue.length ? flow.queue : flow.tracks
      if (!queue.length) { await startFlow(); return }
      const ok = await engineRef.current?.continueFlow(queue, flow.queue.length ? flow.index : 0,
        flow.point?.position ?? 0, flow.point?.added ?? [], valid, () => {
          stopFlowRetry()
          playGen.current++
          flowEpochRef.current++
          flowBusy.current = false
          radioRef.current = null
          radioBusy.current = false
          pendingReturn.current = flow.point
          setTrack(null)
          flowRef.current = true
          setFlowActive(true)
        })
      if (!ok && valid()) throw new Error()
    } catch {
      if (valid()) { setFlowEnded('error'); toast('Не удалось загрузить музыку', 'error') }
    } finally {
      if (seq === startSeqRef.current) setFlowLoading(false)
    }
  }, [canReturn, startFlow, stopFlowRetry, toast, flowEnded, refillFlow])

  const startFlowFrom = useCallback(
    (tracks: Track[], title: string) => {
      const artists = [...new Set(tracks.map((t) => t.artist?.split(',')[0]?.trim()).filter(Boolean))].slice(0, 6)
      if (!artists.length) {
        toast('Не нашёл артистов для потока', 'error')
        return
      }
      setView('flow')
      void startFlow({ startArtists: artists, startTracks: tracks.slice(0, 8), sourceTitle: title })
    },
    [startFlow, toast]
  )

  const startFlowFromTrack = useCallback(
    (track: Track) => {
      if (!track.artist) {
        toast('У трека не указан артист', 'error')
        return
      }
      setView('flow')
      void startFlow({ startArtists: [track.artist], startTracks: [track], sourceTitle: track.title })
    },
    [startFlow, toast]
  )

  /** F2-1: поток из своего плейлиста — main сам возьмёт его треки как якоря. */
  const startFlowFromPlaylist = useCallback(
    (playlistId: string, title: string) => {
      setView('flow')
      void startFlow({ startPlaylistId: playlistId, sourceTitle: title })
    },
    [startFlow]
  )

  /** F2-1: поток из сохранённого альбома открытой страницы. */
  const startFlowFromAlbum = useCallback(() => {
    const page = browsePage
    if (!page) return
    // у сохранённой копии id может отличаться от id страницы провайдера
    const album = savedAlbum ?? savedAlbums.find((item) => item.id === page.id)
    if (!album) {
      toast('Сначала сохраните альбом — поток собирается из сохранённых альбомов', 'error')
      return
    }
    setView('flow')
    void startFlow({ startAlbumId: album.id, sourceTitle: album.title })
  }, [browsePage, savedAlbum, savedAlbums, startFlow, toast])

  /** F2-1: поток по жанру — артисты из кэша genres.json. */
  const startFlowFromGenre = useCallback(
    (genreId: string, genreName: string) => {
      setView('flow')
      void startFlow({ startGenre: genreId, sourceTitle: `жанр: ${genreName}` })
    },
    [startFlow]
  )

  const saveFlow = useCallback(async () => {
    setFlowSaving(true)
    try {
      const tracks = await window.undertow.flowTracks()
      if (!tracks.length) throw new Error('В потоке пока нет треков')
      const date = fmtDayShort(Date.now())
      const playlist = await window.undertow.playlistCreate(`Течение · ${date}`)
      const added = await window.undertow.playlistAdd(playlist.id, tracks)
      toast(`Поток сохранён в плейлист: ${added} треков`)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setFlowSaving(false)
    }
  }, [toast])

  const flowFeedback = useCallback(
    async (
      action: 'more' | 'less' | 'skipArtist' | 'undo',
      t: Track,
      opts?: { silent?: boolean; reason?: FlowSkipReason }
    ) => {
      try {
        const epoch = flowEpochRef.current
        const gen = playGen.current
        const playedSeconds = (action === 'less' || action === 'skipArtist') && lastListenRef.current?.track.id === t.id
          ? lastListenRef.current.offset + (engineRef.current?.listenedSeconds() ?? 0) : 0
        const res = await window.undertow.flowFeedback(action, t, playedSeconds, opts?.reason)
        if (!flowRef.current || gen !== playGen.current || epoch !== flowEpochRef.current) return
        if (action === 'more') {
          if (res.tracks.length) engineRef.current?.preferFlow(res.tracks)
          else adaptFlow()
          if (!opts?.silent) toast(res.tracks.length ? 'Добавил похожие треки' : 'Этот артист будет звучать чаще')
        } else if (action === 'undo') {
          if (res.tracks[0] && engineRef.current?.restoreSkipped(res.tracks[0]) && !opts?.silent) {
            toast('Вернул трек в очередь')
          }
        } else if (lastListenRef.current?.track.id !== t.id && engineRef.current?.queueTrack()?.id !== t.id) {
          return
        } else if (action === 'less') {
          suppressSkipRef.current = t.id
          window.setTimeout(() => {
            if (suppressSkipRef.current === t.id) suppressSkipRef.current = null
          }, 3000)
          if (!opts?.silent) toast(opts?.reason === 'mood' || opts?.reason === 'old' ? 'Пропускаю без изменения вкусов' : 'Буду предлагать реже')
          void engineRef.current?.next(true)
        } else {
          suppressSkipRef.current = t.id
          window.setTimeout(() => {
            if (suppressSkipRef.current === t.id) suppressSkipRef.current = null
          }, 3000)
          engineRef.current?.removeUpcomingByArtist(t.artist)
          if (!opts?.silent) toast(`Пропускаю ${t.artist || 'артиста'} в этом течении`)
          void engineRef.current?.next(true)
        }
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), 'error')
      }
    },
    [toast]
  )

  // Причина, по которой играет текущий трек — для плашки в мини-плеере.
  useEffect(() => {
    if (!flowActive || !track) {
      setFlowRoute(null)
      return
    }
    let alive = true
    void window.undertow
      .flowRoute(engineRef.current?.queueTrack()?.id ?? track.id)
      .then((route) => {
        if (alive) setFlowRoute({id:track.id,route})
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [flowActive, track?.id])

  /**
   * Идея 2: ambient-подсветка от обложки.
   * Цвета считает lib/ambient: картинка идёт через main (CORS), затем
   * CSS-переменные на <html> мягко подкрашивают плеер и «Течение».
   */
  useEffect(() => {
    if (!ambient) {
      clearPalette()
      return
    }
    const url = track?.coverUrl
    if (!url) {
      clearPalette()
      return
    }
    let alive = true
    void paletteFromUrl(url).then((palette) => {
      if (alive) applyPalette(palette)
    })
    return () => {
      alive = false
    }
  }, [ambient, track?.coverUrl])

  const loadRiver = useCallback(async (): Promise<void> => {
    setRiver((prev) => ({ ...prev, loading: true, error: null }))
    try {
      const items = await window.undertow.flowTimeline(120)
      setRiver({ items, loading: false, error: null })
    } catch (e) {
      setRiver((prev) => ({
        ...prev,
        loading: false,
        error: e instanceof Error ? e.message : String(e)
      }))
    }
  }, [])

  useEffect(() => {
    if (view === 'library' && libView === 'river') void loadRiver()
  }, [view, libView, loadRiver])

  // пока вкладка «Река» открыта, она обновляется на каждой смене трека в потоке
  useEffect(() => {
    if (view === 'library' && libView === 'river' && flowActive) void loadRiver()
  }, [view, libView, flowActive, track?.id, loadRiver])

  const playQueueItem = useCallback((at: number) => {
    const engine = engineRef.current
    const selected = engine?.getQueue()[at]
    if (!engine || !selected) return
    cancelStart()
    playGen.current++
    void engine.playAt(at)
  }, [cancelStart])

  const riverPlay = useCallback(
    (item: FlowTimelineItem) => {
      if (!flowRef.current) { playTrack(item.track,[item.track]); return }
      const engine = engineRef.current
      if (engine?.addToQueue(item.track,'next')) playQueueItem(engine.getIndex()+1)
    },
    [playTrack,playQueueItem]
  )

  const riverQueue = useCallback((item: FlowTimelineItem) => {
    engineRef.current?.addToQueue(item.track)
  }, [])

  const loadMap = useCallback(async (): Promise<void> => {
    setMapLoading(true)
    setMapError(null)
    try {
      setMapData(await window.undertow.musicMap())
    } catch (e) {
      setMapError(e instanceof Error ? e.message : String(e))
    } finally {
      setMapLoading(false)
    }
  }, [])

  useEffect(() => {
    if (view === 'library' && libView === 'map' && !mapData) void loadMap()
  }, [view, libView, mapData, loadMap])

  const mapStartFlow = useCallback(
    (node: MusicMapNode) => {
      setView('flow')
      void startFlow({ startArtists: [node.name], sourceTitle: node.name })
    },
    [startFlow]
  )

  /**
   * F1-5: id треков текущего Течения — для бейджа «Течение» в очередях.
   * Запрашиваем один раз при включении потока и на каждой смене трека
   * (с небольшой задержкой: main фиксирует маршрут после flowPlayed).
   * Пока идёт воспроизведение, по таймеру не опрашиваем — не спамим IPC.
   */
  const [flowIds, setFlowIds] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (!flowActive) {
      setFlowIds((prev) => (prev.size ? new Set() : prev))
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void window.undertow
        .flowRouteIds()
        .then((ids) => {
          if (alive) setFlowIds(new Set(ids))
        })
        .catch(() => undefined)
    }, 350)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [flowActive, track?.id])

  const radioRequest = useRef(0)
  const [radioLoading, setRadioLoading] = useState(false)
  /** «похожее»: радио от конкретного трека (в отличие от радио артиста) */
  const startSimilar = useCallback(
    async (t: Track) => {
      const gen = playGen.current
      cancelStart()
      const request = ++radioRequest.current
      setRadioLoading(true)
      try {
        const res = await window.undertow.radioTrack(t)
        if (gen !== playGen.current || request !== radioRequest.current) return
        if (!res.tracks.length) throw new Error('Похожих треков не нашлось')
        playTrack(res.tracks[0], res.tracks, 'collection')
        toast(`${res.title}: ${res.tracks.length} треков`)
      } catch (e) {
        if (gen !== playGen.current || request !== radioRequest.current) return
        toast(e instanceof Error ? e.message : String(e), 'error')
      } finally {
        if (request === radioRequest.current) setRadioLoading(false)
      }
    },
    [playTrack, toast]
  )
  const startRadio = useCallback(
    async (ref: { id?: string; name: string }) => {
      const gen = playGen.current
      cancelStart()
      const request = ++radioRequest.current
      setRadioLoading(true)
      try {
        const radio = await window.undertow.artistRadio({ id: ref.id, name: ref.name })
        if (gen !== playGen.current || request !== radioRequest.current) return
        if (!radio.tracks.length) throw new Error(`Не удалось собрать радио ${ref.name}`)
        playTrack(radio.tracks[0], radio.tracks, { id: ref.id, name: ref.name })
        toast(`${radio.title}: ${radio.tracks.length} треков, дальше подмешается само`)
      } catch (e) {
        if (gen !== playGen.current || request !== radioRequest.current) return
        toast(e instanceof Error ? e.message : String(e), 'error')
      } finally {
        if (request === radioRequest.current) setRadioLoading(false)
      }
    },
    [playTrack, toast]
  )


  const toggle = useCallback(() => {
    void engineRef.current?.toggle()
  }, [])

  useEffect(()=>{
    const retry = () => {
      const engine = engineRef.current
      if (flowRef.current && engine) refillFlow(engine.getQueue().length,engine.getIndex())
    }
    window.addEventListener('online',retry)
    return ()=>window.removeEventListener('online',retry)
  },[refillFlow])

  const go = useCallback((delta: number) => {
    cancelStart()
    playGen.current++
    if (delta > 0) void engineRef.current?.next(flowRef.current)
    else void engineRef.current?.prev()
  }, [cancelStart])

  useEffect(
    () =>
      window.undertow.onPlayerCommand((command) => {
        if (command === 'toggle') toggle()
        else if (command === 'next') go(1)
        else go(-1)
      }),
    [toggle, go]
  )

  // Системный оверлей Windows и Discord Rich Presence. Время берём из
  // positionRef (onSnapshot обновляет его 10 Гц), а отправляем ~1 раз в секунду:
  // иначе каждое обновление позиции вызывало бы ре-рендер App.
  useEffect(() => {
    const report = (): void => {
      window.undertow.reportPlayer({
        playing: snap.playing,
        title: track?.title ?? null,
        artist: track?.artist ?? null,
        album: track?.album ?? null,
        source,
        position: positionRef.current,
        durationSec: snap.duration > 0 ? snap.duration : (track?.durationSec ?? null),
        coverUrl: track?.coverUrl ?? null
      })
    }
    report()
    if (!snap.playing) return
    const timer = window.setInterval(report, 1000)
    return () => window.clearInterval(timer)
  }, [
    snap.playing,
    track?.id,
    track?.title,
    track?.artist,
    track?.album,
    track?.coverUrl,
    track?.durationSec,
    snap.duration,
    source
  ])

  // Системный оверлей Windows и аппаратные медиа-клавиши.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    if (!track) {
      navigator.mediaSession.metadata = null
      navigator.mediaSession.playbackState = 'none'
      return
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album ?? '',
      artwork: track.coverUrl ? [{ src: track.coverUrl, sizes: '512x512', type: 'image/jpeg' }] : []
    })
    navigator.mediaSession.playbackState = snap.playing ? 'playing' : 'paused'
    const duration = snap.duration > 0 ? snap.duration : (track.durationSec ?? 0)
    const syncPosition = (): void => {
      if (duration <= 0) return
      const live = getProgress()
      // пока звук грузится, live-прогресс может ещё относиться к прошлому треку
      const pos = live.trackId === track.id || live.trackId == null ? live.time : positionRef.current
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: 1,
          position: Math.max(0, Math.min(pos, duration))
        })
      } catch {
        /* позиция может быть ещё не готова */
      }
    }
    syncPosition()
    const timer = window.setInterval(syncPosition, 1000)
    return () => window.clearInterval(timer)
  }, [track, snap.playing, snap.duration])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler)
      } catch {
        /* действие не поддерживается */
      }
    }
    set('play', () => toggle())
    set('pause', () => toggle())
    set('previoustrack', () => go(-1))
    set('nexttrack', () => go(1))
    set('seekto', (details) => {
      if (details.seekTime != null) engineRef.current?.seek(details.seekTime)
    })
    return () => {
      set('play', null)
      set('pause', null)
      set('previoustrack', null)
      set('nexttrack', null)
      set('seekto', null)
    }
  }, [toggle, go])

  // Ссылки undertow:// из проводника, Jump List и ярлыков.
  useEffect(
    () =>
      window.undertow.onLink((raw) => {
        try {
          const url = new URL(raw)
          const action = url.hostname || url.pathname.replace(/^\//, '')
          // ссылка на раздел должна закрывать открытую страницу артиста/альбома:
          // иначе визуально «ничего не происходит» (остаётся browse)
          const goView = (v: View): void => {
            closeBrowse()
            setSettingsFocus(null)
            setView(v)
          }
          if (action === 'flow') goView('flow')
          else if (action === 'search') goView('search')
          else if (action === 'mini') void window.undertow.setMini(true)
          else if (action === 'album') {
            const id = url.searchParams.get('id') ?? undefined
            const title = url.searchParams.get('title') ?? 'Альбом'
            if (id) void openAlbum({ id, title })
          } else if (action === 'artist') {
            const id = url.searchParams.get('id') ?? undefined
            const name = url.searchParams.get('name') ?? ''
            if (id || name) void openArtist({ id, name })
          } else if (action === 'library') goView('library')
          else if (action === 'playlists') goView('playlists')
        } catch {
          /* некорректная ссылка игнорируется */
        }
      }),
    [closeBrowse, openAlbum, openArtist]
  )

  /* ------------------- подмена на YouTube: прогрев и варианты ------------------ */

  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const warmedRef = useRef<string[]>([])
  const pendingWarmRef = useRef<Track | null>(null)
  const warmingRef = useRef(false)

  useEffect(() => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    pendingWarmRef.current = null
  }, [snap.trackId])

  const processWarm = useCallback(async (): Promise<void> => {
    if (warmingRef.current) return
    const next = pendingWarmRef.current
    pendingWarmRef.current = null
    if (!next || warmedRef.current.includes(next.id)) return

    warmingRef.current = true
    const warmed = warmedRef.current
    warmed.push(next.id)
    if (warmed.length > 400) warmed.splice(0, warmed.length - 400)
    try {
      await window.undertow.prewarm(next)
    } catch {
      // прогрев не критичен: трек всё равно резолвится при воспроизведении
    } finally {
      warmingRef.current = false
      if (pendingWarmRef.current) void processWarm()
    }
  }, [])

  const hoverPrewarm = useCallback(
    (t: Track) => {
      if (warmedRef.current.includes(t.id)) return
      if (snap.trackId === t.id) return
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
      // держим паузу дольше: yt-dlp — тяжёлый процесс, и курсор часто
      // просто проезжает по списку, не задерживаясь на треке
      hoverTimer.current = setTimeout(() => {
        pendingWarmRef.current = t
        void processWarm()
      }, 250)
    },
    [snap.trackId, processWarm]
  )

  // работаем с треком из очереди, а не с показанным: у выбранного варианта
  // свой id, и закрепление должно остаться за оригиналом
  const queueTrackOf = useCallback(() => engineRef.current?.queueTrack() ?? track, [track])

  const openVersions = useCallback(async () => {
    const t = versionBaseRef.current ?? queueTrackOf()
    if (!t) return
    const seq = ++versionSeq.current
    versionBaseRef.current = t
    setVersions({ loading: true, list: [] })
    try {
      const list = await window.undertow.versions(t)
      // пока искали, трек могли сменить или открыть версии заново
      if (seq !== versionSeq.current || versionBaseRef.current?.id !== t.id) return
      versionIdsRef.current = new Set(list.map((v) => v.track.id))
      setVersions({ loading: false, list })
    } catch (e) {
      if (seq !== versionSeq.current) return
      setVersions(null)
      toast(`Не получил версии: ${(e as Error).message}`, 'error')
    }
  }, [queueTrackOf, toast])

  // версия — обычный трек: очередь собираем из всего списка, чтобы можно было
  // листать переделки вперёд-назад
  const pickVersion = useCallback(
    (v: TrackVersion) => {
      const base = versionBaseRef.current ?? queueTrackOf()
      const list = versions?.list ?? []
      const queue = [v.track, ...list.map((x) => x.track).filter((t) => t.id !== v.track.id)]
      playTrack(v.track, queue, undefined, true)
      versionBaseRef.current = base
      versionIdsRef.current = new Set(queue.map((t) => t.id))
      setVersions(null)
      toast(`«${v.label}» — ${v.title}`, 'info')
    },
    [playTrack, queueTrackOf, toast, versions]
  )

  const addVersion = useCallback(
    (v: TrackVersion) => {
      if (engineRef.current?.addToQueue(v.track, 'end')) toast(`«${v.title}» в очереди`)
    },
    [toast]
  )

  // переключились на другой трек — старый список версий больше не актуален
  useEffect(() => {
    const id = track?.id
    const base = versionBaseRef.current
    if (!id) {
      versionBaseRef.current = null
      return
    }
    if (!base || id === base.id || versionIdsRef.current.has(id)) return
    versionSeq.current += 1
    versionBaseRef.current = null
    setVersions(null)
  }, [track?.id])

  const restoreOriginal = useCallback(async () => {
    const t = queueTrackOf()
    if (!t) return
    setVersions(null)
    try {
      await window.undertow.fallbackUnpin(t)
      await engineRef.current?.reload(true)
      toast('Вернул оригинал трека')
    } catch (e) {
      toast(`Не получилось вернуть оригинал: ${(e as Error).message}`, 'error')
    }
  }, [queueTrackOf, toast])

  const addToQueue = useCallback(
    (t: Track) => {
      const engine = engineRef.current
      if (!engine) return
      if (engine.addToQueue(t, 'end')) toast(`«${t.title}» в очереди`)
    },
    [toast]
  )

  /**
   * «Показать ещё» в очереди: если engine обрезал хвост при переполнении,
   * берём старые треки из истории.
   */
  const loadMoreQueue = useCallback(async () => {
    try {
      const gen = playGen.current
      const lib = await window.undertow.library()
      if (gen !== playGen.current) return
      const engine = engineRef.current
      if (!engine) return
      const added = engine.extendQueue(lib.history)
      setLib(lib)
      toast(added ? `Добавил ${tracksCount(added)} из истории` : 'В истории больше нет новых треков')
    } catch (e) {
      toast(`Не получилось загрузить историю: ${(e as Error).message}`, 'error')
    }
  }, [toast])

  /** Единственная реализация очистки очереди: панель и театр используют её же. */
  const clearQueue = useCallback(() => {
    playGen.current++
    cancelStart()
    radioRequest.current++

    setRadioLoading(false)
    setFlowLoading(false)
    stopFlowRetry()
    cancelPrewarm()
    radioRef.current = null
    radioBusy.current = false
    flowRef.current = false
    flowBusy.current = false
    engineRef.current?.clearQueue()
    flowEpochRef.current++
    setFlowActive(false)
    setTrack(null)
    setQuality(null)
    setCopyLabel(null)
    setSource(null)
    void window.undertow.queueClear().catch(() => undefined)
    toast('Очередь очищена')
  }, [toast, stopFlowRetry, cancelPrewarm])

  const reloadReleases = useCallback(() => void loadReleases(true), [loadReleases])

  const openReleaseArtist = useCallback(
    (rel: { artistId?: string; artist: string }) => openArtist({ id: rel.artistId, name: rel.artist }),
    [openArtist]
  )

  const playReleaseProp = useCallback((rel: Parameters<typeof playRelease>[0]) => void playRelease(rel), [playRelease])

  /**
   * Стабильные обработчики для мемоизированных экранов: инлайновые лямбды
   * в пропсах обнуляли memo(Home) и перерисовывали всю ленту на каждый тик плеера.
   */
  const openPageProp = useCallback(
    (kind: 'artist' | 'album', target: { id?: string; name?: string; title: string; artist?: string }) =>
      openPage({ kind, ...target }),
    [openPage]
  )
  const hideSectionProp = useCallback((id: string) => void hideSection(id), [hideSection])
  const restoreHiddenProp = useCallback(() => void restoreHidden(), [restoreHidden])
  const refreshHomeProp = useCallback(() => void refreshHome(), [refreshHome])
  const similarProp = useCallback((t: Track) => void startSimilar(t), [startSimilar])

  const onLocked = useCallback(
    (t: Track) =>
      toast(
        t.kind === 'album'
          ? `«${t.title}»: страницы альбомов появятся позже — сейчас треки берём из ленты и поиска.`
          : `«${t.title}»: этот раздел ещё не подключён.`
      ),
    [toast]
  )

  // Space — пауза/играть, Alt+стрелки — переключение
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.song-card')) return
      const target = e.target instanceof HTMLElement ? e.target : null
      // в полях ввода и на виджетах-слайдерах горячие клавиши не перехватываем
      const role = target?.getAttribute('role')
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          role === 'slider' ||
          role === 'switch' ||
          role === 'checkbox' ||
          role === 'radio' ||
          role === 'tab')
      )
        return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette('all')
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setPalette('library')
        return
      }
      if (e.code === 'Space') {
        // Space — глобальный хоткей только при фокусе на body. Иначе он повторно
        // активирует последнюю нажатую кнопку (в «Сохранённых» это «Очистить»,
        // то есть повторное удаление всех копий) и мешает своим кнопкам.
        if (e.repeat) return
        const active = document.activeElement
        if (active && active !== document.body && active !== document.documentElement) return
        e.preventDefault()
        toggle()
      } else if (e.key === 'ArrowRight' && e.altKey) {
        go(1)
      } else if (e.key === 'ArrowLeft' && e.altKey) {
        go(-1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle, go])

  useEffect(()=>{
    const id=requestAnimationFrame(()=>{
      const scroller=Array.from(document.querySelectorAll<HTMLElement>('.content > .scroll,.content > .memory-page')).find(el=>el.clientHeight>0)
      setScrolled((scroller?.scrollTop??0)>8)
    })
    return ()=>cancelAnimationFrame(id)
  },[view,browse])
  const flowTrack = flowActive ? track : pausedFlow?.track
  const flowHistory = <FlowHistory current={track?.id} added={flowActive ? engineRef.current?.additions() ?? [] : []}
    liked={likedIds} onLike={toggleLike} saving={flowSaving} onSave={()=>void saveFlow()}
    onRemove={t=>{
      const engine = engineRef.current
      if (engine) engine.removeFromQueue(engine.getQueue().findIndex((q,i)=>i>engine.getIndex() && q.id===t.id))
    }}
    onPlay={t=>{
      if (!flowActive) { playTrack(t,[t]); return }
      const engine = engineRef.current
      if (engine?.addToQueue(t,'next')) playQueueItem(engine.getIndex()+1)
    }}/>
  const homeSections = useMemo(() => {
    const rows = sections.filter((s) => !hidden.includes(s.id))
    if (hidden.includes('rec-releases')) return rows
    const items: Track[] = (releases?.items ?? [])
      .filter((r) => !r.suggested && r.date?.length === 10)
      .slice(0, 6)
      .map((r) => ({
        id: 'yt:' + r.albumId,
        albumId: r.id,
        title: r.title,
        artist: r.artist,
        coverUrl: r.coverUrl,
        kind: 'album',
        provider: 'youtube',
        playable: false,
        durationSec: null,
        subtitle: r.type === 'single' ? 'сингл' : r.type === 'ep' ? 'EP' : 'альбом'
      }))
    if (items.length) {
      const ids = new Set(items.map((t) => t.id))
      const index = rows.findIndex((s) => !['rec-resume', 'rec-daily'].includes(s.id))
      rows.splice(index < 0 ? rows.length : index, 0, {
        id: 'rec-releases',
        title: 'Свежие релизы',
        layout: 'grid',
        items
      })
      return rows
        .map((s) =>
          s.id === 'rec-releases' || s.layout !== 'grid'
            ? s
            : { ...s, items: s.items.filter((t) => !ids.has(t.id)) }
        )
        .filter((s) => s.items.length)
    }
    return rows
  }, [sections, hidden, releases?.items])
  const baseView=view==='search'?previousView.current:view
  const scene = queueOpen || browse ? 'catalog' : view === 'library' ? libView : view
  return (
    <div className={`app${theaterOpen ? ' theater-on' : ''}${mini ? ' mini-on' : ''}`} data-scene={scene}>
      <Splash />
      <Ocean
        stopped={mini || theaterOpen || scene==='map' || scene==='river'}
        playing={snap.playing && !snap.buffering}
        trackId={snap.trackId}
        spectrum={getSpectrum}
        intensity={wave}
        reactivity={scene==='flow' ? 1.15 : scene==='settings' ? 0.25 : scene==='home' ? 1 : 0.45}
      />
      <header className={`mast${scrolled?' scrolled':''}`} inert={theaterOpen || undefined}>
        <Navigation
          view={view}
          onChange={(v) => {
            closeBrowse()
            setSettingsFocus(null)
            setQueueOpen(false)
            setLyricsOpen(false)
            setVersions(null)
            if (v === 'library') setLibView('tracks')
            if (v==='search') {
              if(view!=='search')previousView.current=view
              else document.querySelector<HTMLInputElement>('.search-page input')?.focus()
            }
            setView(v)
          }}
        />
      </header>
      <div className="body" inert={theaterOpen || queueOpen || undefined}>
        <main className="content" onScrollCapture={e=>{if ((e.target as HTMLElement).matches('.content > .scroll,.memory-page')) setScrolled((e.target as HTMLElement).scrollTop>8)}}>
          <Suspense fallback={<div className="view-loading" />}>
          {browse && (
            <BrowseView
              kind={browse.kind}
              loading={browseLoading}
              error={browseError}
              page={browsePage}
              currentId={currentId}
              playing={snap.playing}
              likedIds={likedIds}
              onPlay={playTrack}
              onToggle={toggle}
              onLike={toggleLike}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onBack={backFromBrowse}
              onOpenAlbum={openAlbum}
              onOpenArtist={openArtist}
              onRadio={() => void startRadio({ id: browse.id, name: browse.name ?? browse.title })}
              onFlow={startFlowFrom}
              onFlowAlbum={startFlowFromAlbum}
              radioLoading={radioLoading}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
              albumSaved={Boolean(savedAlbum)}
              onToggleAlbum={() => void toggleSavedAlbum()}
            />
          )}

          <Activity mode={browse?'hidden':'visible'}>
          {view === 'search' && (
            <SearchView
              onBack={()=>{setView(previousView.current);document.querySelector<HTMLButtonElement>('[data-route=search]')?.focus()}}
              currentId={currentId}
              playing={snap.playing}
              onPlay={playTrack}
              onToggle={toggle}
              likedIds={likedIds}
              onLike={toggleLike}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onOpenArtist={openArtist}
              onOpenAlbum={openAlbum}
              onOpenPlaylist={openPlaylist}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
              onOpenLinkPage={openLinkPage}
            />
          )}

          <Activity mode={view==='search'?'hidden':'visible'}>
          {baseView === 'home' && (
            <Home
              sections={homeSections}
              onReleases={()=>setView('releases')}
              chart={chart}
              chartScope={chartScope}
              chartLoading={chartLoading}
              onChartScope={changeChartScope}
              loading={loading}
              error={homeError}
              currentId={currentId}
              playing={snap.playing}
              onPlay={playTrack}
              onToggle={toggle}
              onLocked={onLocked}
              likedIds={likedIds}
              onLike={toggleLike}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onRefresh={refreshHomeProp}
              refreshing={refreshing}
              onOpenPage={openPageProp}
              onHideSection={hideSectionProp}
              hiddenCount={hidden.length}
              onRestoreHidden={restoreHiddenProp}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
              onOpenArtist={openArtist}
              onOpenAlbum={openAlbum}
              onSearch={()=>{previousView.current='home';setView('search')}}
              onOpenFlow={() => {
                setSettingsFocus(null)
                setView('flow')
              }}
            />
          )}

          {baseView === 'releases' && (
            <ReleasesView
              data={releases}
              onRefresh={reloadReleases}
              onOpenAlbum={openReleaseAlbum}
              onArtist={openReleaseArtist}
              onPlay={playReleaseProp}
            />
          )}

          {baseView === 'flow' && (
            <FlowView actual={flowTrack} pausedAt={flowActive ? undefined : pausedFlow?.position}
              history={flowHistory} pending={flowActive && resolving} route={flowActive ? flowRoute : null}
              liked={!!flowTrack && likedIds.has(flowTrack.id)} onLike={()=>flowTrack && toggleLike(flowTrack)} onNext={()=>go(1)}
              playing={snap.playing}
              active={flowActive}
              loading={flowLoading}
              flowEnded={flowEnded}
              onStart={(options) => startFlow(options)}
              onStartGenre={startFlowFromGenre}
              onResume={() => void resumeFlow()}
              onToggle={toggle}
              onArtistRadio={(name) => void startRadio({ name })}
              onFeedback={flowFeedback}
              onToast={toast}
            />
          )}

          {baseView === 'memory' && (
            <MemoryView
              currentId={currentId}
              playing={snap.playing}
              onPlay={playTrack}
              onToggle={toggle}
            />
          )}

          {baseView === 'saved' && (
            <SavedView onBack={()=>{setLibView('tracks');setView('library')}}
              currentId={currentId}
              playing={snap.playing}
              likedIds={likedIds}
              onPlay={playTrack}
              onToggle={toggle}
              onLike={toggleLike}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onOpenArtist={openArtist}
              onOpenAlbum={openAlbum}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
            />
          )}

          {baseView === 'playlists' && (
            <PlaylistsView
              canImport={Boolean(state?.yandex.active)}
              currentId={currentId}
              playing={snap.playing}
              likedIds={likedIds}
              onPlay={playTrack}
              onToggle={toggle}
              onLike={toggleLike}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
              onFlow={startFlowFrom}
              onStartFlow={startFlowFromPlaylist}
              onOpenArtist={openArtist}
              onOpenAlbum={openAlbum}
              onToast={toast}
            />
          )}

          {baseView === 'settings' && (
            <Settings
              state={state}
              onState={(next) => {
                setState(next)
                if (!next.yandex.active && flowRef.current) engineRef.current?.dropYandexSuggestions()
                void loadHome()
              }}
              onToast={toast}
              crossfade={crossfade}
              onCrossfade={(v) => setCrossfade(Math.max(0, Math.min(15, Math.round(v))))}
              normalize={normalize}
              onNormalize={setNormalize}
              wave={wave}
              onWave={v=>{setWave(v); localStorage.setItem('undertow.wave',String(v))}}
              ambient={ambient}
              motionEnabled={motionEnabled}
              onMotionEnabled={setMotionEnabled}
              onAmbient={(v) => {
                setAmbient(v)
                localStorage.setItem('undertow.ambient', v ? '1' : '0')
              }}
              dj={dj}
              djIntensity={djIntensity}
              onDj={setDj}
              onDjIntensity={setDjIntensity}
              sound={sound}
              onSound={setSound}
              devices={devices}
              outputDeviceId={outputDeviceId}
              onOutputDevice={(id) => setSound(prev => ({ ...prev, outputDeviceId: id }))}
              deviceSupported={deviceSupported}
              audioInfo={audioInfo}
              defaultOutput={defaultOutput}
              dpi={dpi}
              onDpi={setDpi}
              focus={settingsFocus}
              onFocusDone={() => setSettingsFocus(null)}
            />
          )}

          {baseView === 'library' && (
            <LibraryView
              onSaved={()=>setView('saved')}
              viewTab={libView}
              onViewTab={setLibView}
              riverContent={
                <FlowRiver
                  items={river.items}
                  loading={river.loading}
                  error={river.error}
                  currentId={currentId}
                  playing={snap.playing}
                  onRetry={() => void loadRiver()}
                  onPlay={riverPlay}
                  onQueue={riverQueue}
                  onGoFlow={() => setView('flow')}
                />
              }
              mapContent={
                <MusicMapView
                  data={mapData}
                  loading={mapLoading}
                  error={mapError}
                  onRetry={() => void loadMap()}
                  onOpenArtist={(node) => openArtist({ name: node.name })}
                  onStartFlow={mapStartFlow}
                />
              }
              likes={lib.likes}
              history={lib.history}
              albums={savedAlbums}
              likedIds={likedIds}
              currentId={currentId}
              playing={snap.playing}
              canImport={Boolean(state?.yandex.active)}
              yandexActive={Boolean(state?.yandex.active)}
              importing={importing}
              importingYoutube={importingYoutube}
              importProgress={importProgress}
              onCancelImportYoutube={cancelImportYoutube}
              onPlay={playTrack}
              onToggle={toggle}
              onLike={toggleLike}
              onLocked={onLocked}
              onHover={hoverPrewarm}
              onAddToQueue={addToQueue}
              onOpenArtist={openArtist}
              onOpenAlbum={openAlbum}
              onAddToPlaylist={setPickerTrack}
              onSimilar={similarProp}
              onImport={() => void importLikes()}
              onImportYoutube={() => void importYoutube()}
              onClearHistory={() => {
                void window.undertow
                  .clearHistory()
                  .then(() => {
                    setLib((prev) => ({
                      ...prev,
                      history: [],
                      playedAt: {},
                      stats: { ...prev.stats, history: 0 }
                    }))
                    window.dispatchEvent(new Event('undertow:memory-changed'))
                    toast('История и музыкальная память очищены')
                  })
                  .catch((e: unknown) =>
                    toast(e instanceof Error ? e.message : 'Не удалось очистить историю', 'error')
                  )
              }}
              onPlayAlbum={playSavedAlbum}
              onRemoveAlbum={(album) => void removeSavedAlbum(album)}
              onToast={toast}
            />
          )}
          </Activity>
          </Activity>
          </Suspense>
        </main>
      </div>

      {/* в mini PlayerBar не рендерим вовсе: иначе скрытый display:none плеер
          продолжает подписываться на 10 Гц-прогресс и ре-рендериться */}
      {!mini ? (
        <PlayerBar
          onSound={()=>{closeBrowse();setSettingsFocus('sound');setQueueOpen(false);setView('settings')}}
          track={track}
        playing={snap.playing}
        resolving={resolving}
        duration={snap.duration}
        volume={volume}
        quality={quality}
        source={source}
        dj={djStatus}
        copyLabel={copyLabel}
        versions={versions}
        onVersions={() => {
          if (versions) setVersions(null)
          else {
            setQueueOpen(false)
            setLyricsOpen(false)
            void openVersions()
          }
        }}
        onPickVersion={pickVersion}
        onAddVersion={addVersion}
        onRestoreOriginal={() => void restoreOriginal()}
        liked={track ? likedIds.has(track.id) : false}
        onLike={() => track && toggleLike(track)}
        normalize={normalize}
        onNormalize={setNormalize}
        onClosePanels={() => {
          setQueueOpen(false)
          setLyricsOpen(false)
          setVersions(null)
          setPickerTrack(null)
        }}
        onToggle={toggle}
        onNext={() => go(1)}
        onPrev={() => go(-1)}
        onSeek={(sec) => {
          engineRef.current?.seek(sec)
          setProgress(sec, snap.duration, 0)
        }}
        onVolume={setVolume}
        onOpenArtist={openArtist}
        onOpenAlbum={openAlbum}
        flowActive={flowActive} onReturn={!flowActive && canReturn && (view !== 'flow' || browse || !flowTrack) ? ()=>void resumeFlow() : undefined}
        queueCount={queueState.queue.length}
        queueOpen={queueOpen}
        shuffled={queueState.shuffled}
        onShuffle={(on) => engineRef.current?.setShuffle(on)}
        repeat={repeat}
        onCycleRepeat={() => engineRef.current?.cycleRepeat()}
        onToggleQueue={() => {
          if (!queueOpen) {
            setVersions(null)
            setLyricsOpen(false)
          }
          setQueueOpen(!queueOpen)
        }}
        lyricsOpen={lyricsOpen}
        onToggleLyrics={() => {
          if (!lyricsOpen) {
            setQueueOpen(false)
            setVersions(null)
          }
          setLyricsOpen(!lyricsOpen)
        }}
        hasLyrics={hasLyrics}
        onRadio={() => track && void startSimilar(track)}
        onFlow={() => track && startFlowFromTrack(track)}
        radioLoading={radioLoading}
        onAddToPlaylist={() => track && setPickerTrack(track)}
        onExpand={() => {
          if (!track) return
          setQueueOpen(false)
          setLyricsOpen(false)
          setVersions(null)
          theaterTrigger.current=document.activeElement instanceof HTMLButtonElement ? document.activeElement : document.querySelector('.now-media')
          setTheaterOpen(true)
        }}
        onFindMusic={() => {
          closeBrowse()
          setSettingsFocus(null)
          if(view!=='search')previousView.current=view
          setView('search')
        }}
        inert={theaterOpen}
        />
      ) : null}

      <Suspense fallback={null}>
      <CommandPalette
        open={palette !== null}
        mode={palette ?? 'all'}
        onClose={closePalette}
        onNavigate={paletteNavigate}
        onPlay={playTrack}
        onArtist={paletteArtist}
        onAlbum={paletteAlbum}
        onPlaylist={palettePlaylist}
        onPage={openLinkPage}
        onToggle={toggle}
        onNext={() => go(1)}
        onPrev={() => go(-1)}
        onMini={paletteMini}
      />

      {theaterOpen && track ? (
        <NowPlaying
          track={track}
          playing={snap.playing}
          resolving={resolving}
          duration={snap.duration}
          getSpectrum={getSpectrum}
          volume={volume}
          quality={quality}
          source={source}
          copyLabel={copyLabel}
          versions={versions}
          onVersions={() => {
            if (versions) setVersions(null)
            else {
              setQueueOpen(false)
              setLyricsOpen(false)
              void openVersions()
            }
          }}
          onPickVersion={pickVersion}
          onAddVersion={addVersion}
          onRestoreOriginal={() => void restoreOriginal()}
          historyPanel={flowActive ? flowHistory : undefined}
          queue={flowActive ? [] : queueState.queue}
          queueIndex={queueState.index}
          queueShuffled={queueState.shuffled}
          flowIds={flowIds}
          onQueuePlay={playQueueItem}
          onQueueMove={(from, to) => engineRef.current?.moveInQueue(from, to)}
          onQueueRemove={(i) => engineRef.current?.removeFromQueue(i)}
          onQueueShuffle={(on) => engineRef.current?.setShuffle(on)}
          onQueueClear={clearQueue}
          queueOpen={queueOpen}
          onToggleQueue={() => {
            if (!queueOpen) {
              setVersions(null)
              setLyricsOpen(false)
            }
            setQueueOpen(!queueOpen)
          }}
          lyricsOpen={lyricsOpen}
          onToggleLyrics={() => {
            if (!lyricsOpen) {
              setQueueOpen(false)
              setVersions(null)
            }
            setLyricsOpen(!lyricsOpen)
          }}
          hasLyrics={hasLyrics}
          normalize={normalize}
          onNormalize={setNormalize}
          liked={track ? likedIds.has(track.id) : false}
          onLike={() => track && toggleLike(track)}
          onToggle={toggle}
          onNext={() => go(1)}
          onPrev={() => go(-1)}
          onSeek={(sec) => {
            engineRef.current?.seek(sec)
            setProgress(sec, snap.duration, 0)
          }}
          onVolume={setVolume}
          onOpenArtist={openArtist}
          onOpenAlbum={openAlbum}
          onRadio={() => void startSimilar(track)}
          onFlow={() => startFlowFromTrack(track)}
          radioLoading={radioLoading}
          onAddToPlaylist={() => setPickerTrack(track)}
          escBlocked={Boolean(songCardTrack) || Boolean(pickerTrack) || palette !== null || closeAsk}
          onClose={() => {
            setTheaterOpen(false)
            setVersions(null)
            setQueueOpen(false)
            setLyricsOpen(false)
          }}
        />
      ) : null}

      {lyricsOpen && !theaterOpen && (
        <LyricsPanel
          track={track}
          shifted={queueOpen}
          onClose={() => setLyricsOpen(false)}
          onSeek={(sec) => {
            engineRef.current?.seek(sec)
            setProgress(sec, snap.duration, 0)
          }}
        />
      )}

      {queueOpen && !theaterOpen && (
        <QueuePanel actual={track}
          historyPanel={flowActive ? flowHistory : undefined}
          queue={flowActive ? [] : queueState.queue}
          index={queueState.index}
          shuffled={queueState.shuffled}
          repeat={repeat}
          playing={snap.playing}
          flowIds={flowIds}
          onClose={() => setQueueOpen(false)}
          onPlay={playQueueItem}
          onMove={(from, to) => engineRef.current?.moveInQueue(from, to)}
          onRemove={(i) => engineRef.current?.removeFromQueue(i)}
          onShuffle={(on) => engineRef.current?.setShuffle(on)}
          onCycleRepeat={() => engineRef.current?.cycleRepeat()}
          onClear={clearQueue}
          onMore={loadMoreQueue}
        />
      )}

      <PlaylistPicker
        track={pickerTrack}
        onClose={() => setPickerTrack(null)}
        onAdded={(title) => toast(`Добавлено в «${title}»`)}
        onToast={toast}
      />

      {mini ? (
        <MiniPlayer
          track={track}
          playing={snap.playing}
          resolving={resolving}
          duration={snap.duration}
          volume={volume}
          source={source}
          quality={quality}
          historyPanel={flowActive ? flowHistory : undefined}
          queue={flowActive ? [] : queueState.queue}
          queueIndex={queueState.index}
          shuffled={queueState.shuffled}
          repeat={repeat}
          flowActive={flowActive}
          flowRoute={flowRoute}
          liked={track ? likedIds.has(track.id) : false}
          onLike={() => track && toggleLike(track)}
          onToggle={toggle}
          onNext={() => go(1)}
          onPrev={() => go(-1)}
          onSeek={(sec) => {
            engineRef.current?.seek(sec)
            setProgress(sec, snap.duration, 0)
          }}
          onVolume={setVolume}
          onPlayAt={playQueueItem}
          onShuffle={(on) => engineRef.current?.setShuffle(on)}
          onCycleRepeat={() => engineRef.current?.cycleRepeat()}
          onRestore={() => void window.undertow.setMini(false)}
        />
      ) : null}

      {/* F1-5: ручной выбор трека не должен молча выключать Течение */}
      {songCardTrack && (
        <Suspense fallback={null}>
          <SongCard
            key={songCardTrack.id}
            track={songCardTrack}
            onChange={() => engineRef.current?.refreshSongPreference()}
            onLike={toggleLike}
            currentId={currentId}
            onPlay={(t) => {
              setSongCardTrack(null)
              const tail = flowRef.current ? [] : queueState.queue.slice(queueState.index + 1)
              playTrack(t, [t, ...tail], undefined, true)
            }}
            onClose={() => setSongCardTrack(null)}
          />
        </Suspense>
      )}


      {closeAsk ? (
        <CloseDialog
          onTray={() => closeAction('tray')}
          onQuit={() => closeAction('quit')}
          onCancel={() => closeAction('cancel')}
        />
      ) : null}

      <div className="toasts" role="region" aria-label="Уведомления" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ui-toast${t.kind === 'error' ? ' error' : ''}`}>
            <span>{t.text}</span>
            {t.action && (
              <button
                className="toast-action"
                onClick={() => {
                  t.action?.run()
                  setToasts((prev) => prev.filter((x) => x.id !== t.id))
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
      </Suspense>
    </div>
  )
}
