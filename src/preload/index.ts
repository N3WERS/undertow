/**
 * Контракт preload ↔ рендерер.
 *
 * `UndertowApi` объявлен в `shared/types.ts` и является единственным источником
 * правды для `window.undertow`. Здесь — исполнение контракта через `contextBridge`
 * и проверка, что preload его не нарушает (`satisfies`).
 *
 * В проде каналы диагностики (`debug:*`) не регистрируются: если рендерер
 * (скомпрометированный XSS-ом) их вызовет, main ответит «нет обработчика».
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { DownloadsSnapshot, OfflineProgress, PlayerCommand, UpdateState, YoutubeImportProgress } from '../shared/types'
import type { FlowListenAction, FlowRevisionAction, UndertowApi } from '../shared/types'

// Раньше здесь был `process.env['ELECTRON_RENDERER_URL']`, но с `sandbox: true`
// в предзагрузке нет полноценного `process`. Режим спрашиваем у main (см. ниже).

/**
 * Очередь ссылок `undertow://` до того, как рендерер подписался на `onLink`.
 *
 * main отправляет `app:link` по `did-finish-load` и сразу при втором запуске,
 * а `App.tsx` подписывается уже в эффекте после монтирования — часть ссылок
 * (холодный старт, перезагрузка после падения рендерера) иначе терялась.
 * preload живёт с самого начала страницы, поэтому копит их здесь.
 */
const earlyLinks: string[] = []
const EARLY_LINK_LIMIT = 16
const linkListeners = new Set<(url: string) => void>()

ipcRenderer.on('app:link', (_e, url: unknown) => {
  if (typeof url !== 'string' || !url) return
  if (linkListeners.size > 0) {
    for (const listener of linkListeners) listener(url)
    return
  }
  // Ссылки не бесконечны: при перезагрузке без подписки не копим мусор.
  if (earlyLinks.length < EARLY_LINK_LIMIT) earlyLinks.push(url)
})

/**
 * Диагностические каналы есть только в dev-сборке (в проде main их не
 * регистрирует). Чтобы в проде не было «каналов-призраков», preload сначала
 * спрашивает у main режим (`app:env`) и в проде бросает понятную ошибку, не
 * трогая `ipcRenderer.invoke` несуществующего обработчика (MC-22).
 */
async function requireDev(): Promise<void> {
  try {
    const env = (await ipcRenderer.invoke('app:env')) as { dev?: boolean } | null
    if (env?.dev) return
  } catch {
    // main недоступен — диагностика точно не работает
  }
  throw new Error('Диагностические каналы доступны только в dev-сборке')
}

const debugMethods = {
  debugFileInfo: async (trackId: string): Promise<unknown> => {
    await requireDev()
    return ipcRenderer.invoke('debug:fileinfo', trackId)
  },
  debugYm: async (method: string, path: string, body?: string): Promise<unknown> => {
    await requireDev()
    return ipcRenderer.invoke('debug:ym', method, path, body)
  }
}

const api = {
  ...debugMethods,
  home: () => ipcRenderer.invoke('home'),
  topChart: (scope: 'ru' | 'us' | 'world' = 'ru', force = false) =>
    ipcRenderer.invoke('chart:top', scope, force),
  albumsList: () => ipcRenderer.invoke('albums:list'),
  albumsSave: (page: unknown) => ipcRenderer.invoke('albums:save', page),
  albumsRemove: (id: string) => ipcRenderer.invoke('albums:remove', id),
  offlineList: () => ipcRenderer.invoke('offline:list'),
  offlineSave: (track: unknown) => ipcRenderer.invoke('offline:save', track),
  offlineRemove: (id: string) => ipcRenderer.invoke('offline:remove', id),
  offlineClear: () => ipcRenderer.invoke('offline:clear'),
  offlineReveal: () => ipcRenderer.invoke('offline:reveal'),
  downloadsList: () => ipcRenderer.invoke('downloads:list'),
  downloadsEnqueue: (tracks: unknown[]) => ipcRenderer.invoke('downloads:enqueue', tracks),
  downloadsPause: () => ipcRenderer.invoke('downloads:pause'),
  downloadsResume: () => ipcRenderer.invoke('downloads:resume'),
  downloadsRetry: (id: string) => ipcRenderer.invoke('downloads:retry', id),
  downloadsRemove: (id: string) => ipcRenderer.invoke('downloads:remove', id),
  downloadsClearFinished: () => ipcRenderer.invoke('downloads:clear-finished'),
  onDownloadsState: (cb: (state: DownloadsSnapshot) => void) => {
    const handler = (_e: unknown, state: DownloadsSnapshot) => cb(state)
    ipcRenderer.on('downloads:state', handler)
    return () => ipcRenderer.removeListener('downloads:state', handler)
  },
  queueGet: () => ipcRenderer.invoke('queue:get'),
  queueSave: (state: unknown) => ipcRenderer.invoke('queue:save', state),
  queueClear: () => ipcRenderer.invoke('queue:clear'),
  flowStart: (options?: unknown) => ipcRenderer.invoke('flow:start', options),
  flowFeedback: (action: string, track: unknown, playedSeconds?: number, reason?: string, playId?:string) =>
    ipcRenderer.invoke('flow:feedback', action, track, playedSeconds, reason, playId),
  flowNovelty: (value: number) => ipcRenderer.invoke('flow:novelty', value),
  flowResetTaste: () => ipcRenderer.invoke('flow:reset-taste'),
  flowSeed: (action: 'include' | 'exclude', name: string) =>
    ipcRenderer.invoke('flow:seed', action, name),
  flowPlayed: (track: unknown, added?: boolean, playId?:string, original?:string) =>
    ipcRenderer.invoke('flow:played', track, added, playId, original),
  flowDiagnostics: (action:string) => ipcRenderer.invoke('flow:diagnostics',action),
  flowRate: (first:number,overall:number) => ipcRenderer.invoke('flow:rating',first,overall),
  onFlowChanged: (callback:(change:import('../shared/types').FlowRevision)=>void) => {
    const handler=(_event:unknown, change:import('../shared/types').FlowRevision)=>callback(change)
    ipcRenderer.on('flow:changed',handler)
    return ()=>ipcRenderer.removeListener('flow:changed',handler)
  },
  flowListen: (action: FlowListenAction, track: unknown, playedSeconds: number, playId?:string) =>
    ipcRenderer.invoke('flow:listen', action, track, playedSeconds, playId),
  flowCancelStart: () => ipcRenderer.invoke('flow:cancel-start'),
  flowLast: () => ipcRenderer.invoke('flow:last'),
  flowReport: (days?: number) => ipcRenderer.invoke('flow:report', days),
  flowPoint: (point: unknown) => ipcRenderer.invoke('flow:point', point),
  flowResume: () => ipcRenderer.invoke('flow:resume'),
  flowQueue: (queue: unknown, index: number) => ipcRenderer.invoke('flow:queue', queue, index),
  flowAnchor: (action: 'pin' | 'replace' | 'remove' | 'refresh', id: string) =>
    ipcRenderer.invoke('flow:anchor', action, id),
  genreForArtist: (name: string, yandexId?: string) =>
    ipcRenderer.invoke('genres:artist', name, yandexId),
  lyrics: (track: unknown) => ipcRenderer.invoke('lyrics:get', track),
  lyricsHas: (track: unknown) => ipcRenderer.invoke('lyrics:has', track),
  playlists: () => ipcRenderer.invoke('playlists:list'),
  playlist: (id: string) => ipcRenderer.invoke('playlists:get', id),
  playlistCreate: (title: string) => ipcRenderer.invoke('playlists:create', title),
  playlistRename: (id: string, title: string) => ipcRenderer.invoke('playlists:rename', id, title),
  playlistRemove: (id: string) => ipcRenderer.invoke('playlists:remove', id),
  playlistAdd: (id: string, tracks: unknown[], choice?: boolean) => ipcRenderer.invoke('playlists:add', id, tracks, choice),
  playlistRemoveTrack: (id: string, trackId: string) =>
    ipcRenderer.invoke('playlists:remove-track', id, trackId),
  playlistReorder: (id: string, from: number, to: number) =>
    ipcRenderer.invoke('playlists:reorder', id, from, to),
  playlistsImport: () => ipcRenderer.invoke('playlists:import'),
  playlistsExport: () => ipcRenderer.invoke('playlists:export'),
  flowSound: (id:string,sound:unknown) => ipcRenderer.invoke('flow:sound',id,sound),
  flowTune: (value: unknown, reset: boolean, mode?: string) => ipcRenderer.invoke('flow:tune', value, reset, mode),
  flowRecover: (ids:string[]) => ipcRenderer.invoke('flow:recover',ids),
  flowCanStart: (track: unknown, actual: unknown) => ipcRenderer.invoke('flow:can-start', track, actual),
  flowOrder: (ids:string[]) => ipcRenderer.invoke('flow:order',ids),
  flowRevise: (currentId: string, action: FlowRevisionAction, targetId?: string) =>
    ipcRenderer.invoke('flow:revise', currentId, action, targetId),
  flowMore: () => ipcRenderer.invoke('flow:more'),
  flowInfo: () => ipcRenderer.invoke('flow:info'),
  flowRoute: (trackId: string) => ipcRenderer.invoke('flow:route', trackId),
  flowRouteIds: () => ipcRenderer.invoke('flow:routes'),
  flowSeeds: () => ipcRenderer.invoke('flow:seeds'),
  flowTracks: () => ipcRenderer.invoke('flow:tracks'),
  flowDiscoveries: () => ipcRenderer.invoke('flow:discoveries'),
  flowTasteList: () => ipcRenderer.invoke('flow:taste-list'),
  flowTasteSet: (name: string, value: number | 'block' | 'reset') =>
    ipcRenderer.invoke('flow:taste-set', name, value),
  flowStations: () => ipcRenderer.invoke('flow:stations'),
  flowStationSave: (name: string, options: unknown) =>
    ipcRenderer.invoke('flow:station-save', name, options),
  flowStationRemove: (id: string) => ipcRenderer.invoke('flow:station-remove', id),
  flowSignal: (kind: string, track: unknown) => ipcRenderer.invoke('flow:signal', kind, track),
  flowTimeline: (limit?: number) => ipcRenderer.invoke('flow:timeline', limit),
  musicMap: () => ipcRenderer.invoke('map:data'),
  imageProxy: (url: string) => ipcRenderer.invoke('image:proxy', url),
  homePreview: () => ipcRenderer.invoke('home:preview'),
  refreshHome: () => ipcRenderer.invoke('home:refresh'),
  enrichLibrary: () => ipcRenderer.invoke('library:enrich'),
  hideSection: (id: string) => ipcRenderer.invoke('rec:hide', id),
  hiddenSections: () => ipcRenderer.invoke('rec:hidden'),
  clearHiddenSections: () => ipcRenderer.invoke('rec:clear-hidden'),
  artistPage: (ref: { id?: string; name?: string }) => ipcRenderer.invoke('page:artist', ref),
  playlistPage: (id: string) => ipcRenderer.invoke('page:playlist', id),
  albumPage: (ref: { id?: string; title?: string; artist?: string; trackTitle?: string }) =>
    ipcRenderer.invoke('page:album', ref),
  artistRadio: (ref: { id?: string; name?: string }) => ipcRenderer.invoke('radio:artist', ref),
  radioMore: (ref: { id?: string; name?: string }) => ipcRenderer.invoke('radio:more', ref),
  radioTrack: (track: unknown) => ipcRenderer.invoke('radio:track', track),
  searchAll: (query: string) => ipcRenderer.invoke('search:all', query),
  searchYoutube: (query: string, limit = 20) =>
    ipcRenderer.invoke('search:youtube', query, limit),
  soundcloudSearch: (query: string, limit = 20, offset = 0) =>
    ipcRenderer.invoke('search:soundcloud', query, limit, offset),
  searchMore: (query: string, offset: number, limit = 20) =>
    ipcRenderer.invoke('search:more', query, offset, limit),
  resolveLink: (url: string) => ipcRenderer.invoke('link:resolve', url),
  resolve: (trackId: string, fresh = false, meta?: unknown, manual = false) => ipcRenderer.invoke('resolve', trackId, fresh, meta, manual),
  library: () => ipcRenderer.invoke('library'),
  like: (track: unknown, liked: boolean) => ipcRenderer.invoke('like', track, liked),
  addHistory: (track: unknown) => ipcRenderer.invoke('history:add', track),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  memorySummary: (period: unknown) => ipcRenderer.invoke('memory:summary', period),
  memorySearch: (query: string) => ipcRenderer.invoke('memory:search', query),
  memoryTrack: (trackId: string) => ipcRenderer.invoke('memory:track', trackId),
  memoryArtist: (name: string) => ipcRenderer.invoke('memory:artist', name),
  defaultOutput: () => ipcRenderer.invoke('audio:default-output'),
  songUnavailable: (id: string) => ipcRenderer.invoke('song:unavailable', id),
  songCard: (track: unknown) => ipcRenderer.invoke('song:card', track),
  songCardFind: (track: unknown) => ipcRenderer.invoke('song:find', track),
  songCardPreferred: (track: unknown, preferred: unknown) => ipcRenderer.invoke('song:preferred', track, preferred),
  songCardShared: (track: unknown, shared: boolean) => ipcRenderer.invoke('song:shared', track, shared),
  songCardAttachLocal: (track: unknown) => ipcRenderer.invoke('song:attach-local', track),
  onDefaultOutput: (cb: (info: { id: string; name: string }) => void) => {
    const handler = (_e: unknown, info: { id: string; name: string }) => cb(info)
    ipcRenderer.on('audio:default-output', handler)
    return () => ipcRenderer.removeListener('audio:default-output', handler)
  },
  memoryStart: (event: unknown) => ipcRenderer.invoke('memory:start', event),
  memoryProgress: (event: unknown) => ipcRenderer.invoke('memory:progress', event),
  memoryEnd: (event: unknown) => ipcRenderer.invoke('memory:end', event),
  importYandexLikes: () => ipcRenderer.invoke('likes:import'),
  importYandexToYoutube: (limit?: number) => ipcRenderer.invoke('likes:import-youtube', limit),
  cancelImportYoutube: () => ipcRenderer.invoke('likes:import-youtube-cancel'),
  /** живой прогресс импорта Яндекса в YouTube */
  onImportProgress: (cb: (progress: YoutubeImportProgress) => void) => {
    const handler = (_e: unknown, progress: YoutubeImportProgress) => cb(progress)
    ipcRenderer.on('import:progress', handler)
    return () => ipcRenderer.removeListener('import:progress', handler)
  },
  fallbackList: (track: unknown) => ipcRenderer.invoke('fallback:list', track),
  fallbackPick: (track: unknown, candidate: unknown) => ipcRenderer.invoke('fallback:pick', track, candidate),
  fallbackUnpin: (track: unknown) => ipcRenderer.invoke('fallback:unpin', track),
  versions: (track: unknown) => ipcRenderer.invoke('versions:list', track),
  releases: (force?: boolean, statusOnly?: boolean) => ipcRenderer.invoke('releases:list', force, statusOnly),
  prewarm: (track: unknown) => ipcRenderer.invoke('prewarm', track),
  state: () => ipcRenderer.invoke('state'),
  setYandexToken: (token: string) => ipcRenderer.invoke('yandex:set', token),
  clearYandexToken: () => ipcRenderer.invoke('yandex:clear'),
  refreshYandex: () => ipcRenderer.invoke('yandex:refresh'),
  log: (message: string, data?: unknown) => ipcRenderer.send('log', message, data),
  logPath: () => ipcRenderer.invoke('log:path'),
  openLog: () => ipcRenderer.invoke('log:open'),
  updateState: () => ipcRenderer.invoke('update:state'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateDownload: () => ipcRenderer.invoke('update:download'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  onMemoryFlush: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('memory:flush', handler)
    return () => ipcRenderer.removeListener('memory:flush', handler)
  },
  memoryFlushed: () => ipcRenderer.send('memory:flushed'),
  onUpdateState: (cb: (state: UpdateState) => void) => {
    const handler = (_e: unknown, state: UpdateState) => cb(state)
    ipcRenderer.on('update:state', handler)
    return () => ipcRenderer.removeListener('update:state', handler)
  },
  miniState: () => ipcRenderer.invoke('window:mini-state'),
  presenceGet: () => ipcRenderer.invoke('presence:get'),
  presenceSet: (next: { enabled?: boolean }) => ipcRenderer.invoke('presence:set', next),
  startupGet: () => ipcRenderer.invoke('app:startup-get'),
  startupSet: (on: boolean) => ipcRenderer.invoke('app:startup-set', on),
  setMini: (on: boolean) => ipcRenderer.invoke('window:mini', on),
  toggleMini: () => ipcRenderer.invoke('window:mini-toggle'),
  reportPlayer: (state: unknown) => ipcRenderer.send('player:state', state),
  closeAction: (action: 'tray' | 'quit' | 'cancel') =>
    ipcRenderer.send('window:close-action', action),
  onCloseRequest: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('window:close-request', handler)
    return () => ipcRenderer.removeListener('window:close-request', handler)
  },
  onCloseDismiss: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('window:close-dismiss', handler)
    return () => ipcRenderer.removeListener('window:close-dismiss', handler)
  },
  onMiniChange: (cb: (on: boolean) => void) => {
    const handler = (_e: unknown, on: boolean) => cb(on)
    ipcRenderer.on('window:mini-changed', handler)
    return () => ipcRenderer.removeListener('window:mini-changed', handler)
  },
  onLink: (cb: (url: string) => void) => {
    linkListeners.add(cb)
    // Догоняем ссылки, пришедшие до подписки, в том же порядке.
    for (const url of earlyLinks.splice(0)) cb(url)
    return () => {
      linkListeners.delete(cb)
    }
  },
  onPlayerCommand: (cb: (command: PlayerCommand) => void) => {
    const handler = (_e: unknown, command: PlayerCommand) => cb(command)
    ipcRenderer.on('player:command', handler)
    return () => ipcRenderer.removeListener('player:command', handler)
  },
  /** прогресс скачивания локальной копии */
  onOfflineProgress: (cb: (progress: OfflineProgress) => void) => {
    const handler = (_e: unknown, progress: OfflineProgress) => cb(progress)
    ipcRenderer.on('offline:progress', handler)
    return () => ipcRenderer.removeListener('offline:progress', handler)
  },
  /** main дозаполнил длительности старых треков — пора перечитать списки */
  onDurations: (cb: (count: number) => void) => {
    const handler = (_e: unknown, count: number) => cb(count)
    ipcRenderer.on('library:durations', handler)
    return () => ipcRenderer.removeListener('library:durations', handler)
  },
  /**
   * Ревизия сборки (dev/prod). В sandboxed preload нет полноценного `process`,
   * поэтому режим спрашиваем у main.
   */
  appEnv: async () => ipcRenderer.invoke('app:env') as Promise<{ dev: boolean; version: string }>
}

/**
 * Компилируемая проверка контракта: если preload перестанет отдавать метод,
 * который объявлен в `UndertowApi` (или наоборот), это ошибка `tsc`, а не
 * рантайм-падение в рендерере.
 */
api satisfies UndertowApi

contextBridge.exposeInMainWorld('undertow', api)

export type PreloadApi = typeof api
