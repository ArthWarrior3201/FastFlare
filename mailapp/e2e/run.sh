#!/usr/bin/env bash
# usage: run.sh OUT_DIR DEBUG_V1.apk DEBUG_V2.apk RELEASE_SIGNED.apk   (with an emulator running)
set -uo pipefail
cd "$(dirname "$0")"; mkdir -p "$1/feed"
python3 mock.py "$1/feed" > /dev/null 2>&1 & M=$!
sleep 1; adb wait-for-device; adb logcat -c || true
node run.mjs "$@" 2>&1 | tee "$1/log.txt"; S=${PIPESTATUS[0]}
[ "$S" = 0 ] || adb logcat -d | grep -E "FATAL|AndroidRuntime|chromium|fastflare" | tail -60 | tee -a "$1/log.txt"
rm -rf "$1/feed"; kill $M; exit "$S"
