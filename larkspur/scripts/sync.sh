#!/usr/bin/env bash
# Download the Android 15 source (AOSP) that Larkspur builds on.
# Needs ~350 GB free disk, 32 GB+ RAM (64 GB recommended) and a fast connection.
#   AOSP_DIR=/big/disk/aosp scripts/sync.sh
. "$(dirname "$0")/lib.sh"
load_conf
A="$(aosp_dir)"
mkdir -p "$A"

free_gb=$(df -Pk "$A" | awk 'NR==2 {print int($4/1048576)}')
[ "$free_gb" -ge 300 ] || warn "only ${free_gb} GB free at $A; a full Android 15 build needs about 350 GB"
mem_gb=$(awk '/MemTotal/ {print int($2/1048576)}' /proc/meminfo)
[ "$mem_gb" -ge 30 ] || warn "only ${mem_gb} GB RAM; expect a very slow build (or add swap)"

if ! command -v repo >/dev/null; then
  say "installing the repo tool to ~/.local/bin"
  mkdir -p ~/.local/bin
  curl -fsSL https://storage.googleapis.com/git-repo-downloads/repo -o ~/.local/bin/repo
  chmod +x ~/.local/bin/repo
  export PATH="$HOME/.local/bin:$PATH"
fi

tag="$AOSP_TAG"
if [ "$tag" = latest ]; then
  tag=$(git ls-remote --tags https://android.googlesource.com/platform/manifest 'android-15.0.0_r*' \
        | sed -n 's#.*refs/tags/\(android-15\.0\.0_r[0-9]*\)$#\1#p' | sort -V | tail -1)
  [ -n "$tag" ] || die "could not find an android-15.0.0 tag"
fi
say "syncing AOSP $tag into $A"
cd "$A"
repo init -u https://android.googlesource.com/platform/manifest -b "$tag" \
  --depth=1 --clone-filter=blob:limit=10M --partial-clone -g default,-darwin,-mips
repo sync -c -j"$(nproc)" --no-tags --no-clone-bundle --optimized-fetch --force-sync
echo "$tag" > "$A/.larkspur-aosp-tag"
say "done. Next: scripts/build.sh"
