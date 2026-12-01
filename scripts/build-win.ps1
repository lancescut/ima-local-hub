# 构建 Windows 安装包：版本号唯一来源为 package.json，输出 dist\ImaLocalHub-Setup-<版本>.exe 及 .sha256。
# 需要 installer\runtime-win\node.exe（见 installer\runtime.json）与 Inno Setup 6。
param([string]$Iscc = 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "package.json 版本号无效: $version" }
if (-not (Test-Path -LiteralPath (Join-Path $root 'installer\runtime-win\node.exe'))) { throw '缺少 installer\runtime-win\node.exe，请先按 installer\runtime.json 准备内嵌运行时。' }
if (-not (Test-Path -LiteralPath $Iscc)) { throw "未找到 Inno Setup 编译器: $Iscc" }
& $Iscc /Q "/DMyAppVersion=$version" (Join-Path $root 'installer\ImaLocalHub.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno Setup 编译失败（$LASTEXITCODE）" }
$name = "ImaLocalHub-Setup-$version.exe"
$exe = Join-Path $root "dist\$name"
if (-not (Test-Path -LiteralPath $exe)) { throw "未生成安装包: $exe" }
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$exe.sha256", "$hash  $name`n", (New-Object Text.UTF8Encoding($false)))
Write-Output "$hash  $name"
