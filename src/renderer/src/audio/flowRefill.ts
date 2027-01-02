import type { FlowMoreResult, Track } from '../../../shared/types'

export type FlowTailStatus = 'waiting' | 'error' | 'exhausted' | null

interface FlowBuffer {
  remaining(): number | null
  more(): Promise<FlowMoreResult>
  append(tracks: Track[]): number
  drained(status: 'error' | 'exhausted'): void
}

const retryDelays = [2500, 5000, 9000]

/** One outstanding request per queue. Re-read the playhead after every await
 * and timer, since even an unchanged queue length can hide a manual jump. */
export function createFlowRefill(buffer: FlowBuffer) {
  let generation = 0
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let retries = 0

  function reset() {
    generation++
    running = false
    clearTimeout(timer)
    timer = undefined
    retries = 0
  }

  async function request(urgent = false): Promise<void> {
    const ahead = buffer.remaining()
    if (ahead === null || ahead > 4 || running || (timer && !urgent)) return
    clearTimeout(timer)
    timer = undefined
    running = true
    const current = generation
    let response: FlowMoreResult | undefined
    let added = 0
    try {
      response = await buffer.more()
      if (current !== generation || buffer.remaining() === null) return
      // append synchronously emits another queue event. Keep the lock until
      // we know how many rows the engine actually accepted.
      if (response?.tracks.length) added = buffer.append(response.tracks.filter(t => t.playable))
    } catch {
      response = undefined
    } finally {
      if (current === generation) running = false
    }
    if (current !== generation) return
    const left = buffer.remaining()
    if (left === null) return
    if (added > 0) {
      retries = 0
      if (left <= 4) void request()
      return
    }
    const exhausted = response?.exhausted && !response.retryable
    // At the last song even a clean empty result can be temporary. The
    // third empty draw asks the main process to rotate its sources.
    if (left > 4 || (left > 0 && exhausted)) {
      retries = 0
      return
    }
    const delay = retryDelays[retries++]
    if (delay === undefined) {
      retries = 0
      if (!left) buffer.drained(exhausted ? 'exhausted' : 'error')
    } else if (response?.tracks.length && retries === 1) {
      // A stale batch consisting entirely of duplicates is not a refill.
      void request()
    } else {
      timer = setTimeout(() => {
        timer = undefined
        void request()
      }, delay)
    }
  }

  return { request, reset }
}
