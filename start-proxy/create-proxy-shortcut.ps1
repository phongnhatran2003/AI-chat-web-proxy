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
        throw "start-proxy-server.ps1 was not found in the tools directory: $toolsDir"
    }

    if (!(Test-Path -LiteralPath $powerShellPath -PathType Leaf)) {
        throw "Windows PowerShell was not found: $powerShellPath"
    }

    $serverJs = Join-Path $projectDir "server.js"

    if (!(Test-Path -LiteralPath $serverJs -PathType Leaf)) {
        throw "server.js was not found in the project root inferred from the script: $projectDir"
    }

    if (!(Test-Path -LiteralPath $desktopDir -PathType Container)) {
        throw "The current user's Desktop directory was not found: $desktopDir"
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
