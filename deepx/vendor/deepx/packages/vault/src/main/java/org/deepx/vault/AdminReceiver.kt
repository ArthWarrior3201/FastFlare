package org.deepx.vault

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.os.UserHandle
import org.deepx.hwsec.Hidden

/** Counts wrong unlock attempts and locks the phone down after too many. */
class AdminReceiver : DeviceAdminReceiver() {
    override fun onPasswordFailed(context: Context, intent: Intent, user: UserHandle) {
        val store = VaultStore(context)
        if (!store.enrolled || !store.failedUnlockLockdown) return
        val dpm = context.getSystemService(DevicePolicyManager::class.java)
        val failed = dpm.currentFailedPasswordAttempts
        val limit = Hidden.propInt("ro.deepx.vault.max_failed", 5)
        if (limit in 1..failed) Vault.lockdown(context, "$failed wrong unlock attempts")
    }
}
