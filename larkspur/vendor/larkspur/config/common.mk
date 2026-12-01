# Everything Larkspur adds on top of AOSP, shared by every target.
-include vendor/larkspur/config/generated.mk
$(call inherit-product, vendor/larkspur/config/performance.mk)
$(call inherit-product, vendor/larkspur/config/security.mk)

PRODUCT_PACKAGES += \
    LarkspurSetup \
    LarkspurVault \
    LarkspurFrameworkOverlay \
    LarkspurSettingsProviderOverlay \
    LarkspurStyleMinimal \
    LarkspurStyleMaximal \
    larkspur-tune \
    larkspur.rc \
    privapp-permissions-larkspur.xml \
    larkspur-sysconfig.xml \
    IconShapeRoundedRectOverlay \
    IconShapeSquircleOverlay

# Setup runs once, on first boot, before any JIT profile exists: compile it fully
# so the very first impression is smooth even on a 2 GB phone.
PRODUCT_DEXPREOPT_SPEED_APPS += LarkspurSetup

PRODUCT_ENFORCE_RRO_TARGETS := *
SYSTEM_EXT_PRIVATE_SEPOLICY_DIRS += vendor/larkspur/sepolicy/private
SYSTEM_EXT_PUBLIC_SEPOLICY_DIRS += vendor/larkspur/sepolicy/public
