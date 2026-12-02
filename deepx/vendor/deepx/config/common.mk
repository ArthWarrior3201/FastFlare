# Everything DeepX adds on top of AOSP, shared by every target.
-include vendor/deepx/config/generated.mk
$(call inherit-product, vendor/deepx/config/performance.mk)
$(call inherit-product, vendor/deepx/config/security.mk)

PRODUCT_PACKAGES += \
    DeepXSetup \
    DeepXVault \
    DeepXFrameworkOverlay \
    DeepXSettingsProviderOverlay \
    DeepXStyleMinimal \
    DeepXStyleMaximal \
    deepx-tune \
    deepx.rc \
    privapp-permissions-deepx.xml \
    deepx-sysconfig.xml \
    IconShapeRoundedRectOverlay \
    IconShapeSquircleOverlay

# Setup runs once, on first boot, before any JIT profile exists: compile it fully
# so the very first impression is smooth even on a 2 GB phone.
PRODUCT_DEXPREOPT_SPEED_APPS += DeepXSetup

PRODUCT_ENFORCE_RRO_TARGETS := *
SYSTEM_EXT_PRIVATE_SEPOLICY_DIRS += vendor/deepx/sepolicy/private
SYSTEM_EXT_PUBLIC_SEPOLICY_DIRS += vendor/deepx/sepolicy/public
