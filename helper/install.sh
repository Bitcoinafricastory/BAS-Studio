#!/bin/bash
# Installs the BAS Studio helper on this Mac so it starts at login and keeps running.
# Run it from the BAS-Studio folder:  bash helper/install.sh
# To remove it:                        bash helper/install.sh --uninstall
set -euo pipefail

LABEL="com.bitcoinafricastory.studio-helper"
DEST="$HOME/Library/Application Support/BAS Studio Helper"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/bas-studio-helper.log"
HERE="$(cd "$(dirname "$0")" && pwd)"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true

if [[ "${1:-}" == "--uninstall" ]]; then
  rm -f "$PLIST"
  rm -rf "$DEST"
  echo "BAS Studio helper removed."
  exit 0
fi

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || { echo "Node isn't installed. Install it from https://nodejs.org and run this again."; exit 1; }
for tool in whisper ffmpeg yt-dlp; do
  command -v "$tool" >/dev/null || echo "Note: $tool isn't installed yet. The helper starts anyway; install $tool before using it."
done

mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cp "$HERE/bas-studio-helper.mjs" "$DEST/bas-studio-helper.mjs"

# launchd starts programs with a bare PATH, so give it the places Homebrew and pip put tools.
TOOL_PATH="/opt/homebrew/bin:/usr/local/bin:$(dirname "$NODE"):$(dirname "$(command -v whisper || echo /usr/bin/whisper)"):/usr/bin:/bin:/usr/sbin:/sbin"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DEST/bas-studio-helper.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$TOOL_PATH</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

launchctl bootstrap "gui/$(id -u)" "$PLIST"

for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:47321/health >/dev/null 2>&1; then
    echo "BAS Studio helper is running. It will start by itself whenever you log in."
    exit 0
  fi
  sleep 1
done
echo "The helper was installed but didn't answer. See $LOG"
exit 1
