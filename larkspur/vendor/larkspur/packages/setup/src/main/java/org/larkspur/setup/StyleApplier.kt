package org.larkspur.setup

import android.app.UiModeManager
import android.app.WallpaperManager
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.provider.Settings
import android.util.Log
import org.larkspur.hwsec.Hidden

/** Applies a [StylePlan] to the whole system. Each part fails on its own. */
class StyleApplier(private val context: Context) {
    private val cr = context.contentResolver

    fun apply(plan: StylePlan) {
        step("night mode") {
            context.getSystemService(UiModeManager::class.java)
                .setNightMode(if (plan.dark) UiModeManager.MODE_NIGHT_YES else UiModeManager.MODE_NIGHT_NO)
        }
        step("colours") {
            // SystemUI's ThemeOverlayController watches this and recolours everything.
            Settings.Secure.putString(cr, "theme_customization_overlay_packages", plan.themeJson)
        }
        step("shape overlay") { Hidden.enableOverlayExclusive(context, plan.overlayPackage) }
        step("animation speed") {
            for (key in listOf(
                Settings.Global.WINDOW_ANIMATION_SCALE,
                Settings.Global.TRANSITION_ANIMATION_SCALE,
                Settings.Global.ANIMATOR_DURATION_SCALE,
            )) Settings.Global.putFloat(cr, key, plan.animationScale)
        }
        step("launcher grid") {
            // The same provider the AOSP wallpaper & style picker uses.
            cr.update(
                Uri.parse("content://com.android.launcher3.grid_control/default_grid"),
                ContentValues().apply { put("name", plan.launcherGrid) }, null, null,
            )
        }
        step("wallpaper") {
            val wm = WallpaperManager.getInstance(context)
            val dm = context.resources.displayMetrics
            // Draw at the larger dimension so rotation/parallax never shows an edge.
            val w = maxOf(dm.widthPixels, wm.desiredMinimumWidth, 720)
            val h = maxOf(dm.heightPixels, wm.desiredMinimumHeight, 1280)
            val bmp = Wallpapers.draw(plan.wallpaper, plan.accent, plan.dark, w, h)
            wm.setBitmap(bmp, null, true, WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK)
            bmp.recycle()
        }
        step("remember") { Settings.Secure.putString(cr, KEY_STYLE, plan.style.name.lowercase()) }
    }

    private inline fun step(what: String, block: () -> Unit) {
        try { block() } catch (t: Throwable) { Log.w("LarkspurStyle", "$what: $t") }
    }

    companion object {
        /** Settings.Secure key that records the chosen style. */
        const val KEY_STYLE = "larkspur_style"

        fun current(context: Context): Style? =
            when (Settings.Secure.getString(context.contentResolver, KEY_STYLE)) {
                "minimal" -> Style.MINIMAL
                "maximal" -> Style.MAXIMAL
                else -> null
            }
    }
}
