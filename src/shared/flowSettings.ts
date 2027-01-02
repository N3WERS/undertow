export function listenResult(seconds: number, duration: number, next: boolean, redirect: boolean) {
  if (redirect) return 'redirected'
  if (next) return 'skipped'
  if (duration > 0 && (seconds >= duration * 0.8 || duration - seconds <= 3)) return 'completed'
  return seconds < (duration > 0 ? Math.min(20, duration * 0.25) : 20) ? 'skipped' : 'partial'
}

export interface FlowSettings {
  variety: number
  underground: number
  freshness: 'auto' | 'fresh' | 'classic' | 'any'
  mood: 'any' | 'calm' | 'energetic' | 'melancholy' | 'atmosphere'
  language: 'any' | 'cyrillic' | 'latin'
  vocals: 'any' | 'instrumental' | 'vocal'
  versions: boolean
  clock: boolean
  recent: boolean
}
export function settings(value?: unknown): FlowSettings {
  const x = (value ?? {}) as Partial<FlowSettings>
  const slider = (n: unknown, fallback: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback
  return {
    variety: slider(x.variety, 35),
    underground: slider(x.underground, 25),
    freshness: x.freshness === 'fresh' || x.freshness === 'classic' || x.freshness === 'any'
      ? x.freshness : 'auto',
    mood: x.mood && ['calm', 'energetic', 'melancholy', 'atmosphere'].includes(x.mood) ? x.mood : 'any',
    language: x.language === 'cyrillic' || x.language === 'latin' ? x.language : 'any',
    vocals: x.vocals === 'instrumental' || x.vocals === 'vocal' ? x.vocals : 'any',
    versions: x.versions === true,
    clock: x.clock !== false,
    recent: x.recent !== false
  }
}

/** The player can measure energy and rhythm, but has no source of valence.
 * Keep historical and offline evaluation data readable without offering
 * "melancholy" as an effective playback preference. */
export function playerSettings(value?: unknown): FlowSettings {
  const result = settings(value)
  if (result.mood === 'melancholy') result.mood = 'any'
  return result
}

export function requestedMood(tuning: FlowSettings, mode?: string): FlowSettings['mood'] {
  return tuning.mood !== 'any' ? tuning.mood :
    mode === 'calm' || mode === 'energetic' ? mode : 'any'
}
/** Feedback that redirects only the upcoming automatic recommendations. */
export const FLOW_CORRECTIONS = {
  old: { reason: 'Слишком старое', label: 'Посвежее' },
  tooCalm: { reason: 'Слишком спокойно', label: 'Бодрее' },
  tooEnergetic: { reason: 'Слишком энергично', label: 'Спокойнее' },
  tired: { reason: 'Надоел артист', label: 'Другие исполнители' },
  mood: { reason: 'Не то настроение', label: 'Другое настроение' }
}
export type FlowCorrection = keyof typeof FLOW_CORRECTIONS
export function isCorrection(value: unknown): value is FlowCorrection {
  return typeof value === 'string' && Object.hasOwn(FLOW_CORRECTIONS, value)
}
export interface FlowDiagnostics {
  chapter?: string
  starts: number
  early: number
  streak: number
  completed: number
  seconds: number
  likes: number
  newLikes: number
  replays: number
  delayedReturns?: number
  interests?: number
  recentSources?: number
  recentArtists?: number
  samples: number
  windows: { starts: number; early: number }[]
}
