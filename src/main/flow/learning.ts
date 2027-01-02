import { soundFields, confidenceOf, type FlowSound } from '../../shared/flowSound'
import type { FlowDiagnostics } from '../../shared/flowSettings'

export function diagnostics(): FlowDiagnostics {
  return {
    starts: 0,
    early: 0,
    streak: 0,
    completed: 0,
    seconds: 0,
    likes: 0,
    newLikes: 0,
    replays: 0,
    samples: 0,
    windows: []
  }
}

export function record(
  d: FlowDiagnostics,
  event: 'start' | 'early' | 'completed' | 'partial',
  seconds = 0
): void {
  if (event === 'start') d.starts++
  const index = Math.max(0, Math.floor((d.starts - 1) / 20))
  const window = (d.windows[index] ??= { starts: 0, early: 0 })
  if (event === 'start') {
    window.starts++
    return
  }
  d.seconds += Math.round(seconds)
  if (event === 'completed') d.completed++
  if (event === 'early') {
    d.streak++
    d.early++
    window.early++
  } else d.streak = 0
}

export function validSound(input: unknown): input is FlowSound {
  const x = input as FlowSound
  return Boolean(
    x &&
      (!x.reliability || soundFields.every(k => {
        const n = x.reliability?.[k]
        return n === undefined || (Number.isFinite(n) && n >= 0 && n <= 1)
      })) &&
      [x.energy, x.bass, x.brightness, x.rhythm, x.dynamics].every(
        (n) => Number.isFinite(n) && n >= 0 && n <= 1
      ) &&
      [x.valence,x.valenceConfidence].every(n=>n===undefined||Number.isFinite(n)&&n>=0&&n<=1) &&
      (x.confidence === undefined || (Number.isFinite(x.confidence) && x.confidence >= 0 && x.confidence <= 1)) &&
      Number.isInteger(x.key) &&
      x.key >= -1 &&
      x.key <= 11 &&
      Number.isFinite(x.bpm) &&
      x.bpm >= 0 &&
      x.bpm <= 300
  )
}

interface Origin {
  discoveredAt?: number
  features: number[]
  anchor?: string
  source?: string
}
interface Exposure {
  at: number
  plays: number
  cooling: number
}
interface Discovery {
  at: number
  returned?: boolean
}

const day = 86400000
function faded(x: Exposure | undefined, now: number) {
  const scale = x ? 2 ** (Math.min(0, x.at - now) / (7 * day)) : 0
  return { at: now, plays: (x?.plays ?? 0) * scale, cooling: (x?.cooling ?? 0) * scale }
}

export interface ModelData {
  origins: [string, Origin][]
  discoveries?: [string, Discovery][]
  exposure: [string, Exposure][]
  weights: number[]
  examples: number
  sounds: [string, FlowSound][]
  heard: [string, number][]
  choices: [string, number][]
}

function bounded<T>(map: Map<string, T>, id: string, value: T, max: number): void {
  map.delete(id)
  map.set(id, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}

/** Online logistic regression. Only actual feedback updates weights. */
export class LocalModel {
  origins = new Map<string, Origin>()
  discoveries = new Map<string, Discovery>()
  exposure = new Map<string, Exposure>()
  weights: number[] = []
  examples = 0
  sounds = new Map<string, FlowSound>()
  heard = new Map<string, number>()
  choices = new Map<string, number>()
  constructor(data?: Partial<ModelData>) {
    if (!data) return
    if (Array.isArray(data.origins))
      for (const pair of data.origins.slice(-3000)) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue
        const x = pair[1]
        if (
          Array.isArray(x?.features) &&
          x.features.length <= 32 &&
          x.features.every(Number.isFinite) &&
          (x.anchor === undefined || typeof x.anchor === 'string') &&
          (x.source === undefined || typeof x.source === 'string')
        )
          this.origins.set(pair[0], x)
      }
    for (const [key,x] of this.origins)
      if (x.discoveredAt && Number.isFinite(x.discoveredAt)) this.discoveries.set(key,{at:x.discoveredAt})
    if (Array.isArray(data.discoveries))
      for (const pair of data.discoveries.slice(-3000)) {
        if (!Array.isArray(pair) || typeof pair[0]!=='string' || !Number.isFinite(pair[1]?.at)) continue
        bounded(this.discoveries,pair[0],{at:pair[1].at,returned:pair[1].returned===true},3000)
      }
    if (Array.isArray(data.exposure))
      for (const pair of data.exposure.slice(-8000)) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue
        const x = pair[1]
        if (x && [x.at, x.plays, x.cooling].every(Number.isFinite)) this.exposure.set(pair[0], x)
      }
    if (Array.isArray(data.weights) && data.weights.every(Number.isFinite))
      this.weights = data.weights.slice(0, 32)
    this.examples = Number.isSafeInteger(data.examples) ? Number(data.examples) : 0
    if (Array.isArray(data.sounds))
      for (const pair of data.sounds.slice(-3000)) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && validSound(pair[1]))
          this.sounds.set(pair[0], pair[1])
      }
    for (const field of ['choices', 'heard'] as const) {
      const pairs = data[field]
      if (Array.isArray(pairs))
        for (const p of pairs.slice(-6000)) {
          if (Array.isArray(p) && typeof p[0] === 'string' && Number.isFinite(p[1]))
            this[field].set(p[0], p[1])
        }
    }
  }
  save(): ModelData {
    return {
      origins: [...this.origins],
      discoveries: [...this.discoveries],
      exposure: [...this.exposure],
      weights: [...this.weights],
      examples: this.examples,
      sounds: [...this.sounds],
      heard: [...this.heard],
      choices: [...this.choices]
    }
  }
  sound(id: string, x: FlowSound): void {
    if (!validSound(x)) return
    const old = this.sounds.get(id)
    const merged = {...x, reliability:{...x.reliability}, provenance:{...x.provenance}}
    for (const field of soundFields) {
      if (old && confidenceOf(old,field) > confidenceOf(x,field)) {
        Object.assign(merged, {[field]:old[field]})
        merged.reliability[field] = confidenceOf(old,field)
        if (field === 'valence') merged.valenceConfidence = old.valenceConfidence
        merged.provenance[field] = old.provenance?.[field] ?? 'player'
      } else if (confidenceOf(x,field)) {
        merged.reliability[field] = confidenceOf(x,field)
        merged.provenance[field] = x.provenance?.[field] ?? 'player'
      }
    }
    if (old) merged.confidence = Math.max(old.confidence ?? 1, x.confidence ?? 1)
    bounded(this.sounds, id, merged, 3000)
  }
  hear(key: string): void {
    bounded(this.heard, key, Date.now(), 6000)
  }
  discover(key: string, origin: Origin) {
    if (this.heard.has(key) || this.origins.has(key) || this.discoveries.has(key)) return
    const at = Date.now()
    bounded(this.origins, key, {...origin,discoveredAt:at}, 3000)
    bounded(this.discoveries,key,{at},3000)
  }
  // The first deliberate replay consumes training features. The return window
  // is independent and survives both an early replay and a restart.
  delayedReturn(key:string, now=Date.now()) {
    const hit = this.discoveries.get(key)
    if (!hit || hit.returned || now-hit.at<2*day || now-hit.at>7*day) return false
    hit.returned = true
    return true
  }
  revisit(key: string) {
    const origin = this.origins.get(key)
    this.origins.delete(key)
    return origin
  }
  update(key: string, artist: string, event: 'start' | 'manual' | 'good' | 'skip', now = Date.now()) {
    for (const id of ['t:' + key, ...(artist ? ['a:' + artist] : [])]) {
      const x = faded(this.exposure.get(id), now)
      if (event === 'start') x.plays++
      if (event === 'manual') {
        x.plays = Math.max(0, x.plays - 0.8)
        x.cooling *= 0.4
      }
      if (event === 'skip') x.cooling = Math.min(4, x.cooling + 1)
      if (event === 'good') x.cooling *= 0.5
      bounded(this.exposure, id, x, 8000)
    }
  }
  fatigue(key: string, artist: string, now = Date.now()) {
    const t = faded(this.exposure.get('t:' + key), now)
    const a = faded(this.exposure.get('a:' + artist), now)
    return Math.min(
      32,
      Math.max(0, t.plays - 1) * 6 + Math.max(0, a.plays - 3) * 1.6 + t.cooling * 8 + a.cooling * 2
    )
  }
  choose(id: string): void {
    bounded(this.choices, id, Math.min(10, (this.choices.get(id) ?? 0) + 1), 3000)
  }
  predict(features: number[]): number {
    const z = features.reduce((sum, x, i) => sum + x * (this.weights[i] ?? 0), 0)
    return 1 / (1 + Math.exp(-z))
  }
  train(features: number[], target: number, strength = 1): void {
    if (!features.length || !features.every(Number.isFinite)) return
    const delta = (target - this.predict(features)) * 0.09 * strength
    this.weights = features.map((x, i) =>
      Math.min(1.5, Math.max(-1.5, (this.weights[i] ?? 0) * 0.998 + delta * x))
    )
    this.examples++
  }
}
