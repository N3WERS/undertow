/** Локальные предпочтения единой карточки песни. */
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { SongCardVariant, Track } from '../shared/types'
import { readJson, writeJsonSync } from './jsonStore'
import { samePerformance, sameSong, songIdentity } from '../shared/songCard'

export interface SongPreference {
  preferredTrack?: Track
  preferredVersionId?: string
  performances?: Track[]
  sharedStats: boolean
  updatedAt: number
}

interface LocalFile {
  path: string
  track: Track
  original?: Track
}

interface CardFile {
  v: 1
  songs: Record<string, SongPreference>
  localFiles?: Record<string, LocalFile>
}

const cache = new Map<string, SongPreference>()
const localFiles = new Map<string, LocalFile>()
let loaded = false
let readOnly = false
let pathOverride = ''

function file(): string {
  return pathOverride || path.join(app.getPath('userData'), 'song-card.json')
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  const result = readJson<Partial<CardFile>>(file(), {
    fallback: { v: 1, songs: {} },
    validate: value => {
      const v = value as Partial<CardFile> | null
      return v?.v === 1 && !!v.songs && typeof v.songs === 'object' && !Array.isArray(v.songs)
    }
  })
  readOnly = result.corrupt
  const local = result.value?.localFiles
  if (local && typeof local === 'object') {
    for (const [id, entry] of Object.entries(local)) {
      if (id.startsWith('local:') && typeof entry?.path === 'string' && entry.track?.id === id &&
        /\.(mp3|m4a|flac|wav|ogg|opus|aac)$/i.test(entry.path)) localFiles.set(id, entry)
    }
  }
  const songs = result.value?.songs
  if (!songs || typeof songs !== 'object') return
  for (const [id, raw] of Object.entries(songs)) {
    if (!id || !raw || typeof raw !== 'object') continue
    const item = raw as Partial<SongPreference>
    if (item.preferredTrack && (typeof item.preferredTrack.id !== 'string' || !item.preferredTrack.id)) continue
    cache.set(id, {
      performances: Array.isArray(item.performances) ? item.performances.filter(t => t?.id && songIdentity(t).songId === id) : [],
      preferredTrack: item.preferredTrack,
      preferredVersionId: typeof item.preferredVersionId === 'string' ? item.preferredVersionId : undefined,
      sharedStats: item.sharedStats !== false,
      updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : Date.now()
    })
  }
}

function persist(): void {
  try {
    if (readOnly) throw new Error()
    writeJsonSync(file(), { v: 1, songs: Object.fromEntries(cache), localFiles: Object.fromEntries(localFiles) })
  } catch {
    loaded = false
    localFiles.clear()
    cache.clear()
    throw new Error('Не удалось сохранить выбор. Проверьте доступ к файлу настроек карточки.')
  }
}

export function preferenceFor(songId: string): SongPreference | null {
  ensureLoaded()
  return cache.get(songId) ?? null
}

export function setPreferred(songId: string, track: Track | null): SongPreference {
  ensureLoaded()
  const identity = track ? songIdentity(track) : null
  const current = cache.get(songId)
  const next: SongPreference = {
    performances: current?.performances,
    preferredTrack: track ?? undefined,
    preferredVersionId: track && identity ? identity.versionId : undefined,
    sharedStats: current?.sharedStats !== false,
    updatedAt: Date.now()
  }
  cache.set(songId, next)
  persist()
  return next
}

export function setSharedStats(songId: string, shared: boolean): SongPreference {
  ensureLoaded()
  const current = cache.get(songId)
  const next: SongPreference = {
    performances: current?.performances,
    preferredTrack: current?.preferredTrack,
    preferredVersionId: current?.preferredVersionId,
    sharedStats: shared,
    updatedAt: Date.now()
  }
  cache.set(songId, next)
  persist()
  return next
}

/** Для тестов и изолированных профилей. */
export function setSongCardFile(filePath: string): void {
  pathOverride = filePath
  loaded = false
  cache.clear()
  localFiles.clear()
  failed.clear()
}
export function localFile(id: string): { path: string; track: Track } | null {
  ensureLoaded()
  return localFiles.get(id) ?? null
}

export function attachLocalFile(track: Track, filePath: string, id: string): Track {
  ensureLoaded()
  for (const entry of localFiles.values()) {
    if (entry.path === filePath && samePerformance(entry.track, track)) return entry.track
  }
  const localTrack: Track = { ...track, id, playable: true }
  localFiles.set(id, { path: filePath, track: localTrack, original: track })
  persist()
  return localTrack
}

export function isAttachedLocal(id: string): boolean {
  const local = localFile(id)
  if (!local) return false
  try {
    return fs.realpathSync(local.path) === local.path && fs.statSync(local.path).isFile()
  } catch {
    return false
  }
}

export function localTracksFor(track: Track): Track[] {
  ensureLoaded()
  return [...localFiles.values()].flatMap(f =>
    sameSong(track, f.track) || f.original?.id === track.id || f.track.id === track.id
      ? [f.track, ...(f.original ? [f.original] : [])] : []
  )
}
// Общий выбор сохраняется и при переключении в режим отдельных исполнений.
export function preferredFor(track: Track): Track | undefined {
  const pref = preferenceFor(songIdentity(track).songId)
  if (!pref) return
  const chosen = pref.sharedStats ? pref.preferredTrack : pref.performances?.find(t => samePerformance(t, track))
  if (chosen && (track.id === chosen.id || sameSong(track, chosen))) return chosen
}

export function chooseFor(track: Track, chosen: Track | null): void {
  if (chosen && chosen.id !== track.id && !sameSong(track, chosen)) throw new Error('Вариант относится к другой песне')
  const id = songIdentity(track).songId
  const pref = preferenceFor(id)
  if (!pref || pref.sharedStats) {
    setPreferred(id, chosen)
    return
  }
  const performances = (pref.performances ?? []).filter(t => !samePerformance(t, chosen ?? track))
  if (chosen) performances.push(chosen)
  cache.set(id, { ...pref, performances, updatedAt: Date.now() })
  persist()
}

const failed = new Map<string, number>()

export function markFailed(id: string): void {
  failed.set(id, Date.now() + 60_000)
}

export function markAvailable(id: string): void {
  failed.delete(id)
}

export function recentlyFailed(id: string): boolean {
  if ((failed.get(id) ?? 0) > Date.now()) return true
  failed.delete(id)
  return false
}

export function cardSummary(track: Track, variants: SongCardVariant[], liked: Set<string>, shared: boolean) {
  const ids = variants.filter(v => shared || samePerformance(v.track, track)).map(v => v.id)
  const missing = variants.find(v => v.preferred && !v.available)
  const available = variants.filter(v => v.available)
  let suggestion: SongCardVariant | null = null
  if (missing && available.length) {
    const score = (v: SongCardVariant) => {
      const dt = v.track.durationSec && missing.track.durationSec
        ? Math.abs(v.track.durationSec - missing.track.durationSec) : 3600
      const rank = samePerformance(v.track, missing.track) ? 0 : v.versionKind === missing.versionKind ? 1 : 2
      return rank * 10000 + Math.min(dt, 9999)
    }
    const best = available.sort((a, b) => score(a) - score(b))[0]
    suggestion = { ...best, note: samePerformance(best.track, missing.track) ? 'То же исполнение' : 'Другое исполнение' }
  }
  return { ids, likes: ids.filter(id => liked.has(id)).length, suggestion }
}
