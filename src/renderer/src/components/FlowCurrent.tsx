import { memo, useEffect, useRef } from 'react'

// Draw a folded ribbon with a single set of contours. During playback only
// the transform of the whole SVG changes, never the individual paths.
const contours = Array.from({ length: 44 }, (_, i) => {
  const u = i / 43
  const phase = u * Math.PI
  const points = Array.from({ length: 128 }, (_, step) => {
    const t = step * Math.PI / 64
    const r = 116 + 38 * Math.cos(phase) +
      24 * Math.sin(3 * t + phase * 1.65) + 12 * Math.cos(2 * t - phase)
    const x = r * Math.cos(t) + 12 * Math.sin(phase)
    const y = r * Math.sin(t) - 6 * Math.cos(phase)
    return x.toFixed(1) + ',' + y.toFixed(1)
  })
  return <polygon key={i} points={points.join(' ')} opacity={0.28 + 0.62 * Math.abs(Math.cos(phase))}/>
})

export const FlowCurrent = memo(function FlowCurrent() {
  const ring = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ring.current!
    let visible = false
    const sync = () => element.toggleAttribute('data-visible', visible && !document.hidden)
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      sync()
    })
    observer.observe(element)
    document.addEventListener('visibilitychange', sync)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])
  return <div className="water-current" ref={ring} aria-hidden="true">
    <svg viewBox="-200 -200 400 400" fill="none" stroke="url(#flow-ribbon)" strokeWidth="1.1">
      <defs>
        <linearGradient id="flow-ribbon" x1="0%" y1="0%" x2="95%" y2="75%">
          <stop stopColor="var(--water-depth)"/>
          <stop offset=".4" stopColor="var(--water-tone)"/>
          <stop offset=".53" stopColor="#e9ffff"/>
          <stop offset=".62" stopColor="var(--water-tone)"/>
          <stop offset="1" stopColor="var(--water-depth)"/>
        </linearGradient>
      </defs>
      {contours}
    </svg>
  </div>
})
