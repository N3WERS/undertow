// Local media and mocked IPC only. Each run gets a private Chromium profile.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { build } from 'vite'

const dir = await mkdtemp(join(tmpdir(), 'undertow-electron-'))
const flowStress = process.argv.includes('--flow-stress')
try {
  await build({
    configFile: false, publicDir: false, logLevel: 'error',
    define: { __FLOW_STRESS__: JSON.stringify(flowStress) },
    build: {
      outDir: dir, emptyOutDir: false, minify: false,
      rolldownOptions: { input: 'scripts/electron-check.jsx', output: { entryFileNames: 'check.mjs' } }
    }
  })
  await writeFile(join(dir, 'index.html'), `<!doctype html>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; media-src blob:; img-src 'self' data:; style-src 'unsafe-inline'">
    <main></main><script type="module" src="./check.mjs"></script>`)
  const launcher = join(dir, 'run.cjs')
  await writeFile(launcher, `
    const { app, BrowserWindow } = require('electron')
    app.setPath('userData',require('node:path').resolve('profile'))
    app.commandLine.appendSwitch('mute-audio')
    app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required')
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, offscreen: true } })
      win.webContents.setAudioMuted(true)
      win.webContents.on('console-message', async ev => {
        if (ev.message === 'SONG_CARD_READY' && process.env.UNDERTOW_SONG_QA) {
          win.setContentSize(1000, 860)
          await new Promise(resolve => setTimeout(resolve, 120))
          const shot = await win.webContents.capturePage()
          require('node:fs').writeFileSync(process.env.UNDERTOW_SONG_QA, shot.toPNG())
        }
        if (ev.message.startsWith('THEATER_SIZE:')) {
          const small = ev.message.endsWith('small')
          win.setContentSize(small ? 1000 : 1100, small ? 660 : 760)
        }
        if (ev.message.startsWith('SAVE_IMMERSION:')) {
          const name = ev.message.slice(15).replace(/[^a-zа-яё0-9_-]+/gi, '-').toLowerCase()
          if (process.env.UNDERTOW_IMMERSION_QA) {
            win.webContents.invalidate()
            await new Promise(resolve => setTimeout(resolve, 160))
            const shot = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
            require('node:fs').mkdirSync(process.env.UNDERTOW_IMMERSION_QA, { recursive: true })
            require('node:fs').writeFileSync(require('node:path').join(process.env.UNDERTOW_IMMERSION_QA, name + '.png'), shot.toPNG())
          }
          await win.webContents.executeJavaScript('window.shotReady = true')
        }
        console.log(ev.message)
        if (ev.message === 'PASS') app.exit(0)
        if (ev.message.startsWith('FAIL')) app.exit(1)
      })
      setTimeout(() => app.exit(2), ${flowStress ? 180000 : 60000})
      await win.loadFile(require('node:path').join(__dirname, 'index.html'))
    }).catch(e => { console.error(e); app.exit(1) })
  `)
  await mkdir(join(dir, 'profile'))
  // Sandbox switches apply only to this hidden fixture with local files and no IPC bridge.
  const child = spawn(electron, ['--no-sandbox', '--disable-gpu', '--disable-crash-reporter', '--user-data-dir=' + join(dir, 'profile'), launcher], {
    cwd: dir, windowsHide: true, stdio: 'pipe', env: { ...process.env, UNDERTOW_SONG_QA: process.env.UNDERTOW_SONG_QA === '1' ? join(process.cwd(), '.probe', 'song-qa', 'screen.png') : '', UNDERTOW_IMMERSION_QA: process.env.UNDERTOW_IMMERSION_QA === '1' ? join(process.cwd(), '.probe', 'immersion-qa') : '', ELECTRON_NO_ATTACH_CONSOLE: '1' }
  })
  child.stdout.pipe(process.stdout)
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics += chunk })
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code ?? 1))
  })
  if (process.exitCode) console.error('Electron test exit', process.exitCode, diagnostics.slice(-500))
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
