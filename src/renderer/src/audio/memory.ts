import type { Track } from '../../../shared/types'
import type { AudioEngine, Snapshot } from './engine'

/** Один журнал на движок. События обучения и краткая история остаются в App. */
export function createMemoryRecorder(onError: () => void) {
  const api = window.undertow
  let active: { sessionId: string; duration: number; saved: number; playing: boolean } | null = null
  let offset = 0
  let closing = false
  let pending = Promise.resolve()
  const changed = () => { window.dispatchEvent(new Event('undertow:memory-changed')) }

  function finish(seconds: number): Promise<void> {
    const play = active
    if (!play) return pending
    active = null
    pending = api.memoryEnd({
      sessionId: play.sessionId,
      listenedSeconds: Math.max(play.saved, offset + seconds),
      durationSec: play.duration || undefined,
      endedAt: Date.now()
    }).then(changed, onError)
    return pending
  }

  function start(track: Track, point?: import('../../../shared/types').FlowPoint): string {
    if (closing || active) return ''
    offset = point?.listened ?? 0
    const sessionId = point?.sessionId || crypto.randomUUID()
    active = { sessionId, saved: 0, duration: track.durationSec ?? 0, playing: true }
    void api.memoryStart({ sessionId, track, resume: Boolean(point), startedAt: Date.now() }).then(changed, onError)
    return sessionId
  }

  function update(snapshot: Snapshot, engine: AudioEngine): void {
    const play = active
    if (!play) return
    // У найденной копии id в очереди может отличаться от id звучащей версии.
    if (snapshot.duration > 0) play.duration = snapshot.duration
    const paused = play.playing && !snapshot.playing
    play.playing = snapshot.playing
    const seconds = offset + engine.listenedSeconds()
    if (seconds <= play.saved || (!paused && seconds - play.saved < 5)) return
    play.saved = seconds
    void api.memoryProgress({
      sessionId: play.sessionId,
      listenedSeconds: seconds,
      durationSec: play.duration || undefined
    }).then(() => { if (paused) changed() }, onError)
  }

  function connect(engine: AudioEngine, save?: () => void): () => void {
    const flush = () => {
      save?.()
      closing = true
      return finish(engine.listenedSeconds())
    }
    const off = api.onMemoryFlush(() => {
      void flush().finally(() => api.memoryFlushed())
    })
    window.addEventListener('beforeunload', flush)
    return () => {
      off()
      window.removeEventListener('beforeunload', flush)
      void flush()
    }
  }
  return { start, update, finish, connect }
}
