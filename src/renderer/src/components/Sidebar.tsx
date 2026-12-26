import { useLayoutEffect, useRef } from 'react'
import { IconSearch, IconSettings } from './Icons'
import { BrandMark } from './Brand'

export type View =
  | 'home'
  | 'releases'
  | 'flow'
  | 'memory'
  | 'river'
  | 'map'
  | 'search'
  | 'library'
  | 'saved'
  | 'playlists'
  | 'settings'


const pages = { home:'Главная', releases:'Новинки', flow:'Течение', memory:'Память', library:'Библиотека', playlists:'Плейлисты' } as const

export default function Navigation({view, onChange}: {view:View; onChange:(v:View)=>void}) {
  const ref = useRef<HTMLElement>(null)
  const active = view === 'saved' ? 'library' : view
  useLayoutEffect(() => {
    const nav = ref.current!
    const measure = () => {
      const current = nav.querySelector<HTMLElement>('[aria-current]')
      nav.style.setProperty('--line-x', current ? current.offsetLeft + current.offsetWidth * .225 + 'px' : '0px')
      nav.style.setProperty('--line-w', current ? current.offsetWidth * .55 + 'px' : '0px')
    }
    const observer = new ResizeObserver(measure)
    observer.observe(nav)
    for (const child of nav.children) observer.observe(child)
    measure()
    return () => observer.disconnect()
  }, [active])
  return <>
    <button className="crest" onClick={()=>onChange('home')} aria-label="Undertow · Главная">
      <BrandMark size={32}/><span className="brand-name">Undertow</span>
    </button>
    <nav ref={ref} className="routes" aria-label="Разделы">
      {(Object.keys(pages) as (keyof typeof pages)[]).map(id =>
        <button key={id} data-route={id} aria-current={active===id?'page':undefined} onClick={()=>onChange(id)}>{pages[id]}</button>)}
    </nav>
    <div className="utilities">
      <button data-route="search" title="Поиск" aria-label="Поиск" aria-current={active==='search'?'page':undefined} onClick={()=>onChange('search')}><IconSearch/></button>
      <button data-route="settings" title="Настройки" aria-label="Настройки" aria-current={active==='settings'?'page':undefined} onClick={()=>onChange('settings')}><IconSettings/></button>
    </div>
  </>
}
