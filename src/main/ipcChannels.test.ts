/**
 * Дрейф IPC-каналов: каждый канал, который preload вызывает через
 * `ipcRenderer.invoke/send`, должен быть зарегистрирован в main, и наоборот.
 *
 * Зачем тест, а не ревью: несовпадение имён каналов не ловится `tsc` (строки),
 * а проявляется как «ничего не происходит» в проде. Здесь обе стороны читаются
 * из исходников, поэтому тест не требует Electron.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

const root = path.resolve(process.cwd(), 'src')

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

/** Каналы, которые main регистрирует (`ipcMain.handle/on`), включая шаблоны `onXxx`. */
function mainChannels(): Set<string> {
  const source = read(path.join('main', 'ipc.ts'))
  const out = new Set<string>()
  for (const match of source.matchAll(/ipcMain\.(?:handle|on)\(\s*'([^']+)'/g)) out.add(match[1] as string)
  // регистрации из других модулей (например, окно/обновления)
  for (const file of fs.readdirSync(path.join(root, 'main'))) {
    if (!file.endsWith('.ts')) continue
    const text = read(path.join('main', file))
    for (const match of text.matchAll(/ipcMain\.(?:handle|on)\(\s*'([^']+)'/g)) out.add(match[1] as string)
  }
  return out
}

/** Каналы, которые рендерер дёргает через preload. */
function preloadChannels(): Set<string> {
  const source = read(path.join('preload', 'index.ts'))
  const out = new Set<string>()
  for (const match of source.matchAll(/ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g)) out.add(match[1] as string)
  return out
}

describe('IPC: каналы preload и main не расходятся', () => {
  it('у каждого вызова из preload есть обработчик в main', () => {
    const main = mainChannels()
    const missing = [...preloadChannels()].filter((channel) => !main.has(channel)).sort()
    assert.deepEqual(missing, [], `preload вызывает каналы без обработчика: ${missing.join(', ')}`)
  })

  it('у каждого обработчика в main есть вызов из preload', () => {
    const preload = preloadChannels()
    const orphan = [...mainChannels()].filter((channel) => !preload.has(channel) && !channel.startsWith('debug:')).sort()
    assert.deepEqual(orphan, [], `main слушает каналы, которые никто не вызывает: ${orphan.join(', ')}`)
  })
})
