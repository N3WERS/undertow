/**
 * Кэш с жёстким лимитом записей и вытеснением самой старой записи (LRU).
 *
 * Зачем отдельный модуль: в main-процессе было больше десятка «голых» Map —
 * кэши потоков, артистов, альбомов, годов, версий, текстов и «плохих» видео.
 * Они росли бесконечно (каждый заход в новый артист добавлял записи навсегда),
 * а TTL проверялся только при чтении, поэтому просроченные ключи копились тоже.
 *
 * Здесь всё в одном месте и без зависимостей от Electron — модуль тестируется
 * обычным Node. `Map` в JS хранит порядок вставки, поэтому «самая старая» запись —
 * это первый ключ; при чтении (`get`/`peek`) запись переносится в конец, то есть
 * вытесняется не просто самая старая по вставке, а самая давно использованная.
 */
export interface LruOptions {
  /** сколько ключей максимум хранить; меньше одного — берём один */
  max?: number
  /** TTL по умолчанию; 0 или пусто — записи не протухают */
  ttlMs?: number
  /** часы для тестов */
  now?: () => number
}

interface Bucket<V> {
  value: V
  at: number
  /** -1 — живёт по общему TTL кэша */
  ttl: number
}

const DEFAULTS: Required<Pick<LruOptions, 'max'>> = { max: 500 }

/**
 * Раз во сколько вставок TTL-кэш прореживает просроченные записи.
 * Чистка «на каждой вставке» была бы лишним O(n) на горячем пути, а «только
 * при чтении» оставляла мёртвый груз: записи, которые больше никто не
 * запросит, занимали место и мешали вытеснению живых.
 */
export const LRU_SWEEP_EVERY = 64

export class LruCache<V> {
  private readonly map = new Map<string, Bucket<V>>()
  private readonly max: number
  private readonly ttlMs: number
  private readonly clock: () => number
  /** вставок с последней периодической чистки протухшего */
  private inserts = 0

  constructor(options: LruOptions = {}) {
    const max = options.max ?? DEFAULTS.max
    this.max = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1
    this.ttlMs = Number.isFinite(options.ttlMs) && (options.ttlMs ?? 0) > 0 ? (options.ttlMs as number) : 0
    this.clock = options.now ?? Date.now
  }

  get size(): number {
    return this.map.size
  }

  /** Сколько записей реально помнят свой TTL (для диагностики и тестов). */
  get limit(): number {
    return this.max
  }

  /**
   * Живое значение или undefined. Просроченная запись удаляется и не отдаётся.
   * Успешное чтение делает запись «свежей» по порядку вытеснения.
   */
  get(key: string): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (this.stale(hit)) {
      this.map.delete(key)
      return undefined
    }
    // Переставляем в конец: следующий кандидат на вытеснение — не она.
    this.map.delete(key)
    this.map.set(key, hit)
    return hit.value
  }

  /** То же, что get, но не обновляет порядок вытеснения. */
  peek(key: string): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (this.stale(hit)) {
      this.map.delete(key)
      return undefined
    }
    return hit.value
  }

  has(key: string): boolean {
    return this.get(key) !== undefined
  }

  /** Кладёт значение; при переполнении вытесняет самую давнюю запись. */
  set(key: string, value: V, ttlMs?: number): void {
    const ttl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : -1
    this.map.delete(key)
    this.map.set(key, { value, at: this.clock(), ttl })
    this.trim()
    // Периодически чистим протухшее заодно с записью, а не только при чтении:
    // иначе Map с TTL держит записи, которые уже никто не запросит. Условие
    // `size > max` здесь недостижимо — trim() выше уже гарантировал лимит.
    if (this.ttlMs > 0) {
      this.inserts += 1
      if (this.inserts >= LRU_SWEEP_EVERY) {
        this.inserts = 0
        this.sweepStale()
      }
    }
  }

  delete(key: string): boolean {
    return this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }

  keys(): string[] {
    return [...this.map.keys()]
  }

  entries(): [string, V][] {
    return [...this.map.entries()].map(([k, v]) => [k, v.value])
  }

  /** Удаляет всё, что старше ttlMs (по умолчанию — собственный TTL кэша). */
  prune(ttlMs?: number): number {
    const ttl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : this.ttlMs
    if (ttl <= 0) return 0
    return this.expireOlder(ttl)
  }

  private stale(hit: Bucket<V>): boolean {
    const ttl = hit.ttl > 0 ? hit.ttl : this.ttlMs
    return ttl > 0 && this.clock() - hit.at >= ttl
  }

  /**
   * Прореживание под лимит. Вытесняем самые давно использованные, но не трогаем
   * только что положенную запись, если лимит больше нуля (max >= 1 гарантирован).
   */
  private trim(): void {
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next()
      if (oldest.done) return
      this.map.delete(oldest.value)
    }
  }

  /**
   * Удаляет записи старше явно заданного ttl (семантика `prune(ttlMs)`).
   *
   * Обход полный, а не «до первой свежей»: чтение (`get`) переносит запись в
   * конец Map, но её `at` остаётся старым — порядок ключей перестаёт быть
   * отсортированным по времени, поэтому ранний break пропускал бы протухшие
   * записи, оказавшиеся после свежих.
   */
  private expireOlder(ttl: number): number {
    const now = this.clock()
    let removed = 0
    for (const [key, bucket] of this.map) {
      if (now - bucket.at < ttl) continue
      this.map.delete(key)
      removed += 1
    }
    return removed
  }

  /** Удаляет записи, у которых истёк их собственный TTL (общий или персональный). */
  private sweepStale(): number {
    let removed = 0
    for (const [key, bucket] of this.map) {
      if (!this.stale(bucket)) continue
      this.map.delete(key)
      removed += 1
    }
    return removed
  }
}

/**
 * Набор с лимитом: используется для «плохих» видео, которые больше не выбираем.
 * Обычный Set рос бесконечно в течение сессии.
 */
export class LruSet<T> {
  private readonly map = new Map<T, true>()
  private readonly max: number

  constructor(max = 2000) {
    this.max = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1
  }

  get size(): number {
    return this.map.size
  }

  has(value: T): boolean {
    if (!this.map.has(value)) return false
    this.map.delete(value)
    this.map.set(value, true)
    return true
  }

  add(value: T): void {
    this.map.delete(value)
    this.map.set(value, true)
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next()
      if (oldest.done) return
      this.map.delete(oldest.value)
    }
  }

  delete(value: T): boolean {
    return this.map.delete(value)
  }

  clear(): void {
    this.map.clear()
  }
}

/**
 * Привести TTL из `expire=`/`expire`-параметра ссылки к миллисекундам.
 *
 * googlevideo отдаёт `expire` в unix-секундах (абсолютное время), но встречаются
 * и относительные значения в секундах. Возвращаем остаток жизни, не больше
 * `capMs`, и null, если параметра нет или он мусорный.
 */
export function ttlFromExpire(url: string, capMs: number, now = Date.now()): number | null {
  let raw: string | null = null
  try {
    raw = new URL(url).searchParams.get('expire')
  } catch {
    raw = null
  }
  if (!raw) {
    const m = /[?&]expire=(\d+)/.exec(url)
    raw = m ? (m[1] ?? null) : null
  }
  if (!raw) return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return null
  // Абсолютное время: unix-секунды (10+ цифр) или уже миллисекунды (13 цифр).
  const absolute = value > 1_000_000_000_000 ? value : value > 1_000_000_000 ? value * 1000 : null
  const left = absolute === null ? value * 1000 : absolute - now
  if (left <= 0) return 0
  return Math.min(capMs, left)
}
