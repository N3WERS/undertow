import CoverImage from './CoverImage'
import { useState } from 'react'
import type { ReleaseFeed, ReleaseItem } from '../../../shared/types'
import { fmtDateTime } from '../format'
import { IconPlay, IconRefresh, IconSpark } from './Icons'

interface Props {
  data: (ReleaseFeed & { loading: boolean }) | null
  onRefresh: () => void
  onOpenAlbum: (rel: ReleaseItem) => void
  onArtist: (rel: ReleaseItem) => void
  onPlay: (rel: ReleaseItem) => void
}

const MONTHS = [
  'январь',
  'февраль',
  'март',
  'апрель',
  'май',
  'июнь',
  'июль',
  'август',
  'сентябрь',
  'октябрь',
  'ноябрь',
  'декабрь'
]
const MONTHS_GEN = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря'
]

const TYPE_LABEL: Record<ReleaseItem['type'], string> = {
  single: 'сингл',
  ep: 'EP',
  album: 'альбом'
}

function parts(date?: string): { y?: string; m?: number; d?: number } {
  if (!date) return {}
  const [y, m, d] = date.split('-')
  return { y, m: m ? Number(m) : undefined, d: d ? Number(d) : undefined }
}

function dateLabel(date?: string): string {
  const { y, m, d } = parts(date)
  if (!y) return 'без даты'
  if (m && d) return `${d} ${MONTHS_GEN[m - 1]} ${y}`
  if (m) return `${MONTHS[m - 1]} ${y}`
  return y
}

const filters = [
  ['all', 'Все'],
  ['single', 'Синглы'],
  ['ep', 'EP'],
  ['album', 'Альбомы']
] as const
const labels = [
  'Сегодня и вчера',
  'За неделю',
  'За месяц',
  'За 90 дней',
  'Без точной даты',
  'Могут понравиться'
]

function groupFor(item: ReleaseItem, today: number) {
  if (item.suggested) return 5
  if (item.date?.length !== 10) return 4
  const days = (today - Date.parse(item.date + 'T00:00:00Z')) / 86400000
  return days <= 1 ? 0 : days < 7 ? 1 : days < 30 ? 2 : 3
}

export default function ReleasesView({ data, onRefresh, onOpenAlbum, onArtist, onPlay }: Props) {
  const [filter, setFilter] = useState<'all' | ReleaseItem['type']>('all')
  const [unheard, setUnheard] = useState(false)
  const [limit, setLimit] = useState(60)
  const items = data?.items ?? []
  const loading = data?.loading ?? true
  const checking = loading || data?.checking
  const now = new Date()
  const day = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const visible = items.filter((r) => (filter === 'all' || filter === r.type) && (!unheard || r.unheard))
  const groups = labels.map((label, key) => ({ label, key, items: [] as ReleaseItem[] }))
  let count = 0
  for (const item of visible) {
    const group = groups[groupFor(item, day)]
    if (group.key === 5 && group.items.length >= 8) continue
    group.items.push(item)
    count++
  }
  let remaining = limit
  const shown = groups
    .filter((g) => g.items.length)
    .map((g) => {
      const rows = g.items.slice(0, remaining)
      remaining -= rows.length
      return { ...g, items: rows }
    })
    .filter((g) => g.items.length)

  return (
    <div className="scroll releases-page">
      <div className="page-head">
        <div>
          <h1>Новинки</h1>
          <p>
            {data?.artists
              ? 'Релизы артистов из вашей библиотеки и похожих исполнителей'
              : checking
                ? 'Проверяем релизы…'
                : 'Здесь появятся релизы артистов, которых вы слушаете'}
          </p>
        </div>
        <button
          className="ghost-btn ui-action ui-action--secondary"
          onClick={onRefresh}
          disabled={loading}
          title="Проверить новинки заново"
        >
          <IconRefresh width={14} height={14} />
          {loading ? 'обновляю…' : 'обновить'}
        </button>
      </div>

      <div className="release-tools">
        <div className="release-filters" role="group" aria-label="Формат релиза">
          {filters.map(([id, text]) => (
            <button
              key={id}
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id)
                setLimit(60)
              }}
            >
              {text}
            </button>
          ))}
          <button
            className="unheard-only"
            aria-pressed={unheard}
            onClick={() => {
              setUnheard(!unheard)
              setLimit(60)
            }}
          >
            Непрослушанные
          </button>
        </div>
        <span className="release-status" role="status">
          {checking
            ? data?.artists
              ? `Проверяем артистов · ${data.checked ?? 0} из ${data.artists}`
              : 'Проверяем…'
            : data?.partial
              ? 'Часть данных недоступна'
              : data?.updatedAt
                ? 'Обновлено ' + fmtDateTime(data.updatedAt)
                : ''}
        </span>
      </div>
      {checking && !items.length ? (
        <div className="rel-grid rel-skeleton-grid">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="rel-skeleton" style={{ animationDelay: `${i * 60}ms` }}>
              <div className="rel-skeleton-cover" />
              <div className="rel-skeleton-line" />
              <div className="rel-skeleton-line short" />
            </div>
          ))}
        </div>
      ) : !count ? (
        <div className="empty ui-empty rel-empty">
          <IconSpark width={26} height={26} />
          <b>
            {items.length
              ? 'По этим фильтрам ничего нет'
              : data?.partial
                ? 'Не удалось проверить релизы'
                : 'Пока тихо'}
          </b>
          {items.length ? (
            <button
              className="ui-action ui-action--secondary"
              onClick={() => {
                setFilter('all')
                setUnheard(false)
              }}
            >
              Сбросить фильтры
            </button>
          ) : (
            <span>
              {data?.partial
                ? 'Проверьте соединение и обновите страницу.'
                : data?.artists
                  ? 'У ваших артистов пока нет свежих релизов.'
                  : 'Добавьте любимые песни или сохраните альбом.'}
            </span>
          )}
        </div>
      ) : (
        <>
          {shown.map((g) => (
            <section key={g.key} className="rel-group">
              <div className="rel-group-head">
                <h2>{g.label}</h2>
                <span>{g.items.length}</span>
              </div>
              <div className="rel-grid">
                {g.items.map((rel) => {
                  const fresh = rel.unheard
                  return (
                    <article key={rel.id} className={`rel-card${fresh ? ' fresh' : ''}`}>
                      <div className="rel-cover ui-cover ui-cover--tile" onClick={() => onOpenAlbum(rel)}>
                        <CoverImage src={rel.coverUrl} seed={rel.id || rel.title} />
                        <span className={`rel-type ${rel.type}`}>{TYPE_LABEL[rel.type]}</span>
                        {fresh ? (
                          <span
                            className="rel-new"
                            title="Ещё не слушали"
                            aria-label="Ещё не слушали"
                            role="img"
                          />
                        ) : null}
                        <button
                          className="rel-play"
                          onClick={(e) => {
                            e.stopPropagation()
                            onPlay(rel)
                          }}
                          aria-label={`Слушать ${rel.artist} — ${rel.title}`}
                          title="Слушать релиз"
                        >
                          <IconPlay width={16} height={16} />
                        </button>
                      </div>
                      <div className="rel-info">
                        <button className="rel-title" onClick={() => onOpenAlbum(rel)} title={rel.title}>
                          {rel.title}
                        </button>
                        <button className="rel-artist" onClick={() => onArtist(rel)} title={rel.artist}>
                          {rel.artist}
                        </button>
                        <div className="rel-foot">
                          <span
                            className="rel-date"
                            title={rel.dateSource ? `дата: ${rel.dateSource}` : undefined}
                          >
                            {dateLabel(rel.date)}
                          </span>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          ))}
          {count > limit && (
            <button className="ui-action ui-action--secondary" onClick={() => setLimit(limit + 60)}>
              Показать ещё
            </button>
          )}
        </>
      )}
    </div>
  )
}
