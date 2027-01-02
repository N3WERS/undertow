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

## Windows: yt-dlp (`resources\bin\yt-dlp.exe`)

| Компонент | Версия | Лицензия | Где исходники |
|---|---|---|---|
| yt-dlp | 2026.11.23 (см. `resources/bin/NOTICE.md`) | Unlicense (public domain) | https://github.com/yt-dlp/yt-dlp |

## Windows: SMTC helper

`UndertowSmtcService.exe` собран из исходника в `helper/` (часть Undertow,
проприетарная лицензия). Он использует только системные библиотеки
.NET Framework и WinRT; сторонних библиотек с отдельными лицензиями внутри нет.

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
2. Обновить текст лицензии соответствующего компонента, если он изменился.
