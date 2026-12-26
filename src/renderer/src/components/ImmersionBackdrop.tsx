import { useEffect, useRef } from 'react'
import type { Track } from '../../../shared/types'
import { SignalAnalyzer, type ImmersionMode, type SignalFrame } from '../audio/immersion'

interface Props {
  mode: ImmersionMode
  track: Track
  playing: boolean
  getSpectrum: (out: Uint8Array) => boolean
}

const BIN_COUNT = 256
const MAX_DPR = 1.5
const MAX_PIXELS = 1_600_000

function drawDepth(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, s: SignalFrame): void {
  const g = ctx.createLinearGradient(0, 0, 0, h)
  g.addColorStop(0, '#03121b')
  g.addColorStop(0.55, '#052b3b')
  g.addColorStop(1, '#031016')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  // A fan of soft light shafts beneath a rippling surface.
  const source = w * (0.32 + Math.sin(t * 0.13) * 0.04)
  const surface = ctx.createRadialGradient(source, -0.22 * h, 0, source, -0.22 * h, 0.98 * h)
  surface.addColorStop(0, 'rgba(116,255,247,0.86)')
  surface.addColorStop(0.52, `rgba(0,168,196,${0.12 + s.bass * 0.14})`)
  surface.addColorStop(1, 'rgba(0,75,116,0)')
  ctx.fillStyle = surface
  ctx.fillRect(0, 0, w, h)
  ctx.save()
  ctx.translate(source, -0.32 * h)
  const rays = ctx.createConicGradient(0, 0, 0)
  for (let i = 0; i < 22; i++) {
    const start = (0.12 + i * 0.13) / (Math.PI * 2)
    const peak = start + 0.01 + Math.sin(t * 0.36 + i * 3.2) * 0.006
    const light = (0.09 + 0.08 * Math.sin(i * 7.31 + t * 0.45)) * (1 + s.high + s.dynamics)
    rays.addColorStop(start, 'rgba(92,237,250,0)')
    rays.addColorStop(peak, `rgba(115,255,245,${light})`)
    rays.addColorStop(start + 0.0206, 'rgba(92,237,250,0)')
  }
  ctx.fillStyle = rays
  ctx.fillRect(-source, h * 0.32, w, h)
  ctx.restore()
  const shade = ctx.createLinearGradient(0, 0, 0, h)
  shade.addColorStop(0, 'rgba(0,16,36,0)')
  shade.addColorStop(0.65, 'rgba(0,13,28,0.72)')
  shade.addColorStop(1, '#020a16')
  ctx.fillStyle = shade
  ctx.fillRect(0, 0, w, h)
  for (let layer = 0; layer < 3; layer++) {
    ctx.fillStyle = `rgba(5, ${22 + layer * 12}, ${40 + layer * 16}, 0.28)`
    ctx.beginPath()
    const y = h * (0.7 + layer * 0.1)
    ctx.moveTo(0, h)
    ctx.lineTo(0, y)
    for (let x = 0; x <= w; x += w / 80) {
      ctx.lineTo(x, y + Math.sin(x * 0.008 + t * (0.5 + layer * 0.25)) * (10 + s.bass * 22 + s.dynamics * 14))
    }
    ctx.lineTo(w, h)
    ctx.closePath()
    ctx.fill()
  }
  const floor = ctx.createLinearGradient(0, h * 0.78, 0, h)
  floor.addColorStop(0, 'rgba(40, 130, 150, 0)')
  floor.addColorStop(1, `rgba(80, 210, 220, ${0.05 + s.bass * 0.08})`)
  ctx.fillStyle = floor
  ctx.fillRect(0, h * 0.78, w, h * 0.22)
  for (let i = 0; i < 84; i++) {
    const seed = i * 97.13
    const depth = ((seed % 100) / 100) * 0.8 + 0.2
    const px = ((seed * 13.7 + t * (10 + depth * 18)) % (w + 40)) - 20
    const py = (((seed * 7.1 + h * 1.2 - t * (6 + depth * 14)) % (h + 30)) + h + 30) % (h + 30) - 15
    const r = 0.35 + depth * depth * 2 + s.transient * 1.6
    ctx.fillStyle = `rgba(165, 245, 240, ${0.08 + depth * 0.22 + s.energy * 0.12})`
    ctx.beginPath()
    ctx.arc(px, py, r, 0, Math.PI * 2)
    ctx.fill()
  }
}

function drawAurora(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, s: SignalFrame): void {
  const bg = ctx.createLinearGradient(0, 0, 0, h)
  bg.addColorStop(0, '#040714')
  bg.addColorStop(0.55, '#081a2a')
  bg.addColorStop(1, '#03060c')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)
  // Paint translucent curtains in physical pixels so adjacent strips have no seams.
  ctx.save()
  ctx.resetTransform()
  const width = ctx.canvas.width
  const height = ctx.canvas.height
  const step = Math.max(1, Math.round(width / 850))
  const colors = ['123, 80, 255', '42, 225, 203', '78, 159, 255']
  ctx.globalCompositeOperation = 'lighter'
  for (let band = 0; band < colors.length; band++) {
    const color = colors[band]
    const length = height * (0.47 + s.energy * 0.2)
    const veil = ctx.createLinearGradient(0, -length, 0, length * 0.22)
    veil.addColorStop(0, `rgba(${color},0)`)
    veil.addColorStop(0.56, `rgba(${color},0.12)`)
    veil.addColorStop(0.81, `rgba(${color},0.66)`)
    veil.addColorStop(0.85, `rgba(${color},0.31)`)
    veil.addColorStop(1, `rgba(${color},0)`)
    ctx.fillStyle = veil
    for (let x = 0; x < width; x += step) {
      const u = x / width
      const phase = u * 6 + t * 0.38 + band * 1.65
      const fold = Math.sin(phase * 2.4 + Math.sin(phase) * 1.8 + t * 0.21)
      const y = 0.38 + band * 0.15 + Math.sin(phase) * (0.13 + s.bass * 0.07) + fold * (0.04 + s.dynamics * 0.04)
      const shimmer = Math.sin(u * 147 + fold * 4 + t) * 0.03 + Math.sin(u * 391 + t) * 0.02
      ctx.globalAlpha = 0.38 + 0.15 * fold + s.mid * 0.18 + s.transient * 0.18 + shimmer
      ctx.setTransform(1, 0, 0, 1, x, height * y)
      ctx.fillRect(0, -length, step, length * 1.22)
    }
  }
  ctx.restore()
  const glow = ctx.createRadialGradient(w * 0.5, h * 0.65, 0, w * 0.5, h * 0.65, w * 0.65)
  glow.addColorStop(0, `rgba(90, 235, 220, ${0.08 + s.bass * 0.12 + s.dynamics * 0.08})`)
  glow.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, w, h)
}

function drawVinylBg(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, s: SignalFrame): void {
  const bg = ctx.createRadialGradient(w * 0.5, h * 0.5, 0, w * 0.5, h * 0.5, Math.max(w, h) * 0.75)
  bg.addColorStop(0, '#14212a')
  bg.addColorStop(0.55, '#090d12')
  bg.addColorStop(1, '#04060a')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)
  for (let i = 0; i < 3; i++) {
    const cx = w * (0.25 + i * 0.25) + Math.sin(t * 0.3 + i) * w * 0.04
    const cy = h * (0.35 + (i % 2) * 0.3)
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, w * 0.25)
    glow.addColorStop(0, `rgba(70, 210, 205, ${0.045 + s.mid * 0.06 + s.bass * 0.12 + s.transient * 0.15})`)
    glow.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, w, h)
  }
  ctx.fillStyle = `rgba(55, 214, 207, ${0.01 + s.dynamics * 0.08 + s.energy * 0.04})`
  ctx.fillRect(0, 0, w, h)
}

function drawCinema(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, s: SignalFrame): void {
  ctx.clearRect(0, 0, w, h)
  const light = ctx.createRadialGradient(w * 0.5, h * 0.38, 0, w * 0.5, h * 0.38, Math.max(w, h) * 0.75)
  light.addColorStop(0, `rgba(255, 230, 196, ${0.1 + s.bass * 0.12 + s.dynamics * 0.08})`)
  light.addColorStop(0.45, `rgba(140, 175, 235, ${0.04 + s.energy * 0.06})`)
  light.addColorStop(1, 'rgba(0,0,0,0.5)')
  ctx.fillStyle = light
  ctx.fillRect(0, 0, w, h)
  const drift = Math.sin(t * 0.45) * w * 0.03
  const soft = ctx.createRadialGradient(w * 0.32 + drift, h * 0.2, 0, w * 0.32 + drift, h * 0.2, w * 0.55)
  soft.addColorStop(0, `rgba(255,215,180,${0.045 + s.high * 0.08 + s.transient * 0.09})`)
  soft.addColorStop(1, 'rgba(255,215,180,0)')
  ctx.fillStyle = soft
  ctx.fillRect(0, 0, w, h)
}

function drawMinimal(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, s: SignalFrame): void {
  const bg = ctx.createLinearGradient(0, 0, w, h)
  bg.addColorStop(0, '#06090d')
  bg.addColorStop(1, '#0a1117')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)
  const y = h * 0.76 + Math.sin(t * 0.35) * 3
  const grad = ctx.createLinearGradient(w * 0.18, y, w * 0.82, y)
  grad.addColorStop(0, 'rgba(255,255,255,0)')
  grad.addColorStop(0.5, `rgba(190, 235, 235, ${0.1 + s.energy * 0.16 + s.dynamics * 0.08})`)
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.strokeStyle = grad
  ctx.lineWidth = 1 + s.bass * 1.6
  ctx.beginPath()
  ctx.moveTo(w * 0.18, y)
  ctx.lineTo(w * 0.82, y)
  ctx.stroke()
  for (let i = 0; i < 5; i++) {
    const x = w * (0.36 + i * 0.07) + Math.sin(t * 0.5 + i) * 5
    const pulse = (0.5 + 0.5 * Math.sin(t * 0.7 + i * 1.2)) * (0.12 + s.mid * 0.3)
    ctx.fillStyle = `rgba(205, 246, 246, ${0.04 + pulse * 0.1 + s.transient * 0.08})`
    ctx.beginPath()
    ctx.arc(x, y, 1.4 + s.transient * 2.4, 0, Math.PI * 2)
    ctx.fill()
  }
}

export default function ImmersionBackdrop({ mode, track, playing, getSpectrum }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const phaseRef = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const bins = new Uint8Array(BIN_COUNT)
    const analyzer = new SignalAnalyzer()
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let raf = 0
    let last = 0
    let w = 1
    let h = 1
    const animate = () =>
      playing &&
      !motion.matches &&
      document.documentElement.dataset.undertowMotion !== 'off' &&
      !document.hidden

    const paint = (now: number) => {
      const active = animate()
      const dt = last ? Math.min(0.1, Math.max(0, now - last) / 1000) : 0
      last = now
      const signal = analyzer.update(active && getSpectrum(bins) ? bins : null, now)
      if (active) phaseRef.current += dt * (0.65 + signal.energy * 0.8)
      const phase = phaseRef.current
      if (mode === 'depth') drawDepth(ctx, w, h, phase, signal)
      else if (mode === 'aurora') drawAurora(ctx, w, h, phase, signal)
      else if (mode === 'vinyl') drawVinylBg(ctx, w, h, phase, signal)
      else if (mode === 'cinema') drawCinema(ctx, w, h, phase, signal)
      else drawMinimal(ctx, w, h, phase, signal)
    }

    const tick = (now: number) => {
      if (!animate()) return
      if (now - last >= 1000 / 30 - 1) paint(now)
      raf = requestAnimationFrame(tick)
    }
    const refresh = () => {
      cancelAnimationFrame(raf)
      last = 0
      wrap.classList.toggle('still', !animate())
      if (document.hidden) return
      w = Math.max(1, wrap.clientWidth)
      h = Math.max(1, wrap.clientHeight)
      const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (w * h)))
      canvas.width = Math.max(1, Math.floor(w * dpr))
      canvas.height = Math.max(1, Math.floor(h * dpr))
      ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0)
      paint(performance.now())
      if (animate()) raf = requestAnimationFrame(tick)
    }
    const observer = new ResizeObserver(refresh)
    observer.observe(wrap)
    document.addEventListener('visibilitychange', refresh)
    motion.addEventListener('change', refresh)
    window.addEventListener('undertow:motion', refresh)
    refresh()
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      document.removeEventListener('visibilitychange', refresh)
      motion.removeEventListener('change', refresh)
      window.removeEventListener('undertow:motion', refresh)
    }
  }, [mode, playing, getSpectrum, track.id])

  return (
    <div ref={wrapRef} className={`immersion immersion-${mode}`} aria-hidden="true">
      {mode === 'cinema' && track.coverUrl ? (
        <div className="immersion-cinema-bg" style={{ backgroundImage: `url("${track.coverUrl.replace(/"/g, '%22')}")` }} />
      ) : null}
      <canvas ref={canvasRef} className="immersion-canvas" />
    </div>
  )
}
