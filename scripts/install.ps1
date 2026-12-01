# All Windows installs use the same versioned setup and stable installation identity.
param([string]$SourceDir = (Split-Path $PSScriptRoot -Parent), [string]$SetupPath)
$ErrorActionPreference = 'Stop'
if (-not $SetupPath) {
    $version = (Get-Content -LiteralPath (Join-Path $SourceDir 'package.json') -Raw | ConvertFrom-Json).version
    $SetupPath = Join-Path $SourceDir ('dist\ImaLocalHub-Setup-' + $version + '.exe')
}
if (-not (Test-Path -LiteralPath $SetupPath)) { throw 'Please download the Windows Setup.exe from the project release, or build installer/ImaLocalHub.iss first.' }
$setup = Start-Process -FilePath $SetupPath -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw ('Setup failed: ' + $setup.ExitCode) }
