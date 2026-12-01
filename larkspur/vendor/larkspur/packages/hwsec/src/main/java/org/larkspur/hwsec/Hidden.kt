package org.larkspur.hwsec

import android.content.Context
import android.util.Log

/**
 * System and hidden platform APIs, reached by reflection so this code compiles
 * against the public SDK too (Android Studio, unit tests). In the image the
 * Larkspur apps are platform-signed privileged apps, so the platform lets them
 * call these. Every call fails soft: on a device or build where an API is
 * missing it returns null/false and the caller degrades gracefully.
 */
object Hidden {
    private const val TAG = "LarkspurHidden"

    private fun <T> attempt(what: String, block: () -> T): T? = try {
        block()
    } catch (t: Throwable) {
        Log.w(TAG, "$what unavailable: ${t.cause ?: t}")
        null
    }

    /** android.os.SystemProperties.get(key, def) */
    fun prop(key: String, def: String = ""): String = attempt("SystemProperties") {
        Class.forName("android.os.SystemProperties")
            .getMethod("get", String::class.java, String::class.java)
            .invoke(null, key, def) as String
    } ?: def

    fun propInt(key: String, def: Int): Int = prop(key).toIntOrNull() ?: def
    fun propBool(key: String, def: Boolean): Boolean = when (prop(key).lowercase()) {
        "1", "true", "yes", "on" -> true
        "0", "false", "no", "off" -> false
        else -> def
    }

    // ---- Factory reset protection (PersistentDataBlockManager, @SystemApi) ----

    private fun pdb(context: Context): Any? = context.getSystemService("persistent_data_block")

    /** True when the device has an FRP partition this build can use. */
    fun frpSupported(context: Context): Boolean = pdb(context) != null &&
        prop("ro.frp.pst").isNotEmpty()

    fun frpRead(context: Context): ByteArray? = attempt("pdb.read") {
        val m = pdb(context) ?: return@attempt null
        m.javaClass.getMethod("read").invoke(m) as ByteArray?
    }

    fun frpWrite(context: Context, data: ByteArray): Boolean = attempt("pdb.write") {
        val m = pdb(context) ?: return@attempt false
        (m.javaClass.getMethod("write", ByteArray::class.java).invoke(m, data) as Int) >= 0
    } ?: false

    /** Android 15 FRP hardening: is the device still locked to its previous owner? */
    fun frpActive(context: Context): Boolean = attempt("pdb.isFactoryResetProtectionActive") {
        val m = pdb(context) ?: return@attempt false
        m.javaClass.getMethod("isFactoryResetProtectionActive").invoke(m) as Boolean
    } ?: false

    fun frpSetSecret(context: Context, secret: ByteArray): Boolean = attempt("pdb.setFactoryResetProtectionSecret") {
        val m = pdb(context) ?: return@attempt false
        m.javaClass.getMethod("setFactoryResetProtectionSecret", ByteArray::class.java).invoke(m, secret) as Boolean
    } ?: false

    fun frpDeactivate(context: Context, secret: ByteArray): Boolean = attempt("pdb.deactivateFactoryResetProtection") {
        val m = pdb(context) ?: return@attempt false
        m.javaClass.getMethod("deactivateFactoryResetProtection", ByteArray::class.java).invoke(m, secret) as Boolean
    } ?: false

    /**
     * KeyguardManager.createConfirmFactoryResetProtectionIntent: the system
     * screen that asks for the previous owner's screen lock after a reset.
     */
    fun confirmPreviousOwnerIntent(context: Context, title: String, body: String): android.content.Intent? =
        attempt("createConfirmFactoryResetProtectionIntent") {
            val km = context.getSystemService(android.app.KeyguardManager::class.java)
            km.javaClass.getMethod(
                "createConfirmFactoryResetProtectionIntent",
                CharSequence::class.java, CharSequence::class.java, CharSequence::class.java,
            ).invoke(km, title, body, null) as android.content.Intent?
        }

    // ---- Locking ----------------------------------------------------------------

    /**
     * The same "Lockdown" as the power menu: biometrics and Smart Lock stop
     * working until the PIN/password is entered. LockPatternUtils is internal.
     */
    fun lockdown(context: Context): Boolean = attempt("LockPatternUtils.requireStrongAuth") {
        val cls = Class.forName("com.android.internal.widget.LockPatternUtils")
        val lpu = cls.getConstructor(Context::class.java).newInstance(context)
        val userId = android.os.Process.myUid() / 100_000 // UserHandle.PER_USER_RANGE
        // StrongAuthTracker.STRONG_AUTH_REQUIRED_AFTER_USER_LOCKDOWN
        cls.getMethod("requireStrongAuth", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
            .invoke(lpu, 0x20, userId)
        true
    } ?: false

    /** DevicePolicyManager.setActiveAdmin(component, refreshing) — needs MANAGE_DEVICE_ADMINS. */
    fun activateAdmin(context: Context, admin: android.content.ComponentName): Boolean =
        attempt("DevicePolicyManager.setActiveAdmin") {
            val dpm = context.getSystemService(android.app.admin.DevicePolicyManager::class.java)
            if (dpm.isAdminActive(admin)) return@attempt true
            dpm.javaClass.getMethod("setActiveAdmin", android.content.ComponentName::class.java, Boolean::class.javaPrimitiveType)
                .invoke(dpm, admin, true)
            dpm.isAdminActive(admin)
        } ?: false

    // ---- Overlays ---------------------------------------------------------------

    /** OverlayManager.setEnabledExclusiveInCategory(pkg, user) — needs CHANGE_OVERLAY_PACKAGES. */
    fun enableOverlayExclusive(context: Context, pkg: String): Boolean = attempt("OverlayManager") {
        val om = context.getSystemService("overlay") ?: return@attempt false
        om.javaClass.getMethod("setEnabledExclusiveInCategory", String::class.java, android.os.UserHandle::class.java)
            .invoke(om, pkg, android.os.Process.myUserHandle())
        true
    } ?: false

    // ---- Locale -----------------------------------------------------------------

    /** com.android.internal.app.LocalePicker.updateLocale — the setup language picker. */
    fun setSystemLocale(locale: java.util.Locale): Boolean = attempt("LocalePicker") {
        Class.forName("com.android.internal.app.LocalePicker")
            .getMethod("updateLocale", java.util.Locale::class.java)
            .invoke(null, locale)
        true
    } ?: false

    fun systemLocales(): List<String> = attempt("AssetManager.getLocales") {
        val am = android.content.res.Resources.getSystem().assets
        @Suppress("UNCHECKED_CAST")
        (am.javaClass.getMethod("getLocales").invoke(am) as Array<String>).toList()
    } ?: emptyList()
}
