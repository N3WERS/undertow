import { flowPreview } from './preview'
import { randomInt as trialCoin } from 'node:crypto'
import { activity, restoreActivity, started, influence, mark, select, outcome, summary, measures, switches,
  type Activity, type Variant, type Factors } from './flow/activity'
import type { FlowRevision } from '../shared/types'
import { FLOW_GENRES } from '../shared/types'
import { isCorrection, playerSettings, requestedMood, settings, type FlowSettings } from '../shared/flowSettings'
import { confidenceOf } from '../shared/flowSound'
import { diagnostics, record, LocalModel, type ModelData } from './flow/learning'
import { importedLikes, interestProfiles } from './flow/interests'
import { controlRank } from './flow/control401'
import { paired, comparison401, type Trial } from './flow/pilot'
import {
  extraArtists,
  anchorKey as flowAnchorKey,
  planRotation,
  pickAnchorReplacement,
  selectAnchors,
  type AnchorSelection,
  type AnchorSource
} from './flow/anchors'
import { balance, chapter, duration, newPlan, nextGap, recall, targets, type Group } from './flow/planning'
import { directions, transition } from './flow/directions'
import { listeningPatterns, listeningWeight, recentInterest, representatives, sharedListening, type ListeningEvidence } from './flow/profile'
import { assess, due, overlap, type ReviewReason } from './flow/rotation'
import { releasePlan, releaseTaste, releaseBand } from './flow/era'
import { AlbumDates, recordings, scoringYear, reissue } from './flow/recording'
import { artistSounds, moodPlan, moodScale, type Adjustment, adjust, consume, controls } from './flow/mood'
import { emptyIntent, chooseIntent, passiveIntent, type Intent } from './flow/intent'
import { soundLibrary, neighborSounds } from './flow/knowledge'
import { COURSE_CHOICES, COURSE_LENGTH, STYLE_MATCH, neighborhood, stylePlan, type Course } from './flow/course'
import { rank, similarity, cooldown, DAY, suitableTitle, moodEvidence } from './flow/ranking'
import { cachedTagsOf } from './genres'
import { asTrack } from './validators'
import * as soundcloud from './providers/soundcloud'
import { app } from 'electron'
import { queueWindow } from '../shared/queueWindow'
import path from 'node:path'
import type { Track } from './providers/types'
import { readJson, writeJson } from './jsonStore'
import { musicLinks } from './musicMap'
import { snapshot } from './library'
import { artistWeights } from './browse'
import * as youtube from './providers/youtube'
import { LruCache } from '../shared/lru'
import { random, randomInt } from '../shared/rng'
import { applyModeWeights, FLOW_MODES, normalizeMode } from './flow-context'
import { cachedArtistsByGenre } from './genres'
import * as playlists from './playlists'
import * as savedAlbums from './savedAlbums'
import { gatherFlowSources, yandexConnected, type FlowSourcePool } from './flow-sources'
import {
  undoMetricSkip, flushMetrics,
  recordListen,
  recordSession,
  recordStart,
  report as metricsReport
} from './flow-metrics'

/**
 * «Течение» — бесконечный поток рекомендаций по библиотеке.
 *
 * Не плейлист и не радио одного артиста: берём артистов, которых чаще лайкают
 * и слушают, достаём их «Похожих исполнителей», набираем пулы треков и
 * чередуем артистов по кругу. Свои треки из библиотеки почти не звучат
 * (примерно один на двадцать) — поток должен открывать новое, а не повторять
 * лайки. Когда пулы кончаются, подключается второй круг — соседи соседей.
 *
 * Всё на metadata YouTube Music: работает и без Плюса, и с ним.
 */

const RING2_PICKS = 6
const FIRST_FILL = 9
const REFILL = 5
/** минимум треков между «своими», чтобы они не шли подряд */
const LIBRARY_GAP = 12
/** сколько треков-якорей берём из библиотеки */
const ANCHORS = 12
/** сколько похожих треков запрашиваем у каждого якоря */
const ANCHOR_RELATED = 30
/** квота одного якоря на скользящие 30 треков */
const ANCHOR_QUOTA = 4
const ANCHOR_WINDOW = 30
/** сколько якорей меняем за одно пополнение */
const ROTATE_COUNT = 2
/** кэш Up next */
const RELATED_TTL = 6 * 60 * 60_000

export type FlowFeedback = FlowFeedbackAction

/**
 * F0-14: типы «Течения» живут в `shared/types.ts` — единый источник истины для
 * main и renderer. Здесь только импорт для кода и реэкспорт, чтобы не ломать
 * старые импорты вида `import type { FlowOptions } from './flow'`.
 */
import type {
  FlowAnchor,
  FlowAnchorRole,
  FlowFeedbackAction,
  FlowInfo,
  FlowListenAction,
  FlowRevisionAction,
  FlowMode,
  FlowMoreResult,
  FlowOptions,
  FlowReport,
  FlowRoute,
  FlowSeed,
  FlowSkipReason,
  FlowStation,
  FlowStats,
  FlowTier,
  FlowTimelineItem,
  LastFlowInfo,
  TasteArtist
} from '../shared/types'
export type {
  FlowAnchor,
  FlowAnchorRole,
  FlowFeedbackAction,
  FlowInfo,
  FlowMode,
  FlowMoreResult,
  FlowOptions,
  FlowReport,
  FlowRoute,
  FlowSeed,
  FlowSkipReason,
  FlowStation,
  FlowStats,
  FlowTier,
  FlowTimelineItem,
  LastFlowInfo,
  TasteArtist
} from '../shared/types'

const MAX_STREAM = 700
const MAX_ROUTES = 1200
/** F0-12: сессия старше недели уже не «продолжение» — её не предлагаем. */
const RESUME_MAX_AGE = 7 * 86_400_000

const PRESET = {
  novelty: 40,
  tiers: { hit: 0.4, recent: 0.4, deep: 0.2 } as Record<FlowTier, number>,
  recentDays: 21
}

/** Новизна 0 — больше знакомого, 100 — больше нового. */
export function weightsFor(novelty: number): Record<FlowTier, number> {
  const n = Math.max(0, Math.min(100, novelty)) / 100
  const deep = 0.12 + n * 0.28
  const hit = 0.52 - n * 0.3
  return { hit, recent: Math.max(0, 1 - hit - deep), deep }
}

/**
 * S19: доля трек-графа (Up next) в потоке.
 *
 * Раньше было жёстко 1: пока есть трек-пулы, `draw()` всегда сначала брал
 * трек-граф, а artist-пулы (`expand()` — соседи соседей) практически не
 * достигались. При обычной новизне трек-граф получает 0.6–0.8, остальное —
 * соседи по артистам, поэтому сетевое расширение снова имеет смысл.
 */
export function trackShareFor(novelty: number): number {
  const n = Math.max(0, Math.min(100, novelty)) / 100
  return 0.6 + n * 0.2
}

function applyNovelty(s: Session, value: number): void {
  s.novelty = Math.max(0, Math.min(100, Math.round(value)))
  s.tierWeights = applyModeWeights(weightsFor(s.novelty), s.mode)
  s.trackShare = trackShareFor(s.novelty)
  const shelf = 0.02 + (1 - s.novelty / 100) * 0.08
  s.shelfChance = Math.min(0.2, shelf * (FLOW_MODES[s.mode].shelfScale ?? 1))
}

/**
 * F0-3/F0-15: через сколько треков снова можно вставить «свой» трек.
 *
 * Вынесено отдельной чистой функцией, чтобы тест мог проверить частоту:
 * при `shelfChance` 0.068 (обычная новизна) интервал ≈ 15 треков, а не
 * «каждый батч» как было с `random < chance * len`.
 */
export function shelfTargetGap(shelfChance: number): number {
  return Math.max(LIBRARY_GAP, Math.round(1 / Math.max(0.005, shelfChance)))
}

interface Pool {
  id: string
  name: string
  tracks: Track[]
  /** артист уже есть в библиотеке */
  known: boolean
  source: 'artist' | 'track'
  anchor?: Track
  buckets: Record<FlowTier, Track[]>
  /** F1-3: пул из локальной подборки/плейлиста/новинок, а не из графа */
  extra?: boolean
  /** Спринт 1: пул явного контекста запуска (жанр/артист) — приоритетнее */
  context?: boolean
}

function direction(tuning?: FlowSettings) {
  return {
    plan: newPlan(),
    intent: emptyIntent(),
    tasteSeeds: [] as Track[],
    recentRoots: [] as Track[],
    outside: [] as Track[],
    course: undefined as Course | undefined,
    adjustment: undefined as Adjustment | undefined,
    additional: [] as Adjustment[],
    previousCourses: [] as Track[],
    favoriteArtists: [] as string[],
    familiarKeys: [] as string[],
    favoriteKeys: [] as string[],
    tuning: settings(tuning),
    diagnostics: diagnostics(),
    experiments: 0,
    feedback: [] as Track[],
    avoid: [] as string[],
    recent: [] as string[],
    features: [] as [string, number[]][],
    last: [] as Track[],
    liked: [] as string[],
    core: [] as string[],
    genres: [] as string[],
    preferred: '',
    preferredFor: 0,
    genre: ''
  }
}
let model = new LocalModel()
const pilot401 = process.argv.includes('--flow-401-pilot')
const shadow401 = !pilot401 && process.argv.includes('--flow-401-shadow')
const control401 = !pilot401 && (shadow401 || process.argv.includes('--flow-401-control'))
const pilot = pilot401 || (!control401 && process.argv.includes('--flow-pilot'))
const shadow = shadow401 || (!pilot && !control401 && process.argv.includes('--flow-shadow'))
const requestedVariant: Variant = pilot401 || control401 ? 'B' :
  shadow || process.argv.includes('--flow-a') || process.env.UNDERTOW_FLOW === 'A'
  ? 'A' : process.argv.includes('--flow-b') || process.env.UNDERTOW_FLOW === 'B' ||
    flowPreview ? 'B' : 'A'
const modelFile = (variant: Variant) => variant==='B' ? 'flow-model-v4.json' : 'flow-model.json'
let activeModel: Variant = requestedVariant
const models = new Map<Variant,LocalModel>()
const persistModel = () => saveFlowStore(modelFile(activeModel), { ...model.save(), v: 1 })
function useModel(variant: Variant) {
  if (!models.has(variant)) {
    const data=readJson<Partial<ModelData> & {v?:number}>(flowStorePath(modelFile(variant)),{fallback:{}}).value
    models.set(variant,new LocalModel(data?.v===undefined || data.v===1 ? data : {}))
  }
  if(activeModel!==variant && learnedLoaded) {
    learnedByVariant.set(activeModel,{artists:learnedArtists,anchors:learnedAnchors,sources:learnedSources})
    const saved=learnedByVariant.get(variant)
    learnedArtists=saved?.artists??new Map()
    learnedAnchors=saved?.anchors??new Map()
    learnedSources=saved?.sources??new Map()
    learnedLoaded=!!saved
  }
  activeModel=variant
  model=models.get(variant)!
  if(storeLoaded && !learnedLoaded)loadLearnedStores()
}
// Scope these synchronous reads to the new variant without changing the model
// used by the currently playing session while a provider is still pending.
function withModel<T>(variant: Variant, read:()=>T) {
  const prior=activeModel
  if(prior===variant) return read()
  useModel(variant)
  try {return read()} finally {useModel(prior)}
}
const trialFile=pilot401?'flow-pilot-401.json':'flow-pilot.json'
const trialDiscoveryFile=pilot401?'flow-trial-discoveries-401.json':'flow-trial-discoveries.json'
const trialContext=(s:Session)=>JSON.stringify([s.mode,s.novelty,s.direction.tuning])
let trials: Trial[]=[]
type TrialDiscovery = {trial:string; key:string; at:number; converted?:boolean; returned?:boolean}
let trialDiscoveries:TrialDiscovery[]=[]
function currentTrial(s:Session) {
  const last=trials.at(-1)
  return pilot && last?.id===s.activity.sessionId ? last : undefined
}
function exportTrials() {
  const now=Date.now()
  return trials.map(({id,variant,context:_context,...trial},i)=>{
    const discoveries=trialDiscoveries.filter(d=>d.trial===id)
    const mature=discoveries.filter(d=>now-d.at>=7*DAY)
    const stats=session?.activity.sessionId===id && !(pilot401 && trial.overall) ? measures(session.activity) : trial.measures
    const reveal = pilot401 ? paired(trials,i) : !!trial.overall
    return {...trial,variant:reveal?variant:undefined,measures:{...stats,discoveries:discoveries.length,
      mature:mature.length,converted:mature.filter(d=>d.converted).length,
      delayedReturns:mature.filter(d=>d.returned).length}}
  })
}
let tracing = shadow || process.argv.includes('--flow-debug')
let notify: (change:FlowRevision)=>void = ()=>{}
export function onFlowChanged(callback: typeof notify) { notify=callback }
function revision(s:Session):FlowRevision {
  return {sessionId:s.activity.sessionId, revision:s.activity.revision, epoch:sessionEpoch}
}
function changed(s:Session, refreshQueue: FlowRevision['refreshQueue'] = false) {
  if(s!==session) return
  s.activity.revision++
  saveSession()
  notify({...revision(s),refreshQueue})
}
export function diagnosticsAction(action: 'on'|'off'|'clear'|'export') {
  const a=session?.activity
  if(action==='export') {
    const blind = pilot && (!a?.rating || (pilot401 && !paired(trials,trials.length-1)))
    const current = a && (blind ? measures(a) : summary(a))
    return JSON.stringify({current,trials:exportTrials(),comparison:pilot401 ? comparison401(trials) : undefined},null,2)
  }
  if(action==='clear') {
    trials=[]
    trialDiscoveries=[]
    albumDates.clear()
    for (const file of ['flow-trial-discoveries.json','flow-pilot.json','flow-trial-discoveries-401.json','flow-pilot-401.json'])
      saveFlowStore(file,[])
    if(a) {
      a.decisions=[]
      a.reviews=[]
      a.errors=a.interruptions=a.displaced=a.additions=0
      a.rating=undefined
    }
  } else {
    tracing=action==='on'
    if(a) a.debug=tracing
  }
  if(session) changed(session)
  return ''
}
export function rate(first:number,overall:number) {
  const s=session
  if(s && currentTrial(s) && !s.activity.rating && s.activity.automatic &&
    (!pilot401 || (s.activity.automatic>=10 && s.activity.automatic<=15)) &&
    [first,overall].every(n=>Number.isInteger(n) && n>=1 && n<=5)) {
    s.activity.rating={first,overall}
    Object.assign(trials.at(-1)!,s.activity.rating,{starts:s.activity.automatic,measures:measures(s.activity)})
    saveFlowStore(trialFile,trials)
    changed(s)
  }
  return info()
}

export interface Session {
  activity: Activity
  direction: ReturnType<typeof direction>
  /** Rebuilt from the current library on live start/resume. Never serialize the index. */
  libraryProfile?: ReturnType<typeof updateLibraryProfile>
  seeds: FlowSeed[]
  anchors: FlowAnchor[]
  /** Selected, still in their source pools, never counted as plays. */
  reservations: Map<string, Track>
  used: Set<string>
  /** нормализованные названия: один и тот же трек не должен идти дважды */
  keys: Set<string>
  pools: Pool[]
  /** артисты, чьи соседи ещё не подключены (для второго круга) */
  artists: { id: string; name: string; depth?: number }[]
  /** F1-2: докуда раскрыт artist-граф (0 — семена, 1 — соседи, 2 — глубже) */
  artistDepth: Map<string, number>
  /** с какого артиста продолжать раскрытие графа */
  artistsCursor: number
  /** F1-7: длительности последних треков — баланс коротких и длинных */
  recentDurations: number[]
  known: Set<string>
  libraryIds: Set<string>
  /** нормализованные имена артистов, которые есть в библиотеке */
  libraryArtists: Set<string>
  shelf: Track[]
  sinceLibrary: number
  /** с какого пула начинать круг: порядок артистов не должен повторяться */
  cursor: number
  /** сколько треков уже взято у знакомых и новых артистов */
  knownDrawn: number
  newDrawn: number
  /** 0 — больше знакомого, 100 — больше нового */
  novelty: number
  /** доля трек-графа в потоке */
  trackShare: number
  /** целевые доли хитов, новинок и глубины */
  tierWeights: Record<FlowTier, number>
  recentDays: number
  playedAt: Record<string, number>
  /** отдельные пулы Up next: по одному на якорь */
  trackPools: Pool[]
  tierDrawn: Record<FlowTier, number>
  /** сколько треков уже взято у «неожиданного» якоря */
  unexpectedDrawn: number
  /** id якорей, которые дали треки в последних ANCHOR_WINDOW */
  anchorRecent: string[]
  /** сколько треков дал каждый якорь за сессию */
  anchorYield: Map<string, number>
  /** ручная оценка якоря по дослушиваниям/пропускам */
  anchorScore: Map<string, number>
  /** Flow 2.0: явные положительные реакции сессии для session-якорей. */
  anchorReactions: Track[]
  /** Flow 2.0: ключи якорей, удалённых пользователем — не возвращаем. */
  removedAnchors: Set<string>
  /** Flow 2.0: ключ основной группы — стабильное направление сессии. */
  anchorGroup: string
  /** Flow 2.0: реакции, для которых уже пытались собрать пул. */
  anchorReactionTried: Set<string>
  /** закреплённые якоря */
  pinnedAnchors: Set<string>
  /** последняя позиция артиста в потоке */
  artistLastAt: Map<string, number>
  /** последние эпохи для ограничения однообразия */
  eraRecent: string[]
  /** сколько длинных треков подряд */
  longStreak: number
  /** сколько пополнений подряд дали мало треков */
  stagnantRefills: number
  /** F1-8: сколько было пополнений — чтобы не дёргать дорогое расширение графа */
  refills: number
  /** сколько раз сработал второй шаг */
  secondHops: number
  /** вероятность вставки своего трека */
  shelfChance: number
  /** F2-4: режим потока и ограничения по длительности треков */
  mode: FlowMode
  durationMin: number
  durationMax: number
  /** аварийно разрешить глубину, если другие категории закончились */
  deepRelief: boolean
  /** треки, для которых уже запрашивали второй шаг трек-графа */
  secondHopSeeds: Set<string>
  sourceDrawn: { artist: number; track: number }
  artistCounts: Map<string, number>
  hitCounts: Map<string, number>
  albumCounts: Map<string, number>
  /** артисты, закреплённые вручную */
  included: Set<string>
  /** артисты, исключённые вручную */
  excluded: Set<string>
  /** артисты, которых пропустили во время сессии */
  blocked: Set<string>
  /** артисты, которые должны звучать чаще */
  boosted: Set<string>
  /** id артиста → имя семени, от которого он пришёл */
  parents: Map<string, string>
  /** почему играет конкретный трек */
  routes: Map<string, FlowRoute>
  /** вес семян для полоски в интерфейсе */
  seedWeights: Map<string, number>
  /** Только фактически начатые записи, включая ручные вставки. */
  stream: Track[]
  stats: {
    tracks: number
    seconds: number
    artists: Set<string>
    knownArtists: Set<string>
    started: number
    completed: number
    skipped: number
    partial: number
  }
}

let session: Session | null = null
type FlowPoint = import('../shared/types').FlowPoint
let point: FlowPoint | undefined
let events: FlowTimelineItem[] | undefined
export function setPoint(value: FlowPoint) {
  if (!session || sessionQueue[sessionIndex]?.id !== value.id) return
  for(const id of value.added) if(!point?.added.includes(id)) session.activity.additions++
  point = value
  saveSession()
}
let sessionQueue: Track[] = []
let sessionIndex = 0
/** ????????? ???????: ????? start() ???????? ?????????? ??????? ??????????. */
let startGeneration = 0
let revisionGeneration = 0
/** ????????? ??????: ????? late-?????? ?????? ?????? ?? ?????? ?? ??????. */
let sessionEpoch = 0
/** Single-flight ??????????: ???????????? more() ???? ??? ?? ??????. */
let morePromise: Promise<FlowMoreResult> | null = null
/** ????????? ???? ??? ?????? ???????? ?????. */
interface LastSkip {
  trackId: string
  track: Track
  trackDelta: number
  artistDelta: number
  anchorId?: string
  anchorDelta: number
  learnedArtistDelta?: number
  learnedAnchorDelta?: number
  learnedSourceDelta?: number
  before?: {
    withoutSkip: LocalModel
    at: number
    playId?: string
    early: boolean
    streak: number
    genreDelta: number
    plan: ReturnType<typeof newPlan>
    intent: Intent
    avoid: string[]
    feedback: Track[]
    course?: Course
    adjustment?: Adjustment
    additional: Adjustment[]
    automatic: number
    command: number
    preferred: string
    preferredFor: number
    boosted: string[]
    reactions: Track[]
    tried: string[]
    window: number
  }
}
let lastSkip: LastSkip | null = null

// A small second set of coefficients follows later reactions exactly. Removing
// the gradient after the fact loses subsequent learning through the sigmoid.
function train(...args: Parameters<LocalModel['train']>) {
  model.train(...args)
  lastSkip?.before?.withoutSkip.train(...args)
}
function updateExposure(key:string, artist:string, event:Parameters<LocalModel['update']>[2]) {
  const now=Date.now()
  model.update(key,artist,event,now)
  const snap=lastSkip
  if(!snap?.before) return
  const alt=snap.before.withoutSkip
  const t=trackKey(snap.track), a=flat(artistOf(snap.track))
  if(t!==key && a!==artist) return
  alt.update(key,artist,event,now)
  if(t!==key) alt.exposure.delete('t:'+key)
  if(a!==artist) alt.exposure.delete('a:'+artist)
}
/** ?????????/???????????? ????????? ????? ???????? ?????????? ?????????. */
const LOCAL_SOURCE_KINDS = new Set<FlowSourcePool['kind']>(['recommend', 'playlist'])
/** кэш Up next по video id */
const relatedCache = new LruCache<Track[]>({ max: 240, ttlMs: RELATED_TTL })
/** первый артист прошлой сборки — новую начинаем с другого */
let lastOpenedArtist = ''

interface Discovery {
  name: string
  coverUrl?: string
  at: number
}

let storeLoaded = false
/**
 * Вкус трека: не голый счётчик пропусков, а оценка (дослушал — плюс, рано
 * выключил — минус). Порог бана низкий, а оценка затухает со временем, поэтому
 * «не понравился 2 раза» — это не пожизненный запрет (F0-1/F0-5).
 */
export interface TasteEntry {
  score: number
  at: number
}

/** Ниже этого трек не ставим. 2 ранних скипа подряд ≈ −2.4. */
export const TRACK_BLOCK_SCORE = -1.6
/** Ниже этого артист не попадает в поток. */
export const ARTIST_BLOCK_SCORE = -8
/** Оценки затухают: через месяц старый бан перестаёт действовать. */
export const TASTE_DECAY_PER_DAY = 0.98
const TASTE_MAX = 30

let blockedArtists = new Set<string>()
let discoveriesMap = new Map<string, Discovery>()
/** id трека → оценка прослушиваний (см. TasteEntry). */
let trackTaste = new Map<string, TasteEntry>()
/** имя артиста → накопленный вкус: чаще/реже. */
let artistTaste = new Map<string, TasteEntry>()
/**
 * Идея 10: артисты, чью оценку пользователь выставил вручную, и их
 * отображаемые имена (ключ taste-файла — нормализованное имя).
 */
let manualArtists = new Set<string>()
let artistNames = new Map<string, string>()

/**
 * F0-4: память прослушанного между сессиями. Раньше `used/keys` жили только
 * в текущей сессии, и после перезапуска «Течение» могло выдать вчерашний трек.
 * Храним только время последнего прослушивания и не блокируем навсегда.
 */

const HEARD_HARD_TTL = 30 * 86_400_000
const HEARD_LIMIT = 2000
let heardAt = new Map<string, number>()

/**
 * ?????? 2: ?????????? ?????? ?? ????????? ???????? ? ?????????????
 * ??????/??????????. ????? ? flow-learned.json, ???????? ??????.
 */
interface LearnedArtist {
  score: number
  at: number
  /** ????? ??????? ???????? (?? 30 ????, ?? ?????? 50) */
  plays: number[]
}
interface LearnedPoolStat {
  draws: number
  score: number
  at: number
}
const learnedByVariant=new Map<Variant,{artists:Map<string,LearnedArtist>;anchors:Map<string,LearnedPoolStat>;sources:Map<string,LearnedPoolStat>}>()
const learnedFile=(v:Variant)=>v==='B'?'flow-learned-v4.json':'flow-learned.json'
let learnedLoaded = false
let learnedArtists = new Map<string, LearnedArtist>()
let learnedAnchors = new Map<string, LearnedPoolStat>()
let learnedSources = new Map<string, LearnedPoolStat>()
let stationsLoaded = false
let stationsCache: FlowStation[] = []

function flowStorePath(name: string): string {
  return path.join(app.getPath('userData'), name)
}

const SESSION_FILE = 'flow-session.json'

export interface PersistedFlow {
  point?: FlowPoint
  events?: FlowTimelineItem[]
  v: 1
  at: number
  s: Record<string, unknown>
  queue?: Track[]
  index?: number
}

export function serializeSession(s: Session): PersistedFlow {
  return {
    v: 1,
    at: Date.now(),
    s: {
      activity:s.activity,
      direction: s.direction,
      seeds: s.seeds,
      anchors: s.anchors,
      reservations: [...s.reservations],
      used: [...s.used],
      keys: [...s.keys],
      pools: s.pools,
      artists: s.artists,
      artistDepth: [...s.artistDepth],
      artistsCursor: s.artistsCursor,
      recentDurations: s.recentDurations,
      known: [...s.known],
      libraryIds: [...s.libraryIds],
      libraryArtists: [...s.libraryArtists],
      shelf: s.shelf,
      sinceLibrary: s.sinceLibrary,
      cursor: s.cursor,
      knownDrawn: s.knownDrawn,
      newDrawn: s.newDrawn,
      novelty: s.novelty,
      trackShare: s.trackShare,
      tierWeights: s.tierWeights,
      recentDays: s.recentDays,
      playedAt: s.playedAt,
      trackPools: s.trackPools,
      tierDrawn: s.tierDrawn,
      unexpectedDrawn: s.unexpectedDrawn,
      anchorRecent: s.anchorRecent,
      anchorYield: [...s.anchorYield],
      anchorScore: [...s.anchorScore],
      anchorReactions: s.anchorReactions,
      removedAnchors: [...s.removedAnchors],
      anchorGroup: s.anchorGroup,
      anchorReactionTried: [...s.anchorReactionTried],
      pinnedAnchors: [...s.pinnedAnchors],
      artistLastAt: [...s.artistLastAt],
      eraRecent: s.eraRecent,
      longStreak: s.longStreak,
      stagnantRefills: s.stagnantRefills,
      refills: s.refills,
      secondHops: s.secondHops,
      shelfChance: s.shelfChance,
      mode: s.mode,
      durationMin: s.durationMin,
      durationMax: s.durationMax,
      deepRelief: s.deepRelief,
      secondHopSeeds: [...s.secondHopSeeds],
      sourceDrawn: s.sourceDrawn,
      artistCounts: [...s.artistCounts],
      hitCounts: [...s.hitCounts],
      albumCounts: [...s.albumCounts],
      included: [...s.included],
      excluded: [...s.excluded],
      blocked: [...s.blocked],
      boosted: [...s.boosted],
      parents: [...s.parents],
      routes: [...s.routes],
      seedWeights: [...s.seedWeights],
      stream: s.stream,
      stats: {
        tracks: s.stats.tracks,
        seconds: s.stats.seconds,
        artists: [...s.stats.artists],
        knownArtists: [...s.stats.knownArtists],
        started: s.stats.started,
        completed: s.stats.completed,
        skipped: s.stats.skipped,
        partial: s.stats.partial
      }
    }
  }
}

export function restoreSession(data: Record<string, unknown>): Session {
  const d = data as Partial<Session> & Record<string, unknown>
  const saved = d.direction?.adjustment
  const track = asTrack(saved?.track)
  const adjustment = saved && track && (saved.kind === 'vibe' || isCorrection(saved.kind)) &&
    Number.isInteger(saved.remaining) && saved.remaining > 0 && saved.remaining <= COURSE_LENGTH
    ? { kind: saved.kind, track, remaining: saved.remaining } : undefined
  return {
    activity: restoreActivity(d.activity),
    direction: { ...direction(), ...d.direction, tuning: playerSettings(d.direction?.tuning), adjustment,
      additional:Array.isArray(d.direction?.additional) ? d.direction.additional.filter(x=>x && asTrack(x.track) &&
        (x.kind==='vibe'||isCorrection(x.kind)) && x.remaining>0 && x.remaining<=COURSE_LENGTH).slice(0,2):[] },
    seeds: d.seeds ?? [],
    anchors: d.anchors ?? [],
    reservations: new Map(d.reservations ?? []),
    used: new Set(d.used ?? []),
    keys: new Set(d.direction ? d.keys ?? [] : (d.stream ?? []).map(trackKey)),
    pools: d.pools ?? [],
    artists: d.artists ?? [],
    artistDepth: new Map(d.artistDepth ?? []),
    artistsCursor: d.artistsCursor ?? 0,
    recentDurations: d.recentDurations ?? [],
    known: new Set(d.known ?? []),
    libraryIds: new Set(d.libraryIds ?? []),
    libraryArtists: new Set(d.libraryArtists ?? []),
    shelf: d.shelf ?? [],
    sinceLibrary: d.sinceLibrary ?? LIBRARY_GAP,
    cursor: d.cursor ?? 0,
    knownDrawn: d.knownDrawn ?? 0,
    newDrawn: d.newDrawn ?? 0,
    novelty: d.novelty ?? PRESET.novelty,
    trackShare: d.trackShare ?? trackShareFor(d.novelty ?? PRESET.novelty),
    tierWeights: d.tierWeights ?? weightsFor(d.novelty ?? PRESET.novelty),
    recentDays: d.recentDays ?? PRESET.recentDays,
    playedAt: d.playedAt ?? {},
    trackPools: d.trackPools ?? [],
    tierDrawn: d.tierDrawn ?? { hit: 0, recent: 0, deep: 0 },
    unexpectedDrawn: d.unexpectedDrawn ?? 0,
    anchorRecent: d.anchorRecent ?? [],
    anchorYield: new Map(d.anchorYield ?? []),
    anchorScore: new Map(d.anchorScore ?? []),
    anchorReactions: d.anchorReactions ?? [],
    removedAnchors: new Set(d.removedAnchors ?? []),
    anchorGroup: d.anchorGroup ?? '',
    anchorReactionTried: new Set(d.anchorReactionTried ?? []),
    pinnedAnchors: new Set(d.pinnedAnchors ?? []),
    artistLastAt: new Map(d.artistLastAt ?? []),
    eraRecent: d.eraRecent ?? [],
    longStreak: d.longStreak ?? 0,
    stagnantRefills: d.stagnantRefills ?? 0,
    refills: d.refills ?? 0,
    secondHops: d.secondHops ?? 0,
    shelfChance: d.shelfChance ?? 0.05,
    mode: normalizeMode(d.mode),
    durationMin: d.durationMin ?? 0,
    durationMax: d.durationMax ?? 0,
    deepRelief: false,
    secondHopSeeds: new Set(d.secondHopSeeds ?? []),
    sourceDrawn: d.sourceDrawn ?? { artist: 0, track: 0 },
    artistCounts: new Map(d.artistCounts ?? []),
    hitCounts: new Map(d.hitCounts ?? []),
    albumCounts: new Map(d.albumCounts ?? []),
    included: new Set(d.included ?? []),
    excluded: new Set(d.excluded ?? []),
    blocked: new Set(d.blocked ?? []),
    boosted: new Set(d.boosted ?? []),
    parents: new Map(d.parents ?? []),
    routes: new Map(d.routes ?? []),
    seedWeights: new Map(d.seedWeights ?? []),
    stream: d.stream ?? [],
    stats: {
      tracks: d.stats?.tracks ?? 0,
      seconds: d.stats?.seconds ?? 0,
      artists: new Set(d.stats?.artists ?? []),
      knownArtists: new Set(d.stats?.knownArtists ?? []),
      started: d.stats?.started ?? 0,
      completed: d.stats?.completed ?? 0,
      skipped: d.stats?.skipped ?? 0,
      partial: d.stats?.partial ?? 0
    }
  }
}

/**
 * S10: сохранения «Течения» троттлим. Раньше `saveSession()` вызывался на
 * каждый listen/feedback/more и писал сотни КБ (пулы, stream, очередь) с
 * tmp+fsync+`.bak`; `saveTaste()` — до 2000 артистов. На каждый переход трека
 * это лишняя нагрузка на диск и возможные фризы UI.
 *
 * Гарантированный flush: по таймеру (1.2–2 с) и принудительно через
 * `flushFlowStores()` — зона A может вызвать его на `before-quit`, даже если
 * не знает о внутренних таймерах.
 */
const SESSION_SAVE_DELAY_MS = 4_000
const TASTE_SAVE_DELAY_MS = 2_000
const FLOW_STORE_DELAY_MS = 1_500

let sessionTimer: ReturnType<typeof setTimeout> | null = null
let sessionDirty = false
let tasteTimer: ReturnType<typeof setTimeout> | null = null
let tasteDirty = false
const flowStoreTimers = new Map<string, ReturnType<typeof setTimeout>>()
const flowStorePending = new Map<string, unknown>()

function saveSessionNow(): void {
  if (!session) return
  sessionDirty = false
  trimSession(session)
  const data = serializeSession(session)
  const saved = queueWindow(sessionQueue, sessionIndex)
  data.point = point
  data.events = events
  data.queue = saved.tracks
  data.index = saved.index
  // F1-9: в файл сессии пишем только то, что нужно для «продолжить», а не всю
  // историю: 700 треков и 1200 маршрутов давали запись сотнями КБ каждые 1.2 с.
  const persisted = data.s as { stream?: Track[]; routes?: [string, FlowRoute][] }
  if (Array.isArray(persisted.stream) && persisted.stream.length > 200) {
    persisted.stream = persisted.stream.slice(-200)
  }
  if (Array.isArray(persisted.routes) && persisted.routes.length > 200) {
    const keep = new Set([...(persisted.stream ?? []), ...saved.tracks].map((track) => track.id))
    for (const id of session.reservations.keys()) keep.add(id)
    persisted.routes = persisted.routes.filter(([id]) => keep.has(id))
  }
  // Не блокируем main на каждом пропуске/пополнении: jsonStore сериализует
  // записи по файлу, пишет уникальный tmp, делает fsync и держит `.bak`.
  void writeJson(flowStorePath(SESSION_FILE), data)
}

function saveSession(): void {
  if (!session) return
  sessionDirty = true
  if (sessionTimer) return
  sessionTimer = setTimeout(() => {
    sessionTimer = null
    if (sessionDirty) saveSessionNow()
  }, SESSION_SAVE_DELAY_MS)
}

function saveTasteNow(): void {
  tasteDirty = false
  // 4.4: файл вкуса не должен расти бесконечно — обрезаем перед записью.
  dropWeakTaste(artistTaste)
  dropWeakTaste(trackTaste)
  capStore(artistTaste, ARTIST_LIMIT)
  capStore(trackTaste, SKIP_LIMIT)
  saveFlowStore('flow-taste.json', {
    v: 2,
    tracks: Object.fromEntries(trackTaste),
    artists: Object.fromEntries(artistTaste),
    manual: [...manualArtists],
    names: Object.fromEntries(artistNames)
  })
}

/** Вкус (артисты/пропуски) тоже пишется пачкой, а не на каждое событие. */
function saveTaste(): void {
  tasteDirty = true
  if (tasteTimer) return
  tasteTimer = setTimeout(() => {
    tasteTimer = null
    if (tasteDirty) saveTasteNow()
  }, TASTE_SAVE_DELAY_MS)
}

function flushFlowStore(name: string): void {
  const timer = flowStoreTimers.get(name)
  if (timer) {
    clearTimeout(timer)
    flowStoreTimers.delete(name)
  }
  if (!flowStorePending.has(name)) return
  const data = flowStorePending.get(name)
  flowStorePending.delete(name)
  void writeJson(flowStorePath(name), data)
}

/** Сбрасывает все отложенные записи «Течения» на диск немедленно. */
export function flushFlowStores(): void {
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = null
  }
  if (sessionDirty) saveSessionNow()
  if (tasteTimer) {
    clearTimeout(tasteTimer)
    tasteTimer = null
  }
  if (tasteDirty) saveTasteNow()
  for (const name of flowStoreTimers.keys()) flushFlowStore(name)
  flushMetrics()
}

function readSession(): PersistedFlow | null {
  const result = readJson<Partial<PersistedFlow>>(flowStorePath(SESSION_FILE), {
    fallback: {},
    validate: (value) => {
      const parsed = value as Partial<PersistedFlow> | null
      return Boolean(parsed && parsed.v === 1 && parsed.s && typeof parsed.s === 'object')
    }
  })
  if (result.value.v !== 1 || !result.value.s) return null
  return result.value as PersistedFlow
}

function pausedTrack(queue: Track[] | undefined, saved?: FlowPoint): LastFlowInfo['paused'] {
  if (!saved || !Array.isArray(queue)) return
  const track = queue.find(t => t.id === saved.id)
  if (track) return { track, position: saved.position }
}

export function lastFlow(): LastFlowInfo {
  if (session) {
    return {
      paused: pausedTrack(sessionQueue, point),
      available: session.stream.length > 0 || sessionQueue.length > 0 || session.reservations.size > 0,
      tracks: session.stream.length,
      savedAt: Date.now(),
      stale: false
    }
  }
  const parsed = readSession()
  const stream = parsed?.s.stream
  if (!parsed || !Array.isArray(stream)) {
    return { available: false, tracks: 0, savedAt: 0, stale: false }
  }
  const savedAt = Number(parsed.at) || 0
  return {
    paused: pausedTrack(parsed.queue, parsed.point),
    available: stream.length > 0 || !!parsed.queue?.length || !!(Array.isArray(parsed.s.reservations) && parsed.s.reservations.length),
    tracks: stream.length,
    savedAt,
    stale: Date.now() - savedAt > RESUME_MAX_AGE
  }
}

export function resume(live = false) {
  loadFlowStores()
  if (live && session) {
    startGeneration++
    refreshProfile(session)
    return continuation()
  }
  const parsed = readSession()
  if (!parsed) throw new Error('Не удалось загрузить музыку')
  point = parsed.point
  events = parsed.events
  morePromise = null
  session = restoreSession(parsed.s)
  if (!pilot401) session.activity.control401 = control401
  if(!pilot && requestedVariant==='A') session.activity.variant='A'
  useModel(session.activity.variant)
  tracing = tracing || session.activity.debug
  sessionEpoch += 1
  recentSkips.clear()
  for (const track of session.direction.plan.rejected) recentSkips.add(track.id)
  const adjustment = session.direction.adjustment
  if (adjustment && adjustment.kind !== 'vibe' && adjustment.remaining === COURSE_LENGTH)
    recentSkips.add(adjustment.track.id)
  startGeneration += 1
  lastSkip = null
  sessionQueue = Array.isArray(parsed.queue) ? parsed.queue : []
  sessionIndex = Math.max(0, Math.min(sessionQueue.length - 1, Number(parsed.index) || 0))
  if (!Array.isArray(parsed.s.reservations)) migrateSelections(session)
  // v1 snapshots already counted the current start but carried no journal.
  const playing=sessionQueue[sessionIndex]
  if (!parsed.s.activity && point?.sessionId && playing?.id===point.id) {
    const manual=point.added.includes(playing.id)
    const p=started(session.activity,session.mode,session.routes.get(playing.id),playing.id,playing.id,manual,point.sessionId)
    if(p) {
      p.at=session.playedAt[playing.id]??parsed.at
      p.length=playing.durationSec??undefined
    }
  }
  if (Date.now() - parsed.at > RESUME_MAX_AGE) {
    session.direction.feedback = []
    session.direction.intent = emptyIntent()
    session.direction.preferred = ''
    session.direction.avoid = []
    session.direction.diagnostics.streak = 0
    session.direction.plan = newPlan()
    session.boosted.clear()
    session.direction.last = []
    session.direction.course = undefined
    adjust(session.direction)
    session.direction.previousCourses = []
    session.direction.plan.rejected = []
    recentSkips.clear()
    sessionQueue = sessionQueue.slice(sessionIndex).filter((t,i) => !i || point?.added.includes(t.id))
    sessionIndex = 0
  }
  // A plain restore rehydrates the saved state. Only the player requesting
  // a live continuation has also refreshed the local library and play evidence.
  if (live) refreshProfile(session)
  return continuation()
}

function continuation() {
  if (!yandexConnected()) {
    sessionQueue = sessionQueue.filter((t,i)=> i<=sessionIndex || !t.id.startsWith('ym:') || point?.added.includes(t.id))
  }
  if (session && sessionQueue.length) reconcileReservations(session, sessionQueue, sessionIndex)
  const index = point?.id === sessionQueue[sessionIndex]?.id ? sessionIndex :
    point ? sessionQueue.findIndex(t => t.id === point?.id) : -1
  return { tracks: session?.reservations.size ? [...session.reservations.values()] : session?.stream ?? [], info: info(), queue: sessionQueue,
    index: index < 0 ? sessionIndex : index, point: index < 0 ? undefined : point }
}

/**
 * Идея 4: история сыгранного для «Реки сессии».
 *
 * Берём stream (что поток реально выдал) и playedAt (когда трек играл), плюс
 * маршруты «почему он здесь». После перезапуска данные читаются из
 * persisted-сессии: река должна переживать закрытие приложения.
 */
export function timeline(limit = 60): FlowTimelineItem[] {
  const max = Math.max(1, Math.min(Math.floor(Number(limit) || 60), 1000))
  if (events) return events.slice(-max)
  if (session) return buildTimeline(session.stream, session.playedAt, session.routes, max)
  const parsed = readSession()
  if (!parsed) return []
  if (Array.isArray(parsed.events)) return parsed.events.slice(-max)
  const rawRoutes = parsed.s.routes
  const routes = new Map<string, FlowRoute>(
    Array.isArray(rawRoutes) ? (rawRoutes as [string, FlowRoute][]) : []
  )
  const rawStream = parsed.s.stream
  const stream = Array.isArray(rawStream) ? (rawStream as Track[]) : []
  const rawPlayedAt = parsed.s.playedAt
  const playedAt =
    rawPlayedAt && typeof rawPlayedAt === 'object'
      ? (rawPlayedAt as Record<string, number>)
      : {}
  return buildTimeline(stream, playedAt, routes, max)
}

/** Общая сборка «реки»: порядок по времени, маршруты — если ещё в памяти. */
function buildTimeline(
  stream: Track[],
  playedAt: Record<string, number>,
  routes: Map<string, FlowRoute>,
  limit: number
): FlowTimelineItem[] {
  const items: FlowTimelineItem[] = stream.filter(t => playedAt[t.id] > 0).map((track) => ({
    track,
    playedAt: Number(playedAt[track.id]) || 0,
    route: routes.get(track.id)
  }))
  // stream уже хронологический; сортируем по времени там, где оно известно,
  // чтобы «река» не путалась после повторного проигрывания трека
  items.sort((a, b) => (a.playedAt || 0) - (b.playedAt || 0))
  return items.slice(-limit)
}

/** Older snapshots consumed a pool entry at selection and mixed the queue into stream. */
function migrateSelections(s: Session) {
  const played = new Set(s.activity.plays.flatMap(p => [p.track, p.original]))
  const history: Track[] = []
  for (const track of s.stream) {
    if (played.has(track.id) || s.playedAt[track.id] || point?.id === track.id) {
      history.push(track)
      continue
    }
    if (!s.routes.get(track.id)?.decision && !sessionQueue.some(t => t.id === track.id)) continue
    s.used.delete(track.id)
    s.keys.delete(trackKey(track))
    s.reservations.set(track.id, track)
  }
  s.stream = history
  for (const track of history) s.keys.add(trackKey(track))
  s.anchorYield.clear()
  s.anchorRecent = []
  s.artistCounts.clear()
  s.artistLastAt.clear()
  s.sinceLibrary = 0
  s.direction.experiments = 0
  s.tierDrawn = {hit:0, recent:0, deep:0}
  s.sourceDrawn = {track:0, artist:0}
  s.hitCounts.clear()
  s.albumCounts.clear()
  s.eraRecent = []
  s.longStreak = s.unexpectedDrawn = 0
  s.recentDurations = []
  const byId = new Map(history.map(t => [t.id, t]))
  for (const p of s.activity.plays) {
    const t = byId.get(p.track) ?? byId.get(p.original)
    if (!p.manual && t) accountSlot(s, t, s.routes.get(p.original), p.ordinal)
  }
}

function releaseReservation(s: Session, track: Track) {
  if (!s.reservations.delete(track.id)) return
  const route = s.routes.get(track.id)
  mark(s.activity, route, 'displaced')
  s.activity.displaced++
  if (s.used.has(track.id) || s.keys.has(trackKey(track))) return
  // Normally the song is still in the pool. Recreate a retired source only for
  // these unplayed songs, including those from pre-reservation snapshots.
  if (route?.sourceId === 'shelf' || !route?.sourceId) {
    if (!s.shelf.some(t => t.id === track.id)) s.shelf.push(track)
    return
  }
  if (route.anchorId && s.removedAnchors.has(route.anchorId)) return
  let pool = [...s.trackPools, ...s.pools].find(p => p.id === route.sourceId)
  if (!pool) {
    const anchor = s.direction.recentRoots.find(t => t.id === route.anchorId)
    pool = {id:route.sourceId, name:route.seed, source:'track', anchor, extra:!anchor,
      tracks:[], buckets:emptyBuckets(), known:false}
    s.trackPools.push(pool)
  }
  if (!pool.tracks.some(t => t.id === track.id)) {
    pool.tracks.push(track)
    pool.buckets[route.tier ?? 'deep'].push(track)
  }
}

function reconcileReservations(s: Session, queue: Track[], index: number) {
  const pending = new Set(queue.slice(index).map(t => t.id))
  for (const track of s.reservations.values()) {
    if (!pending.has(track.id)) releaseReservation(s, track)
  }
  // A concurrent refill can be acknowledged after another queue update.
  for (const t of queue.slice(index)) {
    if (!s.used.has(t.id) && s.routes.get(t.id)?.decision && !s.reservations.has(t.id))
      s.reservations.set(t.id, t)
  }
}

/** Очередь, которую сейчас показывает плеер, — для точного продолжения. */
export function setQueue(queue: Track[], index: number): void {
  revisionGeneration++
  sessionQueue = Array.isArray(queue) ? queue.slice() : []
  sessionIndex = Math.max(0, Math.min(sessionQueue.length - 1, Number(index) || 0))
  if(session) {
    session.activity.queue++
    reconcileReservations(session, sessionQueue, sessionIndex)
  }
  saveSession()
}

function loadFlowStores(): void {
  if (storeLoaded) return
  storeLoaded = true
  useModel(requestedVariant)
  const prior=readJson<Trial[]>(flowStorePath(trialFile),{fallback:[]}).value
  if(Array.isArray(prior)) trials=prior.slice(-100).filter(x=>x?.id&&['A','B'].includes(x.variant))
  if(trials.length) {
    const saved=readJson<TrialDiscovery[]>(flowStorePath(trialDiscoveryFile),{fallback:[]}).value
    if(Array.isArray(saved)) trialDiscoveries=saved.slice(-4000).filter(d=>d?.key && Number.isFinite(d.at))
  }
  const blocked = readJson<unknown>(flowStorePath('flow-blocked.json'), { fallback: [] })
  blockedArtists = Array.isArray(blocked.value)
    ? new Set(blocked.value.map((x) => flat(String(x))).filter(Boolean))
    : new Set()
  const list = readJson<unknown>(flowStorePath('flow-discoveries.json'), { fallback: [] })
  discoveriesMap = new Map()
  if (Array.isArray(list.value)) {
    for (const item of list.value as Discovery[]) {
      if (item?.name) discoveriesMap.set(flat(item.name), item)
    }
  }
  const taste = readJson<unknown>(flowStorePath('flow-taste.json'), { fallback: {} })
  trackTaste = new Map()
  artistTaste = new Map()
  manualArtists = new Set()
  artistNames = new Map()
  const now = Date.now()
  const value = (taste.value ?? {}) as {
    v?: number
    tracks?: Record<string, unknown>
    artists?: Record<string, unknown>
    manual?: unknown
    names?: Record<string, unknown>
  }
  // Идея 10: ручные пометки и красивые имена живут рядом с оценками.
  if (Array.isArray(value.manual)) {
    for (const raw of value.manual) {
      const key = flat(String(raw))
      if (key) manualArtists.add(key)
    }
  }
  for (const [key, raw] of Object.entries(value.names ?? {})) {
    if (typeof raw === 'string' && raw.trim()) artistNames.set(flat(key), raw.trim())
  }
  if (value.v === 2) {
    for (const [id, raw] of Object.entries(value.tracks ?? {})) {
      const entry = asTasteEntry(raw, now)
      if (entry) trackTaste.set(id, entry)
    }
    for (const [name, raw] of Object.entries(value.artists ?? {})) {
      const entry = asTasteEntry(raw, now)
      if (entry) artistTaste.set(flat(name), entry)
    }
  } else {
    // Миграция v1: счётчики пропусков и числовые вкусы артистов.
    for (const [id, raw] of Object.entries(value.tracks ?? {})) {
      if (typeof raw === 'number' && raw > 0) trackTaste.set(id, { score: -raw, at: now })
    }
    for (const [name, raw] of Object.entries(value.artists ?? {})) {
      if (typeof raw === 'number' && Math.abs(raw) > 0.01) {
        artistTaste.set(flat(name), { score: raw, at: now })
      }
    }
  }
  // Старые баны не должны жить вечно (F0-5): оценка затухает со временем.
  decayTaste(trackTaste)
  decayTaste(artistTaste)
  loadHeard()
  loadLearnedStores()
}

/** F0-4: загрузка памяти прослушанного (id → время последнего прослушивания). */
function loadHeard(): void {
  const raw = readJson<unknown>(flowStorePath('flow-heard.json'), { fallback: {} })
  heardAt = new Map()
  const now = Date.now()
  const value = (raw.value ?? {}) as { tracks?: Record<string, unknown> }
  for (const [id, at] of Object.entries(value.tracks ?? {})) {
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (now - at > HEARD_HARD_TTL) continue
    heardAt.set(id, at)
  }
}

function loadLearnedStores(): void {
  if (learnedLoaded) return
  learnedLoaded = true
  const raw = readJson<unknown>(flowStorePath(learnedFile(activeModel)), { fallback: {} })
  const value = (raw.value ?? {}) as {
    artists?: Record<string, unknown>
    anchors?: Record<string, unknown>
    sources?: Record<string, unknown>
  }
  const now = Date.now()
  const parseStat = (v: unknown): LearnedPoolStat | null => {
    if (!v || typeof v !== 'object') return null
    const o = v as { draws?: unknown; score?: unknown; at?: unknown }
    const draws = Number(o.draws)
    const score = Number(o.score)
    const at = Number(o.at)
    if (!Number.isFinite(draws) || !Number.isFinite(score) || !Number.isFinite(at)) return null
    return { draws: Math.max(0, Math.round(draws)), score, at: at > 0 ? at : now }
  }
  for (const [key, rawEntry] of Object.entries(value.artists ?? {})) {
    if (!rawEntry || typeof rawEntry !== 'object') continue
    const o = rawEntry as { score?: unknown; at?: unknown; plays?: unknown }
    const score = Number(o.score)
    const at = Number(o.at)
    if (!Number.isFinite(score) || !Number.isFinite(at)) continue
    const plays = Array.isArray(o.plays)
      ? o.plays
          .map((x) => Number(x))
          .filter((x) => Number.isFinite(x) && now - x <= 30 * 86_400_000)
          .slice(-50)
      : []
    learnedArtists.set(key, { score, at: at > 0 ? at : now, plays })
  }
  for (const [id, entry] of Object.entries(value.anchors ?? {})) {
    const stat = parseStat(entry)
    if (stat) learnedAnchors.set(id, stat)
  }
  for (const [id, entry] of Object.entries(value.sources ?? {})) {
    const stat = parseStat(entry)
    if (stat) learnedSources.set(id, stat)
  }
  for (const [key, entry] of learnedArtists) {
    const days = Math.max(0, (now - entry.at) / 86_400_000)
    const score = entry.score * Math.pow(TASTE_DECAY_PER_DAY, days)
    const plays = entry.plays.filter((x) => now - x <= 30 * 86_400_000)
    if (Math.abs(score) < 0.1 && !plays.length) learnedArtists.delete(key)
    else learnedArtists.set(key, { ...entry, score, at: now, plays })
  }
  const trim = (map: Map<string, LearnedPoolStat>, limit: number): void => {
    const weak: string[] = []
    for (const [id, entry] of map) {
      const days = Math.max(0, (now - entry.at) / 86_400_000)
      const score = entry.score * Math.pow(TASTE_DECAY_PER_DAY, days)
      if (Math.abs(score) < 0.1 && entry.draws === 0) weak.push(id)
      else map.set(id, { ...entry, score, at: now })
    }
    for (const id of weak) map.delete(id)
    if (map.size > limit) {
      for (const id of map.keys()) {
        map.delete(id)
        if (map.size <= limit) break
      }
    }
  }
  trim(learnedAnchors, 2000)
  trim(learnedSources, 1000)
}

function saveLearned(): void {
  if (!learnedLoaded) loadLearnedStores()
  saveFlowStore(learnedFile(activeModel), {
    v: 1,
    artists: Object.fromEntries(learnedArtists),
    anchors: Object.fromEntries(learnedAnchors),
    sources: Object.fromEntries(learnedSources)
  })
}

function learnedArtistPlays(key: string, days = 7): number {
  if (!key) return 0
  loadLearnedStores()
  const entry = learnedArtists.get(key)
  if (!entry) return 0
  const since = Date.now() - days * 86_400_000
  return entry.plays.filter((x) => x >= since).length
}

function rememberLearnedPlay(track: Track): void {
  const key = flat(artistOf(track))
  if (!key) return
  loadLearnedStores()
  const now = Date.now()
  const entry = learnedArtists.get(key) ?? { score: 0, at: now, plays: [] }
  entry.plays = [...entry.plays.filter((x) => now - x <= 30 * 86_400_000), now].slice(-50)
  entry.at = now
  learnedArtists.set(key, entry)
  saveLearned()
}

function bumpLearnedArtist(key: string, delta: number): void {
  if (!key) return
  loadLearnedStores()
  const entry = learnedArtists.get(key) ?? { score: 0, at: Date.now(), plays: [] }
  entry.score = Math.max(-30, Math.min(30, entry.score + delta))
  entry.at = Date.now()
  learnedArtists.set(key, entry)
}

function bumpLearnedStat(map: 'anchors' | 'sources', key: string, delta: number): void {
  if (!key) return
  loadLearnedStores()
  const entries = map === 'anchors' ? learnedAnchors : learnedSources
  const entry = entries.get(key) ?? { draws: 0, score: 0, at: Date.now() }
  entry.score = Math.max(-60, Math.min(60, entry.score + delta))
  entry.at = Date.now()
  entries.set(key, entry)
}

function learnedYield(map: 'anchors' | 'sources', key: string): void {
  if (!key) return
  loadLearnedStores()
  const entries = map === 'anchors' ? learnedAnchors : learnedSources
  const entry = entries.get(key) ?? { draws: 0, score: 0, at: Date.now() }
  entry.draws = Math.min(5000, entry.draws + 1)
  entry.at = Date.now()
  entries.set(key, entry)
}

function loadStations(): FlowStation[] {
  if (stationsLoaded) return stationsCache
  stationsLoaded = true
  const raw = readJson<unknown>(flowStorePath('flow-stations.json'), { fallback: [] })
  const list = Array.isArray(raw.value) ? raw.value : []
  const out: FlowStation[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const s = item as Partial<FlowStation>
    if (!s.id || !s.name || !s.options || typeof s.options !== 'object') continue
    const now = Date.now()
    out.push({
      id: String(s.id),
      name: String(s.name).slice(0, 80),
      options: sanitizeStationOptions(s.options as FlowOptions),
      createdAt: Number(s.createdAt) || now,
      updatedAt: Number(s.updatedAt) || Number(s.createdAt) || now
    })
  }
  stationsCache = out.slice(0, 40)
  return stationsCache
}

function sanitizeStationOptions(options: FlowOptions): FlowOptions {
  const out: FlowOptions = {}
  if (typeof options.novelty === 'number' && Number.isFinite(options.novelty)) {
    out.novelty = Math.max(0, Math.min(100, Math.round(options.novelty)))
  }
  if (options.tuning) out.tuning = settings(options.tuning)
  if (options.mode) out.mode = normalizeMode(options.mode)
  if (Array.isArray(options.startArtists)) {
    out.startArtists = options.startArtists
      .map(String)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 8)
  }
  if (typeof options.startGenre === 'string' && options.startGenre.trim()) {
    out.startGenre = options.startGenre.trim().slice(0, 40)
  }
  if (Array.isArray(options.includeSeeds)) {
    out.includeSeeds = options.includeSeeds
      .map(String)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 20)
  }
  if (Array.isArray(options.excludeSeeds)) {
    out.excludeSeeds = options.excludeSeeds
      .map(String)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 20)
  }
  return out
}

/** ??????????? ??????? ????????? (????????? ??????? ??? ???????). */
export function stations(): FlowStation[] {
  loadStations()
  return stationsCache.map((station) => ({ ...station, options: { ...station.options } }))
}

export function saveStation(name: string, options: FlowOptions): FlowStation[] {
  loadStations()
  const clean = String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  if (!clean) return stations()
  const now = Date.now()
  const opts = sanitizeStationOptions(options)
  const existing = stationsCache.find(
    (station) => station.name.toLowerCase() === clean.toLowerCase()
  )
  if (existing) {
    existing.options = opts
    existing.updatedAt = now
  } else {
    stationsCache.unshift({
      id: `st_${now.toString(36)}_${stationsCache.length.toString(36)}`,
      name: clean,
      options: opts,
      createdAt: now,
      updatedAt: now
    })
    stationsCache = stationsCache.slice(0, 40)
  }
  saveStations()
  return stations()
}

export function removeStation(id: string): FlowStation[] {
  loadStations()
  const before = stationsCache.length
  stationsCache = stationsCache.filter((station) => station.id !== String(id))
  if (stationsCache.length !== before) saveStations()
  return stations()
}

function saveStations(): void {
  void writeJson(flowStorePath('flow-stations.json'), stationsCache)
}

function rememberHeard(track: Track): void {
  if (!track?.id) return
  model.hear(trackKey(track))
  persistModel()
  heardAt.delete(track.id)
  heardAt.set(track.id, Date.now())
  if (heardAt.size > HEARD_LIMIT) {
    for (const id of heardAt.keys()) {
      heardAt.delete(id)
      if (heardAt.size <= HEARD_LIMIT) break
    }
  }
  saveFlowStore('flow-heard.json', { v: 1, tracks: Object.fromEntries(heardAt) })
}

export function asTasteEntry(value: unknown, now: number): TasteEntry | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Partial<TasteEntry>
  const score = typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : null
  if (score === null || Math.abs(score) < 0.01) return null
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0 ? entry.at : now
  return { score, at }
}

/** Загруженные оценки «стареют»: через месяц старый бан почти не действует. */
export function decayTaste(map: Map<string, TasteEntry>, now = Date.now()): void {
  for (const [key, entry] of map) {
    const days = Math.max(0, (now - entry.at) / 86_400_000)
    const score = entry.score * Math.pow(TASTE_DECAY_PER_DAY, days)
    if (Math.abs(score) < 0.1) map.delete(key)
    else map.set(key, { score, at: now })
  }
}

export function tasteOf(map: Map<string, TasteEntry>, key: string): number {
  return map.get(key)?.score ?? 0
}

/** Изменяет оценку и запоминает время: затухание считается от последнего события. */
export function applyTaste(map: Map<string, TasteEntry>, key: string, delta: number, now = Date.now()): void {
  if (!key || !Number.isFinite(delta) || !delta) return
  const prev = map.get(key)?.score ?? 0
  const score = Math.max(-TASTE_MAX, Math.min(TASTE_MAX, prev + delta))
  if (Math.abs(score) < 0.01) {
    map.delete(key)
    return
  }
  map.set(key, { score, at: now })
}

function isTasteBlocked(track: Track): boolean {
  loadFlowStores()
  return tasteOf(trackTaste, track.id) <= TRACK_BLOCK_SCORE
}

/** Слишком часто пропускаемый артист перестаёт попадать в поток. */
function isArtistTasteBlocked(name: string): boolean {
  loadFlowStores()
  return tasteOf(artistTaste, flat(name)) <= ARTIST_BLOCK_SCORE
}

/** S10: мелкие файлы «Течения» тоже пишем не чаще раза в 1.5 с на файл. */
function saveFlowStore(name: string, data: unknown): void {
  flowStorePending.set(name, data)
  if (flowStoreTimers.has(name)) return
  const timer = setTimeout(() => {
    flowStoreTimers.delete(name)
    flushFlowStore(name)
  }, FLOW_STORE_DELAY_MS)
  flowStoreTimers.set(name, timer)
}

function isBlocked(name: string): boolean {
  loadFlowStores()
  return blockedArtists.has(flat(name))
}

function rememberDiscovery(name: string, coverUrl?: string): void {
  loadFlowStores()
  const key = flat(name)
  if (!key || discoveriesMap.has(key)) return
  discoveriesMap.set(key, { name, coverUrl, at: Date.now() })
  saveFlowStore('flow-discoveries.json', [...discoveriesMap.values()].slice(-200))
}

/** Параллельные запросы с ограничением: страницы артистов тяжёлые. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = Array.from({ length: items.length }, (): R | null => null)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    while (next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch {
        out[i] = null
      }
    }
  })
  await Promise.all(workers)
  return out
}

function flat(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** YouTube-канал артиста: только такой id можно отдавать в musicArtist(). */
export function isYoutubeArtistId(id: unknown): boolean {
  return /^UC[\w-]{22}$/.test(String(id ?? '').trim())
}

/**
 * Ограничивает ожидание сетевого шага: если провайдер завис, поток не должен
 * висеть вечно. Промис не отменяется, но его результат после таймаута игнорируется.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T, failed?: () => void): Promise<T> {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      failed?.()
      resolve(fallback)
    }, Math.max(1, ms))
    promise.then(
      (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (done) return
        done = true
        clearTimeout(timer)
        failed?.()
        resolve(fallback)
      }
    )
  })
}

/** Запоминает человеческое имя артиста: ключ вкуса нормализован. */
function rememberArtistName(key: string, name: string): void {
  const clean = name?.trim()
  if (!key || !clean) return
  if (artistNames.get(key) !== clean) artistNames.set(key, clean)
}

/** Ключ трека по названию: без фитов и скобок, слова по алфавиту. */
function keyOf(title: string): string {
  return [...new Set(flat(title).split(' ').filter(Boolean))].sort().join(' ')
}

/**
 * S9: ключ дедупликации — название + первый артист. Раньше ключ был только по
 * названию, и две разные песни «Intro»/«Home» разных артистов считались одной:
 * вторая навсегда выпадала из «Течения».
 */
export function trackKey(track: Pick<Track, 'title' | 'artist' | 'artists'>): string {
  const title = keyOf(track.title)
  const artist = flat(track.artists?.[0]?.name ?? track.artist ?? '')
  return `${title}|${artist}`
}

const artistOf = (t: Track): string =>
  (t.artists?.[0]?.name ?? t.artist ?? '').split(',')[0].trim()

function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[list[i], list[j]] = [list[j], list[i]]
  }
  return list
}

/**
 * Пропускать ли артиста в жанровый поток: своих (помеченных другим жанром)
 * отсекаем, неизвестных пускаем — они соседи по графу и почти всегда в тему,
 * а теги для всех соседей тянуть слишком дорого.
 */
function keepArtist(s: Session, name: string): boolean {
  const key = flat(name)
  if (s.excluded.has(key) || s.blocked.has(key)) return false
  return true
}

const DERIVATIVE =
  /(slowed|reverb|nightcore|sped\s*up|speed\s*up|8d|cover|karaoke|instrumental|lyrics?|mashup|bootleg|remix|ремикс|кавер|караоке|замедлен|ускорен|реверб|реакц|смотрит|обзор|разбор|подкаст|интервью|react)/i

function isDerivative(title: string): boolean {
  return DERIVATIVE.test(title)
}

function isRecentYear(year: string | undefined): boolean {
  const n = Number(year)
  if (!Number.isFinite(n) || n < 1900) return false
  return n >= new Date().getFullYear() - 1
}

/** Хиты — начало каталога, новинки — свежие годы, остальное — глубина. */
function tierOf(track: Track, index: number): FlowTier {
  if ((track.plays ?? 0) >= 1_000_000 || (index < 3 && track.official && track.verified)) return 'hit'
  // «Новинка» — только если год действительно известен и свежий.
  if (isRecentYear(track.year)) return 'recent'
  return 'deep'
}

function emptyBuckets(): Record<FlowTier, Track[]> {
  return { hit: [], recent: [], deep: [] }
}

function anchorKey(track: Track): string {
  return `${flat(track.title)}|${flat(artistOf(track))}`
}

function uniqueAnchors(list: FlowAnchor[]): FlowAnchor[] {
  const seen = new Set<string>()
  const out: FlowAnchor[] = []
  for (const a of list) {
    if (!a?.track?.id) continue
    const key = anchorKey(a.track)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(a)
  }
  return out
}

let evidence = new Map<string,ListeningEvidence>()
let hasMemory = false
export function setEvidence(rows: ListeningEvidence[], available = true) {
  evidence = new Map(rows.map(row => [row.id,row]))
  if (!rows.length && session) session.libraryProfile = undefined
  hasMemory = available
}

function interest(t: Track, recent: boolean, now: number) {
  return listeningWeight(t, evidence.get(t.id), model.choices.get(t.id) ?? 0, recent, now)
}

function trustedHistory(t: Track): boolean {
  const play = evidence.get(t.id)
  if (tasteOf(trackTaste, t.id) < 0) return false
  if (play && play.days >= 2 && play.finishes && play.seconds >= 60) return true
  // The short history records starts. Avoid promoting a run of quick previews.
  if (hasMemory && !play && model.exposure.has('t:' + trackKey(t)) && (model.choices.get(t.id) ?? 0) < 2) return false
  // Накопленный вкус от автопрослушиваний не делает трек надёжным якорем:
  // только явный выбор (повтор/лайк) или трек, ещё не звучавший в потоке.
  return model.choices.has(t.id) || (!model.heard.has(trackKey(t)) && !heardAt.has(t.id))
}

function updateLibraryProfile(
  d: Session['direction'], lib: ReturnType<typeof snapshot>, history: Track[], shelf: Track[]
) {
  d.liked = lib.likes.map(t => t.id)
  d.familiarKeys = [...new Set([...lib.likes, ...lib.history].map(trackKey))]
  d.favoriteKeys = [...new Set([...shelf, ...lib.likes].map(trackKey))]
  d.favoriteArtists = [...new Set([...lib.likes, ...history.filter(t => model.choices.has(t.id))]
    .map(t => flat(artistOf(t))).filter(Boolean))]
  const now = Date.now()
  // Use different versions of the same recording as one listen. Keep the
  // recording available as a last resort in a very small library.
  const recentRecordings = new Map<string, number>()
  for (const t of lib.history) {
    const at = evidence.get(t.id)?.lastEngaged
    if (!at || now - at >= DAY) continue
    const key = trackKey(t)
    recentRecordings.set(key, Math.max(at, recentRecordings.get(key) ?? 0))
  }
  // Stable representatives outside the current anchors. Never sample the shuffled shelf.
  const liked = new Set(d.liked)
  const eligible = [...lib.likes, ...history].filter(t =>
    t.playable && !isTasteBlocked(t) && !isArtistTasteBlocked(artistOf(t)) && !isBlocked(artistOf(t)))
  const together = sharedListening(history, evidence, t => flat(artistOf(t)))
  const links = musicLinks()
  const tags = genreLookup()
  const artist = (t: Track) => flat(artistOf(t))
  const net = neighborhood({ pools: [], origin: () => undefined, links, tags, artist, together,
    sound: t => model.sounds.get(t.id) })
  d.tasteSeeds = representatives(eligible, artist, tags,
    t => (liked.has(t.id) ? 3 : 0) + interest(t, d.tuning.recent, now) +
      Math.min(3, tasteOf(trackTaste, t.id)), 48, net.spread)
  const dates = recordings([...lib.likes,...lib.history])
  const interests = activeModel==='B' ? interestProfiles({
    tracks:eligible, likes:liked, likedAt:lib.likedAt, evidence, choices:model.choices, now, tags, artist,
    key:trackKey, sound:t=>model.sounds.get(t.id), year:t=>scoringYear(dates.read(t),new Date(now).getFullYear()),
    discovery:key=>model.discoveries.get(key)
  }) : undefined
  return {
    recentRecordings, links, together, dates, interests,
    sound:soundLibrary([...lib.likes,...lib.history], model.sounds),
    patterns: listeningPatterns(history, evidence, artist, now),
    byArtist: artistSounds(history, artist, t => model.sounds.get(t.id)),
    releases: releaseTaste(history, evidence, new Date(now).getFullYear())
  }
}

/** Music played outside Flow changes the upcoming mix, never the saved playhead. */
function refreshProfile(s: Session) {
  const lib = snapshot()
  const d = s.direction
  const history = lib.history.filter(trustedHistory)
  const last = events?.at(-1)?.playedAt ?? 0
  const engaged = (t: Track) => evidence.get(t.id)?.lastEngaged ?? 0
  const since = Math.max(last, Date.now() - 2 * DAY)
  d.outside = history.filter(t => engaged(t) > since && !s.playedAt[t.id] && eligibleTrack(s, t))
    .sort((a, b) => engaged(b) - engaged(a)).slice(0, 3)
  s.libraryProfile = updateLibraryProfile(d, lib, history, s.shelf)
  s.libraryIds = new Set([...d.liked, ...lib.history.map(t => t.id)])
  s.libraryArtists = new Set([...lib.likes, ...history].map(t => flat(artistOf(t))).filter(Boolean))
  if (d.tuning.recent && d.outside.length) {
    if (switches(s.activity.variant).mood) d.intent = chooseIntent(d.outside[0])
    d.recent = [...new Set([...d.outside.map(t => flat(artistOf(t))), ...d.recent])].slice(0, 100)
  }
}

/**
 * Flow 2.0: единый вход чистого выбора якорей из flow/anchors.ts.
 * Доверенные лайки/история, жанры из локального кэша, явные реакции сессии
 * и запреты передаются без сети; старые роли остаются только для загрузки.
 */
function anchorSourceFor(
  s: Session | null,
  lib: ReturnType<typeof snapshot>,
  pass: (name: string) => boolean,
  opts: {
    manualTracks?: Track[]
    mode?: FlowMode
    control401?: boolean
    reactions?: Track[]
    removed?: Iterable<string>
    preferredArtists?: string[]
    preferredGenres?: string[]
    preferredGroup?: string
    tuning?: FlowSettings
    variant?: Variant
  } = {}
): AnchorSource {
  const eligible = (t: Track): boolean =>
    Boolean(t) &&
    t.playable !== false &&
    !isDerivative(t.title) &&
    tasteOf(trackTaste, t.id) >= 0 &&
    !isArtistTasteBlocked(t.artist) &&
    pass(t.artist)
  const likes = lib.likes.filter(eligible)
  const history = lib.history.filter((t) => trustedHistory(t) && eligible(t))
  const removed = new Set<string>(opts.removed ?? [])
  if (s) for (const key of s.removedAnchors) removed.add(key)
  const reactions = (opts.reactions ?? s?.anchorReactions ?? []).filter(eligible)
  const now = Date.now()
  const tuning = opts.tuning ?? s?.direction.tuning
  const flags=switches(opts.variant??s?.activity.variant??'A')
  const target=tuning?.recent ? s?.direction.feedback.at(-1) ?? history[0] : undefined
  const sound=target && model.sounds.get(target.id)
  return {
    budget:flags.quotas ? {
      recent:tuning?.recent!==false,
      fresh:t=>tuning?.freshness!=='any' && tuning?.freshness!=='classic' && !reissue(t) &&
        (!t.yearSource||t.yearSource==='row') && releaseBand(t.year,new Date(now).getFullYear())===0,
      fit:t=>{
        const signal=model.sounds.get(t.id)
        if(!signal) return 0
        if(tuning?.mood==='calm'||tuning?.mood==='energetic')
          return (signal.energy-0.5)*(tuning.mood==='calm'?-4:4)*(signal.confidence??1)
        return (similarity(signal,sound)-0.5)*4
      }
    }:undefined,
    likes,
    history,
    imported: (opts.variant ?? s?.activity.variant)==='B' && !(opts.control401 ?? s?.activity.control401)
      ? importedLikes(lib.likedAt) : undefined,
    likedAt: flags.mood && tuning?.recent===false ? {} : lib.likedAt ?? {},
    playedAt: flags.mood && tuning?.recent===false ? {} : lib.playedAt ?? {},
    tagsOf: genreLookup(),
    linksOf: musicLinks(),
    allowed: (t) => t.playable !== false && pass(artistOf(t)) && !isArtistTasteBlocked(artistOf(t)) &&
      extraArtists(t).every(name=>pass(name) && !isBlocked(name) && !isArtistTasteBlocked(name)),
    trustedHistory,
    manual: opts.manualTracks,
    reactions,
    removed: [...removed],
    preferredArtists: opts.preferredArtists,
    preferredGenres: opts.preferredGenres,
    preferredGroup: opts.preferredGroup ?? (s?.anchorGroup || undefined),
    mode: opts.mode ?? s?.mode,
    interest: t => interest(t, tuning?.recent !== false, now),
    variety: tuning?.variety,
    now
  }
}

function pickAnchors(
  lib: ReturnType<typeof snapshot>,
  startTracks: Track[],
  pass: (name: string) => boolean,
  opts: {
    mode?: FlowMode
    control401?: boolean
    variant?: Variant
    tuning?: FlowSettings
    preferredArtists?: string[]
    preferredGenres?: string[]
    reactions?: Track[]
    removed?: Iterable<string>
  } = {}
): AnchorSelection {
  return selectAnchors(
    anchorSourceFor(null, lib, pass, {
      manualTracks: startTracks.slice(0, ANCHORS),
      ...opts
    })
  )
}

function rememberAnchorReaction(s: Session, track: Track): void {
  if (!track?.id) return
  const key = flowAnchorKey(track)
  if (s.removedAnchors.has(track.id) || s.removedAnchors.has(key)) return
  const previous = s.anchorReactions.filter(t => t.id !== track.id && flowAnchorKey(t) !== key)
  s.anchorReactions = [...previous.slice(-19), track]
  s.anchorReactionTried.delete(track.id)
}

function poolsFrom(
  profiles: ({ id: string; name: string; tracks: Track[] } | null)[],
  libraryIds: Set<string>,
  used: Set<string>,
  keys: Set<string>,
  routes?: Map<string, FlowRoute>,
  routeFor?: (p: { id: string; name: string }) => FlowRoute,
  knownArtists?: Set<string>,
  source: 'artist' | 'track' = 'artist',
  anchor?: Track
): Pool[] {
  const pools: Pool[] = []
  const seenArtist = new Set<string>()
  for (const p of profiles) {
    if (!p || seenArtist.has(p.id)) continue
    seenArtist.add(p.id)
    const route = routeFor?.(p) ?? { seed: p.name }
    const pool: Pool = {
      id: p.id,
      name: p.name,
      tracks: [],
      known: Boolean(knownArtists?.has(flat(p.name))),
      source,
      anchor,
      buckets: emptyBuckets()
    }
    const rank = new Map(p.tracks.map((t, i) => [t.id, i]))
    for (const t of p.tracks) {
      if (!t.playable || libraryIds.has(t.id) || used.has(t.id) || isTasteBlocked(t)) continue
      const key = trackKey(t)
      if (!key || keys.has(key)) continue
      const tier = tierOf(t, rank.get(t.id) ?? 99)
      pool.tracks.push(t)
      pool.buckets[tier].push(t)
      if (!routes?.has(t.id)) routes?.set(t.id, { ...route, tier })
    }
    if (pool.tracks.length) pools.push(pool)
  }
  return pools
}

function routeTo(s: Session, p: { id: string; name: string }): FlowRoute {
  const seed = s.parents.get(p.id) ?? p.name
  return seed.toLowerCase() === p.name.toLowerCase() ? { seed } : { seed, via: p.name }
}

/** Удаляет выбранный трек из всех очередей пула. */
function takeTrack(pool: Pool, track: Track): void {
  pool.tracks = pool.tracks.filter((t) => t.id !== track.id)
  for (const tier of ['hit', 'recent', 'deep'] as FlowTier[]) {
    pool.buckets[tier] = pool.buckets[tier].filter((t) => t.id !== track.id)
  }
}

function allowed(s:Session, track:Track, liked:boolean): boolean {
  if (s.used.has(track.id) || s.keys.has(trackKey(track)) || !eligibleTrack(s,track)) return false
  const last = Math.max(s.playedAt[track.id] ?? 0, heardAt.get(track.id) ?? 0, model.heard.get(trackKey(track)) ?? 0)
  return Date.now() - last >= cooldown(tasteOf(trackTaste,track.id),liked,model.choices.get(track.id) ?? 0)
}

function eligibleTrack(s: Session, t: Track) {
  const permitted = (name: string) => !isBlocked(name) && keepArtist(s, name) && !isArtistTasteBlocked(name)
  return t.playable && !isTasteBlocked(t) && permitted(artistOf(t)) && extraArtists(t).every(permitted)
}

function sameRecordingGroup(a: Track, b: Track) {
  const album = albumKey(a)
  if (album && album === albumKey(b)) return true
  const artists = extraArtists(a)
  return extraArtists(b).some(name => artists.includes(name))
}

function poolRole(s: Session, pool: Pool): FlowAnchorRole | undefined {
  if (!pool.anchor) return undefined
  return s.anchors.find((a) => a.track.id === pool.anchor?.id)?.role
}

function poolsFromSources(s: Session, sources: FlowSourcePool[]): Pool[] {
  const pools: Pool[] = []
  const existing = new Set([...s.trackPools, ...s.pools].map((pool) => pool.id))
  for (const source of sources) {
    if (source.id.startsWith('chart:') || existing.has(source.id)) continue
    const buckets: Record<FlowTier, Track[]> = { hit: [], recent: [], deep: [] }
    const tracks: Track[] = []
    // Локальные подборки и свои плейлисты намеренно состоят из библиотеки;
    // релизы/чарт/провайдеры не должны дублировать уже знакомые треки.
    const allowLibrary = LOCAL_SOURCE_KINDS.has(source.kind)
    source.tracks.forEach((track, index) => {
      if (s.used.has(track.id) || s.keys.has(trackKey(track))) return
      if (!allowLibrary && s.libraryIds.has(track.id)) return
      if (!track.playable || isTasteBlocked(track)) return
      const tier = tierOf(track, index)
      buckets[tier].push(track)
      tracks.push(track)
    })
    if (tracks.length < (source.kind === 'release' ? 1 : 3)) continue
    pools.push({
      id: source.id,
      name: source.name,
      tracks,
      known: false,
      source: 'track',
      buckets,
      extra: true
    })
    existing.add(source.id)
  }
  return pools
}

/**
 * F1-1: вес пула для вероятностного выбора вместо жёсткой очереди.
 *
 * Жёсткие фильтры `trackAllowed` остаются для «нельзя подряд/дубль», но
 * «какой из допустимых артистов сейчас уместнее» решается взвешенной
 * случайностью: любимые и закреплённые артисты чаще, уставшие и низко
 * оценённые якоря — реже. Это даёт разные потоки от одного старта, не
 * превращаясь в чистый рандом.
 */
function poolWeight(s: Session, pool: Pool): number {
  const name = pool.source === 'artist' ? pool.name : pool.anchor ? artistOf(pool.anchor) : ''
  const key = flat(name)
  // F1-3: подборки и плейлисты — добавка к потоку, а не его основа.
  let weight = pool.extra ? 0.45 : 1
  if (pool.context) weight *= 4
  if (key) {
    if (s.boosted.has(key)) weight *= 2.5
    if (s.included.has(key)) weight *= 1.6
    // Накопленный вкус артиста: ±10 очков меняют частоту в 1.5–2.5 раза.
    // Идея 10: ручная настройка действует заметнее авто-обучения.
    const taste = tasteOf(artistTaste, key)
    const manual = manualArtists.has(key)
    weight *= Math.max(manual ? 0.1 : 0.2, 1 + taste * (manual ? 0.12 : 0.05))
    // Усталость артиста внутри сессии и между сессиями (за 7 дней).
    const count = s.artistCounts.get(key) ?? 0
    weight *= Math.max(0.25, 1 - count * 0.2)
    const recentPlays = learnedArtistPlays(key)
    weight *= 1 / (1 + Math.min(1.6, recentPlays * 0.3))
    const learnedArtist = learnedArtists.get(key)
    if (learnedArtist) weight *= Math.max(0.5, 1 + learnedArtist.score * 0.03)
  }
  if (pool.anchor) {
    const score = switches(s.activity.variant).rotation ? 0 : s.anchorScore.get(pool.anchor.id) ?? 0
    weight *= Math.max(0.25, 1 + score * 0.08)
    if(switches(s.activity.variant).rotation) {
      const result=assess(s.activity,s.mode,pool.anchor.id,pool.tracks.length,0)
      weight *= Math.max(0.2,1+result.posterior*0.6-result.fatigue)
    } else if ((s.anchorYield.get(pool.anchor.id) ?? 0) >= 8) weight *= 0.7
    const learned = learnedAnchors.get(pool.anchor.id)
    if (learned) {
      weight *= Math.max(0.35, 1 + learned.score * 0.04)
      weight *= 1 / Math.sqrt(1 + Math.min(10, learned.draws) * 0.25)
    }
  } else if (pool.extra) {
    const learned = learnedSources.get(pool.id)
    if (learned) {
      weight *= Math.max(0.45, 1 + learned.score * 0.06)
      // неизведанные источники чуть интереснее исчерпанных
      weight *= 1 / Math.sqrt(1 + Math.min(8, learned.draws) * 0.35)
    }
  }
  return weight
}

function genreLookup() {
  const cache = new Map<string,string[]>()
  return (track:Track) => {
    const name = artistOf(track)
    if (!cache.has(name)) cache.set(name,cachedTagsOf(name).map(t=>t.id))
    return cache.get(name)!
  }
}

function styleNetwork(s: Session, tags: ReturnType<typeof genreLookup>) {
  const anchors = new Map(s.direction.recentRoots.map(t => [t.id, t]))
  for (const a of s.anchors) anchors.set(a.track.id, a.track)
  for (const p of s.trackPools) if (p.anchor) anchors.set(p.anchor.id, p.anchor)
  return neighborhood({
    control401:s.activity.control401,
    pools: s.trackPools, tags, links: s.libraryProfile?.links, together: s.libraryProfile?.together,
    artist: t => flat(artistOf(t)), sound: t => model.sounds.get(t.id),
    origin: t => anchors.get(s.routes.get(t.id)?.anchorId ?? '')
  })
}

const soundCache = new WeakMap<Session, {
  pools: Pool[]
  sizes: number[]
  sounds: ReturnType<typeof neighborSounds>
}>()
function soundReader(s: Session) {
  const direct = (t: Track) => model.sounds.get(t.id) ?? s.libraryProfile?.sound.read(t)
  const pools = [...s.trackPools, ...s.pools]
  let cached = soundCache.get(s)
  if (!cached || cached.pools.length !== pools.length ||
      pools.some((p,i) => cached!.pools[i] !== p || cached!.sizes[i] !== p.tracks.length)) {
    cached = {pools, sizes:pools.map(p => p.tracks.length), sounds:neighborSounds(pools,direct)}
    soundCache.set(s,cached)
  }
  const related = cached.sounds
  return (t: Track) => direct(t) ?? related.get(t.id)
}

// Standard Windows installs use A. Explicit preferences must work there too,
// without switching the listener's learned model or the other experiment flags.
function moodEnabled(s: Session) {
  return switches(s.activity.variant).mood ||
    (s.activity.variant === 'A' && requestedMood(s.direction.tuning, s.mode) !== 'any')
}

function planner(s: Session, tags: ReturnType<typeof genreLookup>, history: Group[], ahead: Track[], reorder = false) {
  const d = s.direction
  const plan = d.plan
  const streak = d.diagnostics.streak
  const target = targets(s.mode, s.novelty, d.tuning.variety, plan, streak)
  const familiar = new Set(d.familiarKeys)
  const favorites = new Set(d.favoriteKeys)
  const artists = d.favoriteArtists.length ? new Set(d.favoriteArtists) : s.libraryArtists
  const liked = new Set(d.liked)
  const rejectedTags = new Set(plan.rejected.flatMap(tags))
  const rejectedSources = new Set(
    plan.rejected.map((t) => s.routes.get(t.id)?.sourceId).filter((id) => id && id !== 'shelf')
  )
  function closeToSkips(t: Track, source: string) {
    return rejectedSources.has(source) || tags(t).some((tag) => rejectedTags.has(tag))
  }
  function trusted(artist: string, group: Group) {
    return (
      group === 'artist' ||
      group === 'favorite' ||
      s.libraryArtists.has(artist) ||
      s.included.has(artist) ||
      d.core.includes(artist) ||
      s.boosted.has(artist)
    )
  }
  const now = Date.now()
  const roots = s.anchors.filter(a=>a.role!=='adjacent' && a.role!=='unexpected')
  const rootIds = new Set(roots.map(a=>a.track.id))
  const manualIds = new Set(roots.filter(a=>a.role==='manual').map(a=>a.track.id))
  const flags={...switches(s.activity.variant), mood:moodEnabled(s)}
  const enhanced=flags.mood && !s.activity.control401
  const desired = requestedMood(d.tuning, s.mode)
  const scale = enhanced && (desired !== 'any' || controls(d).some(x => x.kind === 'tooCalm' || x.kind === 'tooEnergetic'))
    ? moodScale(model.sounds.values()) : undefined
  const feedback = d.tuning.recent ? [...d.feedback, ...d.outside.slice().reverse()] :
    flags.mood ? d.feedback.filter(t=>d.preferred===t.id || manualIds.has(t.id)) : d.feedback
  const outside = new Set(d.tuning.recent ? d.outside.map(t => t.id) : [])
  const past = reorder || s === session ? d.last : [...s.stream, ...s.reservations.values()].slice(-5)
  const tail = [...past, ...ahead.filter(t => t.id !== past.at(-1)?.id)]
  const network = styleNetwork(s, tags)
  const styles = stylePlan(network, {
    recent: tail, feedback, rejected: plan.rejected, course: d.course,
    variety: d.tuning.variety, thematic: Boolean(d.genre || manualIds.size)
  })
  const { patterns, byArtist, releases, interests } = s.libraryProfile ?? {}
  const period = d.tuning.clock ? patterns?.at(now) : undefined
  const mood = moodPlan({
    modern: flags.mood, control401:s.activity.control401, tuning: d.tuning, mode: s.mode, feedback,
    intent: enhanced ? d.intent.focus : undefined,
    adjustment: controls(d).find(x=>x.kind!=='old' && x.kind!=='tired')??d.adjustment,
    latest: patterns?.latest ?? [], habitual: period?.examples ?? [],
    read: enhanced ? soundReader(s) : t => model.sounds.get(t.id), artist: t => flat(artistOf(t)), byArtist
  })
  const year=new Date(now).getFullYear()
  const dates=s.libraryProfile?.dates??recordings([])
  const resolved=new Map<string,Track>()
  const dated=(t:Track)=>{
    if(!flags.dates)return t
    const hit=resolved.get(t.id)
    if(hit)return hit
    const cached=albumDates.year(t)
    const row= !t.year && cached ? {...t,year:cached,yearSource:'album' as const}:t
    const card=dates.read(row)
    const approved=scoringYear(card,year)
    const result=approved===t.year?t:{...t,year:approved}
    resolved.set(t.id,result)
    return result
  }
  const played=flags.dates?s.activity.plays.flatMap(p=>!p.manual&&p.band!=null?[p.band]:[]):undefined
  const forward=ahead.slice(1).filter(t=>!point?.added.includes(t.id))
  const era = releasePlan(d.tuning.freshness, flags.dates?forward.map(dated):tail, flags.dates?undefined:releases, year,played)
  const modifiers=controls(d)
  const reference=modifiers.find(x=>x.kind==='vibe'||x.kind==='mood')
  const choice=reference&&network.describe(reference.track)
  const tired=modifiers.find(x=>x.kind==='tired')
  let projected=forward.length
  for(let i=0;i<forward.length;i++) mood.advance(true)
  function redirect(t: Track, anchor?: Track) {
    if(tired && tired.remaining>projected && extraArtists(t).some(a=>extraArtists(tired.track).includes(a)))return -10000
    const change=reference
    if (!change || !choice || change.remaining<=projected) return 0
    const performers=extraArtists(change.track)
    const link = network.match(network.describe(t, anchor), choice)
    if (change.kind === 'mood') return -Math.max(0, link) * 55
    const same = extraArtists(t).some(a => performers.includes(a))
    return (anchor?.id === change.track.id ? 32 : 0) + link * 21 - (same ? 45 : 0)
  }
  const dna = directions({
    control401:s.activity.control401,
    seeds: [...roots.map(a=>a.track), ...feedback, ...d.tasteSeeds.filter(t=>keepArtist(s,artistOf(t)))],
    adjacent:s.anchors.filter(a=>!rootIds.has(a.track.id)).map(a=>a.track),
    feedback, rejected:plan.rejected, genre:d.genre, recent:tail.slice(-4),
    tags, artist:t=>flat(artistOf(t)), sound:t=>model.sounds.get(t.id),
    source:t=>s.routes.get(t.id)?.sourceId,
    together:s.libraryProfile?.together,
    weight:t=>(manualIds.has(t.id)?24:rootIds.has(t.id)?5:0) +
      (d.preferred===t.id?12:0) + (liked.has(t.id)?4:0) +
      (d.tuning.recent && d.recent.includes(flat(artistOf(t)))?2:0) +
      interest(t, d.tuning.recent, now) +
      Math.min(4, tasteOf(trackTaste,t.id)+(model.choices.get(t.id)??0))
  })
  const forgotten=(t:Track)=>{
    const last=Math.max(s.playedAt[t.id]??0, model.heard.get(trackKey(t))??0, heardAt.get(t.id)??0)
    return last>0 && now-last>60*DAY && (liked.has(t.id)||model.choices.has(t.id)||tasteOf(trackTaste,t.id)>=1)
  }
  let gap=0
  for (const t of tail.slice(-12)) gap=nextGap(gap, forgotten(t))
  const recent = [...history]
  let seconds = s.stats.seconds + ahead.reduce((sum, t) => sum + duration(t), 0)
  let mix = balance(recent, target)
  let phase = chapter(seconds, plan)
  let first = true
  return {
    mood, flags, dated, enhanced, scale,
    recent(artist: string, t: Track) {
      return Math.max(patterns?.interest.get(artist) ?? 0, recentInterest(evidence.get(t.id)?.lastEngaged, now),
        d.recent.includes(artist) ? (patterns?.interest.get(artist) ?? 0.65) : 0)
    },
    advance(t: Track, group?: Group, anchor?: Track) {
      first = false
      dna.advance(t)
      styles.advance(t, anchor, Boolean(group))
      mood.advance(Boolean(group))
      if (group) {era.advance(dated(t)); projected++}
      gap=nextGap(gap, forgotten(t))
      seconds += duration(t)
      phase = chapter(seconds, plan)
      if (group) recent.push(group)
      mix = balance(recent, target)
    },
    classify(t: Track, key: string, artist: string, adjacent: boolean): Group {
      if (liked.has(t.id) || favorites.has(key) || model.choices.has(t.id) || tasteOf(trackTaste, t.id) >= 1)
        return 'favorite'
      if (s.libraryIds.has(t.id) || familiar.has(key) || model.heard.has(key) || heardAt.has(t.id))
        return 'heard'
      if (artists.has(artist) || s.boosted.has(artist)) return 'artist'
      return adjacent ? 'bold' : 'similar'
    },
    safe(t: Track, artist: string, source: string, group: Group) {
      if (enhanced && mood.keepSound()) {
        const {sound, mode, target} = mood.describe(t, undefined, undefined)
        const axis = mode ?? desired
        const {alignment, confidence} = moodEvidence(axis, scale?.(sound) ?? sound)
        const aligned = axis === 'any' ? similarity(sound, target) > 0.65 : confidence >= 0.55 && alignment >= 0.1
        return aligned && !d.avoid.includes(artist) && !closeToSkips(t, source)
      }
      if (d.avoid.includes(artist) || !trusted(artist, group)) return false
      if (streak === 3) return group === 'favorite'
      return streak < 5 || !closeToSkips(t, source)
    },
    score(t: Track, pool: Pool, group: Group, adjacent: boolean, artist: string) {
      const known =
        group === 'artist' || group === 'favorite' || s.included.has(artist) || s.libraryArtists.has(artist)
      const close = closeToSkips(t, pool.id)
      const avoided = d.avoid.includes(artist)
      const reliable = trusted(artist, group)
      const manual =
        pool.context ||
        s.included.has(artist) ||
        poolRole(s, pool) === 'manual' ||
        pool.anchor?.id === d.preferred
      const continuing = phase.accepted && pool.id === plan.acceptedSource
      const develop =
        adjacent && target.bold > 0 ? phase.bridge * (continuing ? 26 : phase.accepted ? 8 : 15) : 0
      const arc =
        phase.home * (known ? 9 : adjacent ? -10 : -3) +
        develop +
        (group === 'similar' ? (1 - phase.home) * 7 : group === 'bold' && !target.bold ? -20 : 0)
      let recovery = close ? -15 : 0
      if (first && streak >= 5) {
        if (reliable && !avoided) recovery += close ? 25 : 85
        if (!close && !avoided && adjacent && !reliable) recovery += 32
      } else if (first && streak >= 3 && group === 'favorite' && !avoided) recovery += 95
      else if (first && streak >= 2 && reliable && !avoided) recovery += 65
      const match = dna.measure(t,pool.id,pool.anchor)
      const move = transition(match,target.bold>0 ? phase.bridge : 0)
      const key = trackKey(t)
      const justHeard = now - (s.libraryProfile?.recentRecordings.get(key) ?? 0) < DAY
      const fatigue = model.fatigue(key,artist,now)
      const recalled = recall({
        group, gap, streak, manual, forgotten: forgotten(t),
        home: match.home, continuity: match.continuity, fatigue
      })
      const adjustment = streak>=2 ? 0 : (move.score - fatigue + (recalled ? 24 : 0)) * (manual ? 0.25 : 1)
      const style = styles.score(t, pool.anchor, mood.keepSound())
      const affinity = pool.anchor ? interest(pool.anchor, d.tuning.recent, now) : 0
      const recentPlay = pool.anchor && outside.has(pool.anchor.id)
      const byTime = period && !d.course && !mood.current()
        ? Math.max(period.affinity(artist), pool.anchor ? period.affinity(flat(artistOf(pool.anchor))) * 0.7 : 0) : 0
      const newer=modifiers.some(x=>x.kind==='old'&&x.remaining>projected)
      const row=dated(t)
      const indirect=flags.dates && t.yearSource==='album' && !row.year && !reissue(t) &&
        releaseBand(t.year,year)===0 && d.tuning.freshness!=='any' && d.tuning.freshness!=='classic'
      const suspect=flags.dates && !row.year && reissue(t) &&
        (newer || d.tuning.freshness==='auto' || d.tuning.freshness==='fresh')
      const age=era.score(row,newer)+(indirect && !newer?5:0)-(suspect?32:0)
      const personal = s.activity.control401 || !interests?.size || manual || streak>=2 ? 0 : interests.score(
        row, model.sounds.get(t.id), group!=='favorite' && group!=='heard',
        d.tuning.mood==='any' && s.mode!=='calm' && s.mode!=='energetic' && !mood.current() && !modifiers.length,
        flags.dates && d.tuning.freshness==='auto' && !newer)
      const promote=pool.id.startsWith('rel:') && (!flags.dates ||
        (d.tuning.freshness!=='any' && d.tuning.freshness!=='classic' && releaseBand(row.year,year)===0))
      if(flags.transitions && streak>=2 && rejectedSources.has(pool.id)) recovery-=55
      if (enhanced && mood.keepSound() && streak >= 2)
        recovery = (reliable && !avoided ? 12 : 0) - (close ? 25 : 0) - (rejectedSources.has(pool.id) ? 55 : 0)
      return {
        age,
        score: recovery + (manual ? 12 : 0) + (mix[group] + arc) * (manual ? 0.35 : 1) + adjustment +
          age + personal + redirect(t, pool.anchor) + byTime * 9 + (promote ? 9 : 0) +
          style.score + affinity * 1.65 + (recentPlay ? 20 : 0) - (justHeard ? 200 : 0),
        reason: style.directed ? 'По выбранному направлению' : recalled ? 'Давно не звучало' :
          recentPlay ? 'По недавним прослушиваниям' :
            promote ? 'Из новых релизов' :
            byTime > 0.5 ? 'Часто слушаете в это время' :
            move.bridge && !streak && !manual ? 'Переход между направлениями' : undefined
      }
    }
  }
}

function evaluate(
  s: Session,
  schedule: ReturnType<typeof planner>,
  track: Track,
  pool: Pool,
  prev: Track | undefined,
  tags: ReturnType<typeof genreLookup>,
  index: number,
  agreement: number,
  source: number,
  group: Group,
  relative?: number,
  reserved = false
) {
  const d = s.direction
  const name = flat(artistOf(track))
  const anchor = pool.anchor
  const root = anchor && (s.anchors.some((a) => a.track.id === anchor.id) ||
    d.course?.seeds.includes(anchor.id) || (d.adjustment?.kind === 'vibe' && d.adjustment.track.id === anchor.id) ||
    d.outside.some(t => t.id === anchor.id) ||
    s.anchorReactions.some(t => t.id === anchor.id))
  // A continuation from a completed song has a known link to this session.
  // Treating every such row as an experiment can deadlock the quota when
  // the primary pools run out and no more starts can advance it.
  const direct = Boolean(root || pool.id.startsWith('ym:similar:') ||
    (anchor && (d.preferred === anchor.id || s.secondHopSeeds.has(anchor.id))) ||
    (anchor && s.routes.get(track.id)?.selection && s.routes.get(track.id)?.hop === 1))
  const genre = tags(track)
  const nearby = (other: Track) => genre.some((g) => tags(other).includes(g))
  const connected = (other: Track) =>
    nearby(other) ||
    other.id === anchor?.id ||
    (anchor && flat(artistOf(anchor)) === flat(artistOf(other))) ||
    s.routes.get(other.id)?.sourceId === pool.id
  const positive=schedule.flags.mood && !d.tuning.recent ? [] : d.feedback
  const sessionFit = positive.slice(-6).filter(connected).length
  const previous = !prev ? 0.5 : connected(prev) ? 1 : genre.length && tags(prev).length ? 0.1 : 0.5
  const { sound, target: targetSound, bonus, mode: moodOverride } = schedule.mood.describe(track, anchor, prev)
  const depth = s.artistDepth.get(pool.id) ?? 0
  const known = s.libraryArtists.has(name)
  const preferred = s.boosted.has(name) || (Boolean(anchor) && d.preferred === anchor?.id)
  const core = genre.some((g) => d.genres.includes(g))
  const rooted = d.core.includes(name) || (anchor && d.core.includes(flat(artistOf(anchor))))
  const similar = positive.some((t) => flat(artistOf(t)) === name)
  const parent = flat(s.parents.get(pool.id) ?? '')
  const neighbor = depth === 1 && (d.core.includes(parent) || s.included.has(parent))
  const affinity = Math.min(
    1,
    (core ? 0.7 : neighbor ? 0.65 : 0.45) + sessionFit * 0.2 + (similar ? 0.22 : 0)
  )
  const play = evidence.get(track.id)
  // Evidence supplies a prior for untrained songs. Never replay logged events into training.
  const prior = play && !model.choices.has(track.id) && !tasteOf(trackTaste,track.id)
    ? Math.min(5,play.days + play.finishes * 0.5 + play.seconds/600) : 0
  const trust = rooted || core || s.included.has(name) ? 5 : 0
  const score = s.activity.control401 ? controlRank : rank
  return score(
    {
      track,
      anchor,
      known,
      library: group === 'favorite',
      direct,
      relative,
      reserved,
      familiarTrack: group === 'favorite' || group === 'heard',
      context: Boolean(pool.context || s.included.has(name) || genre.includes(d.genre)),
      distant: depth > 1 || Boolean(anchor && !root && !direct) || poolRole(s, pool) === 'unexpected',
      feedback: tasteOf(trackTaste, track.id),
      artistTaste: tasteOf(artistTaste, name),
      source: source + prior + trust + bonus + (poolRole(s, pool) === 'manual' ? 8 : 0),
      recent: schedule.recent(name, track),
      affinity,
      previous,
      agreement,
      rank: index,
      fatigue: Math.min(4, d.last.filter(t => flat(artistOf(t)) === name ||
        (albumKey(track) && albumKey(t) === albumKey(track))).length +
        (play && Date.now()-play.last < DAY ? 2 : 0) +
        (sound && d.last.slice(-3).filter(t => similarity(sound,model.sounds.get(t.id)) > 0.9).length >= 2 ? 1 : 0)),
      sound,
      moodSound: schedule.scale?.(sound),
      targetSound,
      moodOverride,
      sinceLibrary: s.sinceLibrary,
      skippedArtist: d.avoid.includes(name),
      preferred
    },
    {
      mode: s.mode, modern:schedule.flags.mood, dates:schedule.flags.dates,
      cautious: schedule.enhanced && s.activity.automatic < d.intent.cautiousUntil,
      tuning: d.tuning,
      novelty: s.novelty,
      streak: d.diagnostics.streak,
      position: s.activity.automatic,
      experiments: d.experiments
    },
    model
  )
}

function albumKey(track: Track) {
  return track.albumId || (track.album ? flat(artistOf(track)) + ':' + flat(track.album) : '')
}

// A rolling cost, shared by initial selection and reaction-driven reordering.
// Repeats stay possible if every remaining candidate hits the same limit.
function windowCost(s: Session, recent: Track[]) {
  const sources = new Map<string, number>()
  const artists = new Map<string, number>()
  const albums = new Map<string, number>()
  const seeds = new Map<string, number>()
  const bump = (m: Map<string,number>, k?: string) => { if (k) m.set(k,(m.get(k) ?? 0)+1) }
  for (const t of recent.slice(-7)) {
    const route = s.routes.get(t.id)
    bump(sources,route?.anchorId)
    if (route?.anchorId) bump(seeds,flat(route.seed))
    bump(albums,albumKey(t))
    for (const name of extraArtists(t)) bump(artists,name)
  }
  const penalty = (n = 0) => n >= 2 ? 1000 * (n-1) : n * 5
  return (t: Track, id?: string, seed?: string) =>
    penalty(sources.get(id ?? '')) + penalty(seeds.get(flat(seed ?? ''))) +
    penalty(albums.get(albumKey(t))) + penalty(Math.max(0,...extraArtists(t).map(a => artists.get(a) ?? 0)))
}

// Project the free slots on top of *played* sources. The projection lives
// for one pass only and can never become feedback or anchor statistics.
function sourceWindow(s: Session, ahead:Track[]) {
  const ids=s.activity.plays.filter(p=>!p.manual).slice(-20).map(p=>p.anchor)
  for(const t of ahead.slice(1)) if(!point?.added.includes(t.id))ids.push(s.routes.get(t.id)?.anchorId)
  const counts=new Map<string,number>()
  for(const id of ids.slice(-20)) if(id) counts.set(id,(counts.get(id)??0)+1)
  return {
    cost(id?:string) {
      if(!id || s.direction.course?.seeds.includes(id) || s.direction.preferred===id) return 0
      const n=counts.get(id)??0
      return n===0 ? -3 : n===1 ? 0 : Math.min(20,8*(n-1))
    },
    advance(id?:string) {
      if(ids.length>=20) {
        const old=ids[ids.length-20]
        if(old) counts.set(old,(counts.get(old)??0)-1)
      }
      ids.push(id)
      if(id)counts.set(id,(counts.get(id)??0)+1)
    }
  }
}

/** Apply one automatic slot to a private forecast, or commit it after playback starts. */
function accountSlot(s: Session, track: Track, route: FlowRoute | undefined, ordinal = s.activity.automatic) {
  const tier = route?.tier
  const artist = flat(artistOf(track))
  const album = flat(track.album ?? '')
  const bump = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)
  s.sinceLibrary = route?.selection?.group === 'favorite' ? 0 : s.sinceLibrary + 1
  if (route?.selection?.experiment) s.direction.experiments++
  if (tier) s.tierDrawn[tier]++
  if (s.pools.some(p => p.id === route?.sourceId && p.source === 'artist')) s.sourceDrawn.artist++
  else s.sourceDrawn.track++
  if (artist) {
    bump(s.artistCounts, artist)
    s.artistLastAt.set(artist, ordinal)
    if (tier === 'hit') bump(s.hitCounts, artist)
  }
  if (album) bump(s.albumCounts, album)
  if (route?.anchorId) {
    if (s.anchors.some(a => a.track.id === route.anchorId && a.role === 'unexpected')) s.unexpectedDrawn++
    s.anchorRecent = [...s.anchorRecent, route.anchorId].slice(-ANCHOR_WINDOW)
    bump(s.anchorYield, route.anchorId)
  }
  const year = Number(track.year)
  if (Number.isFinite(year) && year >= 1900)
    s.eraRecent = [...s.eraRecent, String(Math.floor(year / 10) * 10)].slice(-30)
  s.longStreak = (track.durationSec ?? 0) > 360 ? s.longStreak + 1 : 0
  if (track.durationSec && track.durationSec > 0) s.recentDurations = [...s.recentDurations, track.durationSec].slice(-8)
}

function forecast(s: Session, queued: Track[]) {
  const copy = {
    ...s, activity: {...s.activity}, direction: {...s.direction}, tierDrawn: {...s.tierDrawn},
    sourceDrawn: {...s.sourceDrawn}, artistCounts: new Map(s.artistCounts), artistLastAt: new Map(s.artistLastAt),
    hitCounts: new Map(s.hitCounts), albumCounts: new Map(s.albumCounts), anchorYield: new Map(s.anchorYield)
  }
  const advance = (t: Track) => {
    copy.activity.automatic++
    accountSlot(copy, t, s.routes.get(t.id))
  }
  queued.forEach(advance)
  return { copy, advance }
}

/** Fast skips leave unstarted rows behind the playhead. The player still
 * deduplicates against them. Use the same window for drawing, estimating
 * supply and choosing new sources, without recording a play or a skip. */
function occupiedRecordings(s: Session) {
  const rows = [...(s === session ? sessionQueue : []), ...s.reservations.values()]
  const ids = new Set(rows.map(t => t.id))
  const keys = new Set(rows.map(trackKey))
  return {
    has: (t: Track, key?: string) => ids.has(t.id) || keys.has(key ?? trackKey(t)),
    add: (t: Track) => { ids.add(t.id); keys.add(trackKey(t)) }
  }
}

export function draw(s: Session, want: number, rescue = false, reviseQueue = false): Track[] {
  const out: Track[] = []
  const d = s.direction
  const liked = new Set(d.liked)
  const yandex = yandexConnected()
  const pools =
    rescue && d.diagnostics.streak === 3 && (!moodEnabled(s) || s.activity.control401)
      ? []
      : [...s.trackPools, ...s.pools].filter((pool) => !pool.id.startsWith('chart:'))
  const shelf: Pool = {
    id: 'shelf',
    name: 'Ваша библиотека',
    tracks: s.shelf,
    buckets: emptyBuckets(),
    known: true,
    extra: true,
    source: 'track'
  }
  pools.push(shelf)
  const tags = genreLookup()
  const votes = new Map<string, Set<string>>()
  const voters = new Set<string>()
  const matches = new Map<string, Set<string>>()
  const peaks = new Map<string, number>()
  const ahead = !rescue && s === session ? sessionQueue.slice(sessionIndex, sessionIndex + 10)
    .filter((t, i) => !reviseQueue || !i || point?.added.includes(t.id)) : []
  const pending = s === session ? ahead.slice(1).filter(t => !point?.added.includes(t.id)) : [...s.reservations.values()]
  const history = [...d.plan.played, ...pending.flatMap(t => s.routes.get(t.id)?.selection?.group ?? [])].slice(-40)
  const projection = forecast(s, pending)
  const projected = projection.copy
  const schedule = planner(s, tags, history, ahead)
  // Counterfactual rank of the same eligible rows. Keep the actual prefix, noise and model fixed.
  const comparison:Session|undefined=shadow && s.activity.debug && (s.activity.variant==='A' || s.activity.control401)
    ? {...projected,activity:{...projected.activity,variant:'B',control401:false}}:undefined
  const alternate=comparison && planner(comparison,tags,history,ahead,s===session)
  const tail = s === session ? [...d.last, ...ahead.slice(1)] : [...s.stream, ...pending].slice(-7)
  const occupied = occupiedRecordings(s)
  const confirmations = new Map<string,Set<string>>()
  const considered = pools.reduce((n,p)=>n+p.tracks.length,0)
  const candidates = pools.flatMap((pool) =>
    pool.tracks.flatMap((track, index) => {
      if (!yandex && (track.id.startsWith('ym:') || pool.id.startsWith('ym:'))) return []
      const key = trackKey(track)
      if (occupied.has(track, key) || !allowed(s, track, liked.has(track.id))) return []
      const support=confirmations.get(key) ?? new Set<string>()
      support.add(pool.id)
      confirmations.set(key,support)
      const sources = matches.get(key) ?? new Set<string>()
      // Multiple anchors from the same feed do not independently confirm a recording.
      const family = pool.anchor ? 'radio' : pool.source === 'artist' ? 'catalog' : pool.id.split(':')[0]
      sources.add(track.provider + ':' + family)
      matches.set(key, sources)
      const artist = flat(artistOf(track))
      if (pool.anchor?.id.startsWith('yt:') && artist) {
        const voter = flat(artistOf(pool.anchor))
        voters.add(voter)
        const set = votes.get(artist) ?? new Set<string>()
        set.add(voter)
        votes.set(artist,set)
      }
      const catalog = track.provider + ':' + artist
      if (artist && track.plays && track.plays > 0)
        peaks.set(catalog, Math.max(peaks.get(catalog) ?? 0, track.plays))
      const role = poolRole(s, pool)
      const adjacent =
        role === 'adjacent' ||
        role === 'unexpected' ||
        (s.artistDepth.get(pool.id) ?? 0) > 1 ||
        Boolean(pool.anchor && !role && pool.anchor.id !== d.preferred &&
          !(d.adjustment?.kind === 'vibe' && d.adjustment.track.id === pool.anchor.id) &&
          !d.outside.some(t => t.id === pool.anchor?.id) && !d.course?.seeds.includes(pool.anchor.id))
      const group = schedule.classify(track, key, artist, adjacent)
      if (
        rescue &&
        (!schedule.safe(track, artist, pool.id, group) || sessionQueue.some((q) => q.id === track.id))
      )
        return []
      return [{ track, pool, index, key, artist, sources, catalog, adjacent, group }]
    })
  )
  const anchorCount = new Set(candidates.map((c) => c.pool.anchor?.id).filter(Boolean)).size
  const quota = Math.max(ANCHOR_QUOTA, Math.ceil(ANCHOR_WINDOW / Math.max(1, anchorCount)) + 1)
  const balance=sourceWindow(s,ahead)
  const actualUse=new Map<string,number>()
  if(schedule.flags.rotation || comparison) for(const play of s.activity.plays.slice(-100)) {
    if(!play.manual && play.anchor && play.ordinal>s.activity.automatic-ANCHOR_WINDOW)
      actualUse.set(play.anchor,(actualUse.get(play.anchor)??0)+1)
  }
  const candidatesWithPlays = new Set(
    candidates
      .filter((c) => c.track.plays != null && c.track.plays < (peaks.get(c.catalog) ?? 0))
      .map((c) => c.catalog)
  )
  const ranked = candidates.map((c) => {
    const peak = peaks.get(c.catalog)
    const relative =
      peak && c.track.plays != null && c.track.plays >= 0 && candidatesWithPlays.has(c.catalog)
        ? Math.sqrt(c.track.plays / peak)
        : undefined
    return { ...c, relative, agreement: c.sources.size - 1 }
  })
  while (out.length < want) {
    const prev = out.at(-1) ?? tail.at(-1)
    const cost = windowCost(s, [...tail, ...out])
    const step = projected.activity.automatic
    if (comparison) comparison.activity.automatic = step
    const weights = new Map(pools.map((pool) => [pool.id, Math.log2(Math.max(0.1, poolWeight(projected, pool))) * 3]))
    const top:Factors[]=[]
    const coverage=new Map<string,boolean>()
    let altBest=-Infinity
    let altPriority=-Infinity
    let altIndex:number|undefined
    const altWeights=comparison && new Map(pools.map(p=>[p.id,Math.log2(Math.max(0.1,poolWeight(comparison,p)))*3]))
    let eligible=0
    let best:
      | {
          track: Track
          pool: Pool
          score: number
          result: NonNullable<ReturnType<typeof rank>>
          tier: FlowTier
          selection: NonNullable<FlowRoute['selection']>
        }
      | undefined
    for (const { track, pool, index, key, artist, group, adjacent, relative, agreement } of ranked) {
      if (occupied.has(track, key)) continue
      const consecutive = prev && sameRecordingGroup(track, prev)
      const pressure = (rotation:boolean) => {
        if(!pool.anchor) return 0
        if(!rotation) return projected.anchorRecent.filter(id => id === pool.anchor?.id).length>=quota ? 80 : 0
        return balance.cost(pool.anchor.id) + ((actualUse.get(pool.anchor.id)??0)>=quota ? 80 : 0)
      }
      const repeatCost=pressure(schedule.flags.rotation)
      const gap = step - (projected.artistLastAt.get(artist) ?? -100)
      const tooClose = !rescue && !reviseQueue && gap < 2 && !s.included.has(artist)
      const result = evaluate(
        projected,
        schedule,
        track,
        pool,
        prev,
        tags,
        index,
        agreement,
        weights.get(pool.id) ?? 0,
        group,
        relative
      )
      if (!result) continue
      const category = result.experiment ? 'bold' : group
      const planned = schedule.score(track, pool, category, adjacent, artist)
      const score =
        result.score + planned.score -
        cost(track,pool.anchor?.id,pool.anchor ? artistOf(pool.anchor) : undefined) -
        (consecutive || tooClose ? 50000 : 0) - repeatCost +
        (pool.anchor?.id === d.preferred && artist !== flat(artistOf(pool.anchor)) ? 18 : 0) +
        Math.max(0,(votes.get(artist)?.size ?? 0)-1) * 4 * (1-(votes.get(artist)?.size ?? 0)/Math.max(1,voters.size)) +
        random() * (2 + d.tuning.variety / 10) -
        (gap < 5 ? 7 : 0)
      if(alternate && comparison && altWeights) {
        const other=evaluate(comparison,alternate,track,pool,prev,tags,index,agreement,altWeights.get(pool.id)??0,group,relative)
        if(other) {
          const altScore=score+repeatCost-pressure(alternate.flags.rotation)-result.score-planned.score+other.score+
            alternate.score(track,pool,other.experiment?'bold':group,adjacent,artist).score
          if(other.priority>altPriority || (other.priority===altPriority && altScore>altBest)) {
            altBest=altScore
            altPriority=other.priority
            altIndex=candidates.findIndex(c=>c.track.id===track.id)
          }
        }
      }
      eligible++
      // One recording may be reachable through several providers. Count it
      // once per decision, before any sound from this playback can be measured.
      if (!coverage.get(key)) coverage.set(key,result.confidence>=0.55)
      if (s.activity.debug) {
        const aheadOf=(f:Factors)=>result.priority>(f.priority??0) || (result.priority===(f.priority??0) && score>f.score)
        if (top.length<4 || aheadOf(top[3])) {
          const candidate=candidates.findIndex(c=>c.track.id===track.id)
          const found=top.findIndex(item=>item.candidate===candidate)
          if(found<0 || aheadOf(top[found])) {
            if(found>=0) top.splice(found,1)
            top.push({candidate,score,priority:result.priority,mood:result.moodFit,age:planned.age,source:weights.get(pool.id)??0,
              repeats:repeatCost+cost(track,pool.anchor?.id,pool.anchor?artistOf(pool.anchor):undefined),confidence:result.confidence})
            top.sort((a,b)=>(b.priority??0)-(a.priority??0) || b.score-a.score)
            top.splice(4)
          }
        }
      }
      if (!best || result.priority > best.result.priority ||
          (result.priority === best.result.priority && score > best.score))
        best = {
          track,
          pool,
          score,
          result: planned.reason ? {...result,reason:planned.reason} : result,
          tier: tierOf(track, index),
          selection: { group: category, adjacent, index, relative, agreement, experiment: result.experiment }
        }
    }
    if (!best) break
    const { track: picked, pool: pickedPool, tier: pickedTier, result } = best
    balance.advance(pickedPool.anchor?.id)
    alternate?.advance(picked,best.selection.group,pickedPool.anchor)
    schedule.advance(picked, best.selection.group, pickedPool.anchor)
    occupied.add(picked)
    s.reservations.set(picked.id, picked)
    d.features = [...d.features.filter(([id]) => id !== picked.id).slice(-79), [picked.id, result.features]]
    out.push(picked)
    // Draw totals are retained for older diagnostics only. Policy uses actual starts plus this projection.
    if (s.libraryArtists.has(flat(artistOf(picked)))) s.knownDrawn++
    else s.newDrawn++
    if (pickedPool.anchor) {
      const root = pickedPool.anchor
      d.recentRoots = [...d.recentRoots.filter(t => t.id !== root.id).slice(-23), root]
      actualUse.set(root.id, (actualUse.get(root.id) ?? 0) + 1)
    }
    if (pickedPool.extra) {
      // F1-3: у подборки нет «якоря-трека» — честно показываем её название.
      s.routes.set(picked.id, {
        seed: pickedPool.name,
        tier: pickedTier,
        library: s.libraryIds.has(picked.id),
        sourceId: pickedPool.id
      })
    } else if (pickedPool.source === 'track' && pickedPool.anchor) {
      s.routes.set(picked.id, {
        seed: artistOf(pickedPool.anchor),
        via: pickedPool.anchor.title,
        anchor: pickedPool.anchor.title,
        anchorId: pickedPool.anchor.id,
        hop: s.secondHopSeeds.has(pickedPool.anchor.id) ? 2 : 1,
        tier: pickedTier,
        sourceId: pickedPool.id
      })
    } else {
      const route = s.routes.get(picked.id) ?? { seed: pickedPool.name }
      s.routes.set(picked.id, { ...route, tier: pickedTier, sourceId: pickedPool.id })
    }
    const route = s.routes.get(picked.id)
    if (route) {
      select(s.activity,route,s.mode,d.tuning,considered,eligible,top,altIndex)
      route.confirmations=[...(confirmations.get(trackKey(picked))??[])].filter(id=>id!==pickedPool.id)
      route.selection = best.selection
      route.evidence = {...result.evidence,candidates:coverage.size,reliable:[...coverage.values()].filter(Boolean).length}
      route.fit = Math.max(0, Math.min(100, Math.round(result.score)))
      route.reason = result.reason
      const facts:string[]=[]
      if(route.anchor) facts.push('Похож на «'+route.anchor+'»')
      else if(route.library) facts.push('Из вашей библиотеки')
      else if(pickedPool.id.startsWith('rel:')) facts.push('Из подборки релизов')
      else if(pickedPool.name) facts.push('Источник — '+pickedPool.name)
      const year=schedule.dated(picked).year
      const card=s.libraryProfile?.dates.read(picked)
      if(schedule.flags.dates && d.tuning.freshness!=='any' && card?.original && year)
        facts.push((card.source==='library'?'Запись из библиотеки · ':'Год в каталоге · ')+year)
      route.moodMatch = result.moodMatch
      route.explanation=facts.join('. ')
    }
    projection.advance(picked)
    s.cursor++
  }

  d.plan.drawn = [...history, ...out.flatMap(t => s.routes.get(t.id)?.selection?.group ?? [])].slice(-40)
  trimSession(s)
  return out
}

/** Не даём сессии расти бесконечно: очередь и маршруты старых треков не нужны. */
function trimSession(s: Session): void {
  if (Object.keys(s.playedAt).length > 1200)
    s.playedAt = Object.fromEntries(Object.entries(s.playedAt).sort((a,b)=>b[1]-a[1]).slice(0,800))
  for (const map of [s.artistCounts,s.artistLastAt,s.hitCounts,s.albumCounts,s.anchorScore,s.anchorYield]) capStore(map,2000)
  if (s.used.size > 4000) s.used = new Set([...s.used].slice(-3000))
  if (s.keys.size > 4000) s.keys = new Set([...s.keys].slice(-3000))
  if (s.trackPools.length > 80) {
    const roots = new Set(s.anchors.map(a => a.track.id))
    const keep = s.trackPools.filter(p => roots.has(p.anchor?.id ?? ''))
    const extra = s.trackPools.filter(p=>p.tracks.length && !roots.has(p.anchor?.id ?? ''))
    s.trackPools = [...keep,...extra.slice(-Math.max(1,80-keep.length))]
  }
  if (s.stream.length > MAX_STREAM) s.stream = s.stream.slice(-MAX_STREAM)
  if (s.routes.size <= MAX_ROUTES) return
  const keep = new Set([...s.stream.map((t) => t.id), ...s.reservations.keys()])
  for (const id of s.routes.keys()) {
    if (s.routes.size <= MAX_ROUTES) break
    if (!keep.has(id)) s.routes.delete(id)
  }
}

/** Трек-граф: YouTube Music Up next для каждого якоря. */
async function trackPoolsFor(
  anchors: FlowAnchor[],
  libraryIds: Set<string>,
  used: Set<string>,
  keys: Set<string>,
  routes: Map<string, FlowRoute>,
  libraryArtists: Set<string>,
  hop = 1
): Promise<Pool[]> {
  const sourceAnchors = anchors.filter(
    (a) => a.track && /^(yt|sc):/.test(a.track.id)
  )
  if (!sourceAnchors.length) return []
  const results = await mapLimit(sourceAnchors, 5, async (a) => {
    const key = `${a.track.id}:${ANCHOR_RELATED}`
    const hit = relatedCache.get(key)
    let list: Track[]
    if (hit) {
      list = hit
    } else {
      list = await withTimeout(
        (a.track.id.startsWith('sc:')
          ? soundcloud.relatedTracks(a.track.id, AbortSignal.timeout(7500))
          : youtube.relatedTracks(a.track.id.slice(3), ANCHOR_RELATED)).catch(() => [] as Track[]),
        8000,
        [] as Track[]
      )
      if (list.length) relatedCache.set(key, list)
    }
    return { anchor: a.track, tracks: list.filter((t) => t.id !== a.track.id) }
  })

  const pools: Pool[] = []
  for (const item of results) {
    if (!item || !item.tracks.length) continue
    const anchor = item.anchor
    const pool = poolsFrom(
      [{ id: `anchor:${anchor.id}`, name: artistOf(anchor), tracks: item.tracks }],
      libraryIds,
      used,
      keys,
      routes,
      () => ({ seed: artistOf(anchor), via: anchor.title, anchor: anchor.title, hop }),
      libraryArtists,
      'track',
      anchor
    )[0]
    if (pool) pools.push(pool)
  }
  return pools
}

async function expand(sessionArg: Session | null = session): Promise<boolean> {
  const s = sessionArg
  if (!s) return false
  if (!s.artists.length) return false
  // F1-2: ходим по кругу artist-графа, а не только по первым пяти семенам,
  // иначе второй круг всегда топчется на одних и тех же соседях.
  const start = s.artistsCursor % s.artists.length
  const ordered = [...s.artists.slice(start), ...s.artists.slice(0, start)]
  const anchors = ordered.slice(0, 5)
  s.artistsCursor = (start + anchors.length) % s.artists.length
  const profiles = await mapLimit(anchors, 3, (a) =>
    withTimeout(
      youtube
        .musicArtist({
          id: isYoutubeArtistId(a.id) ? a.id : undefined,
          name: a.name
        })
        .catch(() => null),
      8000,
      null
    )
  )
  const seen = new Set<string>()
  const candidates: { id: string; name: string; parent: { id: string; name: string }; depth: number }[] = []
  const rounds = Math.max(0,...profiles.map(p => p?.related.length ?? 0))
  outer: for (let round = 0; round < rounds; round++) for (let i = 0; i < profiles.length; i++) {
    const p = profiles[i]
    const anchor = anchors[i]
    if (!p || !anchor) continue
    const anchorKey = isYoutubeArtistId(anchor.id) ? anchor.id : p.id
    const parentDepth = s.artistDepth.get(anchorKey) ?? s.artistDepth.get(anchor.id) ?? anchor.depth ?? 0
    const depth = parentDepth + 1
    // Глубже двух шагов не уходим: граф размывается и тянет лишнюю сеть.
    if (depth > 1) continue
    const r = p.related[round]
    if (r) {
      if (seen.has(r.id) || s.known.has(r.id)) continue
      if (!keepArtist(s, r.name)) continue
      seen.add(r.id)
      candidates.push({ id: r.id, name: r.name, parent: anchor, depth })
      if (candidates.length >= RING2_PICKS) break outer
    }
  }
  if (!candidates.length) return false
  for (const c of candidates) {
    s.known.add(c.id)
    s.parents.set(c.id, s.parents.get(c.parent.id) ?? c.parent.name)
    s.artistDepth.set(c.id, c.depth)
    s.artists.push({ id: c.id, name: c.name, depth: c.depth })
  }
  const withTracks = await mapLimit(candidates, 3, (c) =>
    withTimeout(
      youtube.musicArtist({ id: c.id, name: c.name }).catch(() => null),
      8000,
      null
    )
  )
  const pools = poolsFrom(
    withTracks.map((p) => (p ? { id: p.id, name: p.name, tracks: p.tracks } : null)),
    s.libraryIds,
    s.used,
    s.keys,
    s.routes,
    (p) => routeTo(s, p),
    s.libraryArtists
  )
  if (!pools.length) return false
  s.pools.push(...pools)
  return true
}

/**
 * S2: заголовок потока. UI передаёт `sourceTitle` (альбом/плейлист/трек, из
 * которого запустили «Течение»), и заголовок должен это отражать. Ширину
 * строки ограничиваем, чтобы она не ломала шапку FlowView.
 */
export function flowTitle(sourceTitle?: string): string {
  const clean = (sourceTitle ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'Течение'
  const clipped = clean.length > 40 ? `${clean.slice(0, 39).trimEnd()}…` : clean
  return `Течение: ${clipped}`
}

export interface StartContext {
  title: string
  /** треки контекста (в т.ч. вне библиотеки), ставшие manual-якорями */
  manualTracks: Track[]
  /** имена артистов контекста */
  artistNames: string[]
  /** артисты контекста, которых нет в локальных данных → в includeSeeds */
  includeSeeds: string[]
}

/**
 * S2: разбор контекста запуска без сети.
 *
 * `startTracks` принимаются как manual-якоря, если трек playable — раньше
 * трек вне лайков/истории молча игнорировался, и «Течение из плейлиста»
 * фактически запускалось по библиотеке. Для `startArtists`: если артист есть
 * в данных, его треки становятся якорями; иначе имя уходит в includeSeeds.
 */
export function startContext(
  lib: ReturnType<typeof snapshot>,
  options: FlowOptions
): StartContext {
  const manualTracks: Track[] = []
  const seen = new Set<string>()
  const push = (t: Track | undefined): void => {
    if (!t?.id || !t.playable || seen.has(t.id)) return
    if (manualTracks.length >= ANCHORS) return
    seen.add(t.id)
    manualTracks.push(t)
  }
  for (const t of (options.startTracks ?? []).slice(0, ANCHORS)) push(t)

  const artistNames = (options.startArtists ?? [])
    .map((name) => String(name ?? '').trim())
    .filter(Boolean)
    .slice(0, ANCHORS)

  const libTracks = [...lib.likes, ...lib.history]
  const inData = new Set(libTracks.map((t) => flat(artistOf(t))).filter(Boolean))
  for (const name of artistNames) {
    if (!inData.has(flat(name))) continue
    for (const t of libTracks) {
      if (flat(artistOf(t)) !== flat(name)) continue
      push(t)
      if (manualTracks.length >= ANCHORS) break
    }
  }

  return {
    title: flowTitle(options.sourceTitle),
    manualTracks,
    artistNames,
    includeSeeds: artistNames.filter((name) => !inData.has(flat(name)))
  }
}

/**
 * Запуск: библиотека → любимые артисты → соседи → пулы.
 *
 * S2: контекст запуска (`startArtists`/`startTracks`/`sourceTitle`) теперь
 * учитывается: артисты контекста становятся artist-семенами, треки — ручными
 * якорями (даже вне библиотеки), а `sourceTitle` попадает в заголовок потока.
 */
/** Холодный старт без библиотеки: чарт как первые опорные треки. */
async function coldStartTracks(pass: (artist:string) => boolean): Promise<Track[]> {
  try {
    const chart = await youtube.topChart('ru')
    const artists = new Set<string>()
    const seeds: Track[] = []
    for (const t of chart.items) {
      const name = flat(artistOf(t))
      if (!name || artists.has(name) || !t.playable || isDerivative(t.title) || isTasteBlocked(t) ||
        !pass(artistOf(t)) || extraArtists(t).some(a=>!pass(a) || isArtistTasteBlocked(a))) continue
      seeds.push(t)
      artists.add(name)
      if (seeds.length===8) break
    }
    return seeds
  } catch {
    return []
  }
}

/** Семя артиста: не-YouTube id заменяем на YouTube-канал, найденный по имени. */
async function resolveFlowSeed(seed: FlowSeed): Promise<FlowSeed | null> {
  if (seed.id && isYoutubeArtistId(seed.id)) return seed
  const name = seed.name?.trim()
  if (!name) return null
  const found = await withTimeout(
    youtube.musicSearchArtist(name).catch(() => null),
    7000,
    null
  )
  if (!found) return null
  return {
    ...seed,
    id: found.id,
    name: seed.name || found.name,
    coverUrl: seed.coverUrl ?? found.coverUrl
  }
}

/**
 * Запуск: библиотека → любимые артисты → соседи → пулы.
 *
 * Спринт 1: явный контекст (жанр/артист/трек/плейлист) получает свои пулы до
 * первого draw(); запуск защищён поколением от перезаписи старым ответом;
 * семена не-YouTube провайдеров нормализуются в YouTube-каналы по имени;
 * пустой библиотеке помогает холодный старт из чарта.
 */
export function cancelStart() { startGeneration++ }

export async function start(
  options: FlowOptions = {}
): Promise<{ title: string; seeds: FlowSeed[]; tracks: Track[] }> {
  loadFlowStores()
  const arm:Variant = !pilot ? requestedVariant : trials.length%2 ?
    trials.at(-1)?.variant==='A'?'B':'A' : trialCoin(2)?'B':'A'
  const variant:Variant = pilot401 ? 'B' : arm
  const control = control401 || (pilot401 && arm==='A')
  const generation = ++startGeneration
  const throwIfStale = (): void => {
    if (generation !== startGeneration) {
      throw new Error('Запуск потока отменён новым запуском')
    }
  }
  // F2-4: режим потока задаёт пресет новизны и весов; явная новизна важнее.
  const tuning = settings(options.tuning)
  const mode = normalizeMode(options.mode)
  const preset = FLOW_MODES[mode]
  const requested = options.novelty ?? preset.novelty ?? PRESET.novelty
  const novelty = Math.max(0, Math.min(100, Math.round(requested)))
  const lib = snapshot()
  // F2-1: контекст из своей музыки — плейлист, сохранённый альбом, жанр из
  // кэша genres.json. Явно переданные startTracks остаются первыми.
  const contextTracks: Track[] = []
  if (options.startPlaylistId) {
    const playlist = playlists.get(String(options.startPlaylistId))
    if (playlist?.tracks.length) contextTracks.push(...playlist.tracks.slice(0, 24))
  }
  if (options.startAlbumId) {
    const album = savedAlbums.list().find((item) => item.id === String(options.startAlbumId))
    if (album?.tracks.length) contextTracks.push(...album.tracks.slice(0, 24))
  }
  let startArtists = options.startArtists
  if (options.startGenre) {
    const byGenre = cachedArtistsByGenre(options.startGenre)
    if (!byGenre.length) {
      const genre = FLOW_GENRES.find(g => g.id === options.startGenre)
      const tracks = await withTimeout(youtube.musicSearchAll((genre?.name ?? options.startGenre) + ' music').then(r=>r.tracks.slice(0,12)).catch(()=>[]),8000,[])
      throwIfStale()
      contextTracks.push(...tracks.filter(t => t.playable))
      if (!contextTracks.length) throw new Error('Не удалось загрузить музыку')
    }
    startArtists = [...(startArtists ?? []), ...byGenre.slice(0, 12)]
  }
  const flowOptions: FlowOptions = {
    ...options,
    startArtists,
    startTracks: contextTracks.length
      ? [...contextTracks, ...(options.startTracks ?? [])].slice(0, ANCHORS * 2)
      : options.startTracks
  }
  if (mode === 'moment' && tuning.recent && !flowOptions.startTracks?.length && !startArtists?.length) {
    flowOptions.startTracks = lib.history.filter(trustedHistory).slice(0,5)
  }
  const ctx = startContext(lib, flowOptions)
  const includeNames = [
    ...new Set([
      ...(options.includeSeeds ?? []).map((n) => n.trim()).filter(Boolean),
      // S2: артисты контекста, которых нет в данных, — тоже включаемые семена
      ...ctx.includeSeeds
    ])
  ]
  const excludedNames = (options.excludeSeeds ?? []).map((n) => n.trim()).filter(Boolean)

  const libraryIds = new Set([...lib.likes, ...lib.history].map((t) => t.id))
  const history = withModel(variant,()=>lib.history.filter(trustedHistory))
  const libraryArtists = new Set([...lib.likes, ...history].map(t => flat(artistOf(t))).filter(Boolean))
  const excludedKeys = new Set(excludedNames.map(flat))
  const includedKeys = new Set([...includeNames, ...ctx.artistNames].map(flat))

  const passName = (name: string): boolean => {
    const key = flat(name)
    if (isBlocked(name)) return false
    return !excludedKeys.has(key)
  }

  const anchorOpts = {
    variant,
    control401:control,
    mode,
    tuning,
    preferredArtists: ctx.artistNames,
    preferredGenres: options.startGenre ? [options.startGenre] : undefined
  }
  let anchorSelection = withModel(variant,()=>pickAnchors(lib, ctx.manualTracks, passName, anchorOpts))
  let anchors = anchorSelection.anchors
  if (!anchors.length) {
    // Спринт 3: холодный старт — чарт вместо ошибки «добавьте лайки».
    const cold = await coldStartTracks(passName)
    throwIfStale()
    if (cold.length) {
      // Chart seeds provide supply only. Never feed them back as deliberate choices.
      anchorSelection = {anchors:cold.map(track=>({track,role:'core'})),group:''}
      anchors = anchorSelection.anchors
    }
  }
  if (!anchors.length) {
    throw new Error('Пока мало любимых треков — добавьте несколько лайков, и поток соберётся.')
  }

  const used = new Set<string>()
  const keys = new Set<string>()
  const routes = new Map<string, FlowRoute>()
  const seedWeight = new Map<string, number>()

  const favorites = lib.likes.filter(t=>t.playable && !isTasteBlocked(t))
  const forgotten = favorites.filter(t=>lib.playedAt[t.id] && Date.now()-lib.playedAt[t.id]>60*DAY)
  const shelf = [...new Map([...shuffle(forgotten).slice(0,40),...shuffle(favorites).slice(0,100),
    ...withModel(variant,()=>history.filter(t=>tasteOf(trackTaste,t.id)>0 || model.choices.has(t.id)).slice(0,60))]
    .map(t=>[t.id,t])).values()]

  const knownArtists = new Set(
    [...lib.likes, ...lib.history].map((t) => artistOf(t).toLowerCase()).filter(Boolean)
  )

  // Параллельно запускаем независимые сетевые шаги старта.
  const trackPoolsPromise = trackPoolsFor(anchors.slice(0,5), libraryIds, used, keys, routes, libraryArtists)
  const remainingPools = () => trackPoolsFor(anchors.slice(5), libraryIds, used, keys, routes, libraryArtists)
  const sourceAnchors = [...uniqueAnchors(anchors).map((a) => a.track), ...ctx.manualTracks]
  let readySources: FlowSourcePool[] | undefined
  const sourcesPromise = withTimeout(
    gatherFlowSources(sourceAnchors).catch(() => [] as FlowSourcePool[]),
    12000,
    [] as FlowSourcePool[]
  ).then(pools => (readySources = pools))
  const rawSeeds: FlowSeed[] = []
  const rawSeedNames = new Set<string>()
  for (const anchor of uniqueAnchors(anchors)) {
    const name = artistOf(anchor.track)
    const key = flat(name)
    if (!key || rawSeedNames.has(key)) continue
    rawSeedNames.add(key)
    rawSeeds.push({
      id: anchor.track.artistId,
      name,
      coverUrl: anchor.track.coverUrl,
      weight: 0
    })
  }
  for (const name of ctx.artistNames) {
    const key = flat(name)
    if (!key || rawSeedNames.has(key)) continue
    rawSeedNames.add(key)
    const fromLib = [...lib.likes, ...lib.history].find((t) => flat(artistOf(t)) === key)
    rawSeeds.push({
      id: fromLib?.artistId && isYoutubeArtistId(fromLib.artistId) ? fromLib.artistId : undefined,
      name,
      coverUrl: fromLib?.coverUrl,
      weight: 0
    })
  }
  const resolvedRaw = rawSeeds.slice(0,16)
  throwIfStale()

  const anchorSeeds: FlowSeed[] = []
  const seenSeed = new Set<string>()
  for (const seed of resolvedRaw) {
    if (!seed) continue
    const key = flat(seed.name)
    if (!key || seenSeed.has(key)) continue
    seenSeed.add(key)
    anchorSeeds.push(seed)
  }

  const seedByName = new Map<string, FlowSeed>()
  for (const seed of anchorSeeds) seedByName.set(flat(seed.name), seed)
  const initialArtists = [...new Set([...ctx.artistNames,...anchorSeeds.slice(0,4).map(seed=>seed.name)])]
  const contextProfilesPromise = mapLimit(initialArtists.slice(0, 8), 3, async (name) => {
    const seed = seedByName.get(flat(name))
    const ref = seed?.id && isYoutubeArtistId(seed.id) ? { id: seed.id, name: seed.name } : { name }
    return withTimeout(
      youtube.musicArtist(ref).catch(() => null),
      8000,
      null
    )
  })

  const trackPoolsRaw = await trackPoolsPromise
  throwIfStale()
  let background = trackPoolsRaw.length >= 4 ? remainingPools() : null
  if (!background) trackPoolsRaw.push(...await remainingPools())
  const contextProfiles = ctx.artistNames.length || !trackPoolsRaw.length ? await contextProfilesPromise : []
  // Use cached releases on the first draw without waiting for slow providers.
  const sourcePools: FlowSourcePool[] = readySources ?? []
  throwIfStale()

  // 4.3: второй круг (expand()) ищет соседей по s.artists — заполняем только
  // валидными YouTube-id; не-YouTube семена резолвятся по имени выше.
  const seededArtists: { id: string; name: string }[] = []
  const seededIds = new Set<string>()
  for (const seed of anchorSeeds) {
    const id = seed.id && isYoutubeArtistId(seed.id) ? String(seed.id) : ''
    if (!id || seededIds.has(id)) continue
    seededIds.add(id)
    seededArtists.push({ id, name: seed.name })
  }

  const profile = direction(tuning)
  const libraryProfile = withModel(variant,()=>updateLibraryProfile(profile, lib, history, shelf))
  // Направление профиля — выбранные якоря, а не все вкусы библиотеки сразу.
  const anchorTracks = [...anchors.map((a) => a.track), ...ctx.manualTracks]
  profile.core = [...new Set(anchorTracks.map((t) => flat(artistOf(t))))]
  profile.genres = [
    ...new Set(
      anchorTracks.flatMap((t) => {
        try {
          return cachedTagsOf(artistOf(t)).map((g) => g.id)
        } catch {
          return []
        }
      })
    )
  ]
  profile.genre = options.startGenre ?? ''
  const imported = importedLikes(lib.likedAt)
  profile.recent = [...lib.likes.filter(t=>Date.now()-lib.likedAt[t.id]<30*DAY && !imported.has(t.id)),
    ...history.filter(t=>Date.now()-lib.playedAt[t.id]<14*DAY)]
    .slice(0,100).map(t=>flat(artistOf(t)))
  profile.feedback = ctx.manualTracks.slice(0,6)
  if (profile.feedback.length) profile.intent = chooseIntent(profile.feedback[0])
  const sess: Session = {
    activity:{...activity(variant,tracing),control401:control},
    direction: profile,
    libraryProfile,
    seeds: anchorSeeds,
    anchors,
    reservations: new Map(),
    used,
    keys,
    pools: [],
    artists: seededArtists.map((a) => ({ ...a, depth: 0 })),
    // F1-2: семена уже известны — их нельзя заново подключить как «соседей».
    known: new Set(seededIds),
    artistDepth: new Map(seededArtists.map((a) => [a.id, 0])),
    artistsCursor: 0,
    recentDurations: [],
    libraryIds,
    libraryArtists,
    shelf,
    sinceLibrary: 0,
    cursor: 0,
    novelty,
    // S19: доля трек-графа зависит от новизны (0.6–0.8), а не жёсткая 1.
    trackShare: preset.trackShare ?? trackShareFor(novelty),
    tierWeights: applyModeWeights(weightsFor(novelty), mode),
    recentDays: PRESET.recentDays,
    playedAt: {},
    trackPools: [],
    tierDrawn: { hit: 0, recent: 0, deep: 0 },
    unexpectedDrawn: 0,
    anchorRecent: [],
    anchorYield: new Map(),
    anchorScore: new Map(),
    anchorReactions: [],
    removedAnchors: new Set(),
    anchorGroup: anchorSelection.group,
    anchorReactionTried: new Set(),
    pinnedAnchors: new Set(),
    artistLastAt: new Map(),
    eraRecent: [],
    longStreak: 0,
    stagnantRefills: 0,
    refills: 0,
    secondHops: 0,
    shelfChance: Math.min(0.2, (0.02 + (1 - novelty / 100) * 0.08) * (preset.shelfScale ?? 1)),
    mode,
    durationMin: preset.minDurationSec ?? 0,
    durationMax: preset.maxDurationSec ?? 0,
    deepRelief: false,
    secondHopSeeds: new Set<string>(),
    sourceDrawn: { artist: 0, track: 0 },
    artistCounts: new Map(),
    hitCounts: new Map(),
    albumCounts: new Map(),
    knownDrawn: 0,
    newDrawn: 0,
    included: includedKeys,
    excluded: excludedKeys,
    blocked: new Set(),
    boosted: new Set(),
    parents: new Map<string, string>(),
    routes,
    seedWeights: seedWeight,
    stream: [],
    stats: {
      tracks: 0,
      seconds: 0,
      artists: new Set(),
      knownArtists,
      started: 0,
      completed: 0,
      skipped: 0,
      partial: 0
    }
  }

  // Спринт 1: контекстные артисты получают artist-пулы до первого draw().
  const contextPools = poolsFrom(
    contextProfiles.map((p) => (p ? { id: p.id, name: p.name, tracks: p.tracks } : null)),
    libraryIds,
    used,
    keys,
    routes,
    (p) => routeTo(sess, p),
    libraryArtists
  )
  for (const pool of contextPools) {
    pool.context = ctx.artistNames.some(name=>flat(name)===flat(pool.name))
    sess.pools.push(pool)
  }

  // F1-3: локальные подборки, плейлисты, новинки, чарт и провайдеры.
  sess.trackPools = [...trackPoolsRaw, ...poolsFromSources(sess, sourcePools)]

  if (!sourcePools.length && !sess.trackPools.length && !sess.pools.length && !sess.shelf.length) {
    sourcePools.push(...await sourcesPromise)
    sess.trackPools.push(...poolsFromSources(sess,sourcePools))
    throwIfStale()
  }
  if (!sess.trackPools.length && !sess.pools.length && !sess.shelf.length) {
    // S2: контекст мог запускаться не с YouTube-якоря — добираем artist-пулы
    // по артистам-семенам (expand), иначе поток не из чего собрать.
    const expanded = await expand(sess).catch(() => false)
    throwIfStale()
    if (!expanded) {
      throw new Error('Не нашлось похожих треков. Попробуйте ещё раз.')
    }
  }

  sess.cursor = randomInt(Math.max(1, sess.trackPools.length))
  function opening() {
    return withModel(variant,()=>draw(sess,FIRST_FILL))
  }
  let tracks=opening()
  // The first radios can all be on cooldown even if their raw pools are large.
  // Use the rest of the requested anchors before reporting an empty catalogue.
  if (!tracks.length && background) {
    const remaining = await background
    throwIfStale()
    background = null
    sess.trackPools.push(...remaining)
    tracks = opening()
  }
  if(!tracks.length && await expand(sess).catch(()=>false)) {
    throwIfStale()
    tracks=opening()
  }
  // пересборка не должна начинаться тем же артистом, что и предыдущая
  if (tracks.length && artistOf(tracks[0]).toLowerCase() === lastOpenedArtist) {
    const alt = tracks.findIndex(
      (t, i) => i > 0 && i < 8 && artistOf(t).toLowerCase() !== lastOpenedArtist
    )
    if (alt > 0) tracks.unshift(...tracks.splice(alt, 1))
  }
  if (tracks.length) lastOpenedArtist = artistOf(tracks[0]).toLowerCase()
  throwIfStale()
  if (!tracks.length) throw new Error('Не получилось собрать поток')

  events = timeline(1000)
  point = undefined
  if(session && currentTrial(session) && !(pilot401 && session.activity.rating))
    trials.at(-1)!.measures=measures(session.activity)
  session = sess
  useModel(variant)
  if(pilot) {
    if(trials.length>=100) {
      const dropped=trials.splice(0,2).map(t=>t.id)
      trialDiscoveries=trialDiscoveries.filter(d=>!dropped.includes(d.trial))
      saveFlowStore(trialDiscoveryFile,trialDiscoveries)
    }
    trials.push({id:sess.activity.sessionId,variant:arm,starts:0,mood:tuning.mood,age:tuning.freshness,hour:new Date().getHours(),
      context:pilot401 ? trialContext(sess) : undefined})
    saveFlowStore(trialFile,trials)
  }
  sessionEpoch += 1
  recentSkips.clear()
  morePromise = null
  lastSkip = null
  sessionQueue = tracks.slice()
  sessionIndex = 0
  if (background) void background.then(pools => {
    if (session !== sess) return
    const active = pools.filter(p=>sess.anchors.some(a=>a.track.id===p.anchor?.id))
    sess.trackPools.push(...active)
    reviewArrival(sess, active)
  }).catch(()=>undefined)
  if (!sourcePools.length) void sourcesPromise.then(sources => {
    if (session !== sess) return
    const added = poolsFromSources(sess,sources)
    sess.trackPools.push(...added)
    reviewArrival(sess, added)
  })
  if (!contextProfiles.length) void contextProfilesPromise.then(profiles => {
    if (session !== sess) return
    const added = poolsFrom(profiles.map(p => p && ({id:p.id,name:p.name,tracks:p.tracks})),
      libraryIds,used,keys,routes,p => routeTo(sess,p),libraryArtists)
    sess.pools.push(...added)
    reviewArrival(sess, added)
  })
  void mapLimit(anchorSeeds.filter(seed => !seed.id), 2, async seed => {
    const resolved = await resolveFlowSeed(seed)
    if (session === sess && resolved?.id && !sess.known.has(resolved.id)) {
      sess.known.add(resolved.id)
      sess.artists.push({id:resolved.id,name:resolved.name,depth:0})
    }
  }).catch(() => undefined)
  if (new Set(trackPoolsRaw.flatMap(p => p.tracks.map(artistOf))).size < 24) {
    for (const pool of trackPoolsRaw.filter(p => p.anchor?.id.startsWith('yt:')).slice(0,2)) {
      const anchor = pool.anchor!
      void youtube.relatedSections(anchor.id.slice(3)).then(rows => {
        if (session !== sess) return
        const seen = new Set(sess.trackPools.flatMap(p => p.tracks.map(t => t.id)))
        const added = rows.filter(t => !seen.has(t.id) && !sess.used.has(t.id))
        pool.tracks.push(...added)
        if (added.length) reviewArrival(sess, [pool])
      }).catch(() => undefined)
    }
  }
  recordSession()
  loadDates(sess,tracks)
  changed(sess)
  return { title: ctx.title, seeds: sess.seeds, tracks }
}

/**
 * Flow 2.0: ротация по качеству и реакциям через чистый planRotation.
 * Успешное ядро и закреплённые не меняются; удалённое не возвращается;
 * замена применяется только если у нового якоря реально собрался пул.
 */
const albumDates=new AlbumDates()
function loadDates(s:Session,tracks:Track[]) {
  if(!switches(s.activity.variant).dates||s.direction.tuning.freshness==='any')return
  const alive=()=>session===s && switches(s.activity.variant).dates
  for(const t of tracks.filter(t=>!t.year&&t.albumId&&t.provider==='youtube').slice(0,2))
    void albumDates.load(t.albumId!,youtube.musicAlbum,alive)
}
const retryAnchor=new Map<string,number>()
const reviewVersion=new WeakMap<Session,number>()
const arrived=new WeakMap<Session,Map<string,number>>()
function backgroundReview(s:Session,why:ReviewReason) {
  if(!switches(s.activity.variant).rotation) return
  if(why==='starts' && !s.anchors.some(a=>due(a.role,s.activity.automatic,why))) return
  void rotateAnchors(s,false,why).catch(()=>undefined)
}

function usefulPool(s:Session, pool:Pool, seen:ReturnType<typeof occupiedRecordings>) {
  if(!pool.anchor || !eligibleTrack(s,pool.anchor)) return false
  return pool.tracks.some(t=>!seen.has(t) && allowed(s,t,false) &&
    suitableTitle(t,s.direction.tuning) && (!t.id.startsWith('ym:')||yandexConnected()))
}
function existingRecordings(s:Session) {
  const seen = occupiedRecordings(s)
  for (const pool of [...s.trackPools, ...s.pools]) for (const t of pool.tracks) seen.add(t)
  return seen
}
async function rotateAnchors(s: Session, force = false, why:ReviewReason='empty'): Promise<void> {
  const version=(reviewVersion.get(s)??0)+1
  reviewVersion.set(s,version)
  const modern=switches(s.activity.variant).rotation
  const refresh=why==='refresh'
  const course=s.direction.course
  const n=s.activity.automatic
  const since=arrived.get(s)??new Map<string,number>()
  arrived.set(s,since)
  const scores=new Map<string,number>()
  const occupied = occupiedRecordings(s)
  if(modern) {
    const feeds=new Map(s.trackPools.filter(p=>p.anchor).map(p=>[p.anchor!.id,
      p.tracks.filter(t=>!occupied.has(t)&&allowed(s,t,false)&&suitableTitle(t,s.direction.tuning)).slice(0,20).map(trackKey)]))
    const recent=s.activity.plays.filter(p=>!p.manual && p.outcome==='skipped' && (p.seconds??0)<20).slice(-2)
    for(const a of s.anchors) {
      const id=a.track.id
      const feed=feeds.get(id)??[]
      const shared=Math.max(0,...[...feeds.entries()].filter(([other])=>other!==id).map(([,other])=>overlap(feed,other)))
      const {utility}=assess(s.activity,s.mode,id,feed.length,shared,since.get(id))
      const score=why==='skips' && recent.some(p=>p.anchor===id)?utility-1:utility
      scores.set(id,score)
    }
  }
  loadFlowStores()
  const lib = snapshot()
  const pass = (name: string): boolean => keepArtist(s, name)
  const source = anchorSourceFor(s, lib, pass, {
    manualTracks: [],
    reactions: s.anchorReactions.filter((t) => !s.anchorReactionTried.has(t.id)).slice(-2)
  })
  const plan = planRotation({
    ...source,
    current: s.anchors,
    pinned: new Set([...s.pinnedAnchors, ...(s.direction.course?.seeds ?? [])]),
    anchorScore: modern?scores:s.anchorScore,
    anchorYield: modern?undefined:s.anchorYield,
    review:modern||refresh ? a=>due(a.role,n,why) &&
      (refresh || (scores.get(a.track.id)??0)<-0.05 ||
        (why==='reaction'||why==='age'||why==='mood') && (scores.get(a.track.id)??0)<0.25) : undefined,
    hasPool: t => {
      if (!/^(yt|sc):/.test(t.id) || (modern && (retryAnchor.get(t.id)??0) >= Date.now())) return false
      // When the queue runs dry, don't rotate back to a cached feed whose
      // only unplayed rows are already behind the playhead.
      const cached = why === 'empty' && relatedCache.get(`${t.id}:${ANCHOR_RELATED}`)
      return !cached || cached.some(row => row.id !== t.id && !occupied.has(row) &&
        allowed(s, row, false) && suitableTitle(row, s.direction.tuning))
    },
    limit: refresh?ANCHORS:force && !modern?4:ROTATE_COUNT,
    force:force||modern
  })
  if (!plan.replacements.length) return

  const newEntries = plan.replacements.map((r) => ({ track: r.next, role: r.role }))
  const newPools = await trackPoolsFor(
    newEntries,
    s.libraryIds,
    s.used,
    s.keys,
    new Map(),
    s.libraryArtists
  )
  if(session!==s || reviewVersion.get(s)!==version || course!==s.direction.course) return
  const seen=existingRecordings(s)
  const byAnchor = new Map(newPools.map((p) => [p.anchor?.id, p]))
  const appliedPools: Pool[] = []

  for (const replacement of plan.replacements) {
    const pool = byAnchor.get(replacement.next.id)
    if (!pool || !usefulPool(s,pool,seen)) {
      retryAnchor.set(replacement.next.id,Date.now()+10*60_000)
      capStore(retryAnchor,200)
      // Пустой пул не подменяет рабочий якорь; реакцию больше не дёргаем.
      if (s.anchorReactions.some((t) => t.id === replacement.next.id)) {
        s.anchorReactionTried.add(replacement.next.id)
      }
      continue
    }
    // Пока шёл await, пользователь мог закрепить/удалить/заменить якорь —
    // его действие важнее устаревшего плана ротации.
    if (session !== s) return
    const oldStill = s.anchors.find((a) => a.track.id === replacement.old.track.id)
    if (!oldStill || s.pinnedAnchors.has(replacement.old.track.id) ||
        s.direction.course?.seeds.includes(replacement.old.track.id)) continue
    if (
      s.removedAnchors.has(replacement.next.id) ||
      s.removedAnchors.has(flowAnchorKey(replacement.next)) ||
      s.anchors.some((a) => a.track.id === replacement.next.id)
    ) {
      continue
    }
    s.trackPools = s.trackPools.filter(p => p.anchor?.id !== replacement.old.track.id && p.anchor?.id !== replacement.next.id)
    s.anchors = s.anchors.map((a) =>
      a.track.id === replacement.old.track.id
        ? { track: replacement.next, role: replacement.role }
        : a
    )
    s.pinnedAnchors.delete(replacement.old.track.id)
    since.set(replacement.next.id,n)
    for(const track of pool.tracks) seen.add(track)
    appliedPools.push(pool)
  }
  s.trackPools.push(...appliedPools)
  s.activity.reviews=[...s.activity.reviews.slice(-99),{at:n,reason:why,changed:appliedPools.length}]
  if(appliedPools.length) {
    changed(s,refresh)
    if (!refresh && modern) reviewArrival(s, appliedPools)
  }
}

/** Prefer explicit reactions. Only after these feeds also run out, use
 * completed first-hop plays from this session without turning them into
 * likes, permanent anchors or a chain of increasingly distant radios. */
async function addSecondHop(s: Session, completed = false): Promise<number> {
  const anchorIds = new Set(s.anchors.map((a) => a.track.id))
  if (completed && !s.direction.tuning.recent) return 0
  const finished = new Set(s.activity.plays.filter(p => !p.manual && p.outcome === 'completed').map(p => p.playId))
  const reactions = new Set(s.anchorReactions.map(t => t.id))
  const candidates = new Map<string, Track>()
  // The resume snapshot keeps only 200 stream rows. The journal preserves
  // their original routes and play ids even after the rolling queue moves on.
  for (const {track: t, playId, route} of timeline(1000)) {
    if (completed ? !playId || !finished.has(playId) : !reactions.has(t.id) || !s.playedAt[t.id]) continue
    if (!/^(yt|sc):/.test(t.id) || anchorIds.has(t.id) ||
      s.secondHopSeeds.has(t.id) || (route ?? s.routes.get(t.id))?.hop !== 1 ||
      (route?.anchorId && s.removedAnchors.has(route.anchorId)) ||
      s.removedAnchors.has(t.id) || s.removedAnchors.has(flowAnchorKey(t)) ||
      s.direction.avoid.includes(flat(artistOf(t))) || !eligibleTrack(s, t)) continue
    candidates.set(t.id, t)
  }
  const seeds = shuffle([...candidates.values()].slice(-40)).slice(0, 2)
  if (!seeds.length) return 0

  for (const seed of seeds) s.secondHopSeeds.add(seed.id)
  const entries: FlowAnchor[] = seeds.map((track) => ({ track, role: 'session' }))
  const pools = await trackPoolsFor(entries, s.libraryIds, s.used, s.keys, s.routes, s.libraryArtists, 2)
  if (session !== s || !pools.length) return 0
  const seen = existingRecordings(s)
  const added = pools.filter(pool => pool.anchor && !s.removedAnchors.has(pool.anchor.id) &&
    !s.removedAnchors.has(flowAnchorKey(pool.anchor)) && usefulPool(s, pool, seen))
  if (!added.length) return 0
  s.trackPools.push(...added)
  s.secondHops += added.length

  // Не больше четырёх побочных пулов: второй шаг не должен подменять поток.
  const child = s.trackPools.filter((p) => p.anchor && !anchorIds.has(p.anchor.id))
  if (child.length > 4) {
    const drop = new Set(child.slice(0, child.length - 4))
    s.trackPools = s.trackPools.filter((p) => !drop.has(p))
  }
  return added.length
}

/** Ручное управление якорем: закрепить, заменить, убрать. */
export async function anchorAction(
  action: 'pin' | 'replace' | 'remove' | 'refresh',
  anchorId: string
): Promise<FlowInfo> {
  const s = session
  if (!s || !anchorId) return info()
  if(action==='refresh') {
    const before=new Set(s.anchors.map(a=>a.track.id))
    await rotateAnchors(s,true,'refresh')
    const count=s.anchors.filter(a=>!before.has(a.track.id)).length
    const message=count?'Заменено источников — '+count:
      s.anchors.every(a=>s.pinnedAnchors.has(a.track.id))?'Все источники закреплены':'Нет новых подходящих записей'
    return {...info(), review:{changed:count,message}}
  }
  const anchor = s.anchors.find((a) => a.track.id === anchorId)
  if (!anchor) return info()

  if (action === 'pin') {
    if (s.pinnedAnchors.has(anchorId)) s.pinnedAnchors.delete(anchorId)
    else s.pinnedAnchors.add(anchorId)
    changed(s)
    return info()
  }

  if (action === 'remove') {
    s.anchors = s.anchors.filter((a) => a.track.id !== anchorId)
    s.trackPools = s.trackPools.filter((p) => p.anchor?.id !== anchorId)
    s.pinnedAnchors.delete(anchorId)
    // Удалённый пользователем якорь не возвращаем ни ротацией, ни заменой.
    s.removedAnchors.add(anchorId)
    s.removedAnchors.add(flowAnchorKey(anchor.track))
    s.anchorReactions = s.anchorReactions.filter((t) => t.id !== anchorId)
    changed(s,true)
    return info()
  }

  const source = anchorSourceFor(s, snapshot(), (name) => keepArtist(s, name), {
    manualTracks: []
  })
  const allowed = source.allowed
  source.allowed = t => /^(yt|sc):/.test(t.id) && (allowed?.(t) ?? true)
  const wasPinned = s.pinnedAnchors.has(anchorId)
  const course=s.direction.course
  const version=(reviewVersion.get(s)??0)+1
  reviewVersion.set(s,version)
  const next = pickAnchorReplacement(
    { ...source, current: s.anchors },
    anchor
  )
  if (!next || next.id === anchorId) return info()

  const pools = await trackPoolsFor(
    [{ track: next, role: anchor.role }],
    s.libraryIds,
    s.used,
    s.keys,
    new Map(),
    s.libraryArtists
  )
  const pool = pools.find((p) => p.anchor?.id === next.id)
  if (!pool || !usefulPool(s,pool,existingRecordings(s)) || reviewVersion.get(s)!==version ||
    s.direction.course!==course || course?.seeds.includes(anchorId)) return info()
  // Не теряем pin/remove, сделанные во время await.
  const still = s.anchors.find((a) => a.track.id === anchorId)
  if (s!==session || !still || s.pinnedAnchors.has(anchorId) !== wasPinned || s.removedAnchors.has(anchorId)) return info()
  if (
    s.removedAnchors.has(next.id) ||
    s.removedAnchors.has(flowAnchorKey(next)) ||
    s.anchors.some((a) => a.track.id === next.id)
  ) {
    return info()
  }
  s.anchors = s.anchors.map((a) => (a.track.id === anchorId ? { track: next, role: still.role==='release' && !source.budget?.fresh(next)?'adjacent':still.role } : a))
  s.trackPools = s.trackPools.filter((p) => p.anchor?.id !== anchorId && p.anchor?.id !== next.id)
  s.trackPools.push(pool)
  s.pinnedAnchors.delete(anchorId)
  changed(s,true)
  return info()
}

/**
 * Дозаправка: single-flight, меняет часть якорей, добирает следующую порцию треков.
 * Возвращает структурированный результат: «кончились треки» и «сеть подвела»
 * должны обрабатываться по-разному.
 */
export function more(): Promise<FlowMoreResult> {
  if (!session) {
    return Promise.resolve({ tracks: [], exhausted: true, retryable: false })
  }
  if (morePromise) return morePromise
  const s = session
  const epoch = sessionEpoch
  const task = runMore(s, epoch).finally(() => {
    if (morePromise === task) morePromise = null
  })
  morePromise = task
  return task
}

async function runMore(s: Session, epoch: number): Promise<FlowMoreResult> {
  const alive = (): boolean => session === s && sessionEpoch === epoch
  loadFlowStores()
  s.refills += 1
  let hadFailure = false
  const timed = <T>(promise: Promise<T>, ms: number, fallback: T) =>
    withTimeout(promise, ms, fallback, () => { hadFailure = true })
  const deliver = (tracks: Track[]): FlowMoreResult => {
    s.stagnantRefills = 0
    loadDates(s, tracks)
    saveSession()
    return { tracks, exhausted: false, retryable: false }
  }
  try {
    const pendingReaction = s.anchorReactions.slice(-2).some(
      (t) =>
        !s.anchorReactionTried.has(t.id) &&
        !s.anchors.some((a) => a.track.id === t.id || flowAnchorKey(a.track) === flowAnchorKey(t))
    )
    // Keep serving immediately available songs while the provider refreshes.
    const ready = draw(s, REFILL)
    // Even one available track can unblock Next. The player asks again if
    // the buffer is still low, so never hold it through the network fallbacks.
    if (ready.length) {
      if (!switches(s.activity.variant).rotation && (s.refills % 3 === 0 || pendingReaction)) void rotateAnchors(s,s.refills % 9 === 0).catch(()=>undefined)
      if (s.refills % 4 === 0) void gatherFlowSources(s.anchors.map(a=>a.track),true).then(fresh=>{
        if (!alive()) return
        const added = poolsFromSources(s, fresh)
        s.trackPools.push(...added)
        reviewArrival(s, added)
      }).catch(()=>undefined)
      return deliver(ready)
    }
    if (switches(s.activity.variant).rotation || s.refills % 3 === 0 || s.direction.diagnostics.streak >= 3 || pendingReaction) await timed(
      rotateAnchors(s).catch(() => {
        hadFailure = true
      }),
      12000,
      undefined
    )
    if (!alive()) return { tracks: [], exhausted: false, retryable: true }

    // Источники обновляем не каждый раз, но регулярно: новые релизы/плейлисты
    // должны доезжать до длинного потока.
    if (s.refills % 4 === 0) {
      const fresh = await timed(
        gatherFlowSources(s.anchors.map(a=>a.track), true).catch(() => {
          hadFailure = true
          return [] as FlowSourcePool[]
        }),
        8000,
        [] as FlowSourcePool[]
      )
      if (!alive()) return { tracks: [], exhausted: false, retryable: true }
      const added = poolsFromSources(s, fresh)
      if (added.length) s.trackPools.push(...added)
    }

    let batch = draw(s, REFILL)
    // Сначала пробуем второй шаг по трек-графу: похожие на уже сыгранные
    // треки дают свежий материал без ухода в глубину.
    if (!batch.length) {
      await timed(addSecondHop(s), 10000, 0)
      if (!alive()) return { tracks: [], exhausted: false, retryable: true }
      batch = draw(s, REFILL)
    }
    if (!batch.length && alive()) {
      await timed(addSecondHop(s, true), 10000, 0)
      if (!alive()) return {tracks:[],exhausted:false,retryable:true}
      batch = draw(s, REFILL)
    }
    if (!alive()) return { tracks: [], exhausted: false, retryable: true }
    if (batch.length) return deliver(batch)

    // Expand only once the local buffer and both radio hops are empty.
    await timed(expand(s), 10000, false)
    if (!alive()) return { tracks: [], exhausted: false, retryable: true }
    batch = draw(s, REFILL)
    if (batch.length) return deliver(batch)
    // Count empty draws, even when expansion found a pool full of duplicates.
    if (++s.stagnantRefills >= 3) {
      s.stagnantRefills = 0
      await timed(rotateAnchors(s, true), 12000, undefined)
      if (!alive()) return { tracks: [], exhausted: false, retryable: true }
      batch = draw(s, REFILL)
      if (batch.length) return deliver(batch)
    }
    saveSession()
    return {
      tracks: [], exhausted: !hadFailure, retryable: hadFailure,
      error: hadFailure ? 'Не удалось получить новые треки' : undefined
    }
  } catch (e) {
    saveSession()
    return {
      tracks: [],
      exhausted: false,
      retryable: true,
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

function statsOf(s: Session): FlowStats {
  const artists = [...s.stats.artists]
  return {
    tracks: s.stats.tracks,
    seconds: Math.round(s.stats.seconds),
    newArtists: artists.filter((a) => !s.stats.knownArtists.has(a.toLowerCase())).length,
    started: s.stats.started,
    completed: s.stats.completed,
    skipped: s.stats.skipped,
    partial: s.stats.partial
  }
}

/** F0-13: в IPC не нужны все маршруты (их до 1200) — только свежие. */
const INFO_ROUTE_LIMIT = 40

function recentRoutes(s: Session): Record<string, FlowRoute> {
  const ids = new Set<string>(s.stream.slice(-INFO_ROUTE_LIMIT).map((t) => t.id))
  for (const id of [...s.reservations.keys()].slice(-INFO_ROUTE_LIMIT)) ids.add(id)
  for (const track of sessionQueue.slice(sessionIndex, sessionIndex + INFO_ROUTE_LIMIT)) {
    ids.add(track.id)
  }
  const routes: Record<string, FlowRoute> = {}
  for (const id of ids) {
    const route = s.routes.get(id)
    if (route) routes[id] = route
  }
  return routes
}

function upcomingMood(s: Session): FlowInfo['upcomingMood'] {
  const mood = requestedMood(s.direction.tuning, s.mode)
  if (mood === 'any') return
  const next = personalQueue(s).slice(0, COURSE_LENGTH)
  const summary = { mood, total: next.length, measured: 0, related: 0, metadata: 0 }
  for (const track of next) {
    const match = s.routes.get(track.id)?.moodMatch
    if (match?.mood === mood) summary[match.basis]++
  }
  return summary
}

export function info(): FlowInfo {
  const s = session
  if (!s) {
    return {
      active: false,
      seeds: [],
      novelty: 40,
      mode: 'auto',
      anchors: [],
      routes: {},
      stats: {
        tracks: 0,
        seconds: 0,
        newArtists: 0,
        started: 0,
        completed: 0,
        skipped: 0,
        partial: 0
      },
      anchorYield: {},
      secondHops: 0
    }
  }
  return {
    active: true,
    update:revision(s),
    upcomingMood:upcomingMood(s),
    tracing:s.activity.debug,
    automatic:s.activity.automatic,
    pilot:pilot ? {
      active:!!currentTrial(s), count:trials.length,
      rated:s.activity.rating && (!pilot401 || paired(trials,trials.length-1)) ? currentTrial(s)?.variant : undefined,
      recorded:!!s.activity.rating,
      pairs:pilot401 ? comparison401(trials).pairs : undefined
    }:undefined,
    directions: courseChoices(s),
    course: s.direction.course && { id: s.direction.course.target.id, label: s.direction.course.label },
    adjustments:controls(s.direction).map(({kind,remaining})=>({kind,remaining})),
    adjustment: s.direction.adjustment && { kind: s.direction.adjustment.kind, remaining: s.direction.adjustment.remaining },
    seeds: s.seeds.map((seed) => ({ ...seed, weight: s.seedWeights.get(seed.name) ?? seed.weight ?? 0 })),
    novelty: s.novelty,
    mode: s.mode,
    diagnostics: { ...s.direction.diagnostics, samples: model.examples,
      interests: s.libraryProfile?.interests?.size,
      recentSources: new Set(s.direction.last.map(t=>s.routes.get(t.id)?.anchorId).filter(Boolean)).size,
      recentArtists: new Set(s.direction.last.map(t=>flat(artistOf(t)))).size,
      chapter: chapter(s.stats.seconds,s.direction.plan).name },
    anchors: s.anchors.map((a) => ({ ...a, pinned: s.pinnedAnchors.has(a.track.id), influence:influence(s.activity,a.track.id) })),
    routes: recentRoutes(s),
    stats: statsOf(s),
    anchorYield: Object.fromEntries(s.anchorYield.entries()),
    secondHops: s.secondHops
  }
}

/** Лёгкий ответ для плашки в мини-плеере: только причина одного трека. */
export function route(trackId: string): FlowRoute | null {
  return session?.routes.get(trackId) ?? null
}

/** F1-5: id треков, которые выдало текущее течение — для пометок в очереди. */
export function routeIds(): string[] {
  return session ? [...session.routes.keys()] : []
}

// A new playback (including a genuine replay) reopens the track for feedback.
const recentSkips = new Set<string>()

/** 4.4: capped-хранилища вкусов, чтобы файл и память не росли бесконечно. */
const SKIP_LIMIT = 5000
const ARTIST_LIMIT = 2000

function capStore<V>(map: Map<string, V>, limit: number): void {
  if (map.size <= limit) return
  for (const key of map.keys()) {
    map.delete(key)
    if (map.size <= limit) break
  }
}

/** Убираем записи с «нулевым» счётом: они ничего не значат, но занимают место. */
function dropWeakTaste(map: Map<string, TasteEntry>): void {
  for (const [key, entry] of map) if (Math.abs(entry.score) < 0.1) map.delete(key)
}

function registerSkip(s: Session, track: Track, seconds: number, temporary: boolean, reason?: FlowSkipReason): void {
  const d = s.direction
  const genre = reason === 'genre'
  if (recentSkips.has(track.id)) return
  recentSkips.add(track.id)
  if (recentSkips.size > 500) recentSkips.delete(recentSkips.values().next().value!)
  const withoutSkip=new LocalModel({weights:model.weights, examples:model.examples})
  for (const id of ['t:'+trackKey(track),'a:'+flat(artistOf(track))]) {
    const current=model.exposure.get(id)
    if(current) withoutSkip.exposure.set(id,{...current})
  }
  const before = {
    withoutSkip,
    at:Date.now(),
    playId:[...s.activity.plays].reverse().find(p=>p.track===track.id)?.playId,
    early: seconds < 20,
    streak: d.diagnostics.streak,
    genreDelta:0,
    plan: { ...d.plan },
    intent: d.intent,
    avoid: d.avoid,
    feedback: d.feedback,
    course: d.course,
    adjustment: d.adjustment, additional:d.additional, automatic:s.activity.automatic, command:commandVersion,
    preferred: d.preferred,
    preferredFor: d.preferredFor,
    boosted: [...s.boosted],
    reactions: s.anchorReactions,
    tried: [...s.anchorReactionTried],
    window: Math.max(0, Math.floor((d.diagnostics.starts - 1) / 20))
  }
  s.stats.skipped++
  d.intent = {...d.intent, passive:[], cautiousUntil:s.activity.automatic + 2}
  s.stats.seconds += Math.max(0, Math.round(seconds))
  recordListen('skipped', seconds)
  if (isCorrection(reason)) {
    // A precise instruction supersedes generic skip recovery, even late in a
    // track. It must not teach a dislike for a good artist or source.
    revisionGeneration++
    // “Wrong mood” is still a rejection of this direction. Keep consecutive
    // quick skips together so the usual familiar-track recovery can intervene.
    if (reason === 'mood') learn(s, track, 'skipped', seconds, true)
    else {
      record(d.diagnostics, seconds < 20 ? 'early' : 'partial', seconds)
      d.diagnostics.streak = 0
    }
    adjust(d,{kind:reason,track,remaining:COURSE_LENGTH})
    if (reason === 'mood') {
      d.intent = {...d.intent, focus:[]}
      d.course = undefined
      d.plan.acceptedAt = -3600
      d.feedback = []
      d.preferred = ''
      s.boosted.clear()
    }
  } else learn(s, track, 'skipped', seconds, temporary)
  if (temporary) lastSkip = { trackId: track.id, track, trackDelta: 0, artistDelta: 0, anchorDelta: 0 }
  else applySkipTaste(s, track, seconds)
  if (lastSkip?.trackId === track.id) {
    lastSkip.before = before
  }
  const artist = flat(artistOf(track))
  if (genre && artist) {
    const previous=tasteOf(artistTaste,artist)
    applyTaste(artistTaste,artist,-0.4)
    before.genreDelta=tasteOf(artistTaste,artist)-previous
  }
  if(reason==='old') backgroundReview(s,'age')
  else if(d.diagnostics.streak>=2) backgroundReview(s,'skips')
  saveTaste()
  changed(s)
}

/**
 * Сила штрафа за скип: чем раньше выключили, тем сильнее минус.
 * Вынесено чистой функцией — используется и в listen(), и в feedback('less').
 */
export function skipPenalty(
  track: Pick<Track, 'durationSec'>,
  playedSeconds = 0
): { trackDelta: number; artistDelta: number } {
  const duration = track.durationSec && track.durationSec > 0 ? track.durationSec : 0
  const ratio = duration > 0 ? Math.max(0, Math.min(1, playedSeconds / duration)) : null
  const early = ratio == null ? playedSeconds < 15 : ratio < 0.15
  const shallow = ratio == null ? playedSeconds < 45 : ratio < 0.4
  return {
    trackDelta: early ? -1.2 : shallow ? -0.8 : -0.3,
    artistDelta: early ? -0.7 : shallow ? -0.45 : -0.2
  }
}

function applySkipTaste(s: Session, track: Track, playedSeconds: number): void {
  const penalty = skipPenalty(track, playedSeconds)
  const route = s.routes.get(track.id)
  const anchorId = route?.anchorId
  const artistKey = flat(artistOf(track))
  const previous = {
    track: tasteOf(trackTaste, track.id), artist: tasteOf(artistTaste, artistKey),
    learned: learnedArtists.get(artistKey)?.score ?? 0,
    anchor: learnedAnchors.get(anchorId ?? '')?.score ?? 0,
    source: learnedSources.get(route?.sourceId ?? '')?.score ?? 0
  }
  applyTaste(trackTaste, track.id, penalty.trackDelta)
  if (artistKey) applyTaste(artistTaste, artistKey, penalty.artistDelta)
  if (anchorId) s.anchorScore.set(anchorId, (s.anchorScore.get(anchorId) ?? 0) - 2)
  bumpLearnedArtist(artistKey, penalty.artistDelta)
  if (anchorId) bumpLearnedStat('anchors', anchorId, -2)
  if (route?.sourceId) bumpLearnedStat('sources', route.sourceId, -0.6)
  lastSkip = {
    trackId: track.id,
    track,
    trackDelta: tasteOf(trackTaste, track.id) - previous.track,
    artistDelta: tasteOf(artistTaste, artistKey) - previous.artist,
    learnedArtistDelta: (learnedArtists.get(artistKey)?.score ?? 0) - previous.learned,
    learnedAnchorDelta: (learnedAnchors.get(anchorId ?? '')?.score ?? 0) - previous.anchor,
    learnedSourceDelta: (learnedSources.get(route?.sourceId ?? '')?.score ?? 0) - previous.source,
    anchorId,
    anchorDelta: anchorId ? -2 : 0
  }
  saveLearned()
}

function applyPositiveLearn(s: Session, track: Track, strength = 1): void {
  const route = s.routes.get(track.id)
  const artistKey = flat(artistOf(track))
  bumpLearnedArtist(artistKey, 0.35 * strength)
  if (route?.anchorId) {
    s.anchorScore.set(route.anchorId, (s.anchorScore.get(route.anchorId) ?? 0) + 2 * strength)
    bumpLearnedStat('anchors', route.anchorId, 2 * strength)
  }
  if (route?.sourceId) bumpLearnedStat('sources', route.sourceId, 1 * strength)
  saveLearned()
}

function observeSound(play: import('./flow/activity').Play, sound?: import('../shared/flowSound').FlowSound) {
  if (!sound) return
  if (confidenceOf(sound,'energy') >= 0.55) play.energy = sound.energy
  if (confidenceOf(sound,'rhythm') >= 0.55) play.rhythm = sound.rhythm
  if (confidenceOf(sound,'dynamics') >= 0.55) play.dynamics = sound.dynamics
  if ((sound.valenceConfidence ?? 0) >= 0.55) play.valence = sound.valence
}

export function rememberSound(id:string, sound:import('../shared/flowSound').FlowSound): void {
  loadFlowStores()
  model.sound(id,sound)
  if (session) {
    soundCache.delete(session)
    const observed = session.direction.last.find(t => t.id === id) ?? sessionQueue.find(t => t.id === id)
    if (observed) session.libraryProfile?.sound.add(observed)
  }
  const play = session?.activity.plays.at(-1)
  if (play && play.track === id && !play.manual) {
    observeSound(play, model.sounds.get(id))
    saveSession()
  }
  persistModel()
}

let commandVersion=0
export function tune(tuning:FlowSettings, reset:boolean, mode?:unknown): void {
  const s = session
  if (!s) return
  const d = s.direction
  const next = settings(tuning)
  if(reset || next.mood!==d.tuning.mood || next.freshness!==d.tuning.freshness ||
    (mode!==undefined && normalizeMode(mode)!==s.mode)) {
    commandVersion++
    revisionGeneration++
    if(reset)adjust(d)
    if(next.freshness!==d.tuning.freshness)adjust(d,undefined,'old')
    if(next.mood!==d.tuning.mood || (mode!==undefined && normalizeMode(mode)!==s.mode))
      adjust(d,undefined,'sound')
  }
  const moodChange=d.tuning.mood!==next.mood
  d.tuning = next
  if(moodChange && !reset) backgroundReview(s,'mood')
  if (mode !== undefined) {
    s.mode = normalizeMode(mode)
    applyNovelty(s,s.novelty)
  }
  if (reset) {
    d.intent = emptyIntent()
    d.course = undefined
    d.previousCourses = []
    d.outside = []
    s.anchorReactions = []
    s.anchorReactionTried.clear()
    d.genre = ''
    s.anchorGroup = ''
    s.included.clear()
    for (const pool of s.pools) pool.context = false
    const thematic = s.anchors.some(a=>a.role === 'manual')
    for (const a of s.anchors) if (a.role === 'manual') a.role = 'recent'
    if (thematic) void rotateAnchors(s,true).catch(()=>undefined)
    d.plan = newPlan()
    d.feedback = []
    d.avoid = []
    d.preferred = ''
    d.diagnostics.streak = 0
    s.boosted.clear()
  }
  saveSession()
}

function courseSeeds(s: Session) {
  const d = s.direction
  const tracks = [...(d.tuning.recent ? d.outside : []), ...s.anchors.map(a => a.track),
    ...d.tasteSeeds, ...s.anchorReactions]
  return [...new Map(tracks.map(t => [t.id, t])).values()].filter(t =>
    eligibleTrack(s, t) && !s.removedAnchors.has(t.id) && !s.removedAnchors.has(flowAnchorKey(t)) &&
    (!t.id.startsWith('ym:') || yandexConnected()))
}

// A cached feed may contain only earlier draws, blocked artists or disabled
// versions. Such a feed cannot support a new course.
function availableCourses(s: Session) {
  const liked = new Set(s.direction.liked)
  const yandex = yandexConnected()
  const fixed = new Set(point?.added)
  const protectedKeys = new Set(sessionQueue.filter((t, i) => i <= sessionIndex || fixed.has(t.id)).map(trackKey))
  const available = new Set<string>()
  for (const pool of s.trackPools) {
    if (!pool.anchor || (!yandex && pool.id.startsWith('ym:'))) continue
    if (pool.tracks.some(t => (yandex || !t.id.startsWith('ym:')) && suitableTitle(t, s.direction.tuning) &&
        !protectedKeys.has(trackKey(t)) && allowed(s, t, liked.has(t.id)))) available.add(pool.anchor.id)
  }
  return available
}

function validAutomatic(s:Session, t:Track, yandex=yandexConnected()) {
  const route=s.routes.get(t.id)
  return eligibleTrack(s,t) && suitableTitle(t,s.direction.tuning) &&
    (!route?.anchorId || !s.removedAnchors.has(route.anchorId)) &&
    (yandex || (!t.id.startsWith('ym:')&&!route?.sourceId?.startsWith('ym:')))
}

/** Playback authorization is local and independent of how long a URL has been preloaded. */
export function canStart(track: Track, actual?: Track) {
  const s = session
  if (!s) return false
  const connected = yandexConnected()
  const original = s.reservations.get(track.id) ?? sessionQueue.find(t => t.id === track.id) ?? track
  const tired = controls(s.direction).find(x => x.kind === 'tired')
  const eligible = (t: Track) => validAutomatic(s, t, connected) &&
    (!tired || !extraArtists(t).some(name => extraArtists(tired.track).includes(name)))
  return eligible(original) && (!actual || eligible(actual))
}

function personalQueue(s: Session) {
  const fixed = new Set(point?.added)
  const yandex = yandexConnected()
  return sessionQueue.slice(sessionIndex + 1).filter(t =>
    !fixed.has(t.id) && validAutomatic(s,t,yandex))
}

function courseLabel(t: Track, tags: ReturnType<typeof genreLookup>) {
  const tag = tags(t)[0]
  return FLOW_GENRES.find(g => g.id === tag)?.name || artistOf(t)
}

function courseChoices(s: Session) {
  const tags = genreLookup()
  const choices = new Map<string, Track>()
  for (const t of courseSeeds(s)) {
    const key = flat(courseLabel(t, tags))
    if (key && !choices.has(key)) choices.set(key, t)
  }
  const ranked = [...choices.values()].sort((a, b) => Number(!!tags(b).length) - Number(!!tags(a).length))
  return styleNetwork(s, tags).spread(ranked, COURSE_CHOICES)
    .map(t => ({ id: t.id, label: courseLabel(t, tags) }))
}

async function extendCourse(s: Session, selected: Track[], available: Set<string>, valid: () => boolean) {
  const requested = selected.filter(t => !available.has(t.id) && /^(yt|sc):/.test(t.id))
  if (!requested.length) return
  const pools = await withTimeout(trackPoolsFor(requested.map(track => ({ track, role: 'session' })),
    s.libraryIds, s.used, s.keys, new Map(), s.libraryArtists), available.has(selected[0].id) ? 350 : 2500, [])
  if (!valid()) return
  for (const p of pools) {
    if (!p.anchor || !eligibleTrack(s, p.anchor) || s.removedAnchors.has(p.anchor.id)) continue
    s.trackPools = s.trackPools.filter(old => old.id !== p.id)
    s.trackPools.push(p)
  }
  return availableCourses(s)
}

const pendingArrivals = new WeakMap<Session, Set<Pool>>()
const MIN_MOOD_GAIN = 0.15

function arrivalFit(s: Session) {
  const {mood, scale} = planner(s, genreLookup(), s.direction.plan.played, [], true)
  const requested = requestedMood(s.direction.tuning, s.mode)
  return (track: Track) => {
    const {mode, target, sound} = mood.describe(track, undefined, undefined)
    const axis = mode ?? requested
    if (axis === 'any') return similarity(sound, target) - 0.5
    const {alignment, confidence} = moodEvidence(axis, scale?.(sound) ?? sound)
    return confidence >= 0.55 ? alignment * confidence : 0
  }
}

/** Coalesce provider completions without making startup wait or moving the playhead. */
function reviewArrival(s: Session, pools: Pool[]) {
  if (!pools.length || session !== s || s.activity.control401 || !moodEnabled(s)) return
  const pending = pendingArrivals.get(s)
  if (pending) {
    for (const pool of pools) pending.add(pool)
    return
  }
  const incoming = new Set(pools)
  pendingArrivals.set(s, incoming)
  const epoch = sessionEpoch
  setTimeout(() => {
    pendingArrivals.delete(s)
    if (s !== session || epoch !== sessionEpoch || s.direction.course) return
    const fit = arrivalFit(s)
    const prefix = personalQueue(s).slice(0, 3)
    const worst = prefix.length ? Math.min(...prefix.map(fit)) : -Infinity
    const live = new Set([...s.trackPools, ...s.pools])
    for (const pool of incoming) {
      if (!live.has(pool)) continue
      if (pool.tracks.some(t => !s.reservations.has(t.id) && fit(t) >= worst + MIN_MOOD_GAIN &&
          allowed(s,t,false) && validAutomatic(s,t))) {
        changed(s, 'arrival')
        return
      }
    }
  }, 60)
}

function reviseArrival(s: Session) {
  if (s.direction.course || !moodEnabled(s)) return null
  const existing = personalQueue(s)
  const fit = arrivalFit(s)
  const fresh = draw(s, 3, false, true)
  let replacements = 0
  for (const track of fresh) {
    const index = existing.slice(0,3).findIndex(t => fit(track) - fit(t) >= MIN_MOOD_GAIN)
    if (index >= 0) existing[index] = track
    else if (existing.length < 3) existing.push(track)
    else {
      releaseReservation(s, track)
      continue
    }
    replacements++
  }
  if (!replacements) return null
  saveSession()
  return {tracks:existing}
}

/** Rebuild only the automatic tail. The player owns the playhead and manual additions. */
export async function revise(
  currentId: string, action: FlowRevisionAction, targetId?: string
): Promise<{ tracks: Track[]; label?: string } | null> {
  const s = session
  if (!s || sessionQueue[sessionIndex]?.id !== currentId) return null
  if (action === 'arrival') return reviseArrival(s)
  const generation = ++revisionGeneration
  const start = startGeneration
  const valid = () => session === s && start === startGeneration && generation === revisionGeneration &&
    sessionQueue[sessionIndex]?.id === currentId
  const d = s.direction
  const steering = action === 'turn' || action === 'focus'
  const hold = action === 'vibe' && !controls(d).some(x=>x.kind==='vibe')
  const tags = genreLookup()
  const options = courseSeeds(s)
  let available = availableCourses(s)
  const from = d.last.length ? d.last.slice(-5) : [sessionQueue[sessionIndex]]
  const now = Date.now()
  const net = styleNetwork(s, tags)
  const ranked = net.choose(options, from, d.previousCourses,
    t => interest(t, d.tuning.recent, now) + (available.has(t.id) ? 7 : 0) +
      (s.pinnedAnchors.has(t.id) ? 2 : 0) + (d.liked.includes(t.id) ? 2 : 0))
  let target = action === 'focus' ? options.find(t => t.id === targetId) :
    action === 'turn' ? ranked[0] :
    action === 'adapt' ? options.find(t => t.id === targetId) ??
      (d.tuning.recent ? d.outside[0] : undefined) ?? s.anchorReactions.at(-1) : undefined
  if (action === 'focus' && !target) return null
  if (target && !options.some(t => t.id === target?.id)) target = undefined
  // With only one favorite we can still branch from another artist found
  // around it. Don't turn an unrelated chart entry into a new preference.
  if (action === 'turn' && new Set(options.map(t => flat(artistOf(t)))).size < 2) {
    const recent = new Set([...from, ...d.previousCourses, ...options].map(t => flat(artistOf(t))))
    const alternate = personalQueue(s).find(t => !recent.has(flat(artistOf(t))))
    if (alternate) target = alternate
  }

  // Independent seeds develop one style without repeating one artist.
  // A slow provider must not stall an otherwise usable local queue.
  let seeds: string[] = []
  if (hold) {
    // A short-lived reference for the sound, never an artist boost or a like.
    const ref = sessionQueue[sessionIndex]
    if (!eligibleTrack(s, ref)) return null
    await extendCourse(s, [ref], available, valid)
    if (!valid() || !eligibleTrack(s, ref)) return null
  }
  if (target) {
    const tag = tags(target)[0]
    const style = net.describe(target, target)
    const artists = new Set([flat(artistOf(target))])
    const peers = steering ? ranked.filter(t => {
      const artist = flat(artistOf(t))
      if (artists.has(artist)) return false
      if (tag && tags(t).length ? !tags(t).includes(tag) : net.match(style, net.describe(t, t)) < STYLE_MATCH) return false
      artists.add(artist)
      return true
    }) : []
    const selected = [target, ...peers].slice(0, steering ? 3 : 1)
    seeds = selected.map(t => t.id)
    available = await extendCourse(s, selected, available, valid) ?? available
    if (!valid() || !eligibleTrack(s, target) || s.removedAnchors.has(target.id) ||
        s.removedAnchors.has(flowAnchorKey(target))) return null
    if (action === 'turn' && !available.has(target.id) && !personalQueue(s).some(t => t.id === target?.id)) {
      target = selected.find(t => available.has(t.id)) ?? ranked.find(t => available.has(t.id)) ?? target
      if (!seeds.includes(target.id)) seeds = [target.id]
    }
  }
  if (!valid()) return null
  const existing = personalQueue(s)
  if (action === 'focus' && target && !seeds.some(id => available.has(id))) {
    const genre = tags(target)[0]
    const artist = flat(artistOf(target))
    const compatible = (t: Track) => seeds.includes(s.routes.get(t.id)?.anchorId ?? '') ||
      flat(artistOf(t)) === artist || (genre && tags(t).includes(genre))
    if (!existing.some(compatible) &&
        !s.shelf.some(t => compatible(t) && allowed(s, t, true) && suitableTitle(t, d.tuning) &&
          (yandexConnected() || !t.id.startsWith('ym:')))) return { tracks: [] }
  }
  const previous = d.course
  const previousAdjustment = d.adjustment
  const previousAdditional=d.additional
  const streak = d.diagnostics.streak
  if (action === 'vibe') {
    commandVersion++
    adjust(d,hold?{kind:'vibe',track:sessionQueue[sessionIndex],remaining:COURSE_LENGTH}:undefined,'sound')
    d.course = undefined
    d.diagnostics.streak = 0
  }
  if (steering && target) {
    commandVersion++
    adjust(d,undefined,'sound')
    const label = courseLabel(target, tags)
    d.course = { target, from: action === 'turn' ? from : [], label, seeds, remaining: COURSE_LENGTH }
    d.diagnostics.streak = 0
  }
  const immediate=action==='tune' && moodEnabled(s) && requestedMood(d.tuning, s.mode)!=='any'
  const count = immediate || (hold && switches(s.activity.variant).mood) ? COURSE_LENGTH :
    steering || hold ? 4 : action === 'adapt' && !target && existing.length ? 0 : 2
  const fresh = count ? draw(s, count, false, true) : []
  const candidates = new Map([...fresh, ...existing].map(t => [t.id, t]))
  if (!candidates.size) {
    d.course = previous
    d.adjustment = previousAdjustment
    d.additional=previousAdditional
    d.diagnostics.streak = streak
    return { tracks: [] }
  }
  if ((steering && target) || hold) {
    if (target) d.previousCourses = [...d.previousCourses.slice(-2), target]
    d.preferred = ''
    d.preferredFor = 0
    for (const key of s.boosted) if (!manualArtists.has(key)) s.boosted.delete(key)
    d.plan.acceptedAt = -3600
    d.plan.acceptedSource = ''
  }
  const ids = order([...candidates.keys()].slice(0, 20))
  const tracks = ids.slice(0, FIRST_FILL).map(id => candidates.get(id)!)
  const selected = new Set(tracks.map(t => t.id))
  for (const t of fresh) if (!selected.has(t.id)) releaseReservation(s, t)
  saveSession()
  return { tracks, label: steering ? d.course?.label : undefined }
}

/** Draw one more song only if the automatic queue lacks a safe return. */
export function recover(ids: string[]) {
  const s = session
  const streak = s?.direction.diagnostics.streak ?? 0
  if (!s) return { ids }
  const change = s.direction.adjustment
  const corrected = change && change.kind !== 'vibe' && change.remaining === COURSE_LENGTH &&
    lastSkip?.trackId === change.track.id
  if (!streak && !corrected && ids.length) {
    const queued=new Map(sessionQueue.map(t=>[t.id,t]))
    if(ids.every(id=>!queued.has(id)||validAutomatic(s,queued.get(id)!))) return {ids}
  }
  let extra: Track | undefined
  if (corrected || !ids.length) {
    // The preloaded tail may contain no suitable alternative. Include the
    // highest scoring new candidate without waiting for any network calls.
    extra = draw(s, 1, false, true)[0]
    if (extra) saveSession()
  } else if (streak === 2 || streak === 3 || streak === 5) {
    const schedule = planner(s, genreLookup(), [], [])
    const safe = [...s.reservations.values(), ...sessionQueue].some((t) => {
      if (!ids.includes(t.id) || !keepArtist(s, artistOf(t)) || isArtistTasteBlocked(artistOf(t)))
        return false
      const artist = flat(artistOf(t))
      const route = s.routes.get(t.id)
      const group = route?.selection?.group ?? schedule.classify(t, trackKey(t), artist, false)
      return schedule.safe(t, artist, route?.sourceId ?? '', group)
    })
    if (!safe) {
      extra = schedule.enhanced && schedule.mood.keepSound() ? draw(s, 1, false, true)[0] : draw(s, 1, true)[0]
      if (extra) saveSession()
    }
  }
  return { ids: order(extra ? [...ids, extra.id] : ids, true), extra }
}

/** Re-evaluate only automatically queued slots, without consuming another draw. */
export function order(ids: string[], recovery = false): string[] {
  const s = session
  if (!s || !ids.length) return ids
  const tags = genreLookup()
  const tracks = new Map([...s.stream, ...s.reservations.values(), ...sessionQueue].map((t) => [t.id, t]))
  const pools = new Map([...s.pools, ...s.trackPools].map((p) => [p.id, p]))
  const remaining = ids.filter(id=>{
    const t=tracks.get(id)
    return t && validAutomatic(s,t)
  })
  const ordered: string[] = []
  const firstSlot = sessionQueue.findIndex((t,i)=>i>sessionIndex && ids.includes(t.id))
  const ahead = recovery ? [] : sessionQueue.slice(sessionIndex, firstSlot > sessionIndex ? firstSlot : sessionIndex+1)
  const schedule = planner(s, tags, s.direction.plan.played, [], true)
  const projection = forecast(s, ahead.slice(1).filter(t => !point?.added.includes(t.id)))
  for (const t of ahead)
    schedule.advance(t, t === ahead[0] || point?.added.includes(t.id) ? undefined : s.routes.get(t.id)?.selection?.group)
  let previous: Track | undefined = ahead.at(-1) ?? s.direction.last.at(-1)
  const recent = [...s.direction.last, ...ahead.slice(1)]
  const balance=schedule.flags.rotation ? sourceWindow(s,ahead) : undefined
  while (remaining.length) {
    const cost = windowCost(s,recent)
    let pick = 0
    let best = -Infinity
    let priority = -Infinity
    let match: FlowRoute['moodMatch']
    for (const [i, id] of remaining.entries()) {
      const t = tracks.get(id)
      const route = s.routes.get(id)
      if (!t || !route || !keepArtist(s, artistOf(t)) || isArtistTasteBlocked(artistOf(t))) continue
      const pool = pools.get(route.sourceId ?? '') ?? {
        id: route.sourceId ?? '',
        name: route.seed,
        anchor: s.direction.recentRoots.find(t => t.id === route.anchorId),
        tracks: [],
        known: false,
        source: 'track',
        extra: true,
        buckets: emptyBuckets()
      }
      const meta = route.selection
      const artist = flat(artistOf(t))
      const group = meta?.group ?? schedule.classify(t, trackKey(t), artist, false)
      const weight = Math.log2(Math.max(0.1, poolWeight(projection.copy, pool))) * 3
      const result = evaluate(
        projection.copy,
        schedule,
        t,
        pool,
        previous,
        tags,
        meta?.index ?? 0,
        meta?.agreement ?? 0,
        weight,
        group,
        meta?.relative,
        meta?.experiment
      )
      // Old sessions and retired anchors can lose their original source evidence.
      // Keep these slots behind eligible songs, but still respond to repeated skips.
      const score =
        (result?.score ?? -1000) +
        schedule.score(t, pool, group, !!meta?.adjacent, artist).score -
        cost(t,route.anchorId,route.anchorId ? route.seed : undefined) -
        (balance?.cost(route.anchorId)??0) - i * 1.1 -
        (previous && sameRecordingGroup(previous, t) ? 50000 : 0)
      const tier = result?.priority ?? -2
      if (tier > priority || (tier === priority && score > best)) {
        priority = tier
        best = score
        pick = i
        match = result && 'moodMatch' in result ? result.moodMatch : undefined
      }
    }
    const [id] = remaining.splice(pick, 1)
    const route = s.routes.get(id)
    if (route) route.moodMatch = match
    ordered.push(id)
    balance?.advance(s.routes.get(id)?.anchorId)
    previous = tracks.get(id)
    if (previous) projection.advance(previous)
    if (previous) recent.push(previous)
    if (previous) schedule.advance(previous, s.routes.get(id)?.selection?.group)
  }
  return ordered
}

function acceptDirection(s: Session, track: Track, seconds: number) {
  const route = s.routes.get(track.id)
  if (!route?.selection?.adjacent) return
  s.direction.plan.acceptedAt = seconds
  s.direction.plan.acceptedSource = route.sourceId ?? ''
}

function learn(
  s: Session,
  track: Track,
  action: 'completed' | 'partial' | 'skipped',
  seconds: number,
  temporary = false
): void {
  const d = s.direction
  const early = action === 'skipped' && seconds < 20
  record(d.diagnostics, early ? 'early' : action === 'completed' ? 'completed' : 'partial', seconds)
  const features = d.features.find(([id]) => id === track.id)?.[1]
  const good =
    action === 'completed' || (action === 'partial' && seconds >= (track.durationSec || 180) * 0.65)
  const plan = d.plan
  plan.skips = [...plan.skips.slice(-9), early]
  if (!early) {
    plan.rejected = []
    d.avoid = []
  }
  if (early) {
    if (d.diagnostics.streak >= 2) {
      d.course = undefined
      if(s.activity.variant==='A') adjust(d)
    }
    plan.rejected = [...plan.rejected.slice(-4), track]
    if (s.routes.get(track.id)?.selection?.adjacent || d.diagnostics.streak >= 2) plan.acceptedAt = -3600
    d.avoid = [...d.avoid.slice(-4), flat(artistOf(track))]
    if (d.diagnostics.streak >= 3) {
      s.anchorReactions = []
      s.anchorReactionTried.clear()
      d.feedback = []
      d.preferred = ''
      s.boosted.clear()
    }
  } else if (good) {
    if (switches(s.activity.variant).mood) {
      d.intent = passiveIntent(d.intent, track, t => model.sounds.get(t.id), trackKey)
    }
    if (s.activity.control401 || !switches(s.activity.variant).mood) d.feedback = [...d.feedback.slice(-5), track]
    acceptDirection(s, track, s.stats.seconds + Math.round(seconds))
  }
  // A quick temporary skip only affects the current queue; it must not leave a
  // long-lived cooling penalty on the track or artist.
  if (good || (action === 'skipped' && !temporary)) {
    updateExposure(trackKey(track),flat(artistOf(track)),good?'good':'skip')
    persistModel()
  }
  if (features && !temporary && (action === 'skipped' || good)) {
    train(features, good ? 1 : 0, good ? 1 : early ? 0.6 : 0.25)
    persistModel()
  }
}

// History is deduplicated by id, so count actual starts before that information is lost.
export function recordExposure(track:Track) {
  loadFlowStores()
  updateExposure(trackKey(track),flat(artistOf(track)),'start')
  persistModel()
}

/** Учитывает фактически начатый трек: треки, новые артисты и прослушанное. */
export function notePlayed(track: Track, added = false, playId?: string, originalId?: string): void {
  const s = session
  if (!s || !track?.id) return
  loadFlowStores()
  const artist = artistOf(track)
  const artistKey = flat(artist)
  const d = s.direction
  const original = sessionQueue[sessionIndex]
  if (originalId && original && original.id!==originalId) return
  const sourceId=originalId ?? (original && point?.id===original.id ? original.id : track.id)
  const play=started(s.activity,s.mode,s.routes.get(sourceId),track.id,sourceId,added,playId)
  if(!play) return
  const reserved = s.reservations.get(sourceId)
  s.reservations.delete(sourceId)
  s.used.add(sourceId)
  s.used.add(track.id)
  s.keys.add(trackKey(reserved ?? track))
  s.keys.add(trackKey(track))
  s.stream.push(track)
  if (reserved) {
    const pool = [...s.trackPools, ...s.pools].find(p => p.id === s.routes.get(sourceId)?.sourceId)
    if (pool) takeTrack(pool, reserved)
    else s.shelf = s.shelf.filter(t => t.id !== sourceId)
  }
  play.length=track.durationSec??undefined
  const previousArtist=events?.find(e=>flat(artistOf(e.track))===artistKey && e.playId)
  play.artist=s.activity.plays.find(p=>p.playId===previousArtist?.playId)?.artist??s.stats.started+1
  const trial=currentTrial(s)
  if(trial && !(pilot401 && s.activity.rating)) {
    trial.starts=s.activity.automatic
    if (pilot401 && trial.context!==trialContext(s)) trial.changed=true
    saveFlowStore(trialFile,trials)
  }
  if (!added && original && original.id !== track.id && sourceId === original.id) {
    const route = s.routes.get(original.id)
    if (route) s.routes.set(track.id,route)
    const features = d.features.find(([id])=>id===original.id)?.[1]
    if (features) d.features = [...d.features.slice(-79),[track.id,features]]
  }
  recentSkips.delete(track.id)
  const group = added ? undefined : s.routes.get(track.id)?.selection?.group
  if (added && switches(s.activity.variant).mood) d.intent = chooseIntent(track)
  if (!added) {
    const route = s.routes.get(track.id)
    accountSlot(s, track, route)
    play.before = route?.evidence?.confidence
    play.candidatesBefore = route?.evidence?.candidates
    play.reliableBefore = route?.evidence?.reliable
    if (route?.anchorId) learnedYield('anchors', route.anchorId)
    if (route?.sourceId) learnedYield('sources', route.sourceId)
    if (d.course) d.course = d.course.remaining <= 1 ? undefined : { ...d.course, remaining: d.course.remaining - 1 }
    consume(d)
    const metadata=original?.id===sourceId?original:track
    const year=new Date().getFullYear()
    const card=(s.libraryProfile?.dates??recordings([])).read(metadata)
    const released = scoringYear(card, year)
    play.band=releaseBand(released,year)
    if (play.band != null) play.year = Number(released)
    play.mood = d.tuning.mood === 'any' && (s.mode === 'calm' || s.mode === 'energetic') ? s.mode : d.tuning.mood
    play.participants = [...new Set([artistKey, ...extraArtists(track).map(flat)].filter(Boolean))]
    play.genre = cachedTagsOf(artist)[0]?.id
    observeSound(play, model.sounds.get(track.id))
    if (d.outside.length) d.outside = d.outside.slice(0, -1)
    if (d.preferred && --d.preferredFor <= 0) {
      d.preferred = ''
      for (const key of s.boosted) if (!manualArtists.has(key)) s.boosted.delete(key)
    }
  }
  if (group && group!=='favorite' && group!=='heard' && !s.libraryIds.has(track.id)
      && !model.choices.has(track.id) && !heardAt.has(track.id)) {
    const route=s.routes.get(track.id)
    const key=trackKey(track)
    play.newTrack=!model.heard.has(key) && !model.origins.has(key) && !model.discoveries.has(key)
    if(trial && !(pilot401 && s.activity.rating) && play.newTrack && !trialDiscoveries.some(d=>d.key===key)) {
      trialDiscoveries=[...trialDiscoveries.slice(-3999),{trial:s.activity.sessionId,key,at:play.at}]
      saveFlowStore(trialDiscoveryFile,trialDiscoveries)
    }
    model.discover(trackKey(track),{
      features:d.features.find(([id])=>id===track.id)?.[1] ?? [],
      anchor:route?.anchorId, source:route?.sourceId
    })
    // The origin must survive a restart so a later manual replay is still tied
    // to the original features and source.
    persistModel()
  }
  if (group) d.plan.played = [...d.plan.played.slice(-39),group]
  if(!added) record(d.diagnostics,'start')
  d.last = [...d.last.slice(-9),track]
  events = [...timeline(999), { track, playId:play.playId, manual:added, playedAt: Date.now(),
    route: added ? undefined : structuredClone(s.routes.get(track.id)) }]
  s.playedAt[track.id] = Date.now()
  s.stats.tracks += 1
  s.stats.started += 1
  if (artist) s.stats.artists.add(artist)
  // F0-4: помечаем прослушанным только то, что реально начали играть.
  rememberHeard(track)
  if (artist && !s.libraryArtists.has(artistKey)) rememberDiscovery(artist, track.coverUrl)
  rememberLearnedPlay(track)
  changed(s)
  if(!added) backgroundReview(s,'starts')
  recordStart()
}

/**
 * Автоматическая телеметрия (F0-1).
 *
 * Раньше `playedSeconds` приходил из плеера, но игнорировался: «выключил через
 * 3 секунды» и «выключил на 75%» влияли на вкус одинаково, а «минуты» в
 * статистике считались по полной длительности запущенных треков. Теперь глубина
 * прослушивания (`playedSeconds / durationSec`) определяет силу сигнала.
 *
 * `partial` — новый исход: трек не дослушан до конца, но и не брошен в первые
 * секунды (самый частый случай, раньше он терялся целиком).
 */
export function listen(
  action: FlowListenAction,
  track: Track,
  playedSeconds = 0,
  playId?: string
): void {
  loadFlowStores()
  const s = session
  if (!s || !track?.id) return
  if(action==='interrupted') {
    if(playId && s.activity.plays.some(p=>p.playId===playId && !p.outcome)) s.activity.interruptions++
    saveSession()
    return
  }
  if(action==='failed' && !playId) {
    if (!s.reservations.delete(track.id)) return
    s.used.add(track.id)
    mark(s.activity,s.routes.get(track.id),'failed')
    s.activity.errors++
    saveSession()
    return
  }
  const play=s.activity.plays.findLast(p=>playId ? p.playId===playId : p.track===track.id)
  if (!play) return
  if(!outcome(s.activity,track.id,action,playedSeconds,playId)) return
  const manual=play.manual
  if (action==='failed') s.activity.errors++
  if (action === 'redirected' || action==='failed' || manual) {
    // Account for time spent listening without teaching the model a dislike.
    s.stats.seconds += Math.round(playedSeconds)
    s.stats.partial++
    if(!manual && action!=='failed') record(s.direction.diagnostics, 'partial', playedSeconds)
    recordListen('partial', playedSeconds)
    saveSession()
    return
  }
  const route = s.routes.get(track.id)
  const artist = artistOf(track)
  const artistKey = flat(artist)
  rememberArtistName(artistKey, artist)
  const duration = track.durationSec && track.durationSec > 0 ? track.durationSec : 0
  const ratio = duration > 0 ? Math.max(0, Math.min(1, playedSeconds / duration)) : null
  if (action === 'skipped') {
    // Quick Next changes only this session. Explicit negative feedback can still train the model.
    if (!recentSkips.has(track.id)) rememberHeard(track)
    return registerSkip(s,track,playedSeconds,playedSeconds<20)
  }
  learn(s,track,action,playedSeconds)
  s.stats.seconds += Math.max(0, Math.round(playedSeconds))
  // фактическое прослушивание тоже считается «heard», даже если notePlayed не звался
  rememberHeard(track)

  if (action === 'completed') {
    recordListen(action, playedSeconds)
    s.stats.completed += 1
    applyTaste(trackTaste, track.id, 1)
    if (!switches(s.activity.variant).rotation && route?.anchorId) s.anchorScore.set(route.anchorId, (s.anchorScore.get(route.anchorId) ?? 0) + 2)
    applyTaste(artistTaste, artistKey, 0.35)
    applyPositiveLearn(s, track, 1)
  } else if (action === 'partial') {
    recordListen(action, playedSeconds)
    s.stats.partial += 1
    const positive = ratio == null ? playedSeconds >= 90 : ratio >= 0.5
    applyTaste(trackTaste, track.id, positive ? 0.15 : -0.2)
    if (route?.anchorId) {
      s.anchorScore.set(route.anchorId, (s.anchorScore.get(route.anchorId) ?? 0) + (positive ? 0.5 : -0.5))
    }
    applyTaste(artistTaste, artistKey, positive ? 0.1 : -0.15)
    applyPositiveLearn(s, track, positive ? 0.5 : 0)
  }
  saveTaste()
  changed(s)
}

function clearModels(){
  learnedByVariant.clear()
  learnedArtists.clear()
  learnedAnchors.clear()
  learnedSources.clear()
  for(const variant of ['A','B'] as const) {
    saveFlowStore(learnedFile(variant),{v:1,artists:{},anchors:{},sources:{}})
    models.set(variant,new LocalModel())
    saveFlowStore(modelFile(variant),{v:1,...models.get(variant)!.save()})
  }
  useModel(activeModel)
  diagnosticsAction('clear')
  relatedCache.clear()
  retryAnchor.clear()
  lastSkip=null
  if(session) reviewVersion.set(session,(reviewVersion.get(session)??0)+1)
  if (session) {
    soundCache.delete(session)
    if (session.libraryProfile) {
      session.libraryProfile.sound = soundLibrary([], model.sounds)
      session.libraryProfile.interests = undefined
    }
  }
}

/** The history action retains explicit likes, blocks, manual queue and playhead. */
export function clearHistory() {
  loadFlowStores()
  setEvidence([])
  if(!session && readSession())resume()
  clearModels()
  events=[]
  heardAt.clear()
  discoveriesMap.clear()
  saveFlowStore('flow-heard.json',{v:1,tracks:{}})
  saveFlowStore('flow-discoveries.json',[])
  if(session){
    const s=session
    s.activity=activity(s.activity.variant,tracing)
    s.stream=[]
    s.playedAt={}
    s.direction.last=[]
    s.direction.feedback=[]
    s.direction.outside=[]
    s.direction.features=[]
    s.direction.plan=newPlan()
    s.direction.intent=emptyIntent()
    s.direction.diagnostics=diagnostics()
    s.anchorScore.clear()
    s.anchorYield.clear()
    s.anchorRecent=[]
    s.anchorReactions=[]
    s.anchorReactionTried.clear()
    s.stats={...s.stats,tracks:0,seconds:0,started:0,skipped:0,completed:0,partial:0,artists:new Set()}
    sessionEpoch++
    refreshProfile(s)
    changed(s)
  }
  flushFlowStores()
}

/** Reset learnt preferences and preserve the explicit block list. */
export function resetTaste(): FlowInfo {
  loadFlowStores()
  if(!session && readSession())resume()
  clearModels()
  if (session) tune(session.direction.tuning,true)
  artistTaste.clear()
  trackTaste.clear()
  manualArtists.clear()
  artistNames.clear()
  lastSkip = null
  learnedArtists.clear()
  learnedAnchors.clear()
  learnedSources.clear()
  saveLearned()
  if (session) {
    session.libraryProfile?.byArtist.clear()
    session.activity=activity(session.activity.variant,tracing)
    sessionEpoch++
    session.anchorScore.clear()
    session.anchorYield.clear()
    session.anchorRecent = []
    session.stagnantRefills = 0
    // Keep decision inputs for the pending queue only. A later deliberate
    // replay must train from the inputs used when selecting the original.
    const queued = new Set(sessionQueue.slice(sessionIndex).map(t => t.id))
    session.direction.features = session.direction.features.filter(([id]) => queued.has(id))
    session.direction.diagnostics=diagnostics()
    changed(session)
  }
  saveTaste()
  return info()
}

/** Слайдер новизны меняет плотность знакомых треков на лету. */
export function setNovelty(value: number): FlowInfo {
  if (session) {
    applyNovelty(session, value)
    saveSession()
  }
  return info()
}

async function addSeedArtist(s: Session, name: string): Promise<boolean> {
  const key = flat(name)
  if (!key) return false
  rememberArtistName(key, name)
  s.excluded.delete(key)
  s.blocked.delete(key)
  s.included.add(key)
  if (s.pools.some((p) => flat(p.name) === key)) return true
  const profile = await withTimeout(
    youtube.musicArtist({ name }).catch(() => null),
    8000,
    null
  )
  if (!profile) return false
  s.known.add(profile.id)
  s.parents.set(profile.id, profile.name)
  const added = poolsFrom(
    [{ id: profile.id, name: profile.name, tracks: profile.tracks }],
    s.libraryIds,
    s.used,
    s.keys,
    s.routes,
    (p) => routeTo(s, p),
    s.libraryArtists
  )
  if (!added.length) return false
  s.pools.push(...added)
  if (!s.seeds.some((seed) => flat(seed.name) === key)) {
    const weight = artistWeights().find((w) => flat(w.name) === key)?.score ?? 0
    s.seeds.push({
      id: profile.id,
      name: profile.name,
      coverUrl: profile.coverUrl,
      weight
    })
    s.seedWeights.set(profile.name, weight)
  }
  return true
}

export async function seedAction(
  action: 'include' | 'exclude',
  name: string
): Promise<FlowInfo> {
  const s = session
  const key = flat(name)
  if (!s || !key) return info()
  if (action === 'include') {
    loadFlowStores()
    if (blockedArtists.delete(key)) saveFlowStore('flow-blocked.json', [...blockedArtists])
    // F0-5: ручное «включить» снимает накопленный минус — иначе include
    // молча не срабатывает, пока оценка артиста ниже порога.
    if (artistTaste.delete(key)) saveTaste()
    await addSeedArtist(s, name)
  } else {
    loadFlowStores()
    blockedArtists.add(key)
    saveFlowStore('flow-blocked.json', [...blockedArtists])
    s.excluded.add(key)
    s.blocked.add(key)
    s.included.delete(key)
    s.pools = s.pools.filter((p) => flat(p.name) !== key)
    s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== key)
    s.seeds = s.seeds.filter((seed) => flat(seed.name) !== key)
    s.anchors = s.anchors.filter(a => eligibleTrack(s,a.track))
    s.boosted.delete(key)
    changed(s,true)
  }
  saveSession()
  return info()
}

function undoLastSkip(s: Session, track: Track): { tracks: Track[] } {
  const artistKey = flat(artistOf(track))
  const snap = lastSkip?.trackId === track.id ? lastSkip : null
  if (!snap) return {tracks:[]}
  reviewVersion.set(s,(reviewVersion.get(s)??0)+1)
  if (snap) {
    if (snap.before) {
      const prior = snap.before
      const play=s.activity.plays.find(p=>p.playId===prior.playId)
      if(play?.outcome==='skipped') {play.outcome='undone';play.reason=undefined}
      undoMetricSkip(prior.at)
      for (const id of ['t:'+trackKey(track),'a:'+artistKey]) {
        const x=prior.withoutSkip.exposure.get(id)
        if(x) model.exposure.set(id,x)
        else model.exposure.delete(id)
      }
      model.weights=prior.withoutSkip.weights
      model.examples=prior.withoutSkip.examples
      persistModel()
      if (prior.genreDelta) applyTaste(artistTaste, artistKey, -prior.genreDelta)
      const diag = s.direction.diagnostics
      if (prior.early) {
        diag.early = Math.max(0, diag.early - 1)
        const block = diag.windows[prior.window]
        if (block) block.early = Math.max(0, block.early - 1)
      }
      const laterPositive=s.direction.preferred && s.direction.preferred!==prior.preferred
      if(!laterPositive) diag.streak = prior.streak
      Object.assign(s.direction.plan, {
        skips: prior.plan.skips,
        rejected: prior.plan.rejected,
        acceptedAt: prior.plan.acceptedAt
      })
      s.direction.avoid = prior.avoid
      if(!laterPositive) {
        s.direction.feedback=prior.feedback
        s.direction.preferred=prior.preferred
        s.direction.preferredFor=prior.preferredFor
      }
      if(prior.command===commandVersion) {
        if (!laterPositive && !s.direction.intent.passive.length &&
            s.direction.intent.cautiousUntil === prior.automatic + 2) s.direction.intent = prior.intent
        const elapsed=s.activity.automatic-prior.automatic
        if(!s.direction.course && prior.course && prior.course.remaining>elapsed)
          s.direction.course={...prior.course,remaining:prior.course.remaining-elapsed}
        s.direction.adjustment=prior.adjustment
        s.direction.additional=prior.additional
        for(let i=0;i<Math.min(elapsed,COURSE_LENGTH);i++)consume(s.direction)
      }
      s.boosted = new Set([...prior.boosted,...s.boosted])
      s.anchorReactions = [...new Map([...prior.reactions,...s.anchorReactions].map(t=>[t.id,t])).values()].slice(-20)
      s.anchorReactionTried = new Set([...prior.tried,...s.anchorReactionTried])
    }
    applyTaste(trackTaste, track.id, -snap.trackDelta)
    if (artistKey) applyTaste(artistTaste, artistKey, -snap.artistDelta)
    if (snap.anchorId) {
      s.anchorScore.set(snap.anchorId, (s.anchorScore.get(snap.anchorId) ?? 0) + Math.abs(snap.anchorDelta))
      bumpLearnedStat('anchors', snap.anchorId, -(snap.learnedAnchorDelta ?? 0))
    }
    if (artistKey && snap.learnedArtistDelta) bumpLearnedArtist(artistKey, -snap.learnedArtistDelta)
  }
  if (!snap?.before) s.direction.avoid = s.direction.avoid.filter((key) => key !== artistKey)
  if (!snap?.before) s.direction.diagnostics.streak = Math.max(0, s.direction.diagnostics.streak - 1)
  recentSkips.delete(track.id)
  s.used.add(track.id)
  s.keys.add(trackKey(track))
  const route = s.routes.get(track.id)
  if (route?.sourceId && snap.learnedSourceDelta) bumpLearnedStat('sources', route.sourceId, -snap.learnedSourceDelta)
  if (s.stats.skipped > 0) {
    s.stats.skipped--
    s.stats.partial++
  }
  lastSkip = null
  saveTaste()
  saveLearned()
  changed(s)
  return { tracks: [track] }
}

export async function feedback(
  action: FlowFeedback,
  track: Track,
  playedSeconds = 0,
  reason?: FlowSkipReason,
  playId?: string
): Promise<{ tracks: Track[] }> {
  loadFlowStores()
  const s = session
  if (!s || !track?.id) return { tracks: [] }
  if (action === 'undo') return undoLastSkip(s, track)
  // A pre-journal snapshot can have no play id. A modern, pending decision is
  // never a played song, even if a stale renderer sends feedback without an id.
  if (!playId && (action==='less' || action==='skipArtist')) {
    const legacyCurrent = !s.routes.get(track.id)?.decision && sessionQueue[sessionIndex]?.id===track.id &&
      !s.activity.plays.length
    if (!legacyCurrent && (s.reservations.has(track.id) ||
        !s.activity.plays.some(p=>p.track===track.id || p.original===track.id))) return {tracks:[]}
  }
  if ((action==='less'||action==='skipArtist') &&
    !outcome(s.activity,track.id,'skipped',playedSeconds,playId,reason)) return {tracks:[]}
  const artist = artistOf(track)
  const artistKey = flat(artist)
  rememberArtistName(artistKey, artist)
  s.used.add(track.id)
  s.keys.add(trackKey(track))

  const bumpTaste = (delta: number): void => {
    if (!artistKey) return
    applyTaste(artistTaste, artistKey, delta)
  }

  if (action === 'less') {
    registerSkip(s, track, playedSeconds, isCorrection(reason), reason)
    return { tracks: [] }
  }

  if (action === 'skipArtist') {
    registerSkip(s,track,playedSeconds,true)
    s.blocked.add(artistKey)
    saveLearned()
    saveTaste()
    s.pools = s.pools.filter((p) => flat(p.name) !== artistKey)
    s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== artistKey)
    relatedCache.clear()
    saveSession()
    return { tracks: [] }
  }

  // more: усиливаем артиста и по возможности добавляем его пул
  s.direction.course = undefined
  commandVersion++
  adjust(s.direction,undefined,'sound')
  s.boosted.add(artistKey)
  rememberAnchorReaction(s, track)
  bumpTaste(2)
  bumpLearnedArtist(artistKey, 0.8)
  saveLearned()
  saveTaste()
  s.direction.diagnostics.streak = 0
  s.direction.avoid = []
  s.direction.plan.rejected = []
  acceptDirection(s,track,s.stats.seconds)
  s.direction.preferred = track.id
  s.direction.intent = chooseIntent(track)
  s.direction.preferredFor = COURSE_LENGTH
  s.direction.feedback = [...s.direction.feedback.slice(-5),track]
  const related = await trackPoolsFor([{track,role:'manual'}],s.libraryIds,s.used,s.keys,s.routes,s.libraryArtists)
  if (session !== s) return {tracks:[]}
  if (related.length) s.trackPools.unshift(...related)
  else await addSeedArtist(s,artist)
  if (session !== s) return {tracks:[]}
  const extra = draw(s, 2, false, true)
  const tracks = extra
  saveSession()
  return { tracks }
}

/**
 * Спринт 2: положительный сигнал из других частей приложения — лайк,
 * добавление в плейлист, офлайн-сохранение, повторное ручное воспроизведение.
 */
export function signal(kind: 'like' | 'playlist' | 'offline' | 'replay', track: Track): void {
  if (!track?.id) return
  loadFlowStores()
  const artist = artistOf(track)
  const artistKey = flat(artist)
  // A replay is meaningful only once, and only for a song that was actually
  // discovered in the flow (its origin still holds the original features/source).
  if(trialDiscoveries.length && (kind==='like'||kind==='replay')) {
    const key=trackKey(track)
    const found=trialDiscoveries.find(d=>d.key===key && (!d.converted || (kind==='replay' && !d.returned)))
    if(found && Date.now()>=found.at && Date.now()-found.at<=7*DAY) {
      found.converted=true
      if (kind==='replay' && Date.now()-found.at>=2*DAY) found.returned=true
      saveFlowStore(trialDiscoveryFile,trialDiscoveries)
    }
  }
  if (session && switches(session.activity.variant).mood && (kind === 'like' || kind === 'replay')) {
    session.direction.intent = chooseIntent(track)
    saveSession()
  }
  const origin = kind === 'replay' ? model.revisit(trackKey(track)) : undefined
  if (kind === 'replay') {
    model.choose(track.id)
    updateExposure(trackKey(track),artistKey,'manual')
    if (model.delayedReturn(trackKey(track)) && session) {
      const d = session.direction.diagnostics
      d.delayedReturns = (d.delayedReturns ?? 0)+1
      saveSession()
    }
    // Every deliberate selection softens fatigue. Only the first return earns discovery credit.
    if (!origin) {
      if (session && (model.choices.get(track.id) ?? 0) >= 2) {
        rememberAnchorReaction(session,track)
        session.direction.feedback = [...session.direction.feedback.slice(-5),track]
        saveSession()
      }
      persistModel()
      return
    }
    if (origin.features.length) train(origin.features,1,6)
    if (origin.anchor) bumpLearnedStat('anchors',origin.anchor,3)
    if (origin.source) bumpLearnedStat('sources',origin.source,1.5)
    persistModel()
  }
  const strength = kind === 'like' ? 2 : kind === 'offline' ? 1.5 : kind === 'replay' ? 3 : 0.5
  applyTaste(trackTaste, track.id, strength)
  applyTaste(artistTaste, artistKey, strength * 0.4)
  bumpLearnedArtist(artistKey, strength * 0.4)
  // Providers attach routes to entire pools. A library like for an unplayed
  // suggestion is useful feedback, but it does not validate that source.
  const actual=session?.activity.plays.slice().reverse().find(p=>!p.manual && (p.track===track.id || p.original===track.id))
  const playedHere = actual && session?.routes.get(actual.original)?.selection
  if(actual && Date.now()-actual.at<=7*DAY) {
    if(kind==='like')actual.liked=true
    if(kind==='replay')actual.returned=true
  }
  if (session && !playedHere && (kind === 'like' || (model.choices.get(track.id) ?? 0) >= 2)) {
    const d = session.direction
    d.recent = [artistKey,...d.recent.filter(a => a !== artistKey)].slice(0,100)
    d.feedback = [...d.feedback.slice(-5), track]
    rememberAnchorReaction(session,track)
    saveSession()
  }
  if (session && playedHere) {
    const d = session.direction
    const features = d.features.find(([id])=>id===track.id)?.[1]
    if (kind==='like') {
      d.diagnostics.likes++
      if (!session.libraryIds.has(track.id)) d.diagnostics.newLikes++
    }
    if (kind==='replay') d.diagnostics.replays++
    if (features && !origin?.features.length) {
      train(features,1,2*strength)
      persistModel()
    }
    d.feedback = [...d.feedback.slice(-5),track]
    d.preferred = track.id
    d.preferredFor = COURSE_LENGTH
    d.diagnostics.streak = 0
    d.plan.rejected = []
    d.avoid = []
    acceptDirection(session,track,session.stats.seconds)
    session.boosted.add(artistKey)
    // Только явная положительная реакция — не пассивное автопрослушивание.
    rememberAnchorReaction(session, track)
    const route = session.routes.get(track.id)
    if (route?.anchorId) {
      session.anchorScore.set(route.anchorId, (session.anchorScore.get(route.anchorId) ?? 0) + strength)
      if (!origin) bumpLearnedStat('anchors', route.anchorId, strength)
    }
    if (!origin && route?.sourceId) bumpLearnedStat('sources', route.sourceId, strength * 0.5)
    saveSession()
  }
  saveLearned()
  saveTaste()
  if(session) {
    changed(session)
    if(kind==='like'||kind==='replay') backgroundReview(session,'reaction')
  }
}

/** Список артистов для «откуда течёт» — без сетевых запросов. */
export function seeds(): { name: string; weight: number }[] {
  return artistWeights()
    .slice(0, 10)
    .map((a) => ({ name: a.name, weight: a.score }))
}


export function stream(): Track[] {
  const today = new Date().setHours(0,0,0,0)
  return timeline(1000).filter(item=>item.playedAt>=today).map(item => item.track)
}

/** Артисты, которых поток открыл впервые. */
export function discoveries(): { name: string; coverUrl?: string; at: number }[] {
  loadFlowStores()
  return [...discoveriesMap.values()].sort((a, b) => b.at - a.at)
}

/**
 * F2-2: отчёт «Течение за неделю» — посекундная/потрековая статистика из
 * flow-metrics.json плюс число новых артистов из списка открытий.
 */
export function weeklyReport(days = 7): FlowReport & { newArtists: number } {
  loadFlowStores()
  const base = metricsReport(Math.max(1, Math.min(90, Math.round(days))))
  const since = Date.now() - Math.max(1, days) * 86_400_000
  const found = [...discoveriesMap.values()].filter((item) => item.at >= since)
  return { ...base, newArtists: found.length }
}

/** Постоянный список исключённых артистов. */
export function blocked(): string[] {
  loadFlowStores()
  return [...blockedArtists]
}

/** Идея 10: человекочитаемое имя из нормализованного ключа. */
function displayName(key: string): string {
  return key.replace(/(^|[\s-])(\p{L})/gu, (_m, p1: string, p2: string) => p1 + p2.toUpperCase())
}

/** Идея 10: «Вкусы» — то, что поток запомнил об артистах. */
export function tasteList(limit = 200): TasteArtist[] {
  loadFlowStores()
  const seedNames = new Map<string, string>()
  for (const seed of seeds()) seedNames.set(flat(seed.name), seed.name)
  const keys = new Set<string>([...artistTaste.keys(), ...manualArtists, ...blockedArtists])
  const items: TasteArtist[] = []
  for (const key of keys) {
    items.push({
      name: artistNames.get(key) ?? seedNames.get(key) ?? displayName(key),
      key,
      score: Math.round((artistTaste.get(key)?.score ?? 0) * 10) / 10,
      manual: manualArtists.has(key),
      blocked: blockedArtists.has(key)
    })
  }
  items.sort(
    (a, b) =>
      Number(b.blocked) - Number(a.blocked) ||
      Math.abs(b.score) - Math.abs(a.score) ||
      a.name.localeCompare(b.name, 'ru')
  )
  return items.slice(0, Math.max(1, Math.min(500, Math.round(limit))))
}

/**
 * Идея 10: ручная правка вкуса.
 *
 * - число −2…+2 — «реже ↔ чаще»: оценка артиста становится кратной 3 очкам,
 *   ручную пометку затухание не съедает (TTL всё равно есть, но оценка
 *   перезаписывается при каждом изменении);
 * - 'block' — «не ставить»: глобальный бан + чистка пулов текущей сессии;
 * - 'reset' — вернуть артиста авто-обучению.
 */
export function tasteSet(name: string, value: number | 'block' | 'reset'): TasteArtist[] {
  loadFlowStores()
  const key = flat(name)
  if (!key) return tasteList()
  rememberArtistName(key, name)
  const s = session

  if (value === 'reset') {
    artistTaste.delete(key)
    manualArtists.delete(key)
    artistNames.delete(key)
    const wasBlocked = blockedArtists.delete(key)
    if (wasBlocked) saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.delete(key)
      s.excluded.delete(key)
      s.boosted.delete(key)
      s.included.delete(key)
    }
    saveTaste()
    saveSession()
    return tasteList()
  }

  if (value === 'block') {
    manualArtists.add(key)
    blockedArtists.add(key)
    // Ниже порога isArtistTasteBlocked (-8): авто-обучение не должно
    // «разбанить» артиста одним случайным дослушиванием.
    artistTaste.set(key, { score: ARTIST_BLOCK_SCORE - 2, at: Date.now() })
    saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.add(key)
      s.excluded.add(key)
      s.included.delete(key)
      s.boosted.delete(key)
      s.pools = s.pools.filter((p) => flat(p.name) !== key)
      s.trackPools = s.trackPools.filter((p) => !p.anchor || flat(artistOf(p.anchor)) !== key)
      s.seeds = s.seeds.filter((seed) => flat(seed.name) !== key)
      changed(s, true)
    }
    saveTaste()
    saveSession()
    return tasteList()
  }

  const pos = Math.max(-2, Math.min(2, Math.round(Number(value) || 0)))
  if (pos === 0) {
    // «нейтрально» возвращает артиста авто-обучению
    artistTaste.delete(key)
    manualArtists.delete(key)
  } else {
    manualArtists.add(key)
    artistTaste.set(key, { score: pos * 3, at: Date.now() })
    if (blockedArtists.delete(key)) saveFlowStore('flow-blocked.json', [...blockedArtists])
    if (s) {
      s.blocked.delete(key)
      s.excluded.delete(key)
      if (pos > 0) s.boosted.add(key)
      else s.boosted.delete(key)
    }
  }
  saveTaste()
  saveSession()
  return tasteList()
}
