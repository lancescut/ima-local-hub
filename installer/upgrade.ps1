param([ValidateSet('Prepare','Finish','Uninstall')][string]$Mode, [Parameter(Mandatory=$true)][string]$AppDir, [switch]$ResetData)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-common.ps1')
try {
    $target = [IO.Path]::GetFullPath($AppDir).TrimEnd('\')
    if ($target -eq [IO.Path]::GetPathRoot($target).TrimEnd('\')) { throw '安装目录不能是磁盘根目录。' }
    $canonical = Join-Path $env:LOCALAPPDATA 'Programs\ImaLocalHub'
    $roots = @($target, $canonical) | Select-Object -Unique
    if ($Mode -eq 'Prepare' -or $Mode -eq 'Uninstall') {
        foreach ($root in $roots) {
            if (-not (Test-Path -LiteralPath (Join-Path $root 'package.json'))) { continue }
            $verified = Assert-HubRoot $root
            Set-Content -LiteralPath (Join-Path $verified '.upgrading') -Value 'upgrade in progress'
            Stop-HubProcesses $verified
        }
        $task = Get-ScheduledTask -TaskName 'ImaLocalHub' -ErrorAction SilentlyContinue
        if ($task) {
            $knownAction = @($task.Actions | Where-Object { $action = $_.Execute; @($roots | Where-Object { $action.StartsWith($_ + '\', [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 })
            if ($knownAction.Count -eq 0) { throw '同名启动任务不属于本应用，已停止升级。' }
            Unregister-ScheduledTask -TaskName 'ImaLocalHub' -Confirm:$false
        }
        Remove-HubChild ([Environment]::GetFolderPath('Startup')) 'ImaLocalHub.bat'
        $profile = Join-Path $env:LOCALAPPDATA 'ImaLocalHub\Window'
        Get-HubBrowserProcesses $profile | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    }
    if ($Mode -eq 'Uninstall') {
        # funnel --bg 是持久配置：卸载后若不撤销，今后任何占用该端口的程序都会被暴露到公网。
        try { $funnel = Remove-HubFunnel (Join-Path $env:ProgramData 'ImaLocalHub') } catch { $funnel = 'failed' }
        if ($funnel -eq 'failed') { [Console]::Error.WriteLine('未能撤销 Tailscale Funnel 公网映射。'); exit 2 }
    }
    if ($Mode -eq 'Finish') {
        $null = Assert-HubRoot $target
        if (-not $target.Equals($canonical, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath (Join-Path $canonical 'package.json'))) {
            $old = Assert-HubRoot $canonical
            foreach ($name in @('hub.js','package.json','lib','public','runtime','bin','docs','installer','scripts','launch-hub.bat','run-hub.bat','launch.ps1','launch.vbs','windows-common.ps1','upgrade.ps1','icon.ico','README.md','.upgrading')) { Remove-HubChild $old $name }
            Get-ChildItem -LiteralPath $old -File | Where-Object { $_.Name -match '^unins\d{3}\.(exe|dat|msg)$' } | ForEach-Object { Remove-HubChild $old $_.Name }
        }
        if ($ResetData) {
            $dataRoot = Join-Path $env:ProgramData 'ImaLocalHub'
            if (Test-Path -LiteralPath $dataRoot) {
                if ((Get-Item -LiteralPath $dataRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '数据目录不能是链接。' }
                foreach ($name in @('config.json','config.json.tmp','logs')) { Remove-HubChild $dataRoot $name }
            }
            Remove-HubChild (Join-Path $env:LOCALAPPDATA 'ImaLocalHub') 'Window'
        }
        Remove-HubChild $target '.upgrading'
    }
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
