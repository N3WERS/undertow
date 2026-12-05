import { useEffect, useRef } from 'react'
import type { JSX } from 'react'

interface Props {
  /** Текущее значение в долях 0…1. */
  value: number
  onChange: (value: number) => void
  label: string
  /** Классы корня: `bar`, `bar vol-bar`, `mini-vol-bar`… */
  className?: string
  trackClassName?: string
  fillClassName?: string
  /** Показать круглый бегунок (мини-плеер). */
  knob?: boolean
  /** Шаг стрелок (доля). */
  step?: number
  /** Шаг с Shift — точная подстройка. */
  fineStep?: number
  valueText?: string
  disabled?: boolean
}

/**
 * Единый слайдер для громкости и перемотки: `role="slider"`, стрелки,
 * Shift для точного шага, Home/End, перетаскивание мышью.
 *
 * Раньше mini и театр рисовали `<div onMouseDown>` без клавиатуры, а PlayerBar
 * имел свою копию этой логики — теперь она одна.
 */
export default function Slider({
  value,
  onChange,
  label,
  className = 'bar',
  trackClassName = 'bar-track',
  fillClassName = 'bar-fill',
  knob = false,
  step = 0.05,
  fineStep = 0.01,
  valueText,
  disabled = false
}: Props): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  // если компонент размонтировали прямо во время перетаскивания,
  // слушатели на window не должны остаться
  useEffect(
    () => () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    },
    []
  )

  const clamp = (v: number): number => Math.min(1, Math.max(0, v))
  const change = (v: number): void => {
    if (!disabled) onChange(clamp(v))
  }
  const valueAt = (clientX: number): void => {
    const el = ref.current
    if (!el || disabled) return
    const r = el.getBoundingClientRect()
    if (!r.width) return
    change((clientX - r.left) / r.width)
  }

  return (
    <div
      ref={ref}
      className={className}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamp(value) * 100)}
      aria-valuetext={valueText ?? `${Math.round(clamp(value) * 100)}%`}
      aria-disabled={disabled || undefined}
      onKeyDown={(e) => {
        if (disabled) return
        const delta = e.shiftKey ? fineStep : step
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          e.preventDefault()
          e.stopPropagation()
          change(value + delta)
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          e.preventDefault()
          e.stopPropagation()
          change(value - delta)
        } else if (e.key === 'Home') {
          e.preventDefault()
          change(0)
        } else if (e.key === 'End') {
          e.preventDefault()
          change(1)
        }
      }}
      onMouseDown={(e) => {
        if (disabled) return
        e.preventDefault()
        valueAt(e.clientX)
        const move = (ev: MouseEvent): void => valueAt(ev.clientX)
        const up = (): void => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
          cleanupRef.current = null
        }
        cleanupRef.current = up
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
      }}
    >
      <div className={trackClassName}>
        <div className={fillClassName} style={{ transform: `scaleX(${clamp(value)})` }} />
      </div>
      {knob ? <span className="mini-vol-knob" style={{ left: `${clamp(value) * 100}%` }} /> : null}
    </div>
  )
}
