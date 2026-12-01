param([switch]$Background)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-common.ps1')
$launcherMutex = [Threading.Mutex]::new($false, 'Local\ImaLocalHub.Launch')
$owned = $false
try {
    try { $owned = $launcherMutex.WaitOne(60000) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'ImaLocalHub 正在启动，请稍后重试。' }
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.upgrading')) { throw '正在更新 ImaLocalHub，请等待安装完成。' }
    $nodeBin = Join-Path $PSScriptRoot 'runtime\node.exe'
    if (-not (Test-Path -LiteralPath $nodeBin)) { throw '应用运行文件不完整，请重新安装。' }
    $dataRoot = Join-Path $env:ProgramData 'ImaLocalHub'
    $uiPort = 18080
    $configFile = Join-Path $dataRoot 'config.json'
    if (Test-Path -LiteralPath $configFile) { $uiPort = (Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json).ports.ui }
    $url = 'http://127.0.0.1:' + [int]$uiPort
    function Test-HubReady {
        try { $r = Invoke-RestMethod -Uri ($url + '/api/status') -TimeoutSec 2; return ($null -ne $r.prerequisites -and $null -ne $r.version) } catch { return $false }
    }
    if (-not (Test-HubReady)) {
        $logs = Join-Path $dataRoot 'logs'
        New-Item -ItemType Directory -Force -Path $logs | Out-Null
        # 服务尚未运行，日志未被占用；滚动失败不阻止启动。
        foreach ($name in 'hub.out.log', 'hub.err.log') { try { Step-HubLog (Join-Path $logs $name) } catch { } }
        Start-Process -FilePath $nodeBin -ArgumentList ('"' + (Join-Path $PSScriptRoot 'hub.js') + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logs 'hub.out.log') -RedirectStandardError (Join-Path $logs 'hub.err.log') | Out-Null
        $ready = $false
        for ($i = 0; $i -lt 60; $i++) { if (Test-HubReady) { $ready = $true; break }; Start-Sleep -Milliseconds 500 }
        if (-not $ready) { throw '服务未能启动，请检查应用日志或重新安装。' }
    }
    if ($Background) { return }
    # A separate Edge profile isolates the app window from the user's browser windows.
    $profile = Join-Path $env:LOCALAPPDATA 'ImaLocalHub\Window'
    $window = Find-HubWindow $profile
    if ($window -ne [IntPtr]::Zero) { [HubWindow]::Restore($window); return }
    $edge = @((Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'), (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'), (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $edge) { throw '请安装 Microsoft Edge 后打开应用。' }
    # Closing the app window must also stop this profile's background browser, otherwise
    # a slow first launch and a second click can enqueue two app windows.
    if (@(Get-HubBrowserProcesses $profile).Count -gt 0) {
        Get-HubBrowserProcesses $profile | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    Start-Process -FilePath $edge -ArgumentList ('--user-data-dir="' + $profile + '" --app="' + $url + '" --no-first-run --no-default-browser-check --disable-background-mode') | Out-Null
    # Hold the launch mutex until the window exists, including rapid double clicks.
    for ($i = 0; $i -lt 100; $i++) {
        Start-Sleep -Milliseconds 200
        $window = Find-HubWindow $profile
        if ($window -ne [IntPtr]::Zero) {
            [HubWindow]::Restore($window)
            # Edge retains later user size/position in this dedicated profile.
            $compactMarker = Join-Path $profile 'compact-layout-v1'
            [HubWindow]::Fit($window, (-not (Test-Path -LiteralPath $compactMarker)))
            New-Item -ItemType File -Path $compactMarker -Force | Out-Null
            return
        }
    }
    throw '窗口启动超时，请稍后再次打开应用。'
} catch {
    if (-not $Background) { Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'ImaLocalHub') | Out-Null }
    exit 1
} finally { if ($owned) { $launcherMutex.ReleaseMutex() }; $launcherMutex.Dispose() }
