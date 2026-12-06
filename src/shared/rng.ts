/**
 * Детерминированный генератор случайных чисел для «Течения» (F0-15).
 *
 * Зачем: без него распределение выдачи нельзя проверить тестами — каждый
 * запуск даёт разный результат, а «редкая» вставка или доля трек-графа
 * проверяются только статистически. В проде seed берётся из времени, тесты
 * выставляют его явно и получают воспроизводимый поток.
 */

let state = Date.now() >>> 0

/** Меняет seed (32-битное число). Возвращает нормализованный seed. */
export function seedRandom(seed: number): number {
  state = (seed >>> 0) || 1
  return state
}

/** mulberry32: быстрый PRNG с хорошим распределением. */
export function random(): number {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

/** Целое в [0, n). Для n ≤ 1 возвращает 0. */
export function randomInt(n: number): number {
  if (!Number.isFinite(n) || n <= 1) return 0
  return Math.floor(random() * n)
}
