/**
 * Обёртка над yt-dlp: единственный компонент, который умеет получать
 * реальный аудио-URL (youtubei.js этого больше не может — SABR/PO-token).
 *
 * A-07: все запущенные процессы живут в общем реестре, поэтому `killAllYtdlp()`
 * (вызывается на `before-quit`) синхронно снимает всё дерево yt-dlp/ffmpeg.
 * A-08: одновременно работает не больше MAX_PROCESSES процессов, а очередь
 * сортируется по приоритету — пользовательский резолв не стоит за прогревом.
 */
import { MAX_OFFLINE_BYTES, OfflineLimitError, checkOfflineSize } from './offlineLimit'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { app } from 'electron'
import { ErrorCodes, ProviderError } from './errors'

/** Сколько процессов yt-dlp разрешено держать одновременно (A-08). */
const MAX_PROCESSES = 3
/** Меньше — важнее: ручной резолв/скачивание обгоняет фоновый прогрев. */
const PRIORITY_USER = 0
const PRIORITY_PREWARM = 1

/**
 * F08: реально используется только встроенный бинарник ('bundled').
 * Остальные значения оставлены в типе ради совместимости с ProviderState
 * (UI и state-схема знают про прежние варианты system/python).
 */
type RunnerKind = 'bundled' | 'system' | 'python'

interface Runner {
  cmd: string
  prefix: string[]
  kind: RunnerKind
  version: string
  path: string
}

let resolvedRunner: Runner | null = null

/* ------------------------- реестр процессов (A-07) ------------------------ */

/** Все живые процессы yt-dlp/ffmpeg: по ним работает killAllYtdlp(). */
const liveChildren = new Set<ChildProcess>()

/**
 * 4.10: завершает процесс ВМЕСТЕ с дочерними.
 *
 * `child.kill()` на Windows убивает только сам `yt-dlp.exe`, а он запускает
 * `ffmpeg.exe` (склейка форматов) — тот остаётся висеть и жевать CPU после
 * таймаута. `taskkill /T /F` снимает всё дерево; на POSIX — kill по группе.
 */
function killTree(child: ChildProcess): void {
  liveChildren.delete(child)
  if (!child.pid || child.killed) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      }).on('error', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* процесс уже умер */
        }
      })
      return
    } catch {
      /* ниже — обычный kill */
    }
  }
  try {
    // На POSIX yt-dlp запускается не в своей группе процессов, поэтому
    // бьём по pid — этого хватает: дочерние получают SIGPIPE от закрытых пайпов.
    child.kill('SIGKILL')
  } catch {
    /* процесс уже умер */
  }
}

/**
 * Синхронно завершает ВСЕ запущенные процессы yt-dlp/ffmpeg.
 *
 * Вызывается на `before-quit`: иначе ffmpeg после закрытия окна продолжает
 * качать файл, а Electron не может завершиться, пока висят дочерние процессы.
 */
export function killAllYtdlp(): void {
  for (const child of liveChildren) {
    try {
      killTree(child)
    } catch {
      /* один процесс не должен мешать снять остальные */
    }
  }
  liveChildren.clear()
}

/* ------------------------------ семафор (A-08) ---------------------------- */

interface Waiter {
  priority: number
  /** Разрешает ожидание и отдаёт функцию освобождения слота. */
  grant: (release: () => void) => void
  /** Отклоняет ожидание (сигнал отмены). */
  abort: (error: Error) => void
  signal?: AbortSignal
}

let running = 0
const waiters: Waiter[] = []

function pump(): void {
  while (running < MAX_PROCESSES && waiters.length) {
    waiters.sort((a, b) => a.priority - b.priority)
    const next = waiters.shift()
    if (!next) return
    running += 1
    let released = false
    next.grant(() => {
      if (released) return
      released = true
      running -= 1
      pump()
    })
  }
}

/** Занимает слот под процесс; возвращает функцию освобождения. */
function acquire(priority: number, signal?: AbortSignal): Promise<() => void> {
  return new Promise<() => void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: отменено'))
      return
    }
    const waiter: Waiter = {
      priority,
      grant: (release) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(release)
      },
      abort: reject,
      signal
    }
    const onAbort = (): void => {
      const at = waiters.indexOf(waiter)
      if (at >= 0) waiters.splice(at, 1)
      reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: отменено'))
    }
    waiters.push(waiter)
    signal?.addEventListener('abort', onAbort, { once: true })
    pump()
  })
}

/* ------------------------------- запуск ---------------------------------- */

/**
 * Безопасный JSON.parse вывода yt-dlp: процесс мог упасть посередине, а перед
 * JSON иногда печатается предупреждение. Ошибка парсинга не должна выглядеть
 * как «SyntaxError: Unexpected token» в консоли и в UI.
 */
function parseJsonSafe(out: string, what: string): unknown {
  const text = out.trim()
  const direct = tryJson(text)
  if (direct.ok) return direct.value
  // Ищем первую `{` и последнюю `}` — защита от мусорных строк до/после JSON.
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const sliced = tryJson(text.slice(start, end + 1))
    if (sliced.ok) return sliced.value
  }
  throw new ProviderError(
    ErrorCodes.YTDLP,
    `yt-dlp вернул не JSON (${what}): ${text.slice(0, 120) || 'пусто'}`
  )
}

function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/**
 * S24: stderr yt-dlp → код ошибки. Текст остаётся техническим (он уходит в
 * log), а пользователю providers/types.userMessage() даёт понятную фразу.
 */
function classifyYtdlpError(stderr: string, code: number | null): ProviderError {
  const tail = stderr.trim().split('\n').slice(-3).join(' ').trim()
  // код может быть null, если процесс убит сигналом/таймаутом — это не 0 и не код ошибки
  const text = tail || `exit ${code ?? 'signal'}`
  if (/sign in to confirm|not a bot|confirm your age|cookies/i.test(tail)) {
    return new ProviderError(ErrorCodes.AUTH, `yt-dlp: требуется вход/подтверждение — ${text}`)
  }
  if (/\b429\b|too many requests/i.test(tail)) {
    return new ProviderError(ErrorCodes.RATE_LIMIT, `yt-dlp: слишком много запросов — ${text}`, 429)
  }
  if (/\b403\b|forbidden|http error 403/i.test(tail)) {
    return new ProviderError(ErrorCodes.FORBIDDEN, `yt-dlp: доступ запрещён — ${text}`, 403)
  }
  if (/\b404\b|not available|private video|video unavailable|has been removed|does not exist/i.test(tail)) {
    return new ProviderError(ErrorCodes.NOT_FOUND, `yt-dlp: видео недоступно — ${text}`, 404)
  }
  if (/timed out|timeout|getaddrinfo|connection|network|tunnel|ssl|remote end closed/i.test(tail)) {
    return new ProviderError(ErrorCodes.NETWORK, `yt-dlp: сетевая ошибка — ${text}`)
  }
  return new ProviderError(ErrorCodes.YTDLP, `yt-dlp: ${text}`)
}

interface RunOptions {
  timeoutMs?: number
  env?: Record<string, string>
  /** Внешняя отмена: скачивание закрыли, трек пропустили. */
  signal?: AbortSignal
  /** Меньше — важнее; по умолчанию пользовательский приоритет. */
  priority?: number
}

async function runOnce(
  cmd: string,
  args: string[],
  opts: RunOptions = {}
): Promise<{ code: number; out: string; err: string }> {
  const timeoutMs = opts.timeoutMs ?? 90000
  const extraEnv = opts.env
  const priority = opts.priority ?? PRIORITY_USER
  const release = await acquire(priority, opts.signal)
  try {
    return await new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: отменено'))
        return
      }
      const child = spawn(cmd, args, {
        windowsHide: true,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env
      })
      liveChildren.add(child)
      let out = ''
      let err = ''
      let settled = false
      const done = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        liveChildren.delete(child)
        fn()
      }
      const timer = setTimeout(() => {
        killTree(child)
        done(() => reject(new ProviderError(ErrorCodes.NETWORK, `yt-dlp не ответил за ${timeoutMs} мс`)))
      }, timeoutMs)
      const onAbort = (): void => {
        killTree(child)
        done(() => reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: отменено')))
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (d) => (out += d.toString()))
      child.stderr?.on('data', (d) => (err += d.toString()))
      child.on('error', (e) => {
        done(() => reject(new ProviderError(ErrorCodes.YTDLP, `yt-dlp не запустился: ${e.message}`)))
      })
      child.on('close', (code) => {
        done(() => resolve({ code: code ?? -1, out, err }))
      })
    })
  } finally {
    release()
  }
}

/**
 * F08: в собранном приложении используется только встроенный бинарник —
 * никакого поиска в PATH, чтобы не запустить чужую/старую копию.
 *
 * В dev-режиме одного бинарника мало: PyInstaller-сборка yt-dlp на некоторых
 * машинах не может распаковаться (Smart App Control/антивирус режут запись во
 * временную папку), и приложение остаётся без YouTube-фолбэка. Тогда пробуем
 * по порядку: путь из `UNDERTOW_YTDLP`, venv рядом с userData (его ставит
 * `npm run ytdlp:dev`), системный yt-dlp из PATH и Python-модуль `yt_dlp`.
 */
interface RunnerCandidate {
  cmd: string
  prefix: string[]
  kind: RunnerKind
  path: string
}

function existsAsFile(path: string): boolean {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

/** Исполняемые файлы из PATH (первый найденный на каждое имя). */
function fromPath(names: string[]): string[] {
  const pathVar = process.env['PATH'] ?? process.env['Path'] ?? ''
  const dirs = pathVar.split(delimiter).filter(Boolean)
  const found: string[] = []
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name)
      if (existsAsFile(candidate)) {
        found.push(candidate)
        break
      }
    }
  }
  return found
}

function devCandidates(exeName: string): RunnerCandidate[] {
  const candidates: RunnerCandidate[] = []
  const explicit = process.env['UNDERTOW_YTDLP']?.trim()
  if (explicit) {
    candidates.push({ cmd: explicit, prefix: [], kind: 'system', path: explicit })
  }
  // venv из `npm run ytdlp:dev` живёт в userData (у dev — это .devdata)
  const venvPython =
    process.platform === 'win32'
      ? join(app.getPath('userData'), 'ytdlp-venv', 'Scripts', 'python.exe')
      : join(app.getPath('userData'), 'ytdlp-venv', 'bin', 'python')
  if (existsAsFile(venvPython)) {
    candidates.push({ cmd: venvPython, prefix: ['-m', 'yt_dlp'], kind: 'python', path: venvPython })
  }
  for (const exe of fromPath([exeName])) {
    candidates.push({ cmd: exe, prefix: [], kind: 'system', path: exe })
  }
  for (const py of fromPath(process.platform === 'win32' ? ['python.exe'] : ['python3', 'python'])) {
    candidates.push({ cmd: py, prefix: ['-m', 'yt_dlp'], kind: 'python', path: py })
  }
  return candidates
}

async function resolveRunner(): Promise<Runner> {
  if (resolvedRunner) return resolvedRunner

  const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  const bundled = app.isPackaged
    ? join(process.resourcesPath, 'bin', exeName)
    : join(app.getAppPath(), 'resources', 'bin', exeName)

  const candidates: RunnerCandidate[] = [{ cmd: bundled, prefix: [], kind: 'bundled', path: bundled }]
  if (!app.isPackaged) candidates.push(...devCandidates(exeName))

  for (const candidate of candidates) {
    if (!existsAsFile(candidate.cmd)) continue
    try {
      const { code, out } = await runOnce(candidate.cmd, [...candidate.prefix, '--version'], {
        timeoutMs: 20_000,
        priority: PRIORITY_PREWARM
      })
      const version = out.trim().split('\n')[0]?.trim() ?? ''
      if (code === 0 && version) {
        resolvedRunner = { ...candidate, version }
        return resolvedRunner
      }
    } catch {
      /* этот вариант не запустился — пробуем следующий */
    }
  }

  const hint = app.isPackaged
    ? ''
    : '. Для dev-режима: `npm run ytdlp:dev` или переменная UNDERTOW_YTDLP=/путь/к/yt-dlp.'
  throw new ProviderError(
    ErrorCodes.YTDLP,
    `Встроенный yt-dlp не найден или не запускается (${bundled}). Переустановите приложение.${hint}`
  )
}

export async function ytdlpVersion(): Promise<string | null> {
  try {
    return (await resolveRunner()).version
  } catch {
    return null
  }
}

export async function ytdlpInfo(): Promise<Runner | null> {
  try {
    return await resolveRunner()
  } catch {
    return null
  }
}

async function run(args: string[], opts: RunOptions = {}): Promise<string> {
  const runner = await resolveRunner()
  const { code, out, err } = await runOnce(runner.cmd, [...runner.prefix, ...args], opts)
  if (code !== 0) throw classifyYtdlpError(err, code)
  return out
}

export interface YtdlpEntry {
  id: string
  title: string
  uploader: string
  /** канал загрузки и его верификация — нужны, чтобы отличить официальный трек */
  channelId: string | null
  verified: boolean
  duration: number | null
  thumbnail: string | null
  isLive: boolean
  /** просмотры из выдачи поиска — для страницы «Новинки» */
  views: number | null
}

/** Быстрый поиск: --flat-playlist не тянет форматы, ~2.4 с на 24 результата. */
export async function ytSearch(
  query: string,
  limit = 24,
  signal?: AbortSignal,
  priority = PRIORITY_USER
): Promise<YtdlpEntry[]> {
  const out = await run(
    ['--no-warnings', '--force-ipv4', '--socket-timeout', '4', '--flat-playlist', '-J', `ytsearch${limit}:${query}`],
    { timeoutMs: 90_000, signal, priority }
  )
  const data = parseJsonSafe(out, 'поиск') as { entries?: Record<string, unknown>[] }
  return (data.entries ?? []).map((e) => {
    const thumbs = (e.thumbnails as { url: string; preference?: number }[] | undefined) ?? []
    const best = [...thumbs].sort((a, b) => (b.preference ?? 0) - (a.preference ?? 0))[0]
    return {
      id: String(e.id),
      title: String(e.title ?? ''),
      uploader: String(e.uploader ?? e.channel ?? ''),
      channelId: typeof e.channel_id === 'string' ? e.channel_id : null,
      verified: e.channel_is_verified === true,
      duration: typeof e.duration === 'number' ? e.duration : null,
      thumbnail: best?.url ?? null,
      isLive: e.live_status === 'is_live',
      views: typeof e.view_count === 'number' ? e.view_count : null
    }
  })
}

/**
 * Фоновый прогрев yt-dlp: первый запуск после старта приложения иногда
 * тратит 10–20 с на player JS/сеть. К моменту первого клика всё уже горячее.
 * Идёт с низким приоритетом и через общий семафор — не мешает резолву трека.
 */
export async function ytWarmup(): Promise<void> {
  try {
    await run(
      [
        '--no-warnings',
        '--force-ipv4',
        '--simulate',
        '--skip-download',
        '--print',
        '%(id)s',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      ],
      { timeoutMs: 60_000, priority: PRIORITY_PREWARM }
    )
  } catch {
    /* прогрев необязателен */
  }
}

export interface YtdlpCandidate {
  url: string
  ext: string
  abr: number | null
  formatId: string
  acodec: string
  asr?: number | null
  channels?: number | null
}

interface RawFormat {
  url?: string
  ext?: string
  abr?: number | null
  tbr?: number | null
  format_id?: string
  acodec?: string
  vcodec?: string
  asr?: number | null
  audio_channels?: number | null
  protocol?: string
  format_note?: string
}

function candidateRank(f: RawFormat): number {
  const ext = (f.ext || '').toLowerCase()
  const acodec = (f.acodec || '').toLowerCase()
  if (ext === 'm4a' || acodec.startsWith('mp4a')) return 0
  if (acodec.startsWith('opus') || acodec === 'opus') return 1
  return 2
}

/**
 * Один запуск yt-dlp, который возвращает сразу несколько независимых
 * аудио-URL. Все они подписаны и могут указывать на разные CDN-узлы:
 * проверяем пачкой и берём первый живой, не запуская Python заново.
 */
export async function ytFormats(
  videoId: string,
  playerClient?: string,
  signal?: AbortSignal,
  priority = PRIORITY_USER
): Promise<YtdlpCandidate[]> {
  const args = [
    '--no-warnings',
    '--force-ipv4',
    '--socket-timeout',
    '4',
    '--no-playlist',
    '-J',
    `https://www.youtube.com/watch?v=${videoId}`
  ]
  if (playerClient) args.push('--extractor-args', `youtube:player_client=${playerClient}`)
  const out = await run(args, { timeoutMs: 45_000, signal, priority })
  const data = parseJsonSafe(out, 'форматы') as {
    formats?: RawFormat[]
    requested_formats?: RawFormat[]
    url?: string
    ext?: string
  }
  const raw = [...(data.formats ?? []), ...(data.requested_formats ?? [])]
  if (data.url) raw.push({ url: data.url, ext: data.ext, format_id: 'selected', acodec: 'audio' })

  const seen = new Set<string>()
  const list: RawFormat[] = []
  for (const f of raw) {
    if (!f.url || !/^https?:/i.test(f.url)) continue
    if ((f.vcodec ?? 'none') !== 'none') continue
    if ((f.acodec ?? 'none') === 'none') continue
    if (!['m4a', 'webm', 'mp4', 'mp3', 'opus'].includes((f.ext || '').toLowerCase())) continue
    if (seen.has(f.url)) continue
    seen.add(f.url)
    list.push(f)
  }
  list.sort((a, b) => candidateRank(a) - candidateRank(b) || (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0))
  return list.slice(0, 6).map((f) => ({
    url: f.url as string,
    ext: (f.ext || 'm4a').toLowerCase(),
    abr: typeof f.abr === 'number' ? f.abr : typeof f.tbr === 'number' ? f.tbr : null,
    formatId: String(f.format_id ?? ''),
    acodec: String(f.acodec ?? ''),
    asr: typeof f.asr === 'number' ? f.asr : null,
    channels: typeof f.audio_channels === 'number' ? f.audio_channels : null
  }))
}

export interface YtdlpStream {
  url: string
  ext: string
  abr: number | null
}

/**
 * Разрешает прямой URL аудио. Ссылки googlevideo живут часами, но привязаны
 * к IP и содержат подпись — поэтому кэшируем недолго (см. providers/youtube.ts).
 */
const AUDIO_FORMATS = [
  'bestaudio[ext=m4a]/bestaudio/best',
  'bestaudio[acodec=opus]/bestaudio/best',
  'bestaudio[abr<=70]/bestaudio/best',
  'bestaudio/best'
]

export async function ytResolve(
  videoId: string,
  attempt = 0,
  signal?: AbortSignal,
  priority = PRIORITY_USER
): Promise<YtdlpStream> {
  const format = AUDIO_FORMATS[Math.abs(attempt) % AUDIO_FORMATS.length]
  const out = await run(
    [
      '--no-warnings',
      '--force-ipv4',
      '--socket-timeout',
      '4',
      '-f',
      format,
      '--print',
      '%(ext)s|%(abr)s|%(url)s',
      `https://www.youtube.com/watch?v=${videoId}`
    ],
    { signal, priority }
  )
  const line = out.trim().split('\n').filter(Boolean).pop()
  if (!line) throw new ProviderError(ErrorCodes.YTDLP, 'yt-dlp вернул пустой ответ')
  const first = line.indexOf('|')
  const second = line.indexOf('|', first + 1)
  const ext = line.slice(0, first)
  const abr = Number(line.slice(first + 1, second))
  const url = line.slice(second + 1)
  if (!url.startsWith('http')) throw new ProviderError(ErrorCodes.YTDLP, 'yt-dlp не отдал ссылку')
  return { url, ext, abr: Number.isFinite(abr) ? abr : null }
}

export interface YtdlpSearchResolve {
  videoId: string
  title: string
  uploader: string
  duration: number | null
  ext: string
  abr: number | null
  url: string
  acodec?: string
  asr?: number | null
  channels?: number | null
}

/**
 * Поиск и ссылка за ОДИН запуск yt-dlp.
 *
 * Обычный путь «поиск → выбор → resolve» — это два процесса, то есть ~2.5 с
 * на старт каждого. Здесь `ytsearch1:` сразу разрешает первый результат,
 * поэтому подмена укладывается в ~3.7 с вместо ~5 с.
 *
 * PYTHONIOENCODING=utf-8 обязателен: без него русские названия приходят
 * в консольной кодировке Windows и превращаются в мусор.
 */
export async function ytSearchResolve(
  query: string,
  signal?: AbortSignal,
  priority = PRIORITY_USER
): Promise<YtdlpSearchResolve | null> {
  const fmt = '%(id)s\t%(title)s\t%(duration)s\t%(uploader)s\t%(ext)s\t%(abr)s\t%(url)s\t%(acodec)s\t%(asr)s\t%(audio_channels)s'
  const out = await run(
    [
      '--no-warnings',
      '--force-ipv4',
      '--socket-timeout',
      '4',
      '-f',
      'bestaudio',
      '--print',
      fmt,
      `ytsearch1:${query}`
    ],
    { timeoutMs: 60_000, env: { PYTHONIOENCODING: 'utf-8' }, signal, priority }
  )
  const line = out
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.split('\t').length >= 7 && /^https?:/.test(l.split('\t')[6] ?? ''))
  if (!line) return null

  const [videoId, title, duration, uploader, ext, abr, url, acodec, asr, channels] = line.split('\t')
  if (!videoId || !url) return null

  return {
    videoId,
    title,
    uploader,
    duration: duration && duration !== 'NA' ? Number(duration) : null,
    ext,
    abr: abr && abr !== 'NA' ? Number(abr) : null,
    url,
    acodec: acodec && acodec !== 'NA' ? acodec : undefined,
    asr: asr && asr !== 'NA' ? Number(asr) : null,
    channels: channels && channels !== 'NA' ? Number(channels) : null
  }
}

/**
 * Скачивает лучший аудиопоток прямо в файл.
 *
 * Зачем не качать по ссылке из ytResolve: googlevideo режет одиночное
 * соединение до ~50 КБ/с, поэтому обычный fetch для сохранения слишком
 * медленный. yt-dlp с `--http-chunk-size` тянет кусками и укладывается
 * в несколько секунд.
 *
 * Скачивание тоже занимает слот общего семафора (A-08) и попадает в реестр
 * процессов (A-07), поэтому `killAllYtdlp()` снимает и его.
 */
export async function ytDownload(
  videoId: string,
  dir: string,
  baseName: string,
  onPercent?: (percent: number) => void,
  format = 'bestaudio[acodec=opus]/bestaudio/best',
  timeoutMs = 300_000,
  retries = 10,
  signal?: AbortSignal,
  priority = PRIORITY_USER
): Promise<{ file: string; bytes: number }> {
  const { readdir, stat, rm } = await import('node:fs/promises')
  const path = await import('node:path')
  const runner = await resolveRunner()
  const template = path.join(dir, `${baseName}.%(ext)s`)
  const args = [
    ...runner.prefix,
    '--no-warnings',
    '--force-ipv4',
    '--newline',
    '--max-filesize',
    String(MAX_OFFLINE_BYTES),
    '--progress-template',
    'download:undertow-bytes=%(progress.downloaded_bytes)s [download] %(progress._percent_str)s',
    '--no-part',
    '--no-playlist',
    '--force-overwrites',
    '--http-chunk-size',
    '1M',
    '--socket-timeout',
    '4',
    '--retries',
    String(retries),
    '-f',
    format,
    '-o',
    template,
    `https://www.youtube.com/watch?v=${videoId}`
  ]

  const release = await acquire(priority, signal)
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: скачивание отменено'))
        return
      }
      const child = spawn(runner.cmd, args, {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      })
      liveChildren.add(child)
      let err = ''
      let last = -1
      let settled = false
      const done = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        liveChildren.delete(child)
        fn()
      }
      // 4.10/4.11: и таймаут, и отмена должны снимать ВСЁ дерево процессов,
      // иначе ffmpeg остаётся качать в фоне после закрытия приложения.
      const timer = setTimeout(() => {
        killTree(child)
        done(() => reject(new ProviderError(ErrorCodes.NETWORK, 'yt-dlp: скачивание заняло слишком много времени')))
      }, timeoutMs)
      const onAbort = (): void => {
        killTree(child)
        done(() => reject(new ProviderError(ErrorCodes.ABORTED, 'yt-dlp: скачивание отменено')))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      let partial = ''
      child.stdout?.on('data', (d) => {
        const text = partial + d.toString()
        partial = text.slice(text.lastIndexOf('\n') + 1).slice(-200)
        for (const match of text.matchAll(/undertow-bytes=(\d+)\s/g)) {
          if (Number(match[1]) > MAX_OFFLINE_BYTES) {
            killTree(child)
            done(() => reject(new OfflineLimitError()))
            return
          }
        }
        const m = /\[download\]\s+([\d.]+)%/.exec(text)
        if (m) {
          const pct = Math.round(Number(m[1]))
          if (pct !== last) {
            last = pct
            onPercent?.(pct)
          }
        }
      })
      child.stderr?.on('data', (d) => {
        err += d.toString()
      })
      child.on('error', (e) => {
        done(() => reject(new ProviderError(ErrorCodes.YTDLP, `yt-dlp не запустился: ${e.message}`)))
      })
      child.on('close', (code) => {
        if (code === 0) done(() => resolve())
        // 4.10: завершение по коду с хвостом stderr — без него 403/«Sign in»
        // выглядели как «yt-dlp не оставил файл».
        else done(() => reject(classifyYtdlpError(err, code)))
      })
    })
  } finally {
    release()
  }

  const files = (await readdir(dir)).filter((f) => f.startsWith(`${baseName}.`) && !f.endsWith('.part'))
  if (!files.length) throw new ProviderError(ErrorCodes.YTDLP, 'yt-dlp не оставил файл')
  let best = ''
  let size = 0
  for (const f of files) {
    const full = path.join(dir, f)
    const s = await stat(full)
    if (s.size > size) {
      best = full
      size = s.size
    }
  }
  checkOfflineSize(size)
  if (!best || size < 20_000) {
    await Promise.all(files.map((f) => rm(path.join(dir, f), { force: true }).catch(() => undefined)))
    throw new ProviderError(ErrorCodes.YTDLP, 'yt-dlp скачал пустой файл')
  }
  return { file: best, bytes: size }
}
