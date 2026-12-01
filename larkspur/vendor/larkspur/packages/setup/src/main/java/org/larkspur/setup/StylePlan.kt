package org.larkspur.setup

import org.larkspur.hwsec.DeviceClass

/** How setup itself looks. NEUTRAL is used until the person picks. */
enum class Look { NEUTRAL, MINIMAL, MAXIMAL }

enum class Style { MINIMAL, MAXIMAL }

/**
 * Everything one style changes, worked out up front (pure, unit tested) and
 * then applied by [StyleApplier]. Effects scale down on weak hardware: a
 * Maximal 2 GB phone keeps the bold colours and shapes but drops motion and
 * blur so it stays smooth.
 */
data class StylePlan(
    val style: Style,
    /** Settings.Secure theme_customization_overlay_packages (read by SystemUI's ThemeOverlayController). */
    val themeJson: String,
    /** Window/transition/animator duration scale. */
    val animationScale: Float,
    /** Launcher3 grid name. */
    val launcherGrid: String,
    /** RRO in category org.larkspur.style (corner radii etc.). */
    val overlayPackage: String,
    val dark: Boolean,
    val wallpaper: WallpaperKind,
    val accent: Int,
)

enum class WallpaperKind { CALM, BOLD, BOLD_FLAT }

object StylePlanner {
    const val OVERLAY_MINIMAL = "org.larkspur.overlay.style.minimal"
    const val OVERLAY_MAXIMAL = "org.larkspur.overlay.style.maximal"

    fun plan(style: Style, device: DeviceClass, dark: Boolean, accentMinimal: Int, accentMaximal: Int): StylePlan {
        val accent = if (style == Style.MINIMAL) accentMinimal else accentMaximal
        val base = if (style == Style.MINIMAL) 0.8f else 1.0f
        // Shorter animations feel faster on slow hardware, which drops frames on long ones.
        val factor = when (device) { DeviceClass.GO -> 0.7f; DeviceClass.LITE -> 0.85f; DeviceClass.STANDARD -> 1f }
        val scale = Math.round(base * factor * 20f) / 20f
        return StylePlan(
            style = style,
            themeJson = themeJson(style, accent),
            animationScale = scale,
            launcherGrid = if (style == Style.MINIMAL) "4_by_4" else "5_by_5",
            overlayPackage = if (style == Style.MINIMAL) OVERLAY_MINIMAL else OVERLAY_MAXIMAL,
            dark = dark,
            wallpaper = when {
                style == Style.MINIMAL -> WallpaperKind.CALM
                device.fullEffects -> WallpaperKind.BOLD
                else -> WallpaperKind.BOLD_FLAT
            },
            accent = accent,
        )
    }

    fun hex(color: Int) = String.format("%06X", color and 0xFFFFFF)

    /** Same format the AOSP ThemePicker writes. */
    fun themeJson(style: Style, accent: Int): String {
        val seed = hex(accent)
        val (themeStyle, shape) = when (style) {
            Style.MINIMAL -> "NEUTRAL" to "com.android.theme.icon.roundedrect"
            Style.MAXIMAL -> "VIBRANT" to "com.android.theme.icon.squircle"
        }
        return buildString {
            append('{')
            append("\"android.theme.customization.color_source\":\"preset\",")
            append("\"android.theme.customization.system_palette\":\"$seed\",")
            append("\"android.theme.customization.accent_color\":\"$seed\",")
            append("\"android.theme.customization.theme_style\":\"$themeStyle\",")
            append("\"android.theme.customization.adaptive_icon_shape\":\"$shape\"")
            append('}')
        }
    }

    /** "#RRGGBB" from larkspur.conf -> ARGB int; bad input falls back. */
    fun parseColor(value: String?, fallback: Int): Int {
        val v = value?.trim()?.removePrefix("#") ?: return fallback
        if (v.length != 6) return fallback
        return v.toLongOrNull(16)?.let { (0xFF000000 or it).toInt() } ?: fallback
    }
}
