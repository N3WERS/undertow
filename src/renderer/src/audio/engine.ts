/**
 * Аудио-движок Undertow.
 *
 * Задачи:
 *  1. gapless / кроссфейд — два <audio> элемента в одном графе Web Audio,
 *     следующий трек прогревается заранее, переключение идёт по кривой без паузы;
 *  2. нормализация громкости — измеряем RMS через AnalyserNode и медленно
 *     подтягиваем общий гейн к целевому уровню, ограничитель ловит пики;
 *  3. всё это возможно только потому, что звук идёт через локальный прокси
 *     с CORS (main/audioProxy.ts), иначе MediaElementSource даёт тишину.
 */
import type { FlowRevisionAction, ResolvedStream, Track } from '../../../shared/types'
import { createFlowRefill, type FlowTailStatus } from './flowRefill'
import { cachedBeatGrid, ensureBeatGrid } from '../lib/beat'
import {
  DJ_PRESETS,
  beatBoundary,
  djCrossfadeSec,
  normalizeDjIntensity,
  rateRamp,
  syncRate,
  type DjIntensity
} from '../lib/dj'
import {
  clampSoundProfile,
  describeMime,
  spatialGains,
  soundPreampDb,
  type SoundProfile
} from './sound'
import {
  crossfadeCurves,
  dbToGain,
  gainToDb,
  LIMITER_ATTACK_SEC,
  LIMITER_INPUT_TRIM_DB,
  LIMITER_KNEE_DB,
  LIMITER_MAKEUP_DB,
  LIMITER_RATIO,
  LIMITER_RELEASE_SEC,
  LIMITER_THRESHOLD_DB,
  nextNormalizationDb,
  perceptualVolume,
  softClipCurve
} from './dsp'
import {
  asSlot,
  commitAction,
  otherSlot,
  retryShouldApply,
  shouldPauseLoser,
  steadyGainTargets,
  trimQueueOverflow,
  watchdogShouldFire,
  type Slot
} from './switch'
import { combineSound, type FlowSound, FlowSoundMeter } from '../../../shared/flowSound'
import { ListeningClock } from '../../../shared/listening'
import type HlsType from 'hls.js'

/** off — не повторять; all — очередь по кругу; one — текущий трек */
export type RepeatMode = 'off' | 'all' | 'one'

/**
 * Потолок очереди: радио дозаправляется бесконечно, и без него список
 * превращался в тысячи DOM-строк и рос в памяти до перезапуска.
 */
export const MAX_QUEUE = 500

export interface Snapshot {
  playing: boolean
  time: number
  duration: number
  rms: number
  gainDb: number
  trackId: string | null
  /**
   * идёт подгрузка (stalled/waiting между сегментами потока).
   * Необязательное поле: UI, который ещё его не читает, не ломается.
   */
  buffering?: boolean
}

export interface EngineHandlers {
  onSnapshot(s: Snapshot): void
  onTrackChange(track: Track | null, autoplay?: boolean): void
  onSongUnavailable?(track: Track): void
  onStarted?(track: Track, manual: boolean, added: boolean): void
  onFinished?(seconds: number, skipped?: boolean): void
  onFailure?(track:Track):void
  onFlowStatus?(status: FlowTailStatus): void
  /** очередь изменилась: состав, порядок или текущая позиция */
  onQueue(queue: Track[], index: number, shuffled: boolean): void
  onRepeat(mode: RepeatMode): void
  onError(message: string, retry?: () => void): void
  onQuality(label: string | null): void
  onAudioInfo?(info: import('../../../shared/types').AudioInfo): void
  /**
   * Играет копия с YouTube. kind='fallback' — Яндекс был недоступен,
   * kind='variant' — вариант выбран вручную. null — играет оригинал.
   */
  onCopy(
    /** строка-подпись под треком («оригинал: …» или «копия: …») */
    sub: string | null,
    kind: 'fallback' | 'variant',
    approximate: boolean,
    /** что играет прямо сейчас — название копии */
    main: string | null
  ): void
  /** откуда реально играет трек — для значка в плеере */
  onSource(source: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null, fallback: boolean): void
  /**
   * DJ-режим (идея 12): состояние последнего стыка. null — режим выключен.
   * Поле необязательное: UI, который ещё не читает DJ-статус, не ломается.
   */
  onDj?(
    info: {
      /** synced — темп и фаза подогнаны; fallback — стык прошёл обычным кроссфейдом */
      state: 'synced' | 'fallback'
      currentBpm?: number
      incomingBpm?: number
      /** фактический playbackRate входящего (1 ± maxRateDelta) */
      rate?: number
    } | null
  ): void
}

export interface EngineOptions {
  crossfadeSec: number
  normalization: boolean
  volume: number
  /** DJ-режим: подгонка темпа и фазы на стыках (идея 12) */
  dj: boolean
  djIntensity: DjIntensity
}

/**
 * play() отменяется pause() при быстром переключении или повторном клике.
 * Это штатная гонка HTMLMediaElement, а не ошибка загрузки — не показываем её.
 */
const withTimeout = <T>(p: Promise<T>, ms: number, message: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })

/* ------------------------------ DJ-режим --------------------------------- */

/** Web Audio не любит экстремальные playbackRate, да и слух тоже. */
const DJ_MIN_RATE = 0.5
const DJ_MAX_RATE = 2
/** Насколько близко к доле должен быть старт входящего, чтобы подождать её. */
const DJ_BEAT_SNAP_SEC = 0.6
/** За первые 35 % стыка бас текущего уходит вниз. */
const DJ_BASS_OUT_PORTION = 0.35
/** Последние 45 % стыка бас входящего возвращается. */
const DJ_BASS_IN_PORTION = 0.45
/** Шаг возврата playbackRate к 1.0, мс. */
const DJ_RATE_STEP_MS = 250
/** Срез баса: 180 Гц low-shelf, по умолчанию 0 дБ (обычный режим). */
const DJ_BASS_FREQ = 180
const DJ_BASS_Q = 0.8

const playInterrupted = (e: unknown): boolean => {
  const err = e as { name?: string; message?: string } | null
  return (
    err?.name === 'AbortError' ||
    err?.name === 'NotSupportedError' ||
    /interrupted by a call to pause|play\(\) request was interrupted|no supported source/i.test(
      err?.message ?? ''
    )
  )
}

export class AudioEngine {
  private ctx: AudioContext | null = null
  private els: HTMLAudioElement[] = []
  private gains: GainNode[] = []
  /** low-shelf на каждый слот: бас-своп DJ-стыка, в обычном режиме gain = 0 */
  private slotBass: BiquadFilterNode[] = []
  private hls: (HlsType | null)[] = [null, null]
  /** отменяет устаревшую асинхронную загрузку hls.js */
  private hlsTicket = [0, 0]
  private master: GainNode | null = null
  /**
   * Нормирующий гейн: сумма слотов → normGain → master(громкость) → EQ →
   * лимитер → destination. Анализатор нормализации слушает именно normGain
   * (до мастер-гейна), поэтому измеряет честный входной RMS и не образует
   * замкнутую петлю «усилили → измерили усиленное → усилили ещё».
   */
  private normGain: GainNode | null = null
  /** измерительный вход нормализации: до master, EQ и лимитера */
  private normAnalyser: AnalyserNode | null = null
  /** Идея 1: спектр для визуализатора — снимаем уже после EQ и лимитера */
  private sections: FlowSound[] = []
  private sectionIndex = 0
  private meter = new FlowSoundMeter()
  private soundAnalyser: AnalyserNode | null = null
  private soundBins = new Uint8Array(1024)
  private sampleTimer: number | null = null
  private soundTrack = ''
  private fixedSlots = new Set<string>()
  private revision = 0
  private pendingCourse?: number
  private tuneGeneration = 0
  private resumeTune?: () => void
  private spectrumAnalyser: AnalyserNode | null = null
  private limiter: DynamicsCompressorNode | null = null
  /** вход лимитера: −6 дБ, чтобы нормализация не загоняла пики за 0 dBFS */
  private limiterTrim: GainNode | null = null
  /** компенсация −6 дБ после лимитера: итоговая громкость не меняется */
  private limiterMakeup: GainNode | null = null
  /** подключена ли измерительная ветка нормализации к мастеру */
  private normAnalyserOn = false
  /** master → профиль звука (soundPreamp) собрана */
  private graphBuilt = false
  private sound: SoundProfile = clampSoundProfile(null, 'headphones')
  private soundPreamp: GainNode | null = null
  private soundBands: BiquadFilterNode[] = []
  private soundBass: BiquadFilterNode | null = null
  private spatialNodes: GainNode[] = []
  private outputDeviceId = ''
  private appliedOutputDeviceId = ''
  private outputDeviceError: string | null = null
  private outputDeviceToken = 0
  private outputChange = Promise.resolve()
  private sinkSupported = false
  private buf: Float32Array = new Float32Array(2048)

  private queue: Track[] = []
  private index = -1
  private active: Slot = 0
  private playing = false
  private inTransition = false
  private get switching() { return this.inTransition }
  private set switching(value: boolean) {
    this.inTransition = value
    // Continue in a microtask, once commitSwitch (or pause) has finished.
    if (!value) this.resumeTune?.()
  }
  /**
   * Номер текущего переключения. Любой отложенный commitSwitch сверяет его
   * с актуальным: если между постановкой таймера и его срабатыванием случился
   * ручной переход или ещё одно переключение, таймер обязан промолчать.
   * Без этого быстрые «пролистывания в конец» давали рассинхрон: в панели
   * следующий трек, в динамиках — предыдущий.
   */
  private switchToken = 0
  /**
   * Следующий resolve в startActive обязан быть свежим: так помечается
   * переход, который не состоялся из-за оборванного входящего потока.
   * Иначе можно снова получить ту же протухшую ссылку из кэша main.
   */
  private forceFresh = false
  /** троттлинг страховки «движок считает, что играет, а элемент стоит» */
  private lastPlayCheck = 0
  private destroyed = false
  private loadedId: (string | null)[] = [null, null]
  /** что именно загружено в каждый слот: mime/битрейт/признак подмены */
  private loadedInfo: (ResolvedStream | null)[] = [null, null]
  /** на текущем треке уже была одна попытка перезапросить поток */
  private activeAttempts = 0
  /** пока идёт перезапрос URL, старые ошибки элемента игнорируем */
  private retrying = false
  /** сторож загрузки: не даёт переходу зависнуть на «вечном» buffering */
  private loadTimer: ReturnType<typeof setTimeout> | null = null
  /** сторож зависания уже играющего потока (waiting/stalled в середине трека) */
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private stallToken = 0
  /** отложенный pause() проигравшего слота в hardSwitch; снимается по токену */
  private fadePauseTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Номер паузы/остановки: каждый pause() и смена трека снимают таймеры,
   * поставленные предыдущим воспроизведением (сторож загрузки, отложенный
   * pause проигравшего слота; commitSwitch отсекается switchToken'ом).
   */
  private loadToken = 0
  /** hls.js: текущий токен и нормализованное состояние fatal-ошибки по слотам */
  private hlsFailed: (string | null)[] = [null, null]
  /** элемент активного слота сейчас в состоянии подгрузки */
  private buffering = false
  private preloadToken = 0
  private activeRequest = 0
  private pendingSeek: { id: string; seconds: number } | null = null
  private exactTrack: Track | undefined
  private manualTarget: string | undefined
  private started = false
  private listening = new ListeningClock()
  /** хвост очереди в исходном порядке — чтобы выключить перемешивание */
  private shuffleTail: Track[] | null = null
  /** позиция, с которой нужно начать после восстановления очереди */
  private shuffled = false
  private repeat: RepeatMode = 'off'

  private opts: EngineOptions = {
    crossfadeSec: 0,
    normalization: true,
    volume: 0.85,
    dj: false,
    djIntensity: 'medium'
  }
  private normDb = 0
  private rms = 0
  private raf = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastEmit = 0
  private lastNormalize = 0
  private lastQuality: string | null = null
  /**
   * Сколько треков подряд не заиграло. При repeat='all' битый источник давал
   * бесконечный цикл error → next → 0 с тостом на каждый трек; после трёх
   * подряд неудач честно останавливаемся и показываем один общий тост.
   */
  private consecutiveFailures = 0

  constructor(private handlers: EngineHandlers) {
    this.loop = this.loop.bind(this)
    this.onVisibility = this.onVisibility.bind(this)
    document.addEventListener('visibilitychange', this.onVisibility)
  }

  /* ------------------------------- граф ---------------------------------- */

  private ensureGraph(): AudioContext {
    if (this.ctx) return this.ctx
    const ctx = new AudioContext({ latencyHint: 'playback' })
    this.ctx = ctx
    // H2: контекст мог уснуть (смена аудиоустройства, Bluetooth, выход из сна).
    // Элемент при этом «играет», но звука нет — дотягиваем контекст сами.
    ctx.addEventListener('statechange', () => {
      if (!this.destroyed) this.emitAudioInfo()
      if (this.playing && !this.destroyed && ctx.state !== 'running') void ctx.resume()
    })

    // Сумма слотов → normGain (нормализация) → master (громкость ползунка).
    // Разделение принципиально: анализатор нормализации меряет сигнал до
    // мастер-гейна, поэтому громкость и нормализация не компенсируют друг
    // друга (раньше анализатор висел на master с уже вписанным normDb).
    const normGain = ctx.createGain()
    normGain.gain.value = dbToGain(this.normDb)
    // линейный ползунок громкости 0…1; перцептивная кривая применяется ниже
    const master = ctx.createGain()
    master.gain.value = perceptualVolume(this.opts.volume)
    normGain.connect(master)

    // Лимитер страхует от клиппинга, когда нормализация поднимает тихий трек.
    // Но сама нормализация даёт до +12 дБ — если подать это прямо на
    // threshold −6, «антиклип» начинает клиппить сам. Поэтому стандартная
    // связка: −6 дБ на входе → компрессор уже с запасом → +6 дБ обратно,
    // итоговая громкость прежняя, а пики не упираются в 0 dBFS.
    const trim = ctx.createGain()
    trim.gain.value = dbToGain(LIMITER_INPUT_TRIM_DB)
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = LIMITER_THRESHOLD_DB
    comp.knee.value = LIMITER_KNEE_DB
    comp.ratio.value = LIMITER_RATIO
    comp.attack.value = LIMITER_ATTACK_SEC
    comp.release.value = LIMITER_RELEASE_SEC
    const makeup = ctx.createGain()
    makeup.gain.value = dbToGain(LIMITER_MAKEUP_DB)
    // Мягкий клип после makeup (A-14): DynamicsCompressor — не true-лимитер,
    // attack 3 мс пропускает транзиенты, и makeup возвращает пики к 0 dBFS.
    // WaveShaper с tanh-кривой плавно поджимает только пики, малый сигнал
    // проходит почти линейно; oversample борется с алиасами от нелинейности.
    const softClip = ctx.createWaveShaper()
    softClip.curve = new Float32Array(softClipCurve())
    softClip.oversample = '4x'

    // Нормализация слушает вход ДО мастер-гейна и ДО эквалайзера: иначе подъём
    // баса и ползунок громкости компенсировались бы сами собой. Ветка
    // измерения уходит в нулевой гейн, чтобы граф гарантированно проталкивал
    // через неё сэмплы, но не дублировал звук. Ветку подключает только
    // applyRouting(): при выключенной нормализации её нет в графе.
    const normAnalyser = ctx.createAnalyser()
    normAnalyser.fftSize = 2048
    normAnalyser.smoothingTimeConstant = 0.55
    const silent = ctx.createGain()
    silent.gain.value = 0
    normAnalyser.connect(silent)
    silent.connect(ctx.destination)

    // Профиль «Идеальный звук» (единственная частотная обработка): preamp →
    // 5 параметрических полос → мягкий бас → пространственная матрица → лимитер.
    // Нейтральные нули дают прозрачную цепочку, а при spatial=0 матрица
    // сохраняет и моно, и стерео.
    const soundPreamp = ctx.createGain()
    soundPreamp.gain.value = 1
    let soundTail: AudioNode = soundPreamp
    const soundBands = Array.from({ length: 5 }, (_, i) => {
      const filter = ctx.createBiquadFilter()
      filter.type = 'peaking'
      filter.frequency.value = [60, 250, 1000, 4000, 12000][i] ?? 1000
      filter.Q.value = 1.1
      filter.gain.value = 0
      soundTail.connect(filter)
      soundTail = filter
      return filter
    })
    const soundBass = ctx.createBiquadFilter()
    soundBass.type = 'lowshelf'
    soundBass.frequency.value = 100
    soundBass.gain.value = 0
    soundTail.connect(soundBass)
    const dualMono = ctx.createGain()
    dualMono.channelCount = 2
    dualMono.channelCountMode = 'explicit'
    dualMono.channelInterpretation = 'speakers'
    const splitter = ctx.createChannelSplitter(2)
    const merger = ctx.createChannelMerger(2)
    const spatialNodes = [0, 1, 2, 3].map(() => ctx.createGain())
    const [sLL, sLR, sRL, sRR] = spatialNodes
    sLL.gain.value = 1
    sLR.gain.value = 0
    sRL.gain.value = 0
    sRR.gain.value = 1
    soundBass.connect(dualMono)
    dualMono.connect(splitter)
    splitter.connect(sLL, 0)
    splitter.connect(sLR, 1)
    splitter.connect(sRL, 0)
    splitter.connect(sRR, 1)
    sLL.connect(merger, 0, 0)
    sLR.connect(merger, 0, 0)
    sRL.connect(merger, 0, 1)
    sRR.connect(merger, 0, 1)
    merger.connect(trim)
    trim.connect(comp)
    comp.connect(makeup)
    makeup.connect(softClip)
    softClip.connect(ctx.destination)

    this.master = master
    this.normGain = normGain
    this.normAnalyser = normAnalyser
    this.soundPreamp = soundPreamp
    this.soundBands = soundBands
    this.soundBass = soundBass
    this.spatialNodes = spatialNodes
    this.limiter = comp
    this.limiterTrim = trim
    this.limiterMakeup = makeup
    // Идея 1: анализатор спектра для визуализатора. Висит на финальном узле
    // (после EQ и лимитера), но никуда не выводит звук — только чтение.
    const spectrumAnalyser = ctx.createAnalyser()
    spectrumAnalyser.fftSize = 512
    spectrumAnalyser.smoothingTimeConstant = 0.72
    softClip.connect(spectrumAnalyser)
    this.spectrumAnalyser = spectrumAnalyser
    this.soundAnalyser = ctx.createAnalyser()
    this.soundAnalyser.fftSize = 2048
    this.soundAnalyser.smoothingTimeConstant = 0.1
    normGain.connect(this.soundAnalyser)
    this.buf = new Float32Array(normAnalyser.fftSize)
    this.applySound()
    this.applyRouting()
    void this.applyOutputDevice()

    for (let i = 0; i < 2; i++) {
      const el = new Audio()
      el.crossOrigin = 'anonymous'
      el.preload = 'auto'
      el.volume = 1

      const src = ctx.createMediaElementSource(el)
      const g = ctx.createGain()
      g.gain.value = i === 0 ? 1 : 0
      // DJ-режим (идея 12): low-shelf в разрыве элемент → гейн слота.
      // При gain 0 дБ фильтр прозрачен, поэтому обычные переходы не меняются;
      // бас-своп DJ-стыка двигает именно этот фильтр.
      const lowShelf = ctx.createBiquadFilter()
      lowShelf.type = 'lowshelf'
      lowShelf.frequency.value = DJ_BASS_FREQ
      lowShelf.gain.value = 0
      lowShelf.Q.value = DJ_BASS_Q
      src.connect(lowShelf)
      lowShelf.connect(g)
      g.connect(normGain)
      this.slotBass.push(lowShelf)

      for (const event of ['seeking', 'pause', 'waiting', 'stalled']) {
        el.addEventListener(event, () => {
          if (i === this.active) this.listening.sample(el.currentTime, false)
        })
      }
      el.addEventListener('ended', () => this.onElementEnded(i))
      el.addEventListener('canplay', () => {
        if (i !== this.active) return
        this.clearLoadTimer()
        this.clearStallTimer()
        this.setBuffering(false)
      })
      // stalled/waiting: буферизация должна быть видна в UI, иначе «зависший»
      // плеер выглядит как поломанный. События идут и у фонового слота при
      // прогреве — реагируем только на активный.
      el.addEventListener('waiting', () => this.noteBuffering(i))
      el.addEventListener('stalled', () => this.noteBuffering(i))
      el.addEventListener('playing', () => {
        if (i !== this.active) return
        this.clearStallTimer()
        this.setBuffering(false)
        this.noteStarted()
        this.sampleSound()
        // трек реально заиграл — серия неудач прервана
        this.consecutiveFailures = 0
      })
      el.addEventListener('error', () => {
        // Ошибка в неактивном слоте — это сломанная предзагрузка. Если
        // оставить loadedId, при переключении движок решит, что трек уже
        // готов, и будет играть мёртвый элемент вместо нового resolve.
        if (i !== this.active) {
          // Ошибка входящего слота прямо во время кроссфейда/gapless — именно
          // она раньше приводила к «трек сменился, но не играет»: commitSwitch
          // включал уже очищенный слот. Теперь коммит проверяет слот и
          // пересобирает переход; лог различает эти два случая.
          const duringSwitch = this.switching && i === otherSlot(asSlot(this.active))
          window.undertow.log(duringSwitch ? 'incoming failed during switch' : 'preload failed', {
            id: this.loadedId[i],
            code: el.error?.code ?? null
          })
          this.clearSlot(i)
          return
        }
        this.setBuffering(false)
        this.clearStallTimer()
        this.resetAudioInfo()
        if (this.retrying) return
        this.clearLoadTimer()
        // Конкретный rr-хост googlevideo может сбросить соединение или
        // отдать мёртвый редирект. Пробуем свежий resolve, прежде чем
        // пропустить трек; для не-YouTube источников хватит одной попытки.
        const track = this.queue[this.index]
        const maxAttempts = track?.provider === 'youtube' ? 3 : 2
        if (track && this.activeAttempts < maxAttempts) {
          this.activeAttempts += 1
          void this.retryActive(el, track)
          return
        }
        const code = el.error?.code
        window.undertow.log('audio error', { id: track?.id, code, attempts: this.activeAttempts })
        // A-16: не листаем бесконечно по кругу (repeat='all' с битым источником)
        if (!this.noteTrackFailure(track ?? null)) return
        this.handlers.onError(
          `Не удалось запустить «${track?.title ?? 'трек'}»${code ? ` (код ${code})` : ''}`,
          () => this.replayTrack(track ?? null)
        )
        void this.next()
      })

      this.els.push(el)
      this.gains.push(g)
    }

    this.syncLoop()
    return ctx
  }

  private noteStarted(): void {
    const track = this.queue[this.index]
    const el = this.els[this.active]
    if (
      this.started ||
      !track ||
      !this.playing ||
      this.destroyed ||
      !el ||
      el.paused ||
      this.loadedId[this.active] !== track.id
    )
      return
    this.started = true
    this.rejectedRows.clear()
    const added = this.fixedSlots.delete(track.id)
    this.soundTrack = this.displayOf(track).id
    this.listening.sample(el.currentTime, true)
    const manual = this.manualTarget === track.id
    this.manualTarget = undefined
    this.handlers.onStarted?.(this.displayOf(track), manual, this.personal && added)
  }

  listenedSeconds(): number {
    const el = this.els[this.active]
    if (this.started && el) {
      this.listening.sample(el.currentTime, this.playing && !el.paused && !el.seeking && !this.buffering)
    }
    return this.listening.seconds
  }

  private stopSampling(): void {
    if (this.sampleTimer !== null) window.clearInterval(this.sampleTimer)
    this.sampleTimer = null
  }

  private sampleSound(): void {
    if (
      !this.soundTrack ||
      !this.started ||
      this.sampleTimer !== null ||
      !this.soundAnalyser ||
      !window.undertow.flowSound
    )
      return
    this.sampleTimer = window.setInterval(() => {
      const el = this.els[this.active]
      if (!el || el.paused || el.seeking || this.buffering || this.switching || !this.soundAnalyser) return
      const seconds = this.listenedSeconds()
      const start = [0,32,72][this.sectionIndex]
      if (seconds < start) return
      this.soundAnalyser.getByteFrequencyData(this.soundBins)
      this.meter.sample(this.soundBins, this.soundAnalyser.context.sampleRate, performance.now())
      if (seconds >= start + 12) this.sendSound(this.sectionIndex < 2)
    }, 32)
  }

  private sendSound(more = false): void {
    const result = this.meter.result()
    const elapsed = this.listenedSeconds() - [0,32,72][this.sectionIndex]
    if (result && result.energy > 0 && this.soundTrack && elapsed > 1) {
      this.sections.push({...result,confidence:Math.min(1,elapsed/12)})
      const combined = combineSound(this.sections)
      if (combined) void window.undertow.flowSound(this.soundTrack, combined).catch(() => undefined)
    }
    this.meter.reset()
    if (more) { this.sectionIndex++; return }
    this.stopSampling()
    this.sections = []
    this.sectionIndex = 0
    this.soundTrack = ''
  }

  finishListening(skipped = false): void {
    this.sendSound()
    if (this.started) this.handlers.onFinished?.(this.listenedSeconds(), skipped)
    this.started = false
    this.listening.reset()
  }

  private invalidateLoads(): void {
    if (this.waitingForFlow) {
      this.waitingForFlow = false
      this.buffering = false
      this.handlers.onFlowStatus?.(null)
    }
    this.skipRequest = undefined
    this.manualTarget = undefined
    this.activeRequest++
    this.preloadToken++
    this.pendingSeek = null
    this.retrying = false
    this.clearLoadTimer()
    this.clearStallTimer()
    this.cancelFadePause()
    this.finishListening()
  }

  private gainFor(volume: number): number {
    return perceptualVolume(volume)
  }

  /** Громкость 0…1 для «дыхания» подсветки. */
  energy(): number {
    return this.playing ? this.rms : 0
  }

  /**
   * Идея 1: заполняет буфер частотами для визуализатора.
   *
   * `false` — рисовать нечего: пауза, движок уничтожен или размер буфера не
   * совпадает с `frequencyBinCount`. Рендерер в этом случае плавно гасит полосу.
   */
  getSpectrum(out: Uint8Array): boolean {
    const analyser = this.spectrumAnalyser
    if (!analyser || !this.playing || this.destroyed) return false
    if (out.length !== analyser.frequencyBinCount) return false
    analyser.getByteFrequencyData(out as Uint8Array<ArrayBuffer>)
    return true
  }

  /* ----------------------------- управление ------------------------------- */

  setOptions(patch: Partial<EngineOptions>): void {
    const wasDj = this.opts.dj
    this.opts = { ...this.opts, ...patch }
    this.opts.djIntensity = normalizeDjIntensity(this.opts.djIntensity)
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.gainFor(this.opts.volume), this.ctx.currentTime, 0.05)
    }
    this.applyRouting()
    if (!wasDj && this.opts.dj) {
      // включили DJ: сетки текущего и следующего считаем в фоне, чтобы первый
      // же стык прошёл синхронно, а не обычным кроссфейдом
      this.warmDj()
    } else if (wasDj && !this.opts.dj) {
      // выключили DJ: темп/высота/бас не должны остаться «подкрученными»
      this.resetDjState()
      this.handlers.onDj?.(null)
    }
  }

  /**
   * Фоновый прогрев бит-сеток для DJ-режима. Ничего не ждём и не бросаем:
   * не получилось — стык тихо пройдёт обычным кроссфейдом.
   */
  private warmDj(): void {
    if (!this.opts.dj) return
    // граф ещё не собран (DJ включили до первого play): сетки посчитаются
    // в preloadNext/startActive, как только появятся слоты
    if (this.els.length < 2) return
    const current = this.queue[this.index]
    if (current && this.loadedId[this.active] === current.id) {
      const url = this.loadedInfo[this.active]?.url
      if (url) void ensureBeatGrid(current.id, url).catch(() => undefined)
    }
    // nextIndex может быть null (конец очереди без repeat) — preloadNext сам решит
    const target = this.nextIndex()
    const next = target === null ? null : this.queue[target]
    if (next) {
      const other = otherSlot(asSlot(this.active))
      const info = this.loadedId[other] === next.id ? this.loadedInfo[other] : null
      if (info?.url) void ensureBeatGrid(next.id, info.url).catch(() => undefined)
    }
    // если следующий ещё не прогрет, preloadNext загрузит его и посчитает сетку
    void this.preloadNext()
  }

  /**
   * HLS приходит с SoundCloud: Chromium не умеет m3u8 в <audio>, поэтому
   * для таких потоков подключаем hls.js к тому же медиаэлементу.
   */
  private async loadInto(el: HTMLAudioElement, slot: number, stream: ResolvedStream): Promise<boolean> {
    this.destroyHls(slot)
    const ticket = ++this.hlsTicket[slot]
    this.hlsFailed[slot] = null
    if (stream.hls || /\.m3u8(\?|$)/i.test(stream.url)) {
      try {
        // hls.js нужен только SoundCloud: не тянем 600 КБ в первый экран.
        const { default: Hls } = await import('hls.js')
        if (this.destroyed || ticket !== this.hlsTicket[slot]) return false
        if (Hls.isSupported()) {
          const hls = new Hls({
            enableWorker: true,
            backBufferLength: 90,
            maxBufferLength: 30
          })
          let finishReady: (() => void) | null = null
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return
            // fatal раньше только писался в лог: поток умирал молча, без
            // тоста и без возможности пере-резолва — в отличие от
            // YouTube/Яндекс-403. Теперь он идёт в тот же канал ошибок движка.
            window.undertow.log('hls fatal', { type: data.type, details: data.details })
            finishReady?.()
            if (this.destroyed || ticket !== this.hlsTicket[slot]) return
            // сломанный прогрев фонового слота — не повод пугать пользователя:
            // достаточно освободить слот, при переключении трек резолвится заново
            if (slot !== this.active) {
              this.clearSlot(slot)
              return
            }
            this.onHlsFatal(stream, data.type, data.details)
          })
          this.hls[slot] = hls
          const ready = new Promise<void>((resolve) => {
            let done = false
            let timer: ReturnType<typeof setTimeout> | null = null
            const finish = (): void => {
              if (done) return
              done = true
              if (timer) clearTimeout(timer)
              hls.off(Hls.Events.MANIFEST_PARSED, finish)
              resolve()
            }
            finishReady = finish
            hls.on(Hls.Events.MANIFEST_PARSED, finish)
            timer = setTimeout(finish, 6_000)
          })
          hls.attachMedia(el)
          hls.loadSource(stream.url)
          await ready
          if (this.destroyed || ticket !== this.hlsTicket[slot]) return false
          return true
        }
      } catch {
        // Без hls.js остаётся прямой src — для не-HLS это обычный путь.
        if (this.destroyed || ticket !== this.hlsTicket[slot]) return false
        this.destroyHls(slot)
      }
    }
    el.src = stream.url
    el.load()
    return true
  }

  /**
   * Фатальная ошибка hls.js. Сеть/медиа обычно лечатся одним свежим resolve
   * (как 403 у YouTube): отдаём пользователю тост с кнопкой «Повторить».
   * Ошибки парсинга/кодека повтором не лечатся — честно сообщаем и идём дальше.
   */
  private onHlsFatal(stream: ResolvedStream, type: string | undefined, details: string | undefined): void {
    // один тост на слот на попытку: hls.js может высыпать несколько fatal подряд
    if (this.hlsFailed[this.active]) return
    this.resetAudioInfo()
    this.hlsFailed[this.active] = details ?? type ?? 'fatal'
    // мёртвый hls.js уничтожаем, чтобы он не продолжал сосать сеть в фоне
    this.destroyHls(this.active)

    if (stream.actualTrack && this.handlers.onSongUnavailable) {
      if (!this.noteTrackFailure(this.queue[this.index] ?? null, stream.actualTrack)) return
    }
    if (type === 'networkError' || type === 'mediaError') {
      // сетевую ошибку HLS лечит не повтор того же URL, а свежий resolve:
      // ссылка на поток у SoundCloud тоже живёт ограниченное время
      const retry = (): void => {
        const track = this.queue[this.index]
        if (!track || this.destroyed) return
        this.hlsFailed[this.active] = null
        this.activeAttempts = 0
        void this.retryActive(this.els[this.active], track)
      }
      this.handlers.onError(`Поток недоступен${details ? ` (${details})` : ''} — попробуйте ещё раз`, retry)
      return
    }
    // Ошибка выбора уровня/парсинга: повтор с тем же URL не поможет, пробуем
    // полный пере-резолв (свежий вариант потока) один раз.
    const track = this.queue[this.index]
    if (this.activeAttempts < 1 && track) {
      this.activeAttempts += 1
      void this.retryActive(this.els[this.active], track)
      return
    }
    this.handlers.onError(`Поток недоступен${details ? ` (${details})` : ''}`)
  }

  private destroyHls(slot: number): void {
    this.hlsTicket[slot] += 1
    const hls = this.hls[slot]
    if (!hls) return
    this.hls[slot] = null
    try {
      hls.destroy()
    } catch {
      /* уже уничтожен */
    }
  }

  /**
   * Маршрутизация мастера. Симметрия важна: ветка измерения нормализации
   * подключается строго по `opts.normalization`. Раньше режим вычислялся как
   * `eqActive || normalization`, и при включённом EQ с выключенной нормой
   * режим не менялся после первого же вызова — analyser оставался в графе
   * (плюс росла нагрузка на сэмплы). Отдельный флаг решает это точечно.
   */
  private applyRouting(): void {
    const ctx = this.ctx
    if (!ctx || !this.master || !this.normAnalyser || !this.normGain) return
    // master → профиль «Идеальный звук» собирается один раз.
    if (!this.graphBuilt) {
      this.master.connect(this.soundPreamp ?? this.limiterTrim ?? ctx.destination)
      this.graphBuilt = true
    }
    // а вот измерительная ветка живёт строго по выключателю нормализации.
    // Тапаем normGain, то есть сигнал ДО мастер-гейна: измерение не зависит
    // от положения ползунка и от собственного коэффициента нормализации.
    const normOn = this.opts.normalization
    if (normOn === this.normAnalyserOn) return
    if (normOn) this.normGain.connect(this.normAnalyser)
    else this.normGain.disconnect(this.normAnalyser)
    this.normAnalyserOn = normOn
  }

  private applySound(): void {
    const ctx = this.ctx
    if (!ctx || !this.soundPreamp) return
    const now = ctx.currentTime
    const profile = this.sound
    const preamp = soundPreampDb(profile, ctx.sampleRate)
    this.soundPreamp.gain.setTargetAtTime(dbToGain(profile.enabled ? preamp : 0), now, 0.03)
    this.soundBands.forEach((filter, i) => {
      const band = profile.bands[i]
      filter.type = band?.type === 'lowshelf' || band?.type === 'highshelf' ? band.type : 'peaking'
      filter.frequency.setTargetAtTime(Math.min(band?.frequency ?? 1000, ctx.sampleRate * 0.49), now, 0.03)
      filter.Q.setTargetAtTime(band?.q ?? 1, now, 0.03)
      filter.gain.setTargetAtTime(profile.enabled ? (band?.gain ?? 0) : 0, now, 0.03)
    })
    if (this.soundBass) {
      this.soundBass.gain.setTargetAtTime(profile.enabled ? profile.bassBoost : 0, now, 0.04)
    }
    const g = spatialGains(profile.enabled ? profile.spatial : 0)
    const values = [g.ll, g.lr, g.rl, g.rr]
    this.spatialNodes.forEach((node, i) => {
      node.gain.setTargetAtTime(values[i] ?? 1, now, 0.03)
    })
  }

  setSound(profile: SoundProfile): void {
    this.sound = clampSoundProfile(profile, 'headphones')
    this.applySound()
    this.emitAudioInfo()
  }

  setOutputDevice(deviceId: string): void {
    const id = String(deviceId ?? '').slice(0, 500)
    this.outputDeviceId = id === 'default' ? '' : id
    void this.applyOutputDevice()
  }

  private applyOutputDevice(): void {
    // setSinkId нельзя отменить. Применяем запросы последовательно, пропуская устаревшие.
    const token = ++this.outputDeviceToken
    this.outputChange = this.outputChange.then(async () => {
      if (!this.destroyed && token === this.outputDeviceToken) await this.routeOutput(token)
    })
  }

  private async routeOutput(token: number): Promise<void> {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null
    this.sinkSupported = Boolean(ctx && typeof ctx.setSinkId === 'function')
    if (!ctx) {
      this.emitAudioInfo()
      return
    }
    if (!this.sinkSupported) {
      this.appliedOutputDeviceId = ''
      this.outputDeviceError = 'unsupported'
      this.emitAudioInfo()
      return
    }
    const target = this.outputDeviceId
    try {
      await ctx.setSinkId!(target)
      if (token !== this.outputDeviceToken) return
      this.appliedOutputDeviceId = target
      this.outputDeviceError = null
    } catch {
      if (token !== this.outputDeviceToken) return
      this.outputDeviceError = target ? 'fallback' : 'error'
      try {
        await ctx.setSinkId!('')
        this.appliedOutputDeviceId = ''
        if (token !== this.outputDeviceToken) return
      } catch {
        if (token !== this.outputDeviceToken) return
        this.outputDeviceError = 'error'
      }
    }
    this.emitAudioInfo()
  }

  getOutputDeviceId(): string {
    return this.outputDeviceId
  }

  getAppliedOutputDeviceId(): string {
    return this.appliedOutputDeviceId
  }
  emitAudioInfo(): void {
    if (!this.handlers.onAudioInfo) return
    const shown = this.queue[this.index] ?? null
    const loaded = this.lastQuality === null ? null : this.loadedInfo[this.active]
    const info = loaded && shown && this.loadedId[this.active] === shown.id ? loaded : null
    const mime = info?.mime ?? null
    const meta = describeMime(mime, info?.codec)
    const ctx = this.ctx
    this.handlers.onAudioInfo({
      source: info
        ? {
            trackId: info.actualTrack?.id ?? shown?.id ?? null,
            provider: this.sourceOf(info, shown),
            mime: mime ?? null,
            container: meta.container,
            codec: meta.codec,
            bitrateKbps: Number.isFinite(info.bitrateKbps) && (info.bitrateKbps ?? 0) > 0 ? info.bitrateKbps! : null,
            sampleRateHz: Number.isFinite(info.sampleRate) && (info.sampleRate ?? 0) > 0 ? info.sampleRate! : null,
            channels: Number.isFinite(info.channels) && (info.channels ?? 0) > 0 ? info.channels! : null,
            fallback: Boolean(info.fallback),
            variant: Boolean(info.variant)
          }
        : null,
      output: {
        sampleRateHz: ctx?.sampleRate ?? null,
        channels: ctx?.destination.channelCount ?? null,
        state: ctx?.state ?? null,
        deviceId: this.outputDeviceId,
        appliedDeviceId: this.appliedOutputDeviceId,
        deviceError: this.outputDeviceError,
        sinkSupported: this.sinkSupported
      }
    })
  }

  refreshSongPreference(): void {
    if (!this.ctx || this.destroyed || this.switching) return
    this.preloadToken++
    this.clearSlot(1 - this.active)
    void this.preloadNext()
  }

  private personal = false
  // The old element may have ended or been skipped. Play must advance even
  // if the listener paused during the refill or the last attempt failed.
  private waitingForFlow = false
  // A blocked substitute can be drawn again as soon as its original row
  // leaves the queue. Do not retry it in a loop before the next valid start.
  private rejectedRows = new Set<string>()
  private readonly flowBuffer = createFlowRefill({
    remaining: () => this.personal && !this.destroyed && (this.index >= 0 || this.waitingForFlow)
      ? this.queue.length - this.index - 1 : null,
    more: () => window.undertow.flowMore(),
    append: tracks => {
      const added = this.appendQueue(tracks.filter(track => !this.rejectedRows.has(track.id)))
      if (added && !this.waitingForFlow) void this.reorderFlow().catch(() => undefined)
      return added
    },
    drained: status => {
      if (!this.waitingForFlow || !this.playing) return
      this.pause()
      this.handlers.onFlowStatus?.(status)
    }
  })

  private resetFlowRequests(): void {
    this.flowBuffer.reset()
    this.rejectedRows.clear()
    this.cancelTune()
  }

  refillFlow(urgent = false): void {
    if (this.personal) void this.flowBuffer.request(urgent)
  }

  private waitForFlow(): void {
    if (!this.waitingForFlow) {
      this.invalidateLoads()
      this.switchToken++
      this.switching = false
      this.waitingForFlow = true
      this.stopLoop()
      for (const el of this.els) el.pause()
    }
    if (this.playing) {
      this.buffering = true
      this.emitSnapshot()
      this.handlers.onFlowStatus?.('waiting')
    }
    this.refillFlow(true)
  }

  private async advanceFlow(): Promise<void> {
    if (!this.waitingForFlow || this.destroyed || !this.personal) return
    if (this.index + 1 < this.queue.length) await this.hardSwitch(this.index + 1)
    else this.waitForFlow()
  }

  /** Check both the queue identity and the resolved recording immediately before play(). */
  private async guardFlowStart(at: number, slot: number): Promise<boolean> {
    const track = this.queue[at]
    if (!track || this.loadedId[slot] !== track.id) {
      if (slot !== this.active) this.recoverSwitch(at, null)
      return false
    }
    if (!this.personal || this.fixedSlots.has(track.id) || this.manualTarget === track.id) return true
    const token = this.switchToken
    const request = this.activeRequest
    const incoming = slot !== this.active
    const allowed = await withTimeout(window.undertow.flowCanStart(track, this.displayOf(track, slot)),
      8000, 'Нет ответа от Течения').catch(() => null)
    if (this.destroyed || token !== this.switchToken || request !== this.activeRequest || !this.playing) return false
    if (track !== this.queue[at] || this.loadedId[slot] !== track.id || (incoming && this.nextIndex() !== at)) {
      if (incoming) {
        this.switching = false
        if (this.els[this.active]?.ended) this.onElementEnded(this.active)
      }
      return false
    }
    if (allowed) return true
    this.switching = false
    if (allowed === null) {
      this.pause()
      this.handlers.onError('Не удалось проверить ограничения Течения')
      return false
    }
    // Drop the rejected automatic row without sending a skip or a playback failure.
    this.rejectedRows.add(track.id)
    this.clearSlot(slot)
    this.queue.splice(at, 1)
    if (at < this.index) this.index--
    if (at < this.queue.length && (!incoming || at !== this.index)) {
      await this.hardSwitch(at)
    } else {
      this.index = Math.min(this.index, this.queue.length - 1)
      this.emitQueue()
      if (!incoming || this.els[this.active]?.ended) this.waitForFlow()
    }
    return false
  }

  flowQueue(enabled: boolean, added: string[] = []): void {
    this.resetFlowRequests()
    this.personal = enabled
    this.fixedSlots = new Set(added)
    if (enabled) this.shuffled = false
  }

  dropYandexSuggestions(): void {
    const filtered = this.queue.filter((t,i)=>i<=this.index || this.fixedSlots.has(t.id) || !t.id.startsWith('ym:'))
    if (filtered.length === this.queue.length) return
    this.queue = filtered
    this.emitQueue()
    void this.preloadNext()
  }

  additions(): Track[] {
    return this.queue.slice(this.index + 1).filter(t => this.fixedSlots.has(t.id))
  }

  position(): number {
    return this.pendingSeek?.seconds ?? this.els[this.active]?.currentTime ?? 0
  }

  // Prepare a paused slot. The live queue and its listening clock survive any failure.
  async continueFlow(queue: Track[], index: number, position: number, added: string[], valid: () => boolean, commit: () => void) {
    this.ensureGraph()
    const slot = otherSlot(asSlot(this.active))
    const el = this.els[slot]
    const track = queue[index]
    const token = ++this.preloadToken
    const stale = () => this.destroyed || this.switching || slot === this.active || token !== this.preloadToken || !valid()
    const fail = 'Не удалось загрузить музыку'
    const stream = await withTimeout(window.undertow.resolve(track.id, false, track), 35000, fail)
    if (stale()) return false
    this.clearSlot(slot)
    if (!await this.loadInto(el, slot, stream) || stale()) return false
    await new Promise<void>((resolve, reject) => {
      const deadline = performance.now() + 15000
      let sought = false
      const check = () => {
        if (stale() || el.error || performance.now() > deadline) return reject(new Error(fail))
        if (el.readyState >= 1 && !sought) {
          sought = true
          try { el.currentTime = position } catch { return reject(new Error(fail)) }
        }
        if (sought && !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - position) < 0.35) return resolve()
        setTimeout(check, 30)
      }
      check()
    })
    await this.ctx?.resume()
    if (stale()) return false
    this.invalidateLoads()
    this.switchToken++
    this.els[this.active].pause()
    commit()
    this.active = slot
    this.loadedId[slot] = track.id
    this.loadedInfo[slot] = stream
    this.queue = [...queue]
    this.index = index
    this.shuffleTail = null
    this.exactTrack = undefined
    this.flowQueue(true, added)
    this.playing = true
    this.consecutiveFailures = 0
    this.emitQueue()
    await this.startActive(true, true)
    return true
  }

  async setQueue(tracks: Track[], startIndex: number, manual = false, exact = false): Promise<void> {
    if (this.destroyed) return
    if (!tracks.length) return this.clearQueue()
    this.resetFlowRequests()
    this.invalidateLoads()
    this.switchToken++
    this.switching = false
    this.ensureGraph()
    // startActive возобновит контекст перед play. До первого await кнопки
    // уже должны управлять новой очередью.
    // в слотах могли остаться треки прошлой очереди: их нельзя доигрывать
    const ids = new Set(tracks.map((t) => t.id))
    for (let i = 0; i < 2; i++) {
      if (this.loadedId[i] && !ids.has(this.loadedId[i] as string)) this.clearSlot(i)
    }
    this.els[1 - this.active]?.pause()
    this.fixedSlots.clear()
    this.queue = [...tracks]
    this.index = Math.max(0, Math.min(startIndex, tracks.length - 1))
    this.exactTrack = exact ? this.queue[this.index] : undefined
    // Новая очередь может начинаться с того же ID, но с другим выбором источника.
    if (this.loadedId[this.active] === this.queue[this.index]?.id) this.clearSlot(this.active)
    if (manual) this.manualTarget = this.queue[this.index]?.id
    this.playing = true
    // новая очередь — новый отсчёт неудач источника
    this.consecutiveFailures = 0
    this.forceFresh = false
    this.shuffleTail = null
    // если перемешивание включено, новая очередь тоже стартует вперемешку
    if (this.shuffled) {
      this.shuffled = false
      this.setShuffle(true)
    }
    this.emitQueue()
    await this.startActive(true)
  }

  /**
   * Восстановление сохранённой очереди: ставим состав и позицию.
   *
   * `autoplay = false` — «вернуть очередь с прошлого запуска»: звук не включаем,
   * его запустит кнопка play (и она загрузит текущий трек).
   *
   * `autoplay = true` — «продолжить Течение прямо сейчас». Раньше в этом режиме
   * в слотах оставался предыдущий трек (например, включённый из библиотеки):
   * панель уже показывала трек потока, а звук продолжал играть старый — и
   * следующее нажатие play перезапускало именно его. Поэтому слоты чистим.
   */
  async restore(tracks: Track[], index: number, shuffled: boolean, autoplay = false,
    point?: import('../../../shared/types').FlowPoint): Promise<void> {
    if (this.destroyed || !tracks.length) return
    this.resetFlowRequests()
    this.invalidateLoads()
    this.exactTrack = undefined
    this.fixedSlots.clear()
    this.queue = [...tracks]
    this.index = Math.max(0, Math.min(index, tracks.length - 1))
    if (point && point.id === this.queue[this.index].id) {
      this.flowQueue(true,point.added)
      this.pendingSeek = {id:point.id,seconds:point.position}
    }
    // порядок уже сохранён таким, каким играл; заново не перемешиваем
    this.shuffled = Boolean(shuffled)
    this.shuffleTail = null
    this.forceFresh = false
    this.emitQueue()
    if (!autoplay) {
      this.switchToken++
      this.switching = false
      this.retrying = false
      this.playing = false
      this.clearLoadTimer()
      this.clearStallTimer()
      this.setBuffering(false)
      this.stopLoop()
      // В слотах мог остаться звук прошлой очереди — его нельзя оставлять,
      // иначе следующее нажатие play запустит старый трек вместо восстановленного.
      for (let i = 0; i < 2; i++) this.clearSlot(i)
      return
    }
    // «продолжить» — это новый старт: отменяем возможный кроссфейд/ретрай
    this.switchToken++
    this.switching = false
    this.retrying = false
    this.ensureGraph()
    for (let i = 0; i < 2; i++) this.clearSlot(i)
    this.playing = true
    this.consecutiveFailures = 0
    await this.startActive(true)
  }

  /** Полная очистка: останавливаем звук, освобождаем оба слота. */
  clearQueue(): void {
    this.resetFlowRequests()
    this.fixedSlots.clear()
    this.switchToken++
    this.switching = false
    this.invalidateLoads()
    this.queue = []
    this.index = -1
    this.shuffled = false
    this.shuffleTail = null
    this.playing = false
    this.forceFresh = false
    this.stopLoop()
    this.repeat = 'off'
    for (let i = 0; i < 2; i++) this.clearSlot(i)
    this.resetAudioInfo()
    this.handlers.onTrackChange(null)
    this.emitSnapshot()
    this.emitQueue()
    this.handlers.onRepeat('off')
  }

  async toggle(): Promise<void> {
    // после восстановления очереди граф ещё не создан — play и есть первый запуск
    this.ensureGraph()
    this.retrying = false
    const el = this.els[this.active]
    const current = this.queue[this.index]
    const activeLoaded = current ? this.loadedId[this.active] === current.id : false
    if (this.playing) {
      this.pause()
      return
    }
    if (this.waitingForFlow) {
      this.playing = true
      this.consecutiveFailures = 0
      await this.advanceFlow()
      return
    }
    if (!el.src || !activeLoaded || el.error) {
      // восстановленная очередь ещё не загружена (или в слоте чужой трек) —
      // play и есть первый запуск
      if (!current) return
      this.playing = true
      // явное действие пользователя обнуляет серию авто-неудач
      this.consecutiveFailures = 0
      await this.startActive(true)
      return
    }
    this.playing = true
    this.consecutiveFailures = 0
    const request = this.activeRequest
    await this.ctx?.resume()
    if (this.destroyed || !this.playing || request !== this.activeRequest) return
    if (this.personal && !this.started && !await this.guardFlowStart(this.index, this.active)) return
    // После паузы посреди кроссфейда второй слот мог остаться на позиции
    // посреди входящего трека. Мы его приостановили и обнулили, но если
    // пауза случилась раньше этого кода — стартуем с чистого листа.
    this.resetCrossfadeGains()
    // play() резолвится только когда реально пошли данные; на медленном
    // rr-хосте ожидание подвешивало весь переход. Запускаем без await.
    void el.play().catch((e) => {
      if (request === this.activeRequest && !this.destroyed && !playInterrupted(e))
        this.handlers.onError(`Не играет: ${(e as Error).message}`)
    })
    const track = this.queue[this.index]
    if (track && el.readyState < 2) {
      this.setBuffering(true)
      this.armLoadTimer(track)
    }
    this.syncLoop()
  }

  /**
   * Пауза. Раньше здесь просто вызывался `el.pause()` у активного слота — и
   * кроссфейд продолжал жить: входящий трек уже играл, отложенный
   * `commitSwitch` через `setTimeout` флипал `active` и UI менял трек при
   * «паузе». Теперь пауза отменяет переключение целиком и глушит ОБА слота.
   */
  private pause(): void {
    this.stopSampling()
    this.listenedSeconds()
    this.retrying = false
    this.playing = false
    if (this.waitingForFlow) this.handlers.onFlowStatus?.(null)
    // отменяем текущий кроссфейд/gapless: token не даст commitSwitch сработать
    const wasSwitching = this.switching
    this.switchToken++
    this.switching = false
    this.clearLoadTimer()
    this.clearStallTimer()
    this.cancelFadePause()
    this.setBuffering(false)
    // таймеры ретраев/каналов hls продолжают жить в фоне — их не трогаем:
    // после play они должны доделать работу, а loadTimer переarm'ится.
    this.resetCrossfadeGains()
    // пауза посреди DJ-стыка: темп/высота/бас возвращаются к норме, иначе
    // следующий запуск пошёл бы «подкрученным»
    this.resetDjState()
    for (const el of this.els) el.pause()
    if (wasSwitching) {
      // входящий трек уже стоял посреди кроссфейда: при следующем включении
      // он должен начаться с начала, а не с середины своей faded-in позиции
      const other = 1 - this.active
      const otherEl = this.els[other]
      if (otherEl && this.loadedId[other]) {
        try {
          otherEl.currentTime = 0
        } catch {
          /* метаданные ещё не готовы */
        }
      }
    }
    this.emitSnapshot(performance.now(), false)
    this.stopLoop()
  }

  /** Возвращает оба слота в «боевое» состояние: активный слышен, второй — нет. */
  private resetCrossfadeGains(): void {
    const ctx = this.ctx
    if (!ctx) return
    const now = ctx.currentTime
    const targets = steadyGainTargets(asSlot(this.active))
    for (let i = 0; i < this.gains.length; i++) {
      const gain = this.gains[i].gain
      gain.cancelScheduledValues(now)
      // обнуляем и текущее значение: setTargetAtTime стартует от него
      gain.setValueAtTime(this.gains[i].gain.value, now)
      gain.setTargetAtTime(targets[i] ?? 0, now, 0.015)
    }
  }

  private cancelFadePause(): void {
    if (!this.fadePauseTimer) return
    clearTimeout(this.fadePauseTimer)
    this.fadePauseTimer = null
  }

  /* ------------------------ DJ-режим: состояние --------------------------- */

  /** Убирает «следы» DJ-стыка со всех слотов: темп, высота, срез баса. */
  private resetDjState(): void {
    for (const el of this.els) this.resetDjElement(el)
    this.resetSlotBass(false)
  }

  /** Возвращает элементу нормальный темп и высоту голоса (без throw). */
  private resetDjElement(el: HTMLAudioElement | null | undefined): void {
    if (!el) return
    try {
      el.playbackRate = 1
    } catch {
      /* элемент уже освобождён */
    }
    try {
      // preservesPitch — «свежее» свойство, в старых движках его может не быть
      el.preservesPitch = true
    } catch {
      /* свойство не поддерживается — не критично */
    }
  }

  /**
   * Возвращает low-shelf фильтры баса к 0. `immediate` — для завершения
   * бас-свопа (после стыка), иначе плавно, чтобы не щёлкнуть.
   */
  private resetSlotBass(immediate: boolean): void {
    const ctx = this.ctx
    if (!ctx) return
    const now = ctx.currentTime
    for (const filter of this.slotBass) {
      filter.gain.cancelScheduledValues(now)
      if (immediate) {
        filter.gain.setValueAtTime(0, now)
      } else {
        filter.gain.setValueAtTime(filter.gain.value, now)
        filter.gain.setTargetAtTime(0, now, 0.02)
      }
    }
  }

  /** Применяет темп входящему элементу: preservePitch выключаем — как на виниле. */
  private applyDjTempo(el: HTMLAudioElement, rate: number): void {
    try {
      el.playbackRate = Math.max(DJ_MIN_RATE, Math.min(DJ_MAX_RATE, rate))
    } catch {
      /* элемент ещё не готов — останется штатный темп */
    }
    try {
      el.preservesPitch = false
    } catch {
      /* старый движок: темп изменится вместе с высотой и так */
    }
  }

  /**
   * Бас-своп: у проигрывающего бас уходит вниз за первые 35 % стыка, у
   * входящего возвращается за последние 45 %. Оба фильтра — на одном графике
   * AudioParam, время берём от `now` контекста, а не от таймеров.
   */
  private swapBass(now: number, dur: number, bassDb: number): void {
    if (this.slotBass.length < 2) return
    // bassDb отрицательный; страхуемся от случайного положительного значения
    const cut = Math.min(0, bassDb)
    const active = this.slotBass[this.active]
    const incoming = this.slotBass[otherSlot(asSlot(this.active))]
    active.gain.cancelScheduledValues(now)
    active.gain.setValueAtTime(0, now)
    active.gain.linearRampToValueAtTime(cut, now + dur * DJ_BASS_OUT_PORTION)
    incoming.gain.cancelScheduledValues(now)
    incoming.gain.setValueAtTime(cut, now)
    incoming.gain.setValueAtTime(cut, now + dur * (1 - DJ_BASS_IN_PORTION))
    incoming.gain.linearRampToValueAtTime(0, now + dur)
  }

  private setBuffering(on: boolean): void {
    if (this.buffering === on) return
    this.buffering = on
    // на паузе состояние неинтересно, а луп ещё выключен
    if (this.playing) this.emitSnapshot()
  }

  /* ------------------------- очередь: чтение/правка ------------------------ */
  getQueue(): Track[] {
    return this.queue
  }

  getIndex(): number {
    return this.index
  }

  isShuffled(): boolean {
    return this.shuffled
  }

  getRepeat(): RepeatMode {
    return this.repeat
  }

  /** off → all → one → off */
  cycleRepeat(): RepeatMode {
    const next: RepeatMode = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off'
    this.repeat = next
    this.handlers.onRepeat(next)
    void this.preloadNext()
    return next
  }

  /** Automatic reordering must not supersede a direction the listener just chose. */
  async reorderFlow(recovery = false): Promise<void> {
    if (this.shuffled || this.destroyed || this.index < 0) return
    if (!recovery && this.pendingCourse === this.revision) return
    const revision = ++this.revision
    const slots: number[] = []
    const byId = new Map<string, Track>()
    for (
      let i = this.index + (recovery || this.personal ? 1 : 3);
      i < this.queue.length && i <= this.index + (recovery ? 20 : 12);
      i++
    ) {
      const t = this.queue[i]
      if (this.fixedSlots.has(t.id) || byId.has(t.id)) continue
      slots.push(i)
      byId.set(t.id, t)
    }
    if (!recovery && !slots.length) return
    const keys = [...byId.keys()]
    const { ids, extra } = recovery
      ? await window.undertow.flowRecover(keys)
      : { ids: await window.undertow.flowOrder(keys), extra: undefined }
    if (revision !== this.revision || this.destroyed || this.shuffled) return
    if (extra) {
      if (this.queue.some((t) => t.id === extra.id)) return
      byId.set(extra.id, extra)
      slots.push(this.queue.length)
    }
    if (ids.length > slots.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id)))
      return
    if (!extra && slots.every((slot, i) => this.queue[slot].id === ids[i])) return
    // A block or disconnected catalogue can invalidate automatic rows during playback.
    ids.forEach((id,i)=>{this.queue[slots[i]]=byId.get(id)!})
    for(let i=slots.length-1;i>=ids.length;i--) {
      if(slots[i]<this.queue.length)this.queue.splice(slots[i],1)
    }
    this.emitQueue()
    void this.preloadNext()
  }

  /** Explicit “more like this” overrides the automatic order, not user additions. */
  preferFlow(tracks: Track[]): void {
    const added = new Set(tracks.filter((t) => !this.queue.some((q) => q.id === t.id)).map((t) => t.id))
    if (!added.size) return
    this.appendQueue(tracks)
    const free = this.queue
      .map((_, i) => i)
      .filter((i) => i > this.index + (this.personal ? 0 : 1) && !this.fixedSlots.has(this.queue[i].id))
    const ordered = free
      .map((i) => this.queue[i])
      .sort((a, b) => Number(added.has(b.id)) - Number(added.has(a.id)))
    free.forEach((slot, i) => {
      this.queue[slot] = ordered[i]
    })
    this.emitQueue()
    void this.preloadNext()
  }

  private cancelTune() {
    this.tuneGeneration++
    this.resumeTune?.()
    this.resumeTune = undefined
  }

  async reviseFlow(action: FlowRevisionAction, targetId?: string, beforeAdvance?: () => void) {
    if (action !== 'adapt' && action !== 'arrival') this.cancelTune()
    if (action !== 'tune') return this.applyRevision(action, targetId, beforeAdvance)
    // A crossfade has two audible rows. Wait for the new playhead before
    // replacing its tail. A refill or a manual insertion may race the IPC.
    const generation = this.tuneGeneration
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.switching) await new Promise<void>(resolve => { this.resumeTune = resolve })
      if (generation !== this.tuneGeneration) return null
      this.resumeTune = undefined
      if (!this.personal || this.destroyed || this.shuffled || this.index < 0) return null
      const result = await this.applyRevision('tune')
      if (result || generation !== this.tuneGeneration) return result
    }
    return null
  }

  /** Swap only automatic recommendations. A turn advances a playing Flow,
   * while a pause, settings change or explicit style choice keeps the playhead. */
  private async applyRevision(action: FlowRevisionAction, targetId?: string, beforeAdvance?: () => void) {
    const current = this.queue[this.index]
    if (!this.personal || !current || this.destroyed || this.shuffled || this.switching) return null
    const steering = action === 'turn' || action === 'focus' || action === 'vibe' || action === 'tune'
    if (!steering && this.pendingCourse === this.revision) return null
    const revision = ++this.revision
    if (steering) this.pendingCourse = revision
    const result = await window.undertow.flowRevise(current.id, action, targetId).finally(() => {
      if (this.pendingCourse === revision) this.pendingCourse = undefined
    })
    if (!result || revision !== this.revision || this.queue[this.index] !== current ||
        !this.personal || this.destroyed || this.switching || this.shuffled) return null
    const keep = this.queue.slice(0, this.index + 1)
    const added = this.additions()
    const used = new Set([...keep, ...added].map(t => t.id))
    const next = result.tracks.filter(t => t.playable && !used.has(t.id) && (used.add(t.id), true))
    if (!next.length) {
      // No match for a course does not invalidate the current queue. Recheck
      // automatic rows separately for a block, removal or disabled provider.
      await this.reorderFlow().catch(() => undefined)
      return { changed: false }
    }
    // Keep an explicit Next first and preserve later manual positions where possible.
    const tail: Track[] = []
    let cursor = 0
    for (const t of this.queue.slice(this.index + 1)) {
      if (this.fixedSlots.has(t.id)) tail.push(t)
      else if (cursor < next.length) tail.push(next[cursor++])
    }
    this.queue = [...keep, ...tail, ...next.slice(cursor)]
    const drop = Math.min(this.index, Math.max(0, this.queue.length - MAX_QUEUE))
    if (drop) {
      this.queue.splice(0, drop)
      this.index -= drop
    }
    this.shuffleTail = null
    if (action === 'turn' && this.playing && this.started) {
      beforeAdvance?.()
      await this.hardSwitch(this.index + 1)
    } else {
      this.emitQueue()
      void this.preloadNext()
    }
    return { changed: true, label: result.label }
  }

  private emitQueue(): void {
    this.revision++
    this.handlers.onQueue([...this.queue], this.index, this.shuffled)
    this.refillFlow()
    // Let synchronous queue edits finish (including a manual "play next")
    // before consuming the new row. A pause or replacement cancels autoplay.
    if (this.waitingForFlow && this.index + 1 < this.queue.length) {
      queueMicrotask(() => {
        if (this.playing && this.waitingForFlow && this.index + 1 < this.queue.length)
          void this.advanceFlow()
      })
    }
  }

  /** Переместить трек в очереди (перетаскиванием). */
  moveInQueue(from: number, to: number): void {
    if (from === to) return
    if (from < 0 || from >= this.queue.length) return
    const target = Math.max(0, Math.min(to, this.queue.length - 1))
    const current = this.queue[this.index]
    const [item] = this.queue.splice(from, 1)
    this.fixedSlots.add(item.id)
    this.queue.splice(target, 0, item)
    // текущий трек остаётся текущим, куда бы его ни перетащили
    this.index = Math.max(0, this.queue.indexOf(current))
    // ручная правка отменяет возможность «вернуть как было» после перемешивания
    this.shuffleTail = null
    this.emitQueue()
    // Следующий трек мог измениться после перестановки — прогрев заново.
    void this.preloadNext()
  }

  /** Убрать трек из очереди. Если убрали играющий — сразу включаем следующий. */
  removeFromQueue(at: number): void {
    if (at < 0 || at >= this.queue.length) return
    const wasCurrent = at === this.index
    this.fixedSlots.delete(this.queue[at].id)
    this.queue.splice(at, 1)
    this.shuffleTail = null

    if (!this.queue.length) return this.clearQueue()

    if (at < this.index) this.index -= 1
    if (wasCurrent) {
      this.index = Math.min(this.index, this.queue.length - 1)
      void this.hardSwitch(this.index)
    } else {
      this.index = Math.max(0, Math.min(this.index, this.queue.length - 1))
      this.emitQueue()
      void this.preloadNext()
    }
  }

  /** Убирает из будущих треков очередь всё, что принадлежит артисту. */
  removeUpcomingByArtist(artist: string): number {
    const key = String(artist ?? '')
      .split(',')[0]
      .trim()
      .toLowerCase()
    if (!key || this.index < 0) return 0
    const tail = this.queue.slice(this.index + 1)
    const filtered = tail.filter(
      (t) =>
        String(t.artists?.[0]?.name ?? t.artist ?? '')
          .split(',')[0]
          .trim()
          .toLowerCase() !== key
    )
    const removed = tail.length - filtered.length
    if (!removed) return 0
    if (this.shuffleTail) {
      const keep = new Set(filtered.map((t) => t.id))
      this.shuffleTail = this.shuffleTail.filter((t) => keep.has(t.id))
    }
    this.queue = [...this.queue.slice(0, this.index + 1), ...filtered]
    this.emitQueue()
    void this.preloadNext()
    return removed
  }

  /** Отмена пропуска переносит уже сыгранную запись к текущей позиции. */
  restoreSkipped(track: Track): boolean {
    const at = this.queue.findIndex((t) => t.id === track.id)
    if (at === this.index && at >= 0) {
      // Короткий переход на следующий трек мог ещё не завершиться.
      void this.hardSwitch(at)
      return true
    }
    if (at < 0) return this.addToQueue(track, 'next')
    this.moveInQueue(at, at < this.index ? this.index : this.index + 1)
    return true
  }

  private selectFirstIfEmpty(): void {
    if (this.index >= 0 || !this.queue.length || this.waitingForFlow) return
    this.index = 0
    this.handlers.onTrackChange(this.queue[0], this.playing)
  }

  /** Добавить трек в очередь: сразу после текущего или в конец. */
  addToQueue(track: Track, where: 'next' | 'end' = 'end'): boolean {
    if (this.personal) {
      const existing = this.queue.findIndex((t,i) => i > this.index && t.id === track.id)
      if (existing >= 0) this.queue.splice(existing,1)
    }
    if (!this.personal && this.queue.some((t) => t.id === track.id)) {
      this.handlers.onError(`«${track.title}» уже в очереди`)
      return false
    }
    const at = where === 'next' ? this.index + 1 : this.personal ? this.index + 1 + this.additions().length : this.queue.length
    this.fixedSlots.add(track.id)
    this.queue.splice(at, 0, track)
    this.selectFirstIfEmpty()
    this.shuffleTail = null
    this.emitQueue()
    void this.preloadNext()
    return true
  }

  /**
   * Дописать треки в конец (дозаправка радио). Возвращает, сколько добавилось:
   * уже стоящие в очереди треки игнорируются.
   */
  appendQueue(tracks: Track[]): number {
    return this.addTail(tracks, true)
  }

  /**
   * «Показать ещё»: пользователь сам просит расширить очередь, поэтому потолок
   * не применяем — иначе кнопка ничего бы не делала после обрезки.
   */
  extendQueue(tracks: Track[]): number {
    return this.addTail(tracks, false)
  }

  private addTail(tracks: Track[], capped: boolean): number {
    const have = new Set(this.queue.map((t) => t.id))
    const fresh = tracks.filter((t) => !have.has(t.id) && (have.add(t.id), true))
    if (!fresh.length) return 0
    this.queue.push(...fresh)
    this.selectFirstIfEmpty()
    if (capped && this.queue.length > MAX_QUEUE) {
      // A-13: очередь — не архив, но и играющий трек терять нельзя. С начала
      // срезаем только сыгранное (не больше, чем стоит до текущего), лишний
      // хвост режем с конца — иначе при index < overflow из очереди исчезал
      // именно текущий трек, а index указывал на чужой элемент.
      const trim = trimQueueOverflow(this.queue.length, this.index, MAX_QUEUE)
      this.queue = this.queue.slice(trim.drop, trim.drop + trim.keep)
      this.index = trim.index
    }
    // ручная правка порядка: восстановление перемешанного хвоста больше не актуально
    this.shuffleTail = null
    this.emitQueue()
    void this.preloadNext()
    return fresh.length
  }

  /** Перейти к произвольному месту очереди. */
  async playAt(at: number): Promise<void> {
    if (at < 0 || at >= this.queue.length) return
    if (at === this.index) {
      if (!this.playing) await this.toggle()
      return
    }
    this.playing = true
    this.consecutiveFailures = 0
    await this.hardSwitch(at, true)
  }

  /**
   * Перемешивание. Перетасовываем только то, что впереди: уже сыгранное
   * и текущий трек остаются на месте. Выключение возвращает исходный порядок.
   */
  setShuffle(on: boolean): void {
    if (this.personal && on) return
    if (on === this.shuffled) return
    if (on) {
      this.shuffleTail = this.queue.slice(this.index + 1)
      const tail = [...this.shuffleTail]
      for (let i = tail.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[tail[i], tail[j]] = [tail[j], tail[i]]
      }
      this.queue = [...this.queue.slice(0, this.index + 1), ...tail]
      this.shuffled = true
    } else {
      if (this.shuffleTail) {
        const head = this.queue.slice(0, this.index + 1)
        const ids = new Set(head.map((t) => t.id))
        const seen = new Set<string>()
        const rest = this.shuffleTail.filter((t) => {
          if (ids.has(t.id) || seen.has(t.id)) return false
          seen.add(t.id)
          return true
        })
        this.queue = [...head, ...rest]
      }
      this.shuffleTail = null
      this.shuffled = false
    }
    this.emitQueue()
    void this.preloadNext()
  }

  private skipRequest?: {count:number}
  async next(flowSkip = false, correction = false): Promise<void> {
    if (this.waitingForFlow) {
      await this.advanceFlow()
      return
    }
    if (flowSkip && this.skipRequest) {
      this.skipRequest.count++
      return
    }
    let count = 1
    if (
      flowSkip &&
      this.started &&
      !this.switching &&
      !this.shuffled &&
      (correction || this.nextIndex() === null || this.listenedSeconds() < 20)
    ) {
      const current = this.queue[this.index]
      // IPC preserves send order: report this play once before requesting the next song.
      const request = this.skipRequest = {count:1}
      this.finishListening(true)
      await withTimeout(this.reorderFlow(true), 5000, 'Нет ответа от Течения').catch(() => undefined)
      if (request !== this.skipRequest) return
      this.skipRequest = undefined
      count = request.count
      if (this.destroyed || this.queue[this.index] !== current || this.switching) return
    }
    const target = this.nextIndex()
    if (this.personal || flowSkip) {
      if (flowSkip && this.started) this.finishListening(true)
      if (target === null || target === this.index) {
        if (this.personal && this.index >= 0) this.waitForFlow()
        return
      }
      await this.hardSwitch(Math.min(this.queue.length-1,target+count-1))
      return
    }
    if (target === null || target === this.index) return
    // Если следующий трек уже прогрет, уходим в него коротким равномощным
    // переходом: ручной «следующий» не должен щёлкать. Если слот пуст или
    // движок уже переключается — обычный быстрый путь.
    const slot = 1 - this.active
    const next = this.queue[target]
    if (
      this.playing &&
      !this.switching &&
      next &&
      this.loadedId[slot] === next.id &&
      !this.els[slot]?.error
    ) {
      await this.beginCrossfade(0.28, 0.28)
      return
    }
    await this.hardSwitch(target)
  }

  async prev(): Promise<void> {
    // как в большинстве плееров: если трек ушёл дальше 3 секунд — начинаем заново
    const el = this.els[this.active]
    if (this.index < 0) return
    if ((el?.currentTime ?? this.pendingSeek?.seconds ?? 0) > 3 || this.index === 0) {
      this.seek(0)
      if (!this.playing) await this.toggle()
      return
    }
    await this.hardSwitch(this.index - 1)
  }

  seek(sec: number): void {
    const el = this.els[this.active]
    const track = this.queue[this.index]
    if (!track || !Number.isFinite(sec)) return
    if (this.waitingForFlow) {
      this.invalidateLoads()
      this.pendingSeek = { id: track.id, seconds: Math.max(0, sec) }
      void this.startActive(this.playing)
      return
    }
    if (!el?.src || this.loadedId[this.active] !== track.id) {
      this.pendingSeek = { id: track.id, seconds: Math.max(0, sec) }
      this.emitSnapshot()
      return
    }
    this.listenedSeconds()
    this.listening.sample(sec, false)
    el.currentTime = Math.max(0, sec)
    // после прыжка старый замер громкости неактуален
    this.resetNormGain()
    // на паузе цикл уже остановлен — обновляем полосу вручную
    this.emitSnapshot(performance.now(), this.playing)
  }

  /** Сбрасывает накопленный запас нормализации (новый трек, перемотка, рестарт). */
  private resetNormGain(): void {
    this.normDb = 0
    const ctx = this.ctx
    if (this.normGain && ctx) this.normGain.gain.setTargetAtTime(1, ctx.currentTime, 0.05)
  }

  /** Перезапускает текущий трек с чистого листа — после смены варианта подмены. */
  async reload(original = false): Promise<void> {
    const track = this.queue[this.index]
    if (!track) return
    this.ensureGraph()
    this.invalidateLoads()
    const slot = this.active
    const el = this.els[slot]
    const token = ++this.switchToken
    this.switching = false
    // перезапуск с чистого листа: DJ-темп/высота/бас прошлого стыка не нужны
    this.resetDjState()
    this.clearSlot(slot)
    this.activeAttempts = 0
    this.retrying = false
    const wasPlaying = this.playing
    const stale = (): boolean =>
      this.destroyed ||
      token !== this.switchToken ||
      this.active !== slot ||
      this.queue[this.index]?.id !== track.id
    try {
      // fresh=false: закреплённый вариант не должен переискиваться заново
      const stream = await withTimeout(
        window.undertow.resolve(track.id, false, track, original),
        35_000,
        'источник не ответил'
      )
      if (stale()) return
      window.undertow.log('retry ok', { id: track.id, mime: stream.mime })
      const loaded = await this.loadInto(el, slot, stream)
      if (!loaded || stale()) return
      this.loadedId[slot] = track.id
      this.loadedInfo[slot] = stream
      this.armLoadTimer(track)
      this.emitQuality(stream)
      this.handlers.onSource(this.sourceOf(stream, track), Boolean(stream.fallback))
      el.currentTime = 0
      this.handlers.onTrackChange(this.displayOf(track), this.playing)
      this.emitCopy(track)
      this.emitSnapshot(performance.now(), this.playing)
      if (wasPlaying && !stale()) await el.play().catch(() => undefined)
      void this.preloadNext()
    } catch (e) {
      if (stale()) return
      this.handlers.onError(`Не удалось перезапустить: ${(e as Error).message}`)
    }
  }

  destroy(): void {
    this.destroyed = true
    this.resetFlowRequests()
    this.outputDeviceToken++
    this.invalidateLoads()
    this.clearLoadTimer()
    this.clearStallTimer()
    this.stopLoop()
    document.removeEventListener('visibilitychange', this.onVisibility)
    for (let i = 0; i < this.els.length; i++) this.destroyHls(i)
    for (const el of this.els) {
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    void this.ctx?.close()
    this.ctx = null
    this.spectrumAnalyser = null
    this.soundAnalyser = null
  }

  /* ------------------------------ треки ----------------------------------- */

  private async startActive(autoplay: boolean, prepared = false): Promise<void> {
    const track = this.queue[this.index]
    if (!track) {
      this.playing = false
      this.handlers.onTrackChange(null)
      return
    }
    // Предзагрузка могла умереть, пока слот был неактивен: считаем его
    // пустым до того, как решить, нужен ли новый resolve.
    const request = ++this.activeRequest
    const slot = this.active
    const stale = (): boolean =>
      this.destroyed ||
      request !== this.activeRequest ||
      slot !== this.active ||
      this.queue[this.index]?.id !== track.id
    const activeEl = this.els[this.active]
    if (
      activeEl &&
      this.loadedId[this.active] === track.id &&
      (activeEl.error || activeEl.networkState === HTMLMediaElement.NETWORK_NO_SOURCE)
    ) {
      window.undertow.log('stale preload, reload', { id: track.id })
      this.clearSlot(this.active)
    }
    this.ensureGraph()
    const el = this.els[this.active]
    const ctx = this.ctx!
    // новый трек стартует с нормального темпа/высоты и без среза баса
    this.resetDjState()

    // Пауза могла случиться до этого startActive (toggle при первом запуске
    // очереди): тогда звук не включаем, но трек и слот готовим.
    const wantPlay = () => autoplay && this.playing && !this.destroyed

    this.gains[this.active].gain.cancelScheduledValues(ctx.currentTime)
    this.gains[this.active].gain.setValueAtTime(1, ctx.currentTime)
    this.gains[1 - this.active].gain.cancelScheduledValues(ctx.currentTime)
    this.gains[1 - this.active].gain.setValueAtTime(0, ctx.currentTime)

    if (this.loadedId[this.active] !== track.id) {
      // Пока новый URL резолвится (в подмене это до ~3.5 с), в слоте ещё лежит
      // предыдущий трек — иначе он продолжает звучать, а панель уже показывает
      // следующий. Молчание лучше рассинхрона.
      this.clearSlot(this.active)
      try {
        // после неудавшегося перехода (recoverSwitch) нельзя брать ту же
        // протухшую ссылку из кэша main — просим свежий resolve
        const fresh = this.forceFresh
        this.forceFresh = false
        const stream = await withTimeout(
          window.undertow.resolve(track.id, fresh, track, this.exactTrack === track),
          35_000,
          'источник не ответил'
        )
        if (stale()) return
        const loaded = await this.loadInto(el, slot, stream)
        if (!loaded || stale()) return
        this.loadedId[this.active] = track.id
        this.loadedInfo[this.active] = stream
      } catch (e) {
        // A-15: ошибка resolve раньше оставляла плеер в «играет/грузится» без
        // кнопки повтора. Теперь эмитим корректное состояние и даём retry.
        if (stale()) return
        window.undertow.log('resolve fail', {
          id: track.id,
          err: (e as Error).message.slice(0, 120)
        })
        if (wantPlay() && this.automaticFlow(track)) {
          if (this.noteTrackFailure(track)) await this.next()
          return
        }
        this.setBuffering(false)
        this.playing = false
        this.stopLoop()
        this.emitSnapshot(performance.now(), false)
        const retry = (): void => {
          if (this.destroyed) return
          this.consecutiveFailures = 0
          this.activeAttempts = 0
          this.playing = true
          void this.startActive(true)
        }
        if (String(e).includes('[song-unavailable]') && this.handlers.onSongUnavailable) {
          this.handlers.onSongUnavailable(track)
          return
        }
        this.handlers.onError(`Не удалось получить звук: ${(e as Error).message}`, retry)
        return
      }
    }

    if (!prepared) {
      const position = this.pendingSeek?.id === track.id ? this.pendingSeek.seconds : 0
      if (position > 0) {
        const deadline = performance.now() + 15000
        while (!stale() && !el.error && el.readyState < 1 && performance.now() < deadline)
          await new Promise(resolve => setTimeout(resolve,30))
        if (stale()) return
        if (el.error || el.readyState < 1) {
          this.playing = false
          this.handlers.onError('Не удалось загрузить музыку')
          return
        }
      }
      el.currentTime = position
    }
    this.pendingSeek = null
    this.resetNormGain()
    this.activeAttempts = 0
    if (wantPlay()) this.armLoadTimer(track)
    this.handlers.onTrackChange(this.displayOf(track), wantPlay())

    // подпись качества и сообщение о подмене берём из того, что уже загружено в слот:
    // трек мог быть прогрет заранее (preloadNext), тогда resolve выше не выполнялся
    const info = this.loadedInfo[this.active]
    if (info) {
      this.emitQuality(info)
      this.emitCopy(track)
    }
    this.handlers.onSource(this.sourceOf(info, track), Boolean(info?.fallback))

    if (wantPlay()) {
      await this.ctx?.resume()
      if (stale() || !wantPlay()) return
      if (this.personal && !await this.guardFlowStart(this.index, slot)) return
      if (stale() || !wantPlay()) return
      void el.play().catch((e) => {
        if (!stale() && !playInterrupted(e)) this.handlers.onError(`Не играет: ${(e as Error).message}`)
      })
    }

    void this.preloadNext()
    void this.prewarmAhead()
    this.emitSnapshot(performance.now(), this.playing)
    this.syncLoop()
  }

  private nextIndex(): number | null {
    if (!this.queue.length) return null
    if (this.index + 1 < this.queue.length) return this.index + 1
    return !this.personal && this.repeat === 'all' ? 0 : null
  }

  private clearLoadTimer(): void {
    if (this.loadTimer) {
      clearTimeout(this.loadTimer)
      this.loadTimer = null
    }
  }

  private armLoadTimer(track: Track): void {
    this.clearLoadTimer()
    this.clearStallTimer()
    const id = track.id
    // токен: пауза/смена трека снимают сторож, даже если setTimeout уже в очереди
    const token = ++this.loadToken
    this.loadTimer = setTimeout(() => {
      this.loadTimer = null
      if (
        !watchdogShouldFire({
          token,
          currentToken: this.loadToken,
          playing: this.playing,
          destroyed: this.destroyed,
          retrying: this.retrying,
          trackChanged: this.queue[this.index]?.id !== id
        })
      ) {
        return
      }
      const el = this.els[this.active]
      if (el.readyState >= 2) return
      if (this.activeAttempts < 3) {
        this.activeAttempts += 1
        void this.retryActive(el, track)
      } else {
        window.undertow.log('load timeout, skip', { id, attempts: this.activeAttempts })
        if (!this.noteTrackFailure(track)) return
        this.handlers.onError(`«${track.title}» не загрузился, пропускаю`, () => this.replayTrack(track))
        void this.next()
      }
    }, 8_000)
  }

  /**
   * Сторож уже играющего потока: waiting/stalled в середине трека не должны
   * оставлять плеер в «buffering» навсегда без retry или пропуска.
   */
  private noteBuffering(i: number): void {
    if (i !== this.active || !this.playing) return
    this.setBuffering(true)
    if (this.loadTimer || this.stallTimer) return
    const track = this.queue[this.index]
    if (track) this.armStallTimer(track)
  }

  private armStallTimer(track: Track): void {
    this.clearStallTimer()
    const id = track.id
    const token = ++this.stallToken
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null
      if (this.destroyed || this.retrying || this.switching || !this.playing) return
      if (token !== this.stallToken || this.queue[this.index]?.id !== id) return
      const el = this.els[this.active]
      if (!el) return
      if (el.readyState >= 3 || el.ended) {
        if (el.readyState >= 3) this.setBuffering(false)
        return
      }
      this.clearLoadTimer()
      const maxAttempts = track.provider === 'youtube' ? 3 : 2
      if (this.activeAttempts < maxAttempts) {
        this.activeAttempts += 1
        void this.retryActive(el, track)
        return
      }
      window.undertow.log('stall timeout, skip', { id, attempts: this.activeAttempts })
      if (!this.noteTrackFailure(track)) return
      this.handlers.onError(`«${track.title}» завис — пропускаю`, () => this.replayTrack(track))
      void this.next()
    }, 8_000)
  }

  private clearStallTimer(): void {
    this.stallToken += 1
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
  }

  /** Повторить упавший трек, даже если ошибка уже успела перелистнуть очередь. */
  private replayTrack(track: Track | null): void {
    if (this.destroyed || !track) return
    const at = this.queue.findIndex((t) => t.id === track.id)
    if (at < 0) return
    this.playing = true
    this.activeAttempts = 0
    this.consecutiveFailures = 0
    this.forceFresh = true
    if (at === this.index) {
      const el = this.els[this.active]
      if (el?.src) void this.retryActive(el, track)
      else void this.startActive(true)
      return
    }
    void this.hardSwitch(at)
  }

  /**
   * Перезапрос потока после ошибки элемента. Свежий resolve нужен потому,
   * что googlevideo-URL живёт ограниченное время, а редирект может увести
   * на конкретный rr-хост, который сейчас недоступен.
   */
  private async retryActive(el: HTMLAudioElement, track: Track): Promise<void> {
    window.undertow.log('retry start', track.id)
    this.retrying = true
    this.clearLoadTimer()
    this.clearStallTimer()
    // A-02: resolve может идти до 35 секунд — за это время пользователь мог
    // поставить паузу, сменить трек или очередь. Фиксируем токен и проверяем
    // его перед play(): иначе звук включался «на паузе», а флаг retrying
    // залипал, глуша ошибки и watchdog всех следующих треков.
    const token = this.switchToken
    const stillWanted = (): boolean =>
      retryShouldApply({
        destroyed: this.destroyed,
        playing: this.playing,
        token,
        currentToken: this.switchToken,
        trackId: track.id,
        currentId: this.queue[this.index]?.id ?? null
      })
    // Ошибка может случиться в середине/конце трека. Запоминаем позицию до
    // сброса src, иначе retry всегда начинал бы с 0:00.
    const actual = this.loadedInfo[this.active]?.actualTrack
    const resumeAt = Number.isFinite(el.currentTime) && el.currentTime > 1 ? el.currentTime : 0
    try {
      const stream = await withTimeout(
        window.undertow.resolve(actual?.id ?? track.id, true, actual ?? track, Boolean(actual) || this.exactTrack === track),
        35_000,
        'источник не ответил'
      )
      if (!stillWanted()) return
      window.undertow.log('retry ok', { id: track.id, mime: stream.mime })
      const loaded = await this.loadInto(el, this.active, stream)
      if (!loaded || !stillWanted()) return
      this.loadedId[this.active] = track.id
      this.loadedInfo[this.active] = stream
      this.emitQuality(stream)
      this.emitCopy(track)

      // Слушатели снимаются и при срабатывании, и по таймауту гонки ниже:
      // иначе stale-замыкания накапливались на элементе после каждого ретрая.
      let detachSeek: (() => void) | null = null
      let seekDone: Promise<void> = Promise.resolve()
      if (resumeAt > 1) {
        let resolveSeek: (() => void) | null = null
        seekDone = new Promise<void>((r) => {
          resolveSeek = r
        })
        const seek = (): void => {
          detachSeek?.()
          if (this.destroyed || this.queue[this.index]?.id !== track.id) return
          try {
            const end = Number.isFinite(el.duration) && el.duration > 0 ? el.duration - 0.5 : resumeAt
            el.currentTime = Math.max(0, Math.min(resumeAt, end))
            window.undertow.log('retry resume', { id: track.id, at: Math.round(el.currentTime) })
          } catch {
            /* метаданные ещё не готовы — сработает canplay */
          }
          resolveSeek?.()
        }
        const detach = (): void => {
          el.removeEventListener('loadedmetadata', seek)
          el.removeEventListener('canplay', seek)
        }
        detachSeek = detach
        if (el.readyState >= 1) seek()
        else {
          el.addEventListener('loadedmetadata', seek)
          el.addEventListener('canplay', seek)
        }
      }

      await this.ctx?.resume()
      // Даём новому src подняться и перескочить на прежнюю позицию, затем
      // запускаем. Если метаданные не пришли за 1,2 с — не блокируем playback.
      if (resumeAt > 1) {
        await Promise.race([seekDone, new Promise((r) => setTimeout(r, 1200))])
        detachSeek?.()
      }
      // перед play — полная проверка актуальности (пауза/токен/id трека)
      if (!stillWanted()) return
      if (this.personal && !await this.guardFlowStart(this.index, this.active)) return
      if (!stillWanted()) return
      void el.play().catch((e) => {
        if (stillWanted() && !playInterrupted(e)) this.handlers.onError(`Не играет: ${(e as Error).message}`)
      })
      // даём элементу проглотить события от старого src, прежде чем снова
      // слушать ошибки — иначе один сбой съедает все три попытки
      await new Promise((r) => setTimeout(r, 500))
    } catch (e) {
      window.undertow.log('retry FAIL', { id: track.id, err: (e as Error).message })
      // устаревший ретрай не должен ни тостить, ни листать чужой трек
      if (!stillWanted()) return
      if (!this.automaticFlow(track) && String(e).includes('[song-unavailable]') && this.handlers.onSongUnavailable) {
        this.playing = false
        this.handlers.onFailure?.(track)
        this.finishListening()
        this.stopLoop()
        this.clearSlot(this.active)
        this.emitSnapshot(performance.now(), false)
        this.handlers.onSongUnavailable(track)
        return
      }
      if (!this.noteTrackFailure(track)) return
      this.handlers.onError(`«${track.title}»: ${(e as Error).message}`, () => this.replayTrack(track))
      void this.next()
      return
    } finally {
      // При переключении флаг уже принадлежит новой попытке.
      if (token === this.switchToken) this.retrying = false
    }
    if (!stillWanted()) return
    this.armLoadTimer(track)
    this.syncLoop()
    // прогресс/позиция должны обновиться и после ретрая — их читает SMTC/Discord
    this.emitSnapshot(performance.now(), this.playing)
  }

  private automaticFlow(track: Track): boolean {
    return this.personal && !this.fixedSlots.has(track.id) && this.manualTarget !== track.id
  }

  /**
   * Учитывает очередной не заигравший трек (A-16).
   *
   * Возвращает false, когда серия неудач превысила лимит: тогда движок сам
   * останавливается и показывает один общий тост вместо бесконечного
   * error → next → error по кругу при repeat='all'.
   */
  private noteTrackFailure(track: Track | null, actual = this.loadedInfo[this.active]?.actualTrack): boolean {
    if(track) this.handlers.onFailure?.(track)
    if (track && actual && !this.automaticFlow(track) && this.handlers.onSongUnavailable) {
      this.playing = false
      this.finishListening()
      this.stopLoop()
      this.clearSlot(this.active)
      this.emitSnapshot(performance.now(), false)
      void window.undertow.songUnavailable(actual.id).catch(() => undefined)
      this.handlers.onSongUnavailable(track)
      return false
    }
    this.consecutiveFailures += 1
    if (this.consecutiveFailures <= 2) return true
    window.undertow.log('source unavailable', {
      failures: this.consecutiveFailures,
      id: track?.id ?? null
    })
    this.playing = false
    this.stopLoop()
    this.clearLoadTimer()
    this.clearStallTimer()
    this.setBuffering(false)
    this.emitSnapshot(performance.now(), false)
    const retry = (): void => {
      if (this.destroyed) return
      this.consecutiveFailures = 0
      this.activeAttempts = 0
      this.playing = true
      void this.startActive(true)
    }
    this.handlers.onError(
      'Источник недоступен: несколько треков подряд не заиграли. Попробуйте ещё раз.',
      retry
    )
    return false
  }

  private async restartCurrent(): Promise<void> {
    const el = this.els[this.active]
    if (!el.src) return
    this.switchToken++
    this.finishListening()
    this.switching = false
    this.playing = true
    this.resetDjState()
    this.resetNormGain()
    el.currentTime = 0
    void this.ctx?.resume()
    if (this.personal && !await this.guardFlowStart(this.index, this.active)) return
    void el.play().catch((e) => {
      if (!playInterrupted(e)) this.handlers.onError(`Не играет: ${(e as Error).message}`)
    })
    void this.preloadNext()
    this.syncLoop()
  }

  /**
   * Готовит ссылки на 2–3 трека вперёд. Сам следующий трек уже загружен в
   * аудио-слот, а здесь параллельно прогреваются URL для дальнейших стыков:
   * к моменту перехода resolve отдаёт готовый поток без сетевой паузы.
   */
  private async prewarmAhead(): Promise<void> {
    const token = this.preloadToken
    const targets: Track[] = []
    const seen = new Set<string>()
    let at = this.index
    for (let step = 0; step < 3; step++) {
      if (at + 1 < this.queue.length) at += 1
      else if (!this.personal && this.repeat === 'all' && this.queue.length > 0) at = 0
      else break
      // step 0 — это nextIndex(), его уже грузит preloadNext; греем 2–3 вперёд.
      if (step < 1) {
        const nextTrack = this.queue[at]
        if (nextTrack) seen.add(nextTrack.id)
        continue
      }
      const target = this.queue[at]
      if (!target || target.id === this.queue[this.index]?.id || seen.has(target.id)) continue
      seen.add(target.id)
      targets.push(target)
    }
    const valid = targets.filter(() => !this.destroyed && token === this.preloadToken)
    await Promise.all(valid.map((target) => window.undertow.prewarm(target).catch(() => undefined)))
  }

  private async preloadNext(): Promise<void> {
    const token = ++this.preloadToken
    if (!this.ctx || this.destroyed || this.switching) return
    const target = this.nextIndex()
    if (target === null || target === this.index) return
    const next = this.queue[target]
    if (!next) return
    const slot = 1 - this.active
    const stale = (): boolean =>
      this.destroyed ||
      slot === this.active ||
      token !== this.preloadToken ||
      this.nextIndex() !== target ||
      this.queue[target]?.id !== next.id
    const el = this.els[slot]
    if (this.loadedId[slot] === next.id) {
      // трек уже прогрет с прошлого раза — сетку для DJ всё равно досчитаем
      const url = this.loadedInfo[slot]?.url
      if (this.opts.dj && url) void ensureBeatGrid(next.id, url).catch(() => undefined)
      return
    }
    try {
      const stream = await window.undertow.resolve(next.id, false, next, next === this.exactTrack)
      if (stale() || this.loadedId[slot] === next.id) return
      this.clearSlot(slot)
      const loaded = await this.loadInto(el, slot, stream)
      if (!loaded || stale()) return
      if (this.loadedId[slot] === next.id) return
      this.loadedId[slot] = next.id
      this.loadedInfo[slot] = stream
      // DJ-режим: сетка следующего нужна к моменту стыка. Считаем в фоне и
      // никогда не ждём — предзагрузка звука важнее анализа.
      if (this.opts.dj) void ensureBeatGrid(next.id, stream.url).catch(() => undefined)
    } catch {
      // не критично: если прогрев не удался, resolve повторится при переключении
    }
  }

  /**
   * Сообщает, какая именно копия играет. Основной заголовок в плеере остаётся
   * названием трека из очереди: сердечко лайка относится к записи в библиотеке,
   * и если бы заголовок подменялся на название копии, выглядело бы так, будто
   * лайк горит у трека, которого в библиотеке нет.
   */
  private emitCopy(track: Track): void {
    const info = this.loadedInfo[this.active]
    // вариант выбран вручную: он и есть главный трек, оригинал уходит подпись
    if (info?.variant) {
      this.handlers.onCopy(
        `оригинал: ${track.title} — ${track.artist}`,
        'variant',
        false,
        info.fallbackMatched?.title ?? null
      )
      return
    }
    if (info?.fallbackMatched) {
      this.handlers.onCopy(
        `копия: ${info.fallbackMatched.title}`,
        'fallback',
        Boolean(info.fallbackApprox),
        info.fallbackMatched.title
      )
      return
    }
    this.handlers.onCopy(null, 'fallback', false, null)
  }

  /**
   * Трек, с которым работает интерфейс. Для выбранного вручную варианта это
   * отдельная запись `yt:<videoId>`: его можно лайкнуть, и сердечко будет
   * относиться именно к копии, а не к оригиналу из Яндекса.
   */
  private displayOf(track: Track, slot: number = this.active): Track {
    const info = this.loadedInfo[slot]
    if (info?.actualTrack) return info.actualTrack
    if (!info?.variant || !info.variantVideoId) return track
    return {
      ...track,
      id: `yt:${info.variantVideoId}`,
      provider: 'youtube',
      title: info.fallbackMatched?.title ?? track.title
    }
  }

  /** Трек из очереди на текущей позиции — без подмены на вариант. */
  queueTrack(): Track | null {
    return this.queue[this.index] ?? null
  }

  /** Полностью освобождает слот: тишина, никакого старого src. */
  private clearSlot(i: number): void {
    const el = this.els[i]
    if (!el) return
    if (i === this.active) {
      this.clearLoadTimer()
      this.clearStallTimer()
      this.setBuffering(false)
    }
    el.pause()
    this.destroyHls(i)
    el.removeAttribute('src')
    el.load()
    this.loadedId[i] = null
    this.loadedInfo[i] = null
    if (i === this.active) this.resetAudioInfo()
    // освобождённый слот не должен хранить DJ-настройки: при следующей
    // предзагрузке трек стартовал бы с чужим темпом или срезанным басом
    this.resetDjElement(el)
    const bass = this.slotBass[i]
    const ctx = this.ctx
    if (bass && ctx) {
      const now = ctx.currentTime
      bass.gain.cancelScheduledValues(now)
      bass.gain.setValueAtTime(0, now)
    }
  }

  private emitQuality({ mime, bitrateKbps, codec }: ResolvedStream): void {
    const meta = describeMime(mime, codec)
    const main = meta.codec ?? meta.container ?? 'аудио'
    const label = bitrateKbps ? `${main} ${bitrateKbps}` : main
    this.lastQuality = label
    this.handlers.onQuality(label)
    this.emitAudioInfo()
  }

  private resetAudioInfo(): void {
    if (this.lastQuality !== null) {
      this.lastQuality = null
      this.handlers.onQuality(null)
    }
    this.emitAudioInfo()
  }
  /**
   * Источник звука для значка в плеере: сначала то, что реально пришло от
   * провайдера, иначе — провайдер трека из очереди. Один расчёт на все точки
   * (старт трека, ретрай, автопереход), чтобы они не расходились.
   */
  private sourceOf(
    info: ResolvedStream | null,
    track: Track | null
  ): 'yandex' | 'youtube' | 'local' | 'soundcloud' {
    if (info?.source) return info.source
    if (info?.actualTrack) return info.actualTrack.provider
    if (info?.fallback || info?.variant) return 'youtube'
    if (track?.provider === 'yandex') return 'yandex'
    if (track?.provider === 'soundcloud') return 'soundcloud'
    return 'youtube'
  }

  /* --------------------------- переключения -------------------------------- */

  /** Ручное переключение: короткое затухание, без ожидания конца трека. */
  private async hardSwitch(targetIndex: number, manual = false): Promise<void> {
    if (targetIndex < 0 || targetIndex >= this.queue.length) return
    this.invalidateLoads()
    if (manual) this.manualTarget = this.queue[targetIndex]?.id
    if (!this.ctx && !this.playing) {
      this.index = targetIndex
      this.emitQueue()
      this.handlers.onTrackChange(this.queue[this.index], false)
      this.emitSnapshot()
      return
    }
    this.ensureGraph()
    // отложенное переключение предыдущего трека больше не должно срабатывать
    const token = ++this.switchToken
    this.switching = true
    // ручной переход отменяет DJ-подгонку: следующий трек стартует с нормы
    this.resetDjState()
    const old = asSlot(this.active)
    const ctx = this.ctx
    if (ctx) {
      const now = ctx.currentTime
      const targets = steadyGainTargets(otherSlot(old))
      this.gains[old].gain.cancelScheduledValues(now)
      this.gains[old].gain.setValueAtTime(this.gains[old].gain.value, now)
      this.gains[old].gain.setTargetAtTime(targets[old] ?? 0, now, 0.01)
    }
    // Мгновенный pause() обрывал затухание 10 мс — слышимый щелчок. Ждём 80 мс,
    // но под токеном: при быстром A→B→A этот таймер не должен глушить слот,
    // который уже снова стал активным.
    this.cancelFadePause()
    const oldEl = this.els[old]
    this.fadePauseTimer = setTimeout(() => {
      this.fadePauseTimer = null
      if (this.destroyed || token !== this.switchToken) return
      // слот снова активен (вернулись на него быстрым переключением) — не глушим
      if (this.active === old) return
      oldEl?.pause()
    }, 80)
    this.active = otherSlot(old)
    this.index = targetIndex
    this.switching = false
    // ручной переход меняет текущую позицию — панель очереди должна это видеть
    this.emitQueue()
    await this.startActive(this.playing)
  }

  /** Стык без паузы: следующий трек уже прогружен, стартуем его заранее. */
  private async gaplessSwitch(): Promise<void> {
    if (this.switching) return
    this.switching = true
    const token = ++this.switchToken
    const ctx = this.ctx!
    const other = 1 - this.active
    const el = this.els[other]

    // В соседнем слоте может лежать устаревший трек (или ничего): проверяем,
    // что это ровно следующий по очереди, иначе играл бы предыдущий.
    const target = this.nextIndex()
    if (target === null || target === this.index) {
      this.switching = false
      return
    }
    if (!el.src || el.error || this.loadedId[other] !== this.queue[target]?.id) {
      this.switching = false
      await this.hardSwitch(target)
      return
    }

    if (this.personal && !await this.guardFlowStart(target, other)) return
    try {
      if (el.currentTime !== 0) el.currentTime = 0
      await withTimeout(el.play(), 8000, 'Не удалось начать следующий трек')
    } catch {
      if (this.destroyed || token !== this.switchToken || !this.playing) return
      this.switching = false
      await this.hardSwitch(target)
      return
    }
    // пауза/ручной переход за время await: кривые уже не нужны
    if (this.destroyed || token !== this.switchToken || !this.playing) {
      if (token === this.switchToken) {
        el.pause()
        this.switching = false
      }
      return
    }

    const now = ctx.currentTime
    this.gains[other].gain.cancelScheduledValues(now)
    this.gains[other].gain.setValueAtTime(this.gains[other].gain.value, now)
    this.gains[other].gain.linearRampToValueAtTime(1, now + 0.02)
    this.gains[this.active].gain.cancelScheduledValues(now)
    this.gains[this.active].gain.setValueAtTime(this.gains[this.active].gain.value, now)
    this.gains[this.active].gain.linearRampToValueAtTime(0, now + 0.02)

    this.commitSwitch(120, token, target)
  }

  /** Кроссфейд по равномощной кривой (обычный режим, без DJ-подгонки). */
  private async beginCrossfade(remain: number, seconds: number): Promise<void> {
    if (this.switching) return
    this.switching = true
    // обычный стык не должен нести на себе бас-своп/темп прошлого DJ-перехода
    this.resetDjState()
    const token = ++this.switchToken
    const ctx = this.ctx!
    const other = 1 - this.active
    const el = this.els[other]

    const target = this.nextIndex()
    if (target === null || target === this.index) {
      this.switching = false
      return
    }
    if (!el.src || el.error || this.loadedId[other] !== this.queue[target]?.id) {
      this.switching = false
      await this.hardSwitch(target)
      return
    }
    if (this.personal && !await this.guardFlowStart(target, other)) return
    try {
      if (el.currentTime !== 0) el.currentTime = 0
      await withTimeout(el.play(), 8000, 'Не удалось начать следующий трек')
    } catch {
      if (this.destroyed || token !== this.switchToken || !this.playing) return
      this.switching = false
      await this.hardSwitch(target)
      return
    }
    // пока ждали play(), могли поставить паузу или переключить трек вручную:
    // тогда новые кривые и commitSwitch уже не нужны
    if (this.destroyed || token !== this.switchToken || !this.playing) {
      if (token === this.switchToken) {
        el.pause()
        this.switching = false
      }
      return
    }

    const dur = Math.max(0.25, Math.min(seconds, remain))
    const { fadeOut, fadeIn } = crossfadeCurves()

    const now = ctx.currentTime
    this.gains[this.active].gain.cancelScheduledValues(now)
    this.gains[this.active].gain.setValueAtTime(1, now)
    this.gains[this.active].gain.setValueCurveAtTime(fadeOut, now, dur)

    this.gains[other].gain.cancelScheduledValues(now)
    this.gains[other].gain.setValueAtTime(0, now)
    this.gains[other].gain.setValueCurveAtTime(fadeIn, now, dur)

    this.commitSwitch(dur * 1000 + 40, token, target)
  }

  /**
   * DJ-стык (идея 12).
   *
   * Если для текущего и входящего посчитаны бит-сетки: подгоняем темп входящего
   * под текущий (`syncRate`), ставим его на свою первую сильную долю, ждём
   * ближайшую долю текущего трека и сводим равномощными кривыми с бас-свопом.
   * Сеток нет — честно откатываемся на обычный кроссфейд и сообщаем 'fallback'.
   */
  private async beginDjCrossfade(remain: number): Promise<void> {
    if (this.switching) return
    const ctx = this.ctx
    if (!ctx) return
    const target = this.nextIndex()
    if (target === null || target === this.index) return
    const cur = this.queue[this.index]
    const inc = this.queue[target]
    const other = otherSlot(asSlot(this.active))
    const el = this.els[other]
    const curGrid = cur ? cachedBeatGrid(cur.id) : null
    const incGrid = inc ? cachedBeatGrid(inc.id) : null
    const preloaded = Boolean(el && el.src && !el.error && inc && this.loadedId[other] === inc.id)
    if (!curGrid || !incGrid || !cur || !inc || !preloaded) {
      // сетки ещё считаются или вход не прогрет: обычный стык, один разговор с UI
      this.handlers.onDj?.({ state: 'fallback' })
      const preset = DJ_PRESETS[normalizeDjIntensity(this.opts.djIntensity)]
      const seconds = Math.max(this.opts.crossfadeSec, preset.crossfadeSec)
      await this.beginCrossfade(remain, seconds)
      return
    }

    const intensity = normalizeDjIntensity(this.opts.djIntensity)
    const preset = DJ_PRESETS[intensity]
    const dur = djCrossfadeSec(intensity, remain)
    // окно из ontimeupdate может открыться раньше длины стыка (если обычный
    // crossfadeSec длиннее пресета): стартуем так, чтобы стык кончился ровно
    // к концу трека, а не оставил хвост тишины. Никакого состояния не трогаем:
    // следующий тик цикла придёт с меньшим remain.
    if (remain > dur + 0.5) return
    this.switching = true
    const token = ++this.switchToken
    const currentEl = this.els[this.active]
    const rate = Math.max(DJ_MIN_RATE, Math.min(DJ_MAX_RATE, syncRate(curGrid.bpm, incGrid.bpm, intensity)))

    // прошлый хвост бас-свопа мог не успеть вернуться в 0 — начинаем с чистой полки
    this.resetSlotBass(false)
    this.applyDjTempo(el, rate)
    // входящий стартует со своей первой сильной доли: если его сетка начинается
    // не с 0, без этого удары двух треков не совпадут
    try {
      el.currentTime = el.readyState >= 1 ? incGrid.offset : 0
    } catch {
      /* метаданные ещё не готовы — останется 0 */
    }

    // ждём ближайшую долю текущего трека, только если она совсем рядом:
    // ждать дольше — значит заметно отложить начало стыка
    const boundary = currentEl ? beatBoundary(curGrid, currentEl.currentTime) : null
    const waitSec =
      boundary && boundary.nextBeatIn > 0 && boundary.nextBeatIn < DJ_BEAT_SNAP_SEC ? boundary.nextBeatIn : 0
    if (waitSec > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitSec * 1000))
      // пауза/ручной переход за время ожидания: входящий не запускаем
      if (this.destroyed || token !== this.switchToken || !this.playing) {
        if (token !== this.switchToken || this.destroyed) return
        this.switching = false
        this.resetDjElement(el)
        this.resetSlotBass(false)
        return
      }
    }

    if (this.personal && !await this.guardFlowStart(target, other)) return
    try {
      await withTimeout(el.play(), 8000, 'Не удалось начать следующий трек')
    } catch {
      if (this.destroyed || token !== this.switchToken || !this.playing) return
      this.switching = false
      this.resetDjElement(el)
      this.resetSlotBass(false)
      await this.hardSwitch(target)
      return
    }
    // та же проверка, что в beginCrossfade: после await могли поставить паузу
    if (this.destroyed || token !== this.switchToken) return
    if (!this.playing) {
      el.pause()
      this.switching = false
      this.resetDjElement(el)
      this.resetSlotBass(false)
      return
    }

    const { fadeOut, fadeIn } = crossfadeCurves()
    const now = ctx.currentTime

    this.gains[this.active].gain.cancelScheduledValues(now)
    this.gains[this.active].gain.setValueAtTime(1, now)
    this.gains[this.active].gain.setValueCurveAtTime(fadeOut, now, dur)

    this.gains[other].gain.cancelScheduledValues(now)
    this.gains[other].gain.setValueAtTime(0, now)
    this.gains[other].gain.setValueCurveAtTime(fadeIn, now, dur)

    this.swapBass(now, dur, preset.bassDb)

    this.handlers.onDj?.({
      state: 'synced',
      currentBpm: Math.round(curGrid.bpm),
      incomingBpm: Math.round(incGrid.bpm),
      rate
    })

    // Панель переключаем в середине бленда: новый трек уже слышен, а хвост
    // кроссфейда доигрывает. Раньше UI ждал конца фейда и «отставал» на 5–7 с.
    const commitMs = Math.max(300, dur * 1000 * 0.55)
    this.commitSwitch(commitMs, token, target, { keepFadeSec: Math.max(0, dur - commitMs / 1000) })
    // после коммита возвращаем темп входящего к 1.0 и обнуляем фильтры баса
    this.scheduleDjSettle(dur, token, other, inc.id, rate, preset.rateRestoreSec)
  }

  /**
   * Завершение DJ-стыка после коммита: бас-фильтры — в 0, темп входящего
   * плавно возвращается к 1.0 за `restoreSec`, затем возвращается высота голоса.
   */
  private scheduleDjSettle(
    dur: number,
    token: number,
    incomingSlot: Slot,
    incomingId: string,
    rate: number,
    restoreSec: number
  ): void {
    setTimeout(
      () => {
        if (this.destroyed || token !== this.switchToken) return
        this.resetSlotBass(true)
        const el = this.els[incomingSlot]
        if (!el || this.loadedId[incomingSlot] !== incomingId) return
        this.restoreDjRate(el, incomingSlot, incomingId, rate, restoreSec)
      },
      Math.max(0, dur * 1000 + 40)
    )
  }

  /** Плавный возврат playbackRate к 1.0 шагами по rateRamp. */
  private restoreDjRate(el: HTMLAudioElement, slot: Slot, id: string, from: number, seconds: number): void {
    if (!Number.isFinite(from) || !Number.isFinite(seconds) || Math.abs(from - 1) < 0.0005) {
      this.resetDjElement(el)
      return
    }
    const steps = Math.max(2, Math.round((seconds * 1000) / DJ_RATE_STEP_MS))
    const ramp = rateRamp(from, steps)
    let index = 1
    const tick = (): void => {
      if (this.destroyed) return
      // слот переиспользовали под другой трек — чужие настройки не трогаем
      if (this.loadedId[slot] !== id) return
      // пауза/остановка: темп уже сброшен, дальше «подкручивать» нечего
      if (!this.playing || el.paused) {
        this.resetDjElement(el)
        return
      }
      if (index >= ramp.length) {
        this.resetDjElement(el)
        return
      }
      try {
        el.playbackRate = Math.max(DJ_MIN_RATE, Math.min(DJ_MAX_RATE, ramp[index]))
      } catch {
        return
      }
      index += 1
      setTimeout(tick, DJ_RATE_STEP_MS)
    }
    setTimeout(tick, DJ_RATE_STEP_MS)
  }

  private commitSwitch(
    delayMs: number,
    token: number,
    target: number,
    options: { keepFadeSec?: number } = {}
  ): void {
    const expected = this.queue[target]?.id ?? null
    setTimeout(() => {
      // решение «коммитить или нет» — в switch.ts: это ровно тот набор
      // условий, который забывали проверять при паузе посреди кроссфейда.
      const actualId = this.queue[target]?.id ?? null
      const old = asSlot(this.active)
      const incoming = otherSlot(old)
      const inEl = this.els[incoming]
      const action = commitAction({
        token,
        currentToken: this.switchToken,
        playing: this.playing,
        destroyed: this.destroyed,
        expectedId: expected,
        actualId,
        incoming: {
          loadedId: this.loadedId[incoming],
          error: Boolean(inEl?.error),
          readyState: inEl?.readyState ?? 0,
          paused: inEl ? inEl.paused : true
        }
      })
      if (action === 'skip') {
        // пауза/новый переход уже сами сбросили switching; это страховка от
        // залипания, из-за которого `ended` больше не обрабатывался вовсе
        if (token === this.switchToken) this.switching = false
        return
      }
      if (action === 'recover') {
        // «включать» мёртвый входящий слот нельзя: пересобираем переход
        this.recoverSwitch(target, expected)
        return
      }
      this.invalidateLoads()
      this.active = incoming
      this.index = target
      // Переход состоялся: дальше цикл снова свободен искать следующий стык, а
      // `ended` снова обрабатывается. Без сброса флага после первого кроссфейда
      // движок навсегда считал, что переход идёт, и следующий трек не включался.
      this.switching = false
      // A-12: новый трек — новый счётчик авто-попыток и свежие данные о
      // кодеке/источнике; без этого чип показывал предыдущий трек, а
      // оставшиеся попытки старого трека сокращали ретраи нового.
      this.activeAttempts = 0
      const ctx = this.ctx
      const keepFade = Math.max(0, options.keepFadeSec ?? 0)
      if (ctx && keepFade === 0) {
        // обычный стык: кривые уже отработали — фиксируем конечные громкости
        this.gains[this.active].gain.cancelScheduledValues(ctx.currentTime)
        this.gains[this.active].gain.setValueAtTime(1, ctx.currentTime)
        this.gains[old].gain.cancelScheduledValues(ctx.currentTime)
        this.gains[old].gain.setValueAtTime(0, ctx.currentTime)
      }
      const shown = this.queue[this.index]
      const info = this.loadedInfo[this.active]
      if (info) {
        this.emitQuality(info)
        this.handlers.onSource(this.sourceOf(info, shown ?? null), Boolean(info.fallback))
      } else {
        this.handlers.onSource(this.sourceOf(null, shown ?? null), false)
      }
      this.handlers.onTrackChange(shown ? this.displayOf(shown) : null)
      if (shown) this.emitCopy(shown)
      // The main process validates flowPlayed against its current queue row.
      // The queue IPC must arrive first, just as it does for a hard switch.
      this.emitQueue()
      this.noteStarted()
      this.sampleSound()
      // прогресс/позиция для SMTC и Discord не должны ждать следующего тика
      this.emitSnapshot(performance.now(), this.playing)
      // DJ-стык коммитим в середине бленда: панель показывает новый трек уже
      // тогда, когда он слышен, а хвост кроссфейда доигрывает своими кривыми.
      // Поэтому старый слот не трогаем и следующий не прогреваем до конца
      // фейда — иначе смена src обрывала бы затухание.
      const finishOld = (): void => {
        if (this.destroyed || token !== this.switchToken) return
        if (this.active !== incoming) return
        void this.preloadNext()
        if (this.nextIndex() === null) {
          // следующий слот больше не нужен — освобождаем его полностью,
          // а не только метаданные: иначе проигравший элемент доигрывал
          // трек в фоне (слышно на громких кодеках и мешает preloadNext).
          this.clearSlot(old)
        } else if (
          shouldPauseLoser({
            token,
            currentToken: this.switchToken,
            destroyed: this.destroyed,
            active: this.active,
            loser: old
          })
        ) {
          // дальше идёт обычный трек — проигравший слот должен замолчать,
          // но его src остаётся для проверки loadedId в preloadNext
          this.els[old]?.pause()
        }
      }
      if (keepFade > 0) setTimeout(finishOld, keepFade * 1000 + 60)
      else finishOld()
    }, delayMs)
  }

  /**
   * Пересобрать несостоявшийся автопереход: не «включаем» мёртвый слот, а идём
   * обычным путём (hardSwitch → startActive со свежим resolve и play()).
   *
   * Вызывается только пока воспроизведение активно и токен актуален, поэтому
   * не мешает паузе и ручным переключениям. Заодно снимает `switching`, чтобы
   * `ended` снова обрабатывался (раньше пропущенный коммит залипал навсегда).
   */
  private recoverSwitch(target: number, expectedId: string | null): void {
    this.switching = false
    this.cancelFadePause()
    const at = expectedId === null ? -1 : this.queue.findIndex((t) => t.id === expectedId)
    const nextAt = at >= 0 ? at : this.nextIndex()
    if (nextAt === null || nextAt === this.index) {
      // переходить некуда: очередь кончилась или сдвинулась под ногами
      if (this.personal && this.els[this.active]?.ended) this.waitForFlow()
      else if (this.els[this.active]?.paused) {
        this.playing = false
        this.stopLoop()
        this.emitSnapshot(performance.now(), false)
      }
      return
    }
    window.undertow.log('commit recover', { target: nextAt, expected: expectedId })
    // поток мог протухнуть (googlevideo/rr, TTL Яндекса) — берём свежую ссылку
    this.forceFresh = true
    void this.hardSwitch(Math.min(nextAt, this.queue.length - 1))
  }

  private onElementEnded(i: number): void {
    if (i !== this.active || this.waitingForFlow || !this.playing) return
    if (this.switching) return
    if (this.repeat === 'one' || (!this.personal && this.repeat === 'all' && this.queue.length === 1)) {
      void this.restartCurrent()
      return
    }
    if (this.nextIndex() !== null) {
      void this.gaplessSwitch()
    } else if (this.personal) {
      this.waitForFlow()
    } else {
      this.playing = false
      this.emitSnapshot(performance.now(), false)
      this.finishListening()
      this.stopLoop()
    }
  }

  /* ------------------------------ цикл ------------------------------------ */

  private loop(): void {
    this.raf = 0
    this.timer = null
    if (this.destroyed) return
    const el = this.els[this.active]
    if (!el) {
      this.syncLoop()
      return
    }

    const now = performance.now()
    // RMS читаем не чаще ~11 раз в секунду: на слух нормализация всё равно
    // сглажена, а 60 замеров по 2048 сэмплов каждый кадр — лишняя нагрузка.
    if (el.src && this.playing && now - this.lastNormalize >= 150) {
      this.lastNormalize = now
      this.applyNormalization()
    }

    const duration = Number.isFinite(el.duration) ? el.duration : (this.queue[this.index]?.durationSec ?? 0)
    const remain = duration - el.currentTime

    const upcoming = this.nextIndex()
    if (
      !this.switching &&
      this.repeat !== 'one' &&
      upcoming !== null &&
      upcoming !== this.index &&
      el.src &&
      this.playing
    ) {
      if (this.opts.dj) {
        // DJ-стык стартует раньше обычного кроссфейда: сетки 6/10/14 с — это
        // окно, в котором ещё можно выровнять темп и фазу, а не просто затушить.
        const xf = Math.max(this.opts.crossfadeSec, this.djCrossfadeTarget())
        if (remain > 0 && remain <= xf) void this.beginDjCrossfade(remain)
      } else {
        const xf = this.opts.crossfadeSec
        if (xf > 0) {
          if (remain > 0 && remain <= xf) void this.beginCrossfade(remain, xf)
        } else if (remain > 0 && remain <= 0.16) {
          void this.gaplessSwitch()
        }
      }
    }

    // в фоне интерфейс не виден, поэтому незачем будить React 10 раз в секунду
    if (now - this.lastEmit > (document.hidden ? 800 : 100)) this.emitSnapshot(now)
    this.checkActivePlayback(now)
    if (this.playing) this.scheduleNext()
  }

  private emitSnapshot(now = performance.now(), playing = this.playing): void {
    this.lastEmit = now
    const el = this.els[this.active]
    const duration =
      el && Number.isFinite(el.duration) ? el.duration : (this.queue[this.index]?.durationSec ?? 0)
    this.listenedSeconds()
    const time = el?.src ? el.currentTime || 0 : (this.pendingSeek?.seconds ?? 0)
    this.handlers.onSnapshot({
      playing,
      time,
      duration,
      rms: playing ? this.rms : 0,
      gainDb: this.normDb,
      trackId: this.loadedInfo[this.active]?.actualTrack?.id ?? this.queue[this.index]?.id ?? null,
      buffering: playing && this.buffering
    })
  }

  private scheduleNext(): void {
    if (this.destroyed || !this.playing || this.waitingForFlow || this.raf || this.timer) return
    // Обычный трек не требует 60 кадров в секунду: прогресс и нормализация
    // обновляются 10 раз в секунду. rAF включаем только у стыка/кроссфейда,
    // где важна точность до кадра. В скрытом окне rAF не тикает — там
    // остаёмся на таймере, иначе DJ-стык в фоне не успевал начаться вовсе.
    if (this.needsFastLoop() && !document.hidden) this.raf = requestAnimationFrame(this.loop)
    else this.timer = setTimeout(this.loop, document.hidden ? 120 : 100)
  }

  /** Целевая длина DJ-стыка для текущей силы подгонки (секунды). */
  private djCrossfadeTarget(): number {
    return DJ_PRESETS[normalizeDjIntensity(this.opts.djIntensity)].crossfadeSec
  }

  private needsFastLoop(): boolean {
    const el = this.els[this.active]
    if (!el || !el.src) return false
    if (this.switching) return true
    const duration = Number.isFinite(el.duration) ? el.duration : (this.queue[this.index]?.durationSec ?? 0)
    if (!(duration > 0)) return false
    const remain = duration - el.currentTime
    if (remain <= 2) return true
    // DJ-стык длиннее обычного кроссфейда: точность до кадра нужна раньше
    const xf = this.opts.dj
      ? Math.max(this.opts.crossfadeSec, this.djCrossfadeTarget())
      : this.opts.crossfadeSec
    return xf > 0 && remain <= xf + 0.5
  }

  private syncLoop(): void {
    if (this.destroyed || !this.playing) {
      this.stopLoop()
      return
    }
    this.scheduleNext()
  }

  /**
   * Страховка от «движок играет, а элемент стоит». Такое состояние возможно
   * после гонки: входящий слот оборвался в окне кроссфейда, play() отменился
   * подменой src или аудиоконтекст уснул. Без неё UI показывал playing=true,
   * а звука не было — пользователь жал play несколько раз.
   */
  private checkActivePlayback(now: number): void {
    if (now - this.lastPlayCheck < 1500) return
    this.lastPlayCheck = now
    if (!this.playing || this.switching || this.destroyed) return
    if (this.buffering) {
      // Если waiting/stalled пришёл без таймера (например, до canplay),
      // заводим его здесь, чтобы буферизация не висела вечно.
      if (!this.stallTimer && !this.loadTimer) {
        const track = this.queue[this.index]
        if (track) this.armStallTimer(track)
      }
      return
    }
    const ctx = this.ctx
    if (ctx && ctx.state !== 'running') {
      void ctx.resume()
      return
    }
    const el = this.els[this.active]
    // ended обрабатывает onElementEnded; пустой src означает, что идёт resolve
    if (!el?.src || el.ended || !el.paused) return
    void this.resumeStalledElement(el)
  }

  private async resumeStalledElement(el: HTMLAudioElement): Promise<void> {
    if (this.personal && !this.started && !await this.guardFlowStart(this.index, this.active)) return
    if (!this.playing || this.destroyed || this.switching || el!==this.els[this.active] || !el.paused || el.ended) return
    window.undertow.log('playback stalled, replay', { id: this.queue[this.index]?.id ?? null })
    void el.play().catch(() => {
      if (this.playing && !this.destroyed) void this.startActive(true)
    })
  }

  private stopLoop(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf)
      this.raf = 0
    }
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private onVisibility(): void {
    if (this.destroyed) return
    this.stopLoop()
    if (!this.playing) return
    if (!document.hidden) this.emitSnapshot()
    this.scheduleNext()
  }

  /**
   * Нормализация: целимся в средний RMS -18 dBFS.
   * Тишину не трогаем (иначе поднимем шум между треками), реакция медленная,
   * чтобы не было «дыхания» громкости.
   *
   * A-01: измеряем normGain (сигнал до мастер-гейна) и туда же применяем
   * коэффициент. Благодаря этому контур feed-forward: nextNormalizationDb
   * получает честный входной RMS, а ползунок громкости не компенсируется.
   */
  private applyNormalization(): void {
    const analyser = this.normAnalyser
    const ctx = this.ctx
    const master = this.master
    const normGain = this.normGain
    if (!analyser || !ctx || !master || !normGain) return

    analyser.getFloatTimeDomainData(this.buf as Float32Array<ArrayBuffer>)
    let sum = 0
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i]
    const rms = Math.sqrt(sum / this.buf.length)
    this.rms = Math.min(1, rms * 3)

    if (!this.opts.normalization) {
      this.normDb = 0
      normGain.gain.setTargetAtTime(1, ctx.currentTime, 0.05)
      master.gain.setTargetAtTime(perceptualVolume(this.opts.volume), ctx.currentTime, 0.05)
      return
    }

    // шаг к цели и отсечка тишины живут в dsp.ts: их проверяют юнит-тесты
    // без DOM, а движок только применяет результат к графу
    this.normDb = nextNormalizationDb(this.normDb, gainToDb(rms), rms)
    normGain.gain.setTargetAtTime(dbToGain(this.normDb), ctx.currentTime, 0.2)
  }
}
