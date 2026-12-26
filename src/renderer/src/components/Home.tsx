import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ChartScope, Section, TopChart, Track } from '../../../shared/types'
import TrackList from './TrackList'
import { fmtDayLong, fmtTime } from '../format'
import { IconSettings, IconWave, IconClose, IconPlay, IconSpark } from './Icons'

import CoverImage from './CoverImage'
import { motionIsReduced } from '../lib/motion'

interface Props {
  sections: Section[]
  chart?: TopChart | null
  chartScope: ChartScope
  chartLoading?: boolean
  onChartScope?: (scope: ChartScope) => void
  loading: boolean
  error: string | null
  currentId: string | null
  playing: boolean
  onPlay: (track: Track, list: Track[], source?: 'collection') => void
  onToggle: () => void
  onLocked: (track: Track) => void
  likedIds?: Set<string>
  onLike?: (track: Track) => void
  onHover?: (track: Track) => void
  onAddToQueue?: (track: Track) => void
  /** пересобрать персональную подборку заново */
  onRefresh?: () => void
  refreshing?: boolean
  /** открыть страницу артиста/альбома (карточки из ленты и персональные секции) */
  onOpenPage?: (
    kind: 'artist' | 'album',
    target: { id?: string; name?: string; title: string; artist?: string }
  ) => void
  /** убрать секцию с главной (запоминается) */
  onHideSection?: (sectionId: string) => void
  hiddenCount?: number
  onRestoreHidden?: () => void
  onOpenArtist?: (target: { id?: string; name: string }) => void
  onOpenAlbum?: (target: { id?: string; title: string; artist?: string; trackTitle?: string }) => void
  onAddToPlaylist?: (track: Track) => void
  onSimilar?: (track: Track) => void
  onSearch: () => void
  onConfigure: () => void
  onStartFlow?: () => void
  flowActive?: boolean
}

/** Из id секции достаём сущность, для которой есть отдельная страница. */
function sectionTarget(
  id: string
): { kind: 'artist' | 'album'; id?: string; name?: string } | null {
  const named = id.match(/^rec-artist-name:(.+)$/)
  if (named) return { kind: 'artist', name: decodeURIComponent(named[1]) }
  const artist = id.match(/^rec-artist-(.+)$/)
  if (artist) return { kind: 'artist', id: artist[1] }
  const album = id.match(/^rec-album-(.+)$/)
  if (album) return { kind: 'album', id: album[1] }
  return null
}

interface StripAlbum {
  key: string
  title: string
  cover: string
  year?: string
  id?: string
  artist: string
  trackTitle?: string
}

/** Альбомы артиста для полоски под шапкой секции. */
function sectionAlbums(s: Section): StripAlbum[] {
  const artist = s.title.replace(/^Ещё от /, '')
  const listed = (s.albums ?? []).filter((a) => a.coverUrl)
  if (listed.length >= 2) {
    return listed.slice(0, 4).map((a) => ({
      key: a.id,
      title: a.title,
      cover: a.coverUrl as string,
      year: a.year,
      id: a.id,
      artist
    }))
  }
  const seen = new Map<string, StripAlbum & { n: number }>()
  for (const t of s.items) {
    if (!t.album || !t.coverUrl) continue
    const key = t.albumId ?? t.album
    const cur = seen.get(key)
    if (cur) cur.n++
    else
      seen.set(key, {
        key,
        title: t.album,
        cover: t.coverUrl,
        id: t.albumId,
        artist: t.artist ?? artist,
        trackTitle: t.title,
        n: 1
      })
  }
  return [...seen.values()].sort((a, b) => b.n - a.n).slice(0, 4)
}

/** «12 треков / 2 трека / 1 трек» */
function tracksWord(n: number): string {
  const a = n % 10
  const b = n % 100
  if (a === 1 && b !== 11) return `${n} трек`
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return `${n} трека`
  return `${n} треков`
}

/** Короткое имя секции для липкой панели. */
function chipLabel(s: Section): string {
  if (s.id === 'rec-resume') return 'Продолжить'
  if (s.id === 'rec-forgotten') return 'Давно не слушали'
  if (s.id.startsWith('rec-artist')) return s.title.replace(/^Ещё от /, '')
  if (s.id.startsWith('rec-album')) return s.title.replace(/^Альбом /, '')
  if (s.id.startsWith('rec-new')) return s.title.replace(/^Новое от /, '') + ' · новое'
  return s.title.length > 22 ? `${s.title.slice(0, 21)}…` : s.title
}

function Hero({
  track,
  onPlay,
  list,
  kicker,
  onOpenArtist,
  onOpenAlbum
}: {
  track: Track
  list: Track[]
  onPlay: (t: Track, l: Track[]) => void
  kicker: string
  onOpenArtist?: (target: { id?: string; name: string }) => void
  onOpenAlbum?: (target: { id?: string; title: string; artist?: string; trackTitle?: string }) => void
}) {
  return (
    <section className="hero ui-surface ui-surface--panel surface-hero surface-deep fade-up">
      {track.coverUrl && <div className="hero-bg" style={{ backgroundImage: `url(${track.coverUrl})` }} />}
      <div className="hero-meta">
        <span className="hero-kicker">{kicker}</span>
        <h2 className="hero-title">{track.title}</h2>
        <div className="hero-artist">
          {track.artist}
          {track.durationSec ? ` · ${fmtTime(track.durationSec)}` : ''}
        </div>
        <div className="hero-tags">
          <span className="hero-tag">{track.provider === 'yandex' ? 'Яндекс Музыка' : 'YouTube Music'}</span>
          <span className="hero-tag">{tracksWord(list.length)} в подборке</span>
        </div>
        <div className="hero-actions ui-action-row">
          <button className="play-btn ui-action ui-action--primary" onClick={() => onPlay(track, list)}>
            <IconPlay width={15} height={15} />
            Слушать
          </button>
          {track.artist && onOpenArtist ? (
            <button
              className="ghost-btn ui-action ui-action--secondary"
              onClick={() => onOpenArtist({ id: track.artistId, name: track.artist as string })}
            >
              Об артисте
            </button>
          ) : null}
          {track.album && onOpenAlbum ? (
            <button
              className="ghost-btn ui-action ui-action--secondary"
              title={`Открыть альбом: ${track.album}`}
              onClick={() =>
                onOpenAlbum({
                  id: track.albumId,
                  title: track.album as string,
                  artist: track.artist,
                  trackTitle: track.title
                })
              }
            >
              Альбом
            </button>
          ) : null}
        </div>
      </div>
      <CoverImage className="hero-cover ui-cover" src={track.coverUrl} seed={track.id || track.title} />
    </section>
  )
}

/** Большой блок чарта: крупный заголовок и три первых трека. */
function ChartHero({
  chart,
  scope,
  loading,
  open,
  onPlay,
  onToggle,
  onScope,
  onHover
}: {
  chart: TopChart
  scope: ChartScope
  loading: boolean
  open: boolean
  onPlay: (track: Track, list: Track[], source?: 'collection') => void
  onToggle: () => void
  onScope: (scope: ChartScope) => void
  onHover?: (track: Track) => void
}) {
  const top = chart.items.slice(0, 3)
  const date = fmtDayLong(chart.updatedAt)
  return (
    <section
      id="home-chart"
      className={`chart-hero ui-surface ui-surface--panel surface-hero surface-deep fade-up${loading ? ' loading' : ''}`}
      aria-busy={loading}
    >
      <div className="chart-copy">
        <div className="chart-topline">
          <span className="chart-kicker">Чарт недели</span>
          <div className="chart-scope" role="group" aria-label="Регион чарта">
            <button
              className={`ui-chip${scope === 'ru' ? ' on' : ''}`}
              onClick={() => onScope('ru')}
              aria-pressed={scope === 'ru'}
              disabled={loading}
            >
              Россия
            </button>
            <button
              className={`ui-chip${scope === 'us' ? ' on' : ''}`}
              onClick={() => onScope('us')}
              aria-pressed={scope === 'us'}
              disabled={loading}
            >
              США
            </button>
            <button
              className={`ui-chip${scope === 'world' ? ' on' : ''}`}
              onClick={() => onScope('world')}
              aria-pressed={scope === 'world'}
              disabled={loading}
            >
              Мир
            </button>
          </div>
        </div>
        <div className="chart-heading">
          <h2 className="chart-title">
            Топ <span>100</span>
          </h2>
          <span className="chart-source">YouTube Music</span>
        </div>
        <p className="chart-sub">Самые популярные композиции недели. Обновляется автоматически.</p>
        <div className="chart-meta">
          <span>{tracksWord(chart.items.length)}</span>
          <i />
          <span>обновлено {date}</span>
          {loading ? (
            <>
              <i />
              <span className="chart-loading">обновляю…</span>
            </>
          ) : null}
        </div>
        <div className="chart-actions ui-action-row">
          <button
            className="play-btn ui-action ui-action--primary"
            onClick={() => onPlay(chart.items[0], chart.items, 'collection')}
            disabled={loading}
          >
            <IconPlay width={15} height={15} />
            Слушать чарт
          </button>
          <button
            className={`chart-toggle ui-action ui-action--secondary${open ? ' open' : ''}`}
            onClick={onToggle}
            disabled={loading}
          >
            {open ? 'Свернуть список' : 'Весь список'}
          </button>
        </div>
      </div>

      <div className="chart-podium" aria-label="Первые три места">
        {top.map((t, i) => (
          <button
            key={t.id}
            className={`chart-card place-${i + 1}`}
            title={`Слушать: ${t.title}`}
            onClick={() => onPlay(t, chart.items)}
            onMouseEnter={() => onHover?.(t)}
            disabled={loading}
          >
            <span className="chart-card-art">
              <CoverImage src={t.coverUrl} seed={t.id || t.title} />
              <span className="chart-card-rank">{String(i + 1).padStart(2, '0')}</span>
              <span className="chart-card-play">
                <IconPlay width={15} height={15} />
              </span>
            </span>
            <span className="chart-card-title">{t.title}</span>
            <span className="chart-card-artist">{t.artist}</span>
          </button>
        ))}
      </div>
    </section>
  )
}

export default function Home({
  sections,
  chart,
  chartScope,
  chartLoading,
  onChartScope,
  loading,
  error,
  currentId,
  playing,
  onPlay,
  onToggle,
  onLocked,
  likedIds,
  onLike,
  onHover,
  onAddToQueue,
  onRefresh,
  refreshing,
  onOpenPage,
  onHideSection,
  hiddenCount,
  onRestoreHidden,
  onOpenArtist,
  onOpenAlbum,
  onAddToPlaylist,
  onSimilar,
  onSearch,onConfigure,
  onStartFlow,
  flowActive
}: Props) {
  // раскрытые секции: по умолчанию видно 8 строк, кнопка показывает все
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const toggleSection = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
  const [chartOpen, setChartOpen] = useState(false)

  const personal = sections.some((s) => s.id.startsWith('rec-'))
  const trending = sections.find((s) => s.layout === 'list' && s.items.some((i) => i.playable))
  const heroTrack = trending?.items.find((i) => i.playable && i.coverUrl) ?? trending?.items[0]
  // Полка предназначена для треков. Альбомы и артисты сохраняют свои действия.
  const lists = sections.filter((s) => s.layout === 'list' && s.items.some((item) => item.playable))
  const featuredSection = lists.find((s) => s.items.length >= 6) ?? lists[0]
  const restSections = sections.filter((s) => s !== featuredSection)
  const navigation = [
    ...(featuredSection ? [featuredSection] : []),
    ...(chart ? [{ id: 'home-chart', title: 'Чарт' }] : []),
    ...restSections
  ]
  const scrollBehavior = (): ScrollBehavior => motionIsReduced() ? 'instant' : 'smooth'

  // липкая панель быстрых переходов по секциям
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const chipsRef = useRef<HTMLDivElement | null>(null)
  const chipsNavRef = useRef<HTMLElement | null>(null)
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({})
  const [active, setActive] = useState<string | null>(null)
  const [stuck, setStuck] = useState(false)
  const [edges, setEdges] = useState({ left: false, right: false })
  const scrollRaf = useRef<number | null>(null)
  const sectionOffsets = useRef<Record<string, number>>({})
  const offsetsDirty = useRef(true)

  const measureSectionOffsets = (): void => {
    const sc = scrollRef.current
    if (!sc) return
    const base = sc.getBoundingClientRect().top - sc.scrollTop
    for (const s of navigation) {
      const el = s.id === 'home-chart' ? document.getElementById(s.id) : sectionRefs.current[s.id]
      if (el) sectionOffsets.current[s.id] = el.getBoundingClientRect().top - base
    }
    offsetsDirty.current = false
  }

  useLayoutEffect(() => {
    offsetsDirty.current = true
    if (!scrollRef.current?.scrollTop) setActive(null)
  }, [sections, expanded, chart, chartOpen])

  useEffect(() => {
    const onResize = (): void => {
      offsetsDirty.current = true
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(
    () => () => {
      if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current)
    },
    []
  )

  /** Стрелки показываем только если чипы реально не влезли. */
  const syncEdges = (): void => {
    const el = chipsNavRef.current
    if (!el) return
    const max = el.scrollWidth - el.clientWidth
    setEdges((prev) => {
      const next = { left: el.scrollLeft > 2, right: max > 2 && el.scrollLeft < max - 2 }
      return prev.left === next.left && prev.right === next.right ? prev : next
    })
  }

  useEffect(() => {
    syncEdges()
    const el = chipsNavRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncEdges)
    ro.observe(el)
    return () => ro.disconnect()
  }, [sections.length])

  const jumpTo = (id: string): void => {
    const sc = scrollRef.current
    const el = id === 'home-chart' ? document.getElementById(id) : sectionRefs.current[id]
    if (!sc || !el) return
    // цель — сразу под липкой полосой. Высота полосы, а не её текущий низ:
    // в самом верху страницы она ещё не прилипла и стоит ниже
    const barH = chipsRef.current?.getBoundingClientRect().height ?? 0
    const target = sc.getBoundingClientRect().top + barH + 40
    const delta = el.getBoundingClientRect().top - target
    sc.scrollTo({ top: sc.scrollTop + delta, behavior: scrollBehavior() })
  }

  /** Держим нажатый чип по центру полосы, чтобы он не уезжал под край. */
  const centerChip = (el: HTMLElement): void => {
    const nav = chipsNavRef.current
    if (!nav) return
    const navRect = nav.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const delta = elRect.left - navRect.left - (nav.clientWidth - elRect.width) / 2
    nav.scrollBy({ left: delta, behavior: scrollBehavior() })
  }

  const trackScroll = (): void => {
    if (scrollRaf.current) return
    // Один замер геометрии на кадр: иначе каждый pixel scroll вызывает
    // принудительный layout у бара и всех секций.
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null
      const sc = scrollRef.current
      if (!sc) return
      if (offsetsDirty.current) measureSectionOffsets()
      const scRect = sc.getBoundingClientRect()
      const barH = chipsRef.current?.getBoundingClientRect().height ?? 0
      const line = sc.scrollTop + barH + 44
      const wrap = chipsRef.current
      const flush = Boolean(wrap) && wrap!.getBoundingClientRect().top <= scRect.top + 1
      setStuck((prev) => (prev === flush ? prev : flush))

      let current: string | null = navigation[0]?.id ?? null
      for (const s of navigation) {
        const top = sectionOffsets.current[s.id]
        if (top !== undefined && top <= line) current = s.id
      }
      // последняя секция может не дотянуться до линии — подсвечиваем её у дна
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4) {
        current = navigation[navigation.length - 1]?.id ?? current
      }
      setActive(current)
    })
  }

  const shelf = useRef<HTMLDivElement>(null)
  const [overflow,setOverflow] = useState(false)
  useLayoutEffect(()=>{
    const row=shelf.current
    if(!row)return
    const resize=new ResizeObserver(()=>setOverflow(row.scrollWidth>row.clientWidth+1))
    resize.observe(row)
    return ()=>resize.disconnect()
  },[featuredSection,loading,expanded])
  const renderSection = (s: Section, idx: number) => {
    const featured = s === featuredSection
    const isArtist = s.id.startsWith('rec-artist')
    const open = Boolean(expanded[s.id])
    const canExpand = !featured && s.layout === 'list' && s.items.length > 8
    return (
      <section
        className={`section fade-up${featured ? ' home-shelf' : ''}${isArtist ? ' section-artist' : ''}`}
        key={s.id}
        ref={(el) => {
          sectionRefs.current[s.id] = el
        }}
        style={{ animationDelay: `${Math.min(idx * 45, 220)}ms` }}
      >
        <div className="section-head">
          <div className="section-title">
            {s.coverUrl ? (
              <CoverImage className="section-avatar" src={s.coverUrl} seed={s.id} />
            ) : null}
            <div>
              <h2>{s.title}</h2>
              {s.subtitle ? <div className="section-sub">{s.subtitle}</div> : null}
            </div>
          </div>
          <div className="section-tools">
            {featured && !open && overflow && [-1,1].map(dir=>
              <button key={dir} className="shelf-step" aria-label={dir<0?'Назад':'Вперёд'} onClick={()=>shelf.current?.scrollBy({left:dir*shelf.current.clientWidth,behavior:motionIsReduced()?'instant':'smooth'})}>{dir<0?'‹':'›'}</button>)}
            {featured && (
              <button className="section-more ui-action ui-action--secondary ui-action--compact" aria-expanded={open} onClick={() => toggleSection(s.id)}>
                {open ? 'Обложки' : 'Все треки · ' + s.items.length}
              </button>
            )}
            {s.layout === 'list' && s.items.length ? (
              <button
                className="section-play ui-action ui-action--primary ui-action--section"
                title="Поставить всю подборку в очередь"
                onClick={() => onPlay(s.items.find((item) => item.playable) ?? s.items[0], s.items, 'collection')}
              >
                <IconPlay width={11} height={11} />
                слушать всё
              </button>
            ) : null}
            {(() => {
              const target = sectionTarget(s.id)
              if (!target || !onOpenPage) return null
              return (
                <button
                  className="section-more ui-action ui-action--secondary ui-action--compact"
                  title={target.kind === 'artist' ? 'Открыть страницу артиста' : 'Открыть альбом'}
                  onClick={() => onOpenPage(target.kind, { ...target, title: s.title })}
                >
                  {target.kind === 'artist' ? 'артист' : 'альбом'} →
                </button>
              )
            })()}
            {onHideSection ? (
              <button
                className="section-hide"
                title="Больше не показывать эту секцию"
                onClick={() => onHideSection(s.id)}
              >
                <IconClose width={13} height={13} />
              </button>
            ) : null}
          </div>
        </div>

        {isArtist && onOpenAlbum ? (() => {
          const albums = sectionAlbums(s)
          if (albums.length < 2) return null
          return (
            <div className="album-strip">
              {albums.map((a) => (
                <button
                  key={a.key}
                  className="album-thumb"
                  title={`Открыть альбом: ${a.title}`}
                  onClick={() =>
                    onOpenAlbum({
                      id: a.id,
                      title: a.title,
                      artist: a.artist,
                      trackTitle: a.trackTitle
                    })
                  }
                >
                  <span className="album-thumb-img">
                    <CoverImage src={a.cover} seed={a.id || a.key || a.title} />
                  </span>
                  <span className="album-thumb-title">{a.title}</span>
                  {a.year ? <span className="album-thumb-year">{a.year}</span> : null}
                </button>
              ))}
            </div>
          )
        })() : null}

        {featured && !open ? (
          <div className="home-shelf-grid" ref={shelf}>
            {s.items.map((item, i) => (
              <button
                key={`${item.id}-${i}`}
                className={`home-shelf-card${currentId === item.id ? ' active' : ''}`}
                onClick={() => {
                  if (item.id === currentId) onToggle()
                  else if (item.playable) onPlay(item, s.items, 'collection')
                  else onLocked(item)
                }}
              >
                <span className="home-shelf-art ui-cover ui-cover--tile">
                  <CoverImage src={item.coverUrl} seed={item.id || item.title} loading={i < 3 ? 'eager' : 'lazy'} />
                  <span className="home-shelf-play" aria-hidden="true"><IconPlay width={14} height={14} /></span>
                </span>
                <span className="home-shelf-meta">
                  <b title={item.title}>{item.title || 'Без названия'}</b>
                  <span>{item.artist || 'Неизвестный исполнитель'}</span>
                </span>
              </button>
            ))}
          </div>
        ) : s.layout === 'list' ? (
          <>
            <TrackList
              tracks={s.items}
              limit={open ? undefined : 8}
              currentId={currentId}
              playing={playing}
              onPlay={onPlay}
              onToggle={onToggle}
              onLocked={onLocked}
              likedIds={likedIds}
              onLike={onLike}
              onHover={onHover}
              onAddToQueue={onAddToQueue}
              onOpenArtist={onOpenArtist}
              onOpenAlbum={onOpenAlbum}
              onAddToPlaylist={onAddToPlaylist}
              onSimilar={onSimilar}
              playContext={s.items}
            />
            {canExpand ? (
              <button
                className={`expand-btn${open ? ' open' : ''}`}
                onClick={() => toggleSection(s.id)}
              >
                {open ? 'свернуть' : `показать все ${s.items.length}`}
              </button>
            ) : null}
          </>
        ) : (
          <div className="cards">
            {s.items.map((item, i) => (
              <button
                className="card"
                key={`${item.id}-${i}`}
                onClick={() => {
                  const album = item.id.match(/^ym-album:(\d+)$/)
                  const artist = item.id.match(/^ym-artist:(\d+)$/)
                  if (album && onOpenPage) onOpenPage('album', { id: album[1], title: item.title })
                  else if (artist && onOpenPage) onOpenPage('artist', { id: artist[1], title: item.title })
                  else if (onOpenPage && item.kind === 'artist') {
                    // YouTube-карточка: id канала нам не поможет, но имя открывается
                    const name = item.title.replace(/\s*-\s*Topic$/i, '')
                    onOpenPage('artist', { name, title: name })
                  } else if (onOpenPage && item.kind === 'album') {
                    // у YouTube Music есть настоящий id альбома — открываем его
                    const ytm = item.id.match(/^yt:(MPREb[\w-]+)$/)
                    onOpenPage('album', ytm ? { id: `yt-album:${ytm[1]}`, title: item.title } : { title: item.title })
                  } else onLocked(item)
                }}
              >
                <div className="card-img ui-cover">
                  <CoverImage src={item.coverUrl} seed={item.id || item.title} />
                  <span className="card-fade">
                    {item.kind === 'album'
                      ? 'альбом'
                      : item.kind === 'artist'
                        ? 'артист'
                        : item.kind === 'playlist'
                          ? 'плейлист'
                          : item.kind === 'video'
                            ? 'видео'
                            : 'трек'}
                  </span>
                </div>
                <div className="card-title">{item.title}</div>
                <div className="card-sub">{item.artist}</div>
              </button>
            ))}
          </div>
        )}
      </section>
    )
  }

  return (
    <div className="scroll home-scroll" ref={scrollRef} onScroll={trackScroll}>
      <section className="home-hero">
        <span className="eyebrow"><IconWave width={18} height={18}/> Персональная волна</span>
        <h1>Течение</h1>
        <div className="wave-actions ui-action-row">
          <button className="home-hero-cta ui-action ui-action--primary" onClick={onStartFlow}>
            <IconPlay width={17} height={17}/>{flowActive ? 'К течению' : 'Слушать'}
          </button>
          <button className="ui-action ui-action--secondary" onClick={onConfigure}><IconSettings/>Настроить</button>
        </div>
      </section>
      {loading && !sections.length && <div className="home-shelf-grid" aria-label="Загружаю музыку" aria-busy>{Array.from({length:6},(_,i)=><span key={i} className="skeleton" style={{aspectRatio:1}}/>)}</div>}
      {error && <div role="alert" className="ui-error">{error} <button className="ui-action ui-action--secondary" onClick={onRefresh}>Повторить</button></div>}
      {featuredSection && renderSection(featuredSection, 0)}
      <div className="home-compact-head">
        <div>
          <p>
            {personal
              ? (() => {
                  const tracks = sections.reduce((n, s) => n + s.items.length, 0)
                  const artists = new Set(
                    sections.flatMap((s) => s.items.map((t) => (t.artist ?? '').split(',')[0].trim()))
                  ).size
                  return `Собрано по вашим лайкам и истории · ${tracks} треков · ${artists} артистов`
                })()
              : 'Новинки и тренды · обновлено только что'}
          </p>
        </div>
        {(personal || onRefresh || hiddenCount) ? (
          <div className="head-tools">
            {hiddenCount ? (
              <button
                className="ghost-btn ui-action ui-action--secondary"
                onClick={onRestoreHidden}
                title="Вернуть скрытые секции на главную"
              >
                вернуть секции ({hiddenCount})
              </button>
            ) : null}
            {onRefresh ? (
              <button className="ghost-btn ui-action ui-action--secondary" onClick={onRefresh} disabled={refreshing} title="Пересобрать подборку заново">
                <IconSpark width={14} height={14} />
                {refreshing ? 'собираю…' : 'обновить подборку'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {chart || sections.length > 2 ? (
        <div
          className={`chips-wrap${stuck ? ' stuck' : ''}${edges.left ? ' has-left' : ''}${
            edges.right ? ' has-right' : ''
          }`}
          ref={chipsRef}
        >
          {edges.left ? (
            <button
              className="chips-nav left"
              onClick={() => chipsNavRef.current?.scrollBy({ left: -240, behavior: scrollBehavior() })}
              aria-label="Предыдущие подборки"
            >
              ‹
            </button>
          ) : null}
          <nav
            className="section-chips"
            aria-label="Секции главной"
            ref={chipsNavRef}
            onScroll={syncEdges}
          >
            {navigation.map((s) => (
              <button
                key={s.id}
                className={`section-chip ui-chip${(active ?? navigation[0]?.id) === s.id ? ' active' : ''}`}
                onClick={(e) => {
                  jumpTo(s.id)
                  centerChip(e.currentTarget)
                }}
                title={s.title}
              >
                {'items' in s ? chipLabel(s) : s.title}
              </button>
            ))}
          </nav>
          {edges.right ? (
            <button
              className="chips-nav right"
              onClick={() => chipsNavRef.current?.scrollBy({ left: 240, behavior: scrollBehavior() })}
              aria-label="Следующие подборки"
            >
              ›
            </button>
          ) : null}
        </div>
      ) : null}



      {chart ? (
        <ChartHero
          chart={chart}
          scope={chartScope}
          loading={Boolean(chartLoading)}
          open={chartOpen}
          onPlay={onPlay}
          onToggle={() => setChartOpen((v) => !v)}
          onScope={(scope) => onChartScope?.(scope)}
          onHover={onHover}
        />
      ) : chartLoading ? (
        <div className="skeleton chart-skeleton" />
      ) : null}

      {!chart && heroTrack && (
        <Hero
          track={heroTrack}
          list={trending!.items}
          onPlay={onPlay}
          kicker={trending!.title}
          onOpenArtist={onOpenArtist}
          onOpenAlbum={onOpenAlbum}
        />
      )}

      {chart && chart.items.length ? (
        <section className={`section chart-list-section fade-up${chartLoading ? ' loading' : ''}`}>
          <div className="section-head">
            <div className="section-title">
              <div>
                <h2>Чарт недели</h2>
                <div className="section-sub">{chart.subtitle}</div>
              </div>
            </div>
            <div className="section-tools">
              <button className="section-play ui-action ui-action--primary ui-action--section" onClick={() => onPlay(chart.items[0], chart.items, 'collection')}>
                <IconPlay width={11} height={11} />
                слушать всё
              </button>
              <button className="section-more ui-action ui-action--secondary ui-action--compact" onClick={() => setChartOpen((v) => !v)}>
                {chartOpen ? 'свернуть' : `все ${chart.items.length}`} →
              </button>
            </div>
          </div>
          <TrackList
            tracks={chart.items}
            ranked
            limit={chartOpen ? undefined : 10}
            currentId={currentId}
            playing={playing}
            onPlay={onPlay}
            onToggle={onToggle}
            onLocked={onLocked}
            likedIds={likedIds}
            onLike={onLike}
            onHover={onHover}
            onAddToQueue={onAddToQueue}
            onOpenArtist={onOpenArtist}
            onOpenAlbum={onOpenAlbum}
            onAddToPlaylist={onAddToPlaylist}
            onSimilar={onSimilar}
            playContext={chart.items}
          />
          {chart.items.length > 10 ? (
            <button
              className={`expand-btn${chartOpen ? ' open' : ''}`}
              onClick={() => setChartOpen((v) => !v)}
            >
              {chartOpen ? 'свернуть' : `показать все ${chart.items.length}`}
            </button>
          ) : null}
        </section>
      ) : null}

      {restSections.map(renderSection)}

      {!loading && !sections.length && !error && (
        <div className="empty ui-empty">
          <b>Выберите музыку для первых рекомендаций</b><button className="ui-action ui-action--secondary" onClick={onSearch}>Найти музыку</button>
        </div>
      )}
    </div>
  )
}
