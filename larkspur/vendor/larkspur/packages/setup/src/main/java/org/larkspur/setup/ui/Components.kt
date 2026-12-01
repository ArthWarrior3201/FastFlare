package org.larkspur.setup.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.larkspur.setup.Look
import kotlin.math.cos
import kotlin.math.sin

/**
 * Page background. Minimal: a flat calm tone. Maximal: three soft glows in
 * the accent family that drift slowly — only on hardware with effects on;
 * weaker phones get the same glows standing still (no per-frame cost).
 */
@Composable
fun Backdrop(modifier: Modifier = Modifier, content: @Composable BoxScope.() -> Unit) {
    val d = Lark.d
    val glowAlpha by animateFloatAsState(
        if (d.look == Look.MAXIMAL) 1f else 0f, tween(if (d.effects) 600 else 150), label = "glow",
    )
    val phase = if (d.effects && d.look == Look.MAXIMAL) {
        val t = rememberInfiniteTransition(label = "drift")
        t.animateFloat(0f, 6.2832f, infiniteRepeatable(tween(24_000, easing = LinearEasing), RepeatMode.Restart), label = "phase").value
    } else 0f
    Box(modifier.fillMaxSize().background(d.colors.bg)) {
        if (glowAlpha > 0.01f && d.colors.glow.size >= 3) {
            val glows = d.colors.glow
            Canvas(Modifier.fillMaxSize().graphicsLayer { alpha = glowAlpha * if (d.dark) 0.55f else 0.42f }) {
                val w = size.width
                val h = size.height
                val r = maxOf(w, h) * 0.55f
                val spots = listOf(
                    Offset(w * (0.10f + 0.06f * cos(phase)), h * (0.12f + 0.04f * sin(phase))),
                    Offset(w * (0.95f + 0.05f * sin(phase * 1.3f)), h * (0.42f + 0.05f * cos(phase))),
                    Offset(w * (0.25f + 0.07f * sin(phase * 0.7f)), h * (0.98f + 0.03f * cos(phase * 1.1f))),
                )
                spots.forEachIndexed { i, o ->
                    drawCircle(Brush.radialGradient(listOf(glows[i], glows[i].copy(alpha = 0f)), o, r), r, o)
                }
            }
        }
        content()
    }
}

/** Big rounded primary button with a soft press squish. */
@Composable
fun PrimaryButton(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) {
    val d = Lark.d
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(
        if (pressed && d.effects) 0.96f else 1f,
        spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMedium), label = "press",
    )
    val bg = if (enabled) d.colors.accent else d.colors.line
    Box(
        modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .heightIn(min = 52.dp)
            .clip(RoundedCornerShape(d.buttonRadius))
            .background(bg)
            .clickable(source, null, enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 28.dp, vertical = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, style = d.label, color = if (enabled) d.colors.onAccent else d.colors.inkSoft)
    }
}

/** Secondary action: plain text, same height as the primary button. */
@Composable
fun QuietButton(text: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val d = Lark.d
    Box(
        modifier
            .heightIn(min = 52.dp)
            .clip(RoundedCornerShape(d.buttonRadius))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text, style = d.label, color = d.colors.ink) }
}

/** Outlined action inside a page body (open Wi-Fi, set a lock, ...). */
@Composable
fun OutlineAction(text: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val d = Lark.d
    Box(
        modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clip(RoundedCornerShape(d.cardRadius))
            .border(1.dp, d.colors.line, RoundedCornerShape(d.cardRadius))
            .background(d.colors.surface.copy(alpha = if (d.look == Look.MAXIMAL) 0.7f else 1f))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 16.dp),
        contentAlignment = Alignment.CenterStart,
    ) { Text(text, style = d.title) }
}

data class PageAction(val text: String, val enabled: Boolean = true, val onClick: () -> Unit)

/**
 * The frame of every setup page: headline, explanation, content, and a bottom
 * bar with the secondary action on the left and the primary on the right.
 * Content is width-capped so tablets and landscape VMs look composed too.
 */
@Composable
fun SetupPage(
    title: String,
    body: String?,
    primary: PageAction?,
    secondary: PageAction? = null,
    content: @Composable ColumnScope.() -> Unit = {},
) {
    val d = Lark.d
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 600.dp).fillMaxSize().padding(horizontal = 24.dp)) {
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                Spacer(Modifier.height(if (d.look == Look.MAXIMAL) 56.dp else 72.dp))
                Text(title, style = d.display)
                if (body != null) {
                    Spacer(Modifier.height(14.dp))
                    Text(body, style = d.body)
                }
                Spacer(Modifier.height(28.dp))
                content()
                Spacer(Modifier.height(24.dp))
            }
            Row(
                Modifier.fillMaxWidth().padding(vertical = 16.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (secondary != null) QuietButton(secondary.text, onClick = secondary.onClick) else Spacer(Modifier.size(1.dp))
                if (primary != null) PrimaryButton(primary.text, enabled = primary.enabled, onClick = primary.onClick)
            }
        }
    }
}

/** A row with a round check (done) or an empty ring (to do). */
@Composable
fun StatusRow(done: Boolean, text: String) {
    val d = Lark.d
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(vertical = 6.dp)) {
        CheckBadge(done, 26.dp)
        Spacer(Modifier.size(14.dp))
        Text(text, style = d.title.copy(color = if (done) d.colors.ink else d.colors.inkSoft))
    }
}

@Composable
fun CheckBadge(done: Boolean, size: Dp) {
    val d = Lark.d
    val fill by androidx.compose.animation.animateColorAsState(if (done) d.colors.accent else Color.Transparent, label = "check")
    Box(
        Modifier.size(size).clip(CircleShape).background(fill)
            .border(1.5.dp, if (done) d.colors.accent else d.colors.line, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (done) Canvas(Modifier.size(size * 0.5f)) {
            val w = this.size.width
            val h = this.size.height
            val p = Path().apply {
                moveTo(0f, h * 0.55f)
                lineTo(w * 0.38f, h * 0.9f)
                lineTo(w, h * 0.1f)
            }
            drawPath(p, d.colors.onAccent, style = Stroke(width = 2.2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}

/** A short bulleted explanation line. */
@Composable
fun Bullet(title: String, body: String) {
    val d = Lark.d
    Row(Modifier.padding(vertical = 8.dp)) {
        Box(Modifier.padding(top = 8.dp).size(8.dp).clip(CircleShape).background(d.colors.accent))
        Spacer(Modifier.size(14.dp))
        Column {
            Text(title, style = d.title)
            Text(body, style = d.body)
        }
    }
}

@Composable
fun Card(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val d = Lark.d
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(d.cardRadius))
            .background(d.colors.surface.copy(alpha = if (d.look == Look.MAXIMAL) 0.78f else 1f))
            .border(1.dp, d.colors.line, RoundedCornerShape(d.cardRadius))
            .padding(20.dp),
        content = content,
    )
}
