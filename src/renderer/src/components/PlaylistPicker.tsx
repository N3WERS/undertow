import CoverImage from './CoverImage'
import { useEffect, useRef, useState } from 'react'
import type { PlaylistSummary, Track } from '../../../shared/types'
import { IconListPlus, IconPlus, IconX } from './Icons'
import { coverAt } from '../covers'
import { useFocusTrap } from '../useFocusTrap'

interface Props {
  track: Track | null
  onClose: () => void
  /** чтобы обновить счётчики в «Плейлистах» и показать тост */
  onAdded: (title: string) => void
  onToast: (text: string, kind?: 'info' | 'error') => void
}

/** Небольшой выбор плейлиста из строки трека — с созданием на месте. */
export default function PlaylistPicker({ track, onClose, onAdded, onToast }: Props) {
  const [items, setItems] = useState<PlaylistSummary[] | null>(null)
  const [title, setTitle] = useState('')
  const [included,setIncluded]=useState<Set<string>>(new Set())
  const [error,setError]=useState('')
  const [retry,setRetry]=useState(0)
  const [busy, setBusy] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  useFocusTrap(cardRef, Boolean(track))

  useEffect(() => {
    if (!track) return
    let alive = true
    setItems(null)
    setIncluded(new Set())
    setError('')
    setTitle('')
    void window.undertow
      .playlists()
      .then(async list=>{
        if(!alive)return
        setItems(list)
        // Подгружаем состав небольшими порциями, не задерживая открытие.
        const matches=new Set<string>()
        for(let i=0;alive && i<list.length;i+=4){
          await Promise.all(list.slice(i,i+4).map(async p=>{
            const details=await window.undertow.playlist(p.id).catch(()=>null)
            if(details?.tracks.some(t=>t.id===track.id))matches.add(p.id)
          }))
          if(alive)setIncluded(new Set(matches))
        }
      })
      .catch(() => {if(alive)setError('Не удалось получить плейлисты')})
    return () => {
      alive = false
    }
  }, [track,retry])

  useEffect(() => {
    if (!track) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [track, onClose])

  if (!track) return null

  const addTo = async (playlist: PlaylistSummary) => {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      const added = await window.undertow.playlistAdd(playlist.id, [track], true)
      if (added > 0) {
        onAdded(playlist.title)
        onClose()
      } else {
        onToast(`«${track.title}» уже в плейлисте «${playlist.title}»`)
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const createAndAdd = async () => {
    const name = title.trim()
    if (!name || busy) return
    setError('')
    setBusy(true)
    try {
      const playlist = await window.undertow.playlistCreate(name)
      await window.undertow.playlistAdd(playlist.id, [track], true)
      onAdded(playlist.title)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop ui-backdrop" onClick={onClose}>
      <div
        ref={cardRef}
        className="playlist-picker ui-surface ui-surface--raised"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Добавить в плейлист"
      >
        <div className="picker-head">
          <div className="picker-title">
            <IconListPlus width={16} height={16} />
            <span>В плейлист</span>
          </div>
          <button className="icon-btn ui-action ui-action--icon" onClick={onClose} title="Закрыть">
            <IconX width={14} height={14} />
          </button>
        </div>

        <div className="picker-track">
          <CoverImage src={track.coverUrl ? coverAt(track.coverUrl, 160) : undefined} seed={track.id || track.title} />
          <div>
            <b>{track.title}</b>
            <span>{track.artist}</span>
          </div>
        </div>

        {error && <div role="alert" className="ui-error">{error} {!items && <button className="ui-chip" onClick={()=>setRetry(v=>v+1)}>Повторить</button>}</div>}
        <div className="picker-list">
          {error && !items ? null : !items ? (
            <div className="picker-empty ui-empty">Смотрю плейлисты…</div>
          ) : items.length ? (
            items.map((p) => (
              <button key={p.id} className="picker-row ui-row" onClick={() => void addTo(p)} disabled={busy||included.has(p.id)}>
                <CoverImage src={p.coverUrl ? coverAt(p.coverUrl, 160) : undefined} seed={p.id || p.title} />
                <span className="picker-row-name">{p.title}</span>
                <span className="picker-row-count">{p.count}</span>
                {included.has(p.id)?<span className="added">✓ Добавлено</span>:<IconPlus width={18} height={18} />}
              </button>
            ))
          ) : (
            <div className="picker-empty ui-empty">Плейлистов пока нет — создайте первый ниже.</div>
          )}
        </div>

        <div className="picker-new ui-form-row">
          <input className="ui-field ui-field--input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createAndAdd()
            }}
            placeholder="Новый плейлист…"
            maxLength={80}
          />
          <button className="mini-btn ui-action ui-action--secondary ui-action--compact" onClick={() => void createAndAdd()} disabled={!title.trim() || busy}>
            Создать
          </button>
        </div>
      </div>
    </div>
  )
}
