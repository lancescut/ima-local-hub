# All Windows installs use the same versioned setup and stable installation identity.
param([string]$SourceDir = (Split-Path $PSScriptRoot -Parent), [string]$SetupPath)
$ErrorActionPreference = 'Stop'
if (-not $SetupPath) {
    $version = (Get-Content -LiteralPath (Join-Path $SourceDir 'package.json') -Raw | ConvertFrom-Json).version
    $SetupPath = Join-Path $SourceDir ('dist\ImaLocalHub-Setup-' + $version + '.exe')
}
if (-not (Test-Path -LiteralPath $SetupPath)) { throw 'Please download the Windows Setup.exe from the project release, or build installer/ImaLocalHub.iss first.' }
# Start-Process -Wait 会连同安装程序启动的应用（常驻服务和窗口）一起等待，永远不会返回；
# 这里只等待安装程序本身。先取 Handle，否则 Windows PowerShell 可能拿不到 ExitCode。
$setup = Start-Process -FilePath $SetupPath -PassThru
$null = $setup.Handle
$setup.WaitForExit()
if ($setup.ExitCode -ne 0) { throw ('Setup failed: ' + $setup.ExitCode) }
