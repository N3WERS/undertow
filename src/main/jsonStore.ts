/**
 * Надёжная персистентность JSON-состояния.
 *
 * Зачем свой helper: раньше каждый модуль писал `JSON.stringify` → `writeFile`
 * напрямую. Последствия, которые это давало:
 *  - параллельные записи (flow teardown + flow save, offline download + remove)
 *    перетирали друг друга, потому что оба читали одно состояние и писали целиком;
 *  - падение/выключение машины в момент записи оставляло обрезанный JSON, а
 *    `read()` глотал ошибку и возвращал пустое состояние — данные «исчезали»;
 *  - не было резервной копии, к которой можно откатиться.
 *
 * Здесь: сериализация по ключу (одна запись за раз), атомарная замена через
 * уникальный временный файл, `.bak` предыдущей ревизии и чтение с откатом на
 * бэкап, если основной файл битый.
 */
import fs from 'node:fs'
import path from 'node:path'
import { log } from './log'

const queues = new Map<string, Promise<void>>()

/** Что вернуть на битом файле: `null` — использовать `fallback`. */
export type CorruptHandler<T> = (error: Error, raw: string) => T | null

export interface ReadOptions<T> {
  /** что вернуть, если файла нет совсем */
  fallback: T
  /** что вернуть, если файл есть, но разобрать/провалидировать нельзя */
  onCorrupt?: CorruptHandler<T>
  /** дополнительная проверка формы: `false` — считаем содержимое битым */
  validate?: (value: unknown) => boolean
}

export interface ReadResult<T> {
  value: T
  /** true — файла не было (первый запуск), false — прочитан/восстановлен */
  missing: boolean
  /** true — читали из `.bak`, потому что основная ревизия битая */
  fromBackup: boolean
  /** true — данные были битые и не восстановились из бэкапа */
  corrupt: boolean
  /** сырой текст битого файла — нужен, чтобы сохранить его в `.corrupt` */
  corruptRaw?: string
}

/** Читает файл; `null` — файла нет, пустой или недоступен. */
function readRaw(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function parseRaw<T>(raw: string | null): T | null {
  if (raw === null || !raw.trim()) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

// После восстановления первая запись не должна заменить исправную копию битой.
const recovered = new Set<string>()

/**
 * Читает состояние, откатываясь на `.bak`. Никогда не бросает.
 *
 * Разница «файла нет» и «файл битый» принципиальна: вызвавший модуль не должен
 * перезаписывать живой файл пустым состоянием только потому, что разбор не удался.
 */
export function readJson<T>(file: string, options: ReadOptions<T>): ReadResult<T> {
  let exists = false
  try {
    exists = fs.existsSync(file)
  } catch {
    exists = false
  }

  if (exists) {
    const raw = readRaw(file)
    const parsed = parseRaw<T>(raw)
    const valid = parsed !== null && (options.validate?.(parsed) ?? true)
    if (valid) return { value: parsed as T, missing: false, fromBackup: false, corrupt: false }

    const text = raw ?? ''
    log('jsonStore: битый файл', path.basename(file))
    const backupRaw = readRaw(`${file}.bak`)
    const backup = parseRaw<T>(backupRaw)
    if (backup !== null && (options.validate?.(backup) ?? true)) {
      recovered.add(file)
      log('jsonStore: восстановлен из .bak', path.basename(file))
      return { value: backup, missing: false, fromBackup: true, corrupt: false, corruptRaw: text }
    }
    const rescued = options.onCorrupt?.(new Error('corrupt json'), text) ?? null
    if (rescued !== null) return { value: rescued, missing: false, fromBackup: false, corrupt: true, corruptRaw: text }
    return { value: options.fallback, missing: false, fromBackup: false, corrupt: true, corruptRaw: text }
  }

  // Основного файла нет — но бэкап мог остаться после неудачной записи.
  const backup = parseRaw<T>(readRaw(`${file}.bak`))
  if (backup !== null && (options.validate?.(backup) ?? true)) {
    log('jsonStore: основной файл пропал, читаем .bak', path.basename(file))
    return { value: backup, missing: false, fromBackup: true, corrupt: false }
  }
  return { value: options.fallback, missing: true, fromBackup: false, corrupt: false }
}

/**
 * Убирает битый файл с глаз долой: `file.corrupt` — чтобы его можно было
 * посмотреть/спасти вручную, и только потом пишется новое состояние.
 * `null` — сохранять нечего.
 */
export function quarantineCorrupt(file: string, raw: string | null | undefined): string | null {
  if (raw == null || !raw) return null
  const target = `${file}.corrupt`
  try {
    fs.writeFileSync(target, raw, 'utf8')
    return target
  } catch (e) {
    log('jsonStore: не удалось сохранить .corrupt', path.basename(file), e instanceof Error ? e.message : String(e))
    return null
  }
}

/**
 * Сериализованные записи: две параллельные записи в один файл идут строго по
 * очереди. Ошибка записи **доходит до вызывающего** (промис отклоняется): тихо
 * проглоченный `EPERM` на Windows раньше означал «пользователь видит сохранено,
 * а на диске старая ревизия».
 */
export function enqueue(file: string, task: () => void | Promise<void>): Promise<void> {
  const previous = queues.get(file) ?? Promise.resolve()
  // предыдущая запись могла упасть — следующая всё равно должна выполниться
  const result = previous.then(task, task)
  queues.set(file, result)
  // у вызывающих не всегда есть await (многие модули пишут fire-and-forget):
  // без этого обработчика отклонение стало бы unhandledRejection и уронило main
  result.catch((e: unknown) => {
    log('jsonStore: ошибка записи', path.basename(file), e instanceof Error ? e.message : String(e))
  })
  const cleanup = (): void => {
    if (queues.get(file) === result) queues.delete(file)
  }
  void result.then(cleanup, cleanup)
  return result
}

/** Windows: rename поверх открытого антивирусом/индексатором файла даёт EPERM/EBUSY. */
function isTransientWriteError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

/** Атомарная запись: уникальный tmp → fsync → `.bak` → rename поверх цели. */
function writeAtomicOnce(file: string, data: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, data, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (!recovered.has(file) && fs.existsSync(file)) {
      try {
        fs.copyFileSync(file, `${file}.bak`)
      } catch {
        // бэкап не критичен: без него запись всё равно атомарна
      }
    }
    fs.renameSync(tmp, file)
    recovered.delete(file)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* временный файл мог не создаться */
    }
    throw e
  }
}

const WRITE_ATTEMPTS = 5

async function writeAtomic(file: string, data: string): Promise<void> {
  const io = fs.promises
  const dir = path.dirname(file)
  await io.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    const handle = await io.open(tmp, 'wx')
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    // Копируем предыдущую ревизию только один раз, даже при повторных rename.
    if (!recovered.has(file)) {
      await io.copyFile(file, file + '.bak').catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') log('jsonStore: ошибка резервной копии', path.basename(file), err.message)
      })
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await io.rename(tmp, file)
        recovered.delete(file)
        return
      } catch (e) {
        if (!isTransientWriteError(e) || attempt >= WRITE_ATTEMPTS - 1) throw e
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt))
      }
    }
  } catch (e) {
    await io.rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

/** Изменения коллекции выполняются последовательно, кэш обновляется после записи. */
export function jsonTransactions<T>(file: () => string, read: () => T, commit: (next: T) => void) {
  return async function change<R>(mutate: (next: T) => R): Promise<R> {
    let result!: R
    const target = file()
    await enqueue(target, async () => {
      const next = structuredClone(read())
      result = mutate(next)
      await writeAtomic(target, JSON.stringify(next))
      commit(next)
    })
    return result
  }
}

/**
 * Атомарно пишет JSON: временный файл → fsync → rename поверх цели, старая
 * ревизия уезжает в `.bak`. Возвращает промис, который резолвится после записи
 * и **отклоняется** при ошибке — вызывающий обязан решить, что показать UI.
 */
export function writeJson(file: string, value: unknown, pretty = false): Promise<void> {
  return enqueue(file, () => writeAtomic(file, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)))
}

/**
 * Синхронная запись. Если в очереди уже есть запись этого файла, синхронная
 * запись обогнала бы её и оставила на диске устаревшую ревизию — поэтому в
 * таком случае задача ставится в ту же очередь (writeJsonSync больше не
 * перетирает более новую queued-запись).
 */
export function writeJsonSync(file: string, value: unknown, pretty = false): void {
  const data = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
  if (queues.has(file)) {
    void enqueue(file, () => writeAtomic(file, data)).catch(() => undefined)
    return
  }
  writeAtomicOnce(file, data)
}

/**
 * Дожидается всех незавершённых записей (вызывается на `before-quit`).
 * Ошибки уже доставлены вызывающим через отклонённые промисы — здесь они не
 * должны мешать выходу.
 */
export async function flushJsonWrites(): Promise<void> {
  // Пока ждём, модули могут поставить новые записи (например, downloads.flush
  // между итерациями), поэтому повторяем, пока очередь не опустеет.
  for (let round = 0; round < 20 && queues.size > 0; round += 1) {
    await Promise.all([...queues.values()].map((p) => p.catch(() => undefined)))
  }
}
