/** Общие типы для main-процесса и UI. Единственный источник правды. */

export type {
  Track,
  BrowsePage,
  ChartScope,
  TopChart,
  Section,
  ResolvedStream,
  UpdateStatus,
  UpdateState,
  ProviderState,
  DpiStatus,
  LibrarySnapshot,
  LikeResult,
  SavedAlbum,
  OfflineEntry,
  OfflineSnapshot,
  OfflineProgress,
  DownloadStatus,
  DownloadItem,
  DownloadsSnapshot,
  FallbackCandidate,
  TrackVersion,
  AlbumRef,
  ArtistRef,
  PlaylistRef,
  SearchAll,
  LyricLine,
  Lyrics,
  PlaylistSummary,
  Playlist,
  ReleaseItem,
  ImportResult,
  YoutubeImportResult,
  PlayerCommand,
  PlayerReport,
  FlowTier,
  FlowOptions,
  FlowRoute,
  FlowAnchor,
  FlowStats,
  LastFlowInfo,
  FlowInfo,
  UndertowApi
} from '../../shared/types'

/*
 * S24: единый слой «ошибка источника → понятный русский текст».
 *
 * Технические подробности (stderr yt-dlp, статусы HTTP, JSON-тела) остаются в
 * `log()`, а пользователь видит одно из коротких объяснений ниже. Раньше
 * строки yt-dlp/API уходили в тост как есть («yt-dlp: ERROR: ...»), и по ним
 * нельзя было понять, что делать.
 */
import { ErrorCodes, ProviderError } from '../errors'

export { ErrorCodes, ProviderError, errorCodeOf, isProviderError, isYandexAuthError } from '../errors'
export type { ErrorCode } from '../errors'

/** Причина, по которой «просто не получилось» — без технического мусора. */
export function userMessage(error: unknown): string {
  if (error instanceof ProviderError) {
    switch (error.code) {
      case ErrorCodes.YANDEX_NO_TOKEN:
        return 'Яндекс не подключён: добавьте токен в настройках или играйте с YouTube'
      case ErrorCodes.YANDEX_NO_PLUS:
      case ErrorCodes.YANDEX_PREVIEW:
        return 'Плюс не активен — Яндекс отдаёт только превью. Играю с YouTube'
      case ErrorCodes.AUTH:
        return 'Яндекс не принял токен. Проверьте его в настройках'
      case ErrorCodes.FORBIDDEN:
        return 'Сервис отказал в доступе к треку или аккаунту'
      case ErrorCodes.RATE_LIMIT:
        return 'Сервис временно ограничил запросы. Подождите минуту и повторите'
      case ErrorCodes.NETWORK:
        return 'Нет связи с сервисом. Проверьте интернет и попробуйте ещё раз'
      case ErrorCodes.HTML:
        return 'Сервис вернул страницу вместо данных. Обычно помогает повторить позже'
      case ErrorCodes.NOT_FOUND:
        return 'Не удалось найти этот трек у источника'
      case ErrorCodes.YTDLP:
        return 'Не удалось получить звук. Попробуйте другой вариант или повторите позже'
      case ErrorCodes.PARSER:
        return 'Каталог источника временно недоступен. Попробуйте обновить чуть позже'
      case ErrorCodes.ABORTED:
        return 'Загрузка отменена'
      default:
        return error.message || 'Не удалось выполнить запрос'
    }
  }

  const text = error instanceof Error ? error.message : String(error ?? '')
  if (/abort|cancel|отмен/i.test(text)) return 'Загрузка отменена'
  if (/timeout|timed out|не ответил|ETIMEDOUT/i.test(text)) {
    return 'Сервис не ответил. Проверьте интернет и попробуйте ещё раз'
  }
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|network|сеть/i.test(text)) {
    return 'Нет связи с сервисом. Проверьте интернет'
  }
  if (/sign in to confirm|not a bot|робот/i.test(text)) {
    return 'YouTube требует подтвердить, что вы не робот. Попробуйте позже или смените сеть'
  }
  if (/\b429\b|too many requests/i.test(text)) {
    return 'Сервис временно ограничил запросы. Подождите минуту и повторите'
  }
  if (/\b401\b|токен/i.test(text)) return 'Сервис не принял токен. Проверьте его в настройках'
  if (/\b403\b|forbidden/i.test(text)) return 'Сервис отказал в доступе'
  if (/\b404\b|not found|не найден|не нашёл/i.test(text)) return 'Не удалось найти этот трек у источника'
  if (/yt-dlp/i.test(text)) return 'Не удалось получить звук. Попробуйте другой вариант или повторите позже'
  if (/превью|плюс|plus/i.test(text)) return 'Плюс не активен — Яндекс отдаёт только превью'
  return 'Не удалось выполнить запрос. Попробуйте ещё раз'
}
