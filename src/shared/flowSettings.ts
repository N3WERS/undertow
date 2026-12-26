export interface FlowSettings {
  variety: number
  underground: number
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
    mood: x.mood && ['calm', 'energetic', 'melancholy', 'atmosphere'].includes(x.mood) ? x.mood : 'any',
    language: x.language === 'cyrillic' || x.language === 'latin' ? x.language : 'any',
    vocals: x.vocals === 'instrumental' || x.vocals === 'vocal' ? x.vocals : 'any',
    versions: x.versions === true,
    clock: x.clock !== false,
    recent: x.recent !== false
  }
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
  recentSources?: number
  recentArtists?: number
  samples: number
  windows: { starts: number; early: number }[]
}
