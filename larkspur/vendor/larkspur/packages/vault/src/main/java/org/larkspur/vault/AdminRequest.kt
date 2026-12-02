package org.larkspur.vault

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent

/**
 * The system "Activate device admin app?" screen for the Vault. Only needed
 * when the Vault could not activate itself (builds made from Google's
 * prebuilt image, where it is not signed with the platform key).
 */
object AdminRequest {
    val ADMIN = ComponentName("org.larkspur.vault", "org.larkspur.vault.AdminReceiver")

    fun intent(context: Context): Intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
        .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, ADMIN)
        .putExtra(
            DevicePolicyManager.EXTRA_ADD_EXPLANATION,
            "Lets the Vault lock the screen when the SIM is pulled or after too many wrong PINs.",
        )
}
