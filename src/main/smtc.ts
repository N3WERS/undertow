/**
 * SMTC — системный медиа-оверлей Windows («Сейчас играет»).
 *
 * Зачем: Wallpaper Engine (медиа-интеграция обоев) и сам оверлей читают
 * System Media Transport Controls. Electron не выводит `navigator.mediaSession`
 * в SMTC, поэтому трек публикует отдельный helper (`UndertowSmtcService.exe`),
 * а main лишь передаёт ему состояние по localhost.
 *
 * Helper необязателен: если exe нет (старая сборка, не Windows), интеграция
 * молча выключается — приложение работает как раньше.
 */
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { join } from 'node:path'
import { log } from './log'

export interface SmtcTrack {
  playing: boolean
  title: string | null
  artist: string | null
  album: string | null
  position: number | null
  duration: number | null
  coverUrl: string | null
}

const HELPER_NAME = 'UndertowSmtcService.exe'
const PING_TIMEOUT_MS = 300
const SEND_TIMEOUT_MS = 500
const READY_TIMEOUT_MS = 3000
const RETRY_DELAY_MS = 5000
const POSITION_REFRESH_MS = 3000

let child: ChildProcess | null = null
let port = 0
let token = ''
let enabled = false
let stopping = false
let ready = false
let retryTimer: ReturnType<typeof setTimeout> | null = null
let lastKey = ''
let lastSentAt = 0
let failures = 0
let readySince = 0
const STABLE_MS = 60_000

function helperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', HELPER_NAME)
    : join(app.getAppPath(), 'resources', 'bin', HELPER_NAME)
}

function pickPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address === 'object') {
        const picked = address.port
        server.close(() => resolve(picked))
      } else {
        server.close(() => reject(new Error('no port')))
      }
    })
  })
}

function ping(target: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: target, path: '/ping', method: 'GET', agent: false },
      (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      }
    )
    req.setTimeout(PING_TIMEOUT_MS, () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

async function waitReady(target: number, proc: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) return false
    if (await ping(target)) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

async function launch(): Promise<void> {
  const exe = helperPath()
  if (!existsSync(exe)) {
    log('smtc: helper not found:', exe)
    enabled = false
    return
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const nextPort = await pickPort()
    const nextToken = randomBytes(16).toString('hex')
    // F16: токен передаётся только через окружение — аргументы командной
    // строки видны любому процессу пользователя (tasklist/wmic), а env
    // наследуется только дочерним процессом helper'а.
    const proc = spawn(exe, ['--port', String(nextPort), '--parent-pid', String(process.pid)], {
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, UNDERTOW_SMTC_TOKEN: nextToken }
    })
    proc.on('error', (e) => log('smtc: spawn failed:', e.message))
    const ok = await waitReady(nextPort, proc)
    if (stopping || !enabled) {
      proc.kill()
      return
    }
    if (ok) {
      child = proc
      port = nextPort
      token = nextToken
      ready = true
      lastKey = ''
      proc.on('exit', onExit)
      readySince = Date.now()
      log('smtc: helper started on port', nextPort)
      return
    }
    try {
      proc.kill()
    } catch {
      /* уже завершился */
    }
  }
  failures += 1
  log('smtc: helper did not start (attempt ' + failures + ')')
  if (failures >= 3) {
    enabled = false
    log('smtc: disabled after repeated failures')
    return
  }
  scheduleRetry()
}

export async function start(): Promise<void> {
  if (enabled || process.platform !== 'win32') return
  enabled = true
  stopping = false
  await launch()
}

function onExit(code: number | null): void {
  ready = false
  child = null
  if (stopping || !enabled) return
  if (Date.now() - readySince >= STABLE_MS) failures = 0
  failures += 1
  log('smtc: helper exited with code', code)
  if (failures >= 3) {
    enabled = false
    log('smtc: disabled after repeated crashes')
    return
  }
  scheduleRetry()
}

function scheduleRetry(): void {
  if (retryTimer || !enabled) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (!enabled) return
    void launch()
  }, RETRY_DELAY_MS)
}

function send(track: SmtcTrack): void {
  if (!ready || !port) return
  const body = new URLSearchParams({
    title: track.title ?? '',
    artist: track.artist ?? '',
    album: track.album ?? '',
    cover: track.coverUrl ?? '',
    playing: track.playing ? '1' : '0',
    pos: String(Math.max(0, track.position ?? 0)),
    dur: String(Math.max(0, track.duration ?? 0))
  }).toString()
  const req = http.request(
    {
      host: '127.0.0.1',
      port,
      path: '/state',
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'X-Undertow-Token': token
      }
    },
    (res) => res.resume()
  )
  req.setTimeout(SEND_TIMEOUT_MS, () => req.destroy())
  req.on('error', () => undefined)
  req.end(body)
}

type DefaultRenderEndpoint = import('../shared/types').DefaultOutputInfo

/** Текущий системный выход Windows по данным helper (только id и имя, без URL). */
export function defaultRenderEndpoint(): Promise<DefaultRenderEndpoint | null> {
  if (!ready || !port) return Promise.resolve(null)
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/audio-default',
        method: 'GET',
        agent: false,
        headers: { 'X-Undertow-Token': token }
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          resolve(null)
          return
        }
        res.on('error', () => resolve(null))
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          if (body.length < 2048) body += chunk
        })
        res.on('end', () => {
          const [idPart, namePart] = body.split('\t')
          const id = String(idPart ?? '').trim().slice(0, 500)
          if (!id) return resolve({ id: '', name: '' })
          resolve({ id, name: String(namePart ?? '').trim().slice(0, 200) })
        })
      }
    )
    req.setTimeout(600, () => req.destroy())
    req.on('error', () => resolve(null))
    req.end()
  })
}

/** Позиция обновляется не чаще раза в POSITION_REFRESH_MS, смена трека и статуса — сразу. */
export function update(track: SmtcTrack): void {
  if (!enabled) return
  const key = [
    track.title ?? '',
    track.artist ?? '',
    track.album ?? '',
    track.coverUrl ?? '',
    track.playing ? '1' : '0',
    Math.round(track.duration ?? 0)
  ].join('|')
  const now = Date.now()
  if (key === lastKey && now - lastSentAt < POSITION_REFRESH_MS) return
  lastKey = key
  lastSentAt = now
  send(track)
}

export function stop(): void {
  stopping = true
  enabled = false
  ready = false
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (child) {
    try {
      child.kill()
    } catch {
      /* уже завершился */
    }
    child = null
  }
}
