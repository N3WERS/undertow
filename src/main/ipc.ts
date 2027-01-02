import { markFailed } from './songCard'
import { queueWindow } from '../shared/queueWindow'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { proxify, rememberStreamOwner, setStaleStreamHooks } from './audioProxy'
import * as providers from './providers'
import type { Track } from './providers/types'
import * as queueStore from './queueStore'
import * as versions from './versions'
import * as releases from './releases'
import * as offline from './offline'
import * as downloads from './downloads'
import * as savedAlbums from './savedAlbums'
import * as links from './links'
import * as genres from './genres'
import * as imageProxy from './imageProxy'
import { validSound } from './flow/learning'
import { isCorrection, playerSettings } from '../shared/flowSettings'
import { rememberSound, tune, order, recover, revise, rate, diagnosticsAction, onFlowChanged, canStart } from './flow'
import type { FlowFeedback, FlowOptions } from './flow'
import type { FlowSkipReason } from '../shared/types'
import * as updater from './updater'
import { getYandexToken } from './store'
import { log, logPath } from './log'
import {
  asBoolean,
  asBrowsePage,
  asId,
  asInt,
  asNumber,
  asScope,
  asString,
  asTrack,
  asTracks,
  assertSender,
  safeLogData
} from './validators'

/**
 * Каналы, которые пишут файлы или запускают привилегированные действия,
 * принимают запросы только из окна приложения (MC-03/MC-12): origin окна
 * проверяется в validators.assertSender.
 */
function requireSender(event: unknown): void {
  if (!assertSender(event)) {
    log('ipc: запрос отклонён — посторонний отправитель')
    throw new Error('Запрос отклонён: IPC доступен только окну приложения')
  }
}

/** Понятная ошибка для невалидных аргументов (рендерер покажет её в UI). */
function invalid(message: string): never {
  throw new Error(message)
}

function memoryPeriod(raw: unknown): import('../shared/types').MemoryPeriod {
  const v = raw as Record<string, unknown> | null
  if (!v || typeof v !== 'object') invalid('memory: некорректный период')
  const date = (x: unknown) => asString(x, 10)?.trim() ?? ''
  if (v.kind === 'day') {
    const d = date(v.date)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) invalid('memory: некорректная дата')
    return { kind: 'day', date: d }
  }
  if (v.kind === 'month') {
    const m = date(v.month)
    if (!/^\d{4}-\d{2}$/.test(m)) invalid('memory: некорректный месяц')
    return { kind: 'month', month: m }
  }
  if (v.kind === 'range') {
    const from = date(v.from)
    const to = date(v.to)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to))
      invalid('memory: некорректный диапазон')
    return { kind: 'range', from, to }
  }
  invalid('memory: некорректный период')
}

function memoryTrack(raw: unknown): Track | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const title = asString((raw as Partial<Track>).title, 300)?.trim()
  if (title) return asTrack(raw)
  // Валидатор библиотеки требует название. Сохраняем отсутствие метаданных
  // отдельно, чтобы не перезаписывать реальное название подстановкой.
  const track = asTrack({ ...raw, title: 'Без названия' })
  return track && { ...track, title: '' }
}

export function registerIpc(): void {
  onFlowChanged(change=>{
    for(const win of BrowserWindow.getAllWindows())
      if(!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('flow:changed',change)
  })
  ipcMain.handle('flow:diagnostics',(event,action:unknown)=>{
    requireSender(event)
    if(action!=='on'&&action!=='off'&&action!=='clear'&&action!=='export') invalid('flow:diagnostics')
    return diagnosticsAction(action)
  })
  ipcMain.handle('flow:rating',(event,first:unknown,overall:unknown)=>{
    requireSender(event)
    const a=asInt(first,1,5), b=asInt(overall,1,5)
    if(!a||!b) invalid('flow:rating')
    return rate(a,b)
  })
  ipcMain.handle('update:state', async () => updater.getUpdateState())
  ipcMain.handle('update:check', async (e) => {
    requireSender(e)
    return updater.checkForUpdates()
  })
  ipcMain.handle('update:download', async (e) => {
    requireSender(e)
    return updater.downloadUpdate()
  })
  ipcMain.handle('update:install', async (e) => {
    requireSender(e)
    // MC-12: установка обновления — привилегированное и необратимое действие,
    // подтверждаем явно в main, а не доверяем клику в рендерере.
    const answer = await dialog.showMessageBox({
      type: 'question',
      title: 'Обновление Undertow',
      message: 'Установить скачанное обновление сейчас?',
      detail: 'Приложение закроется, запустится установщик и перезапустит Undertow.',
      buttons: ['Установить', 'Отмена'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    if (answer.response !== 0) return false
    // реальный результат, а не безусловный true
    return updater.installUpdate()
  })
  ipcMain.on('log', (e, message: unknown, data?: unknown) => {
    if (!assertSender(e)) return
    // Строки из рендерера — недоверенный ввод: чистим переводы строк и
    // ограничиваем длину, иначе одна запись может «съесть» весь лог.
    const raw = asString(message, 2000) ?? String(message ?? '')
    const text = raw.slice(0, 2000).replace(/[\r\n]+/g, ' ⏎ ')
    // MC-04: JSON.stringify в try/catch и с ограничением глубины/размера —
    // циклический объект раньше ронял IPC-listener и показывал фатальный диалог.
    log('renderer:', text, safeLogData(data))
  })
  ipcMain.handle('log:path', async () => logPath())
  ipcMain.handle('log:open', async (e) => {
    requireSender(e)
    const file = logPath()
    if (fs.existsSync(file)) shell.showItemInFolder(file)
    else shell.openPath(path.dirname(file))
    return file
  })

  ipcMain.handle('home:preview', () => providers.homePreview())
  ipcMain.handle('home', async () => providers.home())
  ipcMain.handle('chart:top', async (_e, scope?: unknown, force?: unknown) =>
    providers.topChart(asScope(scope) ?? 'ru', asBoolean(force))
  )
  // пересобрать личные подборки, минуя кэш
  ipcMain.handle('home:refresh', async () => providers.home(true))
  ipcMain.handle('search:all', async (_e, query: unknown) =>
    providers.searchAll(asString(query, 200) ?? '')
  )
  // Вставленная ссылка YouTube / YouTube Music: трек, плейлист, альбом или артист.
  ipcMain.handle('link:resolve', async (e, url: unknown) => {
    requireSender(e)
    const text = asString(url, 2048)
    if (!text) invalid('Пустая ссылка')
    return links.resolveLink(text)
  })
  ipcMain.handle('search:youtube', async (_e, query: unknown, limit?: unknown) =>
    providers.searchYoutube(asString(query, 200) ?? '', asInt(limit, 1, 100) ?? 20)
  )
  ipcMain.handle('search:soundcloud', async (_e, query: unknown, limit?: unknown, offset?: unknown) =>
    providers.soundcloudSearch(
      asString(query, 200) ?? '',
      asInt(limit, 1, 100) ?? 20,
      asInt(offset, 0, 1_000_000) ?? 0
    )
  )
  ipcMain.handle('search:more', async (_e, query: unknown, offset: unknown, limit?: unknown) =>
    providers.searchMore(
      asString(query, 200) ?? '',
      asInt(offset, 0, 1_000_000) ?? 0,
      asInt(limit, 1, 100) ?? 20
    )
  )
  // 4.5: прокси должен уметь сам замечать протухшую ссылку (403/410) и один
  // раз пере-резолвить её. Провайдеры здесь, в main, а audioProxy про них
  // ничего не знает — связываем их хуком, чтобы не плодить циклический импорт.
  setStaleStreamHooks({
    reResolve: async (trackId, meta, exact) => providers.resolveStream(trackId, true, meta, 1, undefined, exact)
  })
  ipcMain.handle('resolve', async (_e, id: unknown, fresh: unknown, meta?: unknown, manual?: unknown) => {
    const trackId = asId(id)
    if (!trackId) invalid('resolve: некорректный id трека')
    const freshFlag = asBoolean(fresh)
    const metaTrack = asTrack(meta)
    const t0 = Date.now()
    try {
      const stream = await providers.resolvePlayback(trackId, freshFlag, metaTrack?.id === trackId ? metaTrack : undefined, manual === true)
      log('resolve ok', trackId, 'fresh=' + freshFlag, Date.now() - t0 + 'ms', stream.mime, stream.source)
      // локальная копия уже отдаётся прокси (endpoint /f) — второй раз не оборачиваем
      if (stream.source === 'local' || stream.url.startsWith('http://127.0.0.1:')) return stream
      // 4.8: HLS-плейлист НЕЛЬЗЯ отдавать через /a. hls.js резолвит сегменты
      // относительно URL плейлиста, а прокси плейлисты не переписывает — в
      // итоге сегменты запрашивались бы у 127.0.0.1 и не находились (спасал
      // только флаг `stream.hls` и детектор по URL, который по прокси-адресу
      // не срабатывает). CSP media-src/connect-src уже разрешают https:, так
      // что m3u8 отдаём напрямую, как есть.
      const isHls =
        Boolean(stream.hls) ||
        /\.m3u8(\?|$)/i.test(stream.url) ||
        /mpegurl/i.test(stream.mime ?? '')
      if (isHls) return { ...stream, hls: true }
      // через локальный прокси: он добавляет CORS, без которого Web Audio молчит
      // Метаданных может не быть (ютуб-трек резолвится по id) — тогда
      // пере-резолв пойдёт по одному id, провайдеру этого достаточно.
      rememberStreamOwner(stream.actualTrack ?? metaTrack ?? ({ id: trackId } as Track), stream)
      return { ...stream, url: proxify(stream.url, stream.mime) }
    } catch (e) {
      log('resolve FAIL', trackId, 'fresh=' + freshFlag, Date.now() - t0 + 'ms', e instanceof Error ? e.message : String(e))
      throw e
    }
  })

  // локальные копии: скачивание идёт в main, чтобы не зависеть от сети рендерера
  ipcMain.handle('offline:list', async () => offline.list())
  ipcMain.handle('offline:save', async (e, track: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('offline:save: некорректный трек')
    if (clean.id.startsWith('local:')) invalid('Этот файл уже на устройстве')
    const existing = await offline.entryFor(clean.id)
    if (existing) return existing
    const stream = await providers.resolveStream(clean.id, false, clean)
    if (stream.source === 'local') {
      const local = await offline.entryFor(clean.id)
      if (local) return local
    }
    const win = BrowserWindow.fromWebContents(e.sender)
    // offline.save сам single-flight'ит одинаковые id (MC-10), поэтому
    // повторный клик не создаёт второй поток записи.
    const saved = await offline.save(clean, stream, (progress) => {
      if (win && !win.isDestroyed()) win.webContents.send('offline:progress', progress)
    })
    providers.flowSignal('offline', clean)
    return saved
  })
  // очередь загрузок: прогресс и состояние живут в main и переживают перезапуск
  void downloads.init()
  downloads.onChange((snapshot) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send('downloads:state', snapshot)
    }
  })
  ipcMain.handle('downloads:list', async () => downloads.list())
  ipcMain.handle('downloads:enqueue', async (e, tracks: unknown) => {
    requireSender(e)
    // лимит на длину массива: один вызов не должен раздувать очередь
    return downloads.enqueue(asTracks(tracks, 200))
  })
  ipcMain.handle('downloads:pause', async (e) => {
    requireSender(e)
    return downloads.pause()
  })
  ipcMain.handle('downloads:resume', async (e) => {
    requireSender(e)
    return downloads.resume()
  })
  ipcMain.handle('downloads:retry', async (e, id: unknown) => {
    requireSender(e)
    const trackId = asId(id)
    if (!trackId) return downloads.list()
    return downloads.retry(trackId)
  })
  ipcMain.handle('downloads:remove', async (e, id: unknown) => {
    requireSender(e)
    const trackId = asId(id)
    if (!trackId) return downloads.list()
    return downloads.remove(trackId)
  })
  ipcMain.handle('downloads:clear-finished', async (e) => {
    requireSender(e)
    return downloads.clearFinished()
  })

  ipcMain.handle('offline:remove', async (e, id: unknown) => {
    requireSender(e)
    const trackId = asId(id)
    if (!trackId) return false
    return offline.remove(trackId)
  })
  ipcMain.handle('offline:clear', async (e) => {
    requireSender(e)
    return offline.clearAll()
  })
  ipcMain.handle('offline:reveal', async (e) => {
    requireSender(e)
    await shell.openPath(offline.localRoot())
  })

  ipcMain.handle('albums:list', async () => savedAlbums.list())
  ipcMain.handle('albums:save', async (e, page: unknown) => {
    requireSender(e)
    const clean = asBrowsePage(page)
    if (!clean) invalid('Не удалось прочитать данные альбома')
    return savedAlbums.save(clean)
  })
  ipcMain.handle('albums:remove', async (e, id: unknown) => {
    requireSender(e)
    const albumId = asId(id)
    if (!albumId) return savedAlbums.list()
    return savedAlbums.remove(albumId)
  })

  ipcMain.handle('queue:get', async () => queueStore.load())
  ipcMain.handle('queue:save', async (_e, state: unknown) => {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return
    const raw = state as { tracks?: unknown; index?: unknown; shuffled?: unknown; flow?: unknown }
    const snapshot = queueWindow(Array.isArray(raw.tracks) ? raw.tracks : [], asInt(raw.index, 0, 1_000_000) ?? 0)
    queueStore.save({ ...snapshot, flow: raw.flow === true, tracks: asTracks(snapshot.tracks), shuffled: asBoolean(raw.shuffled) })
  })
  ipcMain.handle('queue:clear', async () => queueStore.clear())

  ipcMain.handle('flow:start', async (_e, options?: unknown) =>
    providers.flowStart(asFlowOptions(options))
  )
  ipcMain.handle(
    'flow:feedback',
    async (_e, action: unknown, track: unknown, playedSeconds: unknown, reason: unknown, playId:unknown) => {
      const clean = asTrack(track)
      const kind: FlowFeedback | null =
        action === 'more' || action === 'less' || action === 'skipArtist' || action === 'undo'
          ? action
          : null
      if (!clean || !kind) invalid('flow:feedback: некорректные аргументы')
      const seconds = Math.max(0, asNumber(playedSeconds, 0, 24 * 3600) ?? 0)
      const cleanReason: FlowSkipReason | undefined =
        isCorrection(reason) || reason === 'genre' || reason === 'other'
          ? reason
          : undefined
      return providers.flowFeedback(kind, clean, seconds, cleanReason, asString(playId,120)??undefined)
    }
  )
  ipcMain.handle('flow:novelty', async (_e, value: unknown) => {
    // шкала новизны — 0…100 (см. flow.applyNovelty)
    const novelty = asNumber(value, 0, 100)
    if (novelty === null) return providers.flowInfo()
    return providers.flowNovelty(novelty)
  })
  ipcMain.handle('flow:reset-taste', async () => providers.flowResetTaste())
  ipcMain.handle('flow:seed', async (_e, action: unknown, name: unknown) => {
    const kind = action === 'include' || action === 'exclude' ? action : null
    if (!kind) return providers.flowInfo()
    return providers.flowSeed(kind, asString(name, 200)?.trim() ?? '')
  })
  ipcMain.handle('flow:played', async (_e, track: unknown, added: unknown, playId: unknown, original:unknown) => {
    const clean = asTrack(track)
    if (!clean) return
    return providers.flowPlayed(clean, added === true, asString(playId,120)??undefined, asId(original)??undefined)
  })
  ipcMain.handle('flow:listen', async (_e, action: unknown, track: unknown, playedSeconds: unknown, playId:unknown) => {
    const kind =
      action === 'completed' || action === 'skipped' || action === 'partial' || action === 'redirected' || action==='failed' || action==='interrupted' ? action : null
    const clean = asTrack(track)
    if (!kind || !clean) invalid('flow:listen: некорректные аргументы')
    return providers.flowListen(kind, clean, Math.max(0, asNumber(playedSeconds, 0, 24 * 3600) ?? 0),asString(playId,120)??undefined)
  })
  ipcMain.handle('flow:cancel-start', (event) => {
    requireSender(event)
    providers.cancelFlowStart()
  })
  ipcMain.handle('flow:last', async () => providers.flowLast())
  ipcMain.handle('flow:report', async (_e, days: unknown) =>
    providers.flowReport(asInt(days, 1, 90) ?? 7)
  )
  ipcMain.handle('flow:point', (event, point: import('../shared/types').FlowPoint) => {
    requireSender(event)
    if (!point || typeof point.id !== 'string' || typeof point.sessionId !== 'string' ||
        !Number.isFinite(point.position) || !Number.isFinite(point.listened) ||
        point.position < 0 || point.listened < 0 || !Array.isArray(point.added)) return
    providers.flowPoint({ id: point.id, position: point.position, listened: point.listened,
      sessionId: point.sessionId.slice(0,120), added: point.added.filter(id => typeof id === 'string').slice(0,500) })
  })
  ipcMain.handle('flow:resume', async () => providers.flowResume())
  ipcMain.handle('flow:queue', async (_e, queue: unknown, index: unknown) => {
    const snapshot = queueWindow(Array.isArray(queue) ? queue : [], asInt(index, 0, 1_000_000) ?? 0)
    providers.flowQueue(asTracks(snapshot.tracks), snapshot.index)
  })
  ipcMain.handle('flow:anchor', async (_e, action: unknown, id: unknown) => {
    const kind = action === 'pin' || action === 'replace' || action === 'remove' || action==='refresh' ? action : null
    const trackId = asId(id)
    if (!kind || !trackId) invalid('flow:anchor: некорректные аргументы')
    return providers.flowAnchor(kind, trackId)
  })
  ipcMain.handle('flow:stations', async () => providers.flowStations())
  ipcMain.handle('flow:signal', async (_e, kind: unknown, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) return
    const allowed = kind === 'like' || kind === 'playlist' || kind === 'offline' || kind === 'replay'
    if (!allowed) return
    providers.flowSignal(kind, clean)
  })
  ipcMain.handle('flow:station-save', async (_e, name: unknown, options: unknown) =>
    providers.flowStationSave(asString(name, 80)?.trim() ?? '', asFlowOptions(options) ?? {})
  )
  ipcMain.handle('flow:station-remove', async (_e, id: unknown) =>
    providers.flowStationRemove(asString(id, 80)?.trim() ?? '')
  )
  ipcMain.handle('genres:artist', async (_e, name: unknown, yandexId?: unknown) =>
    genres.forArtist(asString(name, 200)?.trim() ?? '', asId(yandexId) ?? undefined)
  )

  ipcMain.handle('lyrics:get', async (_e, track: unknown) => {
    const clean = asTrack(track)
    return clean ? providers.lyricsOf(clean) : null
  })
  ipcMain.handle('lyrics:has', async (_e, track: unknown) => {
    const clean = asTrack(track)
    return clean ? providers.lyricsHas(clean) : false
  })

  ipcMain.handle('playlists:list', async (e) => {
    requireSender(e)
    return providers.playlistList()
  })
  ipcMain.handle('playlists:get', async (e, id: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    return playlistId ? providers.playlistGet(playlistId) : null
  })
  ipcMain.handle('playlists:create', async (e, title: unknown) => {
    requireSender(e)
    const clean = asString(title, 200)?.trim() ?? ''
    if (!clean) invalid('playlists:create: пустое название')
    return providers.playlistCreate(clean)
  })
  ipcMain.handle('playlists:rename', async (e, id: unknown, title: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    const clean = asString(title, 200)?.trim() ?? ''
    if (!playlistId || !clean) invalid('playlists:rename: некорректные аргументы')
    return providers.playlistRename(playlistId, clean)
  })
  ipcMain.handle('playlists:remove', async (e, id: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    return playlistId ? providers.playlistRemove(playlistId) : false
  })
  ipcMain.handle('playlists:add', async (e, id: unknown, tracks: unknown, choice: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    if (!playlistId) invalid('playlists:add: некорректный id плейлиста')
    if (!Array.isArray(tracks) || tracks.length > 3000) invalid('Плейлист может содержать до 3000 треков')
    return providers.playlistAdd(playlistId, asTracks(tracks, 3000), choice === true && tracks.length === 1)
  })
  ipcMain.handle('playlists:remove-track', async (e, id: unknown, trackId: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    const cleanTrackId = asId(trackId)
    if (!playlistId || !cleanTrackId) invalid('playlists:remove-track: некорректные аргументы')
    return providers.playlistRemoveTrack(playlistId, cleanTrackId)
  })
  ipcMain.handle('playlists:reorder', async (e, id: unknown, from: unknown, to: unknown) => {
    requireSender(e)
    const playlistId = asId(id)
    const fromIndex = asInt(from, 0, 1_000_000)
    const toIndex = asInt(to, 0, 1_000_000)
    if (!playlistId || fromIndex === null || toIndex === null) {
      invalid('playlists:reorder: некорректные индексы')
    }
    return providers.playlistReorder(playlistId, fromIndex, toIndex)
  })
  ipcMain.handle('playlists:import', async (e) => {
    requireSender(e)
    return providers.importYandexPlaylists()
  })
  ipcMain.handle('playlists:export', async (e) => {
    requireSender(e)
    const win = BrowserWindow.fromWebContents(e.sender)
    const stamp = new Date().toISOString().slice(0, 10)
    const res = await dialog.showSaveDialog(win ?? undefined!, {
      title: 'Экспорт плейлистов',
      defaultPath: path.join(app.getPath('documents'), `undertow-playlists-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return null
    fs.writeFileSync(res.filePath, providers.playlistExport(), 'utf8')
    return res.filePath
  })
  ipcMain.handle('flow:sound', (event,id:unknown,sound:unknown)=>{
    requireSender(event)
    const key = asId(id)
    if (key && validSound(sound)) rememberSound(key,sound)
  })
  ipcMain.handle('flow:tune', (event,value:unknown,reset:unknown,mode:unknown)=>{
    requireSender(event)
    tune(playerSettings(value),reset===true,mode)
  })
  ipcMain.handle('flow:can-start', (event, track:unknown, actual:unknown) => {
    requireSender(event)
    const queued = asTrack(track)
    const resolved = asTrack(actual)
    return !!queued && !!resolved && canStart(queued, resolved)
  })
  ipcMain.handle('flow:recover', (event,ids:unknown)=>{
    requireSender(event)
    if (!Array.isArray(ids) || ids.length>20 || !ids.every(id=>asId(id))) return {ids:[]}
    return recover(ids)
  })
  ipcMain.handle('flow:order', (event,ids:unknown)=>{
    requireSender(event)
    if (!Array.isArray(ids) || ids.length>20 || !ids.every(id=>asId(id))) return []
    return order(ids)
  })
  ipcMain.handle('flow:revise', (event, current: unknown, action: unknown, target: unknown) => {
    requireSender(event)
    const id = asId(current)
    const selected = asId(target)
    if (!id || (action !== 'turn' && action !== 'focus' && action !== 'adapt' && action !== 'tune' && action !== 'vibe' && action !== 'arrival')) return null
    if (action === 'focus' && !selected) return null
    return revise(id, action, selected ?? undefined)
  })
  ipcMain.handle('flow:more', async () => providers.flowMore())
  ipcMain.handle('flow:info', async () => providers.flowInfo())
  ipcMain.handle('flow:route', async (_e, trackId: unknown) => {
    const id = asId(trackId)
    return id ? providers.flowRoute(id) : null
  })
  ipcMain.handle('flow:routes', async () => providers.flowRouteIds())
  ipcMain.handle('flow:seeds', async () => providers.flowSeeds())
  ipcMain.handle('flow:tracks', async () => providers.flowTracks())
  ipcMain.handle('flow:discoveries', async () => providers.flowDiscoveries())
  // Идея 4: история сыгранного для «Реки сессии».
  // Идея 4: история сыгранного для «Реки сессии».
  ipcMain.handle('flow:timeline', async (_e, limit: unknown) =>
    providers.flowTimeline(asInt(limit, 1, 200) ?? 60)
  )
  // Идея 10: «Вкусы» — список артистов и ручная правка оценки.
  ipcMain.handle('flow:taste-list', async () => providers.flowTasteList())
  ipcMain.handle('flow:taste-set', async (_e, name: unknown, value: unknown) => {
    const clean = asString(name, 200)?.trim()
    if (!clean) invalid('flow:taste-set: некорректное имя')
    if (value === 'block' || value === 'reset') return providers.flowTasteSet(clean, value)
    const score = asNumber(value, -2, 2)
    if (score === null) invalid('flow:taste-set: некорректная оценка')
    return providers.flowTasteSet(clean, Math.round(score))
  })
  // Идея 9: данные карты музыки (узлы-артисты и связи).
  ipcMain.handle('map:data', async () => providers.musicMap())
  // Идея 2: байты обложки для палитры (обход CORS в canvas).
  ipcMain.handle('image:proxy', async (_e, url: unknown) => {
    const clean = asString(url, 2048)?.trim()
    if (!clean) invalid('image:proxy: некорректный адрес')
    // renderer ждёт именно байты: mime ему не нужен, декодер определит формат сам
    const image = await imageProxy.fetchImage(clean)
    return image.data
  })

  ipcMain.handle('state', async () => providers.getState())
  ipcMain.handle('library:enrich', async () => providers.enrichLibrary())

  ipcMain.handle('rec:hide', async (_e, id: unknown) => {
    const sectionId = asId(id)
    return sectionId ? providers.hideSection(sectionId) : providers.hiddenSections()
  })
  ipcMain.handle('rec:hidden', async () => providers.hiddenSections())
  ipcMain.handle('rec:clear-hidden', async () => providers.clearHiddenSections())

  ipcMain.handle('page:artist', async (_e, ref: unknown) => providers.artistPage(asRef(ref)))
  ipcMain.handle('page:playlist', async (_e, id: unknown) => {
    const playlistId = asId(id)
    return playlistId ? providers.playlistPage(playlistId) : invalid('page:playlist: некорректный id')
  })
  ipcMain.handle('page:album', async (_e, ref: unknown) => providers.albumPage(asRef(ref)))
  ipcMain.handle('radio:artist', async (_e, ref: unknown) => providers.artistRadio(asRef(ref)))
  ipcMain.handle('radio:more', async (_e, ref: unknown) => providers.radioMore(asRef(ref)))
  ipcMain.handle('radio:track', async (_e, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) invalid('radio:track: некорректный трек')
    return providers.trackSimilar(clean)
  })

  // библиотека: лайки и история живут в main-процессе, UI получает готовые списки
  ipcMain.handle('library', async () => providers.getLibrary())
  ipcMain.handle('like', async (_e, track: unknown, liked: unknown) => {
    const clean = asTrack(track)
    if (!clean) return { liked: false, syncError: 'некорректный трек' }
    return providers.likeTrack(clean, asBoolean(liked))
  })
  ipcMain.handle('history:add', async (_e, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) return
    return providers.addHistory(clean)
  })
  ipcMain.handle('history:clear', async (e) => {
    requireSender(e)
    providers.clearHistory()
  })
  ipcMain.handle('memory:summary', async (e, period: unknown) => {
    requireSender(e)
    return providers.memorySummary(memoryPeriod(period))
  })
  ipcMain.handle('memory:search', async (e, query: unknown) => {
    requireSender(e)
    return providers.memorySearch(asString(query, 120)?.trim() ?? '')
  })
  ipcMain.handle('memory:track', async (e, id: unknown) => {
    requireSender(e)
    const trackId = asId(id)
    if (!trackId) invalid('memory: некорректный id трека')
    return providers.memoryTrack(trackId)
  })

  ipcMain.handle('song:unavailable', (e, id: unknown) => {
    requireSender(e)
    const clean = asId(id)
    if (!clean) invalid('song:unavailable: некорректный трек')
    markFailed(clean)
  })
  ipcMain.handle('song:card', async (e, track: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('song:card: некорректный трек')
    return providers.songCard(clean)
  })
  ipcMain.handle('song:find', async (e, track: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('song:find: некорректный трек')
    return providers.songCardFind(clean)
  })
  ipcMain.handle('song:preferred', async (e, track: unknown, preferred: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('song:preferred: некорректный трек')
    if (preferred === null) return providers.songCardPreferred(clean, null)
    const chosen = asTrack(preferred)
    if (!chosen) invalid('song:preferred: некорректный вариант')
    return providers.songCardPreferred(clean, chosen)
  })
  ipcMain.handle('song:shared', async (e, track: unknown, shared: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('song:shared: некорректный трек')
    if (typeof shared !== 'boolean') invalid('song:shared: некорректный режим')
    return providers.songCardShared(clean, shared)
  })
  ipcMain.handle('song:attach-local', async (e, track: unknown) => {
    requireSender(e)
    const clean = asTrack(track)
    if (!clean) invalid('song:attach-local: некорректный трек')
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = {
      title: 'Выбрать локальный аудиофайл для песни',
      properties: ['openFile' as const],
      filters: [{ name: 'Аудио', extensions: ['mp3', 'm4a', 'flac', 'wav', 'ogg', 'opus', 'aac'] }]
    }
    const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (picked.canceled || !picked.filePaths[0]) return providers.songCard(clean)
    return providers.songCardAttachLocal(clean, picked.filePaths[0])
  })
  ipcMain.handle('memory:artist', async (e, name: unknown) => {
    requireSender(e)
    const clean = asString(name, 300)?.trim()
    if (!clean) invalid('memory: некорректное имя исполнителя')
    return providers.memoryArtist(clean)
  })

  ipcMain.handle('memory:start', async (e, raw: unknown) => {
    requireSender(e)
    const v = raw as Record<string, unknown> | null
    const sessionId = asId(v?.sessionId, 120)
    const track = memoryTrack(v?.track)
    if (!sessionId || !track) invalid('memory: некорректный старт прослушивания')
    const startedAt = asNumber(v?.startedAt, 0, Date.now() + 86_400_000)
    providers.memoryStart({ resume: v?.resume === true, sessionId, track, startedAt: startedAt ?? undefined })
  })
  ipcMain.handle('memory:progress', async (e, raw: unknown) => {
    requireSender(e)
    const v = raw as Record<string, unknown> | null
    const sessionId = asId(v?.sessionId, 120)
    const listenedSeconds = asNumber(v?.listenedSeconds, 0, 86_400)
    if (!sessionId || listenedSeconds === null) invalid('memory: некорректный прогресс')
    const durationSec = asNumber(v?.durationSec, 0, 86_400)
    providers.memoryProgress({ sessionId, listenedSeconds, durationSec })
  })
  ipcMain.handle('memory:end', async (e, raw: unknown) => {
    requireSender(e)
    const v = raw as Record<string, unknown> | null
    const sessionId = asId(v?.sessionId, 120)
    const listenedSeconds = asNumber(v?.listenedSeconds, 0, 86_400)
    if (!sessionId || listenedSeconds === null) invalid('memory: некорректное завершение')
    const endedAt = asNumber(v?.endedAt, 0, Date.now() + 86_400_000)
    const durationSec = asNumber(v?.durationSec, 0, 86_400)
    providers.memoryEnd({
      sessionId,
      listenedSeconds,
      endedAt: endedAt ?? undefined,
      durationSec,
      completed: v?.completed === true
    })
  })
  ipcMain.handle('likes:import', async (e) => {
    const sender = e.sender
    return providers.importYandexLikes((progress) => {
      if (!sender.isDestroyed()) sender.send('import:progress', progress)
    })
  })
  ipcMain.handle('likes:import-youtube', async (e, limit?: unknown) => {
    const sender = e.sender
    const send = (progress: unknown): void => {
      if (!sender.isDestroyed()) sender.send('import:progress', progress)
    }
    return providers.importYoutubeFromYandex(asInt(limit, 0, 100000) ?? 0, send)
  })
  ipcMain.handle('likes:import-youtube-cancel', () => {
    providers.cancelYoutubeImport()
  })

  // подмена треков на YouTube: варианты, ручной выбор и прогрев по наведению
  ipcMain.handle('fallback:list', async (_e, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) return { pinned: false, items: [] }
    return {
      // закреплён ли за треком выбранный вариант — от этого зависит «вернуть оригинал»
      pinned: providers.isPinned(clean.id),
      items: await providers.fallbackCandidates(clean)
    }
  })
  ipcMain.handle('fallback:pick', async (_e, track: unknown, candidate: unknown) => {
    const clean = asTrack(track)
    if (!clean) invalid('fallback:pick: некорректный трек')
    return providers.pickFallback(clean, candidate as never)
  })
  ipcMain.handle('fallback:unpin', async (_e, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) invalid('fallback:unpin: некорректный трек')
    return providers.restoreOriginal(clean)
  })
  ipcMain.handle('releases:list', async (_e, force?: unknown, status?: unknown) => releases.list(asBoolean(force), asBoolean(status)))
  ipcMain.handle('versions:list', async (_e, track: unknown) => {
    const clean = asTrack(track)
    return clean ? versions.listVersions(clean) : []
  })
  ipcMain.handle('prewarm', async (_e, track: unknown) => {
    const clean = asTrack(track)
    if (!clean) return
    return providers.prewarm(clean)
  })
  ipcMain.handle('yandex:set', async (e, token: unknown) => {
    requireSender(e)
    const clean = asString(token, 4096) ?? ''
    if (!clean) invalid('yandex:set: пустой токен')
    return providers.saveYandexToken(clean)
  })
  ipcMain.handle('yandex:clear', async (e) => {
    requireSender(e)
    return providers.clearYandexToken()
  })
  ipcMain.handle('yandex:refresh', async () => {
    await providers.refreshYandex()
    return providers.getState()
  })

  // Диагностика только в dev: в собранном приложении каналы не регистрируются
  // вовсе, иначе XSS в рендерере получает прямой доступ к OAuth-токену Яндекса
  // (`debug:ym` раньше принимал произвольный `path` и уводил токен на чужой хост
  // через `new URL('https://api.music.yandex.net' + '@evil/…')`).
  const devEnabled = Boolean(process.env['ELECTRON_RENDERER_URL']) && !app.isPackaged
  if (devEnabled) {
    ipcMain.handle('debug:fileinfo', async (_e, id: unknown) => {
      const trackId = asId(id)
      return trackId ? providers.debugFileInfo(trackId) : null
    })
    ipcMain.handle('debug:ym', async (_e, method: unknown, path: unknown, body?: unknown) => {
      // Путь только относительный: никаких scheme/host/userinfo в нём.
      const clean = asString(path, 4000) ?? ''
      if (!clean.startsWith('/') || clean.startsWith('//') || /[\\\s]/.test(clean)) {
        return { status: 0, body: 'некорректный путь' }
      }
      const token = getYandexToken()
      if (!token) return { status: 0, body: 'нет токена' }
      const url = new URL(`https://api.music.yandex.net${clean}`)
      if (url.hostname !== 'api.music.yandex.net') return { status: 0, body: 'некорректный путь' }
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 10_000)
      try {
        const res = await fetch(url, {
          method: (asString(method, 10) ?? 'GET').toUpperCase(),
          body: asString(body, 100_000) ?? undefined,
          signal: ctrl.signal,
          headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            Authorization: `OAuth ${token}`,
            'X-Yandex-Music-Client': 'YandexMusicDesktopAppWindows/5.13.2',
            Accept: 'application/json'
          }
        })
        const text = await res.text()
        let json: unknown = null
        try {
          json = JSON.parse(text)
        } catch {
          // не JSON — вернём текст
        }
        return { status: res.status, len: text.length, json, body: text.slice(0, 400) }
      } finally {
        clearTimeout(timer)
      }
    })
  }
}

/** Ссылка на страницу артиста/альбома: только строковые id и имя. */
function asRef(value: unknown): { id?: string; name?: string; title?: string; artist?: string; trackTitle?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const ref: { id?: string; name?: string; title?: string; artist?: string; trackTitle?: string } = {}
  const id = asId(raw.id)
  if (id) ref.id = id
  const name = asString(raw.name, 300)?.trim()
  if (name) ref.name = name
  const title = asString(raw.title, 300)?.trim()
  if (title) ref.title = title
  const artist = asString(raw.artist, 300)?.trim()
  if (artist) ref.artist = artist
  const trackTitle = asString(raw.trackTitle, 300)?.trim()
  if (trackTitle) ref.trackTitle = trackTitle
  return ref
}

/** Опции «Течения»: только известные поля и разумные пределы. */
function asFlowOptions(value: unknown): FlowOptions | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const options: FlowOptions = {}
  if (raw.tuning) options.tuning = playerSettings(raw.tuning)
  // Новизна «Течения» живёт в шкале 0…100 (см. flow.weightsFor/applyNovelty),
  // поэтому верхняя граница именно 100, а не 1.
  const novelty = asNumber(raw.novelty, 0, 100)
  if (novelty !== null) options.novelty = novelty
  const strings = (input: unknown): string[] =>
    Array.isArray(input) ? input.map((item) => asString(item, 200)).filter((item): item is string => Boolean(item)).slice(0, 50) : []
  const includeSeeds = strings(raw.includeSeeds)
  if (includeSeeds.length) options.includeSeeds = includeSeeds
  const excludeSeeds = strings(raw.excludeSeeds)
  if (excludeSeeds.length) options.excludeSeeds = excludeSeeds
  const startArtists = strings(raw.startArtists)
  if (startArtists.length) options.startArtists = startArtists
  const startTracks = asTracks(raw.startTracks, 50)
  if (startTracks.length) options.startTracks = startTracks
  const sourceTitle = asString(raw.sourceTitle, 300)?.trim()
  if (sourceTitle) options.sourceTitle = sourceTitle
  // F2-1: контекст из своей музыки.
  const startPlaylistId = asString(raw.startPlaylistId, 120)?.trim()
  if (startPlaylistId) options.startPlaylistId = startPlaylistId
  const startAlbumId = asString(raw.startAlbumId, 200)?.trim()
  if (startAlbumId) options.startAlbumId = startAlbumId
  const startGenre = asString(raw.startGenre, 120)?.trim()
  if (startGenre) options.startGenre = startGenre
  // F2-4: режим потока.
  if (
    raw.mode === 'moment' ||
    raw.mode === 'auto' ||
    raw.mode === 'calm' ||
    raw.mode === 'energetic' ||
    raw.mode === 'discovery' ||
    raw.mode === 'familiar'
  ) {
    options.mode = raw.mode
  }
  return options
}
