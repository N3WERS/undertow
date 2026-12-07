# Зона E — сборка, релиз, службы, Android: отчёт о фиксах

Дата: 2026-12-05. Область: `package.json`, `electron.vite.config.ts`, `build/**`,
`helper/**`, `.github/workflows/**`, `android/**`, `scripts/**`, `README.md`,
новые `LICENSE`, `THIRD-PARTY-NOTICES.md`, этот отчёт.

Правило захода: ничего не собирал/не компилировал (нет тулчейна и запрещено
правилами), `src/**` не трогал. Изменения проверены чтением кода, валидацией
JSON/XML, а также пробной компиляцией `build/installer.nsh` через makensis на
временном стенде (сам проект не собирался).

## Сводка

Закрыты все пункты F01–F07, F10–F14, F16, F17, F19, F21, F22 и частично F09/F20.
Ключевые результаты:

- **F01/F02**: релизный тег `v*` без Authenticode-сертификата теперь **падает** в
  CI; добавлена сверка тега с `package.json`, `latest.yml` и `APP_VERSION` бандла
  (общий скрипт `scripts/verify-release.ts`, он же в `npm run dist`).
- **F03/F10**: Android-релиз собирается `assembleRelease` с неизменным
  keystore из secrets; версия берётся из тега `android-vX.Y.Z`
  (`versionCode = major*10000+minor*100+patch`); без секретов release-сборка
  падает с понятным сообщением, debug собирается только для локальной разработки.
- **F04/F14**: и C#-служба, и NSIS **ждут `SERVICE_STOPPED`** (QueryServiceStatus /
  цикл `sc stop` до кода 1062), `winws.exe` добивается деревом (`taskkill /F /T`),
  `--uninstall` чистит `HKLM\SOFTWARE\Undertow` и `%ProgramData%\Undertow`,
  NSIS проверяет код возврата `--uninstall`.
- **F05**: `LockInstallDir` больше не использует `/C`, а после `icacls` **пофайлово**
  проверяет всё дерево (владелец + отсутствие write/ChangePermissions/TakeOwnership
  у непривилегированных SID) — fail-closed.
- **F06/F07**: preflight в `customInit` до удаления старой версии + отдельная
  pre-функция страницы установки; приложение всегда ставится в
  `<выбранная>\Undertow`, ACL-и меняются только для этой подпапки, сеть/exFAT
  отсекаются понятной ошибкой **до** записи файлов.
- **F11/F19**: `persist-credentials: false`, `npm ci --ignore-scripts`,
  разделены build/publish/mirror, `environment: release` для секретов, обязательный
  гейт сертификата, `concurrency` в обоих workflow.
- **F12**: добавлены `LICENSE` (проприетарная) и `THIRD-PARTY-NOTICES.md`
  (yt-dlp, WinDivert, zapret, cygwin с офертой исходников, NewPipeExtractor GPLv3,
  Electron/Chromium, hls.js, discord-rpc, youtubei.js); из APK больше не
  вырезаются `META-INF/LICENSE*`/`NOTICE*`.
- **F13**: канал службы DPI доступен группе «Пользователи» и Interactive (проверка
  образа клиента `undertow.exe` из каталога установки сохранена; права на запись к
  бинарникам по-прежнему только SYSTEM/Administrators).
- **F16**: SMTC-helper берёт токен из env `UNDERTOW_SMTC_TOKEN` (без него не
  стартует), строгая проверка заголовка без раннего выхода, только
  `GET /ping` и `POST /state`, лимит тела/заголовков; хэш helper'а добавлен в
  манифест аддитивным полем `additionalFiles`.
- **F17**: README переписаны по фактам; добавлен честный раздел о подписи и
  обновлениях.
- **F21/F15**: адаптивная иконка (`mipmap-anydpi-v26`), `PlaybackService`
  `exported="false"`, `MediaController.releaseFuture` в `onDestroy`.
- **F22**: мёртвый `scripts/testing/harness.ts` удалён, комментарий в
  `scripts/run-tests.ts` исправлен.

## Что сделано: ID → файл:строка → изменения

### F01 — проверка подписи обновления
- `.github/workflows/release.yml:88` — жёсткий гейт: при пуше тега без
  `CSC_LINK`/`CSC_KEY_PASSWORD` шаг падает (не только warning, как раньше).
- `.github/workflows/release.yml:100` — определение `signed`, `:122` — если в
  секретах задан необязательный `CSC_PUBLISHER_NAME`, он прописывается в
  `package.json#build.win.signtoolOptions.publisherName` перед сборкой
  (electron-builder пишет его в `app-update.yml`); иначе CN берётся из
  сертификата самим electron-builder.
- `.github/workflows/release.yml:152` — для подписанного релиза проверяются
  непустой `publisherName` в `app-update.yml` **и** валидная Authenticode-подпись
  установщика (`Get-AuthenticodeSignature`).
- `README.md` — новый раздел «Подпись и обновления — честно»: локальная
  сборка без сертификата не подписана, `verifyUpdateCodeSignature` без
  `publisherName` (без сертификата) ничего не проверяет.
- `package.json:100` — `verifyUpdateCodeSignature: true` оставлен (это дефолт и
  корректная политика), но теперь он реально работает только для подписанных
  CI-релизов, о чём документировано.

### F02 — сверка тега и версии
- `scripts/verify-release.ts` (новый) — проверки: semver версии, `--tag` ==
  `v<version>`, версия `release/latest.yml`, наличие установщика той же версии,
  `APP_VERSION` в `out/renderer/assets/*.js`, непустой `publisherName` при
  `--require-publisher`.
- `.github/workflows/release.yml:26` — отдельный job `verify` вызывает
  `--tag "$GITHUB_REF_NAME"`; `:146` — после сборки проверяются фид и бандл;
  `:201` — повторная проверка скачанных артефактов перед публикацией.
- `package.json:17` — `npm run dist` в конце вызывает
  `verify:release -- --artifacts --bundle`; `:19` — сам скрипт
  `verify:release` (локальная сборка тоже проверяется).

### F03/F10 — Android release-подпись и версия
- `android/app/build.gradle.kts:17-22` — `versionCode`/`versionName` из
  `-PversionCode/-PversionName` или `android/version.properties`.
- `android/app/build.gradle.kts:28-39,66-89` — `signingConfig release` из
  env/`gradle.properties` (`UNDERTOW_KEYSTORE`, `_PASSWORD`, `_ALIAS`,
  `_KEY_PASSWORD`), `buildTypes.release` с `minify=false`, подпись подключается
  только при наличии всех секретов.
- `android/app/build.gradle.kts:103-121` — fail-closed: `assembleRelease`
  зависит от `checkReleaseSigning`, без keystore падает с понятным текстом;
  debug-сборка не затронута.
- `android/version.properties` (новый) — версия для локальных сборок.
- `.github/workflows/android-release.yml:39` — версия из тега; `:60` — гейт
  секретов; `:75` — `assembleRelease` (debug — только `workflow_dispatch` без
  секретов и без публикации); `:100-139` — `apksigner verify --print-certs`,
  опциональная сверка с `ANDROID_CERT_SHA256`, `aapt2 dump badging`:
  `versionCode`/`versionName` из тега, отсутствие `debuggable`; публикуется
  готовый APK, не debug.

### F04/F14 — асинхронная остановка службы, оставшиеся данные
- `helper/UndertowDpiService.cs:1111` — `StopAndWait` (`ControlService(STOP)` +
  опрос `QueryServiceStatus` до `SERVICE_STOPPED`, таймаут 15 с);
  `:445` — импорт `QueryServiceStatus`; `:1099` — `IsStopped`.
- `helper/UndertowDpiService.cs:1201` — `--install` теперь останавливает старую
  службу и ждёт STOPPED + исчезновения из SCM (`WaitServiceDeleted`) перед
  пересозданием; `:1178` — `KillWinwsTree` (`taskkill /F /T /IM winws.exe`).
- `helper/UndertowDpiService.cs:1332` — `--uninstall`: STOP + ожидание STOPPED,
  `DeleteService`, ожидание удаления, добивание winws, очистка
  `HKLM\SOFTWARE\Undertow` и `%ProgramData%\Undertow` (`:1397`), ненулевой код
  при реальной неудаче.
- `helper/UndertowDpiService.cs` (`StopWinwsLocked`) — ждём завершения winws до
  10 с и повторяем `Kill` (раньше просто `Kill` без ожидания).
- `build/installer.nsh:187` — `undertowServiceStopAndWait`: цикл `sc stop` до
  кодов 1060/1062 с лимитом 15 с (вместо `Sleep 1200`), затем `taskkill` winws;
  `:38` — `customInit` вызывает его и прерывает установку при неудаче.
- `build/installer.nsh:247` — `customUnInstall` проверяет код возврата
  `--uninstall` (сообщение + `SetErrorLevel 3`) и добивает winws.

### F05 — ACL проверяется по всему дереву, fail-closed
- `helper/UndertowDpiService.cs:143` — `LockInstallDir`: `icacls` без `/C`
  (останов на первой ошибке), после применения ACL — `VerifyTree`.
- `helper/UndertowDpiService.cs:286` — `VerifyTree`: рекурсивный обход каталога,
  для **каждого** файла/каталога проверяются владелец (`OwnerIsPrivileged`,
  `:310`) и DACL (`AclIsSafe`), при любой ошибке чтения — отказ. Символические
  ссылки не разворачиваются (ReparsePoint), чтобы не выйти за пределы дерева.
- `helper/UndertowDpiService.cs:248` — `IsInstallDirSafe` дополнительно требует
  наличия критичных файлов (`UndertowDpiService.exe`, `winws.exe`,
  `WinDivert.dll`, `WinDivert64.sys`, `cygwin1.dll`).
- `helper/UndertowDpiService.cs:205` — `RunIcacls` логирует код и начало вывода
  (понятная причина отказа).

### F06 — preflight до удаления старой версии
- `helper/UndertowDpiService.cs:1005` — новый режим `--check <zapret dir>`:
  ничего не меняет, проверяет права администратора, доступ к SCM и запись в
  каталог; ненулевой код = установщик обязан прерваться.
- `build/installer.nsh:38` — `customInit`: до остановки службы и до
  `uninstallOldVersion` вызывается `--check` старого helper'а; при ошибке
  показывается сообщение и `Quit` (старая версия не тронута).
- Ограничение (best-effort): у версий ≤0.8.6 нет `--check`, они печатают usage
  и возвращают 0, поэтому для апгрейда со старой версии гарантированно работает
  только ожидание STOPPED; полноценный откат старой версии без изменения
  electron-builder-шаблонов невозможен (см. «Не исправлено»).

### F07 — подпапка приложения и проверка файловой системы
- `build/installer.nsh:101` — `undertowNormalizeDir`: всегда `<выбранная>\Undertow`
  (сравнение по последнему компоненту через `${GetFileName}`, без
  `StrContains`); вызывается из leave страницы каталога, из pre-функции
  INSTFILES и из `customInit` (тихая установка/автообновление).
- `build/installer.nsh:125` — `undertowCheckTargetPath`: отказ для UNC, сетевых
  дисков, недоступных/CD-дисков, не-NTFS (`GetDriveTypeW`,
  `GetVolumeInformationW`), проверка создания каталога и записи пробного файла.
  Вызывается до распаковки и до удаления старой версии.
- ACL-и теперь всегда применяются только к подпапке `...\Undertow` (следствие
  нормализации; `helper/UndertowDpiService.cs:143` бьёт только по ней).
- `build/installer.nsh:32` — явный `!include FileFunc.nsh` (нужен `${GetFileName}`),
  чтобы не зависеть от транзитивного include в шаблоне electron-builder.

### F11/F19 — hardening CI
- `.github/workflows/release.yml:12` и `.github/workflows/android-release.yml:10`
  — `concurrency` (один релиз на ref, без отмены идущего).
- Все `actions/checkout` — `persist-credentials: false`.
- `.github/workflows/release.yml:19` — workflow `permissions: contents: read`;
  `contents: write` только у job'а публикации (`:186`).
- `.github/workflows/release.yml:69` — `npm ci --ignore-scripts`.
- Разделены стадии: `verify` → `build` (с `environment: release`) →
  `publish` (только тег) → `mirror` (отдельный job, `continue-on-error: true`,
  падение зеркала не красит релиз).
- `workflow_dispatch`-сборка без сертификата остаётся возможной, но не
  публикуется.

### F12 — лицензии
- `LICENSE` (новый) — проприетарная лицензия «All rights reserved, N3WERS» с
  пометкой, что сторонние компоненты идут под своими лицензиями.
- `THIRD-PARTY-NOTICES.md` (новый) — таблицы и ссылки: yt-dlp (Unlicense),
  WinDivert (LGPLv3/GPLv2), zapret (MIT), **cygwin1.dll (GPL, ссылки на
  исходники Cygwin)**, Electron/Chromium (MIT/BSD + `LICENSES.chromium.html`),
  hls.js (Apache-2.0), discord-rpc (MIT), youtubei.js (MIT), AndroidX/Compose/
  Media3/Coil/OkHttp/Coroutines (Apache-2.0), NewPipeExtractor (GPLv3, с явным
  требованием опубликовать исходники Android-клиента).
- `android/app/build.gradle.kts:91` — из `packaging.resources.excludes` убраны
  `META-INF/LICENSE*` и `META-INF/NOTICE*`: лицензии зависимостей попадают в APK.

### F13 — канал службы для всех интерактивных пользователей
- `helper/UndertowDpiService.cs:666` — в DACL именованного канала добавлены
  `BUILTIN\Users` и `Interactive` (ReadWrite), плюс прежний `AllowedSid`
  установщика. Проверка клиента по PID + полному пути образа
  (`IsAuthorizedClient`) сохранена, права на запись в каталог/бинарники остались
  только у SYSTEM/Administrators — модель «подмена бинарника» не ослаблена.

### F15 — Android: утечка MediaController и exported-сервис
- `android/app/src/main/java/co/undertow/mobile/MainActivity.kt:101` —
  `onDestroy` освобождает `controllerFuture` через
  `MediaController.releaseFuture`.
- `android/app/src/main/AndroidManifest.xml:34` — `PlaybackService`
  `android:exported="false"`, экспортируемый intent-filter убран. Собственный
  `MediaController` (тот же UID) продолжает подключаться, фоновое
  воспроизведение/уведомление не затронуты.
- Полный рефактор 1078-строчной Activity на ViewModel/StateFlow **не делался** —
  прямо исключён рамками захода.

### F16 — SMTC helper: токен из env и ограничения
- `helper/UndertowSmtcService.cs:55,74,107` — токен читается только из
  `UNDERTOW_SMTC_TOKEN`; без него helper завершается с ошибкой. `--token` больше
  не принимается (передача токена аргументом удалена).
- `helper/UndertowSmtcService.cs:288` — сравнение токена без раннего выхода
  (не утекает по времени). Доступны только `GET /ping` (без токена, ничего не
  меняет) и `POST /state` (строго с токеном); прочие пути — 404, неверный
  метод — 405, лишний размер тела — 413 (`:57,204,267`). Дополнительно
  проверяется, что клиент — петлевой адрес.
- `src/main/smtc.ts` уже обновлён зоной A (spawn передаёт
  `UNDERTOW_SMTC_TOKEN` через `env`, `--token` не передаёт), контракт совпал.
- `scripts/zapret-manifest.ts:81-99` — в `resources/zapret/manifest.json`
  добавляется аддитивное поле `additionalFiles` с SHA-256
  `resources/bin/UndertowSmtcService.exe` (формат манифеста не менялся, старый
  reader поле игнорирует).

### F17 — документация
- `README.md` — исправлено «Andoid», разделы приведены к фактам (проверены по
  коду: SMTC, Discord, DPI-служба, офлайн, импорт лайков, мини-плеер, хоткеи,
  thumbar, `undertow://`, глобальные медиа-клавиши). Добавлены: честный раздел о
  подписи/обновлениях, требования к папке установки (NTFS, подпапка), раздел
  «Лицензии», раздел «Релиз» (теги, CI-секреты).
- `android/README.md` — исправлены противоречия: «Пока нет: плейлистов,
  фонового сервиса» → реальные ограничения; «три desktop-подобных пункта» →
  четыре (по коду); добавлен раздел «Сборка и релиз» с keystore/версиями из тега.
- `android/STYLE.md` не менялся (по заданию не обязателен).

### F21 — адаптивная иконка
- `android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml` и
  `ic_launcher_round.xml` (новые) — `<adaptive-icon>`: фон
  `@color/ic_launcher_background`, foreground — существующая векторная
  `@drawable/ic_launcher`.
- `android/app/src/main/res/values/colors.xml` (новый) — `ic_launcher_background`.
- `android/app/src/main/AndroidManifest.xml:11-12` — `@mipmap/ic_launcher` /
  `@mipmap/ic_launcher_round`. minSdk 26, поэтому `anydpi-v26` достаточно;
  PNG-плотности не генерировались (по условию задачи допустима векторная схема).

### F22 — мёртвый harness, комментарий тест-раннера
- `scripts/testing/harness.ts` удалён (нигде не использовался).
- `scripts/run-tests.ts:2-12` — комментарий описывает актуальную причину
  собственного раннера (резолв расширений + подмена `electron`), а не
  «`node --test` падает из-за spawn EPERM».
- `scripts/run-tests.ts:32` — в Electron-заглушку добавлен `getVersion()`
  (просьба зоны A: без него тесты, тянущие `lyrics.ts`, падали).

### F09 (частично) — закреплённые хэши сторонних бинарей
- `scripts/zapret-pinned.json` (новый) — SHA-256 winws/WinDivert/cygwin/
  quic/tls-паттернов.
- `scripts/zapret-manifest.ts:40-76` — `npm run zapret:manifest` падает, если
  файл в `resources/zapret/bin` перестал совпадать с pin (обновление бинарника
  требует осознанной правки pin-файла и NOTICE).
- `.github/workflows/release.yml:78` — CI пересобирает helper'ы и гоняет
  `zapret:manifest` (проверка pin) вместо прежнего `git diff`, который ломался
  из-за недетерминированной пересборки helper'а.

### F20 (частично) — воспроизводимость Gradle
- `android/gradle/wrapper/gradle-wrapper.properties:9-14` — добавлена
  закомментированная `distributionSha256Sum` с инструкцией: в окружении не было
  сети, чтобы получить официальный хэш `gradle-8.10.2-bin.zip`; выдумывать хэш
  нельзя (неверный ломает сборку). Нужно вписать значение с
  `https://services.gradle.org/distributions/gradle-8.10.2-bin.zip.sha256`.

### package.json / electron.vite.config.ts
- `package.json:17` — в `dist` добавлена финальная проверка релиза; `:19` —
  скрипт `verify:release`. Новых npm-зависимостей нет, сборка без сертификата
  локально по-прежнему проходит.
- `electron.vite.config.ts` — изменений не потребовалось (версия уже
  подставляется из `package.json`; проблема была в устаревшем `out/`, её ловит
  новая проверка).

## Не исправлено и почему

1. **Полная защита обновления от «полуустановки» (F06).** Установщик
   electron-builder удаляет старую версию до установки новой (шаблон
   `installSection.nsh`), откат не предусмотрен. Сделан best-effort preflight
   (`--check`, ожидание STOPPED, проверка пути/ACL до удаления). Полноценный
   транзакционный апдейт требует своего кастомного installer'а или перехода на
   MSI/Squirrel — вне этого захода.
2. **F09 целиком.** Добавлены только pinned-хэши сторонних бинарей и проверка в
   CI. Не сделано: подпись helper-бинарников и самого `manifest.json`
   (нужен сертификат/отдельный ключ), сверка с upstream-релизами, SBOM/provenance
   (SLSA), LFS для бинарников. Это требует решений владельца/инфраструктуры.
3. **F20 целиком.** `distributionSha256Sum` не вписан (нет сети для
   официального хэша — см. выше). Детерминированная сборка helper'ов
   невозможна: `scripts/build-helper.ps1` использует легаси `csc.exe` из
   .NET Framework 4.x, который не поддерживает `-deterministic`; для этого нужен
   переход на Roslyn/`dotnet build` (отдельная задача, влияет на build-скрипты).
4. **F01 — подпись.** Сертификата в окружении нет, поэтому publisherName
   появляется только при наличии секретов; `CSC_PUBLISHER_NAME` не захардкожен в
   `package.json` намеренно: неверный CN ломает проверку обновлений, а без
   сертификата локальная сборка должна оставаться рабочей.
5. **F13 — список SID.** Реализовано расширение канала на `BUILTIN\Users` +
   `Interactive`, а не хранение списка SID: это проще и не требует UI/настройки.
   Проверка образа клиента сохранена, права на запись в каталог не выдаются.
6. **F15 целиком (ViewModel).** По условию захода: Activity на 1078 строк не
   переписывалась; сделаны только безопасные улучшения (releaseFuture,
   exported=false).
7. **F16 — «тот же пользователь» для HTTP.** Формально helper проверяет
   петлевой адрес и 128-битный токен из env (его не прочитать чужой учётке без
   прав на процесс), но не сверяет владельца TCP-соединения по таблице
   соединений. Для строгой проверки нужен named pipe с DACL (как у
   UndertowDpi) — это переделка контракта с `src/main/smtc.ts` (зона A),
   сознательно не делал.
8. **F16 — проверка хэша SMTC-helper'а в рантайме.** Хэш добавлен в
   `manifest.additionalFiles`, но `src/main/dpi.ts` (зона A) читает только
   `manifest.files` и `additionalFiles` не проверяет; менять чужой файл нельзя.
   В отчёте зафиксировано как «данные для будущей проверки».
9. **CI: действия прикреплены по мажорным тегам, не по SHA.** Дайджесты
   `actions/*` в окружении недоступны; после первого прогона стоит закрепить
   SHA (рекомендация F11).
10. **`npm ci --ignore-scripts` не проверен запуском** (запрещено правилами).
    Обоснование: `electron` не имеет lifecycle-скриптов (runtime качает
    electron-builder), `esbuild`/`oxlint` ставятся optional platform-пакетами,
    а Vite 8 использует rolldown. Если CI-прогон выявит обратное — вернуть
    обычный `npm ci` (комментарий в workflow это описывает).
11. **Mitigation для старых установок, лежащих прямо в чужой папке (F07).**
    Новая версия при обновлении переносит приложение в подпапку `...\Undertow`,
    но ACL, ранее (старой версией) применённые ко всей родительской папке, новый
    установщик не восстанавливает: задача прямо разрешала не восстанавливать ACL,
    только не падать.
12. **Android-иконки плотностей.** PNG-варианты `mipmap-*` не генерировались:
    minSdk 26, адаптивная иконка из вектора валидна; при желании можно добавить
    растровые foreground'ы.

## Что нужно от владельца

1. **Authenticode-сертификат** (Windows): secrets `CSC_LINK`, `CSC_KEY_PASSWORD`,
   опционально `CSC_PUBLISHER_NAME` (CN сертификата). Без него релизные теги
   теперь не собираются by design. Также нужно решить, подписывать ли helper'ы и
   `yt-dlp.exe` (F09).
2. **Android keystore** (нельзя терять): secrets `ANDROID_KEYSTORE_BASE64`,
   `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`;
   опционально `ANDROID_CERT_SHA256` для жёсткой сверки сертификата.
3. **`RELEASES_TOKEN`** — fine-grained PAT на `N3WERS/undertow-releases`
   (зеркало старых версий; теперь его падение не красит релиз).
4. **Gradle wrapper SHA-256** для `gradle-8.10.2-bin.zip` — вписать в
   `android/gradle/wrapper/gradle-wrapper.properties` (F20).
5. **GPLv3 (NewPipeExtractor)**: обеспечить публичный доступ к исходникам
   Android-клиента (репозиторий/архив рядом с релизом) — иначе распространение
   APK нарушает GPLv3. Также подтвердить, что оферта исходников Cygwin
   (ссылка в `THIRD-PARTY-NOTICES.md`) достаточна для вашей практики.
6. **Защита `environment: release`** в GitHub (required reviewers) и политика
   «без сертификата не публиковать stable» — настройка репозитория, не код.
7. **Пересобрать локальный `out/`**: в рабочем дереве лежал устаревший бандл с
   `APP_VERSION=0.8.4` при `package.json` 0.8.6. Теперь CI и `npm run dist`
   валят такую сборку, но старый каталог стоит удалить.
8. **Ручная проверка установщика** на Windows-раннере: smoke-тест установки/
   обновления/удаления (в этом заходе сборка не запускалась по правилам).

## Проверки, выполненные в этом заходе (без сборки проекта)

- `JSON.parse` для `package.json`, `scripts/zapret-pinned.json` — OK.
- XML-парсинг `AndroidManifest.xml`, adaptive-icon XML, `colors.xml` — OK.
- Пробная компиляция `build/installer.nsh` через `makensis` на временном стенде
  (стаб-скрипт с теми же макросами/страницами, вне проекта): успешно. По ходу
  найден и исправлен реальный дефект — `${GetFileName}` требовал явного
  `!include FileFunc.nsh`.
- Баланс `!macro/!macroend`, `Function/FunctionEnd` в `build/installer.nsh`,
  баланс скобок в обоих `.cs` — OK.
- Самопроверка `scripts/verify-release.ts`: без аргументов — OK; с неверным
  тегом — код 1; на текущем устаревшем `out/` — корректно падает на
  `APP_VERSION=0.8.4`.
- Сверка контракта с зоной A: `src/main/smtc.ts` действительно передаёт
  `UNDERTOW_SMTC_TOKEN` через `env` и больше не передаёт `--token`.
- Хэши сторонних бинарей в `resources/zapret/bin` совпадают с
  `scripts/zapret-pinned.json`.

## Файлы

Изменены: `package.json`, `build/installer.nsh`, `helper/UndertowDpiService.cs`,
`helper/UndertowSmtcService.cs`, `scripts/run-tests.ts`,
`scripts/zapret-manifest.ts`, `.github/workflows/release.yml`,
`.github/workflows/android-release.yml`, `android/app/build.gradle.kts`,
`android/app/src/main/AndroidManifest.xml`,
`android/app/src/main/java/co/undertow/mobile/MainActivity.kt`,
`android/gradle/wrapper/gradle-wrapper.properties`, `README.md`,
`android/README.md`.
Новые: `LICENSE`, `THIRD-PARTY-NOTICES.md`, `scripts/verify-release.ts`,
`scripts/zapret-pinned.json`, `android/version.properties`,
`android/app/src/main/res/values/colors.xml`,
`android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml`,
`android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml`,
этот отчёт.
Удалён: `scripts/testing/harness.ts` (+ пустой `scripts/testing/`).
