import CoverImage from './CoverImage'
import { useCallback, useEffect, useRef, useState } from 'react'
import { FLOW_GENRES } from '../../../shared/types'
import type {
  FlowAnchor,
  FlowInfo,
  FlowMode,
  FlowOptions,
  FlowRoute,
  FlowSkipReason,
  FlowStation,
  FlowStats,
  LastFlowInfo,
  Track
} from '../../../shared/types'
import {
  settings as normalizeFlowSettings
} from '../../../shared/flowSettings'
import type { FlowDiagnostics, FlowSettings } from '../../../shared/flowSettings'
import { fmtTime } from '../format'
import { IconPause, IconPlay, IconPlus, IconRefresh, IconWave } from './Icons'
import ConfirmDialog from './ConfirmDialog'

/** Почему поток закончился: честно различаем «всё, что было» и «сеть подвела». */
type FlowEnded = 'exhausted' | 'error' | null

interface Props {
  actual?: Track | null
  initialSetup?: boolean
  onSetupShown?: () => void
  queue: Track[]
  index: number
  playing: boolean
  active: boolean
  loading: boolean
  /** Поток завершился: сервер отдал пустой ответ или запрос упал. */
  flowEnded?: FlowEnded
  /**
   * `false` — запуск не удался и это уже показано пользователю выше.
   * `void` — старый синхронный контракт, ошибку показывает App.
   */
  onStart: (options?: FlowOptions) => void | Promise<void | boolean>
  /** F2-1: «Течение по жанру» — запуск с чипа в настройках. */
  onStartGenre: (genreId: string, genreName: string) => void
  onResume: () => void
  onPlayFlow: (track: Track, list: Track[]) => void
  onToggle: () => void
  onArtistRadio: (name: string) => void
  onFeedback: (
    action: 'more' | 'less' | 'skipArtist' | 'undo',
    track: Track,
    opts?: { silent?: boolean; reason?: FlowSkipReason }
  ) => Promise<void>
  onSave?: () => void
  saving?: boolean
  onToast?: (text: string, kind?: 'info' | 'error') => void
  onHover?: (track: Track) => void
}

interface Prefs {
  novelty: number
}

const DEFAULT_PREFS: Prefs = {
  novelty: 40
}

const TIER_LABEL: Record<string, string> = {
  hit: 'хит',
  recent: 'новинка',
  deep: 'глубина'
}

const ROLE_LABEL: Record<FlowAnchor['role'], string> = {
  core: 'основа',
  recent: 'актуальное',
  session: 'в сессии',
  adjacent: 'близкое',
  like: 'недавний',
  top: 'частый',
  middle: 'середина',
  history: 'история',
  unexpected: 'неожиданный',
  manual: 'от трека'
}

const PREFS_KEY = 'undertow.flowOptions'

/** F2-4: режим потока живёт отдельно — его читает и обычная кнопка запуска. */
const MODE_KEY = 'undertow.flowMode'

/** F2-4: подписи режимов в том же порядке, что и чипы. */
const MODE_OPTIONS: { id: FlowMode; label: string; hint: string; novelty: number }[] = [
  { id: 'moment', label: 'В моменте', hint: 'Подстраивается под настроение прямо сейчас', novelty: 32 },
  { id: 'auto', label: 'Моё течение', hint: 'Ваш привычный баланс знакомого и нового', novelty: 40 },
  { id: 'calm', label: 'Ровное', hint: 'Более спокойное звучание', novelty: 30 },
  { id: 'energetic', label: 'Бодрое', hint: 'Больше энергичной музыки', novelty: 60 },
  { id: 'discovery', label: 'Открытия', hint: 'Больше новых артистов', novelty: 75 },
  { id: 'familiar', label: 'Знакомое', hint: 'Любимые и часто слушаемые артисты', novelty: 20 }
]

/** Flow 2.0: тонкая настройка направления потока. */
const TUNING_KEY = 'undertow.flowTuning'
const TUNING_DEBOUNCE_MS = 350

function loadTuning(): FlowSettings {
  try {
    const raw = localStorage.getItem(TUNING_KEY)
    return normalizeFlowSettings(raw ? JSON.parse(raw) : undefined)
  } catch {
    return normalizeFlowSettings()
  }
}

function isFlowMode(value: unknown): value is FlowMode {
  return MODE_OPTIONS.some((option) => option.id === value)
}

function loadMode(): FlowMode {
  try {
    const raw = localStorage.getItem(MODE_KEY)
    return isFlowMode(raw) ? raw : 'auto'
  } catch {
    return 'auto'
  }
}

/** F2-1: жанры из общего списка — один в один с бакетами genres.json. */
const GENRES = FLOW_GENRES

/** Пауза перед отправкой новизны на сервер: перетаскивание не должно спамить IPC. */
const NOVELTY_DEBOUNCE_MS = 300

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return { ...DEFAULT_PREFS }
    const parsed = JSON.parse(raw) as Partial<Prefs>
    return {
      novelty: typeof parsed.novelty === 'number' ? Math.max(0, Math.min(100, parsed.novelty)) : 40
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

export default function FlowView({
  actual, initialSetup, onSetupShown,
  queue,
  index,
  playing,
  active,
  loading,
  flowEnded,
  onStart,
  onStartGenre,
  onResume,
  onPlayFlow,
  onToggle,
  onArtistRadio,
  onFeedback,
  onSave,
  saving,
  onToast,
  onHover
}: Props) {
  const [prefs, setPrefs] = useState<Prefs>(() => loadPrefs())
  const [mode, setMode] = useState<FlowMode>(() => loadMode())
  /** Жанры в настройках: 14 чипов с переносом, но блок можно свернуть. */
  const [genresOpen, setGenresOpen] = useState(true)
  /** Жанр, который ждёт подтверждения: активное течение будет остановлено. */
  const [pendingGenre, setPendingGenre] = useState<{ id: string; name: string } | null>(null)
  /** Какое действие сейчас в работе: блокируем остальные и меняем подпись кнопки. */
  const [busyAction, setBusyAction] = useState<'more' | 'less' | 'skipArtist' | 'block' | null>(null)
  const [setupOpen, setSetupOpen] = useState(Boolean(initialSetup))
  useEffect(()=>{
    if(initialSetup){
      document.getElementById('flow-setup')?.scrollIntoView({block:'start'})
      onSetupShown?.()
    }
  },[initialSetup,onSetupShown])
  const [skipPrompt, setSkipPrompt] = useState(false)
  const [lastSkipped, setLastSkipped] = useState<Track | null>(null)
  const [stations, setStations] = useState<FlowStation[]>([])
  const [stationName, setStationName] = useState('')
  const [stationBusy, setStationBusy] = useState(false)
  const [routes, setRoutes] = useState<Record<string, FlowRoute>>({})
  const [stats, setStats] = useState<FlowStats | null>(null)
  /** Сколько треков пришло вторым шагом по графу — честная цифра в шапке. */
  const [secondHops, setSecondHops] = useState(0)
  const [anchors, setAnchors] = useState<FlowAnchor[]>([])
  const [discoveries, setDiscoveries] = useState<{ name: string; coverUrl?: string; at: number }[]>([])
  const [lastFlow, setLastFlow] = useState<LastFlowInfo | null>(null)
  const [anchorBusy, setAnchorBusy] = useState<string | null>(null)
  const [anchorYield, setAnchorYield] = useState<Record<string, number>>({})
  const [confirmTaste, setConfirmTaste] = useState(false)
  const [tasteBusy, setTasteBusy] = useState(false)
  /** Первичная загрузка info: показываем скелетоны якорей и «сейчас играет». */
  const [infoLoading, setInfoLoading] = useState(false)
  const [infoError, setInfoError] = useState<string | null>(null)
  /** Запуск потока не удался — баннер с «Повторить» вместо немого нуля. */
  const [startError, setStartError] = useState<string | null>(null)
  /** Якорь, к которому только что прокрутили из цепочки «почему» (F1-6). */
  const [highlightAnchor, setHighlightAnchor] = useState<string | null>(null)

  /** Карточки якорей по id трека: клик по цепочке скроллит к нужной. */
  const anchorRefs = useRef(new Map<string, HTMLDivElement>())
  const anchorFlash = useRef<number | null>(null)

  const feedbackBusy = busyAction !== null
  /** Пользователь тянет ползунок: не перетираем значение ответами сервера. */
  const draggingRef = useRef(false)
  /** Номер запроса новизны: старый ответ не должен откатить слайдер назад. */
  const noveltySeq = useRef(0)
  /** Что именно отправляем/ждём подтверждения — защита от промежуточных опросов info. */
  const noveltyPending = useRef<number | null>(null)
  const noveltyTimer = useRef<number | null>(null)
  /**
   * F2-4: пользователь сам выбрал режим — ответ info с прошлым mode не должен
   * откатывать его чип. Сбрасывается при запуске нового потока.
   */
  const modeTouched = useRef(false)
  /** Flow 2.0: тонкая настройка — последняя версия для дебаунса и отправки. */
  const [tuning, setTuning] = useState<FlowSettings>(() => loadTuning())
  const [tuneBusy, setTuneBusy] = useState(false)
  const [diagnostics, setDiagnostics] = useState<FlowDiagnostics | null>(null)
  const tuningRef = useRef(tuning)
  const tuningTimer = useRef<number | null>(null)
  const tuneSeq = useRef(0)
  const activeRef = useRef(active)
  activeRef.current = active

  const alive = active && playing
  const current = active && index >= 0 ? queue[index] : undefined
  const currentId = current?.id

  useEffect(() => {
    if (active) return
    let aliveFetch = true
    void window.undertow
      .flowLast()
      .then((info) => {
        if (aliveFetch) setLastFlow(info)
      })
      .catch(() => undefined)
    return () => {
      aliveFetch = false
    }
  }, [active])

  useEffect(() => {
    let alive = true
    void window.undertow
      .flowStations()
      .then((list) => {
        if (alive) setStations(list ?? [])
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!active) return
    let mounted = true
    void window.undertow
      .flowDiscoveries()
      .then((list) => {
        if (mounted) setDiscoveries(list)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [active, stats?.tracks])

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* приватный режим — настройки не запомнятся */
    }
  }, [prefs])

  // Flow 2.0: тонкая настройка переживает перезапуск, значения валидируются.
  useEffect(() => {
    tuningRef.current = tuning
    try {
      localStorage.setItem(TUNING_KEY, JSON.stringify(tuning))
    } catch {
      /* приватный режим — настройки не запомнятся */
    }
  }, [tuning])

  // F2-4: режим помним отдельным ключом — им же пользуются другие экраны
  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, mode)
    } catch {
      /* приватный режим — режим не запомнится */
    }
  }, [mode])

  // таймер дебаунса не должен пережить экран
  useEffect(
    () => () => {
      if (noveltyTimer.current !== null) window.clearTimeout(noveltyTimer.current)
      if (tuningTimer.current !== null) window.clearTimeout(tuningTimer.current)
      if (anchorFlash.current !== null) window.clearTimeout(anchorFlash.current)
    },
    []
  )

  /**
   * F1-6: клик по якорю в цепочке «почему» прокручивает к его карточке и
   * подсвечивает её. Воспроизведение не запускается — поток не выключается.
   */
  const focusAnchor = useCallback((id: string) => {
    const el = anchorRefs.current.get(id)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightAnchor(id)
    if (anchorFlash.current !== null) window.clearTimeout(anchorFlash.current)
    anchorFlash.current = window.setTimeout(() => {
      anchorFlash.current = null
      setHighlightAnchor(null)
    }, 2600)
  }, [])

  /**
   * Применяет ответ flowInfo. Статистику прошлого потока в idle не показываем:
   * info() может вернуть сессию, которая уже не играет.
   */
  const applyInfo = useCallback((info: FlowInfo | null | undefined) => {
    if (!info) return
    if (!info.active) {
      setRoutes({})
      setStats(null)
      setSecondHops(0)
      setAnchors([])
      setAnchorYield({})
      setDiagnostics(null)
      return
    }
    setRoutes(info.routes ?? {})
    setDiagnostics(info.diagnostics ?? null)
    setStats(info.stats ?? null)
    setSecondHops(info.secondHops ?? 0)
    setAnchors(info.anchors ?? [])
    setAnchorYield(info.anchorYield ?? {})
    // F0-8: сервер сам меняет новизну (например, после «меньше такого»),
    // поэтому слайдер подтягивается к актуальному значению.
    if (typeof info.novelty === 'number' && !draggingRef.current) {
      const pending = noveltyPending.current
      // пока наш собственный запрос в пути, промежуточный опрос не должен
      // откатывать слайдер к прошлому значению
      if (pending === null || pending === info.novelty) {
        noveltyPending.current = null
        setPrefs((prev) =>
          prev.novelty === info.novelty ? prev : { ...prev, novelty: info.novelty }
        )
      }
    }
    // F2-4: поток мог быть запущен с другого экрана (плейлист, альбом, жанр)
    // или продолжен — чип подтягивается к фактическому режиму сервера.
    // Явный выбор пользователя при этом не перетираем: он ждёт следующего запуска.
    if (info.mode && !modeTouched.current) {
      const actual = info.mode
      setMode((prev) => (prev === actual ? prev : actual))
    }
  }, [])

  const refreshInfo = useCallback(async () => {
    try {
      const info = await window.undertow.flowInfo()
      applyInfo(info)
      setInfoError(null)
    } catch (e) {
      setInfoError(e instanceof Error ? e.message : String(e))
    } finally {
      setInfoLoading(false)
    }
  }, [applyInfo])

  // при смене активности: чистка чужой сессии либо первичная загрузка + опрос
  useEffect(() => {
    if (!active) {
      setStats(null)
      setSecondHops(0)
      setAnchors([])
      setRoutes({})
      setAnchorYield({})
      setInfoError(null)
      setInfoLoading(false)
      setSkipPrompt(false)
      setLastSkipped(null)
      return
    }
    setInfoLoading(true)
    void refreshInfo()
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void refreshInfo()
    }, 15000)
    return () => {
      window.clearInterval(timer)
    }
  }, [active, refreshInfo])

  // маршрут и статистику обновляем при каждом новом треке
  useEffect(() => {
    if (!active || !currentId) return
    let aliveFetch = true
    void window.undertow
      .flowInfo()
      .then((info) => {
        if (aliveFetch) applyInfo(info)
      })
      .catch(() => undefined)
    return () => {
      aliveFetch = false
    }
  }, [active, currentId, applyInfo])

  const upcoming = active && index >= 0 ? queue.slice(index + 1, index + 9) : []
  const route = current && routes ? routes[current.id] : undefined
  /** Якорь текущего маршрута: по anchorId ищем его в сетке (F1-6). */
  const routeAnchor = route?.anchorId
    ? anchors.find((anchor) => anchor.track.id === route.anchorId)
    : undefined
  /** Сосед из цепочки (via): если среди якорей есть его трек — подсветим и его. */
  const viaAnchor = route?.via
    ? anchors.find(
        (anchor) =>
          anchor.track.artist === route.via || anchor.track.artist.split(',')[0]?.trim() === route.via
      )
    : undefined
  /** Показывать цепочку имеет смысл, когда в ней больше одного шага. */
  const hasChain = Boolean(route?.seed && (route.via || route.anchor))

  const start = async () => {
    setStartError(null)
    // F2-4: режим из чипов уходит на сервер только здесь — на старте потока,
    // а не на лету (иначе переключение на ходу сбрасывало бы очередь).
    modeTouched.current = false
    if (tuningTimer.current !== null) {
      window.clearTimeout(tuningTimer.current)
      tuningTimer.current = null
    }
    const options: FlowOptions = { novelty: prefs.novelty, mode, tuning: tuningRef.current }
    const result = await onStart(options)
    if (result === false) {
      setStartError('Не получилось собрать поток. Проверьте интернет и попробуйте ещё раз.')
    }
  }

  const chooseMode = (next: FlowMode) => {
    if (next === mode) return
    // Выбор пользователя важнее ответа info: не даём опросу перетереть чип
    // даже после refresh, пока не начнётся новый поток.
    modeTouched.current = true
    setMode(next)
    if (active) sendTuning(tuningRef.current, false, true, next)
    const preset = MODE_OPTIONS.find((option) => option.id === next)
    if (preset) changeNovelty(preset.novelty)
  }

  /** F2-1: течение по жанру. Активный поток перед перезапуском подтверждаем. */
  const chooseGenre = (genre: { id: string; name: string }) => {
    if (active || loading) {
      setPendingGenre(genre)
      return
    }
    onStartGenre(genre.id, genre.name)
  }

  const confirmGenre = () => {
    const genre = pendingGenre
    setPendingGenre(null)
    if (!genre) return
    onStartGenre(genre.id, genre.name)
  }

  const blockForever = async () => {
    if (!current?.artist || feedbackBusy) return
    setBusyAction('block')
    try {
      const info = await window.undertow.flowSeed('exclude', current.artist)
      applyInfo(info)
      onToast?.(`${current.artist} больше не появится в Течении`)
      // сервер уже запомнил исключение; feedback нужен только для вкуса и статистики,
      // поэтому просим App не показывать второй тост
      await onFeedback('skipArtist', current, { silent: true })
      if (active) applyInfo(await window.undertow.flowInfo())
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const sendFeedback = async (
    action: 'more' | 'less' | 'skipArtist' | 'undo',
    reason?: FlowSkipReason
  ) => {
    if (action !== 'undo' && (!current || feedbackBusy)) return
    const target = action === 'undo' ? lastSkipped : current
    if (!target) return
    setBusyAction(action === 'undo' ? 'less' : action)
    try {
      await onFeedback(action, target, reason ? { reason } : undefined)
      if (action === 'less') {
        setLastSkipped(target)
        setSkipPrompt(false)
      } else if (action === 'undo') {
        setLastSkipped(null)
      }
      if (active) applyInfo(await window.undertow.flowInfo())
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const saveStation = async () => {
    const name = stationName.trim()
    if (!name || stationBusy) return
    setStationBusy(true)
    try {
      const list = await window.undertow.flowStationSave(name, {
        novelty: prefs.novelty,
        mode,
        tuning: tuningRef.current
      })
      setStations(list ?? [])
      setStationName('')
      onToast?.(`Станция «${name}» сохранена`)
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setStationBusy(false)
    }
  }

  const removeStation = async (id: string) => {
    if (stationBusy) return
    setStationBusy(true)
    try {
      const list = await window.undertow.flowStationRemove(id)
      setStations(list ?? [])
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setStationBusy(false)
    }
  }

  const startStation = (station: FlowStation) => {
    if (loading) return
    void onStart({ ...station.options, sourceTitle: station.name })
  }

  const anchorAction = async (action: 'pin' | 'replace' | 'remove', id: string) => {
    if (anchorBusy) return
    setAnchorBusy(id)
    try {
      const info = await window.undertow.flowAnchor(action, id)
      applyInfo(info)
      const current = info.anchors.find(a => a.track.id === id)
      if (action === 'pin') {
        if (current) onToast?.(current.pinned ? 'Трек закреплён' : 'Трек откреплён')
      } else if (action === 'replace') {
        onToast?.(current ? 'Пока нет подходящей замены' : 'Трек заменён')
      } else if (!current) onToast?.('Трек убран')
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setAnchorBusy(null)
    }
  }

  const changeNovelty = (value: number) => {
    const next = Math.max(0, Math.min(100, Math.round(value)))
    setPrefs((prev) => ({ ...prev, novelty: next }))
    if (!active) return
    // F0-8: дебаунс, чтобы перетаскивание ползунка не отправляло десятки запросов
    noveltyPending.current = next
    if (noveltyTimer.current !== null) window.clearTimeout(noveltyTimer.current)
    noveltyTimer.current = window.setTimeout(() => {
      noveltyTimer.current = null
      const pending = noveltyPending.current
      if (pending === null) return
      const seq = ++noveltySeq.current
      void window.undertow
        .flowNovelty(pending)
        .then((info) => {
          // ответ на более старый запрос не должен перетирать свежий слайдер
          if (seq !== noveltySeq.current) return
          noveltyPending.current = null
          applyInfo(info)
          window.dispatchEvent(new Event('undertow:flow-reorder'))
        })
        .catch((e: unknown) => {
          if (seq !== noveltySeq.current) return
          noveltyPending.current = null
          onToast?.(e instanceof Error ? e.message : String(e), 'error')
        })
    }, NOVELTY_DEBOUNCE_MS)
  }

  const releaseNoveltyDrag = () => {
    draggingRef.current = false
  }

  /** Flow 2.0: отправляет настройку в активный поток и просит пересобрать очередь. */
  const sendTuning = useCallback(
    (next: FlowSettings, reset: boolean, immediate: boolean, nextMode?: FlowMode) => {
      if (tuningTimer.current !== null) {
        window.clearTimeout(tuningTimer.current)
        tuningTimer.current = null
      }
      if (!activeRef.current) return
      const fire = () => {
        if (!activeRef.current) return
        const seq = ++tuneSeq.current
        setTuneBusy(true)
        void window.undertow
          .flowTune(next, reset, nextMode)
          .then(() => {
            if (seq !== tuneSeq.current) return
            window.dispatchEvent(new Event('undertow:flow-reorder'))
            if (reset) onToast?.('Направление потока сброшено')
          })
          .catch((e: unknown) => {
            if (seq === tuneSeq.current) {
              onToast?.(e instanceof Error ? e.message : String(e), 'error')
            }
          })
          .finally(() => {
            if (seq === tuneSeq.current) setTuneBusy(false)
          })
      }
      if (immediate) fire()
      else tuningTimer.current = window.setTimeout(fire, TUNING_DEBOUNCE_MS)
    },
    [onToast]
  )

  const changeTuning = (patch: Partial<FlowSettings>) => {
    const next = normalizeFlowSettings({ ...tuningRef.current, ...patch })
    tuningRef.current = next
    setTuning(next)
    if (active) sendTuning(next, false, false)
  }

  /** Сброс направления (не вкусов): reset=true сообщает серверу о новой точке отсчёта. */
  const resetDirection = () => {
    if (tuneBusy) return
    if (active) return sendTuning(tuningRef.current, true, true)
    const next = normalizeFlowSettings()
    tuningRef.current = next
    setTuning(next)
    onToast?.('Настройки потока сброшены')
  }

  const resetTaste = async () => {
    if (!confirmTaste) {
      setConfirmTaste(true)
      return
    }
    setTasteBusy(true)
    try {
      const info = await window.undertow.flowResetTaste()
      applyInfo(info)
      setConfirmTaste(false)
      onToast?.('Вкусы потока сброшены: артисты и пропущенные треки снова доступны')
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setTasteBusy(false)
    }
  }

  const statsMinutes = stats ? Math.floor(stats.seconds / 60) : 0
  // F2-4: текущий режим подписан и в шапке — видно, с какими настройками играет поток
  const modeLabel = MODE_OPTIONS.find((option) => option.id === mode)?.label ?? 'Моё течение'
  // «дослушано» считаем от завершённых исходов: полный, частичный и скип
  const settled = stats ? stats.completed + stats.skipped + stats.partial : 0
  const completion = stats && settled > 0 ? Math.round((stats.completed / settled) * 100) : null
  const anchorTotal = anchors.length
  const errorBanner = infoError
    ? 'Не удалось загрузить поток'
    : startError
  const diag =
    diagnostics &&
    (diagnostics.starts > 0 ||
      diagnostics.early > 0 ||
      diagnostics.completed > 0 ||
      diagnostics.likes > 0 ||
      diagnostics.newLikes > 0 ||
      diagnostics.replays > 0 ||
      diagnostics.samples > 0 ||
      diagnostics.windows?.length)
      ? diagnostics
      : null
  const diagAvgSeconds = diag && diag.starts > 0 ? Math.round(diag.seconds / diag.starts) : 0
  const diagEarlyRate = (w?: { starts: number; early: number }): string =>
    w && w.starts > 0 ? `${Math.round((w.early / w.starts) * 100)}%` : '—'
  const firstWindow = diag?.windows?.[0]
  const latestWindow = diag?.windows?.length ? diag.windows[diag.windows.length - 1] : undefined

  return (
    <div className={`scroll flow-page${active ? ' running' : ''}${alive ? ' live' : ''}`}>
      <section className={`flow-hero fade-up${alive ? ' live' : ''}`}>
        <div className="flow-hero-text">
          <span className="flow-kicker">музыка без конца</span>
          <h1 className="flow-title">Течение</h1>
          <p className="flow-lead">
            Знакомые треки и новые открытия по вашим вкусам. Музыка добавляется автоматически.
          </p>

          <div className="flow-actions flow-actions-main ui-action-row">
            {active && <button className="ui-action ui-action--secondary" onClick={()=>{setSetupOpen(true);requestAnimationFrame(()=>document.getElementById('flow-setup')?.scrollIntoView({block:'start'}))}}>Настроить</button>}
            {active ? (
              <>
                <button
                  className="play-btn ui-action ui-action--primary flow-main-play"
                  onClick={onToggle}
                  disabled={loading}
                >
                  {playing ? <IconPause width={15} height={15} /> : <IconPlay width={15} height={15} />}
                  {playing ? 'Пауза' : 'Продолжить'}
                </button>
                <button
                  className="flow-secondary ui-action ui-action--secondary"
                  onClick={() => void start()}
                  disabled={loading}
                  title="Собрать новый поток с текущими настройками"
                >
                  <IconRefresh width={13} height={13} />
                  {loading ? 'Собираю…' : 'Пересобрать'}
                </button>
                {onSave ? (
                  <button
                    className="flow-secondary ui-action ui-action--secondary"
                    onClick={onSave}
                    disabled={saving}
                    title="Сохранить все треки этого потока в плейлист"
                  >
                    <IconPlus width={13} height={13} />
                    {saving ? 'Сохраняю…' : 'Сохранить'}
                  </button>
                ) : null}
              </>
            ) : lastFlow?.available && !lastFlow.stale ? (
              <>
                <button
                  className="play-btn ui-action ui-action--primary flow-main-play"
                  onClick={onResume}
                  disabled={loading}
                >
                  <IconPlay width={15} height={15} />
                  {loading ? 'Продолжаю…' : `Продолжить прошлое течение · ${lastFlow.tracks}`}
                </button>
                <button
                  className="flow-secondary ui-action ui-action--secondary"
                  onClick={() => void start()}
                  disabled={loading}
                  title="Собрать новый поток с текущими настройками"
                >
                  <IconRefresh width={13} height={13} />
                  Новое течение
                </button>
              </>
            ) : (
              <button className="play-btn ui-action ui-action--primary flow-main-play" onClick={() => void start()} disabled={loading}>
                <IconPlay width={15} height={15} />
                {loading ? 'Собираю…' : 'Запустить течение'}
              </button>
            )}
            {active ? (
              <span className="flow-live">
                <span className="flow-dot" />
                {playing ? 'Играет' : 'На паузе'}
              </span>
            ) : null}
          </div>
          {/*
            F0-9: честная статистика. Минуты — фактически прослушанное (F0-1),
            процент — от завершённых исходов. В idle цифры прошлого потока не
            показываем, чтобы они не выглядели как текущие.
          */}
          {active && stats && stats.tracks > 0 ? (
            <div className="flow-hero-stats" aria-label="Статистика потока">
              <span className="flow-hero-stat-lead">
                <b>{statsMinutes}</b>
                <i>наслушано, мин</i>
              </span>
              <span>
                <b>{stats.tracks}</b>
                <i>{plural(stats.tracks, 'трек', 'трека', 'треков')}</i>
              </span>
              <span>
                <b>{stats.newArtists}</b>
                <i>{plural(stats.newArtists, 'новый артист', 'новых артиста', 'новых артистов')}</i>
              </span>
              {completion !== null ? (
                <span>
                  <b>{completion}%</b>
                  <i>дослушано</i>
                </span>
              ) : null}
              {stats.skipped > 0 ? (
                <span>
                  <b>{stats.skipped}</b>
                  <i>пропущено</i>
                </span>
              ) : null}
              {stats.partial > 0 ? (
                <span>
                  <b>{stats.partial}</b>
                  <i>частично</i>
                </span>
              ) : null}
              {secondHops > 0 ? (
                <span>
                  <b>{secondHops}</b>
                  <i>через соседа</i>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      {errorBanner ? (
        <div className="flow-error-banner ui-error" role="alert">
          <span>{errorBanner}</span>
          <button
            onClick={() => {
              if (infoError) void refreshInfo()
              else void start()
            }}
          >
            Повторить
          </button>
        </div>
      ) : null}

      {active && (anchors.length > 0 || infoLoading) ? (
        <details className="flow-anchors fade-up" aria-label="Основа потока">
          <summary className="flow-anchors-head">
            {anchors.length > 0 ? (
              <>
                <b>{anchorTotal} {plural(anchorTotal, 'трек', 'трека', 'треков')}</b>
                <span>по ним ищем похожую музыку</span>
              </>
            ) : (
              <b>Собираю треки…</b>
            )}
          </summary>
          {anchors.length > 0 ? (
            <div className="flow-anchors-row">
              {anchors.slice(0, 12).map((anchor) => {
                const yielded = anchorYield[anchor.track.id] ?? 0
                const pinTitle = anchor.pinned ? 'Открепить трек' : 'Закрепить трек'
                return (
                  <div
                    className={`flow-anchor${anchor.pinned ? ' pinned' : ''}${
                      highlightAnchor === anchor.track.id ? ' focused' : ''
                    }`}
                    key={`${anchor.track.id}-${anchor.role}`}
                    ref={(el) => {
                      if (el) anchorRefs.current.set(anchor.track.id, el)
                      else anchorRefs.current.delete(anchor.track.id)
                    }}
                  >
                    {/* Тело карточки открывает радио артиста; если Течение играет,
                        App сначала спросит подтверждение (F1-5). */}
                    <button
                      className="flow-anchor-main"
                      onClick={() => onArtistRadio(anchor.track.artist)}
                      aria-label={`Радио ${anchor.track.artist}. ${anchor.track.title}`}
                      title={`Радио ${anchor.track.artist} · дал ${yielded} треков`}
                    >
                      <span className="flow-anchor-cover">
                        <CoverImage src={anchor.track.coverUrl} seed={anchor.track.id || anchor.track.title} />
                      </span>
                      <span className="flow-anchor-text">
                        <b>{anchor.track.title}</b>
                        <i>{anchor.track.artist}</i>
                        {yielded > 0 ? (
                          <span className="flow-anchor-yield">
                            дал {yielded} {plural(yielded, 'трек', 'трека', 'треков')}
                          </span>
                        ) : null}
                      </span>
                      <span className={`flow-anchor-role role-${anchor.role}`}>
                        {ROLE_LABEL[anchor.role]}
                      </span>
                    </button>
                    <div className="flow-anchor-actions">
                      <button
                        className={anchor.pinned ? 'on' : ''}
                        disabled={anchorBusy === anchor.track.id}
                        onClick={() => void anchorAction('pin', anchor.track.id)}
                        aria-label={pinTitle}
                        aria-pressed={Boolean(anchor.pinned)}
                        title={pinTitle}
                      >
                        {anchor.pinned ? '●' : '○'}
                      </button>
                      <button
                        disabled={anchorBusy === anchor.track.id}
                        onClick={() => void anchorAction('replace', anchor.track.id)}
                        aria-label="Заменить трек"
                        title="Заменить трек"
                      >
                        ↻
                      </button>
                      <button
                        disabled={anchorBusy === anchor.track.id}
                        onClick={() => void anchorAction('remove', anchor.track.id)}
                        aria-label="Убрать трек"
                        title="Убрать трек"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="flow-anchors-row" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div className="flow-anchor-skeleton flow-skeleton" key={i} />
              ))}
            </div>
          )}
        </details>
      ) : null}

      {active ? (
        current ? (
          <>
            <section className="flow-live-block fade-up">
              <div className="flow-now ui-surface ui-surface--panel">
                <CoverImage className="flow-now-cover ui-cover" src={(actual ?? current).coverUrl} seed={(actual ?? current).id || (actual ?? current).title} />
                {/* aria-live: смена трека и причины объявляется скринридером */}
                <div className="flow-now-meta" aria-live="polite">
                  <span className="flow-now-label">сейчас играет</span>
                  <div className="flow-now-title">{(actual ?? current).title}</div>
                  <div className="flow-now-artist">
                    {(actual ?? current).artist}
                    {(actual ?? current).year ? <span className="track-year inline">{(actual ?? current).year}</span> : null}
                  </div>
                  {route ? (
                    <div className="flow-why">
                      {/* F1-6: источник и полная цепочка seed → via → anchor. */}
                      <div className="flow-why-source">
                        <span className="flow-route-label">почему этот трек</span>
                        {route.library ? (
                          <>
                            <span className="flow-route-icon">
                              <IconWave width={12} height={12} />
                            </span>
                            <span>из вашей библиотеки</span>
                          </>
                        ) : route.anchor ? (
                          <>
                            <span className="flow-route-label">похоже на</span>
                            <span className="flow-route-track">«{route.anchor}»</span>
                            <span className="flow-route-icon" title="опорный трек">
                              ♪
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="flow-route-label">от</span>
                            <span className="flow-route-track">{route.seed}</span>
                          </>
                        )}
                        {route.tier ? (
                          <span className={`flow-tier ui-badge flow-tier-${route.tier}`}>{TIER_LABEL[route.tier]}</span>
                        ) : null}
                        {route.hop === 1 || route.hop === 2 ? (
                          <span className="flow-route-hop">
                            {route.hop === 2 ? 'через соседа' : 'напрямую'}
                          </span>
                        ) : null}
                      </div>
                      {route.reason ? (
                        <span className="flow-route-reason" title="Почему выбран этот трек">
                          {route.reason}
                        </span>
                      ) : null}

                      {routeAnchor ? (
                        <button
                          className={`flow-route-pin${routeAnchor.pinned ? ' on' : ''}`}
                          disabled={anchorBusy === routeAnchor.track.id}
                          onClick={() => void anchorAction('pin', routeAnchor.track.id)}
                          title={routeAnchor.pinned ? 'Открепить опорный трек' : 'Закрепить опорный трек'}
                        >
                          {routeAnchor.pinned ? 'якорь закреплён' : 'закрепить якорь'}
                        </button>
                      ) : null}

                      {hasChain ? (
                        <div className="flow-why-chain" aria-label="Как нашёлся трек">
                          <span className="flow-route-label">как нашёлся</span>
                          <button
                            className="flow-chain-chip seed"
                            onClick={() => onArtistRadio(route.seed)}
                            title={`Радио «${route.seed}»: Течение остановится после подтверждения`}
                          >
                            {route.seed}
                          </button>
                          {route.via ? (
                            <>
                              <span className="flow-chain-arrow" aria-hidden="true">
                                →
                              </span>
                              {viaAnchor ? (
                                <button
                                  className="flow-chain-chip via"
                                  onClick={() => focusAnchor(viaAnchor.track.id)}
                                  title="Показать трек, с которого всё началось — поток продолжит играть"
                                >
                                  {route.via}
                                </button>
                              ) : (
                                <span className="flow-chain-chip via static" title="Соседний трек в цепочке">
                                  {route.via}
                                </span>
                              )}
                            </>
                          ) : null}
                          {route.anchor ? (
                            <>
                              <span className="flow-chain-arrow" aria-hidden="true">
                                →
                              </span>
                              {routeAnchor ? (
                                <button
                                  className="flow-chain-chip anchor"
                                  onClick={() => focusAnchor(routeAnchor.track.id)}
                                  title="Показать опорный трек в списке"
                                >
                                  {route.anchor}
                                </button>
                              ) : (
                                <span
                                  className="flow-chain-chip anchor static"
                                  title="Этот трек не в первой дюжине на экране"
                                >
                                  {route.anchor}
                                </span>
                              )}
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="flow-now-controls">
                  <div className="flow-feedback-head">
                    Подстроить поток <span>быстрый переход к следующему меняет только этот поток</span>
                  </div>
                  <div className="flow-feedback">
                    <button
                      className="flow-more"
                      disabled={feedbackBusy}
                      onClick={() => void sendFeedback('more')}
                      aria-label="Больше похожих треков на этот"
                      title="Добавить похожие треки в очередь"
                    >
                      {busyAction === 'more' ? 'добавляю…' : 'больше такого'}
                    </button>
                    <button
                      disabled={feedbackBusy}
                      onClick={() => setSkipPrompt((v) => !v)}
                      aria-expanded={skipPrompt}
                      title="Выбрать причину и пропустить трек"
                    >
                      {busyAction === 'less' ? 'пропускаю…' : 'пропустить трек'}
                    </button>
                    <button
                      disabled={feedbackBusy}
                      onClick={() => void sendFeedback('skipArtist')}
                      title="Убрать артиста из этого потока"
                    >
                      убрать артиста
                    </button>
                    <button
                      className="flow-block"
                      disabled={feedbackBusy}
                      onClick={() => void blockForever()}
                      title="Пропустить артиста в этом течении"
                    >
                      {busyAction === 'block' ? 'исключаю…' : 'убрать навсегда'}
                    </button>
                  </div>
                  {skipPrompt ? (
                    <div className="flow-skip-reasons" role="group" aria-label="Причина пропуска">
                      <span>почему пропускаем?</span>
                      <button
                        disabled={feedbackBusy}
                        onClick={() => void sendFeedback('less', 'mood')}
                      >
                        не под настроение
                      </button>
                      <button
                        disabled={feedbackBusy}
                        onClick={() => void sendFeedback('less', 'genre')}
                      >
                        не тот жанр
                      </button>
                      <button
                        disabled={feedbackBusy}
                        onClick={() => void sendFeedback('less', 'old')}
                      >
                        слишком старое
                      </button>
                      <button
                        disabled={feedbackBusy}
                        onClick={() => void sendFeedback('less', 'other')}
                      >
                        просто мимо
                      </button>
                      <button
                        className="flow-skip-cancel"
                        onClick={() => setSkipPrompt(false)}
                      >
                        отмена
                      </button>
                    </div>
                  ) : null}
                  <div className="flow-now-bottom">
                    <p className="flow-feedback-note">
                      «Пропустить» уберёт текущий трек, «Убрать» исключит артиста
                      из этого потока, «Навсегда» — из всех будущих.
                      {lastSkipped ? (
                        <>
                          {' '}
                          <button
                            className="flow-undo"
                            disabled={feedbackBusy}
                            onClick={() => void sendFeedback('undo')}
                          >
                            вернуть «{lastSkipped.title}»
                          </button>
                        </>
                      ) : null}
                    </p>
                    <button
                      className="flow-now-toggle"
                      onClick={onToggle}
                      title={playing ? 'Пауза' : 'Играть'}
                      aria-label={playing ? 'Пауза' : 'Играть'}
                    >
                      {playing ? <IconPause width={16} height={16} /> : <IconPlay width={16} height={16} />}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flow-next ui-surface ui-surface--panel">
                <div className="flow-next-head">
                  <span>дальше</span>
                  <span className="flow-next-count">ещё {Math.max(0, queue.length - index - 1)}</span>
                </div>
                <div className="flow-timeline">
                  {upcoming.map((t, i) => (
                    <button
                      key={`${t.id}-${i}`}
                      className="flow-next-row ui-row flow-stop"
                      onClick={() => onPlayFlow(t, queue)}
                      onMouseEnter={() => onHover?.(t)}
                    >
                      <span className="flow-stop-dot" aria-hidden="true" />
                      <span className="flow-next-i">{i + 1}</span>
                      <CoverImage src={t.coverUrl} seed={t.id || t.title} />
                      <span className="flow-next-names">
                        <b>{t.title}</b>
                        <i>
                          {t.artist}
                          {t.year ? ` · ${t.year}` : ''}
                        </i>
                      </span>
                      <span className="flow-next-time">{t.durationSec ? fmtTime(t.durationSec) : ''}</span>
                    </button>
                  ))}
                </div>
                {!upcoming.length ? (
                  <div className="flow-next-empty ui-empty">
                    {flowEnded === 'exhausted'
                      ? 'Поток закончился — запустите новый.'
                      : flowEnded === 'error'
                        ? 'Не получилось добавить треки. Проверьте интернет.'
                        : 'Подтягиваю ещё…'}
                  </div>
                ) : null}
              </div>
            </section>

            {diag ? (
              <section className="flow-diagnostics ui-surface ui-surface--panel fade-up" aria-label="Диагностика потока">
                <div className="flow-diagnostics-head">
                  <b>Диагностика потока</b>
                  <span>как модель подстраивается под вас</span>
                </div>
                <div className="flow-diagnostics-grid">
                  <span>
                    <b>{diag.early}</b>
                    <i>ранних пропусков</i>
                  </span>
                  <span>
                    <b>{diag.streak}</b>
                    <i>пропусков подряд</i>
                  </span>
                  <span>
                    <b>{diag.completed}</b>
                    <i>дослушано</i>
                  </span>
                  <span>
                    <b>{diag.likes}</b>
                    <i>лайков</i>
                  </span>
                  <span>
                    <b>{diag.newLikes}</b>
                    <i>новых лайков</i>
                  </span>
                  <span>
                    <b>{diag.replays}</b>
                    <i>повторов</i>
                  </span>
                  <span>
                    <b>{diagAvgSeconds} с</b>
                    <i>в среднем на старт</i>
                  </span>
                  <span>
                    <b>{diag.samples}</b>
                    <i>примеров модели</i>
                  </span>
                </div>
                <div className="flow-diagnostics-note">
                  {diag.chapter && <div>Глава · {diag.chapter}</div>}
                  ранние пропуски: {diag.early} из {diag.starts}
                  {diag.starts > 0 ? ` (${Math.round((diag.early / diag.starts) * 100)}%)` : ''}
                  {firstWindow
                    ? ` · первые 20 запусков: ${diagEarlyRate(firstWindow)}`
                    : ''}
                  {latestWindow && latestWindow !== firstWindow
                    ? ` · текущий блок (${latestWindow.starts}): ${diagEarlyRate(latestWindow)}`
                    : ''}
                </div>
              </section>
            ) : null}

            {discoveries.length > 0 ? (
              <section className="flow-discoveries fade-up">
                <div className="flow-discoveries-head">
                  <b>Новые артисты</b>
                  <span>которых вы ещё не слушали</span>
                </div>
                <div className="flow-discoveries-list">
                  {discoveries.slice(0, 8).map((artist) => (
                    <button key={artist.name} onClick={() => onArtistRadio(artist.name)}>
                      <span className="flow-discovery-avatar">
                        {artist.coverUrl ? <CoverImage src={artist.coverUrl} seed={artist.name} /> : artist.name.charAt(0)}
                      </span>
                      <span>{artist.name}</span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
          </>
        ) : (
          // поток активен, но очередь ещё не пришла: скелетон вместо пустого экрана
          <section className="flow-live-block fade-up" aria-hidden="true">
            <div className="flow-now ui-surface ui-surface--panel">
              <div className="flow-skeleton flow-skeleton-cover" />
              <div className="flow-now-meta">
                <div className="flow-skeleton flow-skeleton-line short" />
                <div className="flow-skeleton flow-skeleton-line" />
                <div className="flow-skeleton flow-skeleton-line narrow" />
              </div>
            </div>
            <div className="flow-next ui-surface ui-surface--panel">
              <div className="flow-next-head">
                <span>дальше</span>
              </div>
              {[0, 1, 2, 3, 4].map((i) => (
                <div className="flow-skeleton flow-skeleton-row" key={i} />
              ))}
            </div>
          </section>
        )
      ) : (
        /* По документу дизайна на старте только действие запуска, короткое
           описание и доступ к параметрам — отдельной карточки в idle нет.
           Исключение: честные пояснения, почему прошлый поток больше не
           продолжить; показываем их простой строкой без панели. */
        flowEnded === 'exhausted' || flowEnded === 'error' || lastFlow?.stale ? (
          <p className="flow-idle-note flow-idle-stale fade-up">
            {flowEnded === 'exhausted'
              ? 'Прошлый поток закончился: похожие треки кончились. Можно запустить новое течение.'
              : flowEnded === 'error'
                ? 'Прошлый поток закончился, потому что не удалось получить похожие треки.'
                : 'Прошлое течение устарело — начните новое.'}
          </p>
        ) : null
      )}

      <section
        id="flow-setup"
        className={`flow-setup ui-surface ui-surface--panel fade-up${setupOpen ? ' open' : ' collapsed'}`}
      >
        <div className="flow-setup-head">
          <div className="flow-setup-titles">
            <h2>Настройки потока</h2>
            <p>Выберите настроение, степень новизны и станцию.</p>
            {/* Свёрнутая карточка оставляет на виду текущий пресет. */}
            {!setupOpen ? (
              <span className="flow-setup-summary">
                новизна {prefs.novelty} · режим «{modeLabel}»
              </span>
            ) : null}
          </div>
          <button
            className="flow-setup-toggle ui-action ui-action--secondary ui-action--compact"
            onClick={() => setSetupOpen((v) => !v)}
            aria-expanded={setupOpen}
          >
            {setupOpen ? 'свернуть' : 'настроить'}
          </button>
        </div>

        <div className="flow-novelty">
          <label className="flow-novelty-head" htmlFor="flow-novelty-range">
            <b>Новизна</b>
            <span>
              {prefs.novelty < 35
                ? 'больше знакомого'
                : prefs.novelty > 65
                  ? 'больше нового'
                  : 'середина'}
            </span>
          </label>
          <div className="flow-novelty-meter">
            <input className="ui-slider"
              id="flow-novelty-range"
              type="range"
              min={0}
              max={100}
              step={5}
              value={prefs.novelty}
              aria-label={`Новизна потока: ${prefs.novelty} из 100`}
              aria-valuetext={`${prefs.novelty} из 100`}
              onPointerDown={() => {
                draggingRef.current = true
              }}
              onPointerUp={releaseNoveltyDrag}
              onPointerCancel={releaseNoveltyDrag}
              onKeyDown={() => {
                draggingRef.current = true
              }}
              onKeyUp={releaseNoveltyDrag}
              onBlur={releaseNoveltyDrag}
              onChange={(e) => changeNovelty(Number(e.target.value))}
            />
            {/* Дублирует aria-valuetext чисто визуально: значение видно без наведения. */}
            <span className="flow-novelty-value" aria-hidden="true">
              {prefs.novelty}
            </span>
          </div>
          <div className="flow-novelty-labels">
            <span>знакомое</span>
            <span>новое</span>
          </div>
        </div>

        {/* Flow 2.0: тонкая настройка — только в раскрытых настройках. */}
        {setupOpen ? (
          <div className="flow-tuning" aria-label="Тонкая настройка потока">
            <div className="flow-tuning-head">
              <b>Тонкая настройка</b>
              <span>{active ? 'применяется к текущему потоку' : 'учтётся при следующем запуске'}</span>
            </div>
            <div className="flow-tuning-sliders">
              <label className="flow-tuning-slider" htmlFor="flow-variety-range">
                <span>
                  <b>Разнообразие</b>
                  <i>{tuning.variety}</i>
                </span>
                <input className="ui-slider"
                  id="flow-variety-range"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={tuning.variety}
                  aria-label={`Разнообразие потока: ${tuning.variety} из 100`}
                  onChange={(e) => changeTuning({ variety: Number(e.target.value) })}
                />
              </label>
              <label className="flow-tuning-slider" htmlFor="flow-underground-range">
                <span>
                  <b>Андеграунд</b>
                  <i>{tuning.underground}</i>
                </span>
                <input className="ui-slider"
                  id="flow-underground-range"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={tuning.underground}
                  aria-label={`Андеграунд: ${tuning.underground} из 100`}
                  onChange={(e) => changeTuning({ underground: Number(e.target.value) })}
                />
              </label>
            </div>
            <div className="flow-tuning-grid">
              <label className="flow-tuning-field" htmlFor="flow-mood-select">
                <span>Настроение</span>
                <select className="ui-field ui-field--select"
                  id="flow-mood-select"
                  value={tuning.mood}
                  onChange={(e) =>
                    changeTuning({ mood: e.target.value as FlowSettings['mood'] })
                  }
                >
                  <option value="any">любое</option>
                  <option value="calm">спокойное</option>
                  <option value="energetic">бодрое</option>
                  <option value="melancholy">меланхолия</option>
                  <option value="atmosphere">атмосфера</option>
                </select>
              </label>
              <label className="flow-tuning-field" htmlFor="flow-language-select">
                <span>
                  Язык <i>предпочтение по письменности</i>
                </span>
                <select className="ui-field ui-field--select"
                  id="flow-language-select"
                  value={tuning.language}
                  onChange={(e) =>
                    changeTuning({ language: e.target.value as FlowSettings['language'] })
                  }
                >
                  <option value="any">любой</option>
                  <option value="cyrillic">кириллица</option>
                  <option value="latin">латиница</option>
                </select>
              </label>
              <label className="flow-tuning-field" htmlFor="flow-vocals-select">
                <span>
                  Вокал <i>примерно</i>
                </span>
                <select className="ui-field ui-field--select"
                  id="flow-vocals-select"
                  value={tuning.vocals}
                  onChange={(e) =>
                    changeTuning({ vocals: e.target.value as FlowSettings['vocals'] })
                  }
                >
                  <option value="any">любой</option>
                  <option value="instrumental">без вокала</option>
                  <option value="vocal">с вокалом</option>
                </select>
              </label>
            </div>
            <div className="flow-tuning-toggles" role="group" aria-label="Дополнительные предпочтения">
              <label className="flow-tuning-toggle">
                <input
                  type="checkbox"
                  checked={tuning.versions}
                  onChange={(e) => changeTuning({ versions: e.target.checked })}
                />
                <span>Версии треков</span>
              </label>
              <label className="flow-tuning-toggle">
                <input
                  type="checkbox"
                  checked={tuning.clock}
                  onChange={(e) => changeTuning({ clock: e.target.checked })}
                />
                <span>Время суток</span>
              </label>
              <label className="flow-tuning-toggle">
                <input
                  type="checkbox"
                  checked={tuning.recent}
                  onChange={(e) => changeTuning({ recent: e.target.checked })}
                />
                <span>Свежие новинки</span>
              </label>
            </div>
            <div className="flow-tuning-foot">
              <span>
                {active
                  ? 'изменения подхватятся в течение пары секунд'
                  : 'настройка сохранится для следующих запусков'}
              </span>
              <button
                type="button"
                className="flow-tuning-reset ui-action ui-action--secondary ui-action--compact"
                disabled={active && tuneBusy}
                onClick={resetDirection}
                title="Вернуть направление потока к значениям по умолчанию; вкусы не сбрасываются"
              >
                {tuneBusy ? 'Сбрасываю…' : 'Сбросить направление'}
              </button>
            </div>
          </div>
        ) : null}

        {/* F2-4: режим — пресет поверх новизны: темп, знакомость, доля своих треков. */}
        <div className="flow-modes" role="group" aria-label="Режим потока">
          <div className="flow-modes-head">
            <b>Режим</b>
            <span className="flow-modes-lead">настроение и баланс знакомого и нового</span>
          </div>
          <div className="flow-mode-chips">
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={`flow-mode-chip ui-chip${mode === option.id ? ' on' : ''}`}
                aria-pressed={mode === option.id}
                title={option.hint}
                onClick={() => chooseMode(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* F2-1: течение от жанра — артисты берутся из кэша genres.json, без сети. */}
        <div className="flow-genres">
          <div className="flow-genres-head">
            <div>
              <b>Течение по жанру</b>
              <span>Поток из артистов выбранного жанра.</span>
            </div>
            <button
              type="button"
              className="flow-genres-toggle ui-action ui-action--secondary ui-action--compact"
              aria-expanded={genresOpen}
              onClick={() => setGenresOpen((v) => !v)}
            >
              {genresOpen ? 'свернуть' : 'выбрать жанр'}
            </button>
          </div>
          {genresOpen ? (
            <div className="flow-genre-chips">
              {GENRES.map((genre) => (
                <button
                  key={genre.id}
                  type="button"
                  className="flow-genre-chip ui-chip"
                  disabled={loading}
                  title={`Течение по жанру «${genre.name}»`}
                  onClick={() => chooseGenre(genre)}
                >
                  {genre.name}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Спринт 3: сохранённые станции — именованные настройки запуска. */}
        <div className="flow-stations">
          <div className="flow-stations-head">
            <div>
              <b>Мои станции</b>
              <span>Сохраните новизну, режим и тонкую настройку, чтобы запускать их одной кнопкой.</span>
            </div>
            <div className="flow-station-save ui-form-row">
              <input className="ui-field ui-field--input"
                type="text"
                value={stationName}
                maxLength={80}
                placeholder="Название станции"
                aria-label="Название станции"
                onChange={(e) => setStationName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveStation()
                }}
              />
              <button
                type="button"
                className="flow-secondary ui-action ui-action--secondary"
                disabled={stationBusy || !stationName.trim()}
                onClick={() => void saveStation()}
              >
                Сохранить
              </button>
            </div>
          </div>
          {stations.length ? (
            <div className="flow-station-list">
              {stations.map((station) => (
                <div className="flow-station-row" key={station.id}>
                  <button
                    type="button"
                    className="flow-station-run"
                    disabled={loading}
                    onClick={() => startStation(station)}
                    title={`Запустить станцию «${station.name}»`}
                  >
                    <IconPlay width={12} height={12} />
                    {station.name}
                    <span>
                      новизна {station.options.novelty ?? 40}
                      {station.options.mode ? ` · ${station.options.mode}` : ''}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="flow-station-remove"
                    disabled={stationBusy}
                    onClick={() => void removeStation(station.id)}
                    aria-label={`Удалить станцию ${station.name}`}
                    title="Удалить станцию"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="flow-stations-empty">Станций пока нет — сохраните первую.</p>
          )}
        </div>

        <div className="flow-taste-reset">
          <div>
            <b>Вкусы потока</b>
            <span>Что поток запомнил: любимых артистов, запреты и пропуски. Сброс вернёт всё как было.</span>
          </div>
          <button
            className={`ui-action ui-action--danger ui-action--compact${confirmTaste ? ' confirm' : ''}`}
            onClick={() => void resetTaste()}
            onBlur={() => setConfirmTaste(false)}
            disabled={tasteBusy}
          >
            {tasteBusy ? 'Сбрасываю…' : confirmTaste ? 'Точно сбросить?' : 'Сбросить вкусы'}
          </button>
        </div>

      </section>

      {pendingGenre ? (
        <ConfirmDialog
          title="Запустить течение по жанру?"
          text={`Сейчас играет Течение. Жанр «${pendingGenre.name}» соберёт новый поток, а текущая очередь закончится.`}
          confirmLabel="Запустить"
          cancelLabel="Оставить как есть"
          onConfirm={confirmGenre}
          onCancel={() => setPendingGenre(null)}
        />
      ) : null}

    </div>
  )
}
