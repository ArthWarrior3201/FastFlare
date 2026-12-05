#!/usr/bin/env bash
# End-to-end test of a Blaze session on Linux: matchmaking server + relay + real host app + real Chrome player.
# The "game" is a terminal in a fake Steam library; the player types into it through the stream.
# The host PC plays a tone, which the player must hear. Both sides are forced through the relay (TURN).
set -euo pipefail
DEB="$1"
ROOT="$PWD"
sudo apt-get install -y -qq "./$DEB" xvfb openbox xterm imagemagick dbus-x11 pulseaudio pulseaudio-utils coturn >/dev/null

# 1. The relay (the same coturn the VM runs), on this machine's network address
IP="$(hostname -I | awk '{print $1}')"
sudo systemctl stop coturn >/dev/null 2>&1 || true
turnserver -n --listening-port=3478 --listening-ip="$IP" --relay-ip="$IP" --external-ip="$IP" --min-port=49160 --max-port=49260 \
  --use-auth-secret --static-auth-secret=e2e-relay --realm=fastflare --fingerprint --no-cli --log-file=stdout --simple-log > /tmp/turn.log 2>&1 &
sleep 1
echo "relay on $IP:3478"

# 2. Matchmaking server, handing out relay logins
mkdir -p /tmp/ffd
(PORT=8787 FF_SECRET=e2e FF_NTP=0 FF_DATA_DIR=/tmp/ffd FF_TURN_SECRET=e2e-relay FF_TURN_URLS="turn:$IP:3478?transport=udp,turn:$IP:3478?transport=tcp" \
  node "$ROOT/src/server.js" > /tmp/server.log 2>&1 &)

# 3. Sound: a sound server with a virtual speaker that keeps playing a tone (the game's "music")
pulseaudio -D --exit-idle-time=-1 --log-target=stderr 2>/dev/null || pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=speaker >/dev/null
pactl set-default-sink speaker
python3 - <<'PY'
import math, struct, wave
w = wave.open('/tmp/tone.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
w.writeframes(b''.join(struct.pack('<hh', v, v) for v in (int(12000 * math.sin(2 * math.pi * 440 * i / 48000)) for i in range(48000 * 2))))
w.close()
PY
(while true; do paplay /tmp/tone.wav; done) >/dev/null 2>&1 &

# 4. A fake Steam library with one "game": a terminal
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

# 5. A desktop with a window manager, then the Blaze host
export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 2
openbox >/dev/null 2>&1 &
sleep 1
export BLAZE_API=http://127.0.0.1:8787
export BLAZE_DEBUG=1
export BLAZE_FORCE_RELAY=1
export BLAZE_TEST_LAUNCH="$LIB/steamapps/common/BlazeTest/blaze-test-game -geometry 100x30 -fa Monospace -fs 14 -bg '#101030' -fg white"
dbus-launch blaze > /tmp/host.log 2>&1 &
for i in $(seq 1 60); do curl -s localhost:8787/blaze/available | grep -q '"480"' && break; sleep 1; done
echo "available: $(curl -s localhost:8787/blaze/available)"

# 6. The player: real Chrome on the web player
cd "$(mktemp -d)"
npm init -y >/dev/null && npm install --no-audit --no-fund playwright-core@1 >/dev/null
cp "$ROOT/gamecloud/e2e/player.mjs" .
status=0
node player.mjs || status=$?
echo "--- host log"; grep -vE "^\[blaze\] capture|^ ?(a|m|c|o|s|t|v|b)=" /tmp/host.log | tail -80 || true; grep -E "^\[blaze\] capture" /tmp/host.log | tail -3 || true
echo "--- server log"; tail -20 /tmp/server.log || true
echo "--- relay log"; grep -iE "allocation|session|error|refused|401|403" /tmp/turn.log | tail -15 || true
exit $status
