/** Считаем только интервалы, когда двигалась позиция звучащего трека. */
export class ListeningClock {
  private at: number | null = null
  private position = 0
  seconds = 0

  reset(): void {
    this.seconds = 0
    this.at = null
  }

  sample(position: number, running: boolean, now = performance.now()): void {
    if (this.at !== null && running) {
      const elapsed = (now - this.at) / 1000
      const moved = position - this.position
      if (moved > 0 && elapsed > 0) this.seconds += Math.min(moved, elapsed)
    }
    this.at = running ? now : null
    this.position = position
  }
}
