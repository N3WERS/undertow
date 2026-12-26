import type { Track, FlowMode } from '../../shared/types'
import type { FlowSound } from '../../shared/flowSound'
import type { FlowSettings } from '../../shared/flowSettings'
import type { LocalModel } from './learning'

export const DAY = 86400000
const variant =
  /\b(slowed|reverb|nightcore|sped\s*up|speed\s*up|8d|cover|karaoke|mashup|bootleg|remix)\b|ремикс|кавер|караоке|замедлен|ускорен|реверб/i
const noise =
  /\b(reaction|podcast|interview|tutorial|full album|hour mix)\b|реакц|обзор|разбор|подкаст|интервью/i

export function cooldown(taste: number, favorite: boolean, choices: number): number {
  return (
    DAY *
    (taste < -1 ? 60 : taste < 0 ? 24 : choices >= 2 ? 3 : favorite || taste >= 1 ? 5 : taste > 0 ? 9 : 14)
  )
}

export function similarity(a?: FlowSound, b?: FlowSound): number {
  if (!a || !b) return 0.5
  const tempo = a.bpm && b.bpm ? Math.min(1, Math.abs(a.bpm - b.bpm) / 60) : 0.5
  const pitch = a.key < 0 || b.key < 0 ? 0.5 : Math.abs(a.key - b.key)
  return 0.5 + Math.min(a.confidence ?? 1,b.confidence ?? 1) * (
    0.5 -
    (0.25 * Math.abs(a.energy - b.energy) +
      0.15 * Math.abs(a.bass - b.bass) +
      0.15 * Math.abs(a.brightness - b.brightness) +
      0.1 * Math.abs(a.dynamics - b.dynamics) +
      0.15 * Math.abs(a.rhythm - b.rhythm) +
      0.15 * tempo +
      0.05 * Math.min(1, pitch))
  )
}

export interface Candidate {
  track: Track
  known: boolean
  library: boolean
  direct: boolean
  context: boolean
  distant: boolean
  feedback: number
  artistTaste: number
  source: number
  recent: number
  affinity: number
  previous: number
  agreement: number
  relative?: number
  familiarTrack?: boolean
  reserved?: boolean
  rank: number
  fatigue: number
  sound?: FlowSound
  targetSound?: FlowSound
  sinceLibrary: number
  skippedArtist: boolean
  preferred: boolean
}
export interface Policy {
  mode: FlowMode
  tuning: FlowSettings
  novelty: number
  streak: number
  position: number
  experiments: number
}
const unit = (v: number) => Math.min(1, Math.max(0, v))
export function rank(c: Candidate, p: Policy, model: LocalModel) {
  const t = c.track
  const cfg = p.tuning
  if (noise.test(t.title) || (!cfg.versions && variant.test(t.title))) return null
  const recovery = Math.min(1, p.streak / 3)
  const novelty = unit(p.novelty / 100 + (p.mode === 'discovery' ? 0.28 : p.mode === 'familiar' ? -0.25 : 0))
  const noveltyTarget = novelty * (1 - 0.8 * recovery)
  const sound = c.sound
  const sonic = similarity(sound, c.targetSound)
  const absolute = Number.isFinite(t.plays) ? unit(Math.log10(1 + Math.max(0, t.plays!)) / 6) : 0.5
  const popularity = c.relative == null ? absolute : absolute * 0.35 + c.relative * 0.65
  const upload = t.provider === 'youtube' || t.provider === 'soundcloud'
  const suspect =
    /fan[ -]?(edit|made)|re[ -]?upload|unofficial|перезалив|любительск|lyrics|live version/i.test(t.title)
  const unsupported = upload && !c.familiarTrack && !t.official && !t.verified
  const penalty =
    unsupported && (suspect || variant.test(t.title)) ? (c.agreement || t.catalog ? 0.14 : 0.34) : 0
  const quality = unit(
    0.15 +
      (popularity - 0.5) * 0.45 +
      Number(Boolean(t.official || t.catalog)) * 0.28 +
      Number(Boolean(t.verified)) * 0.12 +
      Number(Boolean(t.album)) * 0.13 +
      Number(Boolean(t.year)) * 0.07 +
      (t.kind === 'song' ? 0.09 : 0) +
      0.18 / (1 + Math.max(0, t.catalogRank ?? c.rank) / 6) +
      Math.min(0.28, c.agreement * 0.14) -
      penalty
  )
  const linked =
    c.familiarTrack ||
    c.direct ||
    c.known ||
    c.context ||
    c.preferred ||
    c.affinity >= 0.65 ||
    c.agreement > 0 ||
    sonic > 0.78
  const experiment =
    !linked || (c.distant && !c.familiarTrack && !c.known && !c.preferred && c.agreement === 0)
  const quota = ((p.mode === 'discovery' ? 0.1 : 0.05) * cfg.variety) / 35
  if (
    experiment &&
    (p.streak >= 2 ||
      quality < 0.48 ||
      (!c.reserved && p.experiments + 1 > (p.position + 1) * Math.min(0.18, quota)))
  )
    return null
  if (
    penalty > 0 &&
    !c.known &&
    !c.preferred &&
    !c.context &&
    quality < 0.38 - (0.25 * cfg.underground) / 100 &&
    c.agreement === 0
  )
    return null
  if (p.streak >= 3 && !c.known && !c.context && !c.direct && !c.preferred) return null

  const mood = cfg.mood !== 'any' ? cfg.mood : p.mode === 'calm' || p.mode === 'energetic' ? p.mode : 'any'
  const reliability = sound?.confidence ?? 1
  const rawEnergy = sound
    ? 0.55 * sound.energy + 0.25 * sound.rhythm + 0.2 * (sound.bpm ? unit((sound.bpm - 60) / 110) : 0.5)
    : 0.5
  const energy = 0.5 + (rawEnergy-0.5)*reliability
  const hour = new Date().getHours()
  let moodFit =
    cfg.clock && mood === 'any' ? (energy - 0.5) * (hour < 6 || hour >= 22 ? -8 : hour < 12 ? 4 : 0) : 0
  const title = t.title.toLowerCase()
  if (mood === 'energetic') moodFit = (energy - 0.5) * 22 + (/dance|club|energy|workout/.test(title) ? 4 : 0)
  if (mood === 'calm') moodFit = (0.5 - energy) * 22 + (/piano|calm|acoustic|chill/.test(title) ? 4 : 0)
  if (mood === 'melancholy')
    moodFit = (0.5 - energy) * 10 + (/sad|lonely|груст|тоска|melanchol/.test(title) ? 6 : 0)
  if (mood === 'atmosphere')
    moodFit = (0.5 - (sound?.rhythm ?? 0.5)) * 10 * reliability + (/ambient|dream|atmospher|chill/.test(title) ? 6 : 0)
  const instrumental = /instrumental|без слов|инструментал|piano solo/.test(title)
  const vocals =
    cfg.vocals === 'any'
      ? 0
      : cfg.vocals === 'instrumental'
        ? instrumental
          ? 18
          : -3
        : instrumental
          ? -20
          : 0
  const lang =
    cfg.language === 'any'
      ? 0
      : /[а-яё]/i.test(title)
        ? cfg.language === 'cyrillic'
          ? 6
          : -6
        : /[a-z]/i.test(title)
          ? cfg.language === 'latin'
            ? 6
            : -6
          : 0
  const features = [
    Number(c.known),
    Number(c.direct),
    Number(c.library),
    quality - 0.5,
    c.affinity - 0.5,
    sonic - 0.5,
    energy - 0.5,
    ((sound?.bass ?? 0.5) - 0.5)*reliability,
    ((sound?.brightness ?? 0.5) - 0.5)*reliability,
    Number(variant.test(title)),
    Number(experiment),
    c.previous - 0.5,
    Number(t.provider === 'soundcloud')
  ]
  const libraryGap = Math.round(
    (p.mode === 'familiar' ? 3 : p.mode === 'discovery' ? 14 : 6) * (1 - 0.45 * recovery)
  )
  const score =
    28 +
    (popularity - 0.5) * (12 - (20 * cfg.underground) / 100) +
    (quality - 0.5) * (30 - (24 * cfg.underground) / 100) +
    c.source -
    penalty * 40 +
    (c.known ? 1 - noveltyTarget : noveltyTarget) * 15 +
    (c.direct ? 8 : 0) +
    (c.context ? 12 : 0) +
    (c.preferred ? 19 : 0) +
    (c.library ? (c.sinceLibrary >= libraryGap ? 12 : -16) : 0) +
    (cfg.recent ? c.recent * (p.mode === 'moment' ? 18 : 8) : 0) +
    (c.affinity - 0.5) * (p.mode === 'moment' ? 32 : 18) +
    (c.previous - 0.5) * (22 - (16 * cfg.variety) / 100) +
    (sonic - 0.5) * 18 +
    Math.max(-14, Math.min(12, c.feedback * 5 + c.artistTaste * 1.6)) +
    (model.predict(features) - 0.5) * 18 +
    moodFit +
    lang +
    vocals -
    c.fatigue * 4 -
    (experiment ? 8 : 0) -
    (c.skippedArtist ? 20 : 0) +
    (c.known ? recovery * 10 : 0)
  const reason = c.preferred
    ? 'По вашей реакции'
    : c.context
      ? 'По направлению запуска'
      : c.library
        ? 'Из вашей музыки'
        : c.agreement
          ? 'Совпадение нескольких подборок'
          : sonic > 0.78
            ? 'Похожее звучание'
            : c.direct
              ? 'Связь с любимым треком'
              : c.known
                ? 'Знакомый исполнитель'
                : 'Близкое направление'
  return { score, features, experiment, reason }
}
