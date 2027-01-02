import { fmtTime } from '../format'
import CoverImage from './CoverImage'
import { FlowMood, moodExplanation } from './FlowMood'
import { FlowCurrent } from './FlowCurrent'
import type { FlowTailStatus } from '../audio/flowRefill'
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

  Track
} from '../../../shared/types'
import {
  FLOW_CORRECTIONS,
  isCorrection,
  playerSettings as normalizeFlowSettings,
  requestedMood
} from '../../../shared/flowSettings'
import type { FlowSettings } from '../../../shared/flowSettings'

import { IconPause, IconPlay, IconNext, IconHeart, IconCourse, IconEq, IconWave, IconSpark, IconRiver, IconRefresh, IconX } from './Icons'


interface Props {
  actual?: Track | null
  history: React.ReactNode
  route?: FlowRoute | null
  pending?: boolean
  pausedAt?: number
  liked: boolean
  onNext: () => void
  onLike: () => void
  onCourse: (targetId?: string, vibe?: boolean) => Promise<void>
  onRetune: () => Promise<void>
  playing: boolean
  active: boolean
  loading: boolean
  flowEnded?: FlowTailStatus
  /**
   * `false` — запуск не удался и это уже показано пользователю выше.
   * `void` — старый синхронный контракт, ошибку показывает App.
   */
  onStart: (options?: FlowOptions) => void | Promise<void | boolean>
  /** F2-1: «Течение по жанру» — запуск с чипа в настройках. */
  onStartGenre: (genreId: string, genreName: string) => void
  onResume: () => void
  onToggle: () => void
  onArtistRadio: (name: string) => void
  onFeedback: (
    action: 'more' | 'less' | 'skipArtist' | 'undo',
    track: Track,
    opts?: { silent?: boolean; reason?: FlowSkipReason }
  ) => Promise<void>
  onToast?: (text: string, kind?: 'info' | 'error') => void
}

interface Prefs {
  novelty: number
}

const DEFAULT_PREFS: Prefs = {
  novelty: 40
}

const ROLE_LABEL: Record<FlowAnchor['role'], string> = {
  release: 'Свежие релизы',
  forgotten: 'Давно не звучало',
  core: 'Любимое',
  recent: 'актуальное',
  session: 'Реакции',
  adjacent: 'Поиск нового',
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

const RELEASES = {
  auto: ['Баланс', 'Примерно половина песен с известным годом — за последние три года. Доля меняется с вашими вкусами.'],
  fresh: ['Посвежее', 'Чаще звучат песни за последние три года.'],
  classic: ['Постарше', 'Чаще звучат песни, вышедшие больше семи лет назад.'],
  any: ['Любой год', 'Год выпуска не влияет на подбор.']
}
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

export default function FlowView({
  actual, onRetune,
  history, route, pending, pausedAt, liked, onNext, onLike, onCourse,
  playing,
  active,
  loading,
  flowEnded,
  onStart,
  onStartGenre,
  onResume,
  onToggle,
  onArtistRadio,
  onFeedback,
  onToast
}: Props) {
  const [prefs, setPrefs] = useState<Prefs>(() => loadPrefs())
  const [mode, setMode] = useState<FlowMode>(() => loadMode())
  /** Жанры в настройках: 14 чипов с переносом, но блок можно свернуть. */
  const [genresOpen, setGenresOpen] = useState(true)
  /** Какое действие сейчас в работе: блокируем остальные и меняем подпись кнопки. */
  const [busyAction, setBusyAction] = useState<'more' | 'less' | 'skipArtist' | 'block' | null>(null)
  const [openHistory,setOpenHistory] = useState(false)
  const [setupOpen, setSetupOpen] = useState(false)
  const setupButton = useRef<HTMLButtonElement>(null)
  const setup = useRef<HTMLElement>(null)
  const revealSetup = useRef(false)
  useEffect(() => {
    if (!setupOpen || !revealSetup.current) return
    revealSetup.current = false
    setup.current?.scrollIntoView({ block: 'start' })
    setup.current?.focus({ preventScroll: true })
  }, [setupOpen])
  const closeSetup = () => {
    setSetupOpen(false)
    setupButton.current?.focus({ preventScroll: true })
    setupButton.current?.closest('.flow-page')?.scrollTo({ top: 0 })
  }
  const [lastSkipped, setLastSkipped] = useState<Track | null>(null)
  const [stations, setStations] = useState<FlowStation[]>([])
  const [stationName, setStationName] = useState('')
  const [stationBusy, setStationBusy] = useState(false)
  const [anchors, setAnchors] = useState<FlowAnchor[]>([])
  const [details,setDetails] = useState<FlowInfo>()
  const latest = useRef<FlowInfo['update']>(undefined)
  const anchorGrid=useRef<HTMLDivElement>(null)
  const [firstRating,setFirstRating]=useState(0)
  const [overallRating,setOverallRating]=useState(0)
  const [directions, setDirections] = useState<FlowInfo['directions']>([])
  const [course, setCourse] = useState<FlowInfo['course']>()
  const [adjustment, setAdjustment] = useState<FlowInfo['adjustment']>()
  const reasons = useRef<HTMLDivElement>(null)
  const [turning, setTurning] = useState(false)
  const [anchorBusy, setAnchorBusy] = useState<string | null>(null)
  const [confirmTaste, setConfirmTaste] = useState(false)
  const [tasteBusy, setTasteBusy] = useState(false)
  const feedbackBusy = busyAction !== null || turning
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
  const tuningRef = useRef(tuning)
  const tuningTimer = useRef<number | null>(null)
  const tuneSeq = useRef(0)
  const confirmed = useRef({ tuning, mode, seq: 0 })
  const activeRef = useRef(active)
  activeRef.current = active

  const alive = active && playing

  const current = actual
  const paused = !active && !!current
  const currentId = current?.id
  useEffect(() => {
    reasons.current?.hidePopover()
    if (!active) setLastSkipped(null)
  }, [currentId, active])
  const [delayed,setDelayed] = useState(false)
  useEffect(() => {
    setDelayed(false)
    if (!loading && !pending) return
    const timer = setTimeout(() => setDelayed(true),1500)
    return () => clearTimeout(timer)
  },[loading,pending,currentId])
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
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* приватный режим — настройки не запомнятся */
    }
  }, [prefs])

  // Flow 2.0: тонкая настройка переживает перезапуск, значения валидируются.
  useEffect(() => {
    tuningRef.current = tuning
    if (!active) confirmed.current = { tuning, mode, seq: tuneSeq.current }
    try {
      localStorage.setItem(TUNING_KEY, JSON.stringify(tuning))
    } catch {
      /* приватный режим — настройки не запомнятся */
    }
  }, [active, mode, tuning])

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
    },
    []
  )
  const applyInfo = useCallback((info: FlowInfo | null | undefined) => {
    if (!info) return
    const next=info.update, prev=latest.current
    if(next && prev && (next.epoch<prev.epoch || (next.epoch===prev.epoch &&
      (next.sessionId!==prev.sessionId || next.revision<prev.revision)))) return
    if(next?.sessionId!==prev?.sessionId) {
      setFirstRating(0)
      setOverallRating(0)
      setLastSkipped(null)
    }
    latest.current=next
    setDetails(info)
    const locked=anchorGrid.current?.matches(':hover,:focus-within')
    setAnchors(old=>{
      const list=[...(info.anchors??[])]
      if(!locked || !old.length) return list.sort((a,b)=>(b.influence?.latest??0)-(a.influence?.latest??0))
      const byId=new Map(list.map(a=>[a.track.id,a]))
      const extra=list.filter(a=>!old.some(o=>o.track.id===a.track.id))
      return [...old.flatMap(a=>byId.get(a.track.id)??extra.shift()??[]),...extra]
    })
    setDirections(info.directions)
    setCourse(info.course)
    setAdjustment(info.adjustment)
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
      confirmed.current.mode = actual
      setMode((prev) => (prev === actual ? prev : actual))
    }
  }, [])
  useEffect(() => {
    if (!active) return
    let aliveFetch = true
    const refresh=()=>void window.undertow.flowInfo()
      .then(info=>{ if(aliveFetch) applyInfo(info) }).catch(()=>undefined)
    const stop=window.undertow.onFlowChanged?.(refresh)
    refresh()
    return () => {
      aliveFetch = false
      stop?.()
    }
  }, [active, currentId, applyInfo])
  const changeCourse = async (targetId?: string, vibe = false) => {
    if (!active || !current || feedbackBusy || loading || pending) return
    setTurning(true)
    try {
      await onCourse(targetId, vibe)
      if (activeRef.current) applyInfo(await window.undertow.flowInfo())
    } catch {
      onToast?.('Не удалось обновить направление', 'error')
    } finally {
      setTurning(false)
    }
  }
  const chooseMode = (next: FlowMode) => {
    if (next === mode) return
    // Выбор пользователя важнее ответа info: не даём опросу перетереть чип
    // даже после refresh, пока не начнётся новый поток.
    modeTouched.current = true
    setMode(next)
    if (next === 'calm' || next === 'energetic') {
      tuningRef.current = { ...tuningRef.current, mood: 'any' }
      setTuning(tuningRef.current)
    }
    if (active) sendTuning(tuningRef.current, false, true, next)
    const preset = MODE_OPTIONS.find((option) => option.id === next)
    if (preset) changeNovelty(preset.novelty)
  }
  const chooseGenre = (genre: { id: string; name: string }) => {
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

  const startStation = async (station: FlowStation) => {
    if (loading) return
    const options = station.options
    const started = await onStart({ ...options, sourceTitle: station.name })
    if (started === false) return
    // Keep controls and the preferences used on resume in sync with this station.
    modeTouched.current = false
    if (options.mode) setMode(options.mode)
    if (options.novelty != null) setPrefs({ novelty: options.novelty })
    if (options.tuning) {
      tuningRef.current = normalizeFlowSettings(options.tuning)
      setTuning(tuningRef.current)
    }
    confirmed.current = { tuning: tuningRef.current, mode: options.mode ?? mode, seq: tuneSeq.current }
  }

  const diagnostic=async (action:'on'|'off'|'clear'|'export')=>{
    try {
      const data=await window.undertow.flowDiagnostics(action)
      if(action==='export') {
        const a=document.createElement('a')
        a.href=URL.createObjectURL(new Blob([data],{type:'application/json'}))
        a.download='undertow-flow-summary.json'
        a.click()
        window.setTimeout(()=>URL.revokeObjectURL(a.href),1000)
      }
      if(action==='clear') onToast?.('Диагностика очищена')
    } catch { onToast?.('Не удалось обновить диагностику','error') }
  }
  const anchorAction = async (action: 'pin' | 'replace' | 'remove' | 'refresh', id: string) => {
    if (anchorBusy) return
    setAnchorBusy(id)
    try {
      const info = await window.undertow.flowAnchor(action, id)
      applyInfo(info)
      const current = info.anchors.find(a => a.track.id === id)
      if (action==='refresh') onToast?.(info.review?.message??'Нет новых источников')
      else if (action === 'pin') {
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
        .then(async (info) => {
          // ответ на более старый запрос не должен перетирать свежий слайдер
          if (seq !== noveltySeq.current) return
          noveltyPending.current = null
          applyInfo(info)
          await onRetune()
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
      const seq = ++tuneSeq.current
      const fire = () => {
        if (!activeRef.current) return
        tuningTimer.current = null
        setTuneBusy(true)
        void window.undertow
          .flowTune(next, reset, nextMode)
          .then(async () => {
            if (!activeRef.current || seq < confirmed.current.seq) return
            confirmed.current = { tuning: next, mode: nextMode ?? confirmed.current.mode, seq }
            if (seq !== tuneSeq.current) return
            await onRetune()
            if (seq !== tuneSeq.current) return
            if (reset) {
              setCourse(undefined)
              setAdjustment(undefined)
              onToast?.('Течение снова подбирает музыку по вашим вкусам')
            }
            const info = await window.undertow.flowInfo()
            if (seq === tuneSeq.current && activeRef.current) applyInfo(info)
          })
          .catch((e: unknown) => {
            if (seq === tuneSeq.current && activeRef.current) {
              // Only undo an unacknowledged choice. A failed refresh after
              // flowTune succeeded must keep the actual server preference.
              if (confirmed.current.seq !== seq) {
                tuningRef.current = confirmed.current.tuning
                setTuning(confirmed.current.tuning)
                setMode(confirmed.current.mode)
                modeTouched.current = false
                onToast?.('Не удалось сохранить настройки Течения', 'error')
              } else onToast?.(e instanceof Error ? e.message : String(e), 'error')
            }
          })
          .finally(() => {
            if (seq === tuneSeq.current) setTuneBusy(false)
          })
      }
      if (immediate) fire()
      else tuningTimer.current = window.setTimeout(fire, TUNING_DEBOUNCE_MS)
    },
    [onToast, onRetune, applyInfo]
  )

  const changeTuning = (patch: Partial<FlowSettings>) => {
    const next = normalizeFlowSettings({ ...tuningRef.current, ...patch })
    tuningRef.current = next
    setTuning(next)
    const clearPreset = patch.mood !== undefined && (mode === 'calm' || mode === 'energetic')
    if (clearPreset) {
      modeTouched.current = true
      setMode('auto')
    }
    if (active) sendTuning(next, false, !!(patch.mood || patch.freshness), clearPreset ? 'auto' : undefined)
  }

  /** Сброс направления (не вкусов): reset=true сообщает серверу о новой точке отсчёта. */
  const resetDirection = () => {
    if (tuneBusy) return
    if (active) return sendTuning(tuningRef.current, true, true)
    const next = normalizeFlowSettings()
    tuningRef.current = next
    setTuning(next)
    modeTouched.current = false
    setMode('auto')
    setPrefs({ ...DEFAULT_PREFS })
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


  const mood = requestedMood(tuning, mode)
  const holding = adjustment?.kind === 'vibe' || !!details?.adjustments?.some(x=>x.kind==='vibe')
  const adjustmentLabel = adjustment && (adjustment.kind === 'vibe'
    ? 'В этом настроении' : FLOW_CORRECTIONS[adjustment.kind]?.label)
  const status = details?.adjustments && details.adjustments.length>1 ? details.adjustments.map(x=>
    (x.kind==='vibe'?'Удержание':FLOW_CORRECTIONS[x.kind].label)+' · '+x.remaining).join(' / ') :
    adjustmentLabel ? adjustmentLabel + ' · осталось ' + adjustment?.remaining :
    course ? 'Курс · ' + course.label : ''
  const reason = route?.library ? 'Из вашей библиотеки' :
    route?.reason === 'Из новых релизов' || route?.reason === 'Часто слушаете в это время' ? route.reason :
    route?.reason === 'По недавним прослушиваниям' ? route.reason : route?.anchor ? 'Похоже на «'+route.anchor+'»'
    : route?.reason && ['Знакомый исполнитель','Давно не звучало','Похожее звучание','По вашей реакции'].includes(route.reason) ? route.reason : ''
  return (
    <div className={`scroll flow-page flow-three${active || current ? ' running' : ''}${alive ? ' live' : ''}`} data-mood={mood}>
      <section className="current-water" aria-busy={loading || pending || turning || flowEnded === 'waiting'}>
        {current ? <div className="water-sleeve">
          <FlowCurrent/>
          <CoverImage key={current.id} className="water-art" src={current.coverUrl} seed={current.id} loading="eager"/>
        </div> : <FlowCurrent/>}
        <div className="water-meta">
          <div className="water-heading">
            <header className="water-title">
              <h1>{current && <span className="water-meter" aria-hidden="true"><i/><i/><i/><i/><i/></span>}Течение</h1>
              {active && <span className="water-course" role="status" title={status}>{status}</span>}
            </header>
          </div>
          <div className="water-copy">
            {current ? <div aria-live="polite" aria-atomic="true">
              <h2 title={current.title}>{current.title}</h2>
              <div className="water-byline">
                <p title={current.artist}>{current.artist}</p>
                {current.year && /^(19|20)\d{2}$/.test(current.year) && <span>{current.year}</span>}
              </div>
            </div> : <p>Любимые треки и открытия под ваше настроение</p>}
            <div className="water-reason" role="status">{turning ? 'Обновляем подбор…' :
              flowEnded === 'waiting' ? 'Подбираем следующий трек…' :
              flowEnded === 'exhausted' ? 'Пока нет новых рекомендаций' : flowEnded === 'error' ? 'Не удалось загрузить музыку' :
              delayed ? 'Загружаем музыку…' : paused ? 'На паузе · ' + fmtTime(pausedAt ?? 0) :
                current && reason ? <><IconSpark aria-hidden="true"/>{reason}</> : ''}</div>
          </div>
          <div className="water-controls">
            <button className="flow-main-play ui-action ui-action--primary" disabled={loading}
              onClick={active ? onToggle : onResume} aria-label={paused ? 'Продолжить Течение с ' + fmtTime(pausedAt ?? 0) : active ? playing ? 'Пауза' : 'Воспроизвести' : undefined}>
              {alive ? <IconPause/> : <IconPlay/>}
              {!active && !current && (flowEnded ? 'Повторить' : 'Слушать')}
            </button>
            {(active || current) && <>
              <button className="ui-action" disabled={!active} aria-label="Пропустить" onClick={()=>{ if(current) setLastSkipped(current); onNext() }}><IconNext/></button>
              <button className="ui-action" aria-label="Мне нравится" aria-pressed={liked} onClick={onLike}><IconHeart filled={liked}/></button>
              {active && <button className="flow-course-turn ui-action" disabled={feedbackBusy || pending || loading || !current}
                title={playing ? 'Включить другую музыку по вашим вкусам без дизлайка' : 'Изменить подбор следующих треков, сохранив паузу'}
                onClick={() => void changeCourse()}>
                <IconCourse aria-hidden="true"/>Сменить курс
              </button>}
            </>}
            <button className="flow-setup-toggle ui-action ui-action--secondary" aria-expanded={setupOpen} ref={setupButton}
              aria-label={setupOpen ? 'Свернуть настройки' : 'Настроить'} title={setupOpen ? 'Свернуть настройки' : 'Настроить'}
              onClick={()=>{
                if (setupOpen) return closeSetup()
                revealSetup.current = true
                setSetupOpen(true)
              }}><IconEq aria-hidden="true"/><span>{setupOpen ? 'Свернуть' : 'Настроить'}</span></button>
          </div>
          {(active || current) && <div className="water-feedback" hidden={!active}>
            {flowEnded && flowEnded !== 'waiting' && <button onClick={onResume}>Повторить</button>}
            <button disabled={feedbackBusy || pending || loading} aria-pressed={holding}
              title={holding ? 'Отпустить настроение' : 'Сохранить звучание на шесть песен, меняя исполнителей'}
              onClick={()=>void changeCourse(undefined, true)}>
              <IconWave aria-hidden="true"/>{holding ? 'Отпустить' : 'Вот такое хочу'}
            </button>
            <button className="water-skip" popoverTarget="flow-reasons" disabled={feedbackBusy || pending || loading}
              title="Пропустить и уточнить причину">Не подходит</button>
            <div className="water-reasons" popover="auto" ref={reasons} id="flow-reasons" role="group" aria-label="Причина пропуска">
              <b>Пропустить трек</b>
              {Object.entries(FLOW_CORRECTIONS).map(([key, { reason }]) => (
                <button key={key} disabled={feedbackBusy} onClick={() => {
                  reasons.current?.hidePopover()
                  if (isCorrection(key)) void sendFeedback('less', key)
                }}>{reason}</button>
              ))}
              <small>Повлияет только на ближайшие песни</small>
            </div>
            {lastSkipped && <button className="water-undo" disabled={feedbackBusy} onClick={()=>void sendFeedback('undo')}
              aria-label="Отменить пропуск" title="Отменить пропуск"><IconRefresh aria-hidden="true"/><span>Отменить пропуск</span></button>}
          </div>}
        </div>
      </section>
      <section className="water-preferences">
        <div className="water-preferences-head">
          <h2>Настроение</h2>
          <label className="water-dates" title={RELEASES[tuning.freshness][1]}>
            Год выпуска
            <select aria-label="Год выпуска" value={tuning.freshness}
              onChange={e => changeTuning({freshness: e.target.value as FlowSettings['freshness']})}>
              {Object.entries(RELEASES).map(([key, [title]]) => <option key={key} value={key}>{title}</option>)}
            </select>
          </label>
        </div>
        <FlowMood value={mood} active={active} busy={tuneBusy} upcoming={details?.upcomingMood}
          onPick={next => { if (next !== mood) changeTuning({mood:next}) }}/>
      </section>
      {setupOpen && <>
      <section
        id="flow-setup" ref={setup} tabIndex={-1} aria-label="Настройки потока"
        className={`flow-setup ui-surface ui-surface--panel fade-up${setupOpen ? ' open' : ' collapsed'}`}
      >
        <div className="flow-setup-head">
          <div className="flow-setup-titles">
            <h2>Настройки потока</h2>
            <p>{active || paused ? 'Настройки повлияют на следующие песни.' : 'Настройки сохранятся для следующего запуска.'}</p>
          </div>
          <button className="ui-action ui-action--icon" onClick={closeSetup} aria-label="Закрыть настройки потока"><IconX/></button>
        </div>

        {active && !!directions?.length && <div className="flow-directions">
          <div className="flow-tuning-head">
            <b>Ваши направления</b>
            <span aria-live="polite">{turning ? 'Меняем курс…' : 'Выберите направление на несколько треков'}</span>
          </div>
          <div className="flow-direction-options" role="group" aria-label="Направление Течения">
            {directions.map(option => (
              <button key={option.id} className="ui-chip" type="button" title={option.label}
                aria-pressed={course?.label === option.label} disabled={pending || loading || feedbackBusy}
                onClick={() => void changeCourse(option.id)}>{option.label}</button>
            ))}
          </div>
        </div>}

        <div className="flow-eras">
          <label htmlFor="flow-freshness-select">Год выпуска</label>
          <select className="ui-field ui-field--select" id="flow-freshness-select" value={tuning.freshness}
            onChange={e => changeTuning({freshness: e.target.value as FlowSettings['freshness']})}>
            {Object.entries(RELEASES).map(([key, [title]]) => <option key={key} value={key}>{title}</option>)}
          </select>
          <small>{RELEASES[tuning.freshness][1]}</small>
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
            <span>незнакомое</span>
          </div>
        </div>

        {/* Flow 2.0: тонкая настройка — только в раскрытых настройках. */}
        {setupOpen ? (
          <div className="flow-tuning" aria-label="Тонкая настройка потока">
            <div className="flow-tuning-head">
              <b>Тонкая настройка</b>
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
                <small>Чем выше, тем чаще меняется стиль</small>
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
                <small>Чем выше, тем больше малоизвестных треков</small>
              </label>
            </div>
            <div className="flow-tuning-grid">
              <label className="flow-tuning-field" htmlFor="flow-mood-select">
                <span>Настроение</span>
                <select className="ui-field ui-field--select"
                  id="flow-mood-select"
                  value={mood}
                  onChange={(e) =>
                    changeTuning({ mood: e.target.value as FlowSettings['mood'] })
                  }
                >
                  <option value="any">любое</option>
                  <option value="calm">спокойное</option>
                  <option value="energetic">бодрое</option>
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
                <span>Время суток и день недели</span>
              </label>
              <label className="flow-tuning-toggle">
                <input
                  type="checkbox"
                  checked={tuning.recent}
                  onChange={(e) => changeTuning({ recent: e.target.checked })}
                />
                <span>Недавние прослушивания и лайки</span>
              </label>
            </div>
            <div className="flow-tuning-foot">
              <span>
                {active ? 'Вернуться к обычному подбору без смены трека' : 'Вернуть исходные значения'}
              </span>
              <button
                type="button"
                className="flow-tuning-reset ui-action ui-action--secondary ui-action--compact"
                disabled={active && tuneBusy}
                onClick={resetDirection}
                title="Вернуть подбор по моим вкусам"
              >
                {tuneBusy ? 'Сбрасываю…' : active ? 'По моим вкусам' : 'Сбросить настройки'}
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
                    onClick={() => void startStation(station)}
                    title={`Запустить станцию «${station.name}»`}
                  >
                    <IconPlay width={12} height={12} />
                    {station.name}
                    <span>
                      новизна {station.options.novelty ?? 40}
                      {station.options.mode ? ` · ${MODE_OPTIONS.find(o => o.id === station.options.mode)?.label}` : ''}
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

      </>}
      {active && <details className="water-details">
        <summary><IconSpark aria-hidden="true"/>Почему этот трек?</summary>
        <p className="flow-explanation">{route?.explanation || reason || (route?.seed ? 'Источник — '+route.seed : 'Нет сведений об источнике')}</p>
        {route?.moodMatch && moodExplanation(route.moodMatch)}
        {current && <button className="ui-action ui-action--secondary" disabled={feedbackBusy} onClick={()=>void sendFeedback('more')}>Больше похожего</button>}
        {current && <button className="ui-action ui-action--secondary" onClick={()=>void blockForever()} disabled={feedbackBusy}>Не предлагать артиста · {current.artist}</button>}
      </details>}
      {active && <details className="water-details flow-influence">
        <summary><IconWave aria-hidden="true"/>Что влияет на Течение</summary>
        <div className="flow-influence-head">
          <span>За последние 20 автоматических запусков · всего {details?.automatic??0}</span>
          <button className="ui-action ui-action--secondary ui-action--compact" disabled={!!anchorBusy}
            onClick={()=>void anchorAction('refresh','all')}>Обновить незакреплённые</button>
        </div>
            <div className="flow-anchors-row" ref={anchorGrid}>
              {anchors.slice(0, 12).map((anchor,slot) => {
                const impact=anchor.influence
                const count=impact?.recent??0
                const caption=count?'Запусков — '+count : impact?.starts?'Звучал раньше':'Пока не звучал'
                const last=impact?.lastAt && new Date(impact.lastAt).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})
                const pinTitle = anchor.pinned ? 'Открепить трек' : 'Учитывать при подборе'
                return (
                  <div
                    className={`flow-anchor${anchor.pinned ? ' pinned' : ''}`}
                    key={slot} data-anchor={anchor.track.id}
                  >
                    <button
                      className="flow-anchor-main"
                      onClick={() => onArtistRadio(anchor.track.artist)}
                      aria-label={`Радио ${anchor.track.artist}. ${anchor.track.title}. ${ROLE_LABEL[anchor.role]}. ${caption}`}
                    >
                      <span className="flow-anchor-cover">
                        <CoverImage src={anchor.track.coverUrl} seed={anchor.track.id || anchor.track.title} />
                      </span>
                      <span className="flow-anchor-text">
                        <b>{anchor.track.title}</b>
                        <i>{anchor.track.artist}</i>
                      </span>
                      <span className={`flow-anchor-role role-${anchor.role}`}>
                        {ROLE_LABEL[anchor.role]}
                      </span>
                    </button>
                    <div className="flow-anchor-actions">
                      <details className="flow-count">
                        <summary>{caption}</summary>
                        <span>За сессию · запусков {impact?.starts??0}, дослушано {impact?.completed??0},
                          быстрых пропусков {impact?.early??0}, лайков {impact?.likes??0}, возвратов {impact?.returns??0}
                          {last?' · последний в '+last:''}</span>
                      </details>
                      <button
                        className={anchor.pinned ? 'on' : ''}
                        aria-disabled={anchorBusy === anchor.track.id}
                        onClick={() => void anchorAction('pin', anchor.track.id)}
                        aria-label={pinTitle}
                        aria-pressed={Boolean(anchor.pinned)}
                        title={pinTitle}
                      >
                        {anchor.pinned ? '●' : '○'}
                      </button>
                      <button
                        aria-disabled={anchorBusy === anchor.track.id}
                        onClick={() => void anchorAction('replace', anchor.track.id)}
                        aria-label="Заменить трек"
                        title="Заменить трек"
                      >
                        ↻
                      </button>
                      <button
                        aria-disabled={anchorBusy === anchor.track.id}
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

      </details>}
      {active && <details className="water-details flow-lab">
        <summary>Диагностика подбора</summary>
        <p>Локально хранятся оценки последних 200 решений. Экспорт содержит только сводные числа и настройки.</p>
        <button className="ui-action ui-action--secondary ui-action--compact" aria-pressed={!!details?.tracing}
          onClick={()=>void diagnostic(details?.tracing?'off':'on')}>{details?.tracing?'Выключить запись':'Записывать решения'}</button>
        <button className="ui-action ui-action--secondary ui-action--compact" onClick={()=>void diagnostic('export')}>Экспорт сводки</button>
        <button className="ui-action ui-action--secondary ui-action--compact" onClick={()=>void diagnostic('clear')}>Очистить диагностику</button>
        {details?.pilot?.pairs!=null && <p>Сопоставимых пар {details.pilot.pairs} из 10. Для каждой сессии нужны 10–15 автоматических песен.
          Сохраняйте одинаковые настройки в обеих сессиях пары.</p>}
        {details?.pilot?.active && (details.pilot.recorded || details.pilot.rated ?
          <p>Оценка сохранена{details.pilot.rated ? ' · вариант '+details.pilot.rated : ''}</p> :
          <fieldset>
            <legend>Насколько подошла музыка?</legend>
            {['Первые пять песен','Вся сессия'].map((label,i)=><label key={label}>{label}
              <select value={i?overallRating:firstRating} onChange={e=>(i?setOverallRating:setFirstRating)(Number(e.target.value))}>
                <option value="0">Без оценки</option>
                {[1,2,3,4,5].map(n=><option key={n}>{n}</option>)}
              </select>
            </label>)}
            {details.pilot.pairs!=null && <p>{(details.automatic??0)>15 ?
              'В сессии больше 15 песен. Начните новую сессию.' : 'Автоматических песен в сессии — '+(details.automatic??0)}</p>}
            <button className="ui-action ui-action--secondary" disabled={!firstRating||!overallRating||!details.automatic||
              (details.pilot.pairs!=null && (details.automatic<10 || details.automatic>15))}
              onClick={()=>void window.undertow.flowRate(firstRating,overallRating).then(applyInfo)}>Оценить</button>
          </fieldset>)}
        {details?.pilot && <button className="ui-action ui-action--secondary ui-action--compact" disabled={loading}
          onClick={()=>void onStart({mode,novelty:prefs.novelty,tuning:tuningRef.current})}>
          {details.pilot.active && !details.pilot.recorded && !details.pilot.rated?'Завершить без оценки и начать новую сессию':'Начать следующую сессию'}
        </button>}
      </details>}
      <details className="water-details" onToggle={e=>setOpenHistory(e.currentTarget.open)}>
        <summary><IconRiver aria-hidden="true"/>История и открытия</summary>
        {openHistory && history}
      </details>
    </div>
  )
}
