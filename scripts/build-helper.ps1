# Сборка helper-службы (UndertowDpiService.exe), которая ставится установщиком.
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
