import { drawBrandMark, drawTrayMark } from '../src/renderer/src/brand'

function renderMark(size, mode) {
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  if (mode === 'tray') drawTrayMark(c)
  else drawBrandMark(c, { box: mode === 'box' })
  return c
}

window.__brandPng = (size, mode) => renderMark(size, mode).toDataURL('image/png')
window.__brandPixels = (size, mode) => Array.from(renderMark(size, mode).getContext('2d').getImageData(0, 0, size, size).data)
window.__brandReady = true
