package org.larkspur.setup

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.Settings
import android.util.Log

/** Marks the device as set up and hands over to the launcher, like AOSP's Provision. */
object Finisher {
    fun finish(activity: Activity) {
        val cr = activity.contentResolver
        Settings.Global.putInt(cr, Settings.Global.DEVICE_PROVISIONED, 1)
        Settings.Secure.putInt(cr, "user_setup_complete", 1)
        SystemBars.restore(activity)
        // Never show setup again (Style stays available in the app drawer).
        activity.packageManager.setComponentEnabledSetting(
            ComponentName(activity, SetupActivity::class.java),
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
        )
        // AOSP's stub setup (present when built from Google's image) would
        // otherwise flash up once as the home screen.
        runCatching {
            activity.packageManager.setComponentEnabledSetting(
                ComponentName("com.android.provision", "com.android.provision.DefaultActivity"),
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                PackageManager.DONT_KILL_APP,
            )
        }
        activity.startActivity(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        activity.finish()
    }
}

/** Keeps the notification shade closed while setup runs, as AOSP setup does. */
object SystemBars {
    private const val DISABLE_EXPAND = 0x00010000 // StatusBarManager.DISABLE_EXPAND
    private const val DISABLE_NONE = 0

    fun lockDuringSetup(context: Context) = disable(context, DISABLE_EXPAND)
    fun restore(context: Context) = disable(context, DISABLE_NONE)

    private fun disable(context: Context, what: Int) {
        try {
            val sbm = context.getSystemService("statusbar") ?: return
            sbm.javaClass.getMethod("disable", Int::class.javaPrimitiveType).invoke(sbm, what)
        } catch (t: Throwable) {
            Log.w("LarkspurSetup", "status bar: $t")
        }
    }
}
