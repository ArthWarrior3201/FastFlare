package org.larkspur.setup

import android.content.Context
import android.net.Uri
import android.os.Bundle

/** Talks to the Vault app (org.larkspur.vault). Every call is null-safe. */
class VaultClient(private val context: Context) {
    private val uri = Uri.parse("content://org.larkspur.vault")

    private fun call(method: String, arg: String? = null): Bundle? =
        runCatching { context.contentResolver.call(uri, method, arg, null) }.getOrNull()

    fun status(): Bundle? = call("status")
    fun enroll(): Bundle? = call("enroll")
    fun frpState(): Bundle? = call("frpState")
    fun unlockWithRecoveryCode(code: String) = call("frpUnlock", code)?.getBoolean("ok") == true
    fun previousLockConfirmed() = call("frpConfirmed")?.getBoolean("ok") == true
}
