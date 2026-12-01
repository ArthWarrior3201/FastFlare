package org.larkspur.vault

import android.content.Context
import android.content.SharedPreferences

/**
 * Vault settings, kept in device-protected storage so the theft protections
 * work before the first unlock after a reboot. Holds no secrets.
 */
class VaultStore(context: Context) {
    private val prefs: SharedPreferences = context.createDeviceProtectedStorageContext()
        .getSharedPreferences("vault", Context.MODE_PRIVATE)

    var enrolled: Boolean
        get() = prefs.getBoolean("enrolled", false)
        set(v) = prefs.edit().putBoolean("enrolled", v).apply()

    var chip: String
        get() = prefs.getString("chip", "NONE")!!
        set(v) = prefs.edit().putString("chip", v).apply()

    var simLock: Boolean
        get() = prefs.getBoolean("sim_lock", true)
        set(v) = prefs.edit().putBoolean("sim_lock", v).apply()

    var failedUnlockLockdown: Boolean
        get() = prefs.getBoolean("failed_lockdown", true)
        set(v) = prefs.edit().putBoolean("failed_lockdown", v).apply()

    var frpArmed: Boolean
        get() = prefs.getBoolean("frp_armed", false)
        set(v) = prefs.edit().putBoolean("frp_armed", v).apply()

    /** SIM slots that held a card the last time we looked. */
    var simSlotsPresent: Set<String>
        get() = prefs.getStringSet("sim_present", emptySet())!!.toSet()
        set(v) = prefs.edit().putStringSet("sim_present", v).apply()

    fun clear() = prefs.edit().clear().apply()
}
