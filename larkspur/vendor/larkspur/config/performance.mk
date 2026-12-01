# Build-time choices that make Larkspur light. Runtime, per-device sizing
# (heaps, lmkd, zram, blur) is done at boot by larkspur-tune + larkspur.rc,
# so these must NOT set dalvik.vm.heap*, ro.lmk.* or blur properties.

# Compile the things people touch every second ahead of time; profile-guided
# compilation for everything else keeps storage and RAM use down.
PRODUCT_DEXPREOPT_SPEED_APPS += SystemUI Launcher3QuickStep Settings
PRODUCT_SYSTEM_SERVER_COMPILER_FILTER := speed-profile
PRODUCT_USE_PROFILE_FOR_BOOT_IMAGE := true
PRODUCT_DEX_PREOPT_BOOT_IMAGE_PROFILE_LOCATION := frameworks/base/config/boot-image-profile.txt
PRODUCT_ALWAYS_PREOPT_EXTRACTED_APK := true
PRODUCT_MINIMIZE_JAVA_DEBUG_INFO := true
PRODUCT_ART_TARGET_INCLUDE_DEBUG_BUILD := false

PRODUCT_SYSTEM_PROPERTIES += \
    pm.dexopt.install=speed-profile \
    pm.dexopt.bg-dexopt=speed-profile \
    pm.dexopt.boot-after-ota=verify \
    dalvik.vm.systemuicompilerfilter=speed \
    dalvik.vm.usejitprofiles=true \
    dalvik.vm.dex2oat-swap=false \
    ro.config.max_starting_bg=4

