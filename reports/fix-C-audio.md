# Фиксы зоны C — аудио-движок и прокси

**Задача:** task-8. **Файлы зоны:** `src/renderer/src/audio/*`, `src/main/audioProxy.ts`,
`src/main/fastStream.ts`, `src/shared/hls.ts`, `src/shared/lru.ts`.
**Статус:** все 14 пунктов задания закрыты либо закрыты частично (см. ниже); публичные
API `audio/engine.ts` (тип `Snapshot`, колбэки, методы), экспорты `shared/hls.ts` и
`shared/lru.ts`, `startAudioProxy/proxify/rememberStreamOwner/setStaleStreamHooks` сохранены.
`oxlint` по изменённым файлам — 0 предупреждений/0 ошибок. `npm test`/`typecheck` не
запускались по условиям параллельных правок (п. «Общие правила» задания).

## Что сделано

### A-01 (P1) Нормализация: замкнутая петля → feed-forward
**`engine.ts:140` (поле `normGain`), `232-265` (граф), `312-320` (подключение слотов),
`519-563` (`applyRouting`), `388-391` (`gainFor`), `959-964` (`resetNormGain`),
`1781-1904` (`applyNormalization`).**

- Введён отдельный `normGain` **до** `master`: `слоты → normGain (тап анализатора) →
  master(громкость) → EQ → trim → компрессор → makeup → мягкий клип → destination`.
- `normAnalyser` теперь тапает `normGain`, то есть сигнал **до** мастер-гейна; в
  `applyNormalization` коэффициент нормализации пишется в `normGain`, а `master`
  содержит только `perceptualVolume(volume)`. `gainFor()` больше не умножает на
  `dbToGain(normDb)`.
- `resetNormGain()` (новый трек/seek/repeat-one) плавно возвращает `normGain` к 1,
  чтобы сброс накопленного запаса не давал щелчка.
- EQ, лимитер и кроссфейд не меняли своих ветвей: слот-гейны по-прежнему до
  сумматора, EQ/лимитер — после `master`; gapless/crossfade работают на слот-гейнах
  до нормализации. Выравнивание уровня теперь сходится к TARGET_RMS_DB за один контур
  и не зависит от положения ползунка громкости.
- Юнит-теста на «пред-гейн не входит в измерение» нет: в node нет Web Audio
  (OfflineAudioContext), граф в тестах не создаётся. Математика шага нормализации
  по-прежнему покрыта `dsp.test.ts`.

### A-02 (P1) `retryActive`: залипание `retrying`, play на паузе/чужом треке
**`engine.ts:1175-1278`; чистая проверка — `switch.ts:96-114` (`retryShouldApply`),
тест — `switch.test.ts:102-129`.**

- Тело обёрнуто в `try/catch/finally`: `this.retrying = false` снимается в `finally`
  всегда (успех, ранний выход, ошибка).
- Фиксируется `token = switchToken`; перед `play()` и перед повторным `armLoadTimer`
  проверяется `retryShouldApply({destroyed, playing, token, currentToken,
  trackId, currentId})` — пауза, смена трека и смена очереди отменяют ретрай.
- В `catch` устаревший ретрай выходит молча (без тоста и без `next()`), управление
  остаётся новому `startActive`.
- После успешного ретрая добавлен `emitSnapshot` (позиция для SMTC/Discord, U-24).

### A-03 (P1) Небезопасная склейка fast/slow-ссылок
**`audioProxy.ts:167-239` (identity/проверки), `404-433` (`registerStreamFallback`),
545-640 (обработчик fallback).**

- В `registerStreamFallback` фиксируются признаки быстрой ссылки из её URL:
  `itag`/`clen` (экспортирован чистый `parseStreamIdentity`).
- Перед подменой на полный yt-dlp-URL сверяется `streamMismatchReason(fast, full)`:
  разный `itag` или разный `clen` → **склейки нет**, клиенту отдаётся `502` с
  заголовком `X-Undertow-Stream-Mismatch: 1` (движок получит ошибку элемента и
  сделает fresh-резолв — `fresh=true` идёт сразу в yt-dlp, мимо быстрого пути).
- Дополнительно после открытия полного upstream фактический полный размер из
  `Content-Range`/`Content-Length` (`responseTotalBytes`, `audioProxy.ts:222-239`)
  сверяется с `clen` быстрой части (`audioProxy.ts:627-640`) — на случай, если URL
  yt-dlp не содержал `clen`. Несовпадение → тоже `502` без склейки.
- Если хотя бы у одной стороны нет `itag`/`clen`, склейка разрешается — это не хуже
  прежнего поведения (там проверок не было вовсе).
- `fastStream.ts` не менялся: вся защита реализована со стороны прокси, как и
  требовалось; `FastAudio.itag` уже был доступен.
- Тесты: `audioProxy.test.ts` (новый) — `parseStreamIdentity`, `streamMismatchReason`.

### A-04 (P2) Промах fallback для диапазона >1 МиБ
**`audioProxy.ts:595-609`.**

- При таймауте/ошибке fallback для `start >= FAST_CHUNK` больше не отдаётся
  fast-ссылка (она за первым МиБ гарантированно 403): немедленный `502` с
  `X-Undertow-Fallback-Miss: 1`, движок делает fresh-резолв.
- Для `start < FAST_CHUNK` (запрос, лишь частично выходящий за первый МиБ)
  по-прежнему безопасно отдаём первые 1 МиБ `boundFastRange` — браузер дозапросит
  остаток отдельным диапазоном.

### A-09 (P3) probe не помечал мёртвые ссылки
**`audioProxy.ts:831-841`.**

- `markDead(url)` перенесён в ветку раннего выхода `!status || status >= 400`
  (для `isStaleStatus`), недостижимый вызов ниже удалён.

### A-10 (P3) `markDead` ломал `ownerOf` → превентивный re-resolve
**`audioProxy.ts:109-119`.**

- `markDead()` больше не удаляет запись из `ownerOf` (только `deadUrls`): теперь
  `reResolveStale()` находит трек по мёртвой ссылке, и быстрый путь
  `deadUrls.peek → reResolveStale → свежий URL` работает. Запись вытесняется LRU
  (или пере-резолвом), TTL `deadUrls` — 10 минут.

### A-11 (P3) LRU: недостижимая чистка протухшего в `set()`
**`src/shared/lru.ts:30-43, 97-113, 162-182`; тест `lru.test.ts:65-80`.**

- Введён `LRU_SWEEP_EVERY = 64`: каждые 64 вставки TTL-кэш вызывает `sweepStale()` и
  удаляет записи с истёкшим TTL (общий или персональный). Прежнее условие
  `map.size > this.max` после `trim()` было всегда ложным.
- `expireOlder`/`prune` теперь обходят весь Map: `get()` переносит запись в конец,
  но её время остаётся старым, поэтому прежний ранний `break` мог пропускать
  протухшие записи после свежих.
- Тесты: чистка в `set()` без чтения + `prune` после сдвига порядка чтением.

### A-12 (P3) `commitSwitch` не обновлял качество/источник и не сбрасывал попытки
**`engine.ts:1587-1640` (+ `sourceOf`, `1443-1457`).**

- После gapless/crossfade-перехода: `activeAttempts = 0`, `emitQuality(...)` из
  `loadedInfo[active]`, `handlers.onSource(sourceOf(info, track), fallback)`,
  `emitCopy(shown)` и `emitSnapshot` (позиция для SMTC/Discord).
- Логика «источник по потоку, иначе по провайдеру трека» вынесена в `sourceOf`,
  чтобы `startActive`/`reload`/`commitSwitch` не расходились.

### A-13 (P3) Обрезка очереди до MAX_QUEUE теряла играющий трек
**`engine.ts:849-864`; чистая функция `switch.ts:118-154`; тест `switch.test.ts:132-170`.**

- Вместо `slice(overflow)` — `trimQueueOverflow(length, index, MAX_QUEUE)`:
  с начала срезается только сыгранное (`drop = min(overflow, index)`), лишний хвост
  режется с конца; текущий трек и всё до него сохраняются.
- Тесты: обычное переполнение, index у начала (режем хвост), index в конце, мусорные
  входы.

### A-14 (P3) Лимитер/клиппинг и авто-трим EQ
**`dsp.ts:36, 47-79` (чистая математика), `engine.ts:258-265, 537-590` (граф).**

- `autoPreampDb(gains)` — авто-трим по умолчанию: если ручной `preamp` не задан (0),
  preamp = −(максимальное положительное усиление полос пресета), в диапазоне 0…−12 дБ.
- Компенсация авто-трима пишется в `limiterMakeup` (`LIMITER_MAKEUP_DB − preampDb`):
  пьедестал уровня не меняется, «Бас +6» больше не гонит НЧ за 0 dBFS.
- После makeup добавлен `WaveShaper` с tanh-кривой (`softClipCurve`) и
  `oversample = '4x'`: малый сигнал проходит почти линейно (наклон tanh'(0)=1), пики
  плавно поджимаются (выход на 1.0 ≈ 0.92), алиасы подавлены.
- Тесты: `dsp.test.ts:88-125` — мягкий клип (малый сигнал, симметрия, монотонность,
  потолок), таблица WaveShaper, `autoPreampDb` (пресет «Бас» → −6, мусор → 0).

### A-15 (P3) Ошибка resolve в `startActive` без retry и корректного состояния
**`engine.ts:1068-1089`.**

- При ошибке resolve: `setBuffering(false)`, `playing = false`, `stopLoop()`,
  `emitSnapshot(..., false)`, затем `onError(текст, retry)`, где retry сбрасывает
  попытки, включает `playing` и заново вызывает `startActive(true)`. Если трек за
  время resolve сменили — выходим молча.

### A-16 (P3) Бесконечный цикл error → next при repeat='all'
**`engine.ts:211-217` (поле), `1281-1319` (`noteTrackFailure`), вызовы `366-367`
(ошибка элемента), `1157-1166` (watchdog), `1321-1327` (ошибка retry).**

- Счётчик `consecutiveFailures`; после 3 подряд неудачных треков: `playing = false`,
  остановка цикла, `emitSnapshot(false)`, один общий тост «Источник недоступен…» с
  кнопкой повтора, автолистание прекращается.
- Счётчик сбрасывается, когда трек реально заиграл (событие `playing`) и при явных
  действиях пользователя (play/setQueue/playAt) — серия «неудач» не наказывает ручной
  повтор.

### A-20 (P3) После 403/re-resolve range не пересчитывался
**`audioProxy.ts:645-673`, helper `rangePastEnd` — `466-476`.**

- После подмены `upstream` на свежий URL: `range = boundOpenRange(rangeHeader,
  upstream)` от **нового** `clen`; если начало диапазона за концом файла — `502`
  (движок сделает fresh-резолв), а не 416/обрезка.

### U-24 (смежное, только аудио-часть) Позиция для SMTC/Discord
**`progress.ts` — API не менялся; `engine.ts:955, 995, 1116, 1277, 1631`.**

- `AudioEngine` теперь эмитит `onSnapshot` после `commitSwitch` (гаплесс/кроссфейд) и
  после успешного `retryActive`, а также при рестарте/смене трека и ошибках
  (`playing:false`). `App.tsx` уже вызывает `setProgress(...)` в `onSnapshot`
  (App.tsx:664-671), поэтому `getProgress()` получает свежую позицию всегда, включая
  автопереходы и ретраи. `src/renderer/src/audio/progress.ts` не изменялся.

## Тесты (добавлены в существующем стиле node:test)

| Файл | Что покрыто |
|---|---|
| `src/shared/lru.test.ts` | A-11: чистка протухшего в `set()` без чтения; `prune` после сдвига порядка `get()` |
| `src/renderer/src/audio/switch.test.ts` | A-02: `retryShouldApply` (пауза/токен/смена трека); A-13: `trimQueueOverflow` (4 сценария + вырожденные) |
| `src/renderer/src/audio/dsp.test.ts` | A-14: `softClipSample`/`softClipCurve`, `autoPreampDb` (включая пресет «Бас») |
| `src/main/audioProxy.test.ts` (новый) | A-03: `parseStreamIdentity`, `streamMismatchReason` |

## Не исправлено / ограничения (и почему)

1. **A-01, интеграционный тест «пред-гейн не входит в измерение»** — в node-тестах нет
   Web Audio (`OfflineAudioContext`), а проект не имеет jsdom/Web Audio в devDeps;
   проверка графа возможна только ручным прогоном приложения. Сама петля устранена
   архитектурно (анализатор и коэффициент — на `normGain` до `master`).
2. **A-03, склейка без метаданных** — если ни быстрая, ни полная ссылка не содержат
   `itag`/`clen` (нестандартный источник), сверять нечего: склейка разрешается. Это
   не хуже прежнего поведения; для YouTube/yt-dlp метаданные есть всегда.
3. **A-03, сторона `youtube.ts`** — этот файл не мой (зона B). Прокси-защита
   самодостаточна (парсит URL), но если в зоне B захотят передавать `itag`/`clen`
   явно, сигнатура `registerStreamFallback(fastUrl, fullUrl)` это не поддерживает —
   можно расширить третьим необязательным аргументом без поломки вызовов.
4. **A-14, «настоящий» look-ahead-лимитер** — `DynamicsCompressor` остаётся
   компрессором (Web Audio не даёт look-ahead). Сделано требуемое: авто-трим +
   мягкий клип tanh + компенсация makeup. Если понадобится жёстче — можно добавить
   каскад из двух компрессоров, но это уже меняет громкостную окраску.
5. **A-16, счётчик — сессионный, не персистентный** — после перезапуска приложения
   начинается заново; для защиты от бесконечного цикла внутри сессии этого достаточно.
6. **`src/shared/hls.ts`** — по списку правок изменений не требовалось (A-06/A-17
   относятся к `offline.ts`, зона A). Экспорты сохранены, файл не тронут.

## Для интеграции

- **Публичный API `audio/engine.ts` не изменён** (Snapshot/EngineHandlers/методы те же,
  новых полей нет). App.tsx (зона D) можно править независимо.
- **`audioProxy.ts`**: добавлены аддитивные экспорты `parseStreamIdentity` и
  `streamMismatchReason` (для тестов/диагностики). Прежние экспорты
  (`startAudioProxy`, `proxify`, `proxifyLocal`, `rememberStreamOwner`,
  `reResolveStale`, `registerStreamFallback`, `setStaleStreamHooks`,
  `probeStream`, `setLocalRoot`) сохранены.
- **Новые заголовки ответов прокси** (диагностика, движок их не читает):
  `X-Undertow-Stream-Mismatch: 1` — fast/slow не склеены; `X-Undertow-Fallback-Miss: 1`
  — не дождались полного URL для диапазона >1 МиБ. Реакция движка — обычная ошибка
  элемента → `retryActive(fresh=true)` → свежий resolve.
- **Зона D (SMTC/Discord):** читать позицию через `getProgress()`/`positionRef` можно
  без изменений — движок теперь эмитит снапшот после автопереходов и ретраев.
- **Зона B (`youtube.ts`):** при желании можно передавать `itag/clen` fast-ссылки
  третьим аргументом `registerStreamFallback`; сейчас не требуется.
- **Зона A:** конфликтов по файлам нет; `log.ts` используется как есть.
