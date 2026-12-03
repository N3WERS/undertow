/**
 * Минимальный тест-раннер для машины, где sandbox запрещает esbuild/vitest
 * спавнить дочерние процессы (`spawn EPERM`). Использует встроенный в Node 22
 * `--experimental-strip-types`, поэтому не тянет сборщик.
 *
 * Контракт тест-файла:
 *   import { test, expect } from '../testing/harness.ts'
 *   test('имя', () => { expect(a).toBe(b) })
 *
 * Запуск: `node --experimental-strip-types --test-reporter=spec scripts/run-tests.ts`
 * (пути внутри импортов должны быть с расширением `.ts` — strip-types не разрешает
 * расширения, поэтому тесты-логика кладутся рядом с исходниками и импортируют
 * соседей с явным `.ts`).
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

type Fn = () => void | Promise<void>

interface Case {
  name: string
  fn: Fn
  file: string
}

const cases: Case[] = []
let currentFile = ''

export function test(name: string, fn: Fn): void {
  cases.push({ name, fn, file: currentFile })
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao)
  const bk = Object.keys(bo)
  if (ak.length !== bk.length) return false
  return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]))
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export const expect = (actual: unknown) => ({
  toBe: (expected: unknown): void => {
    if (!Object.is(actual, expected)) throw new Error(`ожидалось ${fmt(expected)}, получено ${fmt(actual)}`)
  },
  toEqual: (expected: unknown): void => {
    if (!deepEqual(actual, expected)) throw new Error(`ожидалось ${fmt(expected)}, получено ${fmt(actual)}`)
  },
  toBeGreaterThan: (expected: number): void => {
    if (!(Number(actual) > expected)) throw new Error(`ожидалось > ${expected}, получено ${fmt(actual)}`)
  },
  toBeLessThan: (expected: number): void => {
    if (!(Number(actual) < expected)) throw new Error(`ожидалось < ${expected}, получено ${fmt(actual)}`)
  },
  toBeTruthy: (): void => {
    if (!actual) throw new Error(`ожидалось истинное значение, получено ${fmt(actual)}`)
  },
  toBeFalsy: (): void => {
    if (actual) throw new Error(`ожидалось ложное значение, получено ${fmt(actual)}`)
  },
  toContain: (expected: unknown): void => {
    if (typeof actual === 'string' && typeof expected === 'string') {
      if (!actual.includes(expected)) throw new Error(`ожидалось вхождение ${fmt(expected)} в ${fmt(actual)}`)
      return
    }
    if (Array.isArray(actual) && !actual.some((v) => deepEqual(v, expected))) {
      throw new Error(`ожидалось наличие ${fmt(expected)} среди ${fmt(actual)}`)
    }
  }
})

/** Совместимость с привычным `describe`: просто группирует имя кейса. */
export function describe(name: string, fn: () => void): void {
  const prev = currentFile
  currentFile = `${prev} › ${name}`
  fn()
  currentFile = prev
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'release') continue
      walk(full, out)
    } else if (/\.test\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

async function main(): Promise<void> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const files = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const targets = files.length
    ? files.map((f) => path.resolve(f))
    : walk(path.join(root, 'src'))

  for (const file of targets) {
    const rel = path.relative(root, file)
    currentFile = rel
    cases.length = 0
    // `harness.ts` здесь импортируется самим тестом; загрузка кейсов происходит
    // по side-effect, поэтому просто импортируем модуль.
    await import(pathToFileURL(file).href)
    let failed = 0
    for (const c of cases) {
      try {
        await c.fn()
        process.stdout.write(`  ✓ ${c.file}\n`)
      } catch (e) {
        failed++
        process.stdout.write(`  ✗ ${c.file}\n    ${e instanceof Error ? e.message : String(e)}\n`)
      }
    }
    failedCount += failed
    totalCount += cases.length
  }

  const ok = failedCount === 0
  process.stdout.write(
    `\n${ok ? 'PASS' : 'FAIL'}: ${totalCount - failedCount}/${totalCount} тестов\n`
  )
  if (!ok) process.exitCode = 1
}

let failedCount = 0
let totalCount = 0

void main().catch((e: unknown) => {
  process.stdout.write(`\nFAIL: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`)
  process.exitCode = 1
})
