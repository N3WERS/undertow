import { memo } from 'react'
import type { FlowSettings } from '../../../shared/flowSettings'
import type { FlowInfo, FlowMoodMatch } from '../../../shared/types'
import { IconCheck } from './Icons'

type Mood = FlowSettings['mood']

const MOODS = [
  { id: 'any', label: 'По вкусу', wave: 'M-8 54 C42 71 52 22 107 45 S170 81 218 16 S281 55 308 54' },
  { id: 'calm', label: 'Спокойное', wave: 'M-8 62 Q38 41 83 56 T180 48 T277 40 T324 34' },
  { id: 'energetic', label: 'Бодрое', wave: 'M-8 64 Q42 37 74 61 T139 46 T180 39 T207 30 T242 32 T282 18 T310 29' },
  { id: 'atmosphere', label: 'Атмосфера', wave: 'M-8 65 C100 21 135 104 204 29 S216 103 312 19' }
] as const

const subtitle = {
  any: 'Знакомое и новое',
  calm: 'Мягкий ритм',
  energetic: 'Выраженный бит',
  atmosphere: 'Плавное звучание'
}

const description = {
  any: 'Подбор по вашим вкусам, без заданного настроения',
  calm: 'Больше спокойных треков с мягким ритмом',
  energetic: 'Больше энергичной музыки с выраженным ритмом',
  atmosphere: 'Меньше акцентов на ритме и резких перепадов громкости'
}

const basis = {
  measured: 'по звучанию',
  related: 'по похожим трекам',
  metadata: 'по названиям треков и альбомов'
}

export function moodExplanation(match: FlowMoodMatch) {
  const choice = MOODS.find(m => m.id === match.mood)
  if (!choice) return null
  return <p className="flow-explanation">Режим «{choice.label}» повлиял на выбор. {
    match.basis === 'measured' ? 'Мы учли звучание этой записи.' :
    match.basis === 'related' ? 'Ориентиром послужило звучание похожих треков.' :
      'Подсказкой были названия треков и альбомов.'
  }</p>
}

function moodNote(value: Mood, active: boolean, busy: boolean, upcoming?: FlowInfo['upcomingMood']) {
  if (busy) return 'Обновляем следующие рекомендации…'
  if (value === 'any' || value === 'melancholy') return description.any
  if (!active) return description[value]
  if (upcoming?.mood !== value || !upcoming.total) return 'Выбор повлияет на следующие рекомендации'
  const matches = (['measured', 'related', 'metadata'] as const).filter(key => upcoming[key] > 0)
  if (!matches.length) return 'Пока нет явных совпадений. Продолжаем искать по ходу прослушивания'
  return <>Ближайшие рекомендации {matches.map(key =>
    <span key={key}><b>{upcoming[key]} из {upcoming.total}</b> {basis[key]}</span>
  )}</>
}

// Fine contours share the page's water motif. Generate once, outside playback renders.
const illustrations = MOODS.map(({ wave }) => (
  <svg key={wave} viewBox="0 0 280 84" preserveAspectRatio="none" fill="none" aria-hidden="true">
    {Array.from({ length: 19 }, (_, i) => (
      <path key={i} d={wave} stroke="currentColor" strokeWidth={i === 0 ? 1.8 : 0.9}
        opacity={i === 0 ? 0.98 : 0.62 - i * 0.027} vectorEffect="non-scaling-stroke"
        transform={`translate(${-i * 1.4} ${i * 3.2}) scale(1 ${1 - i * 0.024})`}/>
    ))}
  </svg>
))

export const FlowMood = memo(function FlowMood({ value, active, busy, upcoming, onPick }: {
  value: Mood
  active: boolean
  busy: boolean
  upcoming?: FlowInfo['upcomingMood']
  onPick: (mood: Mood) => void
}) {
  return (
    <>
    <div className="water-moods" role="group" aria-label="Настроение" aria-describedby="flow-mood-note">
      {MOODS.map(({ id, label }, i) => (
        <button type="button" className="water-mood" data-mood={id} key={id}
          title={description[id]} aria-pressed={value === id} onClick={() => onPick(id)}>
          {illustrations[i]}
          <span>{label}<small>{subtitle[id]}</small></span>
          {value === id && <IconCheck className="water-chosen" aria-hidden="true"/>}
        </button>
      ))}
    </div>
    <p id="flow-mood-note" role="status" className="water-mood-note">
      {moodNote(value, active, busy, upcoming)}
    </p>
    </>
  )
})
