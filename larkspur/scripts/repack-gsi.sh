#!/usr/bin/env bash
# Quick Larkspur build without compiling Android.
#
# Takes Google's official, signed AOSP Generic System Image (GSI_URL in
# larkspur.conf), adds the Larkspur apps, overlays, boot tuner, SELinux rules
# and settings, and writes a flashable system image. Needs ~10 GB of disk,
# any amount of RAM, about 10 minutes, and no Android source tree.
#
#   scripts/repack-gsi.sh            -> out/release/<os>-<version>-gsi-arm64.zip
#
# Host tools: e2fsprogs (debugfs, e2fsck, resize2fs), unzip, zip, python3,
# a JDK 17+, and the Android SDK (ANDROID_HOME or ~/android-sdk) with
# build-tools 35 and platform 35.
#
# Signing: the apps and overlays are signed with your own key, kept in
# out/keys/ (never committed). Set LARKSPUR_KEYSTORE + LARKSPUR_KEYSTORE_PASS
# to use a key from elsewhere (e.g. a CI secret). Keep using the same key for
# updates, or Android will refuse to update the apps.
. "$(dirname "$0")/lib.sh"
load_conf
"$LARKSPUR_ROOT/scripts/configure.sh" >/dev/null

: "${GSI_URL:?set GSI_URL in larkspur.conf}" "${GSI_SHA256:?set GSI_SHA256 in larkspur.conf}"
for t in debugfs e2fsck resize2fs dumpe2fs unzip zip python3 keytool java; do
  command -v "$t" >/dev/null || die "missing host tool: $t"
done
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/android-sdk}}"
BT=$(ls -d "$SDK"/build-tools/3[5-9]* 2>/dev/null | sort -V | tail -1)
PLATFORM_JAR="$SDK/platforms/android-35/android.jar"
[ -n "$BT" ] && [ -f "$PLATFORM_JAR" ] || die "Android SDK with build-tools 35+ and platform 35 not found (set ANDROID_HOME)"
AAPT2="$BT/aapt2"; APKSIGNER="$BT/apksigner"; ZIPALIGN="$BT/zipalign"

OUT="$LARKSPUR_ROOT/out"
W="$OUT/gsi-work"; REL="$OUT/release"; KEYS="$OUT/keys"
rm -rf "$W"; mkdir -p "$W/stage" "$REL" "$KEYS" "$OUT/cache"
PKG="$LARKSPUR_ROOT/vendor/larkspur/packages"
V="$LARKSPUR_ROOT/vendor/larkspur"

# ---- 1. Google's image ----------------------------------------------------------
zipname=$(basename "$GSI_URL")
if [ ! -f "$OUT/cache/$zipname" ]; then
  say "downloading $zipname"
  curl -fL --retry 3 -o "$OUT/cache/$zipname.part" "$GSI_URL"
  mv "$OUT/cache/$zipname.part" "$OUT/cache/$zipname"
fi
echo "$GSI_SHA256  $OUT/cache/$zipname" | sha256sum -c --quiet - || die "checksum mismatch for $zipname (corrupt download?)"
unzip -q -o "$OUT/cache/$zipname" system.img vbmeta.img build.prop -d "$W"
say "base: Android $(sed -n 's/^ro.build.version.release=//p' "$W/build.prop"), security patch $(sed -n 's/^ro.build.version.security_patch=//p' "$W/build.prop")"

# ---- 2. Apps and overlays, signed with our key ------------------------------------
KS="${LARKSPUR_KEYSTORE:-$KEYS/larkspur-release.p12}"
if [ -n "${LARKSPUR_KEYSTORE_PASS:-}" ]; then
  printf '%s' "$LARKSPUR_KEYSTORE_PASS" > "$W/kspass"
elif [ -f "$KEYS/password" ]; then
  cp "$KEYS/password" "$W/kspass"
fi
if [ ! -f "$KS" ]; then
  say "creating your signing key in $KEYS (back it up; never commit it)"
  head -c 24 /dev/urandom | base64 | tr -d '/+=' > "$KEYS/password"
  chmod 600 "$KEYS/password"; cp "$KEYS/password" "$W/kspass"
  keytool -genkeypair -keystore "$KS" -storetype PKCS12 -alias larkspur -keyalg EC -groupname secp256r1 \
    -validity 10000 -dname "CN=${OS_NAME} release" -storepass:file "$W/kspass" >/dev/null 2>&1 \
    || die "keytool failed"
fi
[ -f "$W/kspass" ] || die "no password for $KS (set LARKSPUR_KEYSTORE_PASS)"
sign() { # sign <in.apk> <out.apk>
  "$ZIPALIGN" -f -p 4 "$1" "$W/aligned.apk"
  "$APKSIGNER" sign --ks "$KS" --ks-pass "file:$W/kspass" --out "$2" "$W/aligned.apk"
  rm -f "$W/aligned.apk" "$2.idsig"
}

say "building the Setup and Vault apps"
( cd "$PKG" && ANDROID_HOME="$SDK" ./gradlew --no-daemon -q :setup:assembleRelease :vault:assembleRelease ) \
  || die "app build failed"
sign "$PKG/setup/build/outputs/apk/release/setup-release.apk" "$W/LarkspurSetup.apk"
sign "$PKG/vault/build/outputs/apk/release/vault-release.apk" "$W/LarkspurVault.apk"

say "building the overlays"
build_overlay() { # build_overlay <dir> <name>
  local d="$V/overlay/$1" o="$W/ovl-$2"; mkdir -p "$o"
  "$AAPT2" compile --dir "$d/res" -o "$o/res.zip"
  "$AAPT2" link -o "$o/unsigned.apk" -I "$PLATFORM_JAR" --manifest "$d/AndroidManifest.xml" \
    --min-sdk-version 35 --target-sdk-version 35 --version-code 1 --version-name "$OS_VERSION" "$o/res.zip"
  sign "$o/unsigned.apk" "$W/$2.apk"
}
build_overlay Framework LarkspurFrameworkOverlay
build_overlay SettingsProvider LarkspurSettingsProviderOverlay
build_overlay StyleMinimal LarkspurStyleMinimal
build_overlay StyleMaximal LarkspurStyleMaximal

# ---- 3. Unlock the filesystem for editing ---------------------------------------------
# Google's image is a read-only, block-deduplicated ext4 with an AVB footer.
# Keep only the filesystem, un-share its blocks and give it room.
IMG="$W/system.img"
blocks=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Block count: *//p')
bsize=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Block size: *//p')
[ "$bsize" = 4096 ] || die "unexpected block size $bsize"
truncate -s $((blocks * bsize)) "$IMG"
truncate -s +512M "$IMG"
rc=0; e2fsck -fy -E unshare_blocks "$IMG" >/dev/null 2>&1 || rc=$?
[ "$rc" -le 1 ] || die "e2fsck (unshare) failed ($rc)"
resize2fs "$IMG" >/dev/null 2>&1 || die "resize2fs failed"
pull() { debugfs -R "dump $1 $2" "$IMG" >/dev/null 2>&1 && [ -s "$2" ] || die "cannot read $1 from the image"; }

# ---- 4. Generated files ------------------------------------------------------------
S="$W/stage"
pull /system/framework/framework-res.apk "$W/framework-res.apk"
python3 -I "$LARKSPUR_ROOT/scripts/helpers/privapp.py" "$AAPT2" "$W/framework-res.apk" \
  "$S/privapp-permissions-larkspur.xml" "$W/LarkspurSetup.apk" "$W/LarkspurVault.apk" || die "privapp allowlist failed"

# Sysconfig: background exemptions + let the apps use system APIs by reflection
# (they are not signed with Google's platform key on this route).
cat > "$S/larkspur-sysconfig.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<config>
    <allow-in-power-save package="org.larkspur.vault"/>
    <allow-in-data-usage-save package="org.larkspur.vault"/>
    <hidden-api-whitelisted-app package="org.larkspur.setup"/>
    <hidden-api-whitelisted-app package="org.larkspur.vault"/>
</config>
XML
cp "$V/prebuilt/etc/init/larkspur.rc" "$S/larkspur.rc"
cp "$V/prebuilt/bin/larkspur-tune" "$S/larkspur-tune"

# build.prop: our settings (ro.larkspur.*) from larkspur.conf.
pull /system/build.prop "$S/build.prop"
{
  echo; echo "# Larkspur ($OS_NAME $OS_VERSION)"
  sed -n 's/^ *\(ro\.larkspur\.[^ ]*\).*/\1/p' "$V/config/generated.mk"
} >> "$S/build.prop"
grep -q '^ro.larkspur.name=' "$S/build.prop" || die "no ro.larkspur props generated"

# SELinux: append our rules; the phone recompiles the policy at boot.
SEL="$V/sepolicy/prebuilt"
for f in plat_sepolicy.cil plat_property_contexts plat_file_contexts; do pull "/system/etc/selinux/$f" "$S/$f"; done
mapping=$(debugfs -R "ls /system/etc/selinux/mapping" "$IMG" 2>/dev/null | grep -o '20[0-9]*\.cil' | grep -v compat | sort | tail -1)
pull "/system/etc/selinux/mapping/$mapping" "$W/mapping.cil"
cat "$SEL/larkspur.cil" >> "$S/plat_sepolicy.cil"
cat "$SEL/property_contexts" >> "$S/plat_property_contexts"
cat "$SEL/file_contexts" >> "$S/plat_file_contexts"
cat "$S/plat_sepolicy.cil" "$W/mapping.cil" | sha256sum | cut -d' ' -f1 | tr -d '\n' > "$S/plat_sepolicy_and_mapping.sha256"
if command -v secilc >/dev/null; then
  # Old host secilc versions can't parse a few newer AOSP statements; those are
  # commented out in this scratch copy only, then our additions are compiled
  # together with the full policy and all of AOSP's neverallow rules.
  cp "$S/plat_sepolicy.cil" "$W/check.cil"
  for _ in $(seq 1 300); do
    err=$(secilc -m -M true -G -c 30 -o /dev/null -f /dev/null "$W/check.cil" 2>&1) && break
    ln=$(echo "$err" | grep -o 'check.cil:[0-9]*' | head -1 | cut -d: -f2 || true)
    [ -n "$ln" ] || die "SELinux policy check failed: $err"
    sed -n "${ln}p" "$W/check.cil" | grep -q larkspur && die "our SELinux rules are rejected: $err"
    sed -i "${ln}s/^/;/" "$W/check.cil"
  done
  say "SELinux policy compiles with Larkspur's rules (neverallow checks on)"
else
  warn "secilc not installed: SELinux additions not compile-checked"
fi

# ---- 5. Write everything into the image ---------------------------------------------
label_file() { printf '%s\0' "$1" > "$W/label-$2"; echo "$W/label-$2"; }
L_SYS=$(label_file u:object_r:system_file:s0 sys)
L_POL=$(label_file u:object_r:sepolicy_file:s0 pol)
L_TUNE=$(label_file u:object_r:larkspur_tune_exec:s0 tune)
C="$W/debugfs.cmds"; : > "$C"
mkd()  { printf 'mkdir %s\nsif %s mode 040755\nsif %s uid 0\nsif %s gid 0\nea_set -f %s %s security.selinux\n' "$1" "$1" "$1" "$1" "$L_SYS" "$1" >> "$C"; }
put()  { # put <src> <dest> <mode> <gid> <labelfile>
  printf 'rm %s\nwrite %s %s\nsif %s mode 0%o\nsif %s uid 0\nsif %s gid %s\nea_set -f %s %s security.selinux\n' \
    "$2" "$1" "$2" "$2" $((0100000 + 8#$3)) "$2" "$2" "$4" "$5" "$2" >> "$C"
}
SE=/system/system_ext
mkd $SE/priv-app/LarkspurSetup; put "$W/LarkspurSetup.apk" $SE/priv-app/LarkspurSetup/LarkspurSetup.apk 644 0 "$L_SYS"
mkd $SE/priv-app/LarkspurVault; put "$W/LarkspurVault.apk" $SE/priv-app/LarkspurVault/LarkspurVault.apk 644 0 "$L_SYS"
put "$S/privapp-permissions-larkspur.xml" $SE/etc/permissions/privapp-permissions-larkspur.xml 644 0 "$L_SYS"
put "$S/larkspur-sysconfig.xml" $SE/etc/sysconfig/larkspur-sysconfig.xml 644 0 "$L_SYS"
put "$S/larkspur.rc" $SE/etc/init/larkspur.rc 644 0 "$L_SYS"
put "$S/larkspur-tune" $SE/bin/larkspur-tune 755 2000 "$L_TUNE"
for o in LarkspurFrameworkOverlay LarkspurSettingsProviderOverlay LarkspurStyleMinimal LarkspurStyleMaximal; do
  mkd /system/product/overlay/$o; put "$W/$o.apk" /system/product/overlay/$o/$o.apk 644 0 "$L_SYS"
done
put "$S/build.prop" /system/build.prop 644 0 "$L_SYS"
for f in plat_sepolicy.cil plat_property_contexts plat_file_contexts plat_sepolicy_and_mapping.sha256; do
  put "$S/$f" /system/etc/selinux/$f 644 0 "$L_POL"
done
log=$(debugfs -w -f "$C" "$IMG" 2>&1)
# "rm" of a file that does not exist yet is expected; anything else is fatal.
bad=$(echo "$log" | grep -iE 'error|fail|not found|could not|bad|no free|exists' | grep -v 'rm: File not found by ext2_lookup' || true)
[ -z "$bad" ] || die "writing into the image failed:
$bad"

# Verify every file landed with the right size and label.
verify() { # verify <src> <dest> <label>
  local st; st=$(debugfs -R "stat $2" "$IMG" 2>/dev/null)
  echo "$st" | grep -q "Size: $(stat -c %s "$1")\b" || die "$2: wrong size in image"
  echo "$st" | grep -q "security.selinux.*\"$3" || die "$2: wrong SELinux label"
}
verify "$W/LarkspurSetup.apk" $SE/priv-app/LarkspurSetup/LarkspurSetup.apk u:object_r:system_file:s0
verify "$W/LarkspurVault.apk" $SE/priv-app/LarkspurVault/LarkspurVault.apk u:object_r:system_file:s0
verify "$S/larkspur-tune" $SE/bin/larkspur-tune u:object_r:larkspur_tune_exec:s0
verify "$S/plat_sepolicy.cil" /system/etc/selinux/plat_sepolicy.cil u:object_r:sepolicy_file:s0
verify "$S/build.prop" /system/build.prop u:object_r:system_file:s0

# ---- 6. Shrink, check, package --------------------------------------------------------
rc=0; e2fsck -fy "$IMG" >/dev/null 2>&1 || rc=$?
[ "$rc" -le 1 ] || die "filesystem check failed after editing ($rc)"
resize2fs -M "$IMG" >/dev/null 2>&1 || die "shrink failed"
e2fsck -fn "$IMG" >/dev/null 2>&1 || die "filesystem not clean after shrinking"
blocks=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Block count: *//p')
truncate -s $((blocks * 4096)) "$IMG"

name="${OS_ID}-${OS_VERSION}-gsi-arm64"
cat > "$W/FLASHING.txt" <<TXT
$OS_NAME $OS_VERSION for Project Treble phones (arm64, Android 9+ hardware)
Base: Google AOSP GSI $(sed -n 's/^ro.build.display.id=//p' "$W/build.prop"), security patch $(sed -n 's/^ro.build.version.security_patch=//p' "$W/build.prop")

This ERASES the phone. The bootloader must be unlocked first (phone-specific).

  fastboot --disable-verity --disable-verification flash vbmeta vbmeta.img
  fastboot reboot fastboot
  fastboot flash system system.img
  fastboot -w
  fastboot reboot

If the phone boot-loops, reflash its original firmware. See the Larkspur
README for which phones are known to work.
TXT
( cd "$W" && rm -f "$REL/$name.zip" && zip -q -1 "$REL/$name.zip" system.img vbmeta.img FLASHING.txt )
( cd "$REL" && sha256sum "$name.zip" > "$name.zip.sha256" )
say "done: $REL/$name.zip ($(du -h "$REL/$name.zip" | cut -f1))"
