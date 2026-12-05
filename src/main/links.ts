/**
 * Ссылки YouTube / YouTube Music из буфера обмена: «вставь ссылку в поиск —
 * включи то, что по ней».
 *
 * Разбор строки живёт в `shared/links.ts` (общий с рендерером), а здесь —
 * сетевой резолв. Возвращаем либо готовый трек, либо готовую страницу
 * (плейлист / альбом / артист): страницы открываются в рендерере как обычные,
 * а для плейлиста и альбома там же сразу запускается первый трек.
 */
import { parseYoutubeLink } from '../shared/links'
import type { LinkTarget } from '../shared/types'
import { ErrorCodes, ProviderError } from './errors'
import { log } from './log'
import { albumPage, artistPage, playlistPage } from './providers'
import * as youtube from './providers/youtube'

/** Пояснение для видео, которое не удалось открыть. */
function friendlyVideoError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  if (/private|unavailable|removed|deleted|age|consent/i.test(detail)) {
    return 'Видео недоступно: удалено, приватное или с возрастным ограничением'
  }
  return `Не удалось открыть видео: ${detail}`
}

/** Пояснение для страницы, которую не удалось загрузить. */
function friendlyPageError(what: string, error: unknown): ProviderError {
  const detail = error instanceof Error ? error.message : String(error)
  return new ProviderError(ErrorCodes.NOT_FOUND, `Не удалось открыть ${what}: ${detail}`)
}

/**
 * Резолв вставленной ссылки.
 *
 * @throws ProviderError с понятным текстом — рендерер покажет его вместо списка
 * результатов (например «Это не ссылка YouTube» или «Видео недоступно»).
 */
export async function resolveLink(raw: string): Promise<LinkTarget> {
  const text = String(raw ?? '').trim()
  const link = parseYoutubeLink(text)
  if (!link) {
    throw new ProviderError(ErrorCodes.NOT_FOUND, 'Это не ссылка YouTube или YouTube Music')
  }
  log('link:resolve', link.kind, text.slice(0, 160))

  switch (link.kind) {
    case 'video': {
      try {
        return { kind: 'track', track: await youtube.videoTrack(link.id) }
      } catch (e) {
        throw new ProviderError(ErrorCodes.NOT_FOUND, friendlyVideoError(e))
      }
    }

    case 'playlist': {
      try {
        const page = await playlistPage(link.id)
        return { kind: 'page', page }
      } catch (e) {
        throw friendlyPageError('плейлист', e)
      }
    }

    case 'album': {
      try {
        const page = await albumPage({ id: link.id })
        return { kind: 'page', page }
      } catch (e) {
        throw friendlyPageError('альбом', e)
      }
    }

    case 'albumPlaylist': {
      // Ссылка-плейлист альбома (`OLAK5uy…`): у неё нет id альбома, но первый
      // элемент плейлиста несёт ссылку на настоящую страницу (MPREb…). Так
      // открывается полноценный альбом с обложкой, годом и порядком треков.
      const albumId = await youtube.albumIdOfPlaylist(link.id).catch(() => null)
      if (albumId) {
        try {
          const page = await albumPage({ id: albumId })
          return { kind: 'page', page }
        } catch (e) {
          throw friendlyPageError('альбом', e)
        }
      }
      // Не альбомный плейлист (или сервис не отдал альбом) — пробуем как плейлист.
      try {
        const page = await playlistPage(link.id)
        return { kind: 'page', page }
      } catch (e) {
        throw friendlyPageError('плейлист по ссылке', e)
      }
    }

    case 'channel': {
      let id: string | null = link.id ?? null
      if (!id) {
        id = await youtube
          .channelIdOf(`https://www.youtube.com/${link.handle ?? ''}`)
          .catch(() => null)
      }
      if (!id) {
        throw new ProviderError(ErrorCodes.NOT_FOUND, 'Не удалось найти канал по ссылке')
      }
      try {
        const page = await artistPage({ id, name: link.name })
        return { kind: 'page', page }
      } catch (e) {
        throw friendlyPageError('страницу исполнителя', e)
      }
    }
  }
}
