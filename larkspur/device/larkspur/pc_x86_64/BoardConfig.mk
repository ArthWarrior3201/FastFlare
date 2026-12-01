# Larkspur for x86_64 PCs, tablets and virtual machines.
#
# Status: EXPERIMENTAL. The phone target (gsi_arm64) rides on each phone's
# own vendor drivers; a PC has no vendor partition, so this tree supplies a
# generic one: mesa (GPU), drm_hwcomposer (display), minigbm (buffers).
# Expect to iterate on this for real hardware; QEMU/virtio is the reference.

TARGET_ARCH := x86_64
TARGET_ARCH_VARIANT := x86_64
TARGET_CPU_ABI := x86_64
TARGET_CPU_VARIANT := generic
TARGET_SUPPORTS_64_BIT_APPS := true

TARGET_BOARD_PLATFORM := pc
TARGET_BOOTLOADER_BOARD_NAME := pc
TARGET_NO_BOOTLOADER := true
TARGET_NO_RECOVERY := true
TARGET_NO_KERNEL := false
BOARD_USES_RECOVERY_AS_BOOT := false

# The .iso carries system.img and vendor.img as files; the initrd loop-mounts
# them (see initrd/init). EROFS: compressed, read-only, fast on slow disks.
TARGET_COPY_OUT_VENDOR := vendor
BOARD_SYSTEMIMAGE_FILE_SYSTEM_TYPE := erofs
BOARD_VENDORIMAGE_FILE_SYSTEM_TYPE := erofs
BOARD_EROFS_COMPRESSOR := lz4hc,9
BOARD_EROFS_PCLUSTER_SIZE := 65536
BOARD_USERDATAIMAGE_FILE_SYSTEM_TYPE := ext4
BOARD_FLASH_BLOCK_SIZE := 4096

# Graphics: mesa + drm_hwcomposer + minigbm (all in AOSP's external/).
BOARD_GPU_DRIVERS := virgl iris radeonsi i915 swrast
BOARD_MESA3D_USES_MESON_BUILD := true
BOARD_MESA3D_GALLIUM_DRIVERS := virgl iris radeonsi
BOARD_MESA3D_VULKAN_DRIVERS := intel amd virtio
TARGET_USES_HWC2 := true

DEVICE_MANIFEST_FILE := device/larkspur/pc_x86_64/manifest.xml
BOARD_VENDOR_SEPOLICY_DIRS += device/larkspur/pc_x86_64/sepolicy
BOARD_SEPOLICY_VERS := $(PLATFORM_SDK_VERSION).0

# No verified boot on a PC: the .iso boots with an "orange" state and the
# Vault tells the person so.
BOARD_AVB_ENABLE := false

# Kernel built by scripts/kernel.sh (prebuilt/kernel + prebuilt/modules).
TARGET_PREBUILT_KERNEL := device/larkspur/pc_x86_64/prebuilt/kernel
BOARD_VENDOR_KERNEL_MODULES := $(wildcard device/larkspur/pc_x86_64/prebuilt/modules/*.ko)
