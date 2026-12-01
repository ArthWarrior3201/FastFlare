package org.larkspur.vault

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Bundle

/**
 * How the Setup app talks to the Vault: ContentResolver.call() on
 * content://org.larkspur.vault. Only platform-signed callers get in.
 */
class VaultProvider : ContentProvider() {
    override fun onCreate() = true

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        val ctx = requireNotNull(context)
        // android:permission does not cover call(); check it here.
        ctx.enforceCallingPermission(PERMISSION, "Vault admin only")
        return when (method) {
            "status" -> Vault.status(ctx)
            "enroll" -> when (val r = Vault.enroll(ctx)) {
                is Vault.EnrollResult.Ok -> Bundle().apply {
                    putBoolean("ok", true)
                    putString("recoveryCode", RecoveryCode.format(r.recoveryCode))
                    putBoolean("frpArmed", r.frpArmed)
                }
                is Vault.EnrollResult.Failed -> Bundle().apply {
                    putBoolean("ok", false)
                    putString("reason", r.reason)
                }
            }
            "frpState" -> Vault.frpState(ctx)
            "frpUnlock" -> Bundle().apply { putBoolean("ok", Vault.frpUnlockWithCode(ctx, arg.orEmpty())) }
            "frpConfirmed" -> Bundle().apply { putBoolean("ok", Vault.frpClearAfterSystemConfirm(ctx)) }
            else -> null
        }
    }

    override fun query(u: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = 0

    companion object {
        const val PERMISSION = "org.larkspur.permission.VAULT_ADMIN"
    }
}
