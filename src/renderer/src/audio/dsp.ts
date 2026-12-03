/**
 * Чистая математика аудиотракта: нормализация, громкость, кроссфейд.
 *
 * Модуль намеренно не трогает Web Audio/DOM — его можно проверять юнит-тестами
 * без браузера. Движок (engine.ts) только применяет эти значения к узлам графа.
 */

/** целевой средний RMS нормализации, dBFS */
export const TARGET_RMS_DB = -18
/** максимальный подъём/срез громкости нормализации, дБ */
export const MAX_BOOST_DB = 12
/** тише этого трек не «вытягиваем» — иначе поднимем шум паузы/между треками */
export const SILENCE_FLOOR_DB = -45
/** доля шага к цели за один замер (реакция ~1–2 с, без «дыхания» громкости) */
export const NORM_SMOOTHING = 0.06

/**
 * −6 дБ на входе лимитера: без этого запаса нормализация могла подать в
 * компрессор (threshold −6 дБ) усиление до +12 дБ и сама становилась
 * источником клиппинга на транзиентах.
 */
export const LIMITER_INPUT_TRIM_DB = -6
/** симметричная компенсация после лимитера: тихий материал не теряет громкость */
export const LIMITER_MAKEUP_DB = 6
/** порог лимитера уже после входного трима: выше него пики придавливаются */
export const LIMITER_THRESHOLD_DB = -12
export const LIMITER_KNEE_DB = 3
export const LIMITER_RATIO = 12
export const LIMITER_ATTACK_SEC = 0.003
export const LIMITER_RELEASE_SEC = 0.25

/** шагов в таблицах кривой кроссфейда */
export const CROSSFADE_STEPS = 48

export const dbToGain = (db: number): number => Math.pow(10, db / 20)

export const gainToDb = (g: number): number => 20 * Math.log10(Math.max(g, 1e-6))

/**
 * Перцептивная кривая громкости: ползунок 0…1 управляет амплитудой по
 * квадратичному закону. Линейная амплитуда на малых значениях звучит громче,
 * чем ожидает глаз, квадрат делает шкалу предсказуемой (стандартный audio taper).
 * NaN/выход за диапазон подрезаем, чтобы не отправить в GainNode мусор.
 */
export function perceptualVolume(value: number): number {
  if (!Number.isFinite(value)) return 0
  const v = Math.max(0, Math.min(1, value))
  return v * v
}

/**
 * Один шаг нормализации к TARGET_RMS_DB. Возвращает новое значение в дБ,
 * ограниченное ±MAX_BOOST_DB. Тишину и невалидные замеры не трогаем:
 * иначе движок поднимал бы шум в паузах.
 */
export function nextNormalizationDb(
  currentDb: number,
  rmsDb: number,
  rms: number,
  smoothing = NORM_SMOOTHING
): number {
  if (!(rms > 0) || !Number.isFinite(rmsDb) || !Number.isFinite(currentDb)) return currentDb
  if (rmsDb <= SILENCE_FLOOR_DB) return currentDb
  const desired = Math.max(-MAX_BOOST_DB, Math.min(MAX_BOOST_DB, TARGET_RMS_DB - rmsDb))
  return currentDb + (desired - currentDb) * smoothing
}

/**
 * Равномощная кривая кроссфейда: cos/sin, сумма квадратов = 1.
 * Возвращает обе таблицы сразу, чтобы движок не собирал их вручную.
 */
export function crossfadeCurves(steps = CROSSFADE_STEPS): {
  fadeOut: Float32Array
  fadeIn: Float32Array
} {
  const count = Math.max(2, Math.round(steps))
  const fadeOut = new Float32Array(count)
  const fadeIn = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const x = i / (count - 1)
    fadeOut[i] = Math.cos((x * Math.PI) / 2)
    fadeIn[i] = Math.sin((x * Math.PI) / 2)
  }
  return { fadeOut, fadeIn }
}
