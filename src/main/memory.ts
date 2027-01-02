/**
 * Музыкальная память: отдельные прослушивания в локальной SQLite.
 *
 * Только встроенный node:sqlite, параметризованные запросы и короткие
 * транзакции. Наружу отдаются агрегаты, а не весь журнал.
 */
import { DatabaseSync } from 'node:sqlite'
import { songIdentity } from '../shared/songCard'
import { asId } from './validators'
import fs from 'node:fs'
import path from 'node:path'
import type {
  MemoryArtistInsight,
  MemoryArtistStat,
  MemoryFadedArtist,
  MemoryPeriod,
  MemoryPlayEnd,
  MemoryPlayProgress,
  MemoryPlayStart,
  MemorySearchResult,
  MemorySummary,
  MemoryTimelinePoint,
  MemoryTrackInsight,
  MemoryTrackStat,
  MemoryYearAgo,
  Track
} from '../shared/types'

const DAY_MS = 86_400_000
const MAX_PERIOD_DAYS = 3660
const TOP_TRACKS = 40
const TOP_ARTISTS = 20

export interface MemoryRange {
  from: number
  to: number
  label: string
  days: number
}

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/
const YM = /^(\d{4})-(\d{2})$/

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

function parseYmd(raw: string | undefined): { y: number; m: number; d: number } | null {
  const m = YMD.exec(String(raw ?? ''))
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null
  return { y, m: mo, d }
}

function ymd(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function localStart(y: number, m: number, d: number): number {
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime()
}

export function resolvePeriod(input: MemoryPeriod): MemoryRange {
  let y: number, m: number, d: number, endY: number, endM: number, endD: number
  let label: string
  if (input.kind === 'day') {
    const p = parseYmd(input.date)
    if (!p) throw new Error('Некорректная дата')
    ;({ y, m, d } = p)
    endY = y
    endM = m
    endD = d
    label = `${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}.${y}`
  } else if (input.kind === 'month') {
    const hit = YM.exec(String(input.month ?? ''))
    if (!hit) throw new Error('Некорректный месяц')
    y = Number(hit[1])
    m = Number(hit[2])
    if (y < 1900 || y > 2200 || m < 1 || m > 12) throw new Error('Некорректный месяц')
    d = 1
    endY = y
    endM = m
    endD = daysInMonth(y, m)
    const names = [
      'январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
      'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'
    ]
    label = `${names[m - 1]} ${y}`
  } else if (input.kind === 'range') {
    const a = parseYmd(input.from)
    const b = parseYmd(input.to)
    if (!a || !b) throw new Error('Некорректный диапазон дат')
    const from = localStart(a.y, a.m, a.d)
    const to = localStart(b.y, b.m, b.d)
    if (from > to) throw new Error('Начало диапазона позже конца')
    y = a.y
    m = a.m
    d = a.d
    endY = b.y
    endM = b.m
    endD = b.d
    if ((to - from) / DAY_MS > MAX_PERIOD_DAYS) throw new Error('Слишком длинный диапазон')
    label =
      a.y === b.y
        ? `${String(a.d).padStart(2, '0')}.${String(a.m).padStart(2, '0')} — ${String(b.d).padStart(2, '0')}.${String(b.m).padStart(2, '0')}.${a.y}`
        : `${String(a.d).padStart(2, '0')}.${String(a.m).padStart(2, '0')}.${a.y} — ${String(b.d).padStart(2, '0')}.${String(b.m).padStart(2, '0')}.${b.y}`
  } else {
    throw new Error('Некорректный период')
  }
  const from = localStart(y, m, d)
  const after = new Date(endY, endM - 1, endD + 1, 0, 0, 0, 0)
  const to = after.getTime()
  const days = Math.max(1, Math.round((to - from) / DAY_MS))
  return { from, to, label, days }
}

/** Сдвиг даты на год назад по локальному календарю; 29 февраля → 28 февраля. */
export function yearAgoDate(raw: string): string {
  const p = parseYmd(raw)
  if (!p) throw new Error('Некорректная дата')
  const y = p.y - 1
  const m = p.m
  const d = Math.min(p.d, daysInMonth(y, m))
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function normalize(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
}

function text(raw: unknown, max = 300): string {
  return typeof raw === 'string' ? raw.trim().slice(0, max) : ''
}

function finiteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

interface CleanTrack {
  id: string
  provider: Track['provider']
  title: string
  artist: string
  artistId: string
  artistsJson: string
  album: string
  year: string
  albumId: string
  durationSec: number | null
  coverUrl: string
  kind: Track['kind']
  subtitle: string
  playable: boolean
  searchText: string
  artistSearch: string
}

function safeCoverUrl(raw: string): string {
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    // Подписанные параметры обложек не нужны в локальной памяти.
    return (u.origin + u.pathname).slice(0, 1200)
  } catch {
    return ''
  }
}

function cleanTrack(input: Track): CleanTrack {
  const id = asId(input?.id)
  if (!id) throw new Error('Пустой id трека')
  const provider: Track['provider'] =
    id.startsWith('sc:') || input.provider === 'soundcloud'
      ? 'soundcloud'
      : input.provider === 'yandex'
        ? 'yandex'
        : 'youtube'
  const title = text(input.title, 300)
  const album = text(input.album, 300)
  const artists = Array.isArray(input.artists)
    ? input.artists
        .filter((a) => a && typeof a.name === 'string' && a.name.trim())
        .slice(0, 12)
        .map((a) => ({ id: a.id ? String(a.id).slice(0, 200) : undefined, name: a.name.trim().slice(0, 200) }))
    : undefined
  const artist = text(input.artist, 300) || text(artists?.map(a => a.name).join(', '), 300)
  const cover = text(input.coverUrl, 1200)
  const coverUrl = safeCoverUrl(cover)
  const duration = finiteNumber(input.durationSec)
  const durationSec = duration && duration > 0 && duration < 86_400 ? duration : null
  const kind: Track['kind'] = ['song', 'video', 'album', 'playlist', 'artist'].includes(input.kind)
    ? input.kind
    : 'song'
  return {
    id,
    provider,
    title,
    artist,
    artistId: text(input.artistId, 200),
    artistsJson: artists?.length ? JSON.stringify(artists) : '',
    album,
    year: text(input.year, 8),
    albumId: text(input.albumId, 200),
    durationSec,
    coverUrl,
    kind,
    subtitle: text(input.subtitle, 300),
    playable: input.playable !== false && (kind === 'song' || kind === 'video'),
    searchText: normalize(`${title} ${artist} ${album}`),
    artistSearch: normalize(artist)
  }
}

function rowToTrack(row: Record<string, unknown>): Track {
  let artists: { id?: string; name: string }[] | undefined
  try {
    const parsed = JSON.parse(String(row.artists_json ?? '') || 'null')
    if (Array.isArray(parsed) && parsed.length) artists = parsed
  } catch {
    /* повреждённые дополнительные метаданные не мешают показать трек */
  }
  const duration = finiteNumber(row.duration_sec)
  return {
    id: String(row.track_id ?? ''),
    provider:
      row.provider === 'soundcloud' || row.provider === 'yandex' ? row.provider : 'youtube',
    title: String(row.title ?? ''),
    artist: String(row.artist ?? ''),
    artistId: row.artist_id ? String(row.artist_id) : undefined,
    artists,
    album: row.album ? String(row.album) : undefined,
    year: row.year ? String(row.year) : undefined,
    albumId: row.album_id ? String(row.album_id) : undefined,
    durationSec: duration && duration > 0 ? duration : null,
    coverUrl: row.cover_url ? String(row.cover_url) : undefined,
    kind: ['song', 'video', 'album', 'playlist', 'artist'].includes(String(row.kind))
      ? (row.kind as Track['kind'])
      : 'song',
    subtitle: row.subtitle ? String(row.subtitle) : undefined,
    playable: Number(row.playable) !== 0
  }
}

function clampSeconds(raw: unknown): number {
  const n = finiteNumber(raw)
  return n === null || n < 0 ? 0 : Math.min(n, 86_400)
}

export class MemoryStore {
  private db: DatabaseSync

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tracks (
        track_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        artist_key TEXT NOT NULL,
        artist_id TEXT NOT NULL DEFAULT '',
        artists_json TEXT NOT NULL DEFAULT '',
        album TEXT NOT NULL DEFAULT '',
        year TEXT NOT NULL DEFAULT '',
        album_id TEXT NOT NULL DEFAULT '',
        duration_sec REAL,
        cover_url TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'song',
        subtitle TEXT NOT NULL DEFAULT '',
        playable INTEGER NOT NULL DEFAULT 1,
        search_text TEXT NOT NULL,
        artist_search TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plays (
        id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        listened_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL,
        completed INTEGER NOT NULL DEFAULT 0,
        legacy INTEGER NOT NULL DEFAULT 0,
        incomplete INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS plays_started_idx ON plays(started_at);
      CREATE INDEX IF NOT EXISTS plays_track_idx ON plays(track_id);
      CREATE INDEX IF NOT EXISTS tracks_artist_idx ON tracks(artist_key);
    `)
  }

  flowEvidence(now = Date.now()) {
    return this.db.prepare(`WITH recent AS (
      SELECT track_id, started_at, completed, listened_sec,
        CASE WHEN completed = 1 OR listened_sec >= COALESCE(NULLIF(duration_sec, 0), 180) * 0.5
          THEN started_at END AS engaged_at
      FROM plays WHERE legacy = 0 AND started_at BETWEEN ? AND ?
        AND (ended_at IS NULL OR ended_at <= ?) AND (listened_sec >= 20 OR completed = 1)
    )
    SELECT track_id AS id, MAX(started_at) AS last, MAX(engaged_at) AS lastEngaged,
      GROUP_CONCAT(DISTINCT CAST(engaged_at / 60000 AS INTEGER)) AS minutes,
      COUNT(DISTINCT date(started_at / 1000, 'unixepoch','localtime')) AS days,
      SUM(completed) AS finishes, SUM(listened_sec) AS seconds
      FROM recent GROUP BY track_id ORDER BY last DESC LIMIT 2000`).all(now - 90 * 86400000,now,now) as
        {id:string; last:number; lastEngaged:number | null; minutes:string | null; days:number; finishes:number; seconds:number}[]
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (e) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* транзакция уже закрыта */
      }
      throw e
    }
  }

  private meta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row ? String(row.value) : null
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  private touchTrack(t: CleanTrack, now: number): void {
    // Неполные метаданные при повторном запуске не должны ломать поиск.
    if (!t.title || !t.artist || !t.album) {
      const known = this.db.prepare('SELECT title, artist, album FROM tracks WHERE track_id = ?').get(t.id)
      if (known) t.searchText = normalize([t.title || known.title, t.artist || known.artist, t.album || known.album].join(' '))
    }
    this.db
      .prepare(
        `INSERT INTO tracks(
          track_id, provider, title, artist, artist_key, artist_id, artists_json, album, year,
          album_id, duration_sec, cover_url, kind, subtitle, playable, search_text, artist_search, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          provider = excluded.provider,
          title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE tracks.title END,
          artist = CASE WHEN excluded.artist <> '' THEN excluded.artist ELSE tracks.artist END,
          artist_key = CASE WHEN excluded.artist_key <> '__unknown__' THEN excluded.artist_key ELSE tracks.artist_key END,
          artist_id = CASE WHEN excluded.artist_id <> '' THEN excluded.artist_id ELSE tracks.artist_id END,
          artists_json = CASE WHEN excluded.artists_json <> '' THEN excluded.artists_json ELSE tracks.artists_json END,
          album = CASE WHEN excluded.album <> '' THEN excluded.album ELSE tracks.album END,
          year = CASE WHEN excluded.year <> '' THEN excluded.year ELSE tracks.year END,
          album_id = CASE WHEN excluded.album_id <> '' THEN excluded.album_id ELSE tracks.album_id END,
          duration_sec = COALESCE(excluded.duration_sec, tracks.duration_sec),
          cover_url = CASE WHEN excluded.cover_url <> '' THEN excluded.cover_url ELSE tracks.cover_url END,
          kind = excluded.kind,
          subtitle = CASE WHEN excluded.subtitle <> '' THEN excluded.subtitle ELSE tracks.subtitle END,
          playable = excluded.playable,
          search_text = excluded.search_text,
          artist_search = CASE WHEN excluded.artist_search <> '' THEN excluded.artist_search ELSE tracks.artist_search END,
          updated_at = excluded.updated_at`
      )
      .run(
        t.id,
        t.provider,
        t.title,
        t.artist,
        normalize(t.artist) || '__unknown__',
        t.artistId,
        t.artistsJson,
        t.album,
        t.year,
        t.albumId,
        t.durationSec,
        t.coverUrl,
        t.kind,
        t.subtitle,
        t.playable ? 1 : 0,
        t.searchText,
        t.artistSearch,
        now
      )
    if (this.songIndex) {
      const row = this.db.prepare('SELECT * FROM tracks WHERE track_id = ?').get(t.id)
      if (row) this.indexTrack(rowToTrack(row))
    }
  }

  /** Однократный транзакционный импорт последних playedAt из краткой истории. */
  importLegacy(entries: { track: Track; playedAt: number }[]): number {
    return this.tx(() => {
      if (this.meta('legacy_imported') === '1') return 0
      let added = 0
      const now = Date.now()
      // Даже если в краткой истории встретились дубли, берём только один
      // последний валидный playedAt на трек.
      const latest = new Map<string, { clean: CleanTrack; playedAt: number }>()
      for (const entry of entries) {
        const playedAt = finiteNumber(entry?.playedAt)
        if (!entry?.track?.id || playedAt === null || playedAt <= 0 || playedAt > now) continue
        let clean: CleanTrack
        try {
          clean = cleanTrack(entry.track)
        } catch {
          continue
        }
        const prev = latest.get(clean.id)
        if (!prev || playedAt > prev.playedAt) latest.set(clean.id, { clean, playedAt })
      }
      for (const { clean, playedAt } of latest.values()) {
        const id = `legacy:${clean.id}:${Math.round(playedAt)}`
        const result = this.db
          .prepare(
            `INSERT OR IGNORE INTO plays(id, track_id, started_at, ended_at, listened_sec, duration_sec, completed, legacy, incomplete)
             VALUES (?, ?, ?, NULL, 0, NULL, 0, 1, 1)`
          )
          .run(id, clean.id, Math.round(playedAt))
        if (Number(result.changes) > 0) added++
        this.touchTrack(clean, playedAt)
      }
      this.setMeta('legacy_imported', '1')
      return added
    })
  }

  clearAll(): void {
    this.songIndex = null
    this.indexedKeys.clear()
    this.tx(() => {
      this.db.exec('DELETE FROM plays; DELETE FROM tracks;')
      this.setMeta('legacy_imported', '1')
      this.setMeta('cleared_at', String(Date.now()))
    })
  }

  /** Идемпотентный старт отдельного прослушивания. */
  start(event: MemoryPlayStart): boolean {
    const sessionId = text(event?.sessionId, 120)
    if (!sessionId) throw new Error('Пустой идентификатор прослушивания')
    const clean = cleanTrack(event.track)
    const supplied = finiteNumber(event.startedAt)
    const clearedAt = Number(this.meta('cleared_at') ?? 0)
    if (supplied !== null && supplied <= clearedAt) return false
    const startedAt = supplied === null ? Date.now() : Math.round(supplied)
    return this.tx(() => {
      const exists = this.db.prepare('SELECT 1 AS x FROM plays WHERE id = ?').get(sessionId)
      if (exists && event.resume) {
        return Boolean(this.db.prepare(
          'UPDATE plays SET ended_at = NULL, incomplete = 0 WHERE id = ? AND track_id = ? AND legacy = 0'
        ).run(sessionId, clean.id).changes)
      }
      if (exists || event.resume) return false
      this.touchTrack(clean, startedAt)
      this.db
        .prepare(
          `INSERT INTO plays(id, track_id, started_at, ended_at, listened_sec, duration_sec, completed, legacy, incomplete)
           VALUES (?, ?, ?, NULL, 0, ?, 0, 0, 0)`
        )
        .run(sessionId, clean.id, startedAt, clean.durationSec)
      return true
    })
  }

  progress(event: MemoryPlayProgress): boolean {
    const sessionId = text(event?.sessionId, 120)
    if (!sessionId) return false
    const seconds = clampSeconds(event.listenedSeconds)
    const duration = finiteNumber(event.durationSec)
    const d = duration && duration > 0 ? Math.min(duration, 86_400) : null
    return this.tx(() => {
      const row = this.db
        .prepare('SELECT track_id FROM plays WHERE id = ? AND ended_at IS NULL AND legacy = 0')
        .get(sessionId) as
        | { track_id: string }
        | undefined
      if (!row) return false
      this.db
        .prepare(
          `UPDATE plays
           SET listened_sec = MAX(listened_sec, ?),
               duration_sec = COALESCE(?, duration_sec)
           WHERE id = ?`
        )
        .run(seconds, d, sessionId)
      if (d) this.db.prepare('UPDATE tracks SET duration_sec = ? WHERE track_id = ?').run(d, row.track_id)
      return true
    })
  }

  end(event: MemoryPlayEnd): boolean {
    const sessionId = text(event?.sessionId, 120)
    if (!sessionId) return false
    const seconds = clampSeconds(event.listenedSeconds)
    const duration = finiteNumber(event.durationSec)
    const d = duration && duration > 0 ? Math.min(duration, 86_400) : null
    const suppliedEnd = finiteNumber(event.endedAt)
    const endedAt = suppliedEnd && suppliedEnd > 0 ? Math.round(suppliedEnd) : Date.now()
    return this.tx(() => {
      const row = this.db
        .prepare('SELECT track_id, duration_sec, listened_sec FROM plays WHERE id = ? AND ended_at IS NULL AND legacy = 0')
        .get(sessionId) as
        | { track_id: string; duration_sec: number | null; listened_sec: number }
        | undefined
      if (!row) return false
      const listened = Math.max(Number(row.listened_sec) || 0, seconds)
      const finalDuration = d ?? (row.duration_sec && row.duration_sec > 0 ? row.duration_sec : null)
      const completed =
        event.completed === true ||
        Boolean(finalDuration && finalDuration > 0 && listened >= finalDuration * 0.8)
      this.db
        .prepare(
          `UPDATE plays
           SET listened_sec = ?, duration_sec = COALESCE(?, duration_sec),
               ended_at = COALESCE(ended_at, ?), completed = ?
           WHERE id = ?`
        )
        .run(listened, d, endedAt, completed ? 1 : 0, sessionId)
      if (d) this.db.prepare('UPDATE tracks SET duration_sec = ? WHERE track_id = ?').run(d, row.track_id)
      return true
    })
  }

  summary(period: MemoryPeriod, now = Date.now(), topLimit = TOP_TRACKS): MemorySummary {
    return summaryImpl(this.db, period, now, topLimit)
  }

  search(query: string): MemorySearchResult {
    return searchImpl(this.db, query)
  }

  track(trackId: string): MemoryTrackInsight | null {
    return trackImpl(this.db, trackId)
  }

  artist(name: string): MemoryArtistInsight | null {
    return artistImpl(this.db, name)
  }

  // Индекс включает старые записи и не требует миграции пользовательской базы.
  private songIndex: Map<string, Set<string>> | null = null
  private indexedKeys = new Map<string, string>()

  private indexTrack(track: Track): void {
    if (!this.songIndex) return
    const key = songIdentity(track).songId
    const previous = this.indexedKeys.get(track.id)
    if (previous === key) return
    if (previous) this.songIndex.get(previous)?.delete(track.id)
    const group = this.songIndex.get(key) ?? new Set<string>()
    group.add(track.id)
    this.songIndex.set(key, group)
    this.indexedKeys.set(track.id, key)
  }

  songTracks(track: Track): Track[] {
    if (!this.songIndex) {
      this.songIndex = new Map()
      for (const row of this.db.prepare('SELECT track_id, title, artist, provider, subtitle FROM tracks').iterate()) {
        this.indexTrack(rowToTrack(row))
      }
    }
    const ids = this.songIndex.get(songIdentity(track).songId)
    if (!ids) return []
    const get = this.db.prepare('SELECT * FROM tracks WHERE track_id = ?')
    return [...ids].flatMap(id => {
      const row = get.get(id)
      return row ? [rowToTrack(row)] : []
    })
  }

  aggregate(ids: string[]) {
    const list = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
    const empty = { plays: 0, seconds: 0, firstPlayedAt: 0, lastPlayedAt: 0, secondsKnown: false, legacyPlays: 0 }
    if (!list.length) return empty
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS plays, COALESCE(SUM(listened_sec), 0) AS seconds,
                MIN(started_at) AS first_played, MAX(started_at) AS last_played,
                SUM(CASE WHEN legacy = 0 THEN 1 ELSE 0 END) AS measured, SUM(legacy) AS legacy
         FROM plays WHERE track_id IN (SELECT value FROM json_each(?))`
      )
      .get(JSON.stringify(list)) as Record<string, unknown> | undefined
    return {
      plays: Number(row?.plays) || 0,
      seconds: Math.round(Number(row?.seconds) || 0),
      firstPlayedAt: Number(row?.first_played) || 0,
      lastPlayedAt: Number(row?.last_played) || 0,
      secondsKnown: Number(row?.measured) > 0,
      legacyPlays: Number(row?.legacy) || 0
    }
  }
}

function trackStat(row: Record<string, unknown>): MemoryTrackStat {
  return {
    track: rowToTrack(row),
    plays: Number(row.plays) || 0,
    seconds: Math.round(Number(row.seconds) || 0),
    firstPlayedAt: Number(row.first_played) || 0,
    lastPlayedAt: Number(row.last_played) || 0,
    incomplete: Number(row.incomplete) > 0 || Number(row.legacy) > 0,
    secondsKnown: Number(row.measured) > 0
  }
}

function artistStat(row: Record<string, unknown>): MemoryArtistStat {
  const raw = String(row.name ?? '').trim()
  return {
    name: raw || 'Неизвестный исполнитель',
    incomplete: Number(row.measured) < Number(row.plays),
    plays: Number(row.plays) || 0,
    seconds: Math.round(Number(row.seconds) || 0),
    tracks: Number(row.tracks) || 0,
    firstPlayedAt: Number(row.first_played) || 0,
    lastPlayedAt: Number(row.last_played) || 0,
    secondsKnown: Number(row.measured) > 0
  }
}

function monthBuckets(rows: { started_at: number; listened_sec: number }[]): {
  month: string
  plays: number
  seconds: number
}[] {
  if (!rows.length) return []
  const buckets = new Map<string, { plays: number; seconds: number }>()
  let min = ''
  let max = ''
  for (const row of rows) {
    const key = ymd(new Date(row.started_at)).slice(0, 7)
    if (!min || key < min) min = key
    if (!max || key > max) max = key
    const cur = buckets.get(key) ?? { plays: 0, seconds: 0 }
    cur.plays += 1
    cur.seconds += Number(row.listened_sec) || 0
    buckets.set(key, cur)
  }
  const out: { month: string; plays: number; seconds: number }[] = []
  const [startY, startM] = min.split('-').map(Number)
  const [endY, endM] = max.split('-').map(Number)
  let y = startY
  let m = startM
  for (let i = 0; i < 1200; i++) {
    const key = `${y}-${String(m).padStart(2, '0')}`
    const v = buckets.get(key) ?? { plays: 0, seconds: 0 }
    out.push({ month: key, plays: v.plays, seconds: Math.round(v.seconds) })
    if (y === endY && m === endM) break
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out.slice(-120)
}

function monthlyForTrack(db: DatabaseSync, trackId: string) {
  const rows = db
    .prepare(
      `SELECT p.started_at, p.listened_sec FROM plays p
       WHERE p.track_id = ? ORDER BY p.started_at ASC`
    )
    .all(trackId) as unknown as { started_at: number; listened_sec: number }[]
  return monthBuckets(rows)
}

function monthlyForArtist(db: DatabaseSync, artistKey: string) {
  const rows = db
    .prepare(
      `SELECT p.started_at, p.listened_sec
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE t.artist_key = ? ORDER BY p.started_at ASC`
    )
    .all(artistKey) as unknown as { started_at: number; listened_sec: number }[]
  return monthBuckets(rows)
}

function betweenStats(db: DatabaseSync, from: number, to: number, topLimit: number) {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS plays, COALESCE(SUM(listened_sec), 0) AS seconds,
              COUNT(DISTINCT track_id) AS tracks, SUM(legacy) AS legacy, SUM(completed) AS completed,
              SUM(CASE WHEN legacy = 0 THEN 1 ELSE 0 END) AS measured
       FROM plays WHERE started_at >= ? AND started_at < ?`
    )
    .get(from, to) as Record<string, unknown> | undefined
  const artistTotal = db
    .prepare(
      `SELECT COUNT(DISTINCT NULLIF(t.artist_key, '__unknown__')) AS n
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE p.started_at >= ? AND p.started_at < ?`
    )
    .get(from, to) as Record<string, unknown> | undefined
  const tracksRows = db
    .prepare(
      `SELECT t.*, COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
              MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
              MAX(p.incomplete) AS incomplete, MAX(p.legacy) AS legacy,
              SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE p.started_at >= ? AND p.started_at < ?
       GROUP BY p.track_id
       ORDER BY COUNT(*) DESC, COALESCE(SUM(p.listened_sec), 0) DESC,
                MAX(p.started_at) DESC, p.track_id ASC
       LIMIT ?`
    )
    .all(from, to, Math.max(1, Math.min(200, topLimit))) as unknown as Record<string, unknown>[]
  const artistsRows = db
    .prepare(
      `SELECT t.artist_key AS artist_key, MAX(t.artist) AS name,
              COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
              COUNT(DISTINCT p.track_id) AS tracks,
              MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
              SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE p.started_at >= ? AND p.started_at < ? AND t.artist_key <> '__unknown__'
       GROUP BY t.artist_key
       ORDER BY plays DESC, seconds DESC, last_played DESC
       LIMIT ?`
    )
    .all(from, to, TOP_ARTISTS) as unknown as Record<string, unknown>[]
  return {
    plays: Number(totals?.plays) || 0,
    seconds: Math.round(Number(totals?.seconds) || 0),
    measured: Number(totals?.measured) || 0,
    uniqueTracks: Number(totals?.tracks) || 0,
    uniqueArtists: Number(artistTotal?.n) || 0,
    completedPlays: Number(totals?.completed) || 0,
    legacyPlays: Number(totals?.legacy) || 0,
    topTracks: tracksRows.filter((row) => Boolean(row.track_id)).map(trackStat),
    topArtists: artistsRows.map(artistStat)
  }
}

function firstKnown(db: DatabaseSync): number | null {
  const row = db.prepare('SELECT MIN(started_at) AS at FROM plays').get() as
    | { at: number | null }
    | undefined
  return row && row.at != null ? Number(row.at) : null
}

function timelinePoints(db: DatabaseSync, range: MemoryRange): MemoryTimelinePoint[] {
  // Считаем каждый календарный интервал по индексу. Даже за несколько лет
  // из SQLite приходят только итоги (не более 92 дней или 122 месяцев).
  const aggregate = db.prepare(
    'SELECT COUNT(*) AS plays, SUM(listened_sec) AS seconds FROM plays WHERE started_at >= ? AND started_at < ?'
  )
  const byMonth = range.days > 92
  const out: MemoryTimelinePoint[] = []
  let from = range.from
  while (from < range.to) {
    const current = new Date(from)
    const next = byMonth
      ? localStart(current.getFullYear(), current.getMonth() + 2, 1)
      : localStart(current.getFullYear(), current.getMonth() + 1, current.getDate() + 1)
    const to = Math.min(range.to, next)
    const row = aggregate.get(from, to)
    out.push({
      date: ymd(current).slice(0, byMonth ? 7 : 10),
      plays: Number(row?.plays) || 0,
      seconds: Math.round(Number(row?.seconds) || 0)
    })
    from = to
  }
  return out
}

function localDayStart(ts: number): number {
  const d = new Date(ts)
  return localStart(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

function reliableSince(db: DatabaseSync): number | null {
  const row = db
    .prepare('SELECT MIN(started_at) AS at FROM plays WHERE legacy = 0')
    .get() as { at: number | null } | undefined
  return row && row.at != null ? Number(row.at) : null
}

function fadedArtists(db: DatabaseSync, now: number): {
  artists: MemoryFadedArtist[]
  reliableDays: number
  insufficient: boolean
} {
  // Два одинаковых окна по 30 локальных календарных дней.
  const today = localDayStart(now)
  const d = new Date(today)
  const recentFrom = localStart(d.getFullYear(), d.getMonth() + 1, d.getDate() - 29)
  const previousFrom = localStart(d.getFullYear(), d.getMonth() + 1, d.getDate() - 59)
  const first = reliableSince(db)
  const reliableDays = first ? Math.max(0, Math.round((today - localDayStart(first)) / DAY_MS)) : 0
  const insufficient = !first || reliableDays < 30
  if (insufficient) return { artists: [], reliableDays, insufficient }
  const rows = db
    .prepare(
      `SELECT t.artist_key AS artist_key, MAX(t.artist) AS name,
              SUM(CASE WHEN p.started_at >= ? AND p.started_at < ? THEN 1 ELSE 0 END) AS recent_plays,
              SUM(CASE WHEN p.started_at >= ? AND p.started_at < ? THEN 1 ELSE 0 END) AS previous_plays,
              MAX(p.started_at) AS last_played
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE p.legacy = 0 AND p.started_at >= ? AND p.started_at < ?
         AND t.artist_key <> '__unknown__'
       GROUP BY t.artist_key`
    )
    .all(recentFrom, now + 1, previousFrom, recentFrom, previousFrom, now + 1) as unknown as Record<
    string,
    unknown
  >[]
  const out: MemoryFadedArtist[] = []
  for (const row of rows) {
    const previous = Number(row.previous_plays) || 0
    const recent = Number(row.recent_plays) || 0
    const raw = String(row.name ?? '').trim()
    if (!raw) continue
    if (previous < 4) continue
    // Почти исчез: не больше одной шестой прошлого окна.
    if (recent > Math.floor(previous / 6)) continue
    out.push({
      name: raw,
      recentPlays: recent,
      previousPlays: previous,
      lastPlayedAt: Number(row.last_played) || 0
    })
  }
  out.sort((a, b) => b.previousPlays - b.recentPlays - (a.previousPlays - a.recentPlays))
  return { artists: out.slice(0, 10), reliableDays, insufficient }
}

function summaryImpl(db: DatabaseSync, input: MemoryPeriod, now: number, topLimit: number): MemorySummary {
  const range = resolvePeriod(input)
  const stats = betweenStats(db, range.from, range.to, topLimit)
  const anchorDay = input.kind === 'day' && input.date ? input.date : ymd(new Date(now))
  let yearAgo: MemoryYearAgo | null = null
  if (anchorDay.slice(0, 4) !== '1900') {
    const prevRange = resolvePeriod({ kind: 'day', date: yearAgoDate(anchorDay) })
    const prevStats = betweenStats(db, prevRange.from, prevRange.to, Math.min(topLimit, 10))
    yearAgo = {
      label: prevRange.label,
      from: prevRange.from,
      to: prevRange.to,
      totalPlays: prevStats.plays,
      totalSeconds: prevStats.seconds,
      secondsKnown: prevStats.measured > 0,
      topTracks: prevStats.topTracks,
      topArtists: prevStats.topArtists
    }
  }
  const faded = fadedArtists(db, now)
  return {
    period: { from: range.from, to: range.to, label: range.label, days: range.days },
    totalPlays: stats.plays,
    completedPlays: stats.completedPlays,
    totalSeconds: stats.seconds,
    secondsKnown: stats.measured > 0,
    uniqueTracks: stats.uniqueTracks,
    uniqueArtists: stats.uniqueArtists,
    legacyPlays: stats.legacyPlays,
    incomplete: stats.legacyPlays > 0,
    firstKnownAt: firstKnown(db),
    topTracks: stats.topTracks,
    topArtists: stats.topArtists,
    timeline: timelinePoints(db, range),
    yearAgo,
    fadedArtists: faded.artists,
    fadedReliableDays: faded.reliableDays,
    fadedInsufficient: faded.insufficient
  }
}

function trackImpl(db: DatabaseSync, trackId: string): MemoryTrackInsight | null {
  const id = asId(trackId)
  if (!id) return null
  const agg = db
    .prepare(
      `SELECT p.track_id, COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
              MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
              MAX(p.incomplete) AS incomplete, MAX(p.legacy) AS legacy,
              SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured,
              t.provider, t.title, t.artist, t.artist_id, t.artists_json, t.album, t.year,
              t.album_id, t.duration_sec, t.cover_url, t.kind, t.subtitle, t.playable
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE p.track_id = ? GROUP BY p.track_id`
    )
    .get(id) as Record<string, unknown> | undefined
  if (!agg) return null
  return { ...trackStat(agg), timeline: monthlyForTrack(db, id) }
}

function artistImpl(db: DatabaseSync, rawName: string): MemoryArtistInsight | null {
  const name = text(rawName, 300)
  const key = normalize(name) || '__unknown__'
  if (!key || key === '__unknown__') return null
  const agg = db
    .prepare(
      `SELECT t.artist_key AS artist_key, MAX(t.artist) AS name,
              COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
              COUNT(DISTINCT p.track_id) AS tracks,
              MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
              SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured
       FROM plays p JOIN tracks t ON t.track_id = p.track_id
       WHERE t.artist_key = ? GROUP BY t.artist_key`
    )
    .get(key) as Record<string, unknown> | undefined
  if (!agg) return null
  return { ...artistStat(agg), timeline: monthlyForArtist(db, key) }
}

function searchImpl(db: DatabaseSync, rawQuery: string): MemorySearchResult {
  const q = normalize(rawQuery).slice(0, 120)
  if (!q) return { tracks: [], artists: [] }
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`)
  const like = `%${escaped}%`
  // Сначала отбираем совпавшие записи, и только потом агрегируем их прослушивания.
  const matchedTracks = db
    .prepare(
      `SELECT t.track_id FROM tracks t
       WHERE t.search_text LIKE ? ESCAPE '\\'
         AND EXISTS (SELECT 1 FROM plays p WHERE p.track_id = t.track_id)
       ORDER BY t.updated_at DESC LIMIT 80`
    )
    .all(like) as unknown as { track_id: string }[]
  let tracks: MemoryTrackStat[] = []
  if (matchedTracks.length) {
    const ids = matchedTracks.map((r) => r.track_id)
    const marks = ids.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT t.*, COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
                MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
                MAX(p.incomplete) AS incomplete, MAX(p.legacy) AS legacy,
                SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured
         FROM plays p JOIN tracks t ON t.track_id = p.track_id
         WHERE p.track_id IN (${marks})
         GROUP BY p.track_id
         ORDER BY COUNT(*) DESC, MAX(p.started_at) DESC
         LIMIT 20`
      )
      .all(...ids) as unknown as Record<string, unknown>[]
    tracks = rows.filter((row) => Boolean(row.track_id)).map(trackStat)
  }
  const matchedArtists = db
    .prepare(
      `SELECT DISTINCT t.artist_key FROM tracks t
       WHERE t.artist_search LIKE ? ESCAPE '\\'
         AND t.artist_key <> '__unknown__'
         AND EXISTS (SELECT 1 FROM plays p WHERE p.track_id = t.track_id)
       LIMIT 40`
    )
    .all(like) as unknown as { artist_key: string }[]
  let artists: MemoryArtistStat[] = []
  if (matchedArtists.length) {
    const keys = matchedArtists.map((r) => r.artist_key)
    const marks = keys.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT t.artist_key AS artist_key, MAX(t.artist) AS name,
                COUNT(*) AS plays, COALESCE(SUM(p.listened_sec), 0) AS seconds,
                COUNT(DISTINCT p.track_id) AS tracks,
                MIN(p.started_at) AS first_played, MAX(p.started_at) AS last_played,
                SUM(CASE WHEN p.legacy = 0 THEN 1 ELSE 0 END) AS measured
         FROM plays p JOIN tracks t ON t.track_id = p.track_id
         WHERE t.artist_key IN (${marks})
         GROUP BY t.artist_key
         ORDER BY plays DESC, seconds DESC
         LIMIT 10`
      )
      .all(...keys) as unknown as Record<string, unknown>[]
    artists = rows.map(artistStat)
  }
  return { tracks, artists }
}
