# Фиксы зоны B: провайдеры, «Течение», yt-dlp

Область: `src/main/providers/**`, `flow.ts`, `recommend.ts`, `releases.ts`, `browse.ts`, `genres.ts`,
`recPrefs.ts`, `ytdlp.ts`, `fallback.ts`, `yandexMatch.ts`, `youtubeImport.ts`. Отчёт по задаче `task-7`.

## Сводка

- **Сеть/устойчивость:** у Яндекса появился единый HTTP-слой с таймаутом, дедлайном, retry
  (429/408/5xx/сеть), backoff + jitter, Retry-After, проверкой Content-Type и нормальными текстами
  ошибок; ошибки получили коды (`ProviderError`). У SoundCloud — retry с backoff, классификация
  HTML-заглушек, TTL HLS из ссылки, без записи пустого client_id.
- **Контекст «Течения»:** учитываются `startArtists` (artist-якоря + artist-семена), `startTracks`
  вне библиотеки (manual-якоря) и `sourceTitle` (заголовок «Течение: …»). Дедуп треков теперь
  учитывает исполнителя (S9).
- **Стабильность и отмена:** резолв звука получил общий дедлайн 7.5 с и необязательный
  `AbortSignal`, который доходит до yt-dlp; слот `MAX_RESOLVES` освобождается на любом пути,
  отмена снимает задачу из очереди. В yt-dlp — реестр процессов, `killAllYtdlp()`, общий семафор
  на 3 процесса с приоритетами, только встроенный бинарник (F08).
- **Кэши/диск:** не кэшируются пустые/частичные `releases`/`recommend` (короткий TTL), `invalidate()`
  удаляет `.bak`, «Течение» пишет session/taste с дебаунсом + `flushFlowStores()`, появились
  TTL-кэши `explore`/`musicSearchAll` и кэш разрешения `(artist,title) → albumId`.
- **Приватность и кодировка:** из логов убран сырой `/account/status`, восстановлен UTF-8 в
  `yandexMatch.ts` (минусовки снова отсекаются), добавлены тесты на чистые части.

## Таблица: ID → файл:строка → что сделано

| ID | Файл:строка | Что сделано |
|----|-------------|-------------|
| S1 | `providers/youtube.ts:216-240` (`looksLikeMusicItem`/`collectItems`) | Элементы каталога определяются по форме (`item_type`, `video_id`, `flex_columns`, `name/title`), а не по `constructor.name`. |
| S1 | `providers/youtube.ts:283-352` (`musicSearchAll`), `:403-427` (`explore`), `:1017-1042` (`relatedTracks`), `:1465-1470` (albumYear), `:1345-1355`, `:1430-1440` | Ошибки по разделам не глотаются молча: считаются и логируются `logParser(...)` с счётчиками; если ни один раздел не ответил — `ProviderError(PARSER)`; пустые/нераспознанные ответы логируются, пустой результат остаётся. |
| S2 | `flow.ts:1359-1420` (`flowTitle`, `startContext`), `:1429-1613` (`start`), `pickAnchors` (`:770-790`) | `sourceTitle` → «Течение: <title>» (обрезка до 40 симв. + «…»); `startArtists` ищутся в библиотеке → треки становятся manual-якорями, их `artistId` — в `s.artists`; отсутствующих пробуем найти через `youtube.musicSearchArtist` (≤3 параллельно), иначе имя в `includeSeeds`; `startTracks` вне библиотеки принимаются как manual-якоря при `playable`; если после якорей нет пулов — один `expand()` по артистам-семенам. Тест: `src/main/flow.test.ts`. |
| S3 | `providers/yandex.ts:30-222` | Общий `request()`: таймаут на попытку, общий дедлайн, retry только 429/408/5xx/сеть, backoff 300→1200 мс + jitter, Retry-After (секунды/дата), проверка JSON/HTML Content-Type, тексты со статусом и путём. `isRetryableStatus` экспортирован; тест `providers/yandex.test.ts`. |
| S4 | `providers/index.ts:137-158` (`raceAbort`), `:1082-1120` (`resolveStream`), `providers/youtube.ts:551-588` (`withResolveSlot`), `:768-830` (`resolveStream`), `providers/yandex.ts:691`, `fallback.ts:431-471`, `soundcloud.ts:379` | Необязательный `signal` проброшен по цепочке до yt-dlp/ffmpeg; общий дедлайн резолва 7.5 с (AbortController + очистка таймера); отмена снимает задачу из очереди `MAX_RESOLVES` и разблокирует ожидающих; слот освобождается в `finally` на любом пути; для неотменяемых внутренних промисов (`fastAudio`, offline, soundcloud) — `raceAbort`/`abortable`. |
| S5 | `providers/index.ts:107-135` (`noteYandexAuthFailure`), `:244-272` (`ensureYandexChecked`/`yandexReady`), вызовы в resolve/home/artistPage/albumPage/radio/import/enrich | 401/403 из любого запроса гасят `yandexValid`/`yandexPlus`, ставят `yandexError`, состояние видно через существующий `getState()`. При невалидном токене перепроверка не чаще TTL (5 мин), при валидном — 30 мин (single-flight). |
| S6 | `providers/soundcloud.ts` (полностью: `curlOnce`/`requestText`/`parseJson`/`fetchClientId`/`resolveInner`) | Retry с backoff для 429/5xx/сетевых; HTML/пустое тело → `ProviderError(HTML)`; пустой client_id не пишется (файл удаляется); TTL HLS из `expire=` в ссылке иначе константа `HLS_TTL_MS` с комментарием; `resolve`/`search` принимают `signal`. |
| S7 | `providers/index.ts:58-104` (`yandexTokenCache`), `providers/yandex.ts:262-265` | Токен читается с диска только в `refreshYandexInner`/`save`/`clear`; горячие пути используют кэш в памяти. Сырой `console.log` `/account/status` убран — в лог только `hasPlus`/uid через `log()`. |
| S8 | `recommend.ts:24-25,295-313,315-340` (`partial`), `releases.ts:46-68,218-284` | `partial`-сборка кэшируется на 5 минут вместо 6 часов; пустой результат не кэшируется вовсе; `localHome` с неответившими страницами артистов — короткий TTL. |
| S9 | `flow.ts:639-651` (`keyOf`/`trackKey`), использование в `poolsFrom`/`draw`/`feedback` | Ключ дедупа = нормализованное название + первый артист. Тест «одинаковое название у двух артистов» в `flow.test.ts`. |
| S10 | `flow.ts:406-496` (`saveSession`/`saveTaste`/`saveFlowStore` debounce + `flushFlowStores`), `:484` | Ленивые сохранения session (1.2 с), taste (2 с), мелких файлов (1.5 с на файл) с гарантированным flush по таймеру; экспортирован `flushFlowStores()` для `before-quit` (зоне A). |
| S11 | `radio.ts` | Не трогал — файл не в моей зоне. `providers/index.ts` вызывает `radio.*` без изменений контракта. |
| S12 | `providers/yandex.ts:793-812,989-1005` | Добавлен 60-секундный LRU-кэш `artistTracks`/`similarArtists`, чтобы старт радио и страница артиста не дублировали одинаковые запросы. Остаток дублирования (`radio.start` сам вызывает `similarArtists`) — в `radio.ts`, не мой файл. |
| S13 | `youtubeImport.ts:36-54` (`cancelYoutubeImport`), `:93-136` (один поиск, остальные — только при неудаче), `:180-260` (параллелизм ≤3, отрицательный кэш, прогресс `log`, отмена) | Ограничен общий параллелизм (по умолчанию 3 + общий семафор yt-dlp), первый поиск на трек, отрицательный кэш сохранён, прогресс каждые 25 треков, отмена по флагу. |
| S14 | `browse.ts:178-205` (`albumResolveCache`), `:282-356` | Кэш `(artist,title,trackTitle) → albumId` с TTL 1 ч; поиск по названию и по треку идут параллельно; останавливаемся на первом уверенном `albumFits`, успешный id кэшируется. |
| S15 | `providers/soundcloud.ts:28-31,246-276` | Захардкоженный fallback client_id оставлен, но логируется источник/возраст; fallback не пишется в файл; пустой id удаляет файл. |
| S16 | `providers/yandex.ts:262-265` | Сырой JSON `/account/status` больше не логируется; только `hasPlus`/uid. |
| S17 | `providers/yandex.ts:510-536` (`resetLossless`, `tryLossless`), `providers/index.ts:205-214` | `encraw` больше не инкрементит `losslessMisses` (это «FLAC есть, нужен decrypt-прокси»); `resetLossless()` вызывается при set/clear токена. |
| S18 | `yandexMatch.ts` (полностью), `yandexMatch.test.ts` | Восстановлен UTF-8 русский текст; `BAD_VERSION` снова содержит «минус» и экспортирован; тест «Кино — минус» и «mojibake не считается минусом». Других файлов с mojibake в моей зоне не найдено (проверка поиском по `Рј…`/`вЂ…`). |
| S19 | `flow.ts:59-84` (`trackShareFor`), `:1542`, `restoreSession` | `trackShare` = 0.6–0.8 в зависимости от новизны вместо жёсткой 1; `applyNovelty` пересчитывает; при восстановлении сессии — тоже по новизне. |
| S20 | `genres.ts` (удалены `ensure/list/known/matches/nameOf-экспорт`, лишние импорты и docstring), `recPrefs.ts` (удалены `flowGenre/setFlowGenre` и поле), `flow.ts:1354` (docstring) | Удалён мёртвый код; старые файлы настроек с `flowGenre` читаются (поле игнорируется). |
| S21 | `recommend.ts:76-88` | `invalidate()` удаляет и `home-rec.json`, и `home-rec.json.bak`. |
| S22 | `providers/youtube.ts:259-276,394-427` | TTL-кэш `explore` 10 минут (force сбрасывает) и `musicSearchAll` 5 минут по нормализованному запросу. |
| S23 | `providers/index.ts:585-700` (`ym-enrich.json`, маркер «проверено, года нет») | Маркер с timestamp (TTL 30 дней, лимит 5000 записей); треки без года не перезапрашиваются; при отсутствии ответа по id тоже помечаются. |
| S24 | `errors.ts:9-80`, `providers/types.ts:60-140` (`userMessage`), `ytdlp.ts:181-204`, `providers/index.ts:123-135` (`friendly`), использование в resolve/search/import/like | Единый хелпер `userMessage(e)` и класс `ProviderError` с кодами; технические детали — только в `log()`; ошибки резолва/поиска/импорта/лайка/страниц отдаются пользователю понятной фразой с сохранением кода. |
| A-07 | `ytdlp.ts:52-97` (`liveChildren`, `killAllYtdlp`), `:215-268`, `:606-717` | Реестр `ChildProcess` (Set), регистрация/снятие на всех путях; `killAllYtdlp()` синхронно убивает всё дерево (taskkill /T на Windows); `run()`/`ytResolve`/`ytDownload` принимают `signal`/`timeoutMs` и снимают процессы по отмене/таймауту. |
| A-08 | `ytdlp.ts:98-147` (семафор), `:313-340` (`run`), `ytWarmup`, `ytDownload` | Общий семафор на 3 одновременных процесса; очередь по приоритету (пользовательский резолв важнее прогрева), прогрев/`--version` — low priority; `signal` снимает из очереди. |
| A-19 | `fallback.ts:89-110` (`rememberMapping`), использование в fast/полной ветке и `pin()` | Обрезка `STORE_LIMIT=5000` вынесена в общую точку записи — быстрый путь больше не растёт бесконечно. |
| F08 | `ytdlp.ts:270-309` (`resolveRunner`) | Убран PATH-фолбэк на системный yt-dlp и Python-модуль; только встроенный бинарник, иначе `ProviderError(YTDLP)` с понятным текстом. |

## Не исправлено и почему

| Пункт | Причина |
|-------|---------|
| S10 «хранить id вместо полных Track в пулах» | Восстановление сессии (`resume`) рассчитывает на полные треки в пулах; замена на id потребовала бы асинхронной «регидратации» с сетью при старте. Дебаунс+flush закрывают основную проблему нагрузки; изменение формата отложено, чтобы не ломать восстановление. |
| S11 `radio.similar` затирает сессию, `radio.ts` не трогал | Файл вне моей зоны (и прямо запрещён к правке). Отмечено для зоны A/владельца radio. |
| S12 остаток дубля `similarArtists` в `radio.ts` | Дубль целиком внутри `radio.ts`; в моих файлах он частично нейтрализован кэшем `yandex.ts`. |
| S4 проводка `AbortSignal` из `ipc.ts`/рендерера | `ipc.ts` — зона A; публичный `resolveStream(..., signal?)` уже готов, но IPC пока не передаёт сигнал. |
| S5 изменения UI | UI (зона D) не менял; состояние уже отдаётся существующим `getState()` (`valid`, `hasPlus`, `active`, `error`). |
| S6 Retry-After у SoundCloud | Транспорт `curl.exe -w` не отдаёт заголовки ответа, поэтому уважается только backoff; для Яндекса Retry-After поддержан. |
| S7 кэширующий `getYandexToken()` в `store.ts` | `store.ts` — зона A. В провайдерах добавлен собственный кэш расшифрованного токена, горячие пути диск не читают. |
| S2 сетевой поиск артиста контекста | Требование допускало «без сети»; сделано best-effort: сначала локальные данные, затем один `musicSearchArtist`, иначе `includeSeeds`. |

## Изменения контрактов (только аддитивные обязательные пометки)

1. `src/main/ytdlp.ts`:
   - новый обязательный экспорт **`killAllYtdlp(): void`** (зона A вызывает на `before-quit`);
   - `ytSearch`, `ytFormats`, `ytResolve`, `ytSearchResolve`, `ytDownload` — добавлен необязательный
     параметр `priority`/`signal` в конец; старые вызовы совместимы;
   - поведение: системный/Python yt-dlp больше не ищется (F08) — если встроенного нет, ошибка
     `ProviderError(YTDLP)`.
2. `providers/index.ts`: `resolveStream(trackId, fresh?, meta?, priority?, signal?)` —
   добавлен необязательный 5-й параметр; `getState()`/остальные сигнатуры не менялись.
3. `flow.ts`: добавлены экспорты `flushFlowStores()`, `flowTitle()`, `trackKey()`, `startContext()`;
   `start()` теперь возвращает заголовок с контекстом. `FlowOptions` не менялся (поля уже были в
   `shared/types.ts`).
4. `providers/types.ts` стал value-модулем: реэкспорт `ErrorCodes`/`ProviderError`/`errorCodeOf`/
   `isProviderError` и `userMessage()` (аддитивно).
5. `errors.ts` (файл вне перечня зоны B, но общий для S3/S24): добавлены коды
   `AUTH/FORBIDDEN/RATE_LIMIT/NETWORK/HTML/NOT_FOUND/YTDLP/PARSER/ABORTED`,
   поле `ProviderError.status` и `isYandexAuthError()`.
6. `providers/yandex.ts`: `resetLossless()` экспортирован; `search/fileInfo/downloadInfoList/
   resolveStream` принимают необязательный `signal`.
7. `providers/soundcloud.ts`: `search(..., signal?)`, `resolve(..., signal?)` — необязательные.
8. `providers/youtube.ts`: `explore(force?)`, `search(..., signal?)`, `resolveStream(...,
   signal?)` — необязательные параметры.
9. `fallback.ts`: `toYoutube(track, redo?, signal?)`.
10. `yandexMatch.ts`: экспорт `BAD_VERSION` (для теста), `toYandex(..., signal?)`.
11. `youtubeImport.ts`: экспорт `cancelYoutubeImport(): void`; `YoutubeImportResult.cancelled?`.
12. `releases.ts`: `list()` дополнительно возвращает `partial?: boolean` (без ломки вызывающих).

## Тесты

Добавлены (запускает lead через `npm test`):
- `src/main/providers/types.test.ts` — `userMessage` по кодам/сырым ошибкам, отсутствие утечки stderr.
- `src/main/providers/yandex.test.ts` — `isRetryableStatus` (429/5xx vs 401/403/404).
- `src/main/flow.test.ts` — `flowTitle`, контекст запуска (`startArtists`/`startTracks` вне
  библиотеки/`sourceTitle`), `trackKey` для одноимённых треков разных артистов.
- `src/main/yandexMatch.test.ts` — `BAD_VERSION` отсекает «Кино — минус», не считает mojibake
  минусом и не трогает обычные названия.

## Проверки

- Typecheck/test/сборка **не запускались** (параллельные правки зон, по инструкции).
- `oxlint` по своим файлам: 0 errors; остались только pre-existing предупреждения
  (`new Array(...)` в `providers/youtube.ts`, внесённое не мной) — новых предупреждений нет.
- Ручной проход по импортам/сигнатурам сделан; тесты используют стиль `radio.test.ts` и stub
  electron из `scripts/run-tests.ts`.
