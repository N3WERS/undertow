; Дополнительные шаги установщика Undertow (подключается из package.json → build.nsis.include).
;
; Файл в UTF-8: makensis запускается electron-builder с `-INPUTCHARSET UTF8`.
;
; Каталог установки выбирает пользователь, но приложение ВСЕГДА ставится в
; отдельную подпапку `<выбранная папка>\Undertow` — чтобы файлы приложения не
; смешивались с содержимым выбранной папки и удаление было предсказуемым.
; ВАЖНО: этот файл подключается в самое начало скрипта, до LogicLib и MUI, поэтому
; на верхнем уровне (и в объявлениях Function) нельзя использовать `${If}` —
; только встроенные StrCmp/StrCpy. В макросах, которые раскрываются позже,
; `${If}` допустим (поэтому все функции объявлены внутри customPageAfterChangeDir,
; который вставляется уже после MUI2).

!ifdef allowToChangeInstallationDirectory
  !undef allowToChangeInstallationDirectory
!endif

; ${GetFileName}. Include до MUI/LogicLib безопасен.
!include FileFunc.nsh

; Общие проверки объявлены внутри customPageAfterChangeDir (он раскрывается уже
; после MUI2, поэтому там доступен LogicLib). Здесь — только customInit.

!macro customInit
  ; На этапе сборки установщика electron-builder запускает этот же exe в режиме
  ; BUILD_UNINSTALLER (извлечь деинсталлятор). В этом режиме нельзя трогать
  ; службу установленной версии и каталоги: ничего не делаем.
!ifndef BUILD_UNINSTALLER
  ; Нормализуем каталог уже здесь: в тихой установке (/S, автообновление) страница
  ; выбора каталога не показывается, и её pre-функции не вызываются.
  Call undertowNormalizeDir

  ; В тихой установке проверяем целевой путь до удаления старой версии: сеть или
  ; недоступный диск должны давать понятную ошибку, а не полуустановленное
  ; состояние. В обычной установке то же самое делает pre-функция INSTFILES.
  ${If} ${Silent}
    Call undertowCheckTargetPath
    Call undertowRemoveLegacyService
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
      MessageBox MB_ICONSTOP|MB_OK "Нельзя установить Undertow в$\r$\n$INSTDIR$\r$\n$\r$\n$R0.$\r$\n$\r$\nВыбери папку на локальном диске (например, D:\Undertow)."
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
  ; показывает проверка записи ниже.
  Function undertowCheckTargetPath
    ; UNC-путь (\\server\share\...) не поддерживается.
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
    Call undertowRemoveLegacyService
  FunctionEnd
  !define MUI_PAGE_CUSTOMFUNCTION_PRE undertowInstFilesPre

  ; Миграция предыдущей версии. Ждём остановки службы перед удалением
  ; её регистрации, чтобы старые файлы не оставались занятыми.
  ; При ошибке прерываем установку до распаковки файлов.
  Function undertowRemoveLegacyService
    Push $R8
    Push $R9
    StrCpy $R9 0
    legacy_stop:
      ClearErrors
      ExecWait '"$SYSDIR\sc.exe" stop UndertowDpi' $R8
      IfErrors legacy_failed
      ${If} $R8 == 1060 ; службы нет
        Goto legacy_return
      ${ElseIf} $R8 == 1062 ; остановлена
        Goto legacy_delete
      ${EndIf}
      ${If} $R9 >= 60
        Goto legacy_failed
      ${EndIf}
      Sleep 250
      IntOp $R9 $R9 + 1
      Goto legacy_stop
    legacy_delete:
      ClearErrors
      ExecWait '"$SYSDIR\sc.exe" delete UndertowDpi' $R8
      IfErrors legacy_failed
      ${If} $R8 == 0
      ${OrIf} $R8 == 1060
      ${OrIf} $R8 == 1072
        Goto legacy_return
      ${EndIf}
    legacy_failed:
      DetailPrint "Не удалось удалить службу предыдущей версии — установка отменена"
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "Не удалось удалить службу предыдущей версии.$\r$\nПерезапусти Windows и повтори установку."
      ${EndIf}
      SetErrorLevel 3
      Quit
    legacy_return:
      Pop $R9
      Pop $R8
  FunctionEnd
!macroend

!macro customInstall
  ; Остатки ресурсов старых версий при переустановке поверх прежнего каталога.
  RMDir /r "$INSTDIR\resources\zapret"
  RMDir /r "$INSTDIR\resources\undertowdpi"
!macroend
