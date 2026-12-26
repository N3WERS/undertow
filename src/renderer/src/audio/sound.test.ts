import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SOUND_PRESETS,
  applySoundPreset,
  assignDeviceProfile,
  clampSoundProfile,
  clampSoundSettings,
  defaultSoundSettings,
  currentOutput,
  describeMime,
  inferDeviceRole,
  loadSoundSettings,
  normalizeOutputDevices,
  resolveDeviceRole,
  responseFrequencies,
  soundPresetFor,
  soundPreampDb,
  soundResponseDb,
  spatialGains,
  updateProfile
} from './sound'

test('Sound 5: settings clamp, migrate and keep independent profiles', () => {
  const defaults = defaultSoundSettings()
  assert.equal(defaults.profiles.headphones.bands.length, 5)
  assert.notEqual(defaults.profiles.headphones.bands[0].q, defaults.profiles.speakers.bands[0].q)
  const migrated = clampSoundSettings({
    activeRole: 'speakers',
    outputDeviceId: 'dev-1',
    profiles: {
      headphones: { enabled: true, preamp: -99, bassBoost: 99, spatial: -1, bands: [{ frequency: 5, gain: 50, q: 40 }] },
      speakers: { enabled: false }
    },
    deviceProfiles: { 'dev-1': 'headphones', bad: 'nope' }
  })
  assert.equal(migrated.profiles.headphones.preamp, -18)
  assert.equal(migrated.profiles.headphones.bassBoost, 12)
  assert.equal(migrated.profiles.headphones.spatial, 0)
  assert.equal(migrated.profiles.headphones.bands[0].frequency, 20)
  assert.equal(migrated.profiles.headphones.bands[0].gain, 12)
  assert.equal(migrated.profiles.headphones.bands[0].q, 10)
  assert.deepEqual(migrated.deviceProfiles, { 'dev-1': 'headphones' })
  assert.equal(migrated.profiles.headphones.enabled, true)
  assert.equal(migrated.profiles.speakers.enabled, false)

  const storage = new Map<string, string>()
  const store = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) }
  } as unknown as Storage
  assert.equal(loadSoundSettings(store).activeRole, 'headphones')
  storage.set('undertow.sound.v2', JSON.stringify(migrated))
  assert.equal(loadSoundSettings(store).profiles.headphones.bassBoost, 12)
  const updated = updateProfile(migrated, 'headphones', { bassBoost: 3, spatial: 0.5 })
  assert.equal(updated.profiles.speakers.bassBoost, 0)
  assert.equal(updated.profiles.headphones.spatial, 0.5)
  assert.equal(clampSoundProfile(null, 'headphones').enabled, false)
})

test('Sound 5: real response reflects bands, bass, preamp and overload headroom', () => {
  const base = defaultSoundSettings()
  assert.deepEqual(soundResponseDb({ ...base.profiles.headphones, enabled: false }, [60, 1000]), [0, 0])
  const bassProfile = clampSoundProfile({ enabled: true, bassBoost: 8 }, 'headphones')
  assert.equal(responseFrequencies(40).length, 40)
  const bassResponse = soundResponseDb(bassProfile, [60, 1000])
  assert.ok(bassResponse[0] - bassResponse[1] > 2, 'bass shelf lifts low frequencies relative to mids')
  assert.ok(bassResponse[1] < 0, 'auto preamp reserves headroom')
  const boosted = clampSoundProfile(
    { enabled: true, bands: [{ id: 'b', type: 'peaking', frequency: 1000, gain: 12, q: 2 }], bassBoost: 4 },
    'headphones'
  )
  assert.ok(soundPreampDb(boosted) <= -12)
  assert.ok(soundResponseDb(boosted, [60, 1000]).every(Number.isFinite))
  const flat = clampSoundProfile({ enabled: true, bands: [], bassBoost: 0, preamp: -3 }, 'headphones')
  assert.equal(soundPreampDb(flat), -3)
  const coincident = clampSoundProfile(
    {
      enabled: true,
      bands: Array.from({ length: 5 }, (_, i) => ({ id: 'b' + i, type: 'peaking' as const, frequency: 1000, gain: 12, q: 2 }))
    },
    'headphones'
  )
  assert.ok(soundPreampDb(coincident) <= -58, 'coincident bands sum their real peak')
  const manual = clampSoundProfile({ ...coincident, preamp: -1 }, 'headphones')
  assert.equal(Math.round((soundPreampDb(manual) - soundPreampDb(coincident)) * 10) / 10, -1)
  assert.ok(soundResponseDb(manual, [1000]).length === 1)
})

test('Sound 5: spatial effect is neutral at zero and mono-compatible', () => {
  const zero = spatialGains(0)
  assert.ok(Math.abs(zero.ll - 1) < 1e-9 && Math.abs(zero.rr - 1) < 1e-9 && zero.lr === 0 && zero.rl === 0)
  const g = spatialGains(1)
  // Симметричное mid/side расширение: моно L=R сохраняется, боковые равны.
  assert.ok(Math.abs(g.ll - g.rr) < 1e-9)
  assert.ok(Math.abs(g.lr - g.rl) < 1e-9)
  assert.ok(Math.abs(g.ll + g.lr - 1) < 1e-9)
  assert.ok(Math.abs(g.rl + g.rr - 1) < 1e-9)
  assert.equal(Math.round(g.ll * 100), Math.round(135))
  assert.equal(clampSoundProfile({ spatial: 5 }, 'speakers').spatial, 1)
})

test('Sound 5: device identities, manual assignment and unknown labels', () => {
  const devices = normalizeOutputDevices([
    { deviceId: 'default', label: '', kind: 'audiooutput' },
    { deviceId: 'hp1', label: 'Наушники HyperX', kind: 'audiooutput' },
    { deviceId: 'sp1', label: 'Динамики (Realtek)', kind: 'audiooutput' },
    { deviceId: 'mic', label: 'Микрофон', kind: 'audioinput' },
    { deviceId: 'hp1', label: 'Дубль', kind: 'audiooutput' },
    { deviceId: 'raw', label: 'Unknown USB', kind: 'audiooutput' }
  ])
  assert.deepEqual(devices.map((d) => d.deviceId), ['default', 'hp1', 'sp1', 'raw'])
  assert.equal(devices[0].label, 'Системное устройство')
  assert.equal(inferDeviceRole('AirPods Pro'), 'headphones')
  assert.equal(inferDeviceRole('Studio Monitors'), 'speakers')
  assert.equal(inferDeviceRole('USB Audio DAC'), null)
  let settings = defaultSoundSettings()
  assert.equal(resolveDeviceRole('hp1', devices, settings).role, 'headphones')
  assert.equal(resolveDeviceRole('hp1', devices, settings).source, 'auto')
  assert.equal(resolveDeviceRole('raw', devices, settings).source, 'fallback')
  settings = assignDeviceProfile(settings, 'raw', 'speakers')
  assert.equal(resolveDeviceRole('raw', devices, settings).source, 'manual')
  assert.equal(resolveDeviceRole('raw', devices, settings).role, 'speakers')
  settings = assignDeviceProfile(settings, 'hp1', 'speakers')
  assert.equal(resolveDeviceRole('hp1', devices, settings).role, 'speakers')
  settings = assignDeviceProfile(settings, 'hp1', null)
  assert.equal(resolveDeviceRole('hp1', devices, settings).role, 'headphones')
  assert.equal(resolveDeviceRole('missing', [], settings).source, 'fallback')
  // Физический id системного выхода переключает привязку в обе стороны.
  const endpoints = normalizeOutputDevices([
    { deviceId: 'win-hp', label: 'Headphones (Realtek)', kind: 'audiooutput' },
    { deviceId: 'win-sp', label: 'Speakers (Realtek)', kind: 'audiooutput' }
  ])
  settings = assignDeviceProfile(settings, 'win-hp', 'speakers')
  settings = assignDeviceProfile(settings, 'win-sp', 'headphones')
  assert.equal(resolveDeviceRole('win-hp', endpoints, settings).role, 'speakers')
  assert.equal(resolveDeviceRole('win-sp', endpoints, settings).role, 'headphones')
  assert.equal(resolveDeviceRole('win-hp', endpoints, settings).source, 'manual')
})

test('Sound 5: codec description never invents unknown codec or sample rate', () => {
  assert.deepEqual(describeMime('audio/mpeg'), { container: 'MP3', codec: 'MP3' })
  assert.deepEqual(describeMime('audio/mp4'), { container: 'MP4', codec: null })
  assert.deepEqual(describeMime('audio/webm'), { container: 'WebM', codec: null })
  assert.deepEqual(describeMime('audio/wav'), { container: 'WAV', codec: null })
  assert.deepEqual(describeMime('application/vnd.apple.mpegurl'), { container: 'HLS', codec: null })
  assert.deepEqual(describeMime('audio/mp4; codecs="mp4a.40.2"'), { container: 'MP4', codec: 'AAC' })
  assert.deepEqual(describeMime('audio/webm; codecs="opus"'), { container: 'WebM', codec: 'Opus' })
  assert.deepEqual(describeMime('audio/ogg; codecs="flac"'), { container: 'Ogg', codec: 'FLAC' })
  assert.deepEqual(describeMime('audio/webm', 'audio'), { container: 'WebM', codec: null })
  assert.deepEqual(describeMime('audio/mp4', 'mp4a.40.2'), { container: 'MP4', codec: 'AAC' })
  assert.deepEqual(describeMime(''), { container: null, codec: null })
})


test('Sound 5: use the applied sink, including hidden Windows devices and failed switches', () => {
  const devices = normalizeOutputDevices([{ deviceId: 'usb', label: 'Headphones', kind: 'audiooutput' }])
  const hp = { id: 'win-hp', name: '' }
  const sp = { id: 'win-sp', name: '' }
  const settings = { ...defaultSoundSettings(), outputDeviceId: 'usb' }
  settings.deviceProfiles = { 'win-hp': 'headphones', 'win-sp': 'speakers' }
  const system = { appliedDeviceId: '', state: 'running' }
  assert.equal(currentOutput([], sp, settings, system).role, 'speakers')
  assert.equal(currentOutput([], hp, settings, system).role, 'headphones')
  assert.equal(currentOutput(devices, sp, settings).role, 'headphones')
  assert.equal(currentOutput(devices, sp, settings, system).role, 'speakers')
  assert.equal(currentOutput(devices, sp, settings, { ...system, appliedDeviceId: 'usb' }).role, 'headphones')
  assert.equal(settings.outputDeviceId, 'usb')
})

test('Sound 5: presets from the removed equalizer apply to the profile', () => {
  const defaults = defaultSoundSettings()
  const hp = defaults.profiles.headphones
  assert.equal(SOUND_PRESETS.length, 5)
  assert.equal(soundPresetFor(hp)?.id, 'flat', 'нейтральный профиль — пресет «Ровно»')
  const bass = SOUND_PRESETS.find((p) => p.id === 'bass')!
  const next = applySoundPreset(hp, bass)
  assert.equal(next.enabled, true, 'применение пресета включает профиль')
  assert.deepEqual(next.bands.map((b) => b.gain), bass.gains)
  assert.equal(next.bassBoost, bass.bassBoost)
  assert.equal(soundPresetFor(next)?.id, 'bass')
  for (const preset of SOUND_PRESETS) {
    const applied = applySoundPreset(hp, preset)
    assert.equal(soundPresetFor(applied)?.id, preset.id, `пресет ${preset.id} узнаётся обратно`)
    assert.equal(applied.bands[0].frequency, hp.bands[0].frequency, 'пресет не меняет частоты полос')
  }
  const speakers = defaults.profiles.speakers
  assert.deepEqual(applySoundPreset(speakers, bass).bands.map((b) => b.frequency), speakers.bands.map((b) => b.frequency))
})
