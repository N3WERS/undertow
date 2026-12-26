import { useCallback, useEffect, useState } from 'react'
import type { Playlist, PlaylistSummary, Track } from '../../../shared/types'
import TrackList from './TrackList'
import CoverImage from './CoverImage'
import ConfirmDialog from './ConfirmDialog'
import { IconDownload, IconPlay, IconWave, IconX } from './Icons'
import { enqueueDownloads } from '../downloads'
import { tracksCount } from '../format'
import { useLatestRequest } from '../hooks/useLatestRequest'

interface Props {
  canImport: boolean
  currentId: string | null
  playing: boolean
  likedIds?: Set<string>
  onPlay: (track: Track, list: Track[], source?: 'collection') => void
  onToggle: () => void
  onLike?: (track: Track) => void
  onHover?: (track: Track) => void
  onAddToQueue?: (track: Track) => void
  onOpenArtist?: (target: { id?: string; name: string }) => void
  onOpenAlbum?: (target: { id?: string; title: string; artist?: string; trackTitle?: string }) => void
  onAddToPlaylist?: (track: Track) => void
  onSimilar?: (track: Track) => void
  onFlow?: (tracks: Track[], title: string) => void
  /** F2-1: запуск потока именно из плейлиста (по id, с учётом его треков в main). */
  onStartFlow?: (playlistId: string, title: string) => void
  onToast: (text: string, kind?: 'info' | 'error') => void
  /** чтобы App мог обновить счётчики/тосты при изменении списка */
  onChanged?: () => void
}

export default function PlaylistsView({
  canImport,
  currentId,
  playing,
  likedIds,
  onPlay,
  onToggle,
  onLike,
  onHover,
  onAddToQueue,
  onOpenArtist,
  onOpenAlbum,
  onAddToPlaylist,
  onSimilar,
  onFlow,
  onStartFlow,
  onToast,
  onChanged
}: Props) {
  const [items, setItems] = useState<PlaylistSummary[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [playlist, setPlaylist] = useState<Playlist | null>(null)
  /** состояние открытия: ошибка не должна оставлять вечное «Открываю плейлист…» */
  const [openState, setOpenState] = useState<{ loading: boolean; error: string | null }>({
    loading: false,
    error: null
  })
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [title, setTitle] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [busy, setBusy] = useState(false)
  // номер запроса: клик по A, затем B — поздний ответ A не должен затереть B
  const { begin: beginOpen, isCurrent: isCurrentOpen } = useLatestRequest()

  const reload = useCallback(async () => {
    try {
      setItems(await window.undertow.playlists())
    } catch {
      setItems([])
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const open = useCallback(
    async (id: string) => {
      const seq = beginOpen()
      setSelected(id)
      setPlaylist(null)
      setOpenState({ loading: true, error: null })
      try {
        const data = await window.undertow.playlist(id)
        if (!isCurrentOpen(seq)) return
        setPlaylist(data)
        setTitle(data?.title ?? '')
        setOpenState({ loading: false, error: data ? null : 'Плейлист не найден' })
      } catch (e) {
        if (!isCurrentOpen(seq)) return
        setPlaylist(null)
        setOpenState({ loading: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
    [beginOpen, isCurrentOpen]
  )

  const closeSelected = useCallback(() => {
    // отсекаем ответы закрытого плейлиста
    beginOpen()
    setSelected(null)
    setPlaylist(null)
    setOpenState({ loading: false, error: null })
  }, [beginOpen])

  const create = async () => {
    const name = newTitle.trim()
    if (!name || busy) return
    setBusy(true)
    try {
      const p = await window.undertow.playlistCreate(name)
      setNewTitle('')
      await reload()
      await open(p.id)
      onToast(`Плейлист «${p.title}» создан`)
      onChanged?.()
    } catch (e) {
      onToast((e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const rename = async () => {
    if (!playlist) return
    const name = title.trim()
    if (!name || name === playlist.title) {
      setTitle(playlist.title)
      return
    }
    try {
      const p = await window.undertow.playlistRename(playlist.id, name)
      if (p) setPlaylist(p)
      await reload()
    } catch (e) {
      onToast((e as Error).message, 'error')
    }
  }

  const removePlaylist = async () => {
    if (!playlist) return
    const target = playlist
    setConfirmRemove(false)
    try {
      await window.undertow.playlistRemove(target.id)
      closeSelected()
      await reload()
      onToast('Плейлист удалён')
      onChanged?.()
    } catch (e) {
      onToast((e as Error).message, 'error')
    }
  }

  const importYandex = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await window.undertow.playlistsImport()
      await reload()
      onToast(
        res.created
          ? `Импортировано плейлистов: ${res.created}${res.skipped ? `, пропущено: ${res.skipped}` : ''}`
          : 'Новых плейлистов в Яндексе не нашлось'
      )
      onChanged?.()
    } catch (e) {
      onToast((e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const exportPlaylists = async () => {
    try {
      const path = await window.undertow.playlistsExport()
      if (path) onToast(`Экспортировано: ${path}`)
    } catch (e) {
      onToast((e as Error).message, 'error')
    }
  }

  const reorder = async (from: number, to: number) => {
    if (!playlist) return
    const target = playlist
    const next = [...target.tracks]
    const [row] = next.splice(from, 1)
    next.splice(to, 0, row)
    setPlaylist({ ...target, tracks: next })
    try {
      const saved = await window.undertow.playlistReorder(target.id, from, to)
      if (saved) setPlaylist(saved)
    } catch (e) {
      // откатываем оптимистичное состояние: перестановка не сохранилась
      setPlaylist(target)
      onToast((e as Error).message, 'error')
    }
  }

  const removeTrack = async (track: Track) => {
    if (!playlist) return
    try {
      const saved = await window.undertow.playlistRemoveTrack(playlist.id, track.id)
      if (saved) setPlaylist(saved)
      await reload()
    } catch (e) {
      onToast((e as Error).message, 'error')
    }
  }

  if (selected && !playlist) {
    return (
      <div className="scroll playlists-page">
        <button className="back-link" onClick={closeSelected}>
          ← все плейлисты
        </button>
        {openState.error ? (
          <div className="empty ui-empty" role="alert">
            <b>Не удалось открыть плейлист</b>
            {openState.error}
            <button className="ghost-btn ui-action ui-action--secondary" onClick={() => void open(selected)}>
              Повторить
            </button>
          </div>
        ) : (
          <div className="empty ui-empty">Открываю плейлист…</div>
        )}
      </div>
    )
  }

  if (selected && playlist) {
    return (
      <div className="scroll playlists-page">
        <button className="back-link" onClick={closeSelected}>
          ← все плейлисты
        </button>
        <div className="page-head playlist-head">
          <div className="playlist-title-wrap">
            <input
              className="playlist-title-input ui-field ui-field--input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => void rename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
              maxLength={80}
              aria-label="Название плейлиста"
            />
            <p>
              {tracksCount(playlist.count)} · перетаскивайте строки (или Alt+↑/↓), чтобы менять порядок
            </p>
          </div>
          <div className="playlist-actions ui-action-row">
            <button
              className="play-btn ui-action ui-action--primary"
              disabled={!playlist.tracks.length}
              onClick={() => playlist.tracks.length && onPlay(playlist.tracks[0], playlist.tracks, 'collection')}
            >
              <IconPlay width={15} height={15} />
              Слушать
            </button>
            {onFlow ? (
              <button
                className="ghost-btn ui-action ui-action--secondary"
                disabled={!playlist.tracks.length}
                onClick={() => onFlow(playlist.tracks, playlist.title)}
              >
                <IconWave width={13} height={13} />
                Течение
              </button>
            ) : null}
            {/* F2-1: поток строится по самому плейлисту (его треки — якоря в main) */}
            {onStartFlow ? (
              <button
                className="ghost-btn ui-action ui-action--secondary flow-from-btn"
                disabled={!playlist.count}
                title={`Течение из плейлиста «${playlist.title}»`}
                onClick={() => onStartFlow(playlist.id, playlist.title)}
              >
                <IconWave width={13} height={13} />
                Течение из плейлиста
              </button>
            ) : null}
            <button
              className="ghost-btn ui-action ui-action--secondary"
              disabled={!playlist.tracks.length}
              onClick={() => void enqueueDownloads(playlist.tracks)}
            >
              <IconDownload width={13} height={13} />
              Скачать
            </button>
            <button className="ghost-btn ui-action ui-action--secondary" onClick={() => void exportPlaylists()}>
              Экспорт
            </button>
            <button className="ghost-btn ui-action ui-action--secondary ui-action--danger danger" onClick={() => setConfirmRemove(true)}>
              <IconX width={13} height={13} />
              Удалить
            </button>
          </div>
        </div>

        {playlist.tracks.length ? (
          <TrackList
            tracks={playlist.tracks}
            currentId={currentId}
            playing={playing}
            onPlay={(t, l) => onPlay(t, l)}
            onToggle={onToggle}
            likedIds={likedIds}
            onLike={onLike}
            onHover={onHover}
            onAddToQueue={onAddToQueue}
            onAddToPlaylist={onAddToPlaylist}
            onSimilar={onSimilar}
            onOpenArtist={onOpenArtist}
            onOpenAlbum={onOpenAlbum}
            onRemoveTrack={(t) => void removeTrack(t)}
            onReorder={(from, to) => void reorder(from, to)}
          />
        ) : (
          <div className="empty ui-empty">
            <b>Плейлист пуст</b>
            Добавляйте треки из любого списка кнопкой «в плейлист» рядом с очередью.
          </div>
        )}

        {confirmRemove ? (
          <ConfirmDialog
            title="Удалить плейлист?"
            text={`«${playlist.title}» будет удалён. Сами треки останутся в библиотеке.`}
            confirmLabel="Удалить"
            danger
            onConfirm={() => void removePlaylist()}
            onCancel={() => setConfirmRemove(false)}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div className="scroll playlists-page">
      <div className="page-head">
        <div>
          <h1>Плейлисты</h1>
          <p>Свои списки: собирайте вручную, импортируйте из Яндекса или экспортируйте в JSON.</p>
        </div>
        <div className="playlist-actions">
          {canImport ? (
            <button className="ghost-btn ui-action ui-action--secondary" onClick={() => void importYandex()} disabled={busy}>
              Импорт из Яндекса
            </button>
          ) : null}
          <button className="ghost-btn ui-action ui-action--secondary" onClick={() => void exportPlaylists()}>
            Экспорт
          </button>
        </div>
      </div>

      {(showCreate || (items && items.length > 0)) && (
        <div className="playlist-new ui-form-row">
          <input className="ui-field ui-field--input"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void create()
            }}
            placeholder="Название нового плейлиста…"
            maxLength={80}
            autoFocus={showCreate && (!items || items.length === 0)}
          />
          <button className="mini-btn ui-action ui-action--secondary ui-action--compact" onClick={() => void create()} disabled={!newTitle.trim() || busy}>
            Создать
          </button>
        </div>
      )}

      {!items ? (
        <div className="empty ui-empty">Загружаю…</div>
      ) : items.length ? (
        <div className="playlist-grid">
          {items.map((p) => (
            <div className="playlist-card-wrap" key={p.id}>
              <button className="playlist-card ui-surface ui-surface--panel" onClick={() => void open(p.id)}>
                <div className="playlist-cover ui-cover ui-cover--tile">
                  <CoverImage src={p.coverUrl} seed={p.id || p.title} />
                </div>
                <div className="playlist-card-title">{p.title}</div>
                <div className="playlist-card-sub">{tracksCount(p.count)}</div>
              </button>
              {onStartFlow ? (
                <button
                  className="playlist-card-flow"
                  disabled={!p.count}
                  title={`Течение из плейлиста «${p.title}»`}
                  aria-label={`Течение из плейлиста «${p.title}»`}
                  onClick={() => onStartFlow(p.id, p.title)}
                >
                  <IconWave width={12} height={12} />
                  Течение
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="empty ui-empty">
          <b>Плейлистов пока нет</b>
          Создайте первый плейлист — и сюда можно будет собирать треки из любого списка.
          <button
            type="button"
            className="ui-action ui-action--secondary"
            onClick={() => setShowCreate(true)}
          >
            Создать плейлист
          </button>
        </div>
      )}
    </div>
  )
}
