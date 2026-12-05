# Сторонние компоненты Undertow

Undertow — проприетарное приложение (см. `LICENSE`), но в его состав входят
сторонние компоненты под свободными лицензиями. Ниже — что именно
распространяется, под какой лицензией и где взять исходники.

Если вы получили собранный установщик или APK, этот файл (и тексты лицензий)
входит в поставку; для Electron/Chromium полный текст лицензий лежит рядом с
приложением в `LICENSES.chromium.html`.

## Windows: приложение

| Компонент | Версия | Лицензия | Где исходники |
|---|---|---|---|
| Electron | 45.x | MIT | https://github.com/electron/electron |
| Chromium (внутри Electron) | — | BSD-подобные + сторонние | текст в `LICENSES.chromium.html` внутри поставки Electron |
| hls.js | 1.7.x | Apache-2.0 | https://github.com/video-dev/hls.js |
| discord-rpc | 4.0.1 | MIT | https://github.com/discordjs/RPC |
| youtubei.js | 18.3.x | MIT | https://github.com/LuanRT/YouTube.js |
| electron-updater | 6.8.x | MIT | https://github.com/electron-userland/electron-builder |

Тексты лицензий MIT/Apache-2.0 для npm-зависимостей доступны в их пакетах в
`node_modules` (файлы `LICENSE`), а также в репозиториях по ссылкам выше.

## Windows: обход DPI (`resources\zapret`)

Бинарники поставляются без изменений; подробности — в
`resources/zapret/NOTICE.md` и `scripts/zapret-pinned.json` (закреплённые
SHA-256).

| Компонент | Версия | Лицензия | Где исходники |
|---|---|---|---|
| zapret / winws | набор 1.10.4 (Flowseal) | MIT | https://github.com/Flowseal/zapret-discord-youtube ; оригинал: https://github.com/bol-van/zapret |
| WinDivert (`WinDivert.dll`, `WinDivert64.sys`) | из набора zapret | LGPLv3 **или** GPLv2 (на выбор) | https://github.com/basil00/WinDivert |
| cygwin1.dll | из набора zapret (Cygwin) | GPLv2+ | Исходники Cygwin: https://cygwin.com/ (зеркала: https://sourceware.org/cygwin-apps/) |

Копии текстов MIT (zapret) и LGPLv3/GPLv2 (WinDivert) лежат в
`resources/zapret/licenses/` и попадают в установку.

### Cygwin (GPL) — обязательства по исходникам

`cygwin1.dll` распространяется под GNU GPL. Мы поставляем его без изменений в
составе набора zapret. Полные исходники Cygwin, соответствующие этой сборке,
доступны на официальном сайте проекта: <https://cygwin.com/> (раздел
«Sources»; зеркала исходников — <https://sourceware.org/cygwin-apps/>).
По запросу исходники также могут быть предоставлены автором Undertow.
Файл включён как зависимость winws.exe (движок zapret использует Cygwin
runtime), отдельного изменения или линковки с проприетарным кодом Undertow нет.

## Windows: yt-dlp (`resources\bin\yt-dlp.exe`)

| Компонент | Версия | Лицензия | Где исходники |
|---|---|---|---|
| yt-dlp | 2026.11.23 (см. `resources/bin/NOTICE.md`) | Unlicense (public domain) | https://github.com/yt-dlp/yt-dlp |

## Windows: helper'ы

`UndertowDpiService.exe` и `UndertowSmtcService.exe` собраны из исходников в
`helper/` (часть Undertow, проприетарная лицензия). Они используют только
системные библиотеки .NET Framework и WinRT; сторонних библиотек с отдельными
лицензиями внутри нет.

## Android

| Компонент | Версия | Лицензия | Где исходники |
|---|---|---|---|
| AndroidX / Jetpack Compose / Media3 | по `android/app/build.gradle.kts` | Apache-2.0 | https://android.googlesource.com/ , https://github.com/androidx/media |
| Coil | 2.7.0 | Apache-2.0 | https://github.com/coil-kt/coil |
| OkHttp | 4.12.0 | Apache-2.0 | https://github.com/square/okhttp |
| kotlinx.coroutines | 1.9.0 | Apache-2.0 | https://github.com/Kotlin/kotlinx.coroutines |
| NewPipeExtractor | v0.27.1 | **GPLv3** | https://github.com/TeamNewPipe/NewPipeExtractor |

### NewPipeExtractor (GPLv3) — обязательства

Android-клиент статически подключает NewPipeExtractor (GPLv3) — значит APK
распространяется на условиях GPLv3 и к нему должна прилагаться возможность
получить полные соответствующие исходники приложения (включая изменения).
Исходники Android-клиента Undertow находятся в этом репозитории (`android/`).
**Владельцу проекта нужно обеспечить публичный доступ к ним** (публичный
репозиторий или архив исходников рядом с релизом) — иначе распространение APK
нарушает GPLv3. Подробнее: https://www.gnu.org/licenses/gpl-3.0.html

Тексты лицензий зависимостей Android (`META-INF/LICENSE*`, `META-INF/NOTICE*`)
не вырезаются из APK на этапе упаковки (см. `android/app/build.gradle.kts`).

## Что делать при обновлении компонентов

1. Обновить бинарник/зависимость и её версию в таблицах выше.
2. Для бинарников обхода DPI — обновить SHA-256 в
   `scripts/zapret-pinned.json` и `resources/zapret/NOTICE.md`.
3. Положить текст новой лицензии в `resources/zapret/licenses/` (если изменился).
4. Пересобрать `resources/zapret/manifest.json`: `npm run zapret:manifest`.
