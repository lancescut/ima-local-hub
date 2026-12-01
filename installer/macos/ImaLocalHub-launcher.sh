#!/bin/bash
# ImaLocalHub macOS 启动器（.app 双击运行：注册自启、启动守护、打开管理页）
DIR="$(cd "$(dirname "$0")/../Resources" && pwd)"
BUNDLE="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$DIR/app"
RUNTIME="$DIR/runtime/bin/node"
DATA_DIR="$HOME/Library/Application Support/ImaLocalHub"
LOG_DIR="$DATA_DIR/logs"
PLIST="$HOME/Library/LaunchAgents/com.imalocalhub.plist"
URL="http://127.0.0.1:18080"

# 直接从 DMG 运行或被系统随机迁移（App Translocation）时，路径在弹出/重启后失效，
# 不能写入开机自启。提示用户先移到「应用程序」。
case "$BUNDLE" in
  /Volumes/*|*/AppTranslocation/*)
    osascript -e 'display dialog "请先把 ImaLocalHub 拖到「应用程序」文件夹，再从那里打开。" buttons {"好"} default button 1 with title "ImaLocalHub"' >/dev/null 2>&1
    exit 1 ;;
esac

xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
hub_ready() { curl -fsS -m 2 "$URL/api/status" >/dev/null 2>&1; }

# 服务已由本 app 的自启项运行：只打开管理页，不重启服务（与 Windows 行为一致）。
if hub_ready && [ -f "$PLIST" ] && grep -qF "$(xml_escape "$RUNTIME")" "$PLIST"; then
  open "$URL"
  exit 0
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"
# 启动前按大小滚动日志（5MB，保留 1 份）。
for f in "$LOG_DIR/hub.out.log" "$LOG_DIR/hub.err.log"; do
  if [ -f "$f" ] && [ "$(stat -f%z "$f" 2>/dev/null || echo 0)" -gt 5242880 ]; then mv -f "$f" "$f.1"; fi
done

# 注册/刷新 LaunchAgent（登录自启）。KeepAlive 只在异常退出时拉起：
# 第二个实例发现已有服务会正常退出，不应被 launchd 反复重启。
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.imalocalhub</string>
  <key>ProgramArguments</key><array>
    <string>$(xml_escape "$RUNTIME")</string><string>$(xml_escape "$APP_DIR/hub.js")</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG_DIR/hub.out.log")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG_DIR/hub.err.log")</string>
</dict></plist>
EOF
launchctl unload "$PLIST" 2>/dev/null
# 清理旧版脚本安装遗留的实例与隧道。
pkill -f "ImaLocalHub.*hub.js" 2>/dev/null
pkill -f '(^|/)cloudflared tunnel --url http://127[.]0[.]0[.]1:(18081|18082)( |$)' 2>/dev/null || true
launchctl load "$PLIST"

for _ in $(seq 1 30); do hub_ready && break; sleep 0.5; done
open "$URL"
