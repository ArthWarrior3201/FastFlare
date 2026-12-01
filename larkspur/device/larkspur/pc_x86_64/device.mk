# Larkspur PC/VM: system side like the GSI, plus a generic vendor side.
$(call inherit-product, $(SRC_TARGET_DIR)/product/core_64_bit_only.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/generic_system.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/handheld_system_ext.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/aosp_product.mk)

PRODUCT_SHIPPING_API_LEVEL := 35
PRODUCT_CHARACTERISTICS := tablet,nosdcard
PRODUCT_AAPT_PREF_CONFIG := mdpi
PRODUCT_AAPT_CONFIG := normal large xlarge mdpi hdpi xhdpi

DEVICE_PATH := device/larkspur/pc_x86_64

PRODUCT_COPY_FILES += \
    $(DEVICE_PATH)/prebuilt/kernel:kernel \
    $(DEVICE_PATH)/fstab.pc:$(TARGET_COPY_OUT_VENDOR)/etc/fstab.pc \
    $(DEVICE_PATH)/init.pc.rc:$(TARGET_COPY_OUT_VENDOR)/etc/init/hw/init.pc.rc \
    $(DEVICE_PATH)/ueventd.pc.rc:$(TARGET_COPY_OUT_VENDOR)/etc/ueventd.rc \
    $(DEVICE_PATH)/input/QEMU_Virtio_Tablet.idc:$(TARGET_COPY_OUT_VENDOR)/usr/idc/QEMU_Virtio_Tablet.idc \
    $(DEVICE_PATH)/input/QEMU_QEMU_USB_Tablet.idc:$(TARGET_COPY_OUT_VENDOR)/usr/idc/QEMU_QEMU_USB_Tablet.idc \
    $(DEVICE_PATH)/input/VirtualBox_USB_Tablet.idc:$(TARGET_COPY_OUT_VENDOR)/usr/idc/VirtualBox_USB_Tablet.idc \
    frameworks/native/data/etc/android.hardware.touchscreen.multitouch.jazzhand.xml:$(TARGET_COPY_OUT_VENDOR)/etc/permissions/android.hardware.touchscreen.multitouch.jazzhand.xml \
    frameworks/native/data/etc/android.hardware.ethernet.xml:$(TARGET_COPY_OUT_VENDOR)/etc/permissions/android.hardware.ethernet.xml \
    frameworks/native/data/etc/android.hardware.wifi.xml:$(TARGET_COPY_OUT_VENDOR)/etc/permissions/android.hardware.wifi.xml \
    frameworks/native/data/etc/android.software.app_widgets.xml:$(TARGET_COPY_OUT_VENDOR)/etc/permissions/android.software.app_widgets.xml

# Display, GPU, buffers.
PRODUCT_PACKAGES += \
    android.hardware.composer.hwc3-service.drm \
    android.hardware.graphics.allocator-service.minigbm \
    mapper.minigbm \
    libEGL_mesa \
    libGLESv1_CM_mesa \
    libGLESv2_mesa \
    libgallium_dri \
    vulkan.intel \
    vulkan.radv \
    vulkan.virtio

# Everything else a tablet needs. Security HALs are the software ones: a PC
# has no TEE, so keys are only hardware-backed with a TPM KeyMint backend.
PRODUCT_PACKAGES += \
    android.hardware.security.keymint-service \
    android.hardware.gatekeeper-service.nonsecure \
    android.hardware.health-service.example \
    android.hardware.power-service.example \
    android.hardware.audio.service \
    android.hardware.audio@7.1-impl \
    android.hardware.audio.effect@7.0-impl \
    audio.primary.default \
    android.hardware.boot-service.default \
    android.hardware.usb-service.example \
    toybox_vendor \
    modprobe

PRODUCT_VENDOR_PROPERTIES += \
    ro.hardware.egl=mesa \
    ro.hardware.gralloc=minigbm \
    ro.hardware.hwcomposer=drm \
    ro.hardware.vulkan=virtio \
    ro.opengles.version=196610 \
    ro.sf.lcd_density=200 \
    ro.surface_flinger.max_frame_buffer_acquired_buffers=3 \
    ro.surface_flinger.running_without_sync_framework=false \
    ro.boot.hardware.revision=1 \
    persist.sys.timezone=UTC \
    ro.product.vendor.manufacturer=$(LARKSPUR_OS_ID)

PRODUCT_SOONG_NAMESPACES += $(DEVICE_PATH) external/mesa3d
