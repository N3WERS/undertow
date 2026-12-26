import { useEffect, useRef } from 'react'
import { drawLandscape } from '../art'

export default function ArtCanvas({
  variant = 0,
  seed = 'undertow',
  className = ''
}: {
  variant?: number
  seed?: string
  className?: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    let lastKey = ''
    const render = () => {
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(320, Math.min(1600, Math.round(rect.width || 900)))
      const h = Math.max(180, Math.min(900, Math.round(rect.height || 420)))
      const key = `${w}x${h}:${variant}:${seed}`
      if (key === lastKey) return
      lastKey = key
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      drawLandscape(canvas, variant, seed)
    }
    render()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(render) : null
    ro?.observe(canvas)
    return () => ro?.disconnect()
  }, [variant, seed])
  return <canvas ref={ref} className={`art-canvas ${className}`} aria-hidden="true" />
}
