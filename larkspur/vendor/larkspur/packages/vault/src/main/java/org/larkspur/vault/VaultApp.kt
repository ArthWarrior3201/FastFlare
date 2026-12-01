package org.larkspur.vault

import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter

/**
 * Always-running process (android:persistent). It only registers the SIM
 * watcher; no UI code is loaded until someone opens the Vault screen.
 */
class VaultApp : Application() {
    override fun onCreate() {
        super.onCreate()
        registerReceiver(
            SimWatcher(),
            IntentFilter(SimWatcher.ACTION),
            "android.permission.READ_PRIVILEGED_PHONE_STATE",
            null,
            Context.RECEIVER_EXPORTED,
        )
    }
}

/** Locks the phone down when a SIM card that was in it disappears. */
class SimWatcher : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val store = VaultStore(context)
        val slot = intent.getIntExtra(EXTRA_SLOT, 0).toString()
        val state = intent.getIntExtra(EXTRA_STATE, -1)
        val before = store.simSlotsPresent
        when (state) {
            SIM_PRESENT -> store.simSlotsPresent = before + slot
            SIM_ABSENT -> {
                store.simSlotsPresent = before - slot
                if (slot in before && store.enrolled && store.simLock) {
                    Vault.lockdown(context, "SIM removed from slot $slot")
                }
            }
        }
    }

    companion object {
        // TelephonyManager.ACTION_SIM_CARD_STATE_CHANGED and friends (@SystemApi).
        const val ACTION = "android.telephony.action.SIM_CARD_STATE_CHANGED"
        const val EXTRA_STATE = "android.telephony.extra.SIM_STATE"
        const val EXTRA_SLOT = "android.telephony.extra.SLOT_INDEX"
        const val SIM_ABSENT = 1
        const val SIM_PRESENT = 11
    }
}
