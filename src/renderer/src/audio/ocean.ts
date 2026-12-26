/** Срабатывает только на фронте удара. Затухание блика не участвует в детекторе. */
export class OceanOnset {
  private previous = new Uint8Array(160)
  private primed = false
  private armed = true
  private lastHit = -Infinity
  private noise = 0

  reset(): void {
    this.primed = false
    this.armed = true
    this.lastHit = -Infinity
    this.noise = 0
  }

  update(bins: Uint8Array | null, now: number): number {
    if (!bins) {
      this.reset()
      return 0
    }

    // Первый спектр при открытии сцены задаёт фон, даже если музыка уже громкая.
    const n = Math.min(this.previous.length, bins.length)
    let low = 0
    let body = 0
    let air = 0
    for (let i = 0; i < n; i++) {
      const rise = Math.max(0, bins[i] - this.previous[i]) / 255
      this.previous[i] = bins[i]
      if (i < 3) low += rise
      else if (i < 54) body += rise
      else air += rise
    }
    if (!this.primed) {
      this.primed = true
      return 0
    }

    // Спектральный поток по трём полосам. На плотной записи фон поднимает порог.
    const flux = low / 3 * 0.55 + body / 51 * 0.75 + air / 106 * 0.5
    const threshold = Math.max(0.055, this.noise * 2.4)
    this.noise += (Math.min(flux, 0.25) - this.noise) * 0.09
    if (flux < threshold * 0.55) this.armed = true
    if (!this.armed || flux < threshold) return 0
    this.armed = false
    // Резкий конец басового импульса даёт короткий всплеск в середине спектра.
    // Близкий следующий удар принимаем лишь при новой атаке внизу.
    if (now - this.lastHit < (low > 0.18 ? 180 : 310)) return 0
    this.lastHit = now
    return Math.min(1, 0.32 + (flux - threshold) * 3)
  }
}
