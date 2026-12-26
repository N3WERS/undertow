export const MOTION_KEY = 'undertow.motion'

export function loadMotionEnabled(): boolean {
  try {
    return localStorage.getItem(MOTION_KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveMotionEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(MOTION_KEY, enabled ? 'on' : 'off')
  } catch {
    /* приватный режим */
  }
}

export function applyMotionSetting(enabled: boolean): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.undertowMotion = enabled ? 'on' : 'off'
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('undertow:motion'))
}

export function motionIsReduced(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.undertowMotion === 'off') return true
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function onMotionChange(cb: () => void): () => void {
  const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  mq?.addEventListener?.('change', cb)
  window.addEventListener('undertow:motion', cb)
  return () => {
    mq?.removeEventListener?.('change', cb)
    window.removeEventListener('undertow:motion', cb)
  }
}
