import type { Track } from '../../../shared/types'
import { coverAt } from '../covers'
import CoverImage from './CoverImage'
import { IconX } from './Icons'

interface Props {
  track: Track
  label: string
  detail?: string
  closeLabel: string
  onClose: () => void
}

export default function TrackPanelHeader({ track, label, detail, closeLabel, onClose }: Props) {
  return (
    <header className="track-panel-head">
      <CoverImage
        className="track-panel-cover"
        src={track.coverUrl ? coverAt(track.coverUrl, 160) : undefined}
        seed={track.id || track.title}
      />
      <div className="track-panel-info">
        <div className="track-panel-label">{label}{detail && <span> · {detail}</span>}</div>
        <h2 title={track.title}>{track.title}</h2>
        <span title={track.artist}>{track.artist}</span>
      </div>
      <button className="ui-action ui-action--icon ui-action--compact" onClick={onClose} title={closeLabel} aria-label={closeLabel}>
        <IconX width={18} height={18} />
      </button>
    </header>
  )
}
