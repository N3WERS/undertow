/**
 * Отмена долгоживущих событийных подписок.
 *
 * Нужен и в main (детерминированный `showWindow` после закрытия), и в рендерере
 * (подписки плеера), поэтому живёт в shared.
 */
export type Unsubscribe = () => void

export function combineUnsubscribers(...fns: Unsubscribe[]): Unsubscribe {
  return () => {
    for (const fn of fns) {
      try {
        fn()
      } catch {
        /* повторный вызов не должен ломать остальные */
      }
    }
  }
}
