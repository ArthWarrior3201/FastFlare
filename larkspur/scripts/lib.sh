#!/usr/bin/env bash
# Shared helpers for the Larkspur build scripts.
set -euo pipefail

LARKSPUR_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LARKSPUR_CONF="${LARKSPUR_CONF:-$LARKSPUR_ROOT/larkspur.conf}"

say()  { printf '\033[1;35m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# load_conf: read larkspur.conf into the environment and check every value.
load_conf() {
  [ -f "$LARKSPUR_CONF" ] || die "config not found: $LARKSPUR_CONF"
  # shellcheck disable=SC1090
  . "$LARKSPUR_CONF"

  : "${OS_NAME:?OS_NAME is empty}" "${OS_ID:?OS_ID is empty}" "${OS_VERSION:?OS_VERSION is empty}"
  [[ "$OS_ID" =~ ^[a-z][a-z0-9]{1,30}$ ]] || die "OS_ID must be lowercase letters/digits, starting with a letter (got '$OS_ID')"
  [[ "$OS_NAME" != *'"'* && "$OS_NAME" != *'<'* && "$OS_NAME" != *'&'* ]] || die "OS_NAME cannot contain \" < or &"
  case "${DEFAULT_STYLE:-ask}" in ask|minimal|maximal) ;; *) die "DEFAULT_STYLE must be ask, minimal or maximal";; esac
  case "${SECURE_CHIP:-auto}" in auto|strongbox|tpm|tee|custom|off) ;; *) die "SECURE_CHIP must be auto, strongbox, tpm, tee, custom or off";; esac
  if [ "${SECURE_CHIP}" = custom ] && [ -z "${CUSTOM_CHIP_KEYMINT:-}" ]; then
    die "SECURE_CHIP=custom needs CUSTOM_CHIP_KEYMINT"
  fi
  for c in "${ACCENT_MINIMAL:-}" "${ACCENT_MAXIMAL:-}"; do
    [[ "$c" =~ ^#[0-9A-Fa-f]{6}$ ]] || die "accent colours must look like #RRGGBB (got '$c')"
  done
  case "${BUILD_VARIANT:-user}" in user|userdebug|eng) ;; *) die "BUILD_VARIANT must be user, userdebug or eng";; esac
  [[ "${LITE_RAM_MB:-3072}" =~ ^[0-9]+$ ]] || die "LITE_RAM_MB must be a number"
  [[ "${ZRAM_PERCENT:-60}" =~ ^[0-9]+$ ]] && [ "${ZRAM_PERCENT:-60}" -le 150 ] || die "ZRAM_PERCENT must be 0-150"
  [[ "${LOCKDOWN_AFTER_FAILED_UNLOCKS:-5}" =~ ^[0-9]+$ ]] || die "LOCKDOWN_AFTER_FAILED_UNLOCKS must be a number"
  for t in ${TARGETS:-}; do
    case "$t" in gsi_arm64|pc_x86_64) ;; *) die "unknown target '$t' (gsi_arm64, pc_x86_64)";; esac
  done
  export OS_NAME OS_ID OS_VERSION OS_MAKER AOSP_TAG TARGETS BUILD_VARIANT DEFAULT_STYLE \
         ACCENT_MINIMAL ACCENT_MAXIMAL SECURE_CHIP CUSTOM_CHIP_KEYMINT LOCK_ON_SIM_REMOVAL \
         LOCKDOWN_AFTER_FAILED_UNLOCKS LITE_RAM_MB ZRAM_PERCENT GSI_URL GSI_SHA256
}

# Where the AOSP checkout lives. Override with AOSP_DIR=/big/disk/aosp.
aosp_dir() { echo "${AOSP_DIR:-$LARKSPUR_ROOT/out/aosp}"; }

# ---- Low-memory builds (16 GB machines, WSL) ----------------------------------
# Each parallel compile/link job can take ~2.5 GB at its peak, so on small
# machines fewer jobs is *faster*: running out of RAM stalls everything.
# Override with JOBS=n.
ram_gb()  { awk '/^MemTotal:/ {print int($2/1048576 + 0.5)}' "${LARKSPUR_MEMINFO:-/proc/meminfo}"; }
swap_gb() { awk '/^SwapTotal:/ {print int($2/1048576 + 0.5)}' "${LARKSPUR_MEMINFO:-/proc/meminfo}"; }
build_jobs() {
  if [ -n "${JOBS:-}" ]; then echo "$JOBS"; return; fi
  local cpus="${LARKSPUR_NPROC:-$(nproc)}" by_ram=$(( $(ram_gb) * 2 / 5 ))
  [ "$by_ram" -ge 2 ] || by_ram=2
  [ "$by_ram" -lt "$cpus" ] && echo "$by_ram" || echo "$cpus"
}
is_wsl() { grep -qi microsoft /proc/version 2>/dev/null; }

# Stop early, with the fix, instead of failing hours into a build.
check_build_machine() {
  local dir="$1" ram swap
  ram=$(ram_gb); swap=$(swap_gb)
  if is_wsl; then
    case "$dir" in
      /mnt/*) die "AOSP_DIR=$dir is on the Windows drive. Builds there are 10x slower and break on
       case-sensitive file names. Use a folder in your Linux home, e.g. AOSP_DIR=~/aosp" ;;
    esac
  fi
  if [ "$ram" -lt 32 ] && [ $(( ram + swap )) -lt 40 ]; then
    if is_wsl; then
      die "${ram} GB RAM + ${swap} GB swap is not enough (need ~40 GB together).
       In Windows, create %UserProfile%\\.wslconfig with:
           [wsl2]
           memory=14GB
           swap=32GB
       then run 'wsl --shutdown' in PowerShell and reopen Ubuntu.
       (Set LARKSPUR_SKIP_MEM_CHECK=1 to build anyway.)"
    else
      die "${ram} GB RAM + ${swap} GB swap is not enough (need ~40 GB together). Add swap:
           sudo fallocate -l 32G /swapfile && sudo chmod 600 /swapfile
           sudo mkswap /swapfile && sudo swapon /swapfile
       (Set LARKSPUR_SKIP_MEM_CHECK=1 to build anyway.)"
    fi
  fi
}
