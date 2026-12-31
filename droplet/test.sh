#!/usr/bin/env bash
# Starts a packed build the way the droplet does, with no private settings,
# and checks that every page opens and everything private stays locked.
#   droplet/test.sh build.tar.gz
set -euo pipefail
DIR="$(mktemp -d)"; PORT=3401; BASE="http://127.0.0.1:$PORT"
tar -xzf "$1" -C "$DIR"
env -i PATH="$PATH" NODE_ENV=production HOSTNAME=127.0.0.1 PORT=$PORT STUDIO_HOSTED=1 \
  node --max-old-space-size=192 "$DIR/server.js" > "$DIR/log" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; rm -rf "$DIR"' EXIT
fail() { echo "FAILED: $*"; cat "$DIR/log"; exit 1; }
code() { curl -s -m 20 -o /dev/null -w '%{http_code}' "$@"; }

for _ in $(seq 1 40); do [[ "$(code "$BASE/")" == 200 ]] && break; sleep 0.5; done
for p in / /leads /draft /edit /distribute /newsletter /outreach /sources /settings /bas-logo-icon.png; do
  [[ "$(code "$BASE$p")" == 200 ]] || fail "$p answered $(code "$BASE$p")"
done
for p in /api/transcribe /api/meetings /api/leads /api/settings /api/sources; do
  [[ "$(code "$BASE$p")" == 401 ]] || fail "$p isn't locked: it answered $(code "$BASE$p")"
done
[[ "$(code -X POST -H 'Content-Type: application/json' -d '{"passcode":"guess-guess"}' "$BASE/api/auth/login")" != 200 ]] || fail "signed in without a passcode"
echo "Memory used: $(( $(ps -o rss= -p $PID) / 1024 )) MB"
echo "All checks passed."
