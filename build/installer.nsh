; Дополнительные шаги установщика Undertow (подключается из package.json → build.nsis.include).
;
; Файл в UTF-8: makensis запускается electron-builder с `-INPUTCHARSET UTF8`.
;
; Каталог установки выбирает пользователь, но приложение ВСЕГДА ставится в
; отдельную подпапку `<выбранная папка>\Undertow` — чтобы файлы приложения не
; смешивались с содержимым выбранной папки и удаление было предсказуемым.
; Права каталога установщик и служба больше НЕ ужесточают: папка остаётся
; доступной пользователю (просьба владельца; раньше ACL закрывал её, и без
; администратора нельзя было даже войти). Если прошлые версии закрыли ACL,
; служба при --install сбрасывает их на унаследованные.
;
; Служба UndertowDpi работает от SYSTEM и запускает оттуда `winws.exe`. Если её
; не удалось поставить, установка НЕ прерывается: приложение работает, а обход
; DPI можно включить позже в настройках (там есть резервный путь через UAC).
;
; ВАЖНО: этот файл подключается в самое начало скрипта, до LogicLib и MUI, поэтому
; на верхнем уровне (и в объявлениях Function) нельзя использовать `${If}` —
; только встроенные StrCmp/StrCpy. В макросах, которые раскрываются позже,
; `${If}` допустим (поэтому все функции объявлены внутри customPageAfterChangeDir,
; который вставляется уже после MUI2).

!ifdef allowToChangeInstallationDirectory
  !undef allowToChangeInstallationDirectory
!endif

; ${GetFileName} / ${FileExists} / ${GetOptions}. Include до MUI/LogicLib безопасен.
!include FileFunc.nsh

; Общие проверки объявлены внутри customPageAfterChangeDir (он раскрывается уже
; после MUI2, поэтому там доступен LogicLib). Здесь — только customInit.

!macro customInit
  ; На этапе сборки установщика electron-builder запускает этот же exe в режиме
  ; BUILD_UNINSTALLER (извлечь деинсталлятор). В этом режиме нельзя трогать
  ; службу установленной версии и каталоги: ничего не делаем.
!ifndef BUILD_UNINSTALLER
  ; Запоминаем старый каталог (из реестра при обновлении): диагностику службы
  ; нужно гонять именно по нему, а не по каталогу после нормализации подпапки.
  StrCpy $R7 $INSTDIR

  ; Диагностика службы старой версии. Раньше здесь был отказ установки при
  ; ненулевом коде `--check`, но у старых версий такого ключа нет (они печатают
  ; usage и выходят с 0), а проверка зависит от прав и состояния SCM — ложный
  ; отказ блокировал нормальное обновление. Теперь только пишем в лог.
  ${If} ${FileExists} "$R7\${APP_EXECUTABLE_FILENAME}"
    ${If} ${FileExists} "$R7\resources\zapret\UndertowDpiService.exe"
      ExecWait '"$R7\resources\zapret\UndertowDpiService.exe" --check "$R7\resources\zapret"' $0
      DetailPrint "Диагностика службы обхода DPI: код $0"
    ${EndIf}
  ${EndIf}

  ; Нормализуем каталог уже здесь: в тихой установке (/S, автообновление) страница
  ; выбора каталога не показывается, и её pre-функции не вызываются.
  Call undertowNormalizeDir

  ; В тихой установке проверяем целевой путь до удаления старой версии: сеть или
  ; недоступный диск должны давать понятную ошибку, а не полуустановленное
  ; состояние. В обычной установке то же самое делает pre-функция INSTFILES.
  ${If} ${Silent}
    Call undertowCheckTargetPath
  ${EndIf}

  ; Останавливаем службу и ждём фактической остановки до распаковки новой версии.
  Call undertowServiceStopAndWait
  ${If} $0 != 0
    DetailPrint "Служба UndertowDpi не остановилась за 15 секунд — установка отменена"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "Служба обхода DPI не остановилась за 15 секунд.$\r$\nЗакрой Undertow, перезапусти Windows и повтори установку — иначе файлы заняты и обновление невозможно."
    ${EndIf}
    SetErrorLevel 3
    Quit
  ${EndIf}
!endif
!macroend

; Своя страница выбора каталога. Вставляется между страницей режима установки и
; страницей прогресса — то есть туда же, где была встроенная.
!macro customPageAfterChangeDir
  !insertmacro MUI_PAGE_DIRECTORY

  ; Нормализация каталога установки: убираем хвостовые `\` и дописываем
  ; `\${APP_FILENAME}`, если последний компонент пути ещё не он.
  ;
  ; ВАЖНО: у FileFunc сначала ПУТЬ, потом переменная результата:
  ;   ${GetFileName} "$INSTDIR" $R1
  ; Перепутанный порядок давал пустой результат, и $INSTDIR превращался в
  ; "\Undertow" — установщик падал с «диск недоступен» на любой выбранной папке.
  Function undertowNormalizeDir
    norm_strip_tail:
      StrCpy $R0 $INSTDIR 1 -1
      ${If} $R0 == "\"
        StrCpy $INSTDIR $INSTDIR -1
        Goto norm_strip_tail
      ${EndIf}
    ${If} $INSTDIR != ""
      ${GetFileName} "$INSTDIR" $R1
      ${If} $R1 != "${APP_FILENAME}"
        StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
      ${EndIf}
    ${EndIf}
  FunctionEnd

  ; Понятная ошибка и выход до записи файлов.
  Function undertowPathError
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "Нельзя установить Undertow в$\r$\n$INSTDIR$\r$\n$\r$\n$R0.$\r$\n$\r$\nВыбери папку на локальном диске (например, D:\Undertow) — на сетевом диске служба обхода DPI не работает."
    ${EndIf}
    DetailPrint "Установка отменена: $R0 ($INSTDIR)"
    SetErrorLevel 3
    Quit
  FunctionEnd

  ; Проверка целевого пути: UNC/сеть и реальная запись в каталог.
  ;
  ; Проверка типа диска и файловой системы через System::Call убрана: на живых
  ; машинах она давала ложное «диск недоступен» (GetDriveTypeW по строке
  ; "$R1\" с путём без буквы диска), а реальную непригодность всё равно
  ; показывает проверка записи ниже и сама служба при --install.
  Function undertowCheckTargetPath
    ; UNC-путь (\\server\share\...) — ACL и служба там не поддерживаются.
    StrCpy $R1 $INSTDIR 2
    ${If} $R1 == "\\"
      StrCpy $R0 "сетевой путь (UNC)"
      Call undertowPathError
    ${EndIf}

    ; Путь должен начинаться с буквы диска: "D:\...".
    StrCpy $R1 $INSTDIR 1
    StrCpy $R2 $INSTDIR 1 1
    ${If} $R1 == ""
    ${OrIf} $R2 != ":"
      StrCpy $R0 "путь должен начинаться с буквы диска (например, D:\Undertow)"
      Call undertowPathError
    ${EndIf}

    ; Каталог должен создаваться и быть доступен на запись текущему админу.
    ClearErrors
    CreateDirectory "$INSTDIR"
    ${If} ${Errors}
      StrCpy $R0 "не удалось создать каталог: диск недоступен или нет прав"
      Call undertowPathError
    ${EndIf}
    ClearErrors
    FileOpen $R6 "$INSTDIR\.undertow-preflight" w
    ${If} ${Errors}
      StrCpy $R0 "каталог недоступен для записи (чужие права?)"
      Call undertowPathError
    ${EndIf}
    FileWrite $R6 "ok"
    FileClose $R6
    Delete "$INSTDIR\.undertow-preflight"
  FunctionEnd

  ; PRE-функция страницы INSTFILES: выполняется после выбора каталога (именно
  ; здесь MUI уже записал выбор в $INSTDIR — в leave страницы каталога он ещё
  ; старый, см. комментарий в assistedInstaller.nsh electron-builder), но до
  ; удаления старой версии и распаковки файлов.
  Function undertowInstFilesPre
    Call undertowNormalizeDir
    Call undertowCheckTargetPath
  FunctionEnd
  !define MUI_PAGE_CUSTOMFUNCTION_PRE undertowInstFilesPre

  ; Останавливает службу UndertowDpi и ждёт фактического SERVICE_STOPPED.
  ; Раньше был `sc stop` + Sleep 1200 — при медленной остановке (winws ещё держит
  ; файлы) обновление падало с «File is busy», а старая версия уже была удалена.
  ; Возвращает $0 = 0 (остановлена/нет службы) или 1 (не дождались).
  ; Портит $R8, $R9.
  Function undertowServiceStopAndWait
    Push $R8
    Push $R9
    StrCpy $R9 0
    stop_loop:
      ExecWait '"$SYSDIR\sc.exe" stop UndertowDpi' $R8
      ${If} $R8 == 1060 ; службы нет
      ${OrIf} $R8 == 1062 ; уже остановлена
        Goto stop_done
      ${EndIf}
      ${If} $R9 >= 60 ; 60 * 250 мс = 15 с
        Goto stop_failed
      ${EndIf}
      Sleep 250
      IntOp $R9 $R9 + 1
      Goto stop_loop
    stop_failed:
      StrCpy $0 1
      Goto stop_return
    stop_done:
      ; Даже после STOPPED могли остаться процессы winws от старых версий —
      ; они держат winws.exe и мешают обновлению.
      ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM winws.exe' $R8
      StrCpy $0 0
    stop_return:
    Pop $R9
    Pop $R8
  FunctionEnd
!macroend

!macro customInstall
  ; Служба обхода DPI — необязательная часть: без неё приложение работает, а
  ; обход включается из настроек через UAC (см. dpi.ts, режим 'uac'). Поэтому
  ; провал установки службы не должен валить всю установку: раньше здесь был
  ; `Quit`, и любая проблема с SCM/ACL оставляла пользователя без приложения.
  DetailPrint "Устанавливаю службу обхода DPI..."
  ${IfNot} ${FileExists} "$INSTDIR\resources\zapret\UndertowDpiService.exe"
    DetailPrint "В установщике нет UndertowDpiService.exe — обход DPI будет недоступен"
  ${Else}
    ExecWait '"$INSTDIR\resources\zapret\UndertowDpiService.exe" --install "$INSTDIR\resources\zapret"' $0
    ${If} $0 != 0
      DetailPrint "Служба UndertowDpi: код $0 — установка продолжается без службы"
      ${IfNot} ${Silent}
        MessageBox MB_ICONEXCLAMATION|MB_OK "Служба обхода DPI не установилась (код $0).$\r$\n$\r$\nUndertow всё равно установится и будет работать. Обход DPI можно включить позже в настройках — Windows запросит права администратора."
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ; Подчищаем движок из 0.5.5–0.5.8, чтобы не оставалось двух наборов файлов.
  RMDir /r "$INSTDIR\resources\undertowdpi"
!macroend

!macro customUnInstall
  DetailPrint "Удаляю службу обхода DPI..."
  ; F14: проверяем код возврата --uninstall. Сам helper ждёт SERVICE_STOPPED,
  ; удаляет службу, добивает winws и чистит HKLM\SOFTWARE\Undertow +
  ; %ProgramData%\Undertow. Если он не смог — сообщаем, но файлы удаляем.
  ${If} ${FileExists} "$INSTDIR\resources\zapret\UndertowDpiService.exe"
    ExecWait '"$INSTDIR\resources\zapret\UndertowDpiService.exe" --uninstall' $0
    ${If} $0 != 0
      DetailPrint "Служба UndertowDpi: код $0"
      ${IfNot} ${Silent}
        MessageBox MB_ICONEXCLAMATION|MB_OK "Служба обхода DPI не удалилась (код $0).$\r$\nЕсли служба UndertowDpi осталась в services.msc, удали её вручную."
      ${EndIf}
    ${EndIf}
  ${Else}
    ; Helper уже удалён (старая версия/ручная чистка) — подчищаем через sc.
    ExecWait '"$SYSDIR\sc.exe" delete UndertowDpi' $0
  ${EndIf}
  ; Страховка: процессы winws не должны держать каталог при удалении файлов.
  ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM winws.exe' $0
!macroend
