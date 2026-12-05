# Сборка helper-процессов Undertow:
#   * UndertowDpiService.exe — служба обхода DPI (ставится установщиком);
#   * UndertowSmtcService.exe — публикация трека в медиа-оверлей Windows (SMTC),
#     нужна плашке музыки в Wallpaper Engine.
#
# ВАЖНО: файл сохранён как UTF-8 with BOM. Windows PowerShell 5.1 читает .ps1 без
# BOM как ANSI и превращает кириллицу в мусор, из-за чего ошибки становятся
# нечитаемыми, а строки иногда ломаются. Не пересохраняй файл без BOM.
#
# Требуется .NET Framework 4.x (csc.exe есть в Windows 10/11 из коробки).

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc)) {
  throw 'Не найден csc.exe из .NET Framework 4.x'
}

$fw = Split-Path -Parent $csc

# ---------------------------------------------------------------------------
# UndertowDpiService: служба обхода DPI, живёт в resources/zapret.
# ---------------------------------------------------------------------------

$source = Join-Path $root 'helper\UndertowDpiService.cs'
if (-not (Test-Path -LiteralPath $source)) {
  throw "Не найден исходник службы: $source"
}

$out = Join-Path $root 'resources\zapret\UndertowDpiService.exe'
$tmp = Join-Path $env:TEMP ("UndertowDpiService-{0}.exe" -f [guid]::NewGuid().ToString('N'))
Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue

# Ссылки: System.ServiceProcess — ServiceBase; System.dll/System.Core.dll нужны для
# WindowsIdentity, реестра и LINQ. x64 — потому что winws.exe в комплекте 64-битный
# и служба грузит его из $PROGRAMFILES.
& $csc -nologo -target:exe -platform:x64 -optimize+ -out:$tmp `
  -reference:System.dll `
  -reference:System.Core.dll `
  -reference:System.ServiceProcess.dll `
  $source
if ($LASTEXITCODE -ne 0) {
  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
  throw "Сборка helper не удалась (csc: $LASTEXITCODE)"
}

try {
  Copy-Item -LiteralPath $tmp -Destination $out -Force
} catch {
  throw "Не удалось обновить $out. Останови службу UndertowDpi и повтори сборку."
} finally {
  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
}

Write-Host "helper: $out"

# ---------------------------------------------------------------------------
# UndertowSmtcService: медиа-сессия Windows (System Media Transport Controls).
#
# SMTC для desktop-приложений выдаётся только на HWND, поэтому helper тащит
# WinForms-окно (невидимое) и WinRT-интероп. WinRT-метаданные берём из
# System32\WinMetadata — они есть на любой Windows 10/11, SDK не нужен.
# ---------------------------------------------------------------------------

$winmd = Join-Path $env:WINDIR 'System32\WinMetadata'
if (-not (Test-Path -LiteralPath (Join-Path $winmd 'Windows.Media.winmd'))) {
  Write-Warning "SMTC helper пропущен: не найдены WinRT-метаданные в $winmd"
  return
}

$smtcSource = Join-Path $root 'helper\UndertowSmtcService.cs'
if (-not (Test-Path -LiteralPath $smtcSource)) {
  throw "Не найден исходник SMTC helper: $smtcSource"
}

$smtcOutDir = Join-Path $root 'resources\bin'
New-Item -ItemType Directory -Force -Path $smtcOutDir | Out-Null
$smtcOut = Join-Path $smtcOutDir 'UndertowSmtcService.exe'
$smtcTmp = Join-Path $env:TEMP ("UndertowSmtc-{0}.exe" -f [guid]::NewGuid().ToString('N'))
Remove-Item -LiteralPath $smtcTmp -ErrorAction SilentlyContinue

$smtcRefs = @(
  (Join-Path $fw 'System.Runtime.dll'),
  (Join-Path $fw 'System.Runtime.Extensions.dll'),
  (Join-Path $fw 'System.ObjectModel.dll'),
  (Join-Path $fw 'System.Runtime.WindowsRuntime.dll'),
  (Join-Path $fw 'System.Runtime.InteropServices.WindowsRuntime.dll'),
  (Join-Path $fw 'System.Windows.Forms.dll'),
  (Join-Path $fw 'System.Drawing.dll'),
  (Join-Path $winmd 'Windows.Foundation.winmd'),
  (Join-Path $winmd 'Windows.Media.winmd'),
  (Join-Path $winmd 'Windows.Storage.winmd')
) | ForEach-Object { "-reference:`"$_`"" }

& $csc -nologo -target:winexe -platform:anycpu -optimize+ -out:$smtcTmp @smtcRefs $smtcSource
if ($LASTEXITCODE -ne 0) {
  Remove-Item -LiteralPath $smtcTmp -ErrorAction SilentlyContinue
  throw "Сборка SMTC helper не удалась (csc: $LASTEXITCODE)"
}

try {
  Copy-Item -LiteralPath $smtcTmp -Destination $smtcOut -Force
} finally {
  Remove-Item -LiteralPath $smtcTmp -ErrorAction SilentlyContinue
}

Write-Host "helper: $smtcOut"
