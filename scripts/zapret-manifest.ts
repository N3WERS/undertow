/**
 * Пересобирает `resources/zapret/manifest.json` — хэши бинарей zapret.
 *
 * Манифест проверяется в `src/main/dpi.ts` перед запуском winws с повышением
 * прав: если файл в `resources/zapret/bin` подменили, обход не включится.
 * Запускать после обновления winws/WinDivert:
 *
 *   npm run zapret:manifest
 *
 * Дополнительно сверяем хэши сторонних бинарей с закреплённым списком
 * `scripts/zapret-pinned.json` (F09): обновление winws/WinDivert/cygwin — это
 * осознанное действие, которое должно сопровождаться правкой pin-файла и
 * NOTICE, а не «случайно попавший» бинарник в PR.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', 'resources', 'zapret')
const resourcesRoot = join(import.meta.dirname, '..', 'resources')
const bin = join(root, 'bin')

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walk(dir: string, prefix: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

// Закреплённые хэши сторонних бинарей. Меняются только вместе с версией набора
// и обновлением resources/zapret/NOTICE.md.
const pinnedPath = join(import.meta.dirname, 'zapret-pinned.json')
interface Pinned {
  note?: string
  files: Record<string, string>
}
const pinned = JSON.parse(readFileSync(pinnedPath, 'utf8')) as Pinned

const files: Record<string, string> = {}
for (const rel of walk(bin, 'bin').sort()) {
  const hash = sha256(join(root, rel))
  files[rel] = hash
  console.log(`${hash}  ${rel} (${statSync(join(root, rel)).size} b)`)
}

// Сам helper тоже проверяем: подмена UndertowDpiService.exe даёт SYSTEM-процесс
// из чужого файла, а он запускается от имени службы.
const helper = 'UndertowDpiService.exe'
files[helper] = sha256(join(root, helper))
console.log(`${files[helper]}  ${helper} (${statSync(join(root, helper)).size} b)`)

// Сверка с pin-файлом: третья сторона не должна меняться незаметно.
const mismatch: string[] = []
for (const [rel, expected] of Object.entries(pinned.files)) {
  if (!files[rel]) {
    mismatch.push(`${rel}: нет в поставке (pin есть)`)
    continue
  }
  if (files[rel] !== expected) mismatch.push(`${rel}: ${files[rel]} != pin ${expected}`)
}
if (mismatch.length) {
  console.error('\nХэши сторонних бинарей не совпадают с scripts/zapret-pinned.json:')
  for (const line of mismatch) console.error(`  - ${line}`)
  console.error(
    'Если бинарник обновлён осознанно — обнови scripts/zapret-pinned.json и resources/zapret/NOTICE.md.'
  )
  process.exit(1)
}

// SMTC-helper (F16) лежит в resources/bin: это обычный процесс пользователя, не
// SYSTEM, поэтому в files (которые src/main/dpi.ts сверяет относительно
// resources/zapret) его не положить. Хэш фиксируем в отдельном аддитивном поле
// manifest.additionalFiles — формат манифеста расширяется только добавлением
// поля, старый reader его игнорирует. Проверка этого хэша — отдельная задача
// (нужна правка src/main/smtc.ts), сейчас поле нужно для аудита поставки.
const additionalFiles: Record<string, string> = {}
const smtcHelper = join(resourcesRoot, 'bin', 'UndertowSmtcService.exe')
if (existsSync(smtcHelper)) {
  additionalFiles['bin/UndertowSmtcService.exe'] = sha256(smtcHelper)
  console.log(
    `${additionalFiles['bin/UndertowSmtcService.exe']}  bin/UndertowSmtcService.exe (${statSync(smtcHelper).size} b)`
  )
} else {
  console.warn('resources/bin/UndertowSmtcService.exe ещё не собран — хэш helper\'а в манифест не попал')
}

const manifest = {
  version: 1,
  algorithm: 'sha256',
  files,
  ...(Object.keys(additionalFiles).length ? { additionalFiles } : {})
}
writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`manifest: ${join(root, 'manifest.json')} (${Object.keys(files).length} files)`)
