package org.larkspur.setup

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Shader

/**
 * Wallpapers are drawn on the phone at its own resolution instead of being
 * shipped as images: zero bytes in the system image, always pin sharp, and
 * always in the person's accent colour.
 */
object Wallpapers {
    fun draw(kind: WallpaperKind, accent: Int, dark: Boolean, width: Int, height: Int): Bitmap {
        val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
        val hsv = FloatArray(3).also { Color.colorToHSV(accent, it) }
        fun hue(shift: Float, s: Float, v: Float) =
            Color.HSVToColor(floatArrayOf((hsv[0] + shift + 360f) % 360f, s.coerceIn(0f, 1f), v.coerceIn(0f, 1f)))

        when (kind) {
            WallpaperKind.CALM -> {
                // A quiet, almost-flat tone of the accent with a soft fall-off.
                val top = if (dark) hue(0f, hsv[1] * 0.35f, 0.16f) else hue(0f, hsv[1] * 0.18f, 0.96f)
                val bottom = if (dark) hue(0f, hsv[1] * 0.30f, 0.09f) else hue(0f, hsv[1] * 0.25f, 0.88f)
                p.shader = LinearGradient(0f, 0f, 0f, height.toFloat(), top, bottom, Shader.TileMode.CLAMP)
                c.drawRect(0f, 0f, width.toFloat(), height.toFloat(), p)
            }
            WallpaperKind.BOLD, WallpaperKind.BOLD_FLAT -> {
                c.drawColor(if (dark) hue(0f, 0.6f, 0.12f) else hue(0f, 0.25f, 0.98f))
                val blobs = listOf(
                    Triple(0.15f to 0.20f, 0.75f, hue(0f, 0.85f, 0.95f)),
                    Triple(0.90f to 0.45f, 0.65f, hue(48f, 0.80f, 0.98f)),
                    Triple(0.30f to 0.90f, 0.80f, hue(-70f, 0.75f, 0.85f)),
                )
                for ((pos, r, color) in blobs) {
                    val cx = pos.first * width
                    val cy = pos.second * height
                    val radius = r * maxOf(width, height) * if (kind == WallpaperKind.BOLD_FLAT) 0.8f else 1f
                    p.shader = RadialGradient(cx, cy, radius, color, color and 0x00FFFFFF, Shader.TileMode.CLAMP)
                    c.drawCircle(cx, cy, radius, p)
                }
            }
        }
        return bmp
    }
}
