#!/usr/bin/env bash
# Package a built pc_x86_64 product into a bootable hybrid .iso
# (BIOS + UEFI, works burned to a USB stick, a DVD, or attached to a VM).
#   scripts/mkiso.sh <aosp product out dir> <output.iso>
# Host packages: grub-pc-bin grub-efi-amd64-bin grub-common xorriso mtools
#                busybox-static fdisk dosfstools cpio
. "$(dirname "$0")/lib.sh"
load_conf
OUT="${1:?product out dir}"; ISO="${2:?output .iso}"
for f in kernel system.img vendor.img; do [ -f "$OUT/$f" ] || die "missing $OUT/$f"; done
for t in grub-mkrescue grub-mkstandalone xorriso cpio; do command -v "$t" >/dev/null || die "install $t"; done
BUSYBOX=$(command -v busybox) || die "install busybox-static"
file -L "$BUSYBOX" | grep -q 'statically linked' || die "busybox must be the static build (busybox-static)"

D="$LARKSPUR_ROOT/device/larkspur/pc_x86_64"
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
ID="${OS_ID}-${OS_VERSION}-$(date +%Y%m%d%H%M)"

# --- initrd ------------------------------------------------------------------
say "making the initrd"
R="$W/initrd"; mkdir -p "$R/bin" "$R/lib64" "$R/lib/x86_64-linux-gnu"
cp "$BUSYBOX" "$R/bin/busybox"
cp "$D/initrd/init" "$R/init"
cp "$D/initrd/larkspur-install" "$R/bin/larkspur-install"
echo "$ID" > "$R/larkspur.id"
# The installer needs sfdisk and mkfs.fat; copy them with their libraries.
for b in sfdisk mkfs.fat; do
  p=$(command -v "$b") || die "install $b (packages: fdisk, dosfstools)"
  cp "$p" "$R/bin/"
  ldd "$p" | grep -o '/[^ ]*' | while read -r lib; do cp -n "$lib" "$R$lib" 2>/dev/null || cp -n "$lib" "$R/lib64/"; done
done
( cd "$R" && find . | cpio -o -H newc --quiet | gzip -9 ) > "$W/initrd.img"

# --- ISO tree ------------------------------------------------------------------
say "assembling the ISO tree"
I="$W/iso"; mkdir -p "$I/boot/grub" "$I/EFI/larkspur"
cp "$OUT/kernel" "$I/kernel"
cp "$W/initrd.img" "$I/initrd.img"
cp "$OUT/system.img" "$OUT/vendor.img" "$I/"
echo "$ID" > "$I/larkspur.id"

# Android boot arguments shared by every menu entry.
ARGS="console=tty0 quiet loglevel=3 androidboot.hardware=pc androidboot.selinux=enforcing \
androidboot.verifiedbootstate=orange \
androidboot.serialno=${OS_ID} androidboot.console=tty0 \
transparent_hugepage=madvise lru_gen.enabled=1"

sed -e "s|@NAME@|$OS_NAME $OS_VERSION|g" -e "s|@ARGS@|$ARGS|g" > "$I/boot/grub/grub.cfg" <<'CFG'
set timeout=4
set default=0
insmod all_video
insmod gfxterm
terminal_output gfxterm
set menu_color_normal=light-gray/black
set menu_color_highlight=white/magenta
search --no-floppy --set=root --file /larkspur.id

menuentry "@NAME@ (live, nothing is saved)" {
  linux /kernel @ARGS@ larkspur.live=1
  initrd /initrd.img
}
menuentry "@NAME@ (use the installed data partition)" {
  linux /kernel @ARGS@
  initrd /initrd.img
}
menuentry "Install @NAME@ to this computer" {
  linux /kernel @ARGS@ larkspur.install=1
  initrd /initrd.img
}
menuentry "@NAME@ (troubleshoot: shell before boot)" {
  linux /kernel @ARGS@ larkspur.live=1 larkspur.debug=1 loglevel=7
  initrd /initrd.img
}
CFG

# Standalone UEFI loader for installed systems (config embedded, boots the ESP).
sed -e "s|@NAME@|$OS_NAME $OS_VERSION|g" -e "s|@ARGS@|$ARGS|g" > "$W/installed.cfg" <<'CFG'
set timeout=0
search --no-floppy --set=root --file /larkspur.id
menuentry "@NAME@" {
  linux /kernel @ARGS@
  initrd /initrd.img
}
CFG
grub-mkstandalone -O x86_64-efi -o "$I/EFI/larkspur/BOOTX64.EFI" \
  --modules="part_gpt fat search all_video" "boot/grub/grub.cfg=$W/installed.cfg"

say "writing $ISO"
mkdir -p "$(dirname "$ISO")"
label=$(echo "${OS_ID}_${OS_VERSION}" | tr 'a-z.' 'A-Z_' | cut -c1-32)
grub-mkrescue -o "$ISO" "$I" -- -volid "$label" -compliance iso_9660_level=3 >/dev/null 2>&1 \
  || die "grub-mkrescue failed (needs xorriso 1.5+ for system.img over 4 GB)"
say "ISO ready: $ISO ($(du -h "$ISO" | cut -f1))"
