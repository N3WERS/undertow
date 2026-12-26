import type { JSX } from 'react'

/**
 * Идея 12: «DJ-режим» — только UI. Компонент управляемый: состояние
 * (включён/выключен и сила подгонки) держит родитель, localStorage здесь нет.
 */

export type DjIntensity = 'light' | 'medium' | 'hard'

interface DjPanelProps {
  enabled: boolean
  intensity: DjIntensity
  onEnabled: (v: boolean) => void
  onIntensity: (v: DjIntensity) => void
}

const INTENSITY: { id: DjIntensity; label: string; hint: string }[] = [
  { id: 'light', label: 'лёгкий', hint: '±4 % темпа' },
  { id: 'medium', label: 'средний', hint: '±6 % темпа' },
  { id: 'hard', label: 'жёсткий', hint: '±8 % темпа' }
]

export default function DjPanel({ enabled, intensity, onEnabled, onIntensity }: DjPanelProps): JSX.Element {
  return (
    <section className="panel ui-surface ui-surface--panel dj-panel">
      <div className="panel-head">
        <div>
          <h2>DJ-режим</h2>
          <p>Переходы в долю и без провалов темпа — как у диджея за пультом.</p>
        </div>
        <span className={`pill ui-badge${enabled ? ' ok' : ' off'}`}>{enabled ? 'включён' : 'выключен'}</span>
      </div>

      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <span className="ui-switch" aria-hidden="true"><span /></span>
        <span className="check-copy">
          <b>DJ-режим</b>
          <em>
            Сводит треки как диджей: попадает в долю, подгоняет темп на стыке и убирает бас, чтобы переход не бубнил.
          </em>
        </span>
      </label>

      <div className={`dj-intensity${enabled ? '' : ' off'}`}>
        <div className="dj-intensity-head">
          <b>Сила подгонки</b>
          <span>насколько можно ускорить или замедлить трек</span>
        </div>
        <div className="dj-seg" role="group" aria-label="Сила подгонки темпа">
          {INTENSITY.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`dj-seg-btn ui-chip${intensity === option.id ? ' on' : ''}`}
              aria-pressed={intensity === option.id}
              disabled={!enabled}
              onClick={() => onIntensity(option.id)}
            >
              <b>{option.label}</b>
              <em>{option.hint}</em>
            </button>
          ))}
        </div>
      </div>

      <p className="dj-note">
        Темп подгоняется с изменением высоты голоса — как на виниле. Точный BPM считается в фоне для следующего
        трека; если его ещё нет, стык пройдёт обычным кроссфейдом.
      </p>
    </section>
  )
}
