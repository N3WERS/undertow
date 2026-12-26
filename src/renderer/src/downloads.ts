import { notify } from './notify'
import { useSyncExternalStore } from 'react'
import type { DownloadsSnapshot, Track } from '../../shared/types'

let state: DownloadsSnapshot = { items: [], paused: false, active: 0, queued: 0, errors: 0 }
const listeners = new Set<() => void>()
let loading: Promise<void> | null = null

function emit(next: DownloadsSnapshot): void {
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): DownloadsSnapshot {
  return state
}

export function useDownloads(): DownloadsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

let initialized = false

/**
 * Подписка на состояние загрузок и первичный запрос списка.
 * Вызывается из `initStores()` в main.tsx, а не на импорте модуля: иначе
 * подписку нельзя снять (dev/HMR давал дубли слушателей и лишний IPC).
 */
export function initDownloads(onCompleted?: () => void): () => void {
  if (initialized) return () => undefined
  initialized = true
  const off = window.undertow.onDownloadsState((next) => {
    const done = new Set(state.items.filter((item) => item.status === 'done').map((item) => item.id))
    const completed = next.items.some((item) => item.status === 'done' && !done.has(item.id))
    emit(next)
    if (completed) onCompleted?.()
  })
  void refreshDownloads()
  return () => {
    initialized = false
    off()
  }
}

export function refreshDownloads(): Promise<void> {
  if (loading) return loading
  loading = window.undertow
    .downloadsList()
    .then(emit)
    .catch(() => undefined)
    .finally(() => {
      loading = null
    })
  return loading
}

export async function enqueueDownloads(tracks: Track[]): Promise<DownloadsSnapshot> {
  let added = 0
  let errors = 0
  for (let i = 0; i < tracks.length; i += 200) {
    const batch = tracks.slice(i, i + 200)
    try {
      const result = await window.undertow.downloadsEnqueue(batch)
      added += result.added ?? 0
      emit(result)
    } catch {
      errors += batch.length
    }
  }
  notify(`В очереди новых треков: ${added}. Пропущено: ${tracks.length - added - errors}. Ошибок: ${errors}`, errors ? 'error' : 'info')
  return state
}

export function pauseDownloads(): Promise<DownloadsSnapshot> {
  return window.undertow.downloadsPause().then((snapshot) => {
    emit(snapshot)
    return snapshot
  })
}

export function resumeDownloads(): Promise<DownloadsSnapshot> {
  return window.undertow.downloadsResume().then((snapshot) => {
    emit(snapshot)
    return snapshot
  })
}

export function retryDownload(id: string): Promise<DownloadsSnapshot> {
  return window.undertow.downloadsRetry(id).then((snapshot) => {
    emit(snapshot)
    return snapshot
  })
}

export function removeDownload(id: string): Promise<DownloadsSnapshot> {
  return window.undertow.downloadsRemove(id).then((snapshot) => {
    emit(snapshot)
    return snapshot
  })
}

export function clearFinishedDownloads(): Promise<DownloadsSnapshot> {
  return window.undertow.downloadsClearFinished().then((snapshot) => {
    emit(snapshot)
    return snapshot
  })
}
