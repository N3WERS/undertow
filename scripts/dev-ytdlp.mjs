/**
 * Ставит dev-копию yt-dlp в отдельный venv рядом с userData.
 *
 * Зачем: встроенный `resources/bin/yt-dlp.exe` — PyInstaller-сборка. На машинах
 * с включённым Smart App Control / строгим антивирусом она может не суметь
 * распаковаться во временную папку (`Failed to create parent directory
 * structure`), и приложение остаётся без YouTube-фолбэка. В dev-режиме main
 * умеет брать yt-dlp из этого venv (`python -m yt_dlp`), в собранном
 * приложении по-прежнему используется только встроенный бинарник.
 *
 * Запуск: `npm run ytdlp:dev` (нужен uv: https://docs.astral.sh/uv/).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
/** `dev:safe` запускает Electron с `--user-data-dir=.devdata` — туда и ставим. */
const userData = process.env.UNDERTOW_USER_DATA
  ? resolve(process.env.UNDERTOW_USER_DATA)
  : join(root, '.devdata')
const venv = join(userData, 'ytdlp-venv')
const python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

function findUv() {
  const fromPath = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => join(dir, process.platform === 'win32' ? 'uv.exe' : 'uv'))
    .find((candidate) => candidate && existsSync(candidate))
  if (fromPath) return fromPath
  const fallback = process.platform === 'win32' ? 'D:/Tools/uv/uv.exe' : '/usr/local/bin/uv'
  return existsSync(fallback) ? fallback : null
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    // uv по умолчанию кэширует вне workspace; свой кэш не мешает и не спорит за lock
    env: { ...process.env, UV_CACHE_DIR: join(userData, 'uv-cache') }
  })
  if (result.status !== 0) {
    console.error(`\nКоманда не удалась: ${cmd} ${args.join(' ')} (код ${result.status ?? '?'})`)
    process.exit(result.status ?? 1)
  }
}

const uv = findUv()
if (!uv) {
  console.error(
    'Не нашёл uv. Поставь его (https://docs.astral.sh/uv/) или скажи приложению явный путь:\n' +
      '  UNDERTOW_YTDLP=C:\\path\\to\\yt-dlp.exe npm run dev:safe'
  )
  process.exit(1)
}

console.log(`[ytdlp:dev] uv: ${uv}`)
console.log(`[ytdlp:dev] venv: ${venv}`)
mkdirSync(userData, { recursive: true })
if (!existsSync(python)) run(uv, ['venv', venv, '--python', '3.12'])
run(uv, ['pip', 'install', '--python', python, '--upgrade', 'yt-dlp'])

// Проверка запуска: в некоторых песочницах spawn с pipe-ами запрещён (EPERM),
// поэтому используем inherit и не считаем такую ошибку провалом установки.
const check = spawnSync(python, ['-m', 'yt_dlp', '--version'], { stdio: 'inherit' })
if (check.error) {
  console.log('\n[ytdlp:dev] установка прошла; проверить запуск из этого окружения не удалось.')
  console.log('[ytdlp:dev] перезапусти `npm run dev:safe` — main подхватит venv сам.')
  process.exit(0)
}
if (check.status !== 0) {
  console.error(`yt-dlp установился, но вернул код ${check.status ?? '?'}.`)
  process.exit(1)
}
console.log('[ytdlp:dev] готово. Перезапусти `npm run dev:safe` — main подхватит venv сам.')
