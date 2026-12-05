/**
 * Чистая логика переключений, отвязанная от Web Audio и DOM.
 *
 * Здесь живут только решения «срабатывать или нет» и «куда смотреть гейнам»:
 * их легко проверить юнит-тестами, тогда как сам движок (engine.ts) лишь
 * применяет результат к реальным узлам графа. Раньше эти проверки были
 * размазаны по setTimeout-колбэкам, и пауза посреди кроссфейда проскакивала
 * ровно потому, что не все условия проверялись.
 */

/** Слоты 0 и 1: активный слышен, входящий — пока нет. */
export type Slot = 0 | 1

export const otherSlot = (active: Slot): Slot => (active === 0 ? 1 : 0)

/** Приводит номер слота движка (обычный number) к литеральному типу Slot. */
export const asSlot = (index: number): Slot => (index === 0 ? 0 : 1)

/**
 * Состояние, от которого зависит, можно ли «закоммитить» отложенное
 * переключение (кроссфейд/gapless). Таймер ставится заранее, поэтому между
 * постановкой и срабатыванием могли произойти пауза, ручной переход или
 * смена очереди — тогда коммитить нельзя, иначе UI покажет чужой трек.
 */
export interface SwitchGuard {
  /** токен, с которым ставилось переключение */
  token: number
  /** актуальный токен движка (растёт при паузе/новом переходе) */
  currentToken: number
  /** движок сейчас играет */
  playing: boolean
  /** движок уничтожен */
  destroyed: boolean
  /** id трека, который коммит должен включить (зафиксирован при постановке) */
  expectedId: string | null
  /** id трека, который на самом деле сейчас лежит в целевом слоте */
  actualId: string | null
}

/** Единственное место, где решается судьба отложенного переключения. */
export function canCommitSwitch(g: SwitchGuard): boolean {
  if (g.destroyed) return false
  if (!g.playing) return false
  if (g.token !== g.currentToken) return false
  if (g.expectedId !== g.actualId) return false
  return true
}

/**
 * Целевые значения гейнов слотов после отмены кроссфейда: активный — 1,
 * входящий — 0. Возвращает пару в порядке [slot0, slot1].
 */
export function steadyGainTargets(active: Slot): [number, number] {
  return active === 0 ? [1, 0] : [0, 1]
}

/**
 * Срабатывает ли сторож загрузки. Пауза, смена трека и ручной ретрай
 * снимают его: иначе застрявший setTimeout дёргал бы retryActive поверх
 * другого трека через 8 секунд после паузы.
 */
export function watchdogShouldFire(g: {
  destroyed: boolean
  token: number
  currentToken: number
  playing: boolean
  retrying: boolean
  trackChanged: boolean
}): boolean {
  if (g.destroyed) return false
  if (g.token !== g.currentToken) return false
  if (!g.playing) return false
  if (g.retrying) return false
  if (g.trackChanged) return false
  return true
}

/**
 * Нужно ли глушить проигравший слот отложенным pause(). Если пользователь
 * успел вернуться на этот слот быстрым переключением (A→B→A), глушить его
 * нельзя — он снова активный.
 */
export function shouldPauseLoser(g: {
  destroyed: boolean
  token: number
  currentToken: number
  active: Slot
  loser: Slot
}): boolean {
  if (g.destroyed) return false
  if (g.token !== g.currentToken) return false
  return g.active !== g.loser
}

/**
 * Актуален ли ещё перезапрос потока (retryActive). Перезапрос ждёт resolve до
 * 35 секунд: за это время могли поставить паузу, сменить трек или переключить
 * очередь. Запускать play() и трогать таймеры в этом случае нельзя — иначе
 * звук включается «на паузе» или ретрай старого трека глушит обработку ошибок
 * нового (флаг retrying залипал навсегда).
 */
export function retryShouldApply(g: {
  destroyed: boolean
  playing: boolean
  token: number
  currentToken: number
  trackId: string | null
  currentId: string | null
}): boolean {
  if (g.destroyed) return false
  if (!g.playing) return false
  if (g.token !== g.currentToken) return false
  if (!g.trackId || !g.currentId) return false
  return g.trackId === g.currentId
}

/** Что останется от очереди после обрезки хвоста до MAX_QUEUE. */
export interface QueueTrim {
  /** сколько элементов срезать с начала (сыгранное) */
  drop: number
  /** сколько элементов оставить после drop */
  keep: number
  /** новый индекс текущего трека после обрезки */
  index: number
}

/**
 * Обрезка очереди до `max` без потери играющего трека.
 *
 * Раньше при догоняющей дозаправке радио обрезалось `queue.length - max`
 * элементов с начала, и если текущий трек стоял раньше этой границы, он
 * исчезал из очереди, а index указывал на чужой элемент. Поэтому с начала
 * срезаем не больше, чем стоит элементов до текущего, а лишний хвост режем
 * с конца. Если текущий трек и всё до него не помещаются в лимит — лимит
 * уступает: потерять играющий трек хуже, чем превысить потолок на пару строк.
 */
export function trimQueueOverflow(length: number, index: number, max: number): QueueTrim {
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1
  if (!Number.isFinite(length) || length <= limit) {
    return { drop: 0, keep: Math.max(0, length), index: Math.max(0, index) }
  }
  const safeIndex = Math.max(0, Math.min(Math.floor(index), length - 1))
  const overflow = length - limit
  const drop = Math.min(overflow, safeIndex)
  const size = length - drop
  const keep = Math.max(Math.min(limit, size), safeIndex - drop + 1)
  return { drop, keep, index: safeIndex - drop }
}
