import { flowPreview } from './preview'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  Tray
} from 'electron'
import type { NativeImage, Rectangle } from 'electron'
import { join } from 'node:path'
import { startAudioProxy, setLocalRoot } from './audioProxy'
import { registerIpc } from './ipc'
import { initUpdater } from './updater'
import * as presence from './presence'
import * as smtc from './smtc'
import { warmFastClient } from './fastStream'
import * as offline from './offline'
import * as providers from './providers'
import { flushLog, log, logPath } from './log'
import { flushJsonWrites } from './jsonStore'
import * as library from './library'
import * as queueStore from './queueStore'
import * as downloads from './downloads'
import { killAllYtdlp } from './ytdlp'
import { flushFlowStores } from './flow'
import { assertSender, isAppUrl } from './validators'

const BG = '#030e19'
const MINI_BG = '#0e1c27'
const MINI_W = 460
const MINI_H = 300

/** Тот же идентификатор, что `build.appId`: Windows связывает ярлык и уведомления по нему. */
const APP_ID = flowPreview ? 'ai.n3wers.undertow.flow4preview' : 'ai.n3wers.undertow'

/**
 * Схемы, которые разрешено открывать во внешнем браузере.
 * Без списка `file:`/`ms-msdt:`/`search-ms:` из подсунутой ссылки уходят напрямую
 * в `shell.openExternal` — это готовый вектор запуска локального обработчика.
 */
const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])


type PlayerCommand = 'toggle' | 'next' | 'prev'

interface PlayerReport {
  playing: boolean
  title: string | null
  artist: string | null
  album: string | null
  source: 'yandex' | 'youtube' | 'local' | 'soundcloud' | null
  position?: number | null
  durationSec?: number | null
  coverUrl?: string | null
}

let win: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let isMini = false
let normalBounds: Rectangle | null = null
let wasMaximized = false
let player: PlayerReport = { playing: false, title: null, artist: null, album: null, source: null }
let closePrompt = false
/** таймер, который сам снимает «висит диалог закрытия», если рендерер молчит */
let closePromptTimer: ReturnType<typeof setTimeout> | null = null
let quitFlushed = false
let pendingLink: string | null = protocolFrom(process.argv)
const startHidden = process.argv.includes('--hidden')

function protocolFrom(argv: string[]): string | null {
  return argv.find((arg) => /^undertow:\/\//i.test(arg)) ?? null
}

function thumbarDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'thumbar')
    : join(import.meta.dirname, '../../resources/thumbar')
}

/**
 * Кэш иконок панели задач: `nativeImage.createFromPath` читает PNG с диска,
 * а раньше вызывался на каждый `player:state` (десятки раз в секунду во время
 * воспроизведения).
 */
const thumbarIconCache = new Map<string, NativeImage>()

function thumbarIcon(name: string): NativeImage {
  const cached = thumbarIconCache.get(name)
  if (cached) return cached
  const image = nativeImage.createFromPath(join(thumbarDir(), `${name}.png`))
  const icon = image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 })
  thumbarIconCache.set(name, icon)
  return icon
}

/** Кнопки плеера на панели задач Windows. */
function refreshThumbar(): void {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return
  try {
    win.setThumbarButtons([
      { tooltip: 'Предыдущий трек', icon: thumbarIcon('prev'), click: () => sendCommand('prev') },
      {
        tooltip: player.playing ? 'Пауза' : 'Играть',
        icon: thumbarIcon(player.playing ? 'pause' : 'play'),
        click: () => sendCommand('toggle')
      },
      { tooltip: 'Следующий трек', icon: thumbarIcon('next'), click: () => sendCommand('next') }
    ])
  } catch {
    /* панель задач недоступна — не ломаем запуск */
  }
}

function openProtocol(raw: string): void {
  if (!win || win.isDestroyed()) {
    pendingLink = raw
    return
  }
  showWindow()
  // MC-16: окно уже есть, но страница ещё грузится (холодный старт, перезагрузка
  // после падения рендерера). Слать сейчас бессмысленно: подписки в preload/App
  // ещё не готовы или их вот-вот снесёт перезагрузка — ссылка терялась.
  // Держим её до did-finish-load, там pendingLink уже разбирается.
  if (win.webContents.isLoading()) {
    pendingLink = raw
    return
  }
  win.webContents.send('app:link', raw)
}

function setupProtocol(): void {
  // В dev не трогаем системный реестр: ссылки проверяются через argv.
  if (app.isPackaged) app.setAsDefaultProtocolClient('undertow')
}

function setupJumpList(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return
  try {
    app.setJumpList([
      {
        type: 'tasks',
        items: [
          {
            type: 'task',
            title: 'Течение',
            description: 'Запустить бесконечный поток',
            program: process.execPath,
            args: 'undertow://flow',
            iconPath: join(process.resourcesPath, 'icon.ico'),
            iconIndex: 0
          },
          {
            type: 'task',
            title: 'Поиск',
            description: 'Найти музыку',
            program: process.execPath,
            args: 'undertow://search',
            iconPath: join(process.resourcesPath, 'icon.ico'),
            iconIndex: 0
          },
          {
            type: 'task',
            title: 'Мини-плеер',
            description: 'Открыть компактный вид',
            program: process.execPath,
            args: 'undertow://mini',
            iconPath: join(process.resourcesPath, 'icon.ico'),
            iconIndex: 0
          }
        ]
      }
    ])
  } catch {
    /* jump list не критичен */
  }
}

function setupMediaKeys(): void {
  const bind = (accelerator: string, command: PlayerCommand) => {
    try {
      globalShortcut.register(accelerator, () => sendCommand(command))
    } catch {
      /* клавиша занята другим приложением */
    }
  }
  bind('MediaPlayPause', 'toggle')
  bind('MediaNextTrack', 'next')
  bind('MediaPreviousTrack', 'prev')
}

/**
 * Иконка приложения для окна/трея.
 *
 * scripts/generate-brand-icons.mjs готовит DIB-кадры 16…256 для Windows.
 * Для nativeImage сначала используем PNG, затем ICO как запасной вариант.
 */
function appIconImage(): Electron.NativeImage {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'icon.png'), join(process.resourcesPath, 'icon.ico')]
    : [join(import.meta.dirname, '../../build/window-256.png'), join(import.meta.dirname, '../../build/icon.ico')]
  for (const path of candidates) {
    try {
      const image = nativeImage.createFromPath(path)
      if (!image.isEmpty()) return image
    } catch {
      /* следующий кандидат */
    }
  }
  return nativeImage.createEmpty()
}

/** 16×16 для трея: Windows сам масштабирует, но лучше дать готовый размер. */
function trayIconImage(): Electron.NativeImage {
  const trayMark = nativeImage.createFromPath(app.isPackaged
    ? join(process.resourcesPath, 'tray.png')
    : join(import.meta.dirname, '../../build/tray-16.png'))
  if (!trayMark.isEmpty()) return trayMark
  const image = appIconImage()
  if (image.isEmpty()) return nativeImage.createEmpty()
  return image.resize({ width: 16, height: 16 })
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function sendCommand(command: PlayerCommand): void {
  if (win && !win.isDestroyed()) win.webContents.send('player:command', command)
}

function windowShown(): boolean {
  return Boolean(win && win.isVisible() && !win.isMinimized())
}

function showWindow(): void {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  refreshTray()
}

function hideWindow(): void {
  if (!win || win.isDestroyed()) return
  if (closePrompt) dismissClosePrompt()
  win.hide()
  refreshTray()
}

/**
 * Снимает «ожидание ответа» у диалога закрытия.
 *
 * Без таймаута неудачный клик по крестику оставлял `closePrompt = true`
 * навсегда: окно переставало реагировать на закрытие до перезапуска
 * (в том числе если рендерер уже умер и ответить не может).
 */
function dismissClosePrompt(): void {
  closePrompt = false
  if (closePromptTimer) {
    clearTimeout(closePromptTimer)
    closePromptTimer = null
  }
  if (win && !win.isDestroyed()) win.webContents.send('window:close-dismiss')
}

/**
 * Ключ значимого состояния трея. Позиция трека в него не входит: рендерер
 * шлёт `player:state` на каждый тик, а пересобирать нативное меню и thumbar
 * на это незачем (MC-23).
 */
let trayStateKey = ''

function refreshTray(force = false): void {
  if (!tray) return
  const key = [
    player.title ?? '',
    player.artist ?? '',
    player.playing ? '1' : '0',
    player.source ?? '',
    isMini ? '1' : '0',
    windowShown() ? '1' : '0'
  ].join('|')
  if (!force && key === trayStateKey) return
  trayStateKey = key
  const title = player.title
    ? clip(`${player.title}${player.artist ? ` — ${player.artist}` : ''}`, 62)
    : 'Undertow'
  tray.setToolTip(title)
  refreshThumbar()

  const menu = Menu.buildFromTemplate([
    {
      label: player.title ? title : 'Ничего не играет',
      enabled: false
    },
    { type: 'separator' },
    {
      label: player.playing ? 'Пауза' : 'Играть',
      enabled: Boolean(player.title),
      click: () => sendCommand('toggle')
    },
    {
      label: 'Следующий трек',
      enabled: Boolean(player.title),
      click: () => sendCommand('next')
    },
    {
      label: 'Предыдущий трек',
      enabled: Boolean(player.title),
      click: () => sendCommand('prev')
    },
    { type: 'separator' },
    {
      label: isMini ? 'Полный вид' : 'Мини-плеер',
      click: () => {
        setMini(!isMini)
        showWindow()
      }
    },
    { label: windowShown() ? 'Скрыть' : 'Показать', click: () => (windowShown() ? hideWindow() : showWindow()) },
    { type: 'separator' },
    {
      label: 'Выход',
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
}

function createTray(): void {
  if (tray) return
  try {
    const image = trayIconImage()
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
    tray.on('click', () => (windowShown() ? hideWindow() : showWindow()))
    refreshTray()
  } catch {
    tray = null
  }
}

function setMini(on: boolean): boolean {
  if (!win || win.isDestroyed() || on === isMini) return isMini

  if (on) {
    normalBounds = win.getNormalBounds()
    wasMaximized = win.isMaximized()
    if (wasMaximized) win.unmaximize()
    win.setMinimumSize(360, 200)
    win.setSize(MINI_W, MINI_H)
    const area = screen.getDisplayMatching(normalBounds).workArea
    win.setPosition(area.x + area.width - MINI_W - 18, area.y + area.height - MINI_H - 18)
    win.setResizable(false)
    win.setMaximizable(false)
    win.setAlwaysOnTop(true, 'floating')
    win.setTitleBarOverlay({ color: MINI_BG, symbolColor: '#8b9cb0', height: 46 })
  } else {
    win.setTitleBarOverlay({ color: '#00000000', symbolColor: '#a5bdce', height: 46 })
    win.setAlwaysOnTop(false)
    win.setResizable(true)
    win.setMaximizable(true)
    win.setMinimumSize(1000, 660)
    if (normalBounds) win.setBounds(normalBounds)
    else win.setSize(1320, 860)
    if (wasMaximized) win.maximize()
    normalBounds = null
    wasMaximized = false
  }

  isMini = on
  win.webContents.send('window:mini-changed', isMini)
  refreshTray()
  return isMini
}

function snapMiniToEdges(): void {
  if (!win || win.isDestroyed() || !isMini) return
  const bounds = win.getBounds()
  const area = screen.getDisplayMatching(bounds).workArea
  const threshold = 18
  let x = bounds.x
  let y = bounds.y
  if (Math.abs(x - area.x) < threshold) x = area.x
  else if (Math.abs(x + bounds.width - (area.x + area.width)) < threshold) x = area.x + area.width - bounds.width
  if (Math.abs(y - area.y) < threshold) y = area.y
  else if (Math.abs(y + bounds.height - (area.y + area.height)) < threshold) y = area.y + area.height - bounds.height
  if (x !== bounds.x || y !== bounds.y) win.setPosition(Math.round(x), Math.round(y))
}

function loginSettings(): { path?: string; args: string[] } {
  if (app.isPackaged) return { args: ['--hidden'] }
  return { path: process.execPath, args: [app.getAppPath(), '--hidden'] }
}

let lastDefaultOutput = { id: '', name: '' }
let defaultOutputTimer: ReturnType<typeof setInterval> | null = null
async function refreshDefaultOutput(): Promise<void> {
  if (process.platform !== 'win32') return
  const next = await smtc.defaultRenderEndpoint()
  if (!next) return
  if (next.id === lastDefaultOutput.id && next.name === lastDefaultOutput.name) return
  lastDefaultOutput = next
  if (win && !win.isDestroyed()) win.webContents.send('audio:default-output', next)
}
function startDefaultOutputPolling(): void {
  if (defaultOutputTimer) return
  void refreshDefaultOutput()
  defaultOutputTimer = setInterval(() => void refreshDefaultOutput(), 1500)
}
function registerWindowIpc(): void {
  ipcMain.handle('app:env', () => ({ dev: !app.isPackaged, version: app.getVersion() }))
  ipcMain.handle('audio:default-output', () => lastDefaultOutput)
  ipcMain.handle('window:mini-state', () => isMini)
  ipcMain.handle('presence:get', () => presence.getConfig())
  ipcMain.handle('presence:set', async (e, next: unknown) => {
    // пишет discord.json — только своё окно
    if (!assertSender(e)) throw new Error('Запрос отклонён')
    const enabled = (next as { enabled?: unknown } | null)?.enabled
    return presence.setConfig(enabled === undefined ? {} : { enabled: Boolean(enabled) })
  })
  ipcMain.handle('app:startup-get', () => {
    if (flowPreview) return false
    const settings = loginSettings()
    return app.getLoginItemSettings(settings).openAtLogin
  })
  ipcMain.handle('app:startup-set', (e, on: unknown) => {
    // привилегированное действие (запись в реестр автозапуска)
    if (!assertSender(e)) throw new Error('Запрос отклонён')
    if (flowPreview) return false
    const settings = { ...loginSettings(), openAtLogin: Boolean(on) }
    app.setLoginItemSettings(settings)
    return app.getLoginItemSettings(settings).openAtLogin
  })
  ipcMain.handle('window:mini', (_e, on: unknown) => setMini(Boolean(on)))
  ipcMain.handle('window:mini-toggle', () => setMini(!isMini))
  ipcMain.on('window:close-action', (_e, action: unknown) => {
    if (action === 'quit') {
      isQuitting = true
      app.quit()
      return
    }
    dismissClosePrompt()
    if (action === 'tray') hideWindow()
  })
  ipcMain.on('player:state', (_e, report: Partial<PlayerReport> | null) => {
    player = {
      playing: Boolean(report?.playing),
      title: typeof report?.title === 'string' ? report.title : null,
      artist: typeof report?.artist === 'string' ? report.artist : null,
      album: typeof report?.album === 'string' ? report.album : null,
      source:
        report?.source === 'yandex' ||
        report?.source === 'youtube' ||
        report?.source === 'local' ||
        report?.source === 'soundcloud'
          ? report.source
          : null
    }
    refreshTray()
    presence.update({
      playing: player.playing,
      title: player.title,
      artist: player.artist,
      position: typeof report?.position === 'number' ? report.position : null
    })
    smtc.update({
      playing: player.playing,
      title: player.title,
      artist: player.artist,
      album: player.album,
      position: typeof report?.position === 'number' ? report.position : null,
      duration: typeof report?.durationSec === 'number' ? report.durationSec : null,
      coverUrl: typeof report?.coverUrl === 'string' ? report.coverUrl : null
    })
  })
}

/**
 * В dev кладём окно на второй монитор (если он есть), чтобы проверки и
 * скриншоты не закрывали пользователю основную работу. В собранном
 * приложении окно открывается там, где его оставили / на основном экране.
 */
function placeOnSecondDisplay(window: BrowserWindow): void {
  if (app.isPackaged) return
  try {
    const primary = screen.getPrimaryDisplay()
    const target = screen.getAllDisplays().find((d) => d.id !== primary.id)
    if (!target) return
    const area = target.workArea
    const bounds = window.getBounds()
    const width = Math.min(bounds.width, area.width)
    const height = Math.min(bounds.height, area.height)
    window.setBounds({
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + Math.round((area.height - height) / 2),
      width,
      height
    })
  } catch {
    /* один монитор или экран ещё не готов — окно откроется по умолчанию */
  }
}

/**
 * Запрещает приложению уходить на чужой origin.
 *
 * Ссылки из поиска/описаний приходят от чужих сервисов. Без этих guard-ов
 * клик по внешней ссылке уводил бы главное окно на произвольный сайт, где
 * уже нет нашего CSP и где можно попытаться дотянуться до preload.
 *
 * MC-05: `isAppUrl` живёт в validators и пускает только точный
 * `renderer/index.html` (в dev — только origin dev-сервера), а не любой
 * `file://`.
 */
function openExternalSafe(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (!EXTERNAL_PROTOCOLS.has(url.protocol)) {
    log('blocked external protocol', url.protocol)
    return false
  }
  void shell.openExternal(url.href)
  return true
}

function guardWindow(target: BrowserWindow): void {
  const wc = target.webContents

  // Клик по ссылке с target=_blank: только в браузер, только http(s)/mailto.
  wc.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url)
    return { action: 'deny' }
  })

  // Навигация внутри окна: приложение живёт только на своём origin.
  wc.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openExternalSafe(url)
  })
  wc.on('will-redirect', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openExternalSafe(url)
  })

  // Вложенные webview не нужны: ни один экран их не создаёт.
  wc.on('will-attach-webview', (event) => event.preventDefault())

  // MC-17: рендерер умер (OOM, падение GPU-процесса). Безусловный `reload()`
  // на детерминированном падении давал бесконечный цикл перезагрузок. Считаем
  // падения за окно времени и после третьего показываем диалог/безопасный
  // режим вместо нового reload.
  const crashTimes: number[] = []
  let crashDialogOpen = false
  wc.on('render-process-gone', (_event, details) => {
    log('renderer gone', details.reason, details.exitCode)
    if (!win || win.isDestroyed()) return
    if (details.reason === 'clean-exit') return
    const now = Date.now()
    while (crashTimes.length && now - crashTimes[0] > 30_000) crashTimes.shift()
    crashTimes.push(now)
    if (crashTimes.length >= 3) {
      log('renderer: 3 падения за 30 с — безопасный режим без бесконечного reload')
      if (crashDialogOpen) return
      crashDialogOpen = true
      void dialog
        .showMessageBox({
          type: 'error',
          title: 'Undertow',
          message: 'Окно приложения несколько раз подряд завершилось с ошибкой.',
          detail:
            'Перезагрузить окно? Если проблема повторяется, закройте приложение и пришлите лог: ' +
            logPath(),
          buttons: ['Перезагрузить окно', 'Закрыть приложение'],
          defaultId: 0,
          cancelId: 1,
          noLink: true
        })
        .then((answer) => {
          crashDialogOpen = false
          if (answer.response === 0) {
            crashTimes.length = 0
            if (win && !win.isDestroyed()) win.webContents.reload()
            return
          }
          isQuitting = true
          app.quit()
        })
        .catch(() => {
          crashDialogOpen = false
        })
      return
    }
    win.webContents.reload()
  })
}

/**
 * CSP — вторая линия защиты после контракта preload.
 *
 * Приложение грузит только свои скрипты и медиа с 127.0.0.1; картинки —
 * с CDN провайдеров. `connect-src` сужен: рендерер общается с main через IPC,
 * напрямую в сеть ходит только аудио-прокси (и тот через `media-src`).
 */
function applyCsp(): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const dev = devUrl ? new URL(devUrl).origin : null
  // Аудио идёт через прокси на 127.0.0.1; если прокси не поднялся, движок
  // играет прямые https-URL, поэтому https разрешён и здесь.
  const media = ["'self'", 'http://127.0.0.1:*', 'https:', 'blob:', 'data:']
  if (dev) media.push(dev.replace('http://', 'ws://'), dev)
  const policy = [
    "default-src 'self'",
    // React в dev подгружает HMR-клиент и eval'ит source maps, поэтому
    // unsafe-inline/unsafe-eval живут только в dev-ветке. В проде
    // script-src 'self' без unsafe-inline — иначе CSP не защищает от
    // инъекции inline-скрипта (MC-07).
    dev
      ? `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${dev}`
      : "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    `media-src ${media.join(' ')}`,
    // Прокси живёт на случайном порту 127.0.0.1, а hls.js ходит и в сеть
    // апстрима: без этого `connect-src` заблокировал бы аудио целиком.
    dev
      ? `connect-src 'self' http://127.0.0.1:* https: ws://127.0.0.1:* ${dev.replace('http://', 'ws://')} ${dev}`
      : "connect-src 'self' http://127.0.0.1:* https:",
    "font-src 'self' data:",
    // hls.js по умолчанию собирает свой worker из inline-бандла (blob:)
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy]
      }
    })
  })

  // MC-06: приложению не нужны камера/микрофон/геолокация/уведомления.
  // Без явного deny-all решение зависело от версии Electron; теперь любой
  // запрос разрешения и любая проверка разрешения отклоняются.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  session.defaultSession.setPermissionCheckHandler(() => false)
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1000,
    minHeight: 660,
    show: false,
    backgroundColor: BG,
    title: 'Undertow',
    icon: appIconImage(),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#a5bdce', height: 46 },
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      // sandbox: preload не получает Node-окружение и не может утянуть
      // библиотеки main-процесса, если рендерер скомпрометирован.
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      // в фоне визуал и таймеры должны засыпать; звук и медиа-события
      // продолжают работать, поэтому воспроизведение не прерывается
      backgroundThrottling: true
    }
  })

  placeOnSecondDisplay(win)
  // Явно фиксируем иконку окна: на Windows это иконка кнопки на панели задач.
  const windowIcon = appIconImage()
  if (!windowIcon.isEmpty()) win.setIcon(windowIcon)
  win.once('ready-to-show', () => {
    if (startHidden) win?.hide()
    else win?.show()
  })

  // Крестик не закрывает приложение молча: показываем свой диалог в стиле
  // приложения, где можно свернуть в трей или выйти полностью.
  win.on('close', (event) => {
    if (isQuitting) return
    event.preventDefault()
    if (closePrompt) return
    closePrompt = true
    win?.webContents.send('window:close-request')
    // Рендерер может не ответить (упал, завис, диалог не отрисовался).
    // Через 6 секунд считаем, что ответа не будет, иначе приложение
    // навсегда остаётся «незакрываемым».
    closePromptTimer = setTimeout(() => {
      if (!closePrompt) return
      closePrompt = false
      closePromptTimer = null
      log('close prompt timeout: closing to tray')
      if (win && !win.isDestroyed()) hideWindow()
    }, 6000)
  })
  // Кнопка «свернуть» тоже убирает окно в трей, а не оставляет его на панели задач.
  win.on('minimize', () => {
    if (!isQuitting) hideWindow()
  })
  win.on('moved', () => snapMiniToEdges())
  win.on('show', () => refreshTray(true))
  win.on('hide', () => refreshTray(true))
  win.on('restore', () => refreshTray(true))

  // В dev полезно видеть консоль рендерера в терминале
  win.webContents.on('console-message', (event) => {
    const e = event as unknown as { level?: string; message?: string; lineNumber?: number }
    if (e.message) console.log(`[renderer:${e.level ?? 'log'}] ${e.message}`)
  })

  win.webContents.on('did-finish-load', () => {
    refreshThumbar()
    if (pendingLink) {
      const link = pendingLink
      pendingLink = null
      win?.webContents.send('app:link', link)
    }
  })

  guardWindow(win)

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

/**
 * Процесс не должен умирать молча.
 *
 * Раньше любая необработанная ошибка (например, `EADDRINUSE` у аудио-прокси)
 * валила main до создания окна: пользователь видел «запустилось и закрылось»
 * без единого сообщения. Теперь — запись в лог и, если окна ещё нет, понятный
 * диалог вместо тихого выхода.
 */
let fatalReported = false

function reportFatal(kind: string, error: unknown): void {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  log(`${kind}:`, message)
  if (fatalReported) return
  fatalReported = true
  try {
    dialog.showErrorBox(
      'Undertow',
      `Произошла ошибка:\n${error instanceof Error ? error.message : String(error)}\n\nПодробности в логе:\n${logPath()}`
    )
  } catch {
    // диалог недоступен (слишком ранний старт) — остаётся лог
  }
}

process.on('uncaughtException', (error) => reportFatal('uncaughtException', error))
process.on('unhandledRejection', (reason) => reportFatal('unhandledRejection', reason))

app.on('child-process-gone', (_event, details) => {
  log('child process gone', details.type, details.reason, String(details.exitCode))
})

// В dev открываем CDP (127.0.0.1:9222), чтобы можно было проверять состояние плеера
if (!app.isPackaged) app.commandLine.appendSwitch('remote-debugging-port', '9222')

// Второй запуск (например, клик по закреплённой иконке, когда окно спрятано
// в трее) не создаёт новое приложение, а показывает уже работающее.
const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const link = protocolFrom(argv)
    if (link) openProtocol(link)
    else showWindow()
  })

  app.on('render-process-gone', (_event, webContents, details) => {
    log('render-process-gone', webContents.id, details.reason, String(details.exitCode))
  })

  void app
    .whenReady()
    .then(async () => {
      app.setAppUserModelId(APP_ID)
      if (!flowPreview) {
        setupProtocol()
        setupJumpList()
      }
      setupMediaKeys()
      applyCsp()
      log('--- app start', app.getVersion(), '---', 'log:', logPath())

      // Аудио-прокси нужен до первого resolve, но его недоступность не должна
      // мешать запуску: без прокси часть треков не заиграет, приложение — должно.
      try {
        await startAudioProxy()
      } catch (e) {
        log('audioProxy start failed:', e instanceof Error ? e.message : String(e))
      }
      setLocalRoot(offline.localRoot())
      registerIpc()
      registerWindowIpc()
      createWindow()
      createTray()
      if (!flowPreview) initUpdater()
      // Необязательные подсистемы не должны ронять запуск и не должны
      // превращаться в «фатальную ошибку» через unhandledRejection (MC-15).
      void presence.init().catch((e: unknown) => {
        log('presence init failed:', e instanceof Error ? e.message : String(e))
      })
      void smtc.start().then(startDefaultOutputPolling).catch((e: unknown) => {
        log('smtc start failed:', e instanceof Error ? e.message : String(e))
      })

      // Быстрый InnerTube-клиент греем в фоне: первый resolve не должен
      // платить за создание сессии, но и запуск окна задерживать нельзя.
      setTimeout(() => warmFastClient(), 2500)

      // Старые записи истории сохранились без длительности — подтягиваем её
      // в фоне, чтобы не задерживать запуск. Рендерер по событию перечитает
      // главную и библиотеку.
      setTimeout(() => {
        void providers.backfillDurations().then((n) => {
          if (n > 0 && win && !win.isDestroyed()) win.webContents.send('library:durations', n)
        }).catch((e: unknown) => log('library: ошибка обновления длительности', String(e)))
      }, 2500)

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
        else showWindow()
      })
    })
    .catch((e: unknown) => reportFatal('whenReady', e))
}

/**
 * MC-02: единый сброс состояния на выходе.
 *
 * `flushJsonWrites` дожидается только уже поставленных в очередь записей, а
 * дебаунс-таймеры library (250 мс), queueStore (500 мс) и downloads (2.5 с)
 * на `before-quit` не срабатывали вовсе — последний лайк/очередь/статус
 * загрузки терялись. Здесь сначала принудительно флашим модули (каждый сам
 * отменяет свой таймер), затем ждём очереди jsonStore и буфер лога.
 */
function flushRendererMemory(): Promise<void> {
  const wc = win?.webContents
  if (!wc || wc.isDestroyed()) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      ipcMain.removeListener('memory:flushed', on)
      clearTimeout(timer)
      resolve()
    }
    const on = (event: { sender: unknown }): void => {
      if (event.sender === wc) finish()
    }
    ipcMain.on('memory:flushed', on)
    const timer = setTimeout(finish, 1500)
    try {
      wc.send('memory:flush')
    } catch {
      finish()
    }
  })
}
async function flushAll(): Promise<void> {
  try {
    library.flush()
  } catch (e) {
    log('flushAll: library', e instanceof Error ? e.message : String(e))
  }
  try {
    queueStore.flush()
  } catch (e) {
    log('flushAll: queueStore', e instanceof Error ? e.message : String(e))
  }
  // S10: сессия и вкус «Течения» тоже копятся в дебаунсе — иначе последние
  // прослушанные/пропущенные треки не попадут на диск перед выходом.
  try {
    flushFlowStores()
  } catch (e) {
    log('flushAll: flow', e instanceof Error ? e.message : String(e))
  }
  await Promise.allSettled([downloads.flush(), flushLog()])
  // скачанные/библиотечные записи могли встать в очередь только что
  await flushRendererMemory()
  await flushJsonWrites()
  await flushLog()
  try {
    providers.closeMemory()
  } catch (e) {
    log('flushAll: memory', e instanceof Error ? e.message : String(e))
  }
}

app.on('before-quit', (event) => {
  isQuitting = true
  // F16/A-07-контракт: дочерние процессы yt-dlp не должны переживать main.
  try {
    killAllYtdlp()
  } catch (e) {
    log('killAllYtdlp failed:', e instanceof Error ? e.message : String(e))
  }
  if (defaultOutputTimer) clearInterval(defaultOutputTimer)
  smtc.stop()
  globalShortcut.unregisterAll()
  if (tray) {
    tray.destroy()
    tray = null
  }
  // QC-02: до завершения flush процесс не должен выйти — даже если пользователь
  // нажал «Выход» повторно (второй before-quit). Завершаем только через app.exit.
  event.preventDefault()
  if (quitFlushed) return
  quitFlushed = true
  // Страховка: сбой файловой системы не должен оставить приложение висеть навсегда.
  const watchdog = new Promise<void>((resolve) => setTimeout(resolve, 5000))
  void Promise.race([flushAll(), watchdog]).finally(() => app.exit(0))
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
