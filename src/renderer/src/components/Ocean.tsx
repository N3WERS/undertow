import { memo, useEffect, useLayoutEffect, useRef } from 'react'
import { motionIsReduced, onMotionChange } from '../lib/motion'
import { SignalAnalyzer } from '../audio/immersion'
import { OceanOnset } from '../audio/ocean'
import { getProgress } from '../audio/progress'

function strand(t: number, f: number): number {
  return 490 + 235 * Math.sin(6.7 * t + .3 + f * .9) + 120 * Math.cos(12 * t - 1 + f * 2.7)
    + 260 * (f - .5) + 32 * Math.sin(17 * t + f * 7)
}

// Линии каустики рисуются один раз. В движении меняются только масштаб,
// сдвиг текстуры и мягкие блики на гребне.
function paint(g: CanvasRenderingContext2D) {
  let seed = 375
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  g.globalCompositeOperation = 'lighter'
  for (let j = 0; j < 440; j++) {
    const f = j / 440
    g.strokeStyle = `rgba(40,190,224,${.019+.064*Math.sin(f*13)**8})`
    g.lineWidth = random()*2+.5
    g.beginPath()
    for (let x=0; x<=2000; x+=4) {
      const t=x/2000
      const y = strand(t, f)
      g.lineTo(x,y)
      if(random()<.012){
        g.fillStyle=`rgba(131,230,252,${random()*.6})`
        g.fillRect(x,y+random()**3*210-18,2,2)
      }
    }
    g.stroke()
  }
  for(let i=0;i<1100;i++){
    const r=random()*2.2
    g.fillStyle=`rgba(160,239,255,${random()*.45})`
    g.fillRect(random()*2000,random()*980,r,r)
  }
}

// Геометрия и свет используют одну систему координат внутри .swell-breathe.
// По мере подъёма на гребень свет переходит с задней пряди на переднюю.
function crest(t: number): number {
  return strand(t, 1.59 - 1.6 * t)
}

interface Glint {
  start: number
  strength: number
}

const life = 620
const ridge = new Path2D()
for (let x = 800; x <= 1800; x += 4) ridge.lineTo(x, crest(x / 2000))

function drawGlint(g: CanvasRenderingContext2D, glint: Glint, now: number) {
  const p = (now - glint.start) / life
  const fade = Math.sin(Math.PI * Math.sqrt(p)) ** 2 * glint.strength
  const t = 0.53 + 0.25 * (1 - (1 - p) ** 2)
  const x = t * 2000
  const y = crest(t)
  const radius = 92 + 96 * p
  // Рассеянный свет, затем тонкая нить той же кривизны, что и гребень.
  g.save()
  g.translate(x, y)
  g.rotate(Math.atan((crest(t + 0.002) - crest(t - 0.002)) / 8))
  g.scale(1, 0.38)
  const halo = g.createRadialGradient(0, 0, 0, 0, 0, radius)
  halo.addColorStop(0, 'rgba(125,246,255,.48)')
  halo.addColorStop(0.45, 'rgba(68,221,255,.18)')
  halo.addColorStop(1, 'rgba(65,210,255,0)')
  g.fillStyle = halo
  g.globalAlpha = fade
  g.beginPath()
  g.arc(0, 0, radius, 0, Math.PI * 2)
  g.fill()
  g.restore()

  const beam = g.createLinearGradient(x - radius, 0, x + radius, 0)
  beam.addColorStop(0, 'rgba(90,243,255,0)')
  beam.addColorStop(0.5, '#d6ffff')
  beam.addColorStop(1, 'rgba(90,243,255,0)')
  g.strokeStyle = beam
  g.globalAlpha = fade * 0.28
  g.lineWidth = 9
  g.stroke(ridge)
  g.globalAlpha = fade
  g.lineWidth = 2.5
  g.stroke(ridge)
}

interface Props {
  stopped: boolean
  playing: boolean
  trackId?: string | null
  spectrum: (bins: Uint8Array) => boolean
  intensity: number
  reactivity?: number
}

function Ocean({ stopped, playing, trackId, spectrum, intensity, reactivity = 1 }: Props) {
  const motion = useRef<HTMLDivElement>(null)
  const base = useRef<HTMLCanvasElement>(null)
  const glow = useRef<HTMLCanvasElement>(null)
  const phase = useRef(0)
  const active = !stopped && intensity > 0
  const input = useRef({ playing, trackId, spectrum, reactivity })

  // Смена вкладки и настройка яркости не прерывают историю спектра.
  useLayoutEffect(() => {
    input.current = { playing, trackId, spectrum, reactivity }
  }, [playing, trackId, spectrum, reactivity])

  useEffect(() => {
    const g = base.current?.getContext('2d')
    if (g) {
      g.clearRect(0, 0, 2000, 1000)
      paint(g)
    }
  }, [])

  useEffect(() => {
    const swell = motion.current
    const g = glow.current?.getContext('2d')
    if (!active || !swell || !g) return
    const bins = new Uint8Array(256)
    const analyzer = new SignalAnalyzer()
    const onset = new OceanOnset()
    const glints: Glint[] = []
    let currentTrack = input.current.trackId
    let position = getProgress().time
    let settleUntil = 0
    let reach = input.current.reactivity
    let last = 0
    let next = 0
    let id = 0
    let lift = 0

    // Ограниченный буфер только вокруг гребня. Маска и сдвиг общие с базовым холстом.
    g.setTransform(1, 0, 0, 1, -800, -100)
    g.globalCompositeOperation = 'lighter'
    const clear = () => g.clearRect(800, 100, 1000, 520)
    const reset = () => {
      analyzer.reset()
      onset.reset()
      glints.length = 0
      clear()
    }

    const frame = (now: number): void => {
      id = requestAnimationFrame(frame)
      if (now < next - 0.5) return
      const state = input.current
      const step = 1000 / (state.playing ? 30 : 15)
      next = Math.max(next + step, now + step * 0.5)
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60
      last = now

      // При перемотке в буфере FFT ненадолго смешиваются два фрагмента записи.
      const time = getProgress().time
      if (currentTrack !== state.trackId || Math.abs(time - position) > 0.6) {
        currentTrack = state.trackId
        reset()
        settleUntil = now + 120
      }
      position = time
      const data = state.playing && state.spectrum(bins) ? bins : null
      const sig = analyzer.update(data, now)
      const hit = onset.update(now < settleUntil ? null : data, now)
      reach += (state.reactivity - reach) * (1 - Math.exp(-dt / 0.45))

      const energy = Math.min(1, sig.energy * reach)
      phase.current += (dt * Math.PI * 2) / (20 - 6 * energy)
      const k = (1 - Math.cos(phase.current)) * 0.5
      const scale = 1.02 + 0.13 * k
      const bass = Math.min(1, sig.bass * reach)
      lift += (bass - lift) * (1 - Math.exp(-dt / 0.08))
      swell.style.transform = `translate3d(${-4 * k}%,${6 * k - 2}%,0) scale(${scale},${scale + 0.055 * lift})`

      if (hit && sig.present) glints.push({ start: now, strength: Math.min(1, hit * reach) })
      if (!glints.length) return
      clear()
      while (glints.length && now - glints[0].start >= life) glints.shift()
      for (const glint of glints) drawGlint(g, glint, now)
    }

    const sync = () => {
      cancelAnimationFrame(id)
      reset()
      last = next = 0
      if (motionIsReduced()) {
        swell.style.transform = ''
      } else if (!document.hidden) {
        id = requestAnimationFrame(frame)
      }
    }

    const off = onMotionChange(sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      off()
      cancelAnimationFrame(id)
      clear()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [active])

  return (
    <div className="ocean" aria-hidden="true" style={{ opacity: intensity / 100 }}>
      <div className="swell">
        <div ref={motion} className="swell-breathe">
          <canvas ref={base} width="2000" height="1000" />
          <canvas ref={glow} className="ocean-glow" width="1000" height="520" />
        </div>
      </div>
    </div>
  )
}
export default memo(Ocean)
