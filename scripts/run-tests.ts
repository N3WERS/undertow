/**
 * Запуск тестов в одном процессе.
 *
 * Зачем свой раннер вместо `node --test`: тестам нужны два нестандартных
 * поведения, которые нельзя задать флагами CLI:
 *  1. резолв расширений — исходники импортируют друг друга без `.ts`;
 *  2. подмена `electron` на заглушку — иначе импорт main-модулей падает на
 *     CommonJS-пакете Electron в чистом node.
 * Node's built-in test runner загружает каждый файл в отдельном процессе и эти
 * хуки не переиспользует, поэтому файлы импортируются напрямую в один процесс:
 * встроенный `node:test` исполняет зарегистрированные `describe/it` в конце
 * работы процесса.
 *
 * Запуск: npm test
 */
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// Запуск: npm test
// Две вещи, которые нужны тестам под `--experimental-strip-types`:
//  1. исходники импортируют друг друга без расширения (`./log`) — дописываем `.ts`;
//  2. `import { app } from 'electron'` в чистом node не связывается как ESM
//     (пакет CommonJS), поэтому подменяем его на безопасную заглушку: тестам
//     нужна только чистая логика, без реального Electron.
const sandbox = fs.mkdtempSync(path.join(tmpdir(), 'undertow-tests-'))
process.env.TEMP = sandbox
process.on('exit', () => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }))

const ELECTRON_STUB = [
  'const noop = () => undefined;',
  // userData во временном каталоге: модули логирования/JSON при записи дёргают
  // app.getPath, и глобальный throw из таймера ломал бы прогон тестов
  'const tmp = (process.env.TEMP || process.env.TMPDIR || ".").replace(/[\\\\/]+$/, "");',
  'const app = { getPath: (name) => name === "userData" ? tmp + "/undertow-test-stub" : tmp, getVersion: () => "0.0.0-test", isPackaged: false };',
  'export { app };',
  'export const safeStorage = { isEncryptionAvailable: () => false };',
  'export const ipcMain = { handle: noop, on: noop, removeHandler: noop };',
  'export const shell = { openExternal: async () => undefined };',
  'export const dialog = {};',
  'export const BrowserWindow = class {};',
  'export default { app, safeStorage, ipcMain, shell, dialog, BrowserWindow };'
].join('\n')

const ELECTRON_URL = 'dsh-electron-stub:electron'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: ELECTRON_URL, shortCircuit: true }
    }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (!specifier.startsWith('.') && !specifier.startsWith('/')) throw e
      const parent = context.parentURL ? path.dirname(fileURLToPath(context.parentURL)) : root
      const base = path.resolve(parent, specifier)
      for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
      throw e
    }
  },
  load(url, context, nextLoad) {
    if (url === ELECTRON_URL) {
      return { format: 'module', source: ELECTRON_STUB, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'release' || entry.name === 'out') continue
      walk(full, out)
    } else if (entry.name.endsWith('.test.ts')) {
      out.push(full)
    }
  }
  return out
}

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const files = only.length ? only.map((f) => path.resolve(f)) : walk(path.join(root, 'src'))

if (!files.length) {
  process.stdout.write('Не найдено ни одного *.test.ts\n')
  process.exitCode = 1
} else {
  for (const file of files) await import(pathToFileURL(file).href)
}
