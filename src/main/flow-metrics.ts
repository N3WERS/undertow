import { app } from 'electron'
import path from 'node:path'
import { readJson, writeJson } from './jsonStore'

/**
 * F2-2/F2-6: локальная статистика «Течения» по дням.
 *
 * Нужна для недельного отчёта «что открыл поток» и для сравнения конфигураций
 * (skip rate / completion rate) без внешней аналитики. Храним только числа,
 * разбитые по календарным дням, — никаких персональных данных и трекеров.
 */
export interface DayMetrics {
  tracks: number
  seconds: number
  completed: number
  skipped: number
  partial: number
  sessions: number
}

export interface FlowReportDay extends DayMetrics {
  date: string
}

export interface FlowReport {
  days: FlowReportDay[]
  totals: DayMetrics
  daysActive: number
  completionRate: number
  skipRate: number
  averageSessionMinutes: number
}

const FILE = 'flow-metrics.json'
const FILE_VERSION = 1 as const
const MAX_DAYS = 90
const SAVE_DELAY_MS = 2_000

interface MetricsFile {
  v: 1
  days: Record<string, DayMetrics>
}

let cache: MetricsFile | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

function filePath(): string {
  return path.join(app.getPath('userData'), FILE)
}

function emptyDay(): DayMetrics {
  return { tracks: 0, seconds: 0, completed: 0, skipped: 0, partial: 0, sessions: 0 }
}

/** Локальная дата YYYY-MM-DD (отчёт должен совпадать с днями пользователя). */
export function dayKey(now = Date.now()): string {
  const date = new Date(now)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function load(): MetricsFile {
  if (cache) return cache
  const result = readJson<Partial<MetricsFile>>(filePath(), {
    fallback: { v: FILE_VERSION, days: {} },
    validate: (value) => {
      const parsed = value as Partial<MetricsFile> | null
      return Boolean(parsed && parsed.v === FILE_VERSION && parsed.days && typeof parsed.days === 'object')
    }
  })
  cache = { v: FILE_VERSION, days: { ...result.value.days } }
  return cache
}

function scheduleSave(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    flushMetrics()
  }, SAVE_DELAY_MS)
}

function bump(day: string, delta: Partial<DayMetrics>): void {
  const file = load()
  const current = file.days[day] ?? emptyDay()
  file.days[day] = {
    tracks: current.tracks + (delta.tracks ?? 0),
    seconds: current.seconds + (delta.seconds ?? 0),
    completed: current.completed + (delta.completed ?? 0),
    skipped: current.skipped + (delta.skipped ?? 0),
    partial: current.partial + (delta.partial ?? 0),
    sessions: current.sessions + (delta.sessions ?? 0)
  }
  // Старые дни не нужны: держим три месяца, чтобы файл не рос.
  const keys = Object.keys(file.days).sort()
  if (keys.length > MAX_DAYS) {
    for (const key of keys.slice(0, keys.length - MAX_DAYS)) delete file.days[key]
  }
  scheduleSave()
}

/** Учитывает старт прослушивания трека в потоке (F0-1 уже даёт прогресс). */
export function recordStart(now = Date.now()): void {
  bump(dayKey(now), { tracks: 1 })
}

/** Учитывает исход прослушивания: completed / skipped / partial. */
export function recordListen(action: 'completed' | 'skipped' | 'partial', seconds: number, now = Date.now()): void {
  bump(dayKey(now), {
    seconds: Math.max(0, Math.round(seconds)),
    completed: action === 'completed' ? 1 : 0,
    skipped: action === 'skipped' ? 1 : 0,
    partial: action === 'partial' ? 1 : 0
  })
}

/** Preserve actual listening time when withdrawing a rejection. */
export function undoMetricSkip(at: number) {
  const key=dayKey(at)
  if (load().days[key]?.skipped) bump(key,{skipped:-1,partial:1})
}

/** Новая сессия «Течения». */
export function recordSession(now = Date.now()): void {
  bump(dayKey(now), { sessions: 1 })
}

function emptyTotals(): DayMetrics {
  return emptyDay()
}

/** Отчёт за последние N дней (свежие первыми). */
export function report(days = 7, now = Date.now()): FlowReport {
  const file = load()
  const result: FlowReportDay[] = []
  const totals = emptyTotals()
  const today = new Date(now)
  for (let offset = 0; offset < days; offset++) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset)
    const key = dayKey(date.getTime())
    const day = file.days[key] ?? emptyDay()
    result.push({ date: key, ...day })
    totals.tracks += day.tracks
    totals.seconds += day.seconds
    totals.completed += day.completed
    totals.skipped += day.skipped
    totals.partial += day.partial
    totals.sessions += day.sessions
  }
  const asked = totals.completed + totals.skipped + totals.partial
  return {
    days: result,
    totals,
    daysActive: result.filter((day) => day.tracks > 0 || day.sessions > 0).length,
    completionRate: asked ? totals.completed / asked : 0,
    skipRate: asked ? totals.skipped / asked : 0,
    averageSessionMinutes: totals.sessions ? totals.seconds / 60 / totals.sessions : 0
  }
}

/** Сбрасывает отложенную запись (вызывается на выходе вместе с flow-хранилищами). */
export function flushMetrics(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!cache) return
  void writeJson(filePath(), cache)
}

/** Только для тестов: сбросить кэш, чтобы прочитать файл заново. */
export function resetMetricsCacheForTests(): void {
  cache = null
}
