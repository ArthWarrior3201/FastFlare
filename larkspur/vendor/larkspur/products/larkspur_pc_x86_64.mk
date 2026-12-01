# Larkspur for PCs, x86 tablets and virtual machines, packaged as an .iso.
$(call inherit-product, device/larkspur/pc_x86_64/device.mk)
$(call inherit-product, vendor/larkspur/config/common.mk)

PRODUCT_NAME := larkspur_pc_x86_64
PRODUCT_DEVICE := pc_x86_64
PRODUCT_BRAND := $(LARKSPUR_OS_ID)
PRODUCT_MANUFACTURER := $(LARKSPUR_OS_ID)
PRODUCT_MODEL := $(LARKSPUR_OS_NAME) PC
