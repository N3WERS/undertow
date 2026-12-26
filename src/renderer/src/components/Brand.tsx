import { useEffect, useRef, useState } from 'react'
import { drawBrandMark, drawBrandSplash } from '../brand'
import { loadMotionEnabled } from '../lib/motion'

export function BrandMark({ size = 30, box = false, className = '' }: { size?: number; box?: boolean; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!ref.current) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    ref.current.width = Math.round(size * dpr * 2)
    ref.current.height = Math.round(size * dpr * 2)
    drawBrandMark(ref.current, { box })
  }, [size, box])
  return <canvas ref={ref} className={`brand-canvas ${className}`} style={{ width: size, height: size }} aria-hidden="true" />
}

/** Одноразовая заставка «Налив» при запуске. Не блокирует загрузку и воспроизведение. */
export function Splash() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [phase, setPhase] = useState<'in' | 'out' | 'done'>('in')
  const [titleShown, setTitleShown] = useState(false)

  useEffect(() => {
    let raf = 0
    let start = 0
    let timer = 0
    let finished = false
    const reduced = !loadMotionEnabled() || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)
    const canvas = canvasRef.current
    if (!canvas) return
    const draw = (p: number) => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const px = Math.max(180, Math.round(Math.min(240, window.innerWidth * 0.24) * dpr))
      if (canvas.width !== px) {
        canvas.width = px
        canvas.height = px
      }
      drawBrandSplash(canvas, p)
    }
    const skip = () => finish()
    const finish = () => {
      if (finished) return
      finished = true
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
      window.removeEventListener('keydown', skip)
      window.removeEventListener('pointerdown', skip)
      setPhase('out')
      timer = window.setTimeout(() => setPhase('done'), 220)
    }
    if (reduced) {
      draw(1)
      setTitleShown(true)
      timer = window.setTimeout(finish, 420)
    } else {
      draw(0)
      const tick = (now: number) => {
        if (!start) start = now
        const p = Math.min(1, (now - start) / 1750)
        draw(p)
        if (p > 0.55) setTitleShown(true)
        if (p >= 1) {
          finish()
          return
        }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
    }
    if (!reduced) {
      window.addEventListener('keydown', skip)
      window.addEventListener('pointerdown', skip)
    }
    return () => {
      finished = true
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
      window.removeEventListener('keydown', skip)
      window.removeEventListener('pointerdown', skip)
    }
  }, [])

  if (phase === 'done') return null
  return (
    <div className={`splash splash-${phase}`} role="presentation" aria-hidden="true" onClick={(e) => e.stopPropagation()}>
      <div className="splash-aura" />
      <canvas ref={canvasRef} className="splash-mark" />
      <div className={`splash-title${titleShown ? ' shown' : ''}`}>Undertow</div>
    </div>
  )
}
