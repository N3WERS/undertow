// Одноразовая генерация иконок из единого модуля brand.ts.
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'
import { build } from 'vite'

const dir = await mkdtemp(join(tmpdir(), 'undertow-brand-'))
try {
  await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      outDir: dir,
      emptyOutDir: false,
      minify: false,
      rolldownOptions: { input: 'scripts/brand-render.jsx', output: { entryFileNames: 'brand.mjs' } }
    }
  })
  await writeFile(
    join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8"><script type="module" src="./brand.mjs"></script>`
  )
  const outBuild = resolve('build')
  const outAsset = resolve('src/renderer/src/assets')
  const launcher = join(dir, 'run.cjs')
  await writeFile(
    launcher,
    `
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
app.setPath('userData', path.resolve('profile'))
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } })
  await win.loadFile(path.join(__dirname, 'index.html'))
  for (let i = 0; i < 100; i++) {
    if (await win.webContents.executeJavaScript('window.__brandReady === true')) break
    await new Promise(r => setTimeout(r, 40))
  }
  const png = async (size, mode) => {
    const url = await win.webContents.executeJavaScript('window.__brandPng(' + size + ',' + JSON.stringify(mode) + ')')
    return Buffer.from(url.split(',')[1], 'base64')
  }
  const out = ${JSON.stringify(outBuild)}
  const assets = ${JSON.stringify(outAsset)}
  fs.mkdirSync(out, { recursive: true })
  fs.mkdirSync(assets, { recursive: true })
  fs.writeFileSync(path.join(out, 'icon.png'), await png(512, 'box'))
  fs.writeFileSync(path.join(out, 'window-256.png'), await png(256, 'box'))
  fs.writeFileSync(path.join(out, 'tray-16.png'), await png(16, 'tray'))
  fs.writeFileSync(path.join(assets, 'app-icon.png'), await png(192, 'box'))
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const layers = []
  // Chromium на некоторых версиях Windows не читает сжатые кадры внутри ICO.
  // DIB хранит BGRA снизу вверх и отдельную однобитную маску, выровненную по DWORD.
  for (const size of sizes) {
    const mode = size === 16 ? 'tray' : 'box'
    const pixels = await win.webContents.executeJavaScript('window.__brandPixels(' + size + ',' + JSON.stringify(mode) + ')')
    const maskStride = 4 * Math.ceil(size / 32)
    const mask = 40 + size * size * 4
    const dib = Buffer.alloc(mask + maskStride * size)
    dib.writeUInt32LE(40, 0)
    dib.writeUInt32LE(size, 4)
    dib.writeUInt32LE(size * 2, 8)
    dib.writeUInt16LE(1, 12)
    dib.writeUInt16LE(32, 14)
    dib.writeUInt32LE(size * size * 4, 20)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const input = ((size - 1 - y) * size + x) * 4
        const output = 40 + (y * size + x) * 4
        dib[output] = pixels[input + 2]
        dib[output + 1] = pixels[input + 1]
        dib[output + 2] = pixels[input]
        dib[output + 3] = pixels[input + 3]
        if (!pixels[input + 3]) dib[mask + y * maskStride + (x >> 3)] |= 128 >> (x & 7)
      }
    }
    layers.push([size, dib])
  }
  const header = Buffer.alloc(6 + layers.length * 16)
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(layers.length, 4)
  let offset = header.length
  layers.forEach(([size, buf], i) => {
    const e = 6 + i * 16
    header.writeUInt8(size === 256 ? 0 : size, e)
    header.writeUInt8(size === 256 ? 0 : size, e + 1)
    header.writeUInt8(0, e + 2); header.writeUInt8(0, e + 3)
    header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6)
    header.writeUInt32LE(buf.length, e + 8); header.writeUInt32LE(offset, e + 12)
    offset += buf.length
  })
  fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, ...layers.map(([, b]) => b)]))
  console.log('BRAND_ICONS_OK')
  app.exit(0)
}).catch(e => { console.error(e); app.exit(1) })
`
  )
  await mkdir(join(dir, 'profile'))
  const child = spawn(electron, ['--no-sandbox', '--disable-gpu', launcher, '--user-data-dir=' + join(dir, 'profile')], {
    cwd: dir,
    windowsHide: true,
    stdio: 'inherit'
  })
  const code = await new Promise((res, rej) => {
    child.once('error', rej)
    child.once('close', (c) => res(c ?? 1))
  })
  if (code) process.exitCode = code
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
