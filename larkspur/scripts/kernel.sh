#!/usr/bin/env bash
# Build the PC/VM kernel: Android's common kernel (android15-6.6) with GKI's
# config plus device/larkspur/pc_x86_64/kernel/larkspur_pc.config.
# Output: device/larkspur/pc_x86_64/prebuilt/{kernel,modules/*.ko}
# Uses the clang that ships in the AOSP tree, so run scripts/sync.sh first.
. "$(dirname "$0")/lib.sh"
load_conf
A="$(aosp_dir)"
K="${KERNEL_DIR:-$LARKSPUR_ROOT/out/kernel}"
D="$LARKSPUR_ROOT/device/larkspur/pc_x86_64"
BRANCH="${KERNEL_BRANCH:-android15-6.6}"

clang_dir=$(ls -d "$A"/prebuilts/clang/host/linux-x86/clang-r* 2>/dev/null | sort -V | tail -1)
[ -n "$clang_dir" ] || die "no AOSP clang found under $A/prebuilts (run scripts/sync.sh)"
export PATH="$clang_dir/bin:$PATH"

if [ ! -d "$K/.git" ]; then
  say "cloning kernel/common $BRANCH"
  git clone --depth=1 -b "$BRANCH" https://android.googlesource.com/kernel/common "$K"
fi
cd "$K"
MK=(make -j"$(build_jobs)" ARCH=x86_64 LLVM=1 LLVM_IAS=1 O="$K/out")
"${MK[@]}" gki_defconfig
scripts/kconfig/merge_config.sh -m -O "$K/out" "$K/out/.config" "$D/kernel/larkspur_pc.config"
"${MK[@]}" olddefconfig
# Every option we asked for must survive (a typo or missing dependency is silently dropped otherwise).
missing=0
while IFS= read -r line; do
  case "$line" in CONFIG_*=*) grep -qx "$line" "$K/out/.config" || { warn "not applied: $line"; missing=1; };; esac
done < "$D/kernel/larkspur_pc.config"
[ "$missing" = 0 ] || warn "some options did not apply; check their dependencies with 'make menuconfig'"
"${MK[@]}" bzImage modules
mkdir -p "$D/prebuilt/modules"
cp "$K/out/arch/x86/boot/bzImage" "$D/prebuilt/kernel"
find "$K/out" -name '*.ko' -exec cp {} "$D/prebuilt/modules/" \;
say "kernel ready: $D/prebuilt/kernel ($(ls "$D/prebuilt/modules" | wc -l) modules)"
