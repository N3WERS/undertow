import { memo } from 'react'
import type { AudioInfo } from '../../../shared/types'
import {
  SOUND_PRESETS,
  applySoundPreset,
  assignDeviceProfile,
  updateProfile,
  defaultSoundSettings,
  currentOutput,
  responseFrequencies,
  soundPreampDb,
  soundPresetFor,
  soundResponseDb,
  type OutputDeviceInfo,
  type ProfileRole,
  type SoundBand,
  type SoundProfile,
  type SoundSettings
} from '../audio/sound'

interface Props {
  sound: SoundSettings
  onSound: (next: SoundSettings) => void
  devices: OutputDeviceInfo[]
  outputDeviceId: string
  onOutputDevice: (id: string) => void
  deviceSupported: boolean
  audioInfo: AudioInfo | null
  defaultOutput: { id: string; name: string }
}

const ROLE_LABEL: Record<ProfileRole, string> = {
  headphones: 'Наушники',
  speakers: 'Колонки'
}

function sliderToFreq(v: number): number {
  return Math.round(20 * Math.pow(1000, Math.max(0, Math.min(1000, v)) / 1000))
}

function freqToSlider(hz: number): number {
  return Math.round((Math.log(Math.max(20, Math.min(20000, hz)) / 20) / Math.log(1000)) * 1000)
}

function BandRow({
  band,
  index,
  disabled,
  onChange
}: {
  band: SoundBand
  index: number
  disabled: boolean
  onChange: (patch: Partial<SoundBand>) => void
}) {
  const name = ['Низ', 'Низ-середина', 'Середина', 'Разборчивость', 'Воздух'][index] ?? `Полоса ${index + 1}`
  return (
    <div className="sound-band">
      <div className="sound-band-head">
        <b>{name}</b>
        <span>{band.frequency} Гц</span>
        <span>{band.gain > 0 ? '+' : ''}{band.gain} дБ</span>
        <span>Q {band.q}</span>
      </div>
      <label>
        <span>Частота</span>
        <input className="ui-slider"
          type="range"
          min={0}
          max={1000}
          step={1}
          value={freqToSlider(band.frequency)}
          aria-valuetext={band.frequency + ' Гц'}
          disabled={disabled}
          aria-label={`${name}: частота, Гц`}
          onChange={(e) => onChange({ frequency: sliderToFreq(Number(e.target.value)) })}
        />
      </label>
      <label>
        <span>Усиление</span>
        <input className="ui-slider"
          type="range"
          min={-12}
          max={12}
          step={0.5}
          value={band.gain}
          disabled={disabled}
          aria-label={`${name}: усиление, дБ`}
          onChange={(e) => onChange({ gain: Number(e.target.value) })}
        />
      </label>
      <label>
        <span>Добротность Q</span>
        <input className="ui-slider"
          type="range"
          min={0.2}
          max={10}
          step={0.05}
          value={band.q}
          disabled={disabled}
          aria-label={`${name}: добротность`}
          onChange={(e) => onChange({ q: Number(e.target.value) })}
        />
      </label>
    </div>
  )
}

const Graph = memo(function Graph({ profile, sampleRate }: { profile: SoundProfile; sampleRate: number }) {
  const upper = Math.min(20000, sampleRate * 0.49)
  const centers = profile.bands.map(b => Math.min(b.frequency, upper))
  const freqs = [...responseFrequencies(420).filter(f => f < upper), ...centers, upper].sort((a, b) => a - b)
  const values = soundResponseDb(profile, freqs, sampleRate)
  const width = 560
  const height = 142
  const padX = 20
  const padY = 14
  const step = Math.max(3, Math.ceil(-Math.min(...values) / 3))
  const x = (freq: number) => padX + Math.log(freq / 20) / Math.log(upper / 20) * (width - padX * 2)
  const y = (db: number) => padY + ((step - db) / (step * 4)) * (height - padY * 2)
  const points = values.map((db, i) => `${x(freqs[i]).toFixed(1)},${y(db).toFixed(1)}`).join(' ')
  const gridFreqs = [20, 100, 1000, 10000, 20000].filter(f => f <= upper)
  return (
    <svg
      className="sound-graph"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`График суммарной АЧХ профиля ${profile.enabled ? 'включён' : 'выключен'}`}
    >
      <rect x="0" y="0" width={width} height={height} rx="10" className="sound-graph-bg" />
      {[-3, -2, -1, 0, 1].map(ratio => step * ratio).map((db) => (
        <g key={db}>
          <line x1={padX} x2={width - padX} y1={y(db)} y2={y(db)} className={`sound-grid${db === 0 ? ' zero' : ''}`} />
          <text x={padX + 2} y={y(db) - 3} className="sound-axis">{db > 0 ? `+${db}` : db} дБ</text>
        </g>
      ))}
      {gridFreqs.map((hz) => {
        return (
          <g key={hz}>
            <line x1={x(hz)} x2={x(hz)} y1={padY} y2={height - padY} className="sound-grid" />
            <text x={x(hz)} y={height - 3} textAnchor="middle" className="sound-axis">
              {hz >= 1000 ? `${hz / 1000}к` : hz}
            </text>
          </g>
        )
      })}
      <polygon points={points + ' ' + x(upper) + ',' + (height-padY) + ' ' + padX + ',' + (height-padY)}
        fill="var(--accent)" opacity="0.07" />
      <polyline points={points} className="sound-curve" fill="none" />
      {profile.enabled && centers.map((hz, i) => (
        <circle key={i} cx={x(hz)} cy={y(values[freqs.indexOf(hz)])} r={3.1} stroke="var(--accent)" fill="#112129">
          <title>{hz} Гц · {profile.bands[i].gain} дБ</title>
        </circle>
      ))}
    </svg>
  )
})

export default function SoundPanel({
  sound,
  onSound,
  devices,
  outputDeviceId,
  onOutputDevice,
  deviceSupported,
  audioInfo,
  defaultOutput
}: Props) {
  const role = sound.activeRole
  const profile = sound.profiles[role]
  const currentPreset = soundPresetFor(profile)
  const output = audioInfo?.output ?? null
  const { device, preferred, source: assignment } = currentOutput(devices, defaultOutput, sound, output)
  const activeDeviceId = device.deviceId
  const patchProfile = (patch: Partial<SoundProfile>) =>
    onSound(updateProfile(sound, role, patch))
  const updateBand = (i: number, patch: Partial<SoundBand>) => {
    const bands = profile.bands.map((band, index) => (index === i ? { ...band, ...patch } : band))
    patchProfile({ bands })
  }
  const reset = () => {
    const fresh = defaultSoundSettings()
    onSound({
      ...sound,
      profiles: { ...sound.profiles, [role]: fresh.profiles[role] }
    })
  }
  const assign = (next: ProfileRole | null) => {
    const updated = assignDeviceProfile(sound, activeDeviceId, next)
    onSound(updated)
  }
  const source = audioInfo?.source ?? null
  const sampleRate = output?.sampleRateHz ?? 48000
  const unavailable = outputDeviceId && (!preferred || output?.deviceError === 'fallback' || output?.deviceError === 'unsupported')
  return (
    <div className="sound-panel ui-surface ui-surface--panel">
      <div className="sound-panel-head">
        <div>
          <h3>Идеальный звук</h3>
          <p>Выберите профиль для устройства. Undertow запомнит его и включит при подключении.</p>
        </div>
        <div className="sound-profile-tabs" role="group" aria-label="Профиль звука">
          {(['headphones', 'speakers'] as const).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={role === item}
              className={`sound-tab ui-chip${role === item ? ' active' : ''}`}
              onClick={() => assign(item)}
            >
              {ROLE_LABEL[item]}
            </button>
          ))}
          {activeDeviceId && <button type="button" className="sound-mini ui-chip" aria-pressed={assignment !== 'manual'} onClick={() => assign(null)}>Авто</button>}
        </div>
      </div>

      <div className="sound-device-row">
        <label className="sound-device-select">
          <span>Вывод звука</span>
          <select className="ui-field ui-field--select"
            value={outputDeviceId}
            onChange={(e) => onOutputDevice(e.target.value)}
            aria-label="Устройство вывода звука"
            disabled={!deviceSupported && !outputDeviceId}
          >
            <option value="">Системное устройство (Windows)</option>
            {outputDeviceId && !preferred && <option value={outputDeviceId}>Выбранное устройство недоступно</option>}
            {devices.filter((d) => d.deviceId !== 'default').map((d) => (
              <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
            ))}
          </select>
        </label>
        <div className="sound-device-info">
          <span>Устройство · <b>{device.label}</b></span>
          <span>Профиль · <b>{ROLE_LABEL[role]}</b>
            {assignment === 'manual' ? ' · закреплён за устройством'
              : assignment === 'auto' ? ' · по названию устройства' : ' · выбран вручную'}
          </span>
          {output?.deviceError === 'error' ? <span>Не удалось переключить выход. Проверьте настройки Windows.</span>
            : unavailable ? <span>Пока выбранное устройство недоступно, звук идёт через системный выход.</span>
              : !deviceSupported && <span>Сменить устройство можно в настройках звука Windows.</span>}
          {!activeDeviceId && <span>Windows не сообщила устройство. Профиль можно переключать вручную.</span>}
        </div>
      </div>

      <div className="sound-profile-box">
        <div className="sound-profile-head">
          <label className="check sound-switch">
            <input
              type="checkbox"
              checked={profile.enabled}
              onChange={(e) => patchProfile({ enabled: e.target.checked })}
            />
            <span className="ui-switch" aria-hidden="true"><span /></span>
            <span className="check-copy">
              <b>Профиль «{ROLE_LABEL[role]}»</b>
              <em>{profile.enabled ? 'включён' : 'обход — нейтральная АЧХ'}</em>
            </span>
          </label>
          <button type="button" className="sound-reset ui-action ui-action--secondary ui-action--compact" onClick={reset}>Сбросить профиль</button>
        </div>

        <div className="sound-presets" role="group" aria-label="Пресеты звука">
          <span className="sound-presets-label">Пресеты</span>
          {SOUND_PRESETS.map((preset) => {
            const active = Boolean(currentPreset && currentPreset.id === preset.id)
            return (
              <button
                key={preset.id}
                type="button"
                className={`sound-preset ui-chip${active ? ' on' : ''}`}
                aria-pressed={active}
                onClick={() => {
                  const next = applySoundPreset(profile, preset)
                  onSound({ ...sound, profiles: { ...sound.profiles, [role]: next } })
                }}
              >
                {preset.label}
              </button>
            )
          })}
        </div>

        <div className="sound-graph-wrap">
          <Graph profile={profile} sampleRate={sampleRate} />
          <div className="sound-graph-note">
            График учитывает полосы, бас и ослабление на {Math.abs(soundPreampDb(profile, sampleRate))} дБ.
            Лимитер защищает от перегрузки даже при выключенном профиле.
          </div>
        </div>

        <div className={`sound-bands${profile.enabled ? '' : ' off'}`}>
          {profile.bands.map((band, i) => (
            <BandRow
              key={band.id}
              band={band}
              index={i}
              disabled={!profile.enabled}
              onChange={(patch) => updateBand(i, patch)}
            />
          ))}
          <div className="sound-band sound-extra">
            <div className="sound-band-head"><b>Обработка</b><span>Бас и стерео</span></div>
            <label>
              <span>Мягкий бас <b>{profile.bassBoost > 0 ? '+' : ''}{profile.bassBoost} дБ</b></span>
              <input className="ui-slider"
                type="range"
                min={0}
                max={12}
                step={0.5}
                value={profile.bassBoost}
                disabled={!profile.enabled}
                aria-label="Мягкое усиление баса, дБ"
                onChange={(e) => patchProfile({ bassBoost: Number(e.target.value) })}
              />
            </label>
            <label>
              <span>Пространство <b>{Math.round(profile.spatial * 100)}%</b></span>
              <input className="ui-slider"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={profile.spatial}
                disabled={!profile.enabled}
                aria-label="Пространственный эффект"
                onChange={(e) => patchProfile({ spatial: Number(e.target.value) })}
              />
            </label>
            <label>
              <span>Предусиление <b>{profile.preamp} дБ</b></span>
              <input className="ui-slider"
                type="range"
                min={-18}
                max={0}
                step={1}
                value={profile.preamp}
                disabled={!profile.enabled}
                aria-label="Запас по громкости профиля, дБ"
                onChange={(e) => patchProfile({ preamp: Number(e.target.value) })}
              />
            </label>
          </div>
        </div>
        <p className="sound-hint">
          Ползунок «Пространство» расширяет стерео. Запас для пиков рассчитывается автоматически.
          Предусиление позволяет дополнительно снизить уровень на 18 дБ.
        </p>
      </div>

      <div className="sound-info-grid">
        <div className="sound-info">
          <b>Текущий источник{source?.provider && ' · ' + ({ local: 'На устройстве', youtube: 'YouTube', yandex: 'Яндекс Музыка', soundcloud: 'SoundCloud' })[source.provider]}</b>
          {source ? (
            <ul>
              <li>Контейнер: {source.container ?? 'не указан'}</li>
              <li>Кодек: {source.codec ?? 'не указан источником'}</li>
              <li>Битрейт: {source.bitrateKbps ? `${source.bitrateKbps} кбит/с` : 'не указан'}</li>
              <li>Частота источника: {source.sampleRateHz ? `${source.sampleRateHz} Гц` : 'не указана источником'}</li>
              <li>Каналы источника: {source.channels ?? 'не указаны'}</li>
              <li>Режим: {source.fallback ? 'резервная копия' : source.variant ? 'выбранный вариант' : 'оригинал'}</li>
            </ul>
          ) : (
            <span>Нет активного источника.</span>
          )}
        </div>
        <div className="sound-info">
          <b>Вывод Web Audio</b>
          <ul>
            <li>Частота контекста: {output?.sampleRateHz ? `${output.sampleRateHz} Гц` : 'неизвестна'}</li>
            <li>Каналы вывода: {output?.channels ?? 'неизвестно'}</li>
            <li>Устройство: {device.label}</li>
            <li>Состояние: {output?.state === 'running' ? 'работает' : output?.state === 'suspended' ? 'приостановлен' : 'не запущен'}</li>
          </ul>
          <span className="sound-hint">
            Частота и каналы вывода относятся к аудиоконтексту, а не к исходному файлу.
          </span>
        </div>
      </div>
    </div>
  )
}
