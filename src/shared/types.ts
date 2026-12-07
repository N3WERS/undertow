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

export interface ResolvedStream {
  url: string
  mime: string
  bitrateKbps?: number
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

export interface DpiStatus {
  supported: boolean
  available: boolean
  running: boolean
  state: 'off' | 'on' | 'starting' | 'stopping' | 'error' | 'unavailable'
  path: string | null
  bundled: boolean
  mode: 'service' | 'uac'
  error: string | null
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

export interface ReleaseItem {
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
export type FlowMode = 'auto' | 'calm' | 'energetic' | 'discovery' | 'familiar'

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

export interface FlowRoute {
  seed: string
  via?: string
  library?: boolean
  /** трек-якорь, если рекомендация пришла из Up next */
  anchor?: string
  /** 1 — прямо от якоря, 2 — второй шаг по трек-графу */
  hop?: number
  anchorId?: string
  tier?: FlowTier
}

export type FlowAnchorRole = 'like' | 'top' | 'middle' | 'history' | 'unexpected' | 'manual'

export interface FlowAnchor {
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

export interface FlowInfo {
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

export interface UndertowApi {
  home(): Promise<Section[]>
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
  queueGet(): Promise<{ tracks: Track[]; index: number; shuffled: boolean; savedAt: number } | null>
  queueSave(state: { tracks: Track[]; index: number; shuffled: boolean }): Promise<void>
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
  playlistAdd(id: string, tracks: Track[]): Promise<number>
  playlistRemoveTrack(id: string, trackId: string): Promise<Playlist | null>
  playlistReorder(id: string, from: number, to: number): Promise<Playlist | null>
  playlistsImport(): Promise<{ created: number; skipped: number; titles: string[] }>
  playlistsExport(): Promise<string | null>
  flowMore(): Promise<Track[]>
  flowInfo(): Promise<FlowInfo>
  flowRoute(trackId: string): Promise<FlowRoute | null>
  /** id треков, которые выдало текущее «Течение» — для пометок в очереди. */
  flowRouteIds(): Promise<string[]>
  flowFeedback(action: 'more' | 'less' | 'skipArtist', track: Track): Promise<{ tracks: Track[] }>
  flowListen(action: 'completed' | 'skipped' | 'partial', track: Track, playedSeconds: number): Promise<void>
  flowLast(): Promise<LastFlowInfo>
  /** F2-2: локальный отчёт о потоке за последние N дней. */
  flowReport(days?: number): Promise<FlowReport>
  flowResume(): Promise<{ tracks: Track[]; info: FlowInfo; queue: Track[]; index: number }>
  flowQueue(queue: Track[], index: number): Promise<void>
  flowAnchor(action: 'pin' | 'replace' | 'remove', id: string): Promise<FlowInfo>
  flowNovelty(value: number): Promise<FlowInfo>
  flowResetTaste(): Promise<FlowInfo>
  flowSeed(action: 'include' | 'exclude', name: string): Promise<FlowInfo>
  flowPlayed(track: Track): Promise<void>
  flowSeeds(): Promise<{ name: string; weight: number }[]>
  flowTracks(): Promise<Track[]>
  flowDiscoveries(): Promise<{ name: string; coverUrl?: string; at: number }[]>
  /** Идея 10: ручная настройка вкуса — список артистов и правка оценки. */
  flowTasteList(): Promise<TasteArtist[]>
  flowTasteSet(name: string, value: number | 'block' | 'reset'): Promise<TasteArtist[]>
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
  importYandexLikes(): Promise<ImportResult>
  importYandexToYoutube(limit?: number): Promise<YoutubeImportResult>
  versions(track: Track): Promise<TrackVersion[]>
  releases(force?: boolean): Promise<{ items: ReleaseItem[]; updatedAt: number; artists: number }>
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
  resolve(trackId: string, fresh?: boolean, meta?: Track): Promise<ResolvedStream>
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
  dpiStatus(): Promise<DpiStatus>
  dpiSet(on: boolean): Promise<DpiStatus>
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
