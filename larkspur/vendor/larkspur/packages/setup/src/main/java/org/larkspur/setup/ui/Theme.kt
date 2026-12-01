package org.larkspur.setup.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import org.larkspur.setup.Look

@Immutable
data class LarkColors(
    val bg: Color,
    val surface: Color,
    val ink: Color,
    val inkSoft: Color,
    val line: Color,
    val accent: Color,
    val onAccent: Color,
    /** Three glow colours for the Maximal backdrop (unused by Minimal). */
    val glow: List<Color>,
)

@Immutable
data class LarkDesign(
    val look: Look,
    val dark: Boolean,
    val colors: LarkColors,
    val cardRadius: Dp,
    val buttonRadius: Dp,
    val display: TextStyle,
    val title: TextStyle,
    val body: TextStyle,
    val label: TextStyle,
    /** Animated backdrop and springy motion; off on 'go'/'lite' hardware. */
    val effects: Boolean,
)

val LocalLark = staticCompositionLocalOf<LarkDesign> { error("LarkTheme missing") }

object Lark {
    val d: LarkDesign @Composable get() = LocalLark.current
    val c: LarkColors @Composable get() = LocalLark.current.colors
}

private fun Color.hueShift(degrees: Float, sat: Float? = null, value: Float? = null): Color {
    val hsv = FloatArray(3)
    android.graphics.Color.colorToHSV(android.graphics.Color.argb(255, (red * 255).toInt(), (green * 255).toInt(), (blue * 255).toInt()), hsv)
    hsv[0] = (hsv[0] + degrees + 360f) % 360f
    sat?.let { hsv[1] = it }
    value?.let { hsv[2] = it }
    return Color(android.graphics.Color.HSVToColor(hsv))
}

private fun palette(look: Look, dark: Boolean, accentMin: Color, accentMax: Color): LarkColors = when (look) {
    Look.MAXIMAL -> {
        val a = accentMax
        if (dark) LarkColors(
            bg = Color(0xFF130B10), surface = Color(0xFF221419), ink = Color(0xFFFFF3EE),
            inkSoft = Color(0xFFD9BFB8), line = Color(0xFF3A2529), accent = a.hueShift(0f, value = 1f),
            // Yellow glows turn muddy on a dark base; stay in the red-pink-violet family.
            onAccent = Color(0xFF1A0705), glow = listOf(a, a.hueShift(-35f), a.hueShift(-80f)),
        ) else LarkColors(
            bg = Color(0xFFFFF4EE), surface = Color(0xFFFFFFFF), ink = Color(0xFF1C0D0A),
            inkSoft = Color(0xFF6B4A43), line = Color(0xFFF2D9CF), accent = a,
            onAccent = Color.White, glow = listOf(a, a.hueShift(48f), a.hueShift(-70f)),
        )
    }
    Look.MINIMAL, Look.NEUTRAL -> {
        val a = if (look == Look.MINIMAL) accentMin else Color(0xFF2B2F33)
        if (dark) LarkColors(
            bg = Color(0xFF0F1112), surface = Color(0xFF17191B), ink = Color(0xFFECEDEA),
            inkSoft = Color(0xFF9BA1A6), line = Color(0xFF26292C),
            accent = if (look == Look.NEUTRAL) Color(0xFFE6E7E4) else lerp(a, Color.White, 0.35f),
            onAccent = Color(0xFF0F1112), glow = emptyList(),
        ) else LarkColors(
            bg = Color(0xFFF6F6F3), surface = Color.White, ink = Color(0xFF16181A),
            inkSoft = Color(0xFF5C6166), line = Color(0xFFE3E3DE), accent = a,
            onAccent = Color.White, glow = emptyList(),
        )
    }
}

/**
 * The setup look. Switching between Minimal and Maximal animates every colour,
 * radius and the headline size, so picking a style previews it on the spot.
 */
@Composable
fun LarkTheme(
    look: Look,
    dark: Boolean,
    accentMinimal: Color,
    accentMaximal: Color,
    effects: Boolean,
    content: @Composable () -> Unit,
) {
    val target = palette(look, dark, accentMinimal, accentMaximal)
    val spec = tween<Color>(if (effects) 480 else 200)
    val bg by animateColorAsState(target.bg, spec, label = "bg")
    val surface by animateColorAsState(target.surface, spec, label = "surface")
    val ink by animateColorAsState(target.ink, spec, label = "ink")
    val inkSoft by animateColorAsState(target.inkSoft, spec, label = "inkSoft")
    val line by animateColorAsState(target.line, spec, label = "line")
    val accent by animateColorAsState(target.accent, spec, label = "accent")
    val onAccent by animateColorAsState(target.onAccent, spec, label = "onAccent")
    val max = look == Look.MAXIMAL
    val motion = spring<Dp>(dampingRatio = Spring.DampingRatioLowBouncy, stiffness = Spring.StiffnessMediumLow)
    val card by animateDpAsState(if (max) 30.dp else 14.dp, motion, label = "card")
    val button by animateDpAsState(if (max) 32.dp else 12.dp, motion, label = "button")
    val displaySize by animateFloatAsState(if (max) 46f else 34f, tween(if (effects) 420 else 0), label = "display")

    val colors = LarkColors(bg, surface, ink, inkSoft, line, accent, onAccent, target.glow)
    val design = LarkDesign(
        look = look,
        dark = dark,
        colors = colors,
        cardRadius = card,
        buttonRadius = button,
        display = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = if (max) FontWeight.Black else FontWeight.Light,
            fontSize = displaySize.sp,
            lineHeight = (displaySize * 1.08f).sp,
            letterSpacing = if (max) (-0.03).em else (-0.01).em,
            color = ink,
        ),
        title = TextStyle(fontWeight = if (max) FontWeight.Bold else FontWeight.Medium, fontSize = 18.sp, lineHeight = 24.sp, color = ink),
        body = TextStyle(fontWeight = FontWeight.Normal, fontSize = 16.sp, lineHeight = 23.sp, color = inkSoft),
        label = TextStyle(fontWeight = if (max) FontWeight.Bold else FontWeight.Medium, fontSize = 15.sp, letterSpacing = 0.01.em),
        effects = effects,
    )
    val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
        primary = accent, onPrimary = onAccent, background = bg, surface = surface,
        onBackground = ink, onSurface = ink, onSurfaceVariant = inkSoft, outline = line,
        surfaceVariant = surface, secondary = accent,
    )
    CompositionLocalProvider(LocalLark provides design) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
