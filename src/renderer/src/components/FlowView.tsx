import { useCallback, useEffect, useRef, useState } from 'react'
import { FLOW_GENRES } from '../../../shared/types'
import type {
  FlowAnchor,
  FlowInfo,
  FlowMode,
  FlowOptions,
  FlowRoute,
  FlowStats,
  LastFlowInfo,
  Track
} from '../../../shared/types'
import { fmtTime } from '../format'
import { IconPause, IconPlay, IconPlus, IconRefresh, IconWave } from './Icons'
import ConfirmDialog from './ConfirmDialog'
import TopoField from './TopoField'

/** Почему поток закончился: честно различаем «всё, что было» и «сеть подвела». */
type FlowEnded = 'exhausted' | 'error' | null

interface Props {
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
    action: 'more' | 'less' | 'skipArtist',
    track: Track,
    opts?: { silent?: boolean }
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
const MODE_OPTIONS: { id: FlowMode; label: string; hint: string }[] = [
  { id: 'auto', label: 'Авто', hint: 'Баланс знакомого и нового' },
  { id: 'calm', label: 'Спокойное', hint: 'Спокойнее и без резких смен' },
  { id: 'energetic', label: 'Энергичное', hint: 'Быстрее и бодрее' },
  { id: 'discovery', label: 'Открытия', hint: 'Больше новых артистов' },
  { id: 'familiar', label: 'Знакомое', hint: 'Любимые и часто слушаемые артисты' }
]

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

/** Возраст прошлого потока для подписи «Продолжить» (F0-12). */
function savedAge(savedAt: number): string {
  const days = Math.floor((Date.now() - savedAt) / 86_400_000)
  if (days <= 0) return 'сохранено сегодня'
  if (days === 1) return 'сохранено вчера'
  return `сохранено ${days} ${plural(days, 'день', 'дня', 'дней')} назад`
}

export default function FlowView({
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
  /** F2-4: выбранный режим; к серверу уезжает только при запуске потока. */
  const [mode, setMode] = useState<FlowMode>(() => loadMode())
  /** Жанры в настройках: 14 чипов с переносом, но блок можно свернуть. */
  const [genresOpen, setGenresOpen] = useState(true)
  /** Жанр, который ждёт подтверждения: активное течение будет остановлено. */
  const [pendingGenre, setPendingGenre] = useState<{ id: string; name: string } | null>(null)
  /** Подсказка после смены режима во время активного потока (F2-4). */
  const [modeHint, setModeHint] = useState(false)
  /** Какое действие сейчас в работе: блокируем остальные и меняем подпись кнопки. */
  const [busyAction, setBusyAction] = useState<'more' | 'less' | 'skipArtist' | 'block' | null>(null)
  const [setupOpen, setSetupOpen] = useState(false)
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
      return
    }
    setRoutes(info.routes ?? {})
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
    setModeHint(false)
    const options: FlowOptions = { novelty: prefs.novelty, mode }
    const result = await onStart(options)
    if (result === false) {
      setStartError('Не получилось собрать поток. Проверьте интернет и попробуйте ещё раз.')
    }
  }

  /**
   * F2-4: выбор режима. Если поток уже играет — просто запоминаем выбор:
   * он применится к следующему запуску, текущая очередь не трогается.
   */
  const chooseMode = (next: FlowMode) => {
    if (next === mode) return
    // Пока поток играет, выбор не применяется на лету: запоминаем его до
    // следующего запуска и не даём ответам info перетереть чип. В простое
    // чип и так ничего не перетирает, поэтому флаг не нужен.
    modeTouched.current = active
    setMode(next)
    // режим не переключает поток на лету — честно говорим, когда он сработает
    setModeHint(active)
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

  const sendFeedback = async (action: 'more' | 'less' | 'skipArtist') => {
    if (!current || feedbackBusy) return
    setBusyAction(action)
    try {
      await onFeedback(action, current)
      if (active) applyInfo(await window.undertow.flowInfo())
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const anchorAction = async (action: 'pin' | 'replace' | 'remove', id: string) => {
    if (anchorBusy) return
    setAnchorBusy(id)
    try {
      const info = await window.undertow.flowAnchor(action, id)
      applyInfo(info)
      onToast?.(
        action === 'pin' ? 'Трек закреплён' : action === 'replace' ? 'Трек заменён' : 'Трек убран'
      )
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
  const modeLabel = MODE_OPTIONS.find((option) => option.id === mode)?.label ?? 'Авто'
  // «дослушано» считаем от завершённых исходов: полный, частичный и скип
  const settled = stats ? stats.completed + stats.skipped + stats.partial : 0
  const completion = stats && settled > 0 ? Math.round((stats.completed / settled) * 100) : null
  const anchorTotal = anchors.length
  const errorBanner = infoError
    ? 'Не удалось загрузить поток'
    : startError

  return (
    <div className={`scroll flow-page${alive ? ' live' : ''}`}>
      <section className={`flow-hero fade-up${alive ? ' live' : ''}`}>
        {/* Фон шапки: приглушённые тополинии и мягкая «река» под контентом. */}
        <TopoField started={active} playing={alive} />
        <div className="flow-river" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        <div className="flow-hero-text">
          <span className="flow-kicker">музыка без конца</span>
          <h1 className="flow-title">Течение</h1>
          <p className="flow-lead">
            Возьмём любимые треки из вашей библиотеки и соберём вокруг них поток:
            знакомое, похожее и совсем новое. Дальше треки добавляются автоматически.
          </p>

          <div className="flow-actions flow-actions-main">
            {active ? (
              <>
                <button
                  className="play-btn flow-main-play"
                  onClick={onToggle}
                  disabled={loading}
                >
                  {playing ? <IconPause width={15} height={15} /> : <IconPlay width={15} height={15} />}
                  {playing ? 'Пауза' : 'Продолжить'}
                </button>
                <button
                  className="flow-secondary"
                  onClick={() => void start()}
                  disabled={loading}
                  title="Собрать новый поток с текущими настройками"
                >
                  <IconRefresh width={13} height={13} />
                  {loading ? 'Собираю…' : 'Пересобрать'}
                </button>
                {onSave ? (
                  <button
                    className="flow-secondary"
                    onClick={onSave}
                    disabled={saving}
                    title="Сохранить все треки этого потока в плейлист"
                  >
                    <IconPlus width={13} height={13} />
                    {saving ? 'Сохраняю…' : 'Сохранить'}
                  </button>
                ) : null}
              </>
            ) : (
              <button className="play-btn flow-main-play" onClick={() => void start()} disabled={loading}>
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
          <div className="flow-hero-quick">
            <span>
              новизна {prefs.novelty} · режим «{modeLabel}»
            </span>
            <button
              onClick={() => {
                setSetupOpen(true)
                window.setTimeout(
                  () =>
                    document.getElementById('flow-setup')?.scrollIntoView({
                      behavior: 'smooth',
                      block: 'center'
                    }),
                  40
                )
              }}
            >
              {active ? 'изменить настройки' : 'настроить поток'}
            </button>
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
        <div className="flow-error-banner" role="alert">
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
        <section className="flow-anchors fade-up" aria-label="Основа потока">
          <div className="flow-anchors-head">
            {anchors.length > 0 ? (
              <>
                <b>{anchorTotal} {plural(anchorTotal, 'трек', 'трека', 'треков')}</b>
                <span>с этих треков всё начинается</span>
              </>
            ) : (
              <b>Собираю треки…</b>
            )}
          </div>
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
                        {anchor.track.coverUrl ? (
                          <img src={anchor.track.coverUrl} alt="" loading="lazy" />
                        ) : (
                          <i>{anchor.track.artist.slice(0, 1).toUpperCase()}</i>
                        )}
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
        </section>
      ) : null}

      {active ? (
        current ? (
          <>
            <section className="flow-live-block fade-up">
              <div className="flow-now surface-hero surface-deep">
                {current.coverUrl ? (
                  <img className="flow-now-cover" src={current.coverUrl} alt="" />
                ) : (
                  <div className="flow-now-cover" />
                )}
                {/* aria-live: смена трека и причины объявляется скринридером */}
                <div className="flow-now-meta" aria-live="polite">
                  <span className="flow-now-label">сейчас играет</span>
                  <div className="flow-now-title">{current.title}</div>
                  <div className="flow-now-artist">
                    {current.artist}
                    {current.year ? <span className="track-year inline">{current.year}</span> : null}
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
                          <span className={`flow-tier flow-tier-${route.tier}`}>{TIER_LABEL[route.tier]}</span>
                        ) : null}
                        {route.hop === 1 || route.hop === 2 ? (
                          <span className="flow-route-hop">
                            {route.hop === 2 ? 'через соседа' : 'напрямую'}
                          </span>
                        ) : null}
                      </div>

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
                    Подстроить поток <span>запоминается между запусками</span>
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
                      onClick={() => void sendFeedback('less')}
                      title="Не ставить этот трек в этом потоке"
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
                      title="Больше не ставить этого артиста"
                    >
                      {busyAction === 'block' ? 'исключаю…' : 'убрать навсегда'}
                    </button>
                  </div>
                  <div className="flow-now-bottom">
                    <p className="flow-feedback-note">
                      «Пропустить» уберёт текущий трек, «Убрать» исключит артиста
                      из этого потока, «Навсегда» — из всех будущих.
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

              <div className="flow-next surface-hero surface-deep">
                <div className="flow-next-head">
                  <span>дальше</span>
                  <span className="flow-next-count">ещё {Math.max(0, queue.length - index - 1)}</span>
                </div>
                <div className="flow-timeline">
                  {upcoming.map((t, i) => (
                    <button
                      key={`${t.id}-${i}`}
                      className="flow-next-row flow-stop"
                      onClick={() => onPlayFlow(t, queue)}
                      onMouseEnter={() => onHover?.(t)}
                    >
                      <span className="flow-stop-dot" aria-hidden="true" />
                      <span className="flow-next-i">{i + 1}</span>
                      {t.coverUrl ? <img src={t.coverUrl} alt="" loading="lazy" /> : <span className="flow-next-img" />}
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
                  <div className="flow-next-empty">
                    {flowEnded === 'exhausted'
                      ? 'Поток закончился — запустите новый.'
                      : flowEnded === 'error'
                        ? 'Не получилось добавить треки. Проверьте интернет.'
                        : 'Подтягиваю ещё…'}
                  </div>
                ) : null}
              </div>
            </section>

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
                        {artist.coverUrl ? <img src={artist.coverUrl} alt="" loading="lazy" /> : artist.name.charAt(0)}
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
            <div className="flow-now surface-hero surface-deep">
              <div className="flow-skeleton flow-skeleton-cover" />
              <div className="flow-now-meta">
                <div className="flow-skeleton flow-skeleton-line short" />
                <div className="flow-skeleton flow-skeleton-line" />
                <div className="flow-skeleton flow-skeleton-line narrow" />
              </div>
            </div>
            <div className="flow-next surface-hero surface-deep">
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
        <section className="flow-idle fade-up">
          <div className="flow-idle-head">
            <div className="flow-idle-art">
              <IconWave width={26} height={26} />
            </div>
            <div>
              <b>Течение ещё не запущено</b>
              <p>
                Течение возьмёт ваши любимые треки и добавит вокруг них похожие
                и новые.
              </p>
              {flowEnded === 'exhausted' ? (
                <p className="flow-idle-note">
                  Прошлый поток закончился: похожие треки кончились. Можно запустить новое течение.
                </p>
              ) : flowEnded === 'error' ? (
                <p className="flow-idle-note">
                  Прошлый поток закончился, потому что не удалось получить похожие треки.
                </p>
              ) : null}
              {/* F0-12: устаревшее течение не предлагаем продолжать. */}
              {lastFlow?.available ? (
                lastFlow.stale ? (
                  <p className="flow-idle-note flow-idle-stale">
                    Прошлое течение устарело — начните новое.
                  </p>
                ) : (
                  <>
                    <button className="play-btn flow-resume" onClick={onResume} disabled={loading}>
                      <IconPlay width={14} height={14} />
                      Продолжить прошлое течение · {lastFlow.tracks}
                    </button>
                    {lastFlow.savedAt > 0 ? (
                      <span className="flow-resume-age">{savedAge(lastFlow.savedAt)}</span>
                    ) : null}
                  </>
                )
              ) : null}
            </div>
          </div>
          <div className="flow-idle-steps">
            <span><i>1</i> Возьмём 12 любимых треков из библиотеки</span>
            <span><i>2</i> Жанры можно оставить как есть</span>
            <span><i>3</i> Нажмите «Запустить течение» выше</span>
          </div>
        </section>
      )}

      <section
        id="flow-setup"
        className={`flow-setup surface-hero surface-deep fade-up${setupOpen ? ' open' : ' collapsed'}`}
      >
        <div className="flow-setup-head">
          <div className="flow-setup-titles">
            <h2>Настройки потока</h2>
            <p>Подстройте поток под себя — или оставьте как есть.</p>
            {/* Свёрнутая карточка оставляет на виду текущий пресет. */}
            {!setupOpen ? (
              <span className="flow-setup-summary">
                новизна {prefs.novelty} · режим «{modeLabel}»
              </span>
            ) : null}
          </div>
          <button
            className="flow-setup-toggle"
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
            <input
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
                className={`flow-mode-chip${mode === option.id ? ' on' : ''}`}
                aria-pressed={mode === option.id}
                title={option.hint}
                onClick={() => chooseMode(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          {active && modeHint ? (
            <p className="flow-modes-note" role="status">
              применится к следующему запуску
            </p>
          ) : null}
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
              className="flow-genres-toggle"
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
                  className="flow-genre-chip"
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

        <div className="flow-taste-reset">
          <div>
            <b>Вкусы потока</b>
            <span>Что поток запомнил: любимых артистов, запреты и пропуски. Сброс вернёт всё как было.</span>
          </div>
          <button
            className={confirmTaste ? 'confirm' : ''}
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
