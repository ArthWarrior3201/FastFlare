#!/usr/bin/env bash
# Tests for the Larkspur build scripts and the boot-time tuner. No AOSP needed.
#   tests/run.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  ok   %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/       /'; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

echo "configure.sh"
out=$("$ROOT/scripts/configure.sh" 2>&1); [ $? = 0 ] && ok "default larkspur.conf is valid" || bad "default larkspur.conf is valid" "$out"
mk="$ROOT/vendor/larkspur/config/generated.mk"
check "writes ro.larkspur.name" grep -q 'ro.larkspur.name=Larkspur' "$mk"
check "writes the secure chip policy" grep -q 'ro.larkspur.secure_chip=auto' "$mk"

conf_with() { sed "s|^$1=.*|$1=\"$2\"|" "$ROOT/larkspur.conf" > "$T/c.conf"; }
for case in "SECURE_CHIP bogus" "DEFAULT_STYLE fancy" "ACCENT_MAXIMAL red" "OS_ID Bad-Name" "TARGETS gsi_arm64,pc" "ZRAM_PERCENT 900"; do
  set -- $case
  conf_with "$1" "$2"
  if LARKSPUR_CONF="$T/c.conf" "$ROOT/scripts/configure.sh" >/dev/null 2>&1; then bad "rejects $1=$2"; else ok "rejects $1=$2"; fi
done
conf_with SECURE_CHIP custom
if LARKSPUR_CONF="$T/c.conf" "$ROOT/scripts/configure.sh" >/dev/null 2>&1; then bad "custom chip needs CUSTOM_CHIP_KEYMINT"; else ok "custom chip needs CUSTOM_CHIP_KEYMINT"; fi
sed -e 's|^SECURE_CHIP=.*|SECURE_CHIP="custom"|' -e 's|^CUSTOM_CHIP_KEYMINT=.*|CUSTOM_CHIP_KEYMINT="android.hardware.security.keymint.IKeyMintDevice/mychip"|' \
    -e 's|^OS_NAME=.*|OS_NAME="Brookside"|' "$ROOT/larkspur.conf" > "$T/c.conf"
LARKSPUR_CONF="$T/c.conf" "$ROOT/scripts/configure.sh" >/dev/null 2>&1 && grep -q 'ro.larkspur.name=Brookside' "$mk" \
  && grep -q 'keymint=android.hardware.security.keymint.IKeyMintDevice/mychip' "$mk" \
  && ok "a renamed OS with a custom chip configures" || bad "a renamed OS with a custom chip configures"
"$ROOT/scripts/configure.sh" >/dev/null 2>&1 # restore defaults

echo "low-memory build settings"
jobs_for() { printf 'MemTotal: %s kB\nSwapTotal: %s kB\n' "$1" "$2" > "$T/mi"
  ( . "$ROOT/scripts/lib.sh"; LARKSPUR_MEMINFO="$T/mi" LARKSPUR_NPROC="$3" build_jobs ); }
[ "$(jobs_for 16300000 0 16)" = 6 ] && ok "16 GB, 16 threads -> 6 jobs" || bad "16 GB, 16 threads -> 6 jobs (got $(jobs_for 16300000 0 16))"
[ "$(jobs_for 16300000 0 4)" = 4 ] && ok "16 GB, 4 threads -> 4 jobs" || bad "16 GB, 4 threads -> 4 jobs"
[ "$(jobs_for 67000000 0 32)" = 25 ] && ok "64 GB, 32 threads -> 25 jobs" || bad "64 GB, 32 threads -> 25 jobs (got $(jobs_for 67000000 0 32))"
mem_ok() { printf 'MemTotal: %s kB\nSwapTotal: %s kB\n' "$1" "$2" > "$T/mi"
  ( . "$ROOT/scripts/lib.sh"; LARKSPUR_MEMINFO="$T/mi" check_build_machine /home/x/aosp ) >/dev/null 2>&1; }
mem_ok 14600000 0 && bad "14 GB without swap is refused" || ok "14 GB without swap is refused"
mem_ok 14600000 33554432 && ok "14 GB + 32 GB swap is accepted" || bad "14 GB + 32 GB swap is accepted"
mem_ok 67000000 0 && ok "64 GB needs no swap" || bad "64 GB needs no swap"

echo "larkspur-tune (boot-time sizing)"
fake() { # fake <ram_kb> <cores> [tpm] [swap_active]
  local r="$T/root_$1_$2"; rm -rf "$r"
  mkdir -p "$r/proc/sys/vm" "$r/sys/block/zram0" "$r/sys/block/sda/queue" "$r/sys/kernel/mm/lru_gen" "$r/dev"
  echo "MemTotal:       $1 kB" > "$r/proc/meminfo"
  : > "$r/proc/cpuinfo"; for i in $(seq 1 "$2"); do echo "processor : $i" >> "$r/proc/cpuinfo"; done
  echo "Filename Type Size Used Priority" > "$r/proc/swaps"
  [ "${4:-}" = swap ] && echo "/dev/block/zram0 partition 1 0 -2" >> "$r/proc/swaps"
  echo "lzo [lz4] zstd" > "$r/sys/block/zram0/comp_algorithm"; echo 0 > "$r/sys/block/zram0/disksize"
  echo 0 > "$r/proc/sys/vm/page-cluster"; echo 60 > "$r/proc/sys/vm/swappiness"
  echo n > "$r/sys/kernel/mm/lru_gen/enabled"; echo 0 > "$r/sys/kernel/mm/lru_gen/min_ttl_ms"
  echo 4096 > "$r/sys/block/sda/queue/read_ahead_kb"
  if [ -n "${3:-}" ]; then mkdir -p "$r/sys/class/tpm/tpm0"; echo "$3" > "$r/sys/class/tpm/tpm0/tpm_version_major"; fi
  echo "$r"
}
tune() { LARKSPUR_ROOTFS="$1" LARKSPUR_DRY_RUN=1 sh "$ROOT/vendor/larkspur/prebuilt/bin/larkspur-tune"; }
expect_class() { # name ram_kb cores class
  local o; o=$(tune "$(fake "$2" "$3")")
  echo "$o" | grep -qx "setprop ro.larkspur.ram_class $4" && ok "$1 -> $4" || bad "$1 -> $4" "$o"
}
expect_class "2 GB phone (1.8 GB visible), 8 cores" 1887436 8 go
expect_class "3 GB phone (2.8 GB visible), 8 cores" 2936012 8 lite
expect_class "4 GB phone, 4 cores (old quad-core)" 3774873 4 lite
expect_class "6 GB phone, 8 cores" 5767168 8 standard
expect_class "12 GB phone, 8 cores" 11744051 8 standard
expect_class "1 GB Android Go phone" 900000 4 go
expect_class "8 GB VM with 2 vCPUs" 8000000 2 lite

o=$(tune "$(fake 3774873 8)")
echo "$o" | grep -q 'write lz4 > /sys/block/zram0/comp_algorithm' && ok "sets up zram with lz4 when there is no swap" || bad "sets up zram with lz4" "$o"
check "init sets zram-friendly page-cluster" grep -q 'write /proc/sys/vm/page-cluster 0' "$ROOT/vendor/larkspur/prebuilt/etc/init/larkspur.rc"
check "init turns on multi-gen LRU" grep -q 'write /sys/kernel/mm/lru_gen/enabled y' "$ROOT/vendor/larkspur/prebuilt/etc/init/larkspur.rc"
echo "$o" | grep -q '/proc/sys\|lru_gen\|read_ahead' && bad "tuner writes only zram (least privilege)" "$o" || ok "tuner writes only zram (least privilege)"
size=$(echo "$o" | sed -n 's|^write \([0-9]*\) > /sys/block/zram0/disksize|\1|p')
[ "$size" = $((3774873 * 60 / 100 * 1024)) ] && ok "zram is 60% of RAM" || bad "zram is 60% of RAM (got $size)"
o=$(tune "$(fake 3774873 8 "" swap)")
echo "$o" | grep -q 'zram0/disksize' && bad "leaves vendor swap alone" "$o" || ok "leaves vendor swap alone"
o=$(tune "$(fake 8000000 8 2)"); echo "$o" | grep -qx 'setprop ro.larkspur.tpm 2' && ok "reports a TPM 2.0" || bad "reports a TPM 2.0" "$o"
o=$(tune "$(fake 8000000 8)");   echo "$o" | grep -qx 'setprop ro.larkspur.tpm 0' && ok "reports no TPM" || bad "reports no TPM" "$o"

echo "init rc"
rc="$ROOT/vendor/larkspur/prebuilt/etc/init/larkspur.rc"
for c in go lite standard; do check "handles ram_class=$c" grep -q "on property:ro.larkspur.ram_class=$c" "$rc"; done
# The build must not pre-set what the tuner decides at boot (ro.* can be set only once).
if grep -rhoE '(dalvik\.vm\.heap[a-z]*|ro\.lmk\.[a-z_]*|ro\.surface_flinger\.supports_background_blur)=' "$ROOT/vendor/larkspur/config" | grep -q .; then
  bad "build files leave runtime-tuned properties unset"
else ok "build files leave runtime-tuned properties unset"; fi

echo "shell syntax"
for f in "$ROOT"/scripts/*.sh "$ROOT/vendor/larkspur/prebuilt/bin/larkspur-tune" \
         "$ROOT/device/larkspur/pc_x86_64/initrd/init" "$ROOT/device/larkspur/pc_x86_64/initrd/larkspur-install"; do
  interp=$(head -1 "$f" | grep -q bash && echo bash || echo sh)
  check "$(basename "$f") parses ($interp)" "$interp" -n "$f"
done
if command -v shellcheck >/dev/null; then
  check "shellcheck (errors only)" shellcheck -S error "$ROOT"/scripts/*.sh "$ROOT/vendor/larkspur/prebuilt/bin/larkspur-tune"
fi

echo "mkiso.sh"
if command -v grub-mkrescue >/dev/null && command -v xorriso >/dev/null && command -v busybox >/dev/null; then
  P="$T/product"; mkdir -p "$P"
  head -c 2000000 /dev/urandom > "$P/kernel"; head -c 3000000 /dev/zero > "$P/system.img"; head -c 1000000 /dev/zero > "$P/vendor.img"
  out=$("$ROOT/scripts/mkiso.sh" "$P" "$T/test.iso" 2>&1)
  if [ -f "$T/test.iso" ]; then
    ok "builds a hybrid ISO"
    list=$(xorriso -indev "$T/test.iso" -find / -type f 2>/dev/null)
    for f in /kernel /initrd.img /system.img /vendor.img /larkspur.id /boot/grub/grub.cfg /EFI/larkspur/BOOTX64.EFI; do
      echo "$list" | grep -q "'$f'" && ok "ISO contains $f" || bad "ISO contains $f"
    done
    xorriso -osirrox on -indev "$T/test.iso" -extract /initrd.img "$T/initrd.img" -extract /boot/grub/grub.cfg "$T/grub.cfg" >/dev/null 2>&1
    files=$(gzip -dc "$T/initrd.img" | cpio -t 2>/dev/null)
    for f in init bin/busybox bin/larkspur-install bin/sfdisk bin/mkfs.fat larkspur.id; do
      echo "$files" | grep -qx "$f" && ok "initrd has $f" || bad "initrd has $f"
    done
    check "GRUB menu offers live, installed and install" sh -c "grep -c menuentry '$T/grub.cfg' | grep -qx 4"
    check "GRUB passes enforcing SELinux" grep -q 'androidboot.selinux=enforcing' "$T/grub.cfg"
  else
    bad "builds a hybrid ISO" "$out"
  fi
else
  echo "  skip (install grub-pc-bin grub-efi-amd64-bin xorriso mtools busybox-static fdisk to run)"
fi

echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
