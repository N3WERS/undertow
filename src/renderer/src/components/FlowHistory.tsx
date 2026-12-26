import { useState, useEffect } from 'react'
import type { Track, FlowTimelineItem } from '../../../shared/types'
import CoverImage from './CoverImage'
import { IconHeart } from './Icons'

interface Props {
  current?: string
  added: Track[]
  liked: ReadonlySet<string>
  onPlay(t: Track): void
  onRemove(t: Track): void
  onLike(t: Track): void
  onSave(): void
  saving: boolean
}

export default function FlowHistory(p: Props) {
  const [items,setItems] = useState<FlowTimelineItem[]>([])
  const [discoveries,setDiscoveries] = useState<Set<string>>(new Set())
  const [onlyNew,setOnlyNew] = useState(false)
  const [query,setQuery] = useState('')
  const [error,setError] = useState(false)
  useEffect(() => {
    let alive = true
    void Promise.all([window.undertow.flowTimeline(200),window.undertow.flowDiscoveries()]).then(([rows,artists]) => {
      if (!alive) return
      setItems(rows.filter(row => row.playedAt > 0))
      setDiscoveries(new Set(artists.map(a => a.name)))
      setError(false)
    }).catch(()=>{if(alive) setError(true)})
    return ()=>{alive=false}
  },[p.current])
  const rows = items.filter(({track:t}) => (!onlyNew || discoveries.has(t.artists?.[0]?.name ?? t.artist)) &&
    (t.artist+' '+t.title).toLowerCase().includes(query.trim().toLowerCase()))
  function row(t:Track,key:string,added=false) {
    return <div key={key} className="water-row">
      <button onClick={()=>p.onPlay(t)}><CoverImage src={t.coverUrl} seed={t.id}/><span>{t.title}<small>{t.artist}</small></span></button>
      {added ? <button aria-label="Убрать из очереди" onClick={()=>p.onRemove(t)}>×</button> :
        <button aria-label="Мне нравится" aria-pressed={p.liked.has(t.id)} onClick={()=>p.onLike(t)}><IconHeart filled={p.liked.has(t.id)}/></button>}
    </div>
  }
  return <section className="water-history">
    {p.added.length > 0 && <><h3>Вы добавили</h3>{p.added.map(t=>row(t,t.id,true))}</>}
    <div className="water-feedback">
      <button aria-pressed={!onlyNew} onClick={()=>setOnlyNew(false)}>История</button>
      <button aria-pressed={onlyNew} onClick={()=>setOnlyNew(true)}>Открытия</button>
    </div>
    <input type="search" value={query} onChange={e=>setQuery(e.target.value)} aria-label="Поиск в истории" placeholder="Трек или артист"/>
    <button className="ui-action ui-action--secondary" disabled={p.saving} onClick={p.onSave}>Сохранить прослушанное · Сегодня</button>
    {error ? <p>Не удалось загрузить историю</p> : rows.length ? rows.map(({track,playedAt})=>row(track,track.id+playedAt)) : <p>Пока нет записей</p>}
  </section>
}
