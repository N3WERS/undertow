import { app } from 'electron'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const name = 'Undertow Flow 4 Preview'
export const flowPreview = app.isPackaged &&
  (app.getName() === name || process.execPath.endsWith(name + '.exe'))

// Imported before stores, Chromium's single-instance lock and updater initialization.
if (flowPreview && !app.commandLine.hasSwitch('user-data-dir')) {
  const root = join(app.getPath('appData'), name)
  mkdirSync(root, { recursive: true })
  app.setPath('userData', root)
  app.setPath('sessionData', root)
}
