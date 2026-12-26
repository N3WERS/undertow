import { motionIsReduced } from '../lib/motion'
import { useEffect, useRef, useState } from 'react'
import type { Lyrics, Track } from '../../../shared/types'
import { useProgressSlow } from '../audio/progress'

interface Props {
  track: Track
  onSeek: (sec: number) => void
}

export default function TrackLyrics({ track, onSeek }: Props) {
  const manualUntil = useRef(0)
  const { time } = useProgressSlow(250)
  const [data, setData] = useState<Lyrics | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'empty' | 'error'>('loading')
  const activeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    manualUntil.current = 0
    let alive = true
    setStatus('loading')
    setData(null)
    void window.undertow
      .lyrics(track)
      .then((res) => {
        if (!alive) return
        setData(res)
        setStatus(res && (res.lines.length || res.instrumental) ? 'ready' : 'empty')
      })
      .catch(() => alive && setStatus('error'))
    return () => {
      alive = false
    }
  }, [track])

  const synced = Boolean(data?.synced)
  let active = -1
  if (synced && data) {
    for (let i = 0; i < data.lines.length; i++) {
      if (data.lines[i].t <= time + 0.25) active = i
      else break
    }
  }

  useEffect(() => {
    if (performance.now() < manualUntil.current || active < 0 || !activeRef.current) return
    activeRef.current.scrollIntoView({ block: 'center', behavior: motionIsReduced() ? 'instant' : 'smooth' })
  }, [active])

  function pauseFollow() {
    manualUntil.current = performance.now() + 5000
  }

  return (
    <div className="lyrics-body" onWheel={pauseFollow} onPointerDown={pauseFollow}>
      {status === 'loading' ? (
        <div className="lyrics-note">Ищу текст…</div>
      ) : status === 'error' ? (
        <div className="lyrics-note">Не получилось загрузить текст</div>
      ) : data?.instrumental ? (
        <div className="lyrics-note">Это инструментал — петь нечего.</div>
      ) : status === 'empty' || !data ? (
        <div className="lyrics-note">Текста для этого трека в LRCLIB нет.</div>
      ) : synced ? (
        data.lines.map((line, i) => (
          <button
            key={`${line.t}-${i}`}
            aria-current={i === active || undefined}
            ref={i === active ? activeRef : undefined}
            className={`lyrics-line${i === active ? ' on' : ''}${i < active ? ' past' : ''}`}
            onClick={() => onSeek(line.t)}
            title="Перемотать к этой строке"
          >
            {line.text}
          </button>
        ))
      ) : (
        <div className="lyrics-plain">{data.lines.map((l) => l.text).join('\n')}</div>
      )}
    </div>
  )
}
