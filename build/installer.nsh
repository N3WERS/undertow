; Дополнительные шаги установщика Undertow (подключается из package.json → build.nsis.include).
;
; Файл в UTF-8: makensis запускается electron-builder с `-INPUTCHARSET UTF8`.
;
; Каталог установки выбирает пользователь (например, `D:\Undertow`). Служба
; UndertowDpi работает от SYSTEM и запускает оттуда `winws.exe`, поэтому каталог
; не должен быть доступен на запись обычному пользователю. Закрывает его сама
; служба при `--install` (у неё есть права SYSTEM и `icacls`), она же проверяет
; ACL при старте и не запускает winws из «открытого» каталога.
;
; Здесь — только то, что нужно на этапе установки:
;  1) остановить старую службу до распаковки файлов;
;  2) не ставить программу на сетевой или съёмный носитель (служба от SYSTEM не
;     должна запускать бинарь оттуда);
;  3) поставить службу и считать её ошибку ошибкой установки.
;
; ВАЖНО: этот файл подключается в самое начало скрипта, до LogicLib и MUI, поэтому
; на верхнем уровне (и в объявлениях Function) нельзя использовать `${If}` —
; только встроенные StrCmp/StrCpy. В макросах, которые раскрываются позже, `${If}`
; допустим.

!macro customInit
  ; Останавливаем службу до распаковки: иначе она держит UndertowDpiService.exe.
  ExecWait '"$SYSDIR\sc.exe" stop UndertowDpi' $0
  Sleep 1200
!macroend

; $R9 = 1, если каталог ставить нельзя, иначе 0.
; Тип диска получаем через GetDriveTypeW, а не разбором вывода `fsutil`: у вывода
; есть завершающий перевод строки, и сравнение «последних N символов» ломается.
; GetDriveTypeW: 2 = съёмный, 3 = фиксированный, 4 = сетевой, 5 = CD.
Function UndertowDirBad
  StrCpy $R9 0
  StrCpy $R1 $INSTDIR 3
  StrCmp $R1 "" undertow_dir_done
  StrCpy $R0 $INSTDIR 2
  StrCmp $R0 "\\" undertow_dir_bad
  System::Call 'kernel32::GetDriveTypeW(w r1) i .r2'
  StrCmp $R2 3 undertow_dir_done
  undertow_dir_bad:
    StrCpy $R9 1
  undertow_dir_done:
FunctionEnd

; Проверка при переходе дальше со страницы выбора папки: пользователь узнаёт об
; ошибке сразу, и установка не начинается зря.
Function .onVerifyInstDir
  Call UndertowDirBad
  StrCmp $R9 1 0 undertow_verify_ok
  MessageBox MB_ICONSTOP|MB_OK "Undertow можно установить только на локальный диск (например, в Program Files или D:\Undertow).$\r$\n$\r$\nВыбранная папка: $INSTDIR"
  Abort
  undertow_verify_ok:
FunctionEnd

!macro customInstall
  ; Повторная проверка: страницу выбора папки можно пропустить (тихая установка
  ; с /D= или обновление), а `--install` ниже запускает службу от SYSTEM.
  Call UndertowDirBad
  ${If} $R9 == 1
    SetErrorLevel 4
    Quit
  ${EndIf}

  DetailPrint "Устанавливаю службу обхода DPI..."
  ; --install заодно закрывает каталог установки от записи обычным пользователям
  ; и возвращает ненулевой код, если это не удалось: без службы обход DPI не
  ; работает, поэтому провал службы — провал установки.
  ExecWait '"$INSTDIR\resources\zapret\UndertowDpiService.exe" --install "$INSTDIR\resources\zapret"' $0
  ${If} $0 != 0
    DetailPrint "Служба UndertowDpi: код $0 — установка прервана"
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "Не удалось установить службу обхода DPI (код $0).$\r$\nУстановка прервана. Перезапусти установщик от имени администратора."
    ${EndIf}
    SetErrorLevel 3
    Quit
  ${EndIf}
  ; Подчищаем движок из 0.5.5–0.5.8, чтобы не оставалось двух наборов файлов.
  RMDir /r "$INSTDIR\resources\undertowdpi"
!macroend

!macro customUnInstall
  DetailPrint "Удаляю службу обхода DPI..."
  ExecWait '"$INSTDIR\resources\zapret\UndertowDpiService.exe" --uninstall' $0
!macroend
