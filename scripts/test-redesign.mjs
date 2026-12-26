// Изолированный QA-прогон редизайна: только фикстуры, без сети и реальных данных.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile, rm, stat, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'
import { build } from 'vite'

const homeOnly = process.argv.includes('--home')
const flowOnly = process.argv.includes('--flow')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
// Отдельный каталог для «Бездны».
// Путь можно переопределить через UNDERTOW_QA_OUT / UNDERTOW_QA_REPORT (или QA_OUT_DIR / QA_REPORT_FILE).
const outDir = resolve(process.env.UNDERTOW_QA_OUT || process.env.QA_OUT_DIR || '.probe/abyss-qa/screens')
const reportPath = resolve(process.env.UNDERTOW_QA_REPORT || process.env.QA_REPORT_FILE || '.probe/abyss-qa/report.md')
await mkdir(outDir, { recursive: true })
await mkdir(resolve(reportPath, '..'), { recursive: true })
const startedAt = Date.now()
const dir = await mkdtemp(join(tmpdir(), 'undertow-redesign-'))
try {
  await build({
    configFile: false,
    publicDir: false,
    base: './',
    define: { __HOME_ONLY__: String(homeOnly), __FLOW_ONLY__: String(flowOnly), __DEV__: 'false', __APP_VERSION__: JSON.stringify(pkg.version) },
    logLevel: 'error',
    build: {
      outDir: dir,
      emptyOutDir: false,
      minify: false,
      rolldownOptions: { input: 'scripts/redesign-qa.jsx', output: { entryFileNames: 'qa.mjs' } }
    }
  })
  await writeFile(
    join(dir, 'index.html'),
    `<!doctype html><html lang="ru"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; media-src blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:">
    <div id="root"></div><script type="module" src="./qa.mjs"></script></html>`
  )
  const outEscaped = outDir.replace(/\\/g, '\\\\')
  const reportEscaped = reportPath.replace(/\\/g, '\\\\')
  const launcher = join(dir, 'run.cjs')
  await writeFile(
    launcher,
    `
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
app.setPath('userData', path.resolve('profile'))
app.commandLine.appendSwitch('mute-audio')
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required')
const reportChunks = []
let exitTimer = null
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, useContentSize:true, titleBarStyle:"hidden", titleBarOverlay:{color:"#00000000",symbolColor:"#a5bdce",height:46},width: 1440, height: 900, webPreferences: { backgroundThrottling: false, offscreen: true } })
  win.webContents.setAudioMuted(true)
  win.webContents.on('console-message', async ev => {
    if (ev.message.startsWith('QA_REPORT:')) {
      // Копим base64-чанки и декодируем ОДИН раз в конце: поштучное декодирование
      // рвёт многобайтовые символы кириллицы на границах чанков.
      reportChunks.push(ev.message.slice('QA_REPORT:'.length))
      return
    }
    if (ev.message.startsWith('QA_CLICK:')) {
      const [, x, y] = ev.message.split(':')
      for (const type of ['mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, x: Number(x), y: Number(y), button: 'left', clickCount: 1 })
      }
      return
    }
    if (ev.message.startsWith('QA_SIZE:')) {
      const [, width, height] = ev.message.split(':')
      win.setContentSize(Number(width), Number(height))
      await new Promise(r => setTimeout(r, 260))
      await win.webContents.executeJavaScript('window.__qaSizeReady = true')
      return
    }
    if (ev.message.startsWith('QA_SHOT:')) {
      const [, name, width, height, delay] = ev.message.split(':')
      win.setContentSize(Number(width), Number(height))
      await new Promise(r => setTimeout(r, Number(delay) || 350))
      win.webContents.invalidate()
      await new Promise(r => setTimeout(r, 120))
      const shot = await win.webContents.capturePage({ x: 0, y: 0, width: Number(width), height: Number(height) }, { stayHidden: true, stayAwake: true })
      fs.writeFileSync(path.join('${outEscaped}', name + '.png'), shot.toPNG())
      await win.webContents.executeJavaScript('window.__qaShotReady = true')
      return
    }
    console.log(ev.message)
    if (ev.message === 'QA_DONE') {
      try { fs.writeFileSync('${reportEscaped}', Buffer.from(reportChunks.join(''), 'base64').toString('utf8')) } catch (e) { console.error('report write failed', e) }
      app.exit(0)
    }
    if (ev.message.startsWith('FAIL')) {
      try { fs.writeFileSync('${reportEscaped}', Buffer.from(reportChunks.join(''), 'base64').toString('utf8')) } catch {}
      app.exit(1)
    }
  })
  win.webContents.on('render-process-gone', (_e, details) => { console.error('renderer gone', details); app.exit(1) })
  setTimeout(() => { console.error('QA timeout'); app.exit(2) }, 420000)
  await win.loadFile(path.join(__dirname, 'index.html'))
}).catch(e => { console.error(e); app.exit(1) })
`
  )
  await mkdir(join(dir, 'profile'))
  const child = spawn(electron, ['--no-sandbox', '--disable-gpu', '--disable-crash-reporter', '--user-data-dir=' + join(dir, 'profile'), launcher], {
    cwd: dir,
    windowsHide: true,
    stdio: 'pipe',
    env: { ...process.env, ELECTRON_NO_ATTACH_CONSOLE: '1' }
  })
  child.stdout.pipe(process.stdout)
  let err = ''
  child.stderr.on('data', (c) => { err += c })
  process.exitCode = await new Promise((res, rej) => {
    child.once('error', rej)
    child.once('close', (c) => res(c ?? 1))
  })
  if (process.exitCode) console.error(err.slice(-1200))
  if (!process.exitCode && !flowOnly) {
    const required = homeOnly ? ['home.png','shelf.png','compact.png','releases.png','filtered.png'] : [
      ...['depth','aurora','vinyl','minimal','cinema'].map(id=>'mode-'+id+'.png'),
      ...['library-sort','library-import','theater-lyrics','theater-versions','settings-eq','queue','lyrics','versions','picker','more','album','library','settings','search','releases','playlists','playlist','river','map','saved','history'].map(id=>id+'-1000x660.png'),
      'artist-1000x660.png','artist-1440x900.png','home-1320x860.png','home-1920x1080.png','warm-1320x860.png',
      'memory-month-1000x660.png', 'taste-1440x900.png',
      'releases-1440x900.png', 'albums-1440x900.png', 'flow-options-1000x660.png', 'flow-live-1440x900.png', 'flow-live-1000x660.png',
      'splash-1000x660.png', 'splash-final-1000x660.png', 'home-1440x900.png', 'home-1000x660.png',
      'flow-1440x900.png', 'flow-1000x660.png', 'memory-1440x900.png', 'memory-1000x660.png',
      'library-1440x900.png', 'search-1440x900.png', 'playlists-1440x900.png', 'playlist-1440x900.png',
      'settings-1440x900.png', 'motion-off-1440x900.png', 'sound-1440x900.png', 'player-1440x900.png',
      'player-1000x660.png', 'player-1040x680.png', 'player-1200x760.png', 'theater-1440x900.png', 'theater-1000x660.png',
      'song-card-1440x900.png', 'mini-460x300.png', 'range-1000x660.png',
      'home-chart-1440x900.png', 'home-chart-1000x660.png', 'search-filled-1440x900.png',
      'settings-bottom-1440x900.png', 'flow-bottom-1000x660.png', 'queue-1440x900.png',
      'close-dialog-1440x900.png', 'palette-1440x900.png'
    ]
    for (const name of required) {
      try {
        const info = await stat(join(outDir, name))
        if (info.size < 12000) throw Error('screenshot too small')
        // Актуальность: снимок обязан быть перезаписан этим прогоном.
        if (info.mtimeMs < startedAt - 1000) throw Error('screenshot stale (mtime ' + new Date(info.mtimeMs).toISOString() + ')')
      } catch (e) {
        console.error('QA screenshot missing/bad:', name, e.message)
        process.exitCode = 1
      }
    }
    let report = ''
    if (!homeOnly) try {
      report = await readFile(reportPath, 'utf8')
      if (report.length < 2000) throw Error('report too small: ' + report.length + ' bytes')
      if (!report.includes('## Выполненные проверки')) throw Error('report has no checks section')
      const checked = (report.match(/^- QA-/gm) || []).length
      if (checked < 100) throw Error('too few recorded checks: ' + checked)
      console.log('QA_REPORT_OK', report.length, 'bytes,', checked, 'checks')
    } catch (e) {
      console.error('QA report missing/bad:', e.message)
      process.exitCode = 1
    }
    if (!process.exitCode) console.log('QA_SCREENSHOTS_OK', required.length)
  }
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
