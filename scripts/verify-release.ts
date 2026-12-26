/**
 * Проверки релиза Undertow (F02, F17).
 *
 * Ловит рассинхрон, при котором релиз публикуется с неверным фидом обновлений
 * или с бандлом, собранным из устаревшего `out` (в CI находили APP_VERSION=0.8.4
 * при package.json 0.8.6).
 *
 * Запуск:
 *   node --experimental-strip-types scripts/verify-release.ts --tag v0.8.6
 *   node --experimental-strip-types scripts/verify-release.ts --artifacts
 *   node --experimental-strip-types scripts/verify-release.ts --artifacts --require-publisher
 *
 * Код возврата 0 — всё сошлось, иначе 1 с человекочитаемой причиной.
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = join(import.meta.dirname, '..')
const args = process.argv.slice(2)

function flag(name: string): string | null {
  const index = args.indexOf(name)
  if (index < 0 || index + 1 >= args.length) return null
  return args[index + 1]
}

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`)
  process.exit(1)
}

function readJson(relative: string): Record<string, unknown> {
  const path = join(root, relative)
  if (!existsSync(path)) fail(`нет файла ${relative}`)
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    fail(`${relative}: не разбирается как JSON — ${(error as Error).message}`)
  }
}

const pkg = readJson('package.json')
const version = String(pkg.version ?? '')
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`package.json: подозрительная версия "${version}" (ожидается semver)`)
}
console.log(`версия в package.json: ${version}`)

// --- F02: тег обязан совпадать с версией -----------------------------------
const tag = flag('--tag')
if (tag !== null) {
  if (!tag.startsWith('v')) {
    fail(`тег "${tag}" не похож на релизный (ожидается v${version})`)
  }
  if (tag !== `v${version}`) {
    fail(
      `тег "${tag}" не совпадает с package.json: ожидался "v${version}". ` +
        `Обнови version в package.json или перевыпусти тег.`
    )
  }
  console.log(`тег совпадает с версией: ${tag}`)
}

// --- F17: проверка артефактов сборки ---------------------------------------
if (args.includes('--artifacts')) {
  const releaseDir = resolve(root, flag('--dir') ?? 'release')
  // 1. latest.yml (фид обновлений) должен указывать ту же версию.
  const latestPath = join(releaseDir, 'latest.yml')
  if (!existsSync(latestPath)) fail('нет release/latest.yml — сборка установщика не удалась')
  const latest = readFileSync(latestPath, 'utf8')
  const latestMatch = /^version:\s*(\S+)\s*$/m.exec(latest)
  if (!latestMatch) fail('release/latest.yml: не найден version')
  if (latestMatch[1] !== version) {
    fail(`release/latest.yml: version=${latestMatch[1]}, а в package.json ${version}`)
  }
  console.log(`release/latest.yml: version=${latestMatch[1]}`)

  // 2. Установщик и blockmap существуют под той же версией.
  const setupName = `Undertow-Setup-${version}.exe`
  if (!existsSync(join(releaseDir, setupName))) {
    fail(`нет установщика release/${setupName}`)
  }
  const setupLines = latest
    .split(/\r?\n/)
    .filter((line) => line.includes('url:') && line.includes('.exe'))
  if (!setupLines.some((line) => line.includes(setupName))) {
    fail(`release/latest.yml не ссылается на ${setupName}`)
  }
  const setupPath = join(releaseDir, setupName)
  if (!existsSync(setupPath + '.blockmap')) fail('нет карты блоков для ' + setupName)
  const digest = createHash('sha512')
  for await (const chunk of createReadStream(setupPath)) digest.update(chunk)
  const expected = digest.digest('base64')
  const hashes = [...latest.matchAll(/^\s*sha512:\s*(\S+)\s*$/gm)]
  if (!hashes.length || hashes.some(match => match[1] !== expected)) {
    fail('SHA-512 установщика не совпадает с release/latest.yml')
  }
  console.log(`установщик и фид согласованы: ${setupName}`)

  // 3. Рендерер собран из актуальных исходников, а не из старого out:
  //    __APP_VERSION__ инлайнится в бандл как `APP_VERSION = "<версия>"`.
  //
  //    Только по флагу --bundle: в job'е публикации (где скачиваются готовые
  //    артефакты) каталога out/ нет — бандл проверяется на этапе сборки.
  if (args.includes('--bundle')) {
    // Ссылка на node_modules может оставить в архиве только прямые зависимости.
    // Проверяем разрешение обязательных зависимостей внутри самого app.asar.
    const { extractFile, listPackage } = await import('@electron/asar')
    const archive = join(releaseDir, 'win-unpacked', 'resources', 'app.asar')
    if (!existsSync(archive)) fail('нет app.asar')
    const paths = new Set(listPackage(archive).map(p => p.replaceAll('\\', '/').replace(/^\//, '')))
    const checked = new Set<string>()
    function checkPackage(dir: string): void {
      if (checked.has(dir)) return
      checked.add(dir)
      const manifest = JSON.parse(extractFile(archive, join(dir, 'package.json')).toString('utf8'))
      if (!dir && manifest.version !== version) fail('версия app.asar не совпадает с package.json')
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        if (manifest.optionalDependencies?.[name]) continue
        let base = dir
        while (!paths.has(base + 'node_modules/' + name + '/package.json')) {
          if (!base) fail(`В app.asar нет зависимости ${name} для ${manifest.name}`)
          base = base.slice(0, base.lastIndexOf('node_modules/'))
        }
        checkPackage(base + 'node_modules/' + name + '/')
      }
    }
    checkPackage('')
    console.log(`Проверено зависимостей в app.asar: ${checked.size - 1}`)
    const assetsDir = join(root, 'out', 'renderer', 'assets')
    if (!existsSync(assetsDir)) fail('нет out/renderer/assets — рендерер не собран')
    const bundles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
    const found = new Set<string>()
    for (const name of bundles) {
      const text = readFileSync(join(assetsDir, name), 'utf8')
      const pattern = /APP_VERSION\s*=\s*"([^"]*)"/g
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text)) !== null) found.add(match[1])
    }
    if (found.size === 0) {
      fail('в out/renderer/assets/*.js не найден APP_VERSION — проверь electron.vite.config.ts')
    }
    const stale = [...found].filter((value) => value !== version)
    if (stale.length) {
      fail(
        `рендерер собран из устаревшего out: APP_VERSION=${stale.join(', ')}, ` +
          `а package.json ${version}. Удали out/ и пересобери (electron-vite build).`
      )
    }
    console.log(`APP_VERSION в бандле: ${[...found].join(', ')}`)
  }

  // 4. Подписанный релиз: publisherName в app-update.yml — иначе electron-updater
  //    молча не проверяет подпись скачанного установщика (F01).
  if (args.includes('--require-publisher')) {
    const updatePath = join(releaseDir, 'win-unpacked', 'resources', 'app-update.yml')
    if (!existsSync(updatePath)) fail('нет release/win-unpacked/resources/app-update.yml')
    const update = readFileSync(updatePath, 'utf8')
    // electron-builder пишет publisherName и строкой (`publisherName: CN=...`),
    // и блок-списком (`publisherName:` + `  - CN=...`), поэтому сравниваем
    // «сплющенный» текст, а не одну строку.
    const flat = update.replace(/\s+/g, ' ')
    const match = /publisherName: (.*?)(?: [a-zA-Z0-9_.-]+:|$)/.exec(flat)
    const publisher = match ? match[1].trim() : ''
    if (publisher === '' || publisher === '[]' || publisher === 'null' || publisher === '~') {
      fail(
        'app-update.yml без publisherName: установщик не подписан, проверка подписи ' +
          'автообновлений не работает. Нужен CSC_LINK/CSC_KEY_PASSWORD и подпись.'
      )
    }
    console.log(`publisherName: ${publisher}`)
  }
}

console.log('\n✓ проверки релиза пройдены')
