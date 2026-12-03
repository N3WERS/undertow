/**
 * Пересобирает `resources/zapret/manifest.json` — хэши бинарей zapret.
 *
 * Манифест проверяется в `src/main/dpi.ts` перед запуском winws с повышением
 * прав: если файл в `resources/zapret/bin` подменили, обход не включится.
 * Запускать после обновления winws/WinDivert:
 *
 *   npm run zapret:manifest
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', 'resources', 'zapret')
const bin = join(root, 'bin')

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

const files: Record<string, string> = {}
for (const rel of walk(bin, 'bin').sort()) {
  const bytes = readFileSync(join(root, rel))
  files[rel] = createHash('sha256').update(bytes).digest('hex')
  console.log(`${files[rel]}  ${rel} (${statSync(join(root, rel)).size} b)`)
}

// Сам helper тоже проверяем: подмена UndertowDpiService.exe даёт SYSTEM-процесс
// из чужого файла, а он запускается от имени службы.
const helper = 'UndertowDpiService.exe'
const helperBytes = readFileSync(join(root, helper))
files[helper] = createHash('sha256').update(helperBytes).digest('hex')
console.log(`${files[helper]}  ${helper} (${statSync(join(root, helper)).size} b)`)

const manifest = { version: 1, algorithm: 'sha256', files }
writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`manifest: ${join(root, 'manifest.json')} (${Object.keys(files).length} files)`)
