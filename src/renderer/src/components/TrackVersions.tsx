import { memo, useEffect, useState } from 'react'
import type { Track, TrackVersion } from '../../../shared/types'
import { fmtTime } from '../format'
import { IconLayers, IconPlus } from './Icons'

interface Props {
  track: Track
  versions: { loading: boolean; list: TrackVersion[] } | null
  copyLabel: string | null
  onPick: (v: TrackVersion) => void
  onAdd: (v: TrackVersion) => void
  onRestoreOriginal: () => void
}

/** Версии и фильтры для обеих панелей плеера. */
export default memo(function TrackVersions({
  track,
  versions,
  copyLabel,
  onPick,
  onAdd,
  onRestoreOriginal
}: Props) {
  const [filter, setFilter] = useState<string | null>(null)

  useEffect(() => setFilter(null), [versions, track.id])

  if (!versions) return <div className="alt-empty">Загружаю версии…</div>

  const counts = new Map<string, number>()
  for (const v of versions.list) counts.set(v.label, (counts.get(v.label) ?? 0) + 1)
  const chips = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const shown = versions.list.filter((v) => !filter || v.label === filter)

  return (
    <div className="track-versions">
      <div className="alt-links">
        <button className="alt-item ui-row alt-song-card" onClick={() => window.dispatchEvent(new CustomEvent('undertow:open-song-card', { detail: track }))}>
          <span className="alt-title">Единая карточка песни</span>
          <span className="alt-meta">Источники, версии и статистика</span>
        </button>

        {copyLabel ? (
          <button className="alt-item ui-row alt-restore" onClick={onRestoreOriginal}>
            <span className="alt-title">Вернуть исходную запись</span>
            <span className="alt-meta">Воспроизвести оригинал из источника</span>
          </button>
        ) : null}
      </div>

      {versions.loading ? (
        <div className="alt-empty">
          <span className="spinner" /> ищу ремиксы и каверы…
        </div>
      ) : versions.list.length === 0 ? (
        <div className="alt-empty">Других версий не нашлось</div>
      ) : (
        <>
          <div className="alt-chips">
            <button className={`alt-chip ui-chip${filter ? '' : ' on'}`} aria-pressed={!filter} onClick={() => setFilter(null)}>
              Все <i>{versions.list.length}</i>
            </button>
            {chips.map(([label, n]) => (
              <button
                key={label}
                className={`alt-chip ui-chip${filter === label ? ' on' : ''}`}
                aria-pressed={filter === label}
                onClick={() => setFilter(filter === label ? null : label)}
              >
                {label} <i>{n}</i>
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <div className="alt-empty">
              В этой категории пусто —{' '}
              <button className="alt-link" onClick={() => setFilter(null)}>
                показать все
              </button>
            </div>
          ) : (
            <div className="alt-version-list">
              {shown.map((v) => (
                <div key={v.videoId} className="alt-version-row">
                  <button className="alt-main" aria-current={track.id === v.track.id || undefined} onClick={() => onPick(v)}>
                    <span className="alt-title" title={v.title}>{v.title}</span>
                    <span className="alt-meta">
                      <span className="version-tag">{v.label}</span>
                      {v.channel} · {fmtTime(v.durationSec ?? 0)}
                    </span>
                  </button>
                  <button className="alt-add ui-action ui-action--icon ui-action--compact" onClick={() => onAdd(v)} title="Добавить версию в очередь">
                    <IconPlus width={17} height={17} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {versions.list.length === 0 && !versions.loading ? (
        <div className="alt-version-foot">
          <IconLayers width={14} height={14} />
          <span>Версии ищутся по YouTube Music</span>
        </div>
      ) : null}
    </div>
  )
})
