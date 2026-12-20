param(
    [string]$ProjectDir
)

$ErrorActionPreference = "Stop"

# ============================================================
# ChatGPT Web Proxy - Standalone Supervisor Launcher
# This launcher supervises the proxy and its dedicated Chrome session.
# ============================================================

if ([string]::IsNullOrWhiteSpace($ProjectDir)) {
    # Direct-run fallback: only valid when this script is beside server.js.
    $ProjectDir = $PSScriptRoot
}

$proxyDir = [System.IO.Path]::GetFullPath($ProjectDir)
$fnm = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\fnm.exe"
$logDir = Join-Path $env:LOCALAPPDATA "ChatGPTWebProxyLauncher\Logs"
$nodeRuntimeVersion = "26.15.0"

$port = 3000
$statusUrl = "http://127.0.0.1:$port/status"
$shutdownUrl = "http://127.0.0.1:$port/shutdown"
$chromeDebugUrl = "http://127.0.0.1:9222/json/version"
$chromePagesUrl = "http://127.0.0.1:9222/json/list"

$startupTimeoutSeconds = 180
$readyTimeoutSeconds = 60
$shutdownGraceSeconds = 15

$serverProcess = $null
$serverRootPid = $null
$startedByLauncher = $false
$cleanupStarted = $false
$launcherFailed = $false
$script:proxyOutputReaders = @{}
$script:jobHandle = [IntPtr]::Zero
$script:jobAssignmentFailed = $false
$script:ownedProcessIdentities = @{}
$script:nodeExecutablePath = $null
$script:launcherProcessStartTicks = 0
$script:chromeExecutablePath = if ([string]::IsNullOrWhiteSpace($env:CHROME_PATH)) {
    Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"
} elseif ([System.IO.Path]::IsPathRooted($env:CHROME_PATH)) {
    $env:CHROME_PATH
} else {
    Join-Path $proxyDir $env:CHROME_PATH
}
$script:chromeProfilePath = if ([string]::IsNullOrWhiteSpace($env:CHROME_PROFILE)) {
    Join-Path $env:LOCALAPPDATA "KoharuChromeProfile"
} elseif ([System.IO.Path]::IsPathRooted($env:CHROME_PROFILE)) {
    $env:CHROME_PROFILE
} else {
    Join-Path $proxyDir $env:CHROME_PROFILE
}

New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$launcherLog = Join-Path $logDir "launcher-$stamp.log"
$proxyLog = Join-Path $logDir "proxy-$stamp.log"
$proxyErrorLog = Join-Path $logDir "proxy-error-$stamp.log"

$projectHashBytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash(
    [System.Text.Encoding]::UTF8.GetBytes($proxyDir.ToLowerInvariant())
)
$projectHash = ([System.BitConverter]::ToString($projectHashBytes)).Replace("-", "").Substring(0, 16)
$ownerMarker = Join-Path $logDir "owner-$port-$projectHash.json"

function Write-LauncherLog {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [ConsoleColor]$Color = [ConsoleColor]::Gray
    )

    $line = "$(Get-Date -Format 'HH:mm:ss') $Message"
    try { Add-Content -LiteralPath $launcherLog -Value $line -Encoding UTF8 } catch {}
    Write-Host $line -ForegroundColor $Color
}

function Write-ProxyOutput {
    $sources = @(
        @{ Path = $proxyLog; Label = "proxy stdout"; Color = [ConsoleColor]::Gray },
        @{ Path = $proxyErrorLog; Label = "proxy stderr"; Color = [ConsoleColor]::Yellow }
    )

    foreach ($source in $sources) {
        if (!(Test-Path -LiteralPath $source.Path -PathType Leaf)) { continue }

        try {
            if (!$script:proxyOutputReaders.ContainsKey($source.Path)) {
                $stream = [System.IO.File]::Open(
                    $source.Path,
                    [System.IO.FileMode]::Open,
                    [System.IO.FileAccess]::Read,
                    [System.IO.FileShare]::ReadWrite
                )
                $script:proxyOutputReaders[$source.Path] = [System.IO.StreamReader]::new(
                    $stream,
                    [System.Text.Encoding]::UTF8,
                    $true
                )
            }

            $reader = $script:proxyOutputReaders[$source.Path]
            while (($line = $reader.ReadLine()) -ne $null) {
                Write-Host "[$($source.Label)] $line" -ForegroundColor $source.Color
            }
        }
        catch {
            Write-LauncherLog "Không thể stream log $($source.Path): $($_.Exception.Message)" Yellow
        }
    }
}

function Close-ProxyOutputReaders {
    foreach ($reader in $script:proxyOutputReaders.Values) {
        try { $reader.Dispose() } catch {}
    }
    $script:proxyOutputReaders.Clear()
}

function Get-ProxyListener {
    try {
        return Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop |
            Select-Object -First 1
    }
    catch { return $null }
}

function Get-PortListener {
    param([Parameter(Mandatory = $true)][int]$LocalPort)

    try {
        return Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction Stop |
            Select-Object -First 1
    }
    catch { return $null }
}

function Test-ProxyReady {
    try {
        $response = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 4 -ErrorAction Stop
        return ($response.status -eq "ready" -and $response.provider -eq "chatgpt")
    }
    catch { return $false }
}

function Test-GeminiReady {
    try {
        $response = Invoke-RestMethod -Uri "${statusUrl}?provider=gemini" -TimeoutSec 10 -ErrorAction Stop
        return ($response.status -eq "ready" -and $response.provider -eq "gemini")
    }
    catch { return $false }
}

function Test-ModelsReady {
    try {
        $response = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/models" -TimeoutSec 5 -ErrorAction Stop
        $modelIds = @($response.data | ForEach-Object { [string]$_.id })
        return ($modelIds -contains "gpt-4o" -and $modelIds -contains "gemini")
    }
    catch { return $false }
}

function Test-ChromeDebuggingReady {
    try {
        $response = Invoke-RestMethod -Uri $chromeDebugUrl -TimeoutSec 2 -ErrorAction Stop
        return [bool]$response.webSocketDebuggerUrl
    }
    catch { return $false }
}

function Test-ProviderTabsReady {
    try {
        $pages = Invoke-RestMethod -Uri $chromePagesUrl -TimeoutSec 3 -ErrorAction Stop
        $hasChatGPT = $false
        $hasGemini = $false

        foreach ($page in $pages) {
            if ($page.type -ne "page") { continue }
            $url = [string]$page.url
            if ($url -match '^https?://(chatgpt\.com|chat\.openai\.com)(/|$)') { $hasChatGPT = $true }
            if ($url -match '^https?://gemini\.google\.com(/|$)') { $hasGemini = $true }
        }

        if (!$hasChatGPT -or !$hasGemini) { return $false }
        Protect-StartedProcessTree
        return (Test-StartedChromeProcess)
    }
    catch { return $false }
}

function Test-StartedChromeProcess {
    if (!$script:serverRootPid -or $script:ownedProcessIdentities.Count -eq 0) { return $false }

    try {
        $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction Stop)
        $byId = @{}
        foreach ($item in $processes) { $byId[[int]$item.ProcessId] = $item }

        foreach ($chrome in $processes) {
            $processId = [int]$chrome.ProcessId
            $commandLine = [string]$chrome.CommandLine
            if ($commandLine -notmatch '--remote-debugging-port=9222' -or
                $commandLine.IndexOf([string]$script:chromeProfilePath, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
                continue
            }
            if ([string]$chrome.ExecutablePath -ine [string]$script:chromeExecutablePath) { continue }
            if (!$script:ownedProcessIdentities.ContainsKey($processId)) { continue }

            $identity = $script:ownedProcessIdentities[$processId]
            $creationTime = ([datetime]$chrome.CreationDate).ToUniversalTime().Ticks
            if ($creationTime -ne [long]$identity.CreationTime -or
                [string]$chrome.ExecutablePath -ine [string]$identity.ExecutablePath) {
                continue
            }

            $parentPid = [int]$chrome.ParentProcessId
            while ($parentPid -gt 0) {
                if ($parentPid -eq [int]$script:serverRootPid) { return $true }
                if (!$byId.ContainsKey($parentPid)) { break }
                $parentPid = [int]$byId[$parentPid].ParentProcessId
            }
        }
    }
    catch {}

    return $false
}

function Test-StartedProxyProcess {
    param([Parameter(Mandatory = $true)][int]$ProcessId)

    try {
        $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
        $byId = @{}
        foreach ($item in $processes) { $byId[[int]$item.ProcessId] = $item }

        if (!$byId.ContainsKey($ProcessId)) { return $false }
        $target = $byId[$ProcessId]
        if ([string]$target.Name -ine "node.exe") { return $false }
        if ([string]$target.CommandLine -notmatch 'server\.js') { return $false }
        if ([string]$target.ExecutablePath -ine [string]$script:nodeExecutablePath) { return $false }
        if (([datetime]$target.CreationDate).ToUniversalTime().Ticks -lt $script:launcherProcessStartTicks) {
            return $false
        }
        if ([int]$target.ParentProcessId -eq [int]$script:serverProcess.Id) { return $true }

        $currentPid = $ProcessId
        while ($byId.ContainsKey($currentPid)) {
            if ($currentPid -eq [int]$script:serverProcess.Id) { return $true }
            $currentPid = [int]$byId[$currentPid].ParentProcessId
            if ($currentPid -le 0) { break }
        }
    }
    catch {}

    return $false
}

function Test-NodeRuntimeRequirement {
    $packagePath = Join-Path $proxyDir "package.json"
    if (!(Test-Path -LiteralPath $packagePath -PathType Leaf)) {
        throw "Không tìm thấy package.json trong thư mục dự án: $proxyDir"
    }

    $package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
    $engine = [string]$package.engines.node
    if ($engine -notmatch '^\s*>=\s*(\d+)\.(\d+)\.(\d+)') {
        throw "Không nhận diện được yêu cầu Node.js trong package.json: '$engine'"
    }
    $minimumVersion = [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])

    $runtimeOutput = @(& $fnm "exec" "--using=$nodeRuntimeVersion" "node" "--version")
    if ($LASTEXITCODE -ne 0) {
        throw "fnm không chạy được Node.js $nodeRuntimeVersion. Kiểm tra runtime đã cài trong fnm."
    }
    $runtimeLine = $runtimeOutput | Where-Object { $_ -match '^v?\d+\.\d+\.\d+' } | Select-Object -Last 1
    if (!$runtimeLine) { throw "Không đọc được phiên bản Node.js từ fnm: $($runtimeOutput -join ' ')" }

    $actualVersion = [version](([string]$runtimeLine).TrimStart('v'))
    if ($actualVersion -lt $minimumVersion) {
        throw "Node.js $actualVersion thấp hơn yêu cầu $engine trong package.json."
    }

    $runtimePathOutput = @(& $fnm "exec" "--using=$nodeRuntimeVersion" "node" "-p" "process.execPath")
    if ($LASTEXITCODE -ne 0) { throw "Không đọc được đường dẫn Node.js do fnm quản lý." }
    $runtimePathLine = $runtimePathOutput | Where-Object { $_ -match '^[A-Za-z]:\\' } | Select-Object -Last 1
    $script:nodeExecutablePath = ([string]$runtimePathLine).Trim()
    if ([string]::IsNullOrWhiteSpace($script:nodeExecutablePath)) {
        throw "fnm không trả về đường dẫn thực thi Node.js hợp lệ."
    }

    Write-LauncherLog "Runtime Node.js $actualVersion đáp ứng package.json ($engine)." Green
    Write-LauncherLog "Node.js executable: $script:nodeExecutablePath" Gray
}

function Initialize-ProcessContainment {
    if (-not ("ProxyProcessContainment" -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ProxyProcessContainment
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimitInformation
    {
        public BasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());

        var limits = new ExtendedLimitInformation();
        limits.BasicLimitInformation.LimitFlags = 0x00002000;
        IntPtr buffer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ExtendedLimitInformation)));
        try
        {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!SetInformationJobObject(job, 9, buffer, (uint)Marshal.SizeOf(typeof(ExtendedLimitInformation))))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return job;
        }
        catch
        {
            CloseHandle(job);
            throw;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public static bool IsInJob(IntPtr job, int processId)
    {
        IntPtr process = OpenProcess(0x1000, false, processId);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            bool result;
            if (!IsProcessInJob(process, job, out result)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return result;
        }
        finally { CloseHandle(process); }
    }

    public static void Assign(IntPtr job, int processId)
    {
        IntPtr process = OpenProcess(0x0101, false, processId);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            bool alreadyAssigned;
            if (!IsProcessInJob(process, job, out alreadyAssigned)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!alreadyAssigned && !AssignProcessToJobObject(job, process))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally { CloseHandle(process); }
    }

    public static void CloseJob(IntPtr job)
    {
        if (job != IntPtr.Zero) CloseHandle(job);
    }
}
'@ -ErrorAction Stop | Out-Null
    }

    try {
        $script:jobHandle = [ProxyProcessContainment]::CreateKillOnCloseJob()
        Write-LauncherLog "Windows Job Object created for launcher process containment." Green
    }
    catch {
        $script:jobHandle = [IntPtr]::Zero
        $script:jobAssignmentFailed = $true
        Write-LauncherLog "Windows Job Object unavailable; using verified process identities for cleanup: $($_.Exception.Message)" Yellow
    }
}

function Ensure-ProcessInLauncherJob {
    param([Parameter(Mandatory = $true)][int]$ProcessId)

    if ($script:jobHandle -eq [IntPtr]::Zero -or $script:jobAssignmentFailed) { return }

    try {
        if (![ProxyProcessContainment]::IsInJob($script:jobHandle, $ProcessId)) {
            [ProxyProcessContainment]::Assign($script:jobHandle, $ProcessId)
        }
    }
    catch {
        $script:jobAssignmentFailed = $true
        Write-LauncherLog "Windows denied Job Object assignment; cleanup will use verified process identities: $($_.Exception.Message)" Yellow
    }
}

function Protect-StartedProcessTree {
    $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $knownIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $byId = @{}
    foreach ($item in $allProcesses) { $byId[[int]$item.ProcessId] = $item }
    [void]$knownIds.Add([int]$script:serverProcess.Id)

    $changed = $true
    while ($changed) {
        $changed = $false
        foreach ($item in $allProcesses) {
            $itemPid = [int]$item.ProcessId
            $parentPid = [int]$item.ParentProcessId
            if ($knownIds.Contains($parentPid) -and !$knownIds.Contains($itemPid)) {
                [void]$knownIds.Add($itemPid)
                $changed = $true
            }
        }
    }

    foreach ($processId in $knownIds) {
        if ($byId.ContainsKey($processId)) {
            $item = $byId[$processId]
            $script:ownedProcessIdentities[$processId] = @{
                CreationTime = ([datetime]$item.CreationDate).ToUniversalTime().Ticks
                Name = [string]$item.Name
                ExecutablePath = [string]$item.ExecutablePath
                CommandLine = [string]$item.CommandLine
            }
        }
        Ensure-ProcessInLauncherJob -ProcessId $processId
    }
}

function Save-OwnerMarker {
    param([int]$ProcessId)
    $marker = [ordered]@{
        project = $proxyDir
        port = $port
        pid = $ProcessId
        created = (Get-Date).ToString('o')
    }
    $marker | ConvertTo-Json | Set-Content -LiteralPath $ownerMarker -Encoding UTF8
}

function Remove-OwnerMarker {
    try {
        if (Test-Path -LiteralPath $ownerMarker) {
            $marker = Get-Content -LiteralPath $ownerMarker -Raw | ConvertFrom-Json
            if ([int]$marker.pid -eq [int]$script:serverRootPid -and
                [string]$marker.project -eq [string]$proxyDir) {
                Remove-Item -LiteralPath $ownerMarker -Force -ErrorAction SilentlyContinue
            }
        }
    }
    catch {}
}

function Stop-OwnedProcessTree {
    param([int]$RootPid)

    if ($RootPid -le 0 -or $script:ownedProcessIdentities.Count -eq 0) { return }

    try {
        $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
        $currentById = @{}
        foreach ($item in $allProcesses) { $currentById[[int]$item.ProcessId] = $item }

        $ownedIds = @($script:ownedProcessIdentities.Keys | Sort-Object {
            $script:ownedProcessIdentities[[int]$_].CreationTime
        } -Descending)

        foreach ($ownedId in $ownedIds) {
            $ownedId = [int]$ownedId
            if (!$currentById.ContainsKey($ownedId)) { continue }
            $current = $currentById[$ownedId]
            $identity = $script:ownedProcessIdentities[$ownedId]
            $currentCreationTime = ([datetime]$current.CreationDate).ToUniversalTime().Ticks

            if ($currentCreationTime -ne [long]$identity.CreationTime -or
                [string]$current.Name -ne [string]$identity.Name -or
                [string]$current.ExecutablePath -ne [string]$identity.ExecutablePath) {
                Write-LauncherLog "Fallback bỏ qua PID $ownedId vì identity tiến trình đã thay đổi." Yellow
                continue
            }

            Write-LauncherLog "Fallback dừng tiến trình thuộc phiên launcher: $($current.Name), PID $ownedId." Yellow
            try { Stop-Process -Id $ownedId -Force -ErrorAction Stop }
            catch { Write-LauncherLog "Không dừng được PID ${ownedId}: $($_.Exception.Message)" Yellow }
        }
    }
    catch {
        Write-LauncherLog "Không thể xác minh cây tiến trình thuộc launcher: $($_.Exception.Message)" Red
    }
}

function Invoke-ProxyCleanup {
    param([string]$Reason)

    if ($script:cleanupStarted) { return }
    $script:cleanupStarted = $true
    $urgentConsoleCleanup = $Reason -match 'console close|user logoff|windows shutdown'
    $effectiveShutdownGraceSeconds = if ($urgentConsoleCleanup) { 1 } else { $shutdownGraceSeconds }
    $shutdownRequestTimeoutSeconds = if ($urgentConsoleCleanup) { 1 } else { 2 }
    $processCleanupWaitSeconds = if ($urgentConsoleCleanup) { 1 } else { 5 }

    Write-Host ""
    Write-LauncherLog "========== BẮT ĐẦU DỌN DẸP ==========" Yellow
    Write-LauncherLog "Nguyên nhân: $Reason" Yellow

    if (!$script:startedByLauncher) {
        Write-LauncherLog "Không xác nhận được quyền sở hữu Proxy này. Để an toàn, không tự ý kết thúc tiến trình." Yellow
        Write-LauncherLog "Nếu đây là Proxy còn sót từ phiên chạy cũ, hãy gửi log để xác định PID." Yellow
        return
    }

    # Never send /shutdown to a different process that may have taken port 3000.
    $currentListener = Get-ProxyListener
    if ($currentListener -and (Test-StartedProxyProcess -ProcessId ([int]$currentListener.OwningProcess))) {
        $script:serverRootPid = [int]$currentListener.OwningProcess
        try { Protect-StartedProcessTree }
        catch { Write-LauncherLog "Không thể cập nhật danh tính cây process trước shutdown: $($_.Exception.Message)" Yellow }
        try {
            Write-LauncherLog "Gửi POST /shutdown để server.js gọi closeBrowser()..."
            $null = Invoke-RestMethod -Method Post -Uri $shutdownUrl -TimeoutSec $shutdownRequestTimeoutSeconds -ErrorAction Stop
        }
        catch {
            Write-LauncherLog "Không nhận được phản hồi /shutdown: $($_.Exception.Message)" Yellow
        }
    }
    else {
        Write-LauncherLog "Port $port không còn thuộc PID Proxy đã nhận diện; bỏ qua /shutdown để tránh tác động tiến trình khác." Yellow
    }

    $deadline = (Get-Date).AddSeconds($effectiveShutdownGraceSeconds)
    $serverStopped = $false

    while ((Get-Date) -lt $deadline) {
        $rootAlive = $false
        if ($script:serverRootPid) {
            try { $null = Get-Process -Id $script:serverRootPid -ErrorAction Stop; $rootAlive = $true }
            catch { $rootAlive = $false }
        }

        if (!$rootAlive) {
            $serverStopped = $true
            break
        }

        $listener = Get-ProxyListener
        if ($listener -and [int]$listener.OwningProcess -ne [int]$script:serverRootPid) {
            Write-LauncherLog "Cổng $port đã chuyển sang PID khác; chỉ kết thúc PID Proxy đã nhận diện." Yellow
            break
        }

        Start-Sleep -Milliseconds 250
    }

    if (!$serverStopped -and $script:serverRootPid) {
        Write-LauncherLog "Server chưa tự kết thúc trong $effectiveShutdownGraceSeconds giây." Yellow
    }

    if ($script:jobHandle -ne [IntPtr]::Zero) {
        if ($script:jobAssignmentFailed) {
            Write-LauncherLog "Đóng Windows Job Object handle; tiếp tục xác minh và dọn dẹp các process thuộc phiên launcher." Yellow
        }
        else {
            Write-LauncherLog "Đóng Windows Job Object; chỉ các process thuộc phiên launcher sẽ bị kết thúc." Yellow
        }
        try {
            [ProxyProcessContainment]::CloseJob($script:jobHandle)
            $script:jobHandle = [IntPtr]::Zero
        }
        catch {
            Write-LauncherLog "Không đóng được Job Object: $($_.Exception.Message)" Red
        }
    }

    $remainingOwnedProcesses = @()
    $deadline = (Get-Date).AddSeconds($processCleanupWaitSeconds)
    while ((Get-Date) -lt $deadline) {
        $remainingOwnedProcesses = @()
        foreach ($ownedId in $script:ownedProcessIdentities.Keys) {
            try {
                $current = Get-CimInstance Win32_Process -Filter "ProcessId = $ownedId" -ErrorAction Stop
                if ($current) {
                    $identity = $script:ownedProcessIdentities[[int]$ownedId]
                    $currentCreationTime = ([datetime]$current.CreationDate).ToUniversalTime().Ticks
                    if ($currentCreationTime -eq [long]$identity.CreationTime) {
                        $remainingOwnedProcesses += [int]$ownedId
                    }
                }
            }
            catch {}
        }
        if ($remainingOwnedProcesses.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }

    if ($remainingOwnedProcesses.Count -gt 0) {
        Write-LauncherLog "Còn $($remainingOwnedProcesses.Count) process thuộc phiên launcher; dùng fallback theo identity đã xác minh." Yellow
        Stop-OwnedProcessTree -RootPid ([int]$script:serverRootPid)
    }

    Remove-OwnerMarker
    Write-LauncherLog "Cleanup hoàn tất." Green
    Write-LauncherLog "========== PROXY SERVER STOPPED ==========" Green
}

# Console callback only signals an event. PowerShell performs cleanup itself.
try {
    if (-not ("ProxyConsoleLifetime" -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class ProxyConsoleLifetime
{
    private delegate bool HandlerRoutine(int controlType);
    private static readonly ManualResetEvent Signal = new ManualResetEvent(false);
    private static readonly HandlerRoutine Handler = HandleControlEvent;
    private static volatile int LastControlType = -1;
    [DllImport("Kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleCtrlHandler(HandlerRoutine handler, bool add);
    private static bool HandleControlEvent(int controlType) { LastControlType = controlType; Signal.Set(); return true; }
    public static bool Install() { return SetConsoleCtrlHandler(Handler, true); }
    public static bool Wait(int milliseconds) { return Signal.WaitOne(milliseconds); }
    public static int GetLastControlType() { return LastControlType; }
    public static bool Uninstall() { return SetConsoleCtrlHandler(Handler, false); }
}
'@ -ErrorAction Stop | Out-Null
    }
    if (![ProxyConsoleLifetime]::Install()) {
        Write-Host "Không đăng ký được Console Control Handler; tiếp tục bằng giám sát thông thường." -ForegroundColor Yellow
    }
}
catch {
    Write-Host "Không thể cài Console Control Handler: $($_.Exception.Message)" -ForegroundColor Yellow
}

function Get-ConsoleStopReason {
    switch ([ProxyConsoleLifetime]::GetLastControlType()) {
        0 { return "Ctrl+C control event received." }
        1 { return "Ctrl+Break control event received." }
        2 { return "Console close event received." }
        5 { return "User logoff event received." }
        6 { return "Windows shutdown event received." }
        default { return "Unknown console control event received." }
    }
}

try {
    Write-LauncherLog "========== START PROXY SERVER ==========" Cyan
    Write-LauncherLog "Tools directory: $PSScriptRoot"
    Write-LauncherLog "Project directory: $proxyDir"

    if (!(Test-Path -LiteralPath (Join-Path $proxyDir "server.js") -PathType Leaf)) {
        throw "Không tìm thấy server.js trong thư mục dự án: $proxyDir"
    }
    if (!(Test-Path -LiteralPath $fnm -PathType Leaf)) {
        throw "Không tìm thấy fnm.exe: $fnm"
    }

    Test-NodeRuntimeRequirement

    $listener = Get-PortListener -LocalPort $port
    if ($listener) {
        throw "Cổng $port đang được PID $($listener.OwningProcess) sử dụng. Launcher không nhận quyền sở hữu hoặc dừng tiến trình có sẵn."
    }
    $chromeListener = Get-PortListener -LocalPort 9222
    if ($chromeListener -or (Test-ChromeDebuggingReady)) {
        $chromePid = if ($chromeListener) { [int]$chromeListener.OwningProcess } else { "unknown" }
        throw "Cổng Chrome DevTools 9222 đã được sử dụng (PID $chromePid). Launcher sẽ không kết nối hoặc đóng Chrome có sẵn."
    }

    Initialize-ProcessContainment
    Write-LauncherLog "Đang khởi động Proxy bằng Node.js v$nodeRuntimeVersion..."
    $script:serverProcess = Start-Process -FilePath $fnm `
        -ArgumentList @("exec", "--using=$nodeRuntimeVersion", "node", "server.js") `
        -WorkingDirectory $proxyDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $proxyLog `
        -RedirectStandardError $proxyErrorLog `
        -PassThru

    $script:startedByLauncher = $true
    $script:serverRootPid = [int]$script:serverProcess.Id
    $script:launcherProcessStartTicks = ([datetime]$script:serverProcess.StartTime).ToUniversalTime().Ticks
    Write-LauncherLog "FNM process PID: $($script:serverProcess.Id)"
    Protect-StartedProcessTree

    $chatGPTReady = $false
    $deadline = (Get-Date).AddSeconds($startupTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ([ProxyConsoleLifetime]::Wait(250)) { throw (Get-ConsoleStopReason) }
        Write-ProxyOutput

        $script:serverProcess.Refresh()
        if ($script:serverProcess.HasExited) {
            Write-ProxyOutput
            throw "Tiến trình Proxy đã thoát. Xem launcher và proxy logs trong $logDir"
        }

        $listener = Get-ProxyListener
        if ($listener) {
            $listenerPid = [int]$listener.OwningProcess
            if (!(Test-StartedProxyProcess -ProcessId $listenerPid)) {
                throw "Cổng $port đã được một tiến trình không thuộc lần khởi chạy này chiếm (PID $listenerPid). Không can thiệp tiến trình đó."
            }

            $script:serverRootPid = $listenerPid
            Protect-StartedProcessTree
            if (Test-ProxyReady) {
                $chatGPTReady = $true
                Save-OwnerMarker -ProcessId $listenerPid
                break
            }
        }
    }
    if (!$chatGPTReady) { throw "ChatGPT status chưa READY trong $startupTimeoutSeconds giây." }
    Write-LauncherLog "GET /status xác nhận ChatGPT Temporary Chat READY." Green

    $geminiReady = $false
    $deadline = (Get-Date).AddSeconds($readyTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ([ProxyConsoleLifetime]::Wait(250)) { throw (Get-ConsoleStopReason) }
        Write-ProxyOutput
        if (Test-GeminiReady) { $geminiReady = $true; break }
        Start-Sleep -Milliseconds 250
    }
    if (!$geminiReady) { throw "GET /status?provider=gemini không READY trong $readyTimeoutSeconds giây." }
    Write-LauncherLog "GET /status?provider=gemini xác nhận Gemini Temporary Chat READY." Green

    if (!(Test-ModelsReady)) { throw "/v1/models chưa công bố đủ model gpt-4o và gemini." }
    Write-LauncherLog "/v1/models xác nhận gpt-4o và gemini." Green

    $browserReady = $false
    $deadline = (Get-Date).AddSeconds($readyTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ([ProxyConsoleLifetime]::Wait(250)) { throw (Get-ConsoleStopReason) }
        Write-ProxyOutput
        if ((Test-ChromeDebuggingReady) -and (Test-ProviderTabsReady)) {
            $browserReady = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$browserReady) { throw "CDP 127.0.0.1:9222 hoặc các tab ChatGPT/Gemini chưa sẵn sàng." }
    Protect-StartedProcessTree
    Write-ProxyOutput
    Write-LauncherLog "CDP 9222 và hai tab ChatGPT/Gemini đã được xác nhận." Green

    Write-LauncherLog "========== PROXY SERVER READY ==========" Green
    Write-Host ""
    Write-Host "PROXY SERVER ĐANG HOẠT ĐỘNG" -ForegroundColor Green
    Write-Host "Project: $proxyDir"
    Write-Host "API Base URL: http://127.0.0.1:$port/v1"
    Write-Host "Status: $statusUrl"
    Write-Host "Chrome Debugging: $chromeDebugUrl"
    Write-Host "Providers: ChatGPT Temporary Chat + Gemini Temporary Chat"
    Write-Host "Launcher log: $launcherLog"
    Write-Host "Proxy log: $proxyLog"
    Write-Host "Proxy error log: $proxyErrorLog"
    Write-Host ""
    Write-Host "Cửa sổ này phải được giữ mở khi Proxy hoạt động." -ForegroundColor Cyan
    Write-Host "Nhấn Ctrl+C hoặc đóng cửa sổ để dừng Proxy và Chrome." -ForegroundColor Cyan

    while ($true) {
        Write-ProxyOutput
        Protect-StartedProcessTree
        if ([ProxyConsoleLifetime]::Wait(1000)) {
            Invoke-ProxyCleanup -Reason (Get-ConsoleStopReason)
            break
        }

        $listener = Get-ProxyListener
        if (!$listener) {
            Invoke-ProxyCleanup -Reason "Proxy Server không còn lắng nghe trên cổng $port."
            break
        }
        if ([int]$listener.OwningProcess -ne [int]$script:serverRootPid) {
            Invoke-ProxyCleanup -Reason "PID sở hữu cổng $port đã thay đổi bất thường."
            break
        }
        if (!(Test-ChromeDebuggingReady) -or !(Test-ProviderTabsReady)) {
            Invoke-ProxyCleanup -Reason "Chrome hoặc tab ChatGPT/Gemini đã bị đóng, crash hoặc mất kết nối."
            break
        }
    }
}
catch {
    $script:launcherFailed = $true
    $message = $_.Exception.Message
    Write-LauncherLog "ERROR: $message" Red

    if (!$script:cleanupStarted -and $script:startedByLauncher) {
        try { Invoke-ProxyCleanup -Reason "Launcher gặp lỗi: $message" }
        catch { Write-LauncherLog "Lỗi trong quá trình cleanup: $($_.Exception.Message)" Red }
    }

    Write-Host ""
    Write-Host "========== KHỞI ĐỘNG/GIÁM SÁT PROXY THẤT BẠI ==========" -ForegroundColor Red
    Write-Host "Nguyên nhân: $message" -ForegroundColor Red
    Write-Host "Launcher log: $launcherLog"
    Write-Host "Proxy log: $proxyLog"
    Write-Host "Proxy error log: $proxyErrorLog"
    Write-Host ""
    Write-Host "Cửa sổ PowerShell sẽ được giữ mở để bạn xem lỗi." -ForegroundColor Cyan
}
finally {
    if ($script:jobHandle -ne [IntPtr]::Zero) {
        try {
            [ProxyProcessContainment]::CloseJob($script:jobHandle)
            $script:jobHandle = [IntPtr]::Zero
        }
        catch { Write-LauncherLog "Không đóng được Windows Job Object trong finally: $($_.Exception.Message)" Red }
    }
    try { Write-ProxyOutput } catch {}
    Close-ProxyOutputReaders
    try { [void][ProxyConsoleLifetime]::Uninstall() } catch {}
}

if ($script:launcherFailed) {
    Write-Host ""
    [void](Read-Host "Nhấn Enter để đóng cửa sổ sau khi đã kiểm tra log")
    exit 1
}

exit 0
