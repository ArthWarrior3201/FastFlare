# Larkspur as a Generic System Image: one system.img that boots on any
# Project Treble arm64 phone that shipped with Android 9 or later.
# The phone keeps its own vendor (drivers, KeyMint/StrongBox HAL, FRP
# partition); Larkspur supplies everything above that.
$(call inherit-product, $(SRC_TARGET_DIR)/product/core_64_bit_only.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/gsi_release.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/aosp_arm64.mk)
$(call inherit-product, vendor/larkspur/config/common.mk)

PRODUCT_NAME := larkspur_gsi_arm64
PRODUCT_DEVICE := generic_arm64
PRODUCT_BRAND := $(LARKSPUR_OS_ID)
PRODUCT_MODEL := $(LARKSPUR_OS_NAME) (arm64)
