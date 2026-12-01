# Security defaults. The Vault app (packages/Vault) does the chip-backed work.

PRODUCT_SYSTEM_PROPERTIES += \
    ro.control_privapp_permissions=enforce \
    ro.larkspur.vault.package=org.larkspur.vault

# user builds: adb off and authenticated, no root, no debuggable apps.
ifeq ($(TARGET_BUILD_VARIANT),user)
PRODUCT_SYSTEM_PROPERTIES += \
    ro.adb.secure=1 \
    persist.sys.usb.config=none
endif
