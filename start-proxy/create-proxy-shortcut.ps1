$ErrorActionPreference = "Stop"

# This script is stored in the project's start-proxy directory.

$toolsDir = $PSScriptRoot
$projectDir = [System.IO.Path]::GetFullPath((Join-Path $toolsDir ".."))
$launcherPath = Join-Path $toolsDir "start-proxy-server.ps1"
$desktopDir = [Environment]::GetFolderPath([Environment+SpecialFolder]::Desktop)
$shortcutPath = Join-Path $desktopDir "start-proxy-server.lnk"
$powerShellPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

try {
    if (!(Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
        throw "Không tìm thấy start-proxy-server.ps1 trong thư mục công cụ: $toolsDir"
    }

    if (!(Test-Path -LiteralPath $powerShellPath -PathType Leaf)) {
        throw "Không tìm thấy Windows PowerShell: $powerShellPath"
    }

    $serverJs = Join-Path $projectDir "server.js"

    if (!(Test-Path -LiteralPath $serverJs -PathType Leaf)) {
        throw "Không tìm thấy server.js tại thư mục gốc được suy ra từ script: $projectDir"
    }

    if (!(Test-Path -LiteralPath $desktopDir -PathType Container)) {
        throw "Không tìm thấy Desktop của người dùng hiện tại: $desktopDir"
    }

    $wshShell = New-Object -ComObject WScript.Shell
    $shortcut = $wshShell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $powerShellPath
    $shortcut.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$launcherPath`" -ProjectDir `"$projectDir`""
    $shortcut.WorkingDirectory = $projectDir
    $shortcut.Description = "Start and supervise ChatGPT Web Proxy Server"
    $shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,137"
    $shortcut.Save()

    Write-Host "Desktop shortcut created or updated." -ForegroundColor Green
    Write-Host "Project root : $projectDir"
    Write-Host "Shortcut     : $shortcutPath"
}
catch {
    Write-Host ""
    Write-Host "Unable to create the Desktop shortcut." -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
