import type { FlowMode, Track } from '../../shared/types'

export type Group = 'artist' | 'similar' | 'favorite' | 'bold' | 'heard'
export interface Plan {
  drawn: Group[]
  played: Group[]
  skips: boolean[]
  acceptedAt: number
  acceptedSource: string
  rejected: Track[]
}

export function newPlan(): Plan {
  return { drawn: [], played: [], skips: [], acceptedAt: -3600, acceptedSource: '', rejected: [] }
}

export function duration(track: Track): number {
  return Math.min(480, track.durationSec || 180)
}

// Interpolate between chapter centres. Forecasting a queue never advances the clock.
export function chapter(seconds: number, plan: Plan) {
  const minute = (seconds % 3600) / 60
  const accepted = seconds - plan.acceptedAt < 900 && plan.acceptedAt >= seconds - minute * 60
  const ramp = (start: number, end: number) => Math.min(1, Math.max(0, (minute - start) / (end - start)))
  const home = 1 - ramp(10, 20) + ramp(accepted ? 45 : 38, 54)
  const bridge = ramp(26, 38) * (1 - ramp(accepted ? 47 : 38, 55))
  const name =
    minute < 15
      ? 'Знакомое звучание'
      : minute < 30
        ? 'Близкие открытия'
        : minute < 40
          ? 'Смежное направление'
          : minute < 50 && accepted
            ? 'Развитие направления'
            : 'Возвращение'
  return { home, bridge, name, accepted }
}

export function targets(mode: FlowMode, novelty: number, variety: number, plan: Plan, streak: number) {
  const risk = Math.max(0, 1 - Math.max(streak / 2, plan.skips.filter(Boolean).length / 5))
  const change = (novelty - 40) / 100 + (mode === 'discovery' ? 0.15 : mode === 'familiar' ? -0.2 : 0)
  const unfamiliar = Math.min(0.9, Math.max(0.02, 0.5 + change * 0.85)) * (0.4 + 0.6 * risk)
  const favorite = Math.max(0.05, 0.15 - change * 0.3 + (1 - risk) * 0.18)
  const bold = unfamiliar * Math.min(0.4, variety / 175) * risk
  return { artist: 1 - unfamiliar - favorite, similar: unfamiliar - bold, favorite, bold, heard: 0 }
}

export function recall(input: {
  group: Group
  gap: number
  streak: number
  manual: boolean
  forgotten: boolean
  home: number
  continuity: number
  fatigue: number
}): boolean {
  return (
    input.group === 'favorite' &&
    input.gap >= 9 &&
    input.streak === 0 &&
    !input.manual &&
    input.forgotten &&
    input.fatigue < 3 &&
    input.continuity >= 0 &&
    Math.max(input.home, input.continuity) >= 0.4
  )
}

/** A forgotten favourite resets the gap, so the recall bonus never repeats back-to-back. */
export function nextGap(gap: number, forgotten: boolean): number {
  return forgotten ? 0 : gap + 1
}

export function balance(history: Group[], target: ReturnType<typeof targets>) {
  const tail = history.slice(-39)
  const score = (group: Group) => {
    const deficit = (tail.length + 1) * target[group] - tail.filter((x) => x === group).length
    return Math.max(-22, Math.min(22, deficit * 12))
  }
  return {
    artist: score('artist'),
    similar: score('similar'),
    favorite: score('favorite'),
    bold: score('bold'),
    heard: -10
  }
}
