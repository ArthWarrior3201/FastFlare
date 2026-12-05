#!/usr/bin/env bash
# End-to-end test of a Blaze session on Linux: matchmaking server + real host app + real Chrome player.
# The "game" is a terminal in a fake Steam library; the player types into it through the stream.
set -euo pipefail
DEB="$1"
ROOT="$PWD"
sudo apt-get install -y -qq "./$DEB" xvfb openbox xterm imagemagick dbus-x11 >/dev/null

# 1. Matchmaking server
mkdir -p /tmp/ffd
(PORT=8787 FF_SECRET=e2e FF_NTP=0 FF_DATA_DIR=/tmp/ffd node "$ROOT/src/server.js" > /tmp/server.log 2>&1 &)

# 2. A fake Steam library with one "game": a terminal
LIB="$HOME/.steam/steam"
mkdir -p "$LIB/steamapps/common/BlazeTest"
cp /usr/bin/xterm "$LIB/steamapps/common/BlazeTest/blaze-test-game"
cat > "$LIB/steamapps/appmanifest_480.acf" <<'ACF'
"AppState"
{
	"appid"		"480"
	"name"		"Spacewar"
	"StateFlags"		"4"
	"installdir"		"BlazeTest"
}
ACF
DATA="$HOME/.local/share/io.github.arthwarrior3201.blaze"
mkdir -p "$DATA"
echo '{"hosting":true,"offered":["480"],"max_minutes":30}' > "$DATA/host.json"

# 3. A desktop with a window manager, then the Blaze host
export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 2
openbox >/dev/null 2>&1 &
sleep 1
export BLAZE_API=http://127.0.0.1:8787
export BLAZE_DEBUG=1
export BLAZE_TEST_LAUNCH="$LIB/steamapps/common/BlazeTest/blaze-test-game -geometry 100x30 -fa Monospace -fs 14 -bg '#101030' -fg white"
dbus-launch blaze > /tmp/host.log 2>&1 &
for i in $(seq 1 60); do curl -s localhost:8787/blaze/available | grep -q '"480"' && break; sleep 1; done
echo "available: $(curl -s localhost:8787/blaze/available)"

# 4. The player: real Chrome on the web player
cd "$(mktemp -d)"
npm init -y >/dev/null && npm install --no-audit --no-fund playwright-core@1 >/dev/null
cp "$ROOT/gamecloud/e2e/player.mjs" .
status=0
node player.mjs || status=$?
echo "--- host log"; grep -vE "^\[blaze\] capture" /tmp/host.log | grep -vE "a=candidate|a=rtcp-fb|a=extmap" | head -120 || true; grep -E "^\[blaze\] capture" /tmp/host.log | tail -3 || true
echo "--- server log"; tail -20 /tmp/server.log || true
exit $status
