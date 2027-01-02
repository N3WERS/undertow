import type { Track, FlowMode, FlowMoodMatch } from '../../shared/types'
import { confidenceOf, type FlowSound, type SoundField } from '../../shared/flowSound'
import { requestedMood, type FlowSettings } from '../../shared/flowSettings'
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
  const term = (field: SoundField, delta: number) =>
    (0.5 - delta) * Math.min(confidenceOf(a,field),confidenceOf(b,field))
  return 0.5 + 0.25 * term('energy', Math.abs(a.energy - b.energy)) +
    0.15 * term('bass', Math.abs(a.bass - b.bass)) +
    0.15 * term('brightness', Math.abs(a.brightness - b.brightness)) +
    0.1 * term('dynamics', Math.abs(a.dynamics - b.dynamics)) +
    0.15 * term('rhythm', Math.abs(a.rhythm - b.rhythm)) +
    0.15 * term('bpm', tempo) + 0.05 * term('key', Math.min(1, pitch))
}

export interface Candidate {
  track: Track
  anchor?: Track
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
  moodSound?: FlowSound
  targetSound?: FlowSound
  moodOverride?: 'calm' | 'energetic'
  sinceLibrary: number
  skippedArtist: boolean
  preferred: boolean
}
export interface Policy {
  modern?:boolean
  cautious?:boolean
  dates?:boolean
  mode: FlowMode
  tuning: FlowSettings
  novelty: number
  streak: number
  position: number
  experiments: number
}
const unit = (v: number) => Math.min(1, Math.max(0, v))

/** Comparable evidence for the requested axis. Unknown is neutral, never a measured match. */
export function moodEvidence(mood: FlowSettings['mood'], sound?: FlowSound) {
  if (!sound || mood === 'any') return {alignment:0, confidence:0}
  if (mood === 'melancholy') return {
    alignment: 0.5 - (sound.valence ?? 0.5),
    confidence: sound.valence == null ? 0 : sound.valenceConfidence ?? 0
  }
  const atmosphere = mood === 'atmosphere'
  const field = atmosphere ? 'dynamics' : 'energy'
  const first = (atmosphere ? 0.5 : 0.7) * confidenceOf(sound,field)
  const second = (atmosphere ? 0.5 : 0.3) * confidenceOf(sound,'rhythm')
  const confidence = first + second
  const alignment = confidence ? ((sound[field]-0.5)*first + (sound.rhythm-0.5)*second) /
    confidence * (mood === 'energetic' ? 1 : -1) : 0
  return {alignment, confidence}
}
function energyCue(text: string) {
  const upbeat = /\b(dance|club|energy|workout|rave|hardstyle|uptempo)\b|танцевальн|дискотек|драйв|рейв/.test(text)
  const soft = /\b(piano|calm|acoustic|chill|ambient|lullaby|lo-?fi)\b|акустик|акустич|колыбельн|релакс|спокойн|эмбиент/.test(text)
  return Number(upbeat) - Number(soft)
}

/** Description of a song wins over the source radio. Without either hint,
 * different moods should give the same neutral result for an unmeasured song. */
export function moodHint(t: Track, anchor: Track | undefined, mood: FlowSettings['mood'], confidence: number) {
  if (mood === 'any') return 0
  function cue(song: Track) {
    const text = (song.title + ' ' + (song.album ?? '')).toLowerCase()
    if (mood === 'melancholy') return Number(/\b(sad|lonely|melanchol\w*)\b|груст|тоска|меланхол/.test(text))
    if (mood === 'atmosphere') return Number(/\b(ambient|dream|atmospher\w*|chill)\b|эмбиент|атмосфер/.test(text))
    return energyCue(text) * (mood === 'calm' ? -1 : 1)
  }
  const explicit = cue(t)
  if (explicit) return explicit * (mood === 'melancholy' || mood === 'atmosphere' ? 8 : 7 - 6 * confidence)
  const inherited = !confidence && anchor && cue(anchor)
  return inherited ? inherited * 3 : 0
}
export function suitableTitle(t: Track, cfg: FlowSettings) {
  return !noise.test(t.title) && (cfg.versions || !variant.test(t.title))
}
export function rank(c: Candidate, p: Policy, model: LocalModel) {
  const t = c.track
  const cfg = p.tuning
  if (!suitableTitle(t, cfg)) return null
  const recovery = Math.min(1, p.streak / 3)
  const novelty = unit(p.novelty / 100 + (p.mode === 'discovery' ? 0.28 : p.mode === 'familiar' ? -0.25 : 0))
  const noveltyTarget = novelty * (1 - 0.8 * recovery)
  const sound = c.sound
  const sonic = similarity(sound, c.targetSound)
  const absolute = Number.isFinite(t.plays) ? unit(Math.log10(1 + Math.max(0, t.plays!)) / 6) : 0.5
  const popularity = c.relative == null ? absolute : absolute * 0.35 + c.relative * 0.65
  // Catalogue popularity is a small discovery prior. Keep it out of the
  // trainable quality feature, and preserve the explicit underground control.
  const support = c.feedback !== 0 || c.artistTaste !== 0 || c.familiarTrack || c.preferred
  const popularityBias = p.modern
    ? Math.min(support ? 0 : 4, 8 - 16 * cfg.underground / 100)
    : 12 - (20 * cfg.underground) / 100
  const upload = t.provider === 'youtube' || t.provider === 'soundcloud'
  const suspect =
    /fan[ -]?(edit|made)|re[ -]?upload|unofficial|перезалив|любительск|lyrics|live version/i.test(t.title)
  const unsupported = upload && !c.familiarTrack && !t.official && !t.verified
  const penalty =
    unsupported && (suspect || variant.test(t.title)) ? (c.agreement || t.catalog ? 0.14 : 0.34) : 0
  const quality = unit(
    0.15 +
      (p.modern ? 0 : (popularity - 0.5) * 0.45) +
      Number(Boolean(t.official || t.catalog)) * 0.28 +
      Number(Boolean(t.verified)) * 0.12 +
      Number(Boolean(t.album)) * 0.13 +
      Number(!p.dates && Boolean(t.year)) * 0.07 +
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
    (p.streak >= 2 || p.cautious ||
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

  const mood = c.moodOverride ?? requestedMood(cfg, p.mode)
  const evidence = moodEvidence(mood, c.moodSound ?? sound)
  // Familiarity or a recovery boost cannot outvote a confidently conflicting recording.
  const priority = !p.modern || evidence.confidence < 0.55 ? 0 :
    evidence.alignment <= -0.1 ? -1 : p.cautious && evidence.alignment >= 0.1 ? 1 : 0
  const reliability = sound?.confidence ?? 1
  const rawEnergy = sound
    ? 0.55 * sound.energy + 0.25 * sound.rhythm + 0.2 * (sound.bpm ? unit((sound.bpm - 60) / 110) : 0.5)
    : 0.5
  const energy = p.modern && sound ? 0.5 +
    0.55*(sound.energy-0.5)*confidenceOf(sound,'energy') +
    0.25*(sound.rhythm-0.5)*confidenceOf(sound,'rhythm') +
    0.2*(unit((sound.bpm-60)/110)-0.5)*confidenceOf(sound,'bpm') : 0.5 + (rawEnergy-0.5)*reliability
  const hour = new Date().getHours()
  let moodFit =
    cfg.clock && mood === 'any' ? (energy - 0.5) * (hour < 6 || hour >= 22 ? -8 : hour < 12 ? 4 : 0) : 0
  const title = t.title.toLowerCase()
  const drive = (energy - 0.5) * (c.moodOverride ? 100 : 55)
  if (mood === 'energetic') moodFit = drive
  if (mood === 'calm') moodFit = -drive
  if (mood === 'melancholy')
    moodFit = (0.5 - energy) * 18 + (0.5 - (sound?.brightness ?? 0.5)) * 14 * reliability
  if (mood === 'atmosphere')
    moodFit = (0.5 - (sound?.rhythm ?? 0.5)) * 25 * reliability
  if(p.modern) {
    // Meter energy and valence have independent reliability. A missing axis casts no vote.
    if(mood==='energetic'||mood==='calm'||mood==='atmosphere') {
      const aligned=evidence.alignment*evidence.confidence
      moodFit=aligned*(aligned < -0.22 ? 235 : 140)
    } else if(mood==='melancholy') {
      moodFit=(0.5-(sound?.valence??0.5))*(sound?.valenceConfidence??0)*124
    }
  }
  const hint = moodHint(t, c.anchor, mood, evidence.confidence)
  moodFit += hint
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
    ((sound?.bass ?? 0.5) - 0.5)*confidenceOf(sound,'bass'),
    ((sound?.brightness ?? 0.5) - 0.5)*confidenceOf(sound,'brightness'),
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
    (popularity - 0.5) * popularityBias +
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
  const confidence = mood === 'any' ? confidenceOf(sound,'energy') : evidence.confidence
  const field = mood === 'melancholy' ? 'valence' : mood === 'atmosphere' ? 'rhythm' : 'energy'
  const source = confidence ? sound?.provenance?.[field] ?? 'player' : undefined
  let moodMatch: FlowMoodMatch | undefined
  if (mood !== 'any' && moodFit > 0) {
    if (confidence >= 0.55 && evidence.alignment >= 0.1 && (source === 'player' || source === 'recording'))
      moodMatch = {mood, basis:'measured'}
    else if (confidence >= 0.1 && evidence.alignment >= 0.08 && source && source !== 'player' && source !== 'recording')
      moodMatch = {mood, basis:'related'}
    else if (hint > 0 && confidence < 0.55)
      moodMatch = {mood, basis:'metadata'}
  }
  return { score, features, experiment, reason, moodFit, priority, confidence,
    ...(moodMatch && {moodMatch}), evidence: {confidence, source} }
}
