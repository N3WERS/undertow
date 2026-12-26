import { useEffect, useRef } from 'react'
import type { Track } from '../../../shared/types'
import TrackLyrics from './TrackLyrics'
import TrackPanelHeader from './TrackPanelHeader'
import { usePanelOrigin } from './usePanelOrigin'

interface Props {
  track: Track | null
  shifted: boolean
  onSeek: (sec: number) => void
  onClose: () => void
}

/** Текст трека поверх плеера: LRC-строки подсвечиваются по ходу воспроизведения. */
export default function LyricsPanel({ track, shifted, onSeek, onClose }: Props) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  usePanelOrigin(panelRef, '.more-btn')

  useEffect(() => {
    panelRef.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('[aria-modal=true],.song-card,.palette')) return
      onClose()
      document.querySelector<HTMLButtonElement>('.more-btn')?.focus()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose])

  if (!track) return null

  return (
    <div className={`lyrics-panel track-panel ui-surface ui-surface--raised${shifted ? ' shifted' : ''}`} ref={panelRef} role="dialog" aria-label="Текст песни">
      <TrackPanelHeader track={track} label="Текст песни" detail="LRCLIB" closeLabel="Скрыть текст" onClose={onClose} />
      <TrackLyrics key={track.id} track={track} onSeek={onSeek} />
    </div>
  )
}
