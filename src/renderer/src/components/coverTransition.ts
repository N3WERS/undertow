import { motionIsReduced, onMotionChange } from '../lib/motion'

let activeCleanup: (() => void) | null = null

// Оба направления используют одну систему координат окна. Снимок обложки
// живёт за пределами React, поэтому при закрытии можно сразу убрать Театр.
function animateBetween(source: HTMLElement, destination: HTMLElement, duration: number): void {
  activeCleanup?.()
  if (motionIsReduced() || document.hidden || !source.animate) return
  const from = source.getBoundingClientRect()
  const to = destination.getBoundingClientRect()
  if (!from.width || !from.height || !to.width || !to.height) return
  const image = source instanceof HTMLImageElement ? source : source.querySelector('img')
  if (!image?.complete || !image.naturalWidth) return
  const clone = image.cloneNode(false) as HTMLImageElement
  clone.className = 'cover-flight-clone'
  clone.loading = 'eager'
  clone.setAttribute('aria-hidden', 'true')
  Object.assign(clone.style, {
    position: 'fixed', pointerEvents: 'none', zIndex: '900', objectFit: 'cover',
    left: from.left + 'px', top: from.top + 'px', width: from.width + 'px', height: from.height + 'px',
    transformOrigin: 'top left', boxShadow: '0 18px 42px rgba(0,0,0,.4)'
  })
  document.body.appendChild(clone)
  const before = destination.style.visibility
  destination.style.visibility = 'hidden'
  const animation = clone.animate([
    { transform: 'none', borderRadius: getComputedStyle(source).borderRadius },
    {
      transform: 'translate(' + (to.left - from.left) + 'px,' + (to.top - from.top) + 'px) scale(' +
        to.width / from.width + ',' + to.height / from.height + ')',
      borderRadius: getComputedStyle(destination).borderRadius
    }
  ], { duration, easing: 'cubic-bezier(.22,.75,.22,1)', fill: 'forwards' })

  const cleanup = () => {
    if (activeCleanup !== cleanup) return
    activeCleanup = null
    unsubscribe()
    document.removeEventListener('visibilitychange', cleanup)
    window.removeEventListener('resize', cleanup)
    animation.cancel()
    clone.remove()
    destination.style.visibility = before
  }
  activeCleanup = cleanup
  const unsubscribe = onMotionChange(cleanup)
  document.addEventListener('visibilitychange', cleanup)
  window.addEventListener('resize', cleanup)
  animation.onfinish = cleanup
  animation.oncancel = cleanup
}

export function cancelCoverTransition(): void {
  activeCleanup?.()
}

export function animateCoverIn(source: HTMLElement, destination: HTMLElement): void {
  animateBetween(source, destination, 300)
}

export function animateCoverOut(source: HTMLElement, destination: HTMLElement): void {
  animateBetween(source, destination, 260)
}

// В режимах без обложки на входе работает плавное появление самого Театра.
export function animateFallbackOut(playerCover: HTMLElement | null): void {
  activeCleanup?.()
  if (motionIsReduced() || document.hidden) return
  playerCover?.animate?.([{ opacity: 0.35, transform: 'scale(.92)' }, { opacity: 1, transform: 'none' }], {
    duration: 220, easing: 'ease-out'
  })
}
