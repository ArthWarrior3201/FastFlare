# DeepX for PCs, x86 tablets and virtual machines, packaged as an .iso.
$(call inherit-product, device/deepx/pc_x86_64/device.mk)
$(call inherit-product, vendor/deepx/config/common.mk)

PRODUCT_NAME := deepx_pc_x86_64
PRODUCT_DEVICE := pc_x86_64
PRODUCT_BRAND := $(DEEPX_OS_ID)
PRODUCT_MANUFACTURER := $(DEEPX_OS_ID)
PRODUCT_MODEL := $(DEEPX_OS_NAME) PC
