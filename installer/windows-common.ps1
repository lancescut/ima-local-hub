# Shared by the launcher, upgrade helper and isolated tests. No actions on import.
function Get-HubProcesses([string]$Root) {
    $rootPath = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $hubPath = Join-Path $rootPath 'hub.js'
    @(Get-CimInstance Win32_Process | Where-Object {
        ($_.Name -eq 'node.exe' -and ($_.CommandLine -match ([regex]::Escape($hubPath) + '("|\s|$)') -or ($_.ExecutablePath -eq (Join-Path $rootPath 'runtime\node.exe') -and $_.CommandLine -match '(?i)("|\s)hub\.js("|\s|$)'))) -or
        ($_.Name -eq 'cloudflared.exe' -and $_.ExecutablePath -eq (Join-Path $rootPath 'bin\cloudflared.exe'))
    })
}
function Assert-HubRoot([string]$Root) {
    $resolved = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ($resolved -eq [IO.Path]::GetPathRoot($resolved).TrimEnd('\') -or (Test-Path -LiteralPath (Join-Path $resolved '.git'))) { throw '拒绝操作根目录或源码目录。' }
    if ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '应用目录不能是链接。' }
    $pkg = Get-Content -LiteralPath (Join-Path $resolved 'package.json') -Raw | ConvertFrom-Json
    if ($pkg.name -ne 'ima-local-hub') { throw '无法确认旧应用目录，升级已停止。' }
    return $resolved
}
function Stop-HubProcesses([string]$Root) {
    $ownedProcesses = @(Get-HubProcesses $Root)
    $ownerIds = @($ownedProcesses | ForEach-Object { $_.ProcessId })
    $children = @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.ParentProcessId -in $ownerIds })
    foreach ($p in @($children) + @($ownedProcesses) | Sort-Object ProcessId -Unique) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $p.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
        if (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue) { throw '旧版仍在运行，无法继续更新。' }
    }
}
function Get-HubBrowserProcesses([string]$Profile) {
    $pattern = '(?:^|\s)--user-data-dir=(?:"' + [regex]::Escape($Profile) + '"|' + [regex]::Escape($Profile) + '(?=\s|$))'
    @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -match $pattern })
}
function Remove-HubChild([string]$Root, [string]$Name) {
    $resolved = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ((Test-Path -LiteralPath $resolved) -and ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '清理根目录不能是链接。' }
    $target = [IO.Path]::GetFullPath((Join-Path $resolved $Name))
    if (-not $target.StartsWith($resolved + '\', [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($target) -ne $Name) { throw '清理路径超出应用目录。' }
    if (Test-Path -LiteralPath $target) {
        $item = Get-Item -LiteralPath $target
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '拒绝清理链接目录。' }
        if ($item.PSIsContainer) {
            if (Get-ChildItem -LiteralPath $target -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) { throw '目录中存在链接，停止清理。' }
            Remove-Item -LiteralPath $target -Recurse -Force
        } else { Remove-Item -LiteralPath $target -Force }
    }
}
function Step-HubLog([string]$Path, [long]$MaxBytes = 5MB) {
    # 启动前按大小滚动：超过上限时改名为 .1（覆盖更早的一份），每个日志最多占用约 2 倍上限。
    if ((Test-Path -LiteralPath $Path) -and (Get-Item -LiteralPath $Path).Length -gt $MaxBytes) {
        Move-Item -LiteralPath $Path -Destination ($Path + '.1') -Force
    }
}
function Remove-HubFunnel([string]$DataRoot, [string]$TailscaleExe) {
    # 卸载用：只撤销指向本应用代理端口的 Funnel 映射，同端口有其他服务时不动。
    # 返回 removed / absent / other-service / no-tailscale；无法读取或撤销时抛出异常。
    $proxyPort = 18081; $publicPort = 8443
    $configFile = Join-Path $DataRoot 'config.json'
    if (Test-Path -LiteralPath $configFile) {
        $cfg = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
        if ($cfg.ports.proxy) { $proxyPort = [int]$cfg.ports.proxy }
        if ($cfg.entrances.tailscale.publicPort) { $publicPort = [int]$cfg.entrances.tailscale.publicPort }
    }
    if (-not $TailscaleExe) {
        $TailscaleExe = @((Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'), (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
    }
    if (-not $TailscaleExe) { return 'no-tailscale' }
    # Windows PowerShell 5.1 在 Stop 模式下会把原生程序的 stderr 当作终止错误，这里临时放宽并只看退出码。
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        $raw = & $TailscaleExe funnel status --json 2>$null
        if ($LASTEXITCODE -ne 0) { throw '无法读取 Funnel 状态' }
        $status = ($raw -join "`n") | ConvertFrom-Json
        $targets = @("http://127.0.0.1:$proxyPort", "http://localhost:$proxyPort")
        $ours = $false
        if ($status.Web) {
            foreach ($site in @($status.Web.PSObject.Properties)) {
                if (-not $site.Name.EndsWith(":$publicPort")) { continue }
                foreach ($handler in @($site.Value.Handlers.PSObject.Properties)) {
                    if ($handler.Name -ne '/' -or $targets -notcontains $handler.Value.Proxy) { return 'other-service' }
                }
                $ours = $true
            }
        }
        if (-not $ours) { return 'absent' }
        & $TailscaleExe funnel "--https=$publicPort" "$proxyPort" off 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Funnel 撤销失败' }
        return 'removed'
    } finally { $ErrorActionPreference = $previous }
}
function Find-HubWindow([string]$Profile) {
    if (-not ('HubWindow' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class HubWindow {
  delegate bool Callback(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
  public static void Fit(IntPtr hwnd, bool firstCompactLaunch) {
    // Read/move in physical coordinates, avoiding double scaling under Windows
    // display scaling when the PowerShell launcher itself is DPI-unaware.
    IntPtr previous = IntPtr.Zero;
    try {
      try { previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
      FitCore(hwnd, firstCompactLaunch);
    } finally { if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous); }
  }
  static void FitCore(IntPtr hwnd, bool firstCompactLaunch) {
    Rect rect; if (!GetWindowRect(hwnd, out rect)) return;
    var info = new MonitorInfo(); info.Size = Marshal.SizeOf(info);
    if (!GetMonitorInfo(MonitorFromWindow(hwnd, 2), ref info)) return;
    double scale = 1; try { scale = Math.Max(1, GetDpiForWindow(hwnd) / 96.0); } catch (EntryPointNotFoundException) { }
    var work = info.Work;
    int width = Math.Min(work.Right - work.Left, firstCompactLaunch ? (int)(920 * scale) : rect.Right - rect.Left);
    int height = Math.Min(work.Bottom - work.Top, firstCompactLaunch ? (int)(680 * scale) : rect.Bottom - rect.Top);
    int x = firstCompactLaunch ? work.Left + (work.Right - work.Left - width) / 2 : Math.Max(work.Left, Math.Min(rect.Left, work.Right - width));
    int y = firstCompactLaunch ? work.Top + (work.Bottom - work.Top - height) / 2 : Math.Max(work.Top, Math.Min(rect.Top, work.Bottom - height));
    SetWindowPos(hwnd, IntPtr.Zero, x, y, width, height, 0x0004 | 0x0010);
  }
  public static IntPtr Find(int[] pids) {
    IntPtr found = IntPtr.Zero;
    var owners = new HashSet<int>(pids);
    EnumWindows((h, d) => { uint pid; GetWindowThreadProcessId(h, out pid);
      if (IsWindowVisible(h) && owners.Contains((int)pid)) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  public static void Restore(IntPtr hwnd) { ShowWindowAsync(hwnd, 9); SetForegroundWindow(hwnd); }
}
'@
    }
    $owners = @(Get-HubBrowserProcesses $Profile | ForEach-Object { [int]$_.ProcessId })
    return [HubWindow]::Find([int[]]$owners)
}
