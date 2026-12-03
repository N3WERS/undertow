import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { proxify, rememberStreamOwner, setStaleStreamHooks } from './audioProxy'
import * as providers from './providers'
import { ytWarmup } from './ytdlp'
import type { BrowsePage, Track } from './providers/types'
import * as queueStore from './queueStore'
import * as versions from './versions'
import * as releases from './releases'
import * as offline from './offline'
import * as downloads from './downloads'
import * as savedAlbums from './savedAlbums'
import * as genres from './genres'
import type { FlowFeedback, FlowOptions } from './flow'
import * as dpi from './dpi'
import * as updater from './updater'
import { log, logPath } from './log'

export function registerIpc(): void {
  ipcMain.handle('update:state', async () => updater.getUpdateState())
  ipcMain.handle('update:check', async () => updater.checkForUpdates())
  ipcMain.handle('update:download', async () => updater.downloadUpdate())
  ipcMain.handle('update:install', async () => {
    updater.installUpdate()
    return true
  })
  ipcMain.handle('dpi:status', async () => dpi.getStatus())
  ipcMain.handle('dpi:set', async (_e, on: boolean) => {
    log('dpi:set', on)
    const status = await dpi.setEnabled(Boolean(on))
    log('dpi:set ->', status.state, status.mode, status.error || '')
    if (on && status.state === 'on') void ytWarmup()
    return status
  })
  ipcMain.on('log', (_e, message: unknown, data?: unknown) => {
    // Строки из рендерера — недоверенный ввод: чистим переводы строк и
    // ограничиваем длину, иначе одна запись может «съесть» весь лог.
    const text = (typeof message === 'string' ? message : String(message ?? '')).slice(0, 2000)
    log('renderer:', text.replace(/[\r\n]+/g, ' ⏎ '), data === undefined ? '' : String(JSON.stringify(data) ?? '').slice(0, 2000))
  })
  ipcMain.handle('log:path', async () => logPath())
  ipcMain.handle('log:open', async () => {
    const file = logPath()
    if (fs.existsSync(file)) shell.showItemInFolder(file)
    else shell.openPath(path.dirname(file))
    return file
  })

  ipcMain.handle('home', async () => providers.home())
  ipcMain.handle('chart:top', async (_e, scope?: string, force?: boolean) =>
    providers.topChart(
      scope === 'world' || scope === 'us' ? scope : 'ru',
      Boolean(force)
    )
  )
  // пересобрать личные подборки, минуя кэш
  ipcMain.handle('home:refresh', async () => providers.home(true))
  ipcMain.handle('search:all', async (_e, query: string) => providers.searchAll(String(query ?? '')))
  ipcMain.handle('search:youtube', async (_e, query: string, limit?: number) =>
    providers.searchYoutube(String(query ?? ''), Number(limit) || 20)
  )
  ipcMain.handle('search:soundcloud', async (_e, query: string, limit?: number, offset?: number) =>
    providers.soundcloudSearch(String(query ?? ''), Number(limit) || 20, Number(offset) || 0)
  )
  ipcMain.handle('search:more', async (_e, query: string, offset: number, limit?: number) =>
    providers.searchMore(String(query ?? ''), Number(offset) || 0, Number(limit) || 20)
  )
  // 4.5: прокси должен уметь сам замечать протухшую ссылку (403/410) и один
  // раз пере-резолвить её. Провайдеры здесь, в main, а audioProxy про них
  // ничего не знает — связываем их хуком, чтобы не плодить циклический импорт.
  setStaleStreamHooks({
    reResolve: async (trackId, meta) => providers.resolveStream(trackId, true, meta)
  })
  ipcMain.handle('resolve', async (_e, id: string, fresh: boolean, meta?: Track) => {
    const t0 = Date.now()
    try {
      const stream = await providers.resolveStream(String(id), Boolean(fresh), meta)
      log('resolve ok', String(id), 'fresh=' + Boolean(fresh), Date.now() - t0 + 'ms', stream.mime, stream.source)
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
      rememberStreamOwner(meta ?? { id: String(id) } as Track, stream)
      return { ...stream, url: proxify(stream.url, stream.mime) }
    } catch (e) {
      log('resolve FAIL', String(id), 'fresh=' + Boolean(fresh), Date.now() - t0 + 'ms', e instanceof Error ? e.message : String(e))
      throw e
    }
  })

  // локальные копии: скачивание идёт в main, чтобы не зависеть от сети рендерера
  ipcMain.handle('offline:list', async () => offline.list())
  ipcMain.handle('offline:save', async (e, track: Track) => {
    const existing = await offline.entryFor(track.id)
    if (existing) return existing
    const stream = await providers.resolveStream(track.id, false, track)
    if (stream.source === 'local') {
      const local = await offline.entryFor(track.id)
      if (local) return local
    }
    const win = BrowserWindow.fromWebContents(e.sender)
    return offline.save(track, stream, (progress) => {
      if (win && !win.isDestroyed()) win.webContents.send('offline:progress', progress)
    })
  })
  // очередь загрузок: прогресс и состояние живут в main и переживают перезапуск
  void downloads.init()
  downloads.onChange((snapshot) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send('downloads:state', snapshot)
    }
  })
  ipcMain.handle('downloads:list', async () => downloads.list())
  ipcMain.handle('downloads:enqueue', async (_e, tracks: Track[]) => downloads.enqueue(Array.isArray(tracks) ? tracks : []))
  ipcMain.handle('downloads:pause', async () => downloads.pause())
  ipcMain.handle('downloads:resume', async () => downloads.resume())
  ipcMain.handle('downloads:retry', async (_e, id: string) => downloads.retry(String(id)))
  ipcMain.handle('downloads:remove', async (_e, id: string) => downloads.remove(String(id)))
  ipcMain.handle('downloads:clear-finished', async () => downloads.clearFinished())

  ipcMain.handle('offline:remove', async (_e, id: string) => offline.remove(String(id)))
  ipcMain.handle('offline:clear', async () => offline.clearAll())
  ipcMain.handle('offline:reveal', async () => {
    await shell.openPath(offline.localRoot())
  })

  ipcMain.handle('albums:list', async () => savedAlbums.list())
  ipcMain.handle('albums:save', async (_e, page: BrowsePage) => savedAlbums.save(page))
  ipcMain.handle('albums:remove', async (_e, id: string) => savedAlbums.remove(String(id)))

  ipcMain.handle('queue:get', async () => queueStore.load())
  ipcMain.handle(
    'queue:save',
    async (_e, state: { tracks: Track[]; index: number; shuffled: boolean }) => {
      queueStore.save(state ?? { tracks: [], index: 0, shuffled: false })
    }
  )
  ipcMain.handle('queue:clear', async () => queueStore.clear())

  ipcMain.handle('flow:start', async (_e, options?: FlowOptions) => providers.flowStart(options))
  ipcMain.handle('flow:feedback', async (_e, action: FlowFeedback, track: Track) =>
    providers.flowFeedback(action, track)
  )
  ipcMain.handle('flow:novelty', async (_e, value: number) => providers.flowNovelty(Number(value)))
  ipcMain.handle('flow:reset-taste', async () => providers.flowResetTaste())
  ipcMain.handle('flow:seed', async (_e, action: 'include' | 'exclude', name: string) =>
    providers.flowSeed(action, String(name ?? ''))
  )
  ipcMain.handle('flow:played', async (_e, track: Track) => providers.flowPlayed(track))
  ipcMain.handle(
    'flow:listen',
    async (_e, action: 'completed' | 'skipped', track: Track, playedSeconds: number) =>
      providers.flowListen(action, track, Number(playedSeconds) || 0)
  )
  ipcMain.handle('flow:last', async () => providers.flowLast())
  ipcMain.handle('flow:resume', async () => providers.flowResume())
  ipcMain.handle('flow:queue', async (_e, queue: Track[], index: number) =>
    providers.flowQueue(queue, Number(index) || 0)
  )
  ipcMain.handle('flow:anchor', async (_e, action: 'pin' | 'replace' | 'remove', id: string) =>
    providers.flowAnchor(action, String(id ?? ''))
  )
  ipcMain.handle('genres:artist', async (_e, name: string, yandexId?: string) =>
    genres.forArtist(String(name ?? ''), yandexId ? String(yandexId) : undefined)
  )

  ipcMain.handle('lyrics:get', async (_e, track: Track) => providers.lyricsOf(track))
  ipcMain.handle('lyrics:has', async (_e, track: Track) => providers.lyricsHas(track))

  ipcMain.handle('playlists:list', async () => providers.playlistList())
  ipcMain.handle('playlists:get', async (_e, id: string) => providers.playlistGet(id))
  ipcMain.handle('playlists:create', async (_e, title: string) => providers.playlistCreate(title))
  ipcMain.handle('playlists:rename', async (_e, id: string, title: string) =>
    providers.playlistRename(id, title)
  )
  ipcMain.handle('playlists:remove', async (_e, id: string) => providers.playlistRemove(id))
  ipcMain.handle('playlists:add', async (_e, id: string, tracks: Track[]) =>
    providers.playlistAdd(id, tracks)
  )
  ipcMain.handle('playlists:remove-track', async (_e, id: string, trackId: string) =>
    providers.playlistRemoveTrack(id, trackId)
  )
  ipcMain.handle('playlists:reorder', async (_e, id: string, from: number, to: number) =>
    providers.playlistReorder(id, from, to)
  )
  ipcMain.handle('playlists:import', async () => providers.importYandexPlaylists())
  ipcMain.handle('playlists:export', async (e) => {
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
  ipcMain.handle('flow:more', async () => providers.flowMore())
  ipcMain.handle('flow:info', async () => providers.flowInfo())
  ipcMain.handle('flow:route', async (_e, trackId: string) => providers.flowRoute(String(trackId ?? '')))
  ipcMain.handle('flow:seeds', async () => providers.flowSeeds())
  ipcMain.handle('flow:tracks', async () => providers.flowTracks())
  ipcMain.handle('flow:discoveries', async () => providers.flowDiscoveries())

  ipcMain.handle('state', async () => providers.getState())
  ipcMain.handle('library:enrich', async () => providers.enrichLibrary())

  ipcMain.handle('rec:hide', async (_e, id: string) => providers.hideSection(String(id)))
  ipcMain.handle('rec:hidden', async () => providers.hiddenSections())
  ipcMain.handle('rec:clear-hidden', async () => providers.clearHiddenSections())

  ipcMain.handle('page:artist', async (_e, ref: { id?: string; name?: string }) => providers.artistPage(ref ?? {}))
  ipcMain.handle('page:playlist', async (_e, id: string) => providers.playlistPage(String(id ?? '')))
  ipcMain.handle(
    'page:album',
    async (_e, ref: { id?: string; title?: string; artist?: string; trackTitle?: string }) =>
      providers.albumPage(ref ?? {})
  )
  ipcMain.handle('radio:artist', async (_e, ref: { id?: string; name?: string }) => providers.artistRadio(ref ?? {}))
  ipcMain.handle('radio:more', async (_e, ref: { id?: string; name?: string }) => providers.radioMore(ref ?? {}))
  ipcMain.handle('radio:track', async (_e, track: Track) => providers.trackSimilar(track))

  // библиотека: лайки и история живут в main-процессе, UI получает готовые списки
  ipcMain.handle('library', async () => providers.getLibrary())
  ipcMain.handle('like', async (_e, track: Track, liked: boolean) => providers.likeTrack(track, Boolean(liked)))
  ipcMain.handle('history:add', async (_e, track: Track) => providers.addHistory(track))
  ipcMain.handle('history:clear', async () => providers.clearHistory())
  ipcMain.handle('likes:import', async () => providers.importYandexLikes())
  ipcMain.handle('likes:import-youtube', async (_e, limit?: number) =>
    providers.importYoutubeFromYandex(Number(limit) || 20)
  )

  // подмена треков на YouTube: варианты, ручной выбор и прогрев по наведению
  ipcMain.handle('fallback:list', async (_e, track: Track) => ({
    // закреплён ли за треком выбранный вариант — от этого зависит «вернуть оригинал»
    pinned: providers.isPinned(track.id),
    items: await providers.fallbackCandidates(track)
  }))
  ipcMain.handle('fallback:pick', async (_e, track: Track, candidate: unknown) =>
    providers.pickFallback(track, candidate as never)
  )
  ipcMain.handle('fallback:unpin', async (_e, track: Track) => providers.restoreOriginal(track))
  ipcMain.handle('releases:list', async (_e, force?: boolean) => releases.list(Boolean(force)))
  ipcMain.handle('versions:list', async (_e, track: Track) => versions.listVersions(track))
  ipcMain.handle('prewarm', async (_e, track: Track) => providers.prewarm(track))
  ipcMain.handle('yandex:set', async (_e, token: string) => providers.saveYandexToken(String(token ?? '')))
  ipcMain.handle('yandex:clear', async () => providers.clearYandexToken())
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
    ipcMain.handle('debug:fileinfo', async (_e, id: string) => providers.debugFileInfo(String(id)))
    ipcMain.handle('debug:ym', async (_e, method: string, path: string, body?: string) => {
      // Путь только относительный: никаких scheme/host/userinfo в нём.
      const clean = String(path ?? '')
      if (!clean.startsWith('/') || clean.startsWith('//') || /[\\\s]/.test(clean)) {
        return { status: 0, body: 'некорректный путь' }
      }
      const { getYandexToken } = await import('./store')
      const token = getYandexToken()
      if (!token) return { status: 0, body: 'нет токена' }
      const url = new URL(`https://api.music.yandex.net${clean}`)
      if (url.hostname !== 'api.music.yandex.net') return { status: 0, body: 'некорректный путь' }
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 10_000)
      try {
        const res = await fetch(url, {
          method: String(method || 'GET'),
          body: body ?? undefined,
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
