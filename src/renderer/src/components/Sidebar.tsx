import {
  IconDownload,
  IconExpand,
  IconHome,
  IconLibrary,
  IconList,
  IconSearch,
  IconSettings,
  IconShrink,
  IconSpark,
  IconWave
} from './Icons'
import type { ProviderState } from '../../../shared/types'

export type View =
  | 'home'
  | 'releases'
  | 'flow'
  | 'river'
  | 'map'
  | 'search'
  | 'library'
  | 'saved'
  | 'playlists'
  | 'settings'

interface Props {
  view: View
  onChange: (v: View) => void
  state: ProviderState | null
  /** Панель свёрнута в узкий рейл. */
  collapsed?: boolean
  onToggle?: () => void
}

type Item = { id: View; label: string; icon: typeof IconHome }

export default function Sidebar({ view, onChange, state, collapsed, onToggle }: Props) {
  const yn = state?.yandex
  const listen: Item[] = [
    { id: 'home', label: 'Главная', icon: IconHome },
    { id: 'releases', label: 'Новинки', icon: IconSpark },
    { id: 'flow', label: 'Течение', icon: IconWave },
    { id: 'search', label: 'Поиск', icon: IconSearch }
  ]
  const collection: Item[] = [
    { id: 'library', label: 'Библиотека', icon: IconLibrary },
    { id: 'saved', label: 'Сохранённые', icon: IconDownload },
    { id: 'playlists', label: 'Плейлисты', icon: IconList }
  ]
  const settings: Item = { id: 'settings', label: 'Настройки', icon: IconSettings }
  const primary = state?.primary === 'yandex' ? 'Яндекс' : 'YouTube'
  const account = yn?.login?.trim() || null

  const row = ({ id, label, icon: Icon }: Item) => (
    <button
      key={id}
      className={`nav-item${view === id ? ' active' : ''}`}
      onClick={() => onChange(id)}
      title={label}
      aria-label={label}
      aria-current={view === id ? 'page' : undefined}
    >
      <span className="nav-icon">
        <Icon />
      </span>
      <span>{label}</span>
    </button>
  )

  return (
    <aside className="sidebar">
      <div className="sidebar-glow" aria-hidden="true" />
      <nav className="nav">
        <div className="nav-label">Слушать</div>
        {listen.map(row)}
        <div className="nav-label nav-label-gap">Коллекция</div>
        {collection.map(row)}
      </nav>

      <div className="sidebar-bottom">
        <button
          className="sidebar-toggle"
          onClick={onToggle}
          title={collapsed ? 'Развернуть панель' : 'Свернуть панель'}
          aria-label={collapsed ? 'Развернуть панель' : 'Свернуть панель'}
          aria-expanded={!collapsed}
        >
          <span className="nav-icon">{collapsed ? <IconExpand /> : <IconShrink />}</span>
          <span>{collapsed ? 'Развернуть' : 'Свернуть'}</span>
        </button>
        {row(settings)}
        <div className="sidebar-foot surface-hero surface-deep">
          <div className="foot-title">Источники</div>
          <div className="row">
            <span className="foot-name">
              <i className={`status-dot${state?.primary === 'yandex' ? ' on' : ''}`} />
              Основной
            </span>
            <b>{primary}</b>
          </div>
          <div className="row">
            <span className="foot-name">
              <i className={`status-dot${yn?.active ? ' on' : ''}`} />
              Яндекс
            </span>
            <b className="account-name" title={account ?? undefined}>
              {!yn?.hasToken ? 'нет токена' : (account ?? 'подключён')}
            </b>
          </div>
          <div className="row">
            <span className="foot-name">
              <i className={`status-dot${state?.youtube.ytdlp ? ' on' : ''}`} />
              yt-dlp
            </span>
            <b>{state?.youtube.ytdlp ?? '—'}</b>
          </div>
        </div>
      </div>
    </aside>
  )
}
