#!/usr/bin/env bash
# Build Larkspur. With no arguments it builds every target in larkspur.conf's TARGETS.
#   scripts/build.sh                 # everything
#   scripts/build.sh pc_x86_64       # just the VM/PC .iso
#   scripts/build.sh gsi_arm64       # just the phone system image
# Results land in out/release/.
. "$(dirname "$0")/lib.sh"
load_conf
"$LARKSPUR_ROOT/scripts/configure.sh"

A="$(aosp_dir)"
[ -f "$A/build/envsetup.sh" ] || die "no AOSP tree at $A. Run scripts/sync.sh first (or set AOSP_DIR)."
[ "${LARKSPUR_SKIP_MEM_CHECK:-0}" = 1 ] || check_build_machine "$A"
J=$(build_jobs)
say "building with $J parallel jobs ($(ram_gb) GB RAM, $(swap_gb) GB swap; override with JOBS=n)"
if [ "$(ram_gb)" -lt 32 ]; then
  # Skip API-compatibility checks (metalava): the biggest memory spike, and only
  # needed when changing Android's public API, which Larkspur never does.
  export WITHOUT_CHECK_API=true
fi
REL="$LARKSPUR_ROOT/out/release"
mkdir -p "$REL"

# Copy (not symlink: Soong does not follow symlinked directories) our trees in.
say "copying vendor/larkspur and device/larkspur into the AOSP tree"
rsync -a --delete --exclude '/packages/build' --exclude '/packages/.gradle' --exclude '**/build/' \
  "$LARKSPUR_ROOT/vendor/larkspur/" "$A/vendor/larkspur/"
rsync -a --delete "$LARKSPUR_ROOT/device/larkspur/" "$A/device/larkspur/"

targets=("$@")
[ ${#targets[@]} -gt 0 ] || read -r -a targets <<< "$TARGETS"

# AOSP product name -> the PRODUCT_DEVICE output directory it builds into.
declare -A DEVICE_DIR=([gsi_arm64]=generic_arm64 [pc_x86_64]=pc_x86_64)

for t in "${targets[@]}"; do
  product="larkspur_${t}"
  say "building $product ($BUILD_VARIANT)"
  (
    cd "$A"
    set +u
    # shellcheck disable=SC1091
    . build/envsetup.sh
    lunch "${product}-trunk_staging-${BUILD_VARIANT}"
    case "$t" in
      gsi_arm64) m -j"$J" systemimage vbmetaimage ;;
      pc_x86_64) m -j"$J" systemimage vendorimage ramdisk ;;
    esac
  )
  out="$A/out/target/product/${DEVICE_DIR[$t]}"
  case "$t" in
    gsi_arm64)
      cp "$out/system.img" "$REL/${OS_ID}-${OS_VERSION}-gsi-arm64.img"
      ;;
    pc_x86_64)
      "$LARKSPUR_ROOT/scripts/mkiso.sh" "$out" "$REL/${OS_ID}-${OS_VERSION}-x86_64.iso"
      ;;
  esac
done
( cd "$REL" && sha256sum ./*.img ./*.iso 2>/dev/null > SHA256SUMS || true )
say "done. Files in $REL:"
ls -lh "$REL"
