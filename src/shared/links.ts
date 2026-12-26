/**
 * Разбор ссылок YouTube / YouTube Music, вставленных в буфер обмена.
 *
 * Чистая функция без сети и без Electron: её используют и рендерер (подсказка
 * «это ссылка — нажми Enter»), и main-процесс (резолв ссылки в трек или
 * страницу). Поэтому модуль лежит в `shared`, а не в одном из процессов.
 *
 * Поддерживаются ссылки, которыми реально делятся:
 *  - `youtu.be/ID`, `/watch?v=ID`, `/shorts/ID`, `/live/ID`, `/embed/ID`;
 *  - `music.youtube.com/watch?v=ID` — как обычное видео;
 *  - `…/playlist?list=PL…` — обычный плейлист;
 *  - `…/playlist?list=OLAK5uy_…` — аудио-плейлист альбома (так делится альбом
 *    из YouTube Music);
 *  - `…/browse/MPREb_…` — страница альбома;
 *  - `/channel/UC…`, `/@handle`, `/c/name`, `/user/name` — исполнитель.
 *
 * «Радио» (`list=RD…`) и прочие технические страницы не поддерживаются: по ним
 * нельзя однозначно понять, что включить, — вернём `null` и обычный поиск.
 */

export type YoutubeLink =
  | { kind: 'video'; id: string }
  | { kind: 'playlist'; id: string }
  | { kind: 'album'; id: string }
  /** Аудио-плейлист альбома (`OLAK5uy_…`): id альбома достаётся отдельным запросом. */
  | { kind: 'albumPlaylist'; id: string }
  | { kind: 'channel'; id?: string; handle?: string; name?: string }

const VIDEO_RE = /^[A-Za-z0-9_-]{11}$/
const PLAYLIST_RE = /^[A-Za-z0-9_-]{10,}$/
const ALBUM_RE = /^MPREb_[A-Za-z0-9_-]+$/
const ALBUM_PLAYLIST_RE = /^OLAK5uy_[A-Za-z0-9_-]+$/
const CHANNEL_RE = /^UC[A-Za-z0-9_-]{22}$/

/** Хосты, которые считаем YouTube-ом (без `www.`/`m.`, они снимаются ниже). */
const HOSTS = new Set(['youtube.com', 'music.youtube.com', 'youtu.be', 'youtube-nocookie.com'])

/** Пути, в которых видео id лежит в сегменте, а не в `?v=`. */
const VIDEO_PATH = new Set(['shorts', 'live', 'embed', 'v', 'e'])

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '')
}

/**
 * Разбирает строку как ссылку YouTube.
 *
 * Возвращает `null`, если это не YouTube-ссылка на воспроизводимый объект:
 * обычный текст, чужой сайт, ссылка на канал без имени и т.п.
 */
export function parseYoutubeLink(raw: string): YoutubeLink | null {
  const text = String(raw ?? '').trim()
  // Ссылки не содержат пробелов; ограничение длины — защита от гигантских вставок.
  if (!text || text.length > 2048 || /\s/.test(text)) return null

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }

  const host = normalizeHost(url.hostname)
  if (!HOSTS.has(host)) return null

  const parts = url.pathname.split('/').filter(Boolean)
  const rawHead = parts[0] ?? ''
  const head = rawHead.toLowerCase()
  const list = url.searchParams.get('list') ?? ''

  // youtu.be/ID — короткая ссылка только на видео.
  if (host === 'youtu.be') {
    const id = parts[0] ?? ''
    return VIDEO_RE.test(id) ? { kind: 'video', id } : null
  }

  // Видео: /watch?v=ID, /shorts/ID, /live/ID, /embed/ID, /v/ID.
  // Ссылка вида watch?v=…&list=RD… — это конкретная песня, а не плейлист.
  const videoId = head === 'watch' ? (url.searchParams.get('v') ?? '') : VIDEO_PATH.has(head) ? (parts[1] ?? '') : ''
  if (videoId) return VIDEO_RE.test(videoId) ? { kind: 'video', id: videoId } : null

  if (head === 'playlist' || list) {
    // Радио-миксы YouTube (`list=RD…`) не являются плейлистом: по ним
    // нельзя однозначно понять, что включить.
    if (list.startsWith('RD')) return null
    if (ALBUM_PLAYLIST_RE.test(list)) return { kind: 'albumPlaylist', id: list }
    if (PLAYLIST_RE.test(list)) return { kind: 'playlist', id: list }
    return null
  }

  // Страницы YouTube Music: /browse/MPREb_… (альбом) и /browse/VL…
  if (head === 'browse' && parts[1]) {
    const browse = parts[1]
    if (ALBUM_RE.test(browse)) return { kind: 'album', id: browse }
    if (browse.startsWith('VL')) {
      const id = browse.slice(2)
      if (ALBUM_PLAYLIST_RE.test(id)) return { kind: 'albumPlaylist', id }
      if (PLAYLIST_RE.test(id)) return { kind: 'playlist', id }
    }
    return null
  }

  // Исполнитель: /channel/UC…, /@handle, /c/name, /user/name.
  if (head === 'channel' && parts[1] && CHANNEL_RE.test(parts[1])) {
    return { kind: 'channel', id: parts[1] }
  }
  if (head.startsWith('@') && rawHead.length > 1) {
    return { kind: 'channel', handle: rawHead, name: rawHead.slice(1) }
  }
  if ((head === 'c' || head === 'user') && parts[1]) {
    return { kind: 'channel', handle: parts[1], name: parts[1] }
  }

  return null
}

/** Быстрая проверка для подсказки в строке поиска. */
export function isYoutubeLink(raw: string): boolean {
  return parseYoutubeLink(raw) !== null
}
