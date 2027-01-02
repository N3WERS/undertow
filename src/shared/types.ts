export interface Track {
  id: string
  provider: 'youtube' | 'yandex' | 'soundcloud'
  title: string
  artist: string
  /** id исполнителя в провайдере (если известен) — чтобы открыть его страницу */
  artistId?: string
  /** все исполнители трека: у каждого свой id, чтобы клик вёл на нужного */
  artists?: { id?: string; name: string }[]
  album?: string
  /** год выпуска, если провайдер его отдал: «2019» */
  year?: string
  yearSource?: 'row' | 'album' | 'conflict'
  /** id альбома в провайдере — чтобы открыть его страницу из трека */
  albumId?: string
  durationSec: number | null
  coverUrl?: string
  kind: 'song' | 'video' | 'album' | 'playlist' | 'artist'
  subtitle?: string
  playable: boolean
  /** официальный каталожный трек или загрузка с канала исполнителя */
  official?: boolean
  /** результат каталога YouTube Music (а не обычной выдачи YouTube) */
  catalog?: boolean
  /** исходный порядок результата в каталоге YouTube Music */
  catalogRank?: number
  /** обычная загрузка с верифицированного канала */
  verified?: boolean
  plays?: number
}

export interface BrowsePage {
  kind: 'artist' | 'album' | 'playlist'
  id: string
  title: string
  subtitle: string
  coverUrl?: string
  tracks: Track[]
  albums?: { id: string; title: string; year?: string; coverUrl?: string }[]
  /** «похожие исполнители» — есть и у Яндекса, и у YouTube Music */
  related?: { id: string; name: string; coverUrl?: string }[]
}

export type ChartScope = 'ru' | 'us' | 'world'

export interface TopChart {
  title: string
  subtitle: string
  scope: ChartScope
  updatedAt: number
  items: Track[]
}

export interface Section {
  id: string
  title: string
  layout: 'list' | 'grid'
  items: Track[]
  subtitle?: string
  coverUrl?: string
  albums?: { id: string; title: string; year?: string; coverUrl?: string }[]
}

export interface AudioSourceInfo {
  trackId: string | null
  provider: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null
  mime: string | null
  container: string | null
  codec: string | null
  bitrateKbps: number | null
  sampleRateHz: number | null
  channels: number | null
  fallback: boolean
  variant: boolean
}

export interface DefaultOutputInfo {
  id: string
  name: string
}
export interface AudioOutputInfo {
  sampleRateHz: number | null
  channels: number | null
  state: string | null
  deviceId: string
  appliedDeviceId: string
  deviceError: string | null
  sinkSupported: boolean
}

export interface AudioInfo {
  source: AudioSourceInfo | null
  output: AudioOutputInfo
}
export interface ResolvedStream {
  url: string
  mime: string
  bitrateKbps?: number
  /** фактические параметры источника, если их сообщил провайдер */
  codec?: string
  sampleRate?: number
  channels?: number
  ttlMs: number
  /** откуда реально пришёл звук (может отличаться от provider трека) */
  source?: 'yandex' | 'youtube' | 'local' | 'soundcloud'
  fallback?: boolean
  fallbackTitle?: string
  fallbackMatched?: { title: string; artist: string }
  /** совпадение найдено приблизительно (длительность/название расходятся) */
  fallbackApprox?: boolean
  /** вариант выбран вручную: играет как самостоятельный трек (его можно лайкнуть) */
  variant?: boolean
  /** id видео выбранного варианта */
  variantVideoId?: string
  /** фактическое исполнение, выбранное карточкой песни */
  actualTrack?: Track
  /** id YouTube-видео, если звук пришёл с YouTube */
  videoId?: string
  hls?: boolean
  /** первые 1 МиБ с быстрой ссылки, дальше — fallback на полный URL */
  fast?: boolean
}

export type UpdateStatus =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'none'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  version: string | null
  notes: string | null
  progress: number
  error: string | null
}

export interface ProviderState {
  youtube: {
    ready: boolean
    ytdlp: string | null
    python: string | null
    engine: 'bundled' | 'system' | 'python' | null
  }
  yandex: {
    hasToken: boolean
    valid: boolean
    login: string | null
    hasPlus: boolean
    active: boolean
    lossless: 'unknown' | 'available' | 'unavailable'
    uid: number | null
    error: string | null
  }
  primary: 'yandex' | 'youtube'
}

export interface LibrarySnapshot {
  likes: Track[]
  history: Track[]
  likedAt?: Record<string, number>
  stats: { likes: number; history: number; updatedAt: number | null }
}

export interface LikeResult {
  liked: boolean
  syncError: string | null
}

export interface SavedAlbum {
  id: string
  title: string
  artist: string
  year?: string
  coverUrl?: string
  type?: 'album' | 'single' | 'ep'
  tracks: Track[]
  savedAt: number
}

export interface OfflineEntry {
  track: Track
  /** имя файла внутри папки offline */
  file: string
  mime: string
  bytes: number
  bitrateKbps?: number
  savedAt: number
  source: 'yandex' | 'youtube' | 'soundcloud'
}

export interface OfflineSnapshot {
  items: OfflineEntry[]
  count: number
  bytes: number
}

export interface OfflineProgress {
  id: string
  received: number
  total: number
  /** 0..100 или null, если сервер не отдал размер */
  percent: number | null
  status: 'downloading' | 'done' | 'error'
  error?: string
}

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error' | 'canceled'

export interface DownloadItem {
  id: string
  track: Track
  status: DownloadStatus
  received: number
  total: number
  percent: number | null
  bytes?: number
  error?: string
  addedAt: number
  finishedAt?: number
}

export interface DownloadsSnapshot {
  added?: number
  items: DownloadItem[]
  paused: boolean
  active: number
  queued: number
  errors: number
}

export interface FallbackCandidate {
  videoId: string
  title: string
  channel: string
  durationSec: number | null
  delta: number
  official: boolean
  badVersion: boolean
}

export interface TrackVersion {
  track: Track
  videoId: string
  title: string
  channel: string
  durationSec: number | null
  coverUrl?: string
  label: string
}

export interface AlbumRef {
  id: string
  title: string
  year?: string
  coverUrl?: string
  type?: 'single' | 'ep' | 'album'
}

export interface ArtistRef {
  id: string
  name: string
  coverUrl?: string
}

export interface PlaylistRef {
  id: string
  title: string
  subtitle?: string
  coverUrl?: string
}

export interface SearchAll {
  tracks: Track[]
  albums: AlbumRef[]
  artists: ArtistRef[]
  playlists: PlaylistRef[]
}

export interface LyricLine {
  t: number
  text: string
}

export interface Lyrics {
  synced: boolean
  lines: LyricLine[]
  instrumental: boolean
  source: string
}

export interface PlaylistSummary {
  id: string
  title: string
  count: number
  coverUrl?: string
  updatedAt: number
}

export interface Playlist extends PlaylistSummary {
  tracks: Track[]
  createdAt: number
}

export interface ReleaseFeed {
  items: ReleaseItem[]
  updatedAt: number
  artists: number
  checking?: boolean
  partial?: boolean
  checked?: number
}

export interface ReleaseItem {
  suggested?: boolean
  unheard?: boolean
  id: string
  title: string
  artist: string
  artistId?: string
  /** id альбома YouTube Music (MPREb…) */
  albumId?: string
  date?: string
  year?: string
  type: 'single' | 'ep' | 'album'
  coverUrl?: string
  trackCount?: number
  plays?: number
  playsSource?: string
  dateSource?: string
  source: 'itunes' | 'youtube'
}

export interface ImportResult {
  imported: number
  total: number
  localTotal: number
  searched: number
  skipped: number
  remaining: number
}

export interface YoutubeImportResult {
  imported: number
  searched: number
  skipped: number
  remaining: number
  total: number
  cancelled?: boolean
}

/** Живой прогресс переноса Яндекса в YouTube (main → renderer). */
export interface YoutubeImportProgress {
  /** обработано треков (включая кэшированные) */
  done: number
  total: number
  remaining: number
  /** найдено совпадений в этом запуске */
  imported: number
  skipped: number
  searched: number
  cancelled: boolean
}

export type PlayerCommand = 'toggle' | 'next' | 'prev'

export interface PlayerReport {
  playing: boolean
  title: string | null
  artist: string | null
  album?: string | null
  source: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null
  position?: number | null
  durationSec?: number | null
  coverUrl?: string | null
}

export type FlowTier = 'hit' | 'recent' | 'deep'

/** F2-4: режимы потока — пресеты поверх новизны. */
export type FlowMode = 'moment' | 'auto' | 'calm' | 'energetic' | 'discovery' | 'familiar'

/** F2-1: жанры для запуска потока — id совпадают с бакетами genres.json. */
export const FLOW_GENRES: { id: string; name: string }[] = [
  { id: 'hiphop', name: 'хип-хоп' },
  { id: 'indie', name: 'инди' },
  { id: 'rock', name: 'рок' },
  { id: 'pop', name: 'поп' },
  { id: 'electronic', name: 'электроника' },
  { id: 'rnb', name: 'R&B и соул' },
  { id: 'jazz', name: 'джаз' },
  { id: 'classical', name: 'классика' },
  { id: 'soundtrack', name: 'саундтреки' },
  { id: 'folk', name: 'фолк' },
  { id: 'reggae', name: 'регги' },
  { id: 'latin', name: 'латина' },
  { id: 'blues', name: 'блюз' },
  { id: 'chanson', name: 'шансон' }
]

export interface FlowOptions {
  tuning?: import('./flowSettings').FlowSettings
  novelty?: number
  includeSeeds?: string[]
  excludeSeeds?: string[]
  startArtists?: string[]
  startTracks?: Track[]
  /** F2-1: запустить поток из своего плейлиста. */
  startPlaylistId?: string
  /** F2-1: запустить поток из сохранённого альбома. */
  startAlbumId?: string
  /** F2-1: запустить поток по жанру из кэша genres.json. */
  startGenre?: string
  /** F2-4: режим потока (спокойное/энергичное/открытия/знакомое). */
  mode?: FlowMode
  sourceTitle?: string
}

export interface FlowMoodMatch {
  mood: import('./flowSettings').FlowSettings['mood']
  basis: 'measured' | 'related' | 'metadata'
}

export interface FlowRoute {
  moodMatch?: FlowMoodMatch
  evidence?: {source?: import('./flowSound').SoundSource; confidence:number; candidates?:number; reliable?:number}
  decision?: number
  confirmations?: string[]
  explanation?: string
  selection?: {
    group: 'artist' | 'similar' | 'favorite' | 'bold' | 'heard'
    adjacent: boolean
    index: number
    agreement: number
    relative?: number
    experiment: boolean
  }
  fit?: number
  reason?: string
  seed: string
  via?: string
  library?: boolean
  /** трек-якорь, если рекомендация пришла из Up next */
  anchor?: string
  /** 1 — прямо от якоря, 2 — второй шаг по трек-графу */
  hop?: number
  anchorId?: string
  tier?: FlowTier
  /** id пула-источника для обучения эффективности источников */
  sourceId?: string
}

export type FlowAnchorRole =
  | 'release'
  | 'forgotten'
  | 'core'
  | 'recent'
  | 'session'
  | 'adjacent'
  // Старые роли сохранены для загрузки прежних сессий.
  | 'like'
  | 'top'
  | 'middle'
  | 'history'
  | 'unexpected'
  | 'manual'

export interface FlowInfluence {
  starts: number
  recent: number
  latest: number
  completed: number
  early: number
  likes: number
  returns: number
  lastAt?: number
  lastSuccess?: number
}

export interface FlowAnchor {
  influence?: FlowInfluence
  track: Track
  role: FlowAnchorRole
  pinned?: boolean
}

export interface FlowStats {
  tracks: number
  seconds: number
  newArtists: number
  started: number
  completed: number
  skipped: number
  /** Дослушано частично — не до конца и не ранний скип. */
  partial: number
}

/** F2-2: статистика одного дня «Течения». */
export interface FlowReportDay {
  date: string
  tracks: number
  seconds: number
  completed: number
  skipped: number
  partial: number
  sessions: number
}

/** F2-2/F2-6: локальный отчёт о потоке без внешней аналитики. */
export interface FlowReport {
  days: FlowReportDay[]
  totals: {
    tracks: number
    seconds: number
    completed: number
    skipped: number
    partial: number
    sessions: number
  }
  daysActive: number
  completionRate: number
  skipRate: number
  averageSessionMinutes: number
  /** F2-2: сколько новых артистов поток открыл за период. */
  newArtists?: number
}

/** Идея 4: один проигранный трек «Течения» для «Реки сессии». */
export interface FlowTimelineItem {
  playId?: string
  manual?: boolean
  track: Track
  /** Когда трек последний раз звучал в этом потоке (мс). 0 — время неизвестно. */
  playedAt: number
  /** Почему трек здесь: семя/сосед/якорь. Может отсутствовать у старых сессий. */
  route?: FlowRoute
}

/** Идея 9: узел карты музыки — артист из библиотеки пользователя. */
export interface MusicMapNode {
  /** нормализованное имя артиста (используется как id) */
  id: string
  name: string
  coverUrl?: string
  /** жанровые названия из кэша genres.json (может быть пусто) */
  genres: string[]
  /** сколько раз артист встречается в библиотеке/плейлистах */
  weight: number
  liked: boolean
}

/** Идея 9: карта музыки — узлы-артисты и связи между ними. */
export interface MusicMap {
  nodes: MusicMapNode[]
  /** пары id узлов: общий жанр или совместное появление */
  edges: [string, string][]
  generatedAt: number
}

export interface LastFlowInfo {
  paused?: { track: Track; position: number }
  available: boolean
  tracks: number
  savedAt: number
  /** Прошлое течение старше недели — «продолжить» предлагать не нужно. */
  stale?: boolean
}

export interface FlowSeed {
  id?: string
  name: string
  coverUrl?: string
  weight?: number
}

/**
 * Идея 10: одна строка ручной настройки вкуса.
 * score — оценка артиста в «Течении» (как в flow-taste.json), manual —
 * выставлена ползунком вручную, blocked — «не ставить» (глобальный бан).
 */
export interface TasteArtist {
  name: string
  key: string
  score: number
  manual: boolean
  blocked: boolean
}

export type FlowFeedbackAction = 'more' | 'less' | 'skipArtist' | 'undo'
export type FlowListenAction = 'completed' | 'skipped' | 'partial' | 'redirected' | 'failed' | 'interrupted'
export type FlowRevisionAction = 'turn' | 'focus' | 'adapt' | 'tune' | 'vibe' | 'arrival'

/** ??????? ??????? ????????: ?????? ?? ???????? ??????. */
export type FlowSkipReason = import('./flowSettings').FlowCorrection | 'genre' | 'other'

/** ????????? ??????????: ????? ?????? ???????? ?????????? ?????? ?? ????? ????????. */
export interface FlowMoreResult {
  tracks: Track[]
  exhausted: boolean
  retryable: boolean
  error?: string
}

/** ??????????? ??????? ????????? ? ??????????? ????????? ???????. */
export interface FlowStation {
  id: string
  name: string
  options: FlowOptions
  createdAt: number
  updatedAt: number
}

export interface FlowRevision {
  sessionId: string
  revision: number
  epoch: number
  refreshQueue?: boolean | 'arrival'
}
export interface FlowInfo {
  update?: FlowRevision
  upcomingMood?: { mood: FlowMoodMatch['mood']; total: number; measured: number; related: number; metadata: number }
  review?: { changed: number; message: string }
  tracing?: boolean
  pilot?: { active: boolean; rated?: 'A' | 'B'; count: number; recorded?:boolean; pairs?:number }
  automatic?: number
  directions?: { id: string; label: string }[]
  course?: { id: string; label: string }
  adjustments?: {kind: import('./flowSettings').FlowCorrection|'vibe'; remaining:number}[]
  adjustment?: { kind: import('./flowSettings').FlowCorrection | 'vibe'; remaining: number }
  diagnostics?: import('./flowSettings').FlowDiagnostics
  active: boolean
  seeds: FlowSeed[]
  novelty: number
  /** F2-4: текущий режим потока. */
  mode?: FlowMode
  anchors: FlowAnchor[]
  routes: Record<string, FlowRoute>
  stats: FlowStats
  anchorYield: Record<string, number>
  secondHops: number
}

/** Результат разбора ссылки YouTube / YouTube Music, вставленной в поиск. */
export type LinkTarget =
  | { kind: 'track'; track: Track }
  /** Готовая страница: плейлист, альбом или артист — открывается как обычная. */
  | { kind: 'page'; page: BrowsePage }

export type MemoryPeriod =
  | { kind: 'day'; date: string }
  | { kind: 'month'; month: string }
  | { kind: 'range'; from: string; to: string }

export interface MemoryTrackStat {
  track: Track
  plays: number
  seconds: number
  firstPlayedAt: number
  lastPlayedAt: number
  incomplete: boolean
  secondsKnown: boolean
}

export interface MemoryArtistStat {
  incomplete: boolean
  name: string
  plays: number
  seconds: number
  tracks: number
  firstPlayedAt: number
  lastPlayedAt: number
  secondsKnown: boolean
}

export interface MemoryTimelinePoint {
  date: string
  plays: number
  seconds: number
}

export interface MemoryYearAgo {
  label: string
  from: number
  to: number
  totalPlays: number
  totalSeconds: number
  secondsKnown: boolean
  topTracks: MemoryTrackStat[]
  topArtists: MemoryArtistStat[]
}

export interface MemoryFadedArtist {
  name: string
  recentPlays: number
  previousPlays: number
  lastPlayedAt: number
}

export interface MemorySummary {
  completedPlays: number
  period: { from: number; to: number; label: string; days: number }
  totalPlays: number
  totalSeconds: number
  uniqueTracks: number
  uniqueArtists: number
  legacyPlays: number
  incomplete: boolean
  secondsKnown: boolean
  firstKnownAt: number | null
  topTracks: MemoryTrackStat[]
  topArtists: MemoryArtistStat[]
  timeline: MemoryTimelinePoint[]
  yearAgo: MemoryYearAgo | null
  fadedArtists: MemoryFadedArtist[]
  fadedReliableDays: number
  fadedInsufficient: boolean
}

export interface MemoryTrackInsight extends MemoryTrackStat {
  timeline: { month: string; plays: number; seconds: number }[]
}

export interface MemorySearchResult {
  tracks: MemoryTrackStat[]
  artists: MemoryArtistStat[]
}

export interface MemoryArtistInsight extends MemoryArtistStat {
  timeline: { month: string; plays: number; seconds: number }[]
}

export interface FlowPoint {
  id: string
  position: number
  listened: number
  sessionId: string
  added: string[]
}

export interface MemoryPlayStart {
  resume?: boolean
  sessionId: string
  track: Track
  startedAt?: number
}

export interface MemoryPlayProgress {
  sessionId: string
  listenedSeconds: number
  durationSec?: number | null
}

export interface MemoryPlayEnd {
  sessionId: string
  listenedSeconds: number
  endedAt?: number
  completed?: boolean
  durationSec?: number | null
}

export interface SongCardVariant {
  id: string
  track: Track
  source: 'youtube' | 'soundcloud' | 'yandex' | 'local'
  versionKind: import('./songCard').SongVersionKind
  versionLabel: string
  versionId: string
  available: boolean
  preferred: boolean
  liked: boolean
  current: boolean
  note?: string
}

export interface SongCardStats {
  plays: number
  seconds: number
  secondsKnown: boolean
  legacyPlays: number
  likes: number
  firstPlayedAt: number
  lastPlayedAt: number
}

export interface SongCardData {
  songId: string
  title: string
  artist: string
  versionKind: import('./songCard').SongVersionKind
  versionLabel: string
  sharedStats: boolean
  preferredTrackId: string | null
  preferredVersionId: string | null
  stats: SongCardStats
  variants: SongCardVariant[]
  suggestion: SongCardVariant | null
}
export interface UndertowApi {
  home(): Promise<Section[]>
  homePreview(): Promise<Section[]>
  topChart(scope?: ChartScope, force?: boolean): Promise<TopChart>
  refreshHome(): Promise<Section[]>
  enrichLibrary(): Promise<LibrarySnapshot>
  hideSection(id: string): Promise<string[]>
  hiddenSections(): Promise<string[]>
  clearHiddenSections(): Promise<string[]>
  artistPage(ref: { id?: string; name?: string }): Promise<BrowsePage>
  playlistPage(id: string): Promise<BrowsePage>
  albumPage(ref: { id?: string; title?: string; artist?: string; trackTitle?: string }): Promise<BrowsePage>
  albumsList(): Promise<SavedAlbum[]>
  albumsSave(page: BrowsePage): Promise<SavedAlbum[]>
  albumsRemove(id: string): Promise<SavedAlbum[]>
  offlineList(): Promise<OfflineSnapshot>
  offlineSave(track: Track): Promise<OfflineEntry>
  offlineRemove(id: string): Promise<boolean>
  offlineClear(): Promise<number>
  offlineReveal(): Promise<void>
  downloadsList(): Promise<DownloadsSnapshot>
  downloadsEnqueue(tracks: Track[]): Promise<DownloadsSnapshot>
  downloadsPause(): Promise<DownloadsSnapshot>
  downloadsResume(): Promise<DownloadsSnapshot>
  downloadsRetry(id: string): Promise<DownloadsSnapshot>
  downloadsRemove(id: string): Promise<DownloadsSnapshot>
  downloadsClearFinished(): Promise<DownloadsSnapshot>
  onDownloadsState(cb: (state: DownloadsSnapshot) => void): () => void
  onOfflineProgress(cb: (progress: OfflineProgress) => void): () => void
  /** main отдаёт SavedQueue: поля `time` нет, есть `savedAt` (MC-22). */
  queueGet(): Promise<{ flow?: boolean; tracks: Track[]; index: number; shuffled: boolean; savedAt: number } | null>
  queueSave(state: { flow?: boolean; tracks: Track[]; index: number; shuffled: boolean }): Promise<void>
  queueClear(): Promise<void>
  flowStart(options?: FlowOptions): Promise<{
    title: string
    seeds: { id?: string; name: string; coverUrl?: string; weight?: number }[]
    tracks: Track[]
  }>
  genreForArtist(name: string, yandexId?: string): Promise<{ id: string; name: string }[]>
  lyrics(track: Track): Promise<Lyrics | null>
  lyricsHas(track: Track): Promise<boolean>
  playlists(): Promise<PlaylistSummary[]>
  playlist(id: string): Promise<Playlist | null>
  playlistCreate(title: string): Promise<Playlist>
  playlistRename(id: string, title: string): Promise<Playlist | null>
  playlistRemove(id: string): Promise<boolean>
  playlistAdd(id: string, tracks: Track[], choice?: boolean): Promise<number>
  playlistRemoveTrack(id: string, trackId: string): Promise<Playlist | null>
  playlistReorder(id: string, from: number, to: number): Promise<Playlist | null>
  playlistsImport(): Promise<{ created: number; skipped: number; titles: string[] }>
  playlistsExport(): Promise<string | null>
  flowSound(id: string, sound: import('./flowSound').FlowSound): Promise<void>
  flowTune(tuning: import('./flowSettings').FlowSettings, reset: boolean, mode?: FlowMode): Promise<void>
  flowRecover(ids: string[]): Promise<{ ids: string[]; extra?: Track }>
  flowCanStart(track: Track, actual: Track): Promise<boolean>
  flowOrder(ids: string[]): Promise<string[]>
  flowRevise(currentId: string, action: FlowRevisionAction, targetId?: string):
    Promise<{ tracks: Track[]; label?: string } | null>
  flowMore(): Promise<FlowMoreResult>
  flowInfo(): Promise<FlowInfo>
  onFlowChanged(callback: (change: FlowRevision) => void): () => void
  flowDiagnostics(action: 'on' | 'off' | 'clear' | 'export'): Promise<string>
  flowRate(first: number, overall: number): Promise<FlowInfo>
  flowRoute(trackId: string): Promise<FlowRoute | null>
  /** id треков, которые выдало текущее «Течение» — для пометок в очереди. */
  flowRouteIds(): Promise<string[]>
  flowFeedback(
    action: FlowFeedbackAction,
    track: Track,
    playedSeconds?: number,
    reason?: FlowSkipReason,
    playId?: string
  ): Promise<{ tracks: Track[] }>
  flowListen(action: FlowListenAction, track: Track, playedSeconds: number, playId?: string): Promise<void>
  flowCancelStart(): Promise<void>
  flowLast(): Promise<LastFlowInfo>
  /** F2-2: локальный отчёт о потоке за последние N дней. */
  flowReport(days?: number): Promise<FlowReport>
  flowPoint(point: FlowPoint): Promise<void>
  flowResume(): Promise<{ point?: FlowPoint; tracks: Track[]; info: FlowInfo; queue: Track[]; index: number }>
  flowQueue(queue: Track[], index: number): Promise<void>
  flowAnchor(action: 'pin' | 'replace' | 'remove' | 'refresh', id: string): Promise<FlowInfo>
  flowNovelty(value: number): Promise<FlowInfo>
  flowResetTaste(): Promise<FlowInfo>
  flowSeed(action: 'include' | 'exclude', name: string): Promise<FlowInfo>
  flowPlayed(track: Track, added?: boolean, playId?: string, original?: string): Promise<void>
  flowSeeds(): Promise<{ name: string; weight: number }[]>
  flowTracks(): Promise<Track[]>
  flowDiscoveries(): Promise<{ name: string; coverUrl?: string; at: number }[]>
  /** Идея 10: ручная настройка вкуса — список артистов и правка оценки. */
  flowTasteList(): Promise<TasteArtist[]>
  flowTasteSet(name: string, value: number | 'block' | 'reset'): Promise<TasteArtist[]>
  /** Идея 3: сохранённые станции «Течения». */
  flowStations(): Promise<FlowStation[]>
  flowStationSave(name: string, options: FlowOptions): Promise<FlowStation[]>
  flowStationRemove(id: string): Promise<FlowStation[]>
  /** Спринт 2: положительный сигнал (лайк/плейлист/офлайн/повтор). */
  flowSignal(kind: 'like' | 'playlist' | 'offline' | 'replay', track: Track): Promise<void>
  /** Идея 4: история текущего/прошлого потока для «Реки сессии». */
  flowTimeline(limit?: number): Promise<FlowTimelineItem[]>
  /** Идея 9: данные карты музыки. */
  musicMap(): Promise<MusicMap>
  /** Идея 2: байты обложки через main (обход CORS для палитры). */
  imageProxy(url: string): Promise<Uint8Array>
  artistRadio(ref: { id?: string; name?: string }): Promise<{ title: string; tracks: Track[] }>
  radioMore(ref: { id?: string; name?: string }): Promise<Track[]>
  radioTrack(track: Track): Promise<{ title: string; tracks: Track[] }>
  library(): Promise<LibrarySnapshot>
  like(track: Track, liked: boolean): Promise<LikeResult>
  addHistory(track: Track): Promise<void>
  clearHistory(): Promise<void>
  memorySummary(period: MemoryPeriod): Promise<MemorySummary>
  memorySearch(query: string): Promise<MemorySearchResult>
  memoryTrack(trackId: string): Promise<MemoryTrackInsight | null>
  memoryArtist(name: string): Promise<MemoryArtistInsight | null>
  songUnavailable(id: string): Promise<void>
  songCard(track: Track): Promise<SongCardData>
  songCardFind(track: Track): Promise<SongCardData>
  songCardPreferred(track: Track, preferred: Track | null): Promise<SongCardData>
  songCardShared(track: Track, shared: boolean): Promise<SongCardData>
  songCardAttachLocal(track: Track): Promise<SongCardData>
  defaultOutput(): Promise<DefaultOutputInfo>
  onDefaultOutput(cb: (info: DefaultOutputInfo) => void): () => void
  onMemoryFlush(cb: () => void): () => void
  memoryFlushed(): void
  memoryStart(event: MemoryPlayStart): Promise<void>
  memoryProgress(event: MemoryPlayProgress): Promise<void>
  memoryEnd(event: MemoryPlayEnd): Promise<void>
  importYandexLikes(): Promise<ImportResult>
  importYandexToYoutube(limit?: number): Promise<YoutubeImportResult>
  cancelImportYoutube(): Promise<void>
  onImportProgress(cb: (progress: YoutubeImportProgress) => void): () => void
  versions(track: Track): Promise<TrackVersion[]>
  releases(force?: boolean, statusOnly?: boolean): Promise<ReleaseFeed>
  fallbackList(track: Track): Promise<{ pinned: boolean; items: FallbackCandidate[] }>
  fallbackUnpin(track: Track): Promise<void>
  fallbackPick(track: Track, candidate: FallbackCandidate): Promise<void>
  prewarm(track: Track): Promise<void>
  searchAll(query: string): Promise<SearchAll>
  searchYoutube(query: string, limit?: number): Promise<Track[]>
  soundcloudSearch(query: string, limit?: number, offset?: number): Promise<Track[]>
  searchMore(query: string, offset: number, limit?: number): Promise<Track[]>
  /** Ссылка YouTube / YouTube Music из буфера: трек, плейлист, альбом или артист. */
  resolveLink(url: string): Promise<LinkTarget>
  resolve(trackId: string, fresh?: boolean, meta?: Track, manual?: boolean): Promise<ResolvedStream>
  /**
   * Только dev-сборки. В проде методы есть (контракт preload), но отклоняются
   * понятной ошибкой, не обращаясь к незарегистрированному каналу (MC-22).
   */
  debugFileInfo?(trackId: string): Promise<unknown>
  debugYm?(method: string, path: string, body?: string): Promise<unknown>
  state(): Promise<ProviderState>
  setYandexToken(token: string): Promise<ProviderState>
  clearYandexToken(): Promise<ProviderState>
  refreshYandex(): Promise<ProviderState>
  log(message: string, data?: unknown): void
  logPath(): Promise<string>
  openLog(): Promise<string>
  updateState(): Promise<UpdateState>
  updateCheck(): Promise<UpdateState>
  updateDownload(): Promise<UpdateState>
  updateInstall(): Promise<boolean>
  onUpdateState(cb: (state: UpdateState) => void): () => void
  miniState(): Promise<boolean>
  presenceGet(): Promise<{ enabled: boolean; connected: boolean }>
  presenceSet(next: { enabled?: boolean }): Promise<{
    enabled: boolean
    connected: boolean
  }>
  startupGet(): Promise<boolean>
  startupSet(on: boolean): Promise<boolean>
  onLink(cb: (url: string) => void): () => void
  setMini(on: boolean): Promise<boolean>
  toggleMini(): Promise<boolean>
  reportPlayer(state: PlayerReport): void
  closeAction(action: 'tray' | 'quit' | 'cancel'): void
  onCloseRequest(cb: () => void): () => void
  onCloseDismiss(cb: () => void): () => void
  onMiniChange(cb: (on: boolean) => void): () => void
  onPlayerCommand(cb: (command: PlayerCommand) => void): () => void
  onDurations(cb: (count: number) => void): () => void
  /** dev-ли это сборка; читается до появления `debug*`-методов */
  appEnv(): Promise<{ dev: boolean; version: string }>
}

declare global {
  interface Window {
    undertow: UndertowApi
  }
}
