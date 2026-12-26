/**
 * «Идеальный звук»: параметрические полосы, мягкий бас, пространство и профили
 * наушников/колонок. Чистая математика без DOM — её проверяют тесты.
 */
export type ProfileRole = 'headphones' | 'speakers'
export type SoundBandType = 'peaking' | 'lowshelf' | 'highshelf'

export interface SoundBand {
  id: string
  type: SoundBandType
  frequency: number
  gain: number
  q: number
}

export interface SoundProfile {
  enabled: boolean
  preamp: number
  bands: SoundBand[]
  /** мягкое усиление баса, дБ: 0…12 */
  bassBoost: number
  /** пространственный эффект: 0 — нейтрально, 1 — максимум */
  spatial: number
}

export interface SoundSettings {
  version: 2
  activeRole: ProfileRole
  profiles: Record<ProfileRole, SoundProfile>
  /** ручное назначение профиля реальному устройству вывода */
  deviceProfiles: Record<string, ProfileRole>
  /** выбранное устройство вывода; пустая строка — системное по умолчанию */
  outputDeviceId: string
}

export interface OutputDeviceInfo {
  deviceId: string
  label: string
  isDefault: boolean
}

const BAND_IDS = ['low', 'low-mid', 'mid', 'presence', 'air'] as const
const DEFAULT_FREQS = [60, 250, 1000, 4000, 12000]

function defaultProfile(kind: ProfileRole): SoundProfile {
  const freqs = kind === 'speakers' ? [80, 300, 1100, 4200, 12000] : DEFAULT_FREQS
  return {
    enabled: false,
    preamp: 0,
    bands: BAND_IDS.map((id, i) => ({
      id,
      type: 'peaking',
      frequency: freqs[i],
      gain: 0,
      q: kind === 'speakers' ? 0.9 : 1.1
    })),
    bassBoost: 0,
    spatial: 0
  }
}

export function defaultSoundSettings(): SoundSettings {
  return {
    version: 2,
    activeRole: 'headphones',
    profiles: {
      headphones: defaultProfile('headphones'),
      speakers: defaultProfile('speakers')
    },
    deviceProfiles: {},
    outputDeviceId: ''
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const finite = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback

export function clampSoundBand(input: Partial<SoundBand> | null | undefined, i: number): SoundBand {
  const type: SoundBandType =
    input?.type === 'lowshelf' || input?.type === 'highshelf' ? input.type : 'peaking'
  return {
    id: typeof input?.id === 'string' && input.id ? input.id.slice(0, 40) : BAND_IDS[i] ?? 'b' + i,
    type,
    frequency: Math.round(clamp(finite(input?.frequency, DEFAULT_FREQS[i] ?? 1000), 20, 20000)),
    gain: Math.round(clamp(finite(input?.gain, 0), -12, 12) * 10) / 10,
    q: Math.round(clamp(finite(input?.q, 1), 0.2, 10) * 100) / 100
  }
}

export function clampSoundProfile(input: Partial<SoundProfile> | null | undefined, kind: ProfileRole): SoundProfile {
  const base = defaultProfile(kind)
  const bands = Array.isArray(input?.bands) ? input.bands : []
  return {
    enabled: Boolean(input?.enabled),
    preamp: Math.round(clamp(finite(input?.preamp, 0), -18, 0)),
    bands: BAND_IDS.map((_, i) => clampSoundBand(bands[i] ?? base.bands[i], i)),
    bassBoost: Math.round(clamp(finite(input?.bassBoost, 0), 0, 12) * 10) / 10,
    spatial: Math.round(clamp(finite(input?.spatial, 0), 0, 1) * 100) / 100
  }
}

/** Пресеты «Идеального звука» (перенесены из удалённого эквалайзера):
 * раскладка по пяти полосам профиля (низ → воздух) и мягкий бас. */
export interface SoundPreset {
  id: string
  label: string
  gains: number[]
  bassBoost: number
}

export const SOUND_PRESETS: SoundPreset[] = [
  { id: 'flat', label: 'Ровно', gains: [0, 0, 0, 0, 0], bassBoost: 0 },
  { id: 'bass', label: 'Бас', gains: [6, 1, 0, 0, 1], bassBoost: 3 },
  { id: 'vocal', label: 'Вокал', gains: [-2, 0, 4, 2, -1], bassBoost: 0 },
  { id: 'rock', label: 'Рок', gains: [4, -1, 1, 3, 4], bassBoost: 1 },
  { id: 'electronic', label: 'Электроника', gains: [5, 0, 1, 4, 4], bassBoost: 2 }
]

/** Пресет, точно совпадающий с текущими усилениями полос и басом профиля. */
export function soundPresetFor(profile: SoundProfile): SoundPreset | null {
  return (
    SOUND_PRESETS.find(
      (preset) =>
        preset.bassBoost === profile.bassBoost &&
        preset.gains.every((gain, i) => gain === (profile.bands[i]?.gain ?? 0))
    ) ?? null
  )
}

/** Применить пресет к профилю: включает профиль, задаёт полосы и мягкий бас. */
export function applySoundPreset(profile: SoundProfile, preset: SoundPreset): SoundProfile {
  return clampSoundProfile(
    {
      ...profile,
      enabled: true,
      bassBoost: preset.bassBoost,
      bands: profile.bands.map((band, i) => ({ ...band, gain: preset.gains[i] ?? 0 }))
    },
    'headphones'
  )
}

export function clampSoundSettings(input: unknown): SoundSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<SoundSettings>
  const roles: ProfileRole[] = ['headphones', 'speakers']
  const profiles = {} as Record<ProfileRole, SoundProfile>
  for (const role of roles) profiles[role] = clampSoundProfile(raw.profiles?.[role], role)
  const deviceProfiles: Record<string, ProfileRole> = {}
  if (raw.deviceProfiles && typeof raw.deviceProfiles === 'object') {
    for (const [id, role] of Object.entries(raw.deviceProfiles).slice(0, 100)) {
      if (typeof id === 'string' && id && (role === 'headphones' || role === 'speakers')) deviceProfiles[id.slice(0, 500)] = role
    }
  }
  return {
    version: 2,
    activeRole: raw.activeRole === 'speakers' ? 'speakers' : raw.activeRole === 'headphones' ? 'headphones' : 'headphones',
    profiles,
    deviceProfiles,
    outputDeviceId: typeof raw.outputDeviceId === 'string' ? raw.outputDeviceId.slice(0, 200) : ''
  }
}

export function loadSoundSettings(storage?: Pick<Storage, 'getItem'>): SoundSettings {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return defaultSoundSettings()
    const raw = store.getItem('undertow.sound.v2')
    return raw ? clampSoundSettings(JSON.parse(raw)) : defaultSoundSettings()
  } catch {
    return defaultSoundSettings()
  }
}

export function saveSoundSettings(value: SoundSettings, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    if (store) store.setItem('undertow.sound.v2', JSON.stringify(clampSoundSettings(value)))
  } catch {
    /* приватный режим или переполненное хранилище */
  }
}

export function updateProfile(
  settings: SoundSettings,
  role: ProfileRole,
  patch: Partial<SoundProfile>
): SoundSettings {
  return {
    ...settings,
    profiles: {
      ...settings.profiles,
      [role]: clampSoundProfile({ ...settings.profiles[role], ...patch }, role)
    }
  }
}

type Coeff = { b0: number; b1: number; b2: number; a0: number; a1: number; a2: number }

function peakingCoeff(freq: number, gainDb: number, q: number, sr: number): Coeff {
  const A = Math.pow(10, gainDb / 40)
  const w0 = (2 * Math.PI * clamp(freq, 20, sr * 0.49)) / sr
  const alpha = Math.sin(w0) / (2 * Math.max(0.05, q))
  const cos = Math.cos(w0)
  return {
    b0: 1 + alpha * A,
    b1: -2 * cos,
    b2: 1 - alpha * A,
    a0: 1 + alpha / A,
    a1: -2 * cos,
    a2: 1 - alpha / A
  }
}

function shelfCoeff(type: 'lowshelf' | 'highshelf', freq: number, gainDb: number, sr: number): Coeff {
  const A = Math.pow(10, gainDb / 40)
  const w0 = (2 * Math.PI * clamp(freq, 20, sr * 0.49)) / sr
  const cos = Math.cos(w0)
  const sin = Math.sin(w0)
  const k = 2 * Math.sqrt(A) * (sin / 2) * Math.sqrt(2)
  if (type === 'lowshelf') {
    return {
      b0: A * (A + 1 - (A - 1) * cos + k),
      b1: 2 * A * (A - 1 - (A + 1) * cos),
      b2: A * (A + 1 - (A - 1) * cos - k),
      a0: A + 1 + (A - 1) * cos + k,
      a1: -2 * (A - 1 + (A + 1) * cos),
      a2: A + 1 + (A - 1) * cos - k
    }
  }
  return {
    b0: A * (A + 1 + (A - 1) * cos + k),
    b1: -2 * A * (A - 1 + (A + 1) * cos),
    b2: A * (A + 1 + (A - 1) * cos - k),
    a0: A + 1 - (A - 1) * cos + k,
    a1: 2 * (A - 1 - (A + 1) * cos),
    a2: A + 1 - (A - 1) * cos - k
  }
}

/** Коэффициенты одни и те же для всех точек кривой. */
function responseAt(profile: SoundProfile, sampleRate: number) {
  const filters = profile.bands.filter(b => b.gain !== 0).map(b =>
    b.type === 'peaking'
      ? peakingCoeff(b.frequency, b.gain, b.q, sampleRate)
      : shelfCoeff(b.type, b.frequency, b.gain, sampleRate)
  )
  if (profile.bassBoost) filters.push(shelfCoeff('lowshelf', 100, profile.bassBoost, sampleRate))
  return (frequency: number) => filters.reduce((sum, filter) =>
    sum + biquadResponseDb(filter, frequency, sampleRate), 0)
}

export function responsePeakDb(profile: SoundProfile, sampleRate = 48000): number {
  const response = responseAt(profile, sampleRate)
  const freqs = [0, ...responseFrequencies(321), sampleRate / 2]
  for (const band of profile.bands) {
    for (const ratio of [0.9, 1, 1.1]) freqs.push(band.frequency * ratio)
  }
  let peak = 0
  for (const freq of freqs) if (freq < sampleRate / 2 + 1) peak = Math.max(peak, response(freq))
  return peak
}

/** Автоматический запас от суммарного пика (включая совпавшие полосы), баса и расширения. */
export function soundAutoTrimDb(profile: SoundProfile, sampleRate = 48000): number {
  if (!profile.enabled) return 0
  const peak = Math.max(0, responsePeakDb(profile, sampleRate))
  const spatial = 20 * Math.log10(1 + 0.7 * profile.spatial)
  return -Math.min(120, Math.ceil((peak + spatial) * 10) / 10)
}

/** Итоговый trim: автоматический запас плюс дополнительный ручной preamp. */
export function soundPreampDb(profile: SoundProfile, sampleRate = 48000): number {
  if (!profile.enabled) return 0
  return Math.round((soundAutoTrimDb(profile, sampleRate) + profile.preamp) * 10) / 10
}

export function spatialGains(spatial: number): { ll: number; lr: number; rl: number; rr: number } {
  const k = clamp(finite(spatial, 0), 0, 1) * 0.35
  // Симметричное расширение mid/side: L' = L + k(L-R), R' = R + k(R-L).
  // Для моно L=R обе строки дают тождественное преобразование.
  return { ll: 1 + k, lr: -k, rl: -k, rr: 1 + k }
}

export function biquadResponseDb(c: Coeff, freq: number, sr = 48000): number {
  const w = (2 * Math.PI * freq) / sr
  const cos1 = Math.cos(w)
  const sin1 = Math.sin(w)
  const cos2 = Math.cos(2 * w)
  const sin2 = Math.sin(2 * w)
  const nRe = c.b0 + c.b1 * cos1 + c.b2 * cos2
  const nIm = c.b1 * sin1 + c.b2 * sin2
  const dRe = c.a0 + c.a1 * cos1 + c.a2 * cos2
  const dIm = c.a1 * sin1 + c.a2 * sin2
  const mag = Math.sqrt((nRe * nRe + nIm * nIm) / Math.max(1e-20, dRe * dRe + dIm * dIm))
  return 20 * Math.log10(Math.max(mag, 1e-6))
}

/** Суммарная АЧХ профиля (полосы + бас + auto/manual trim), дБ на каждой частоте. */
export function soundResponseDb(
  profile: SoundProfile,
  freqs: readonly number[],
  sampleRate = 48000
): number[] {
  if (!profile.enabled) return freqs.map(() => 0)
  const trim = soundPreampDb(profile, sampleRate)
  const response = responseAt(profile, sampleRate)
  return freqs.map((freq) => Math.round((trim + response(freq)) * 100) / 100)
}

/** Логарифмическая сетка частот для графика. */
export function responseFrequencies(count = 80): number[] {
  const n = Math.max(2, Math.round(count))
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(20 * Math.pow(1000, i / (n - 1)))
  return out
}

export function describeMime(mime: string | null | undefined, reportedCodec?: string) {
  const raw = String(mime ?? '').trim()
  const type = raw.split(';')[0].trim().toLowerCase()
  const embedded = /codecs?\s*=\s*"?([^";,]+)/i.exec(raw)?.[1]
  const token = (reportedCodec || embedded || '').trim().toLowerCase()
  const codecs: Record<string, string> = {
    opus: 'Opus', vorbis: 'Vorbis', mp3: 'MP3', flac: 'FLAC', aac: 'AAC',
    alac: 'ALAC', pcm: 'PCM', lpcm: 'PCM'
  }
  const codec = /^mp4a\.40\.(2|5|29|42)$/.test(token) ? 'AAC'
    : Object.hasOwn(codecs, token) ? codecs[token]
    : /^[a-z0-9._-]{1,40}$/.test(token) && !['audio', 'none', 'na', 'unknown'].includes(token) ? token : null
  const formats: Record<string, string> = {
    'audio/webm': 'WebM', 'audio/mp4': 'MP4', 'audio/m4a': 'MP4', 'audio/x-m4a': 'MP4',
    'audio/wav': 'WAV', 'audio/x-wav': 'WAV', 'audio/ogg': 'Ogg', 'audio/aac': 'AAC',
    'audio/mpeg': 'MP3', 'audio/mp3': 'MP3', 'audio/flac': 'FLAC', 'audio/x-flac': 'FLAC'
  }
  const container = type.includes('mpegurl') ? 'HLS' : Object.hasOwn(formats, type) ? formats[type]
    : /^audio\/[a-z0-9.+-]{1,30}$/.test(type) ? type.slice(6) : null
  return { container, codec: codec ?? (['FLAC', 'AAC', 'MP3'].includes(container ?? '') ? container : null) }
}
/* --------------------------- устройства вывода --------------------------- */

export function normalizeOutputDevices(
  raw: { deviceId?: unknown; label?: unknown; kind?: unknown }[] | null | undefined
): OutputDeviceInfo[] {
  const list = Array.isArray(raw) ? raw : []
  const out: OutputDeviceInfo[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || item.kind !== 'audiooutput') continue
    const deviceId = typeof item.deviceId === 'string' && item.deviceId ? item.deviceId.slice(0, 200) : ''
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 160) : ''
    out.push({
      deviceId,
      label: label || (deviceId === 'default' ? 'Системное устройство' : 'Устройство вывода'),
      isDefault: deviceId === 'default'
    })
  }
  return out
}

const HEADPHONE_RE = /наушник|гарнитур|headphone|headset|airpods|earpods|earbud|buds|iems?|вкладыш/i
const SPEAKER_RE = /колонк|динамик|speaker|monitor|саундбар|soundbar|телевизор|tv\b/i

export function inferDeviceRole(label: string): ProfileRole | null {
  const text = String(label ?? '')
  if (!text.trim()) return null
  if (HEADPHONE_RE.test(text)) return 'headphones'
  if (SPEAKER_RE.test(text)) return 'speakers'
  return null
}

export function resolveDeviceRole(
  deviceId: string,
  devices: OutputDeviceInfo[],
  settings: SoundSettings
): { role: ProfileRole; source: 'manual' | 'auto' | 'fallback'; device: OutputDeviceInfo | null } {
  const id = deviceId || 'default'
  const device = devices.find((d) => d.deviceId === id) ?? null
  const manual = Object.hasOwn(settings.deviceProfiles, id) ? settings.deviceProfiles[id] : undefined
  if (manual) return { role: manual, source: 'manual', device }
  const inferred = device ? inferDeviceRole(device.label) : null
  if (inferred) return { role: inferred, source: 'auto', device }
  return { role: settings.activeRole, source: 'fallback', device }
}

/** До запуска контекста берём доступный предпочитаемый выход. После запуска
 * выбираем по фактическому выходу, включая откат на системное устройство. */
export function currentOutput(
  devices: OutputDeviceInfo[],
  system: { id: string; name: string },
  settings: SoundSettings,
  output?: { state: string | null; appliedDeviceId: string } | null
) {
  const preferred = devices.find(d => d.deviceId === settings.outputDeviceId && !d.isDefault)
  const applied = output?.state ? output.appliedDeviceId : preferred?.deviceId
  const browser = devices.find(d => d.isDefault)
  const label = system.name || browser?.label || 'Системное устройство'
  const systemKey = system.id || (label !== 'Системное устройство' ? 'label:' + label : '')
  const device = applied
    ? devices.find(d => d.deviceId === applied) ?? { deviceId: applied, label: 'Выбранное устройство', isDefault: false }
    : { deviceId: systemKey, label, isDefault: true }
  const resolution = device.deviceId
    ? resolveDeviceRole(device.deviceId, [device], settings)
    : { role: settings.activeRole, source: 'fallback' as const }
  return { ...resolution, device, preferred }
}

export function assignDeviceProfile(
  settings: SoundSettings,
  deviceId: string,
  role: ProfileRole | null
): SoundSettings {
  if (!deviceId) return { ...settings, activeRole: role ?? settings.activeRole }
  const id = deviceId
  const next = { ...settings.deviceProfiles }
  if (role) next[id] = role
  else delete next[id]
  return { ...settings, deviceProfiles: next, activeRole: role ?? settings.activeRole }
}
