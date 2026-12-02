package org.larkspur.vault

import android.app.KeyguardManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.util.Log
import org.larkspur.hwsec.ChipKind
import org.larkspur.hwsec.Hidden
import org.larkspur.hwsec.SecureChip
import java.security.SecureRandom

/**
 * The Vault: chip-backed theft protection.
 *  - an owner key inside the security chip that gates turning protections off
 *  - lock + lockdown the moment a SIM card is pulled
 *  - lockdown after repeated wrong unlock attempts
 *  - factory reset protection: after a reset the phone asks for the previous
 *    screen lock or the owner's recovery code before it can be used again
 * If the phone has no usable security chip the Vault is not set up at all.
 */
object Vault {
    private const val TAG = "LarkspurVault"

    fun admin(context: Context) = ComponentName(context, AdminReceiver::class.java)

    fun status(context: Context): Bundle {
        val report = SecureChip.detect(context)
        val store = VaultStore(context)
        val km = context.getSystemService(KeyguardManager::class.java)
        return Bundle().apply {
            putBoolean("available", report.available)
            putString("chip", report.kind.name)
            putString("chipLabel", report.kind.label)
            putBoolean("tpmPresent", report.caps.tpmPresent)
            putBoolean("bootWarning", report.bootWarning)
            putString("bootState", report.attestation?.bootState?.name ?: "UNKNOWN")
            putBoolean("screenLock", km.isDeviceSecure)
            putBoolean("enrolled", store.enrolled && ChipKey.exists())
            putBoolean("simLock", store.simLock)
            putBoolean("failedUnlockLockdown", store.failedUnlockLockdown)
            putBoolean("frpSupported", Hidden.frpSupported(context))
            putBoolean("frpArmed", store.frpArmed)
            putBoolean("adminActive", context.getSystemService(DevicePolicyManager::class.java).isAdminActive(admin(context)))
        }
    }

    sealed interface EnrollResult {
        data class Ok(val recoveryCode: String, val frpArmed: Boolean) : EnrollResult
        data class Failed(val reason: String) : EnrollResult
    }

    fun enroll(context: Context): EnrollResult {
        val report = SecureChip.detect(context)
        if (!report.available) return EnrollResult.Failed("no_chip")
        if (!context.getSystemService(KeyguardManager::class.java).isDeviceSecure) {
            return EnrollResult.Failed("no_screen_lock")
        }
        return try {
            ChipKey.create(report.kind)
            Hidden.activateAdmin(context, admin(context))
            val code = RecoveryCode.generate()
            val armed = armFrp(context, code)
            VaultStore(context).apply {
                enrolled = true
                chip = report.kind.name
                simLock = Hidden.propBool("ro.larkspur.vault.sim_lock", true)
                failedUnlockLockdown = true
                frpArmed = armed
            }
            Log.i(TAG, "enrolled on ${report.kind}, frp=$armed")
            EnrollResult.Ok(code, armed)
        } catch (e: Exception) {
            Log.e(TAG, "enroll failed", e)
            EnrollResult.Failed("keystore: ${e.message}")
        }
    }

    /** Makes a new recovery code (the old one stops working). Caller must have authenticated. */
    fun rotateRecoveryCode(context: Context): String? {
        if (!Hidden.frpSupported(context)) return null
        val code = RecoveryCode.generate()
        return if (armFrp(context, code)) code else null
    }

    private fun armFrp(context: Context, code: String): Boolean {
        if (!Hidden.frpSupported(context)) return false
        val secret = ByteArray(FrpRecord.SECRET_SIZE).also(SecureRandom()::nextBytes)
        // Android 15+: the framework itself refuses to finish setup after a reset
        // until this secret (or the old screen lock) is presented.
        Hidden.frpSetSecret(context, secret)
        return Hidden.frpWrite(context, FrpRecord.create(code, secret).encode())
    }

    // ---- After a factory reset ---------------------------------------------------

    fun frpState(context: Context): Bundle = Bundle().apply {
        val record = FrpRecord.decode(Hidden.frpRead(context))
        putBoolean("record", record != null)
        putBoolean("frameworkActive", Hidden.frpActive(context))
    }

    /** The owner typed their recovery code during setup. */
    fun frpUnlockWithCode(context: Context, code: String): Boolean {
        val record = FrpRecord.decode(Hidden.frpRead(context)) ?: return false
        val secret = record.unlock(code) ?: return false
        if (Hidden.frpActive(context)) Hidden.frpDeactivate(context, secret)
        Hidden.frpWrite(context, ByteArray(0))
        return true
    }

    /** The system confirmed the previous screen lock; drop our record too. */
    fun frpClearAfterSystemConfirm(context: Context): Boolean {
        if (Hidden.frpActive(context)) return false // the system has not let go yet
        Hidden.frpWrite(context, ByteArray(0))
        return true
    }

    // ---- Locking --------------------------------------------------------------------

    fun lockdown(context: Context, why: String) {
        Log.w(TAG, "lockdown: $why")
        Hidden.lockdown(context)
        val dpm = context.getSystemService(DevicePolicyManager::class.java)
        if (dpm.isAdminActive(admin(context))) dpm.lockNow()
    }

    /** Turns the Vault off. Only called after the owner key was used (see VaultActivity). */
    fun disable(context: Context) {
        if (Hidden.frpSupported(context)) {
            Hidden.frpSetSecret(context, ByteArray(FrpRecord.SECRET_SIZE)) // all-zero = disarmed
            Hidden.frpWrite(context, ByteArray(0))
        }
        context.getSystemService(DevicePolicyManager::class.java).removeActiveAdmin(admin(context))
        ChipKey.delete()
        VaultStore(context).clear()
    }

    fun chipKind(context: Context): ChipKind =
        runCatching { ChipKind.valueOf(VaultStore(context).chip) }.getOrDefault(ChipKind.NONE)
}
