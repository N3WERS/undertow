/**
 * Локальные плейлисты: собственные списки треков, независимые от очереди.
 *
 * Хранятся в `%APPDATA%/Undertow/playlists.json` вместе с копиями треков —
 * так плейлист открывается мгновенно и не зависит от того, жив ли ещё трек
 * в Яндексе. Дубликаты внутри плейлиста отсекаются по `id`.
 *
 * Импорт из Яндекса делает providers/index (нужен токен и uid), сюда приходят
 * уже готовые Track[].
 */
import { app } from 'electron'
import path from 'node:path'
import type { Track } from './providers/types'
import { sanitizeTrack as libraryTrack } from './library'
import { quarantineCorrupt, readJson, jsonTransactions } from './jsonStore'

export interface PlaylistSummary {
  id: string
  title: string
  count: number
  coverUrl?: string
  updatedAt: number
}

export interface Playlist extends PlaylistSummary {
  tracks: Track[]
  createdAt: number
}

/** Как плейлист лежит в файле: без вычисляемых count/coverUrl. */
interface Stored {
  id: string
  title: string
  tracks: Track[]
  createdAt: number
  updatedAt: number
}

interface Store {
  v: number
  items: Stored[]
}

const FILE_VERSION = 1
const MAX_TRACKS = 3000
const MAX_TITLE = 80

let cache: Store | null = null

function file(): string {
  return path.join(app.getPath('userData'), 'playlists.json')
}

function sanitizeTrack(raw: Track): Track | null {
  if (!raw || typeof raw.id !== 'string' || !raw.title) return null
  return libraryTrack(raw)
}

function load(): Store {
  if (cache) return cache
  const result = readJson<Partial<Store>>(file(), {
    fallback: { v: FILE_VERSION, items: [] },
    validate: (value) => {
      const parsed = value as Partial<Store> | null
      return Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.items))
    }
  })
  if (result.corrupt && result.corruptRaw) quarantineCorrupt(file(), result.corruptRaw)
  const parsed: Partial<Store> = result.value
  const items: Stored[] = Array.isArray(parsed.items)
    ? parsed.items
        .filter((p) => p && typeof p.id === 'string' && typeof p.title === 'string')
        .map((p) => ({
          id: p.id,
          title: p.title,
          tracks: Array.isArray(p.tracks) ? p.tracks.map(sanitizeTrack).filter((t): t is Track => Boolean(t)) : [],
          createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
          updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now()
        }))
    : []
  cache = { v: FILE_VERSION, items }
  return cache
}

const change = jsonTransactions(file, load, (next) => { cache = next })

function summary(p: Stored): PlaylistSummary {
  return {
    id: p.id,
    title: p.title,
    count: p.tracks.length,
    coverUrl: p.tracks.find((t) => t.coverUrl)?.coverUrl,
    updatedAt: p.updatedAt
  }
}

export function list(): PlaylistSummary[] {
  return load()
    .items.slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(summary)
}

export function get(id: string): Playlist | null {
  const p = load().items.find((x) => x.id === id)
  return p ? { ...summary(p), tracks: [...p.tracks], createdAt: p.createdAt } : null
}

export function create(title: string, tracks: Track[] = []): Promise<Playlist> {
  const clean = tracks.map(sanitizeTrack).filter((t): t is Track => Boolean(t))
  return change((store) => {
    const playlist: Stored = {
      id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      title: (title.trim() || 'Новый плейлист').slice(0, MAX_TITLE),
      tracks: dedupe(clean),
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    store.items.unshift(playlist)
    return { ...summary(playlist), tracks: [...playlist.tracks], createdAt: playlist.createdAt }
  })
}

function update(id: string, edit: (p: Stored) => boolean): Promise<Playlist | null> {
  return change((store) => {
    const p = store.items.find((x) => x.id === id)
    if (!p) return null
    if (edit(p)) p.updatedAt = Date.now()
    return { ...summary(p), tracks: [...p.tracks], createdAt: p.createdAt }
  })
}

export function rename(id: string, title: string): Promise<Playlist | null> {
  return update(id, (p) => {
    const next = title.trim().slice(0, MAX_TITLE)
    if (!next) return false
    p.title = next
    return true
  })
}

export function remove(id: string): Promise<boolean> {
  return change((store) => {
    const before = store.items.length
    store.items = store.items.filter((p) => p.id !== id)
    return store.items.length !== before
  })
}

function dedupe(tracks: Track[]): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const t of tracks) {
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
    if (out.length > MAX_TRACKS) throw new Error(`В одном плейлисте может быть до ${MAX_TRACKS} треков`)
  }
  return out
}

/** Возвращаем именно добавленные треки для сигналов рекомендаций. */
export async function addTracks(id: string, tracks: Track[]): Promise<Track[]> {
  const added: Track[] = []
  await update(id, (p) => {
    const have = new Set(p.tracks.map((t) => t.id))
    for (const raw of tracks) {
      const t = sanitizeTrack(raw)
      if (!t || have.has(t.id)) continue
      if (p.tracks.length >= MAX_TRACKS) throw new Error(`В одном плейлисте может быть до ${MAX_TRACKS} треков`)
      have.add(t.id)
      p.tracks.push(t)
      added.push(t)
    }
    return added.length > 0
  })
  return added
}

export function removeTrack(id: string, trackId: string): Promise<Playlist | null> {
  return update(id, (p) => {
    const before = p.tracks.length
    p.tracks = p.tracks.filter((t) => t.id !== trackId)
    return p.tracks.length !== before
  })
}

export function reorder(id: string, from: number, to: number): Promise<Playlist | null> {
  return update(id, (p) => {
    if (from < 0 || from >= p.tracks.length || to < 0 || to >= p.tracks.length || from === to) return false
    const [row] = p.tracks.splice(from, 1)
    p.tracks.splice(to, 0, row)
    return true
  })
}

/** JSON для экспорта: и плейлисты, и их треки, с версией формата. */
export function exportJson(): string {
  return JSON.stringify({ app: 'Undertow', kind: 'playlists', version: FILE_VERSION, items: load().items }, null, 2)
}
